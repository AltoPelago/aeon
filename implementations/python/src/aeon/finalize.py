from __future__ import annotations

from dataclasses import fields, is_dataclass
import json
import re
from typing import Callable, Generator, Iterable

from ._compat import dataclass
from ._numbers import format_clarifier
from ._radix import radix_digit_value, resolve_radix_base_from_datatype
from .core import HEADER_ROOT, CompileResult, value_to_json as encode_ast_value
from .portable import append_member, assignment_children, format_datatype, format_reference_target, unwrap_typed_value
from .telex import parse_canonical_path

# Distinguish an omitted projected branch from a selected JSON null.
_OMITTED = object()
MAX_SAFE_INTEGER = 9007199254740991
RESERVED_OBJECT_KEYS = {"@", "$", "$node", "$children", "__proto__", "constructor", "prototype"}


@dataclass(slots=True)
class FinalizeOptions:
    mode: str = "strict"
    materialization: str = "all"
    include_paths: list[str] | None = None
    scope: str = "payload"
    header: dict[str, object] | None = None
    max_materialized_weight: int | None = None
    max_reference_depth: int | None = None


def _source_failure(result: CompileResult) -> dict[str, object]:
    errors = result.conformance_errors()
    diagnostics = [
        dict(error.to_json(), stage=error.stage) if result.inspection else error.to_json()
        for error in errors
    ]
    return {"document": None, "meta": {"errors": diagnostics}}


def finalize_json(
    aes: object, options: FinalizeOptions | None = None,
    *, observe_number: Callable[[str, str], None] | None = None,
    observe_value_kind: Callable[[str, str], None] | None = None,
) -> dict[str, object]:
    # Historical recovery may supply a partial event list. Revised source
    # must pass the entire document and its claims before projection.
    if isinstance(aes, CompileResult) and aes.inspection and aes.conformance_errors():
        return _source_failure(aes)
    opts = options or FinalizeOptions()
    header = opts.header if opts.header is not None else infer_header(aes)
    aes = normalize_aes_input(aes)
    strict = opts.mode == "strict"
    projection = Projection(opts.materialization, opts.include_paths)
    errors: list[dict[str, object]] = []
    warnings: list[dict[str, object]] = []
    header_keys = set(extract_header_keys(header))
    path_events = {
        event["path"]: event
        for event in aes
        if isinstance(event, dict)
        and isinstance(event.get("path"), str)
        and isinstance(event.get("value"), dict)
        and not is_header_event(event, header_keys)
    }
    ctx = JsonContext(
        strict=strict,
        projection=projection,
        errors=errors,
        warnings=warnings,
        path_events=path_events,
        max_materialized_weight=opts.max_materialized_weight,
        max_reference_depth=opts.max_reference_depth,
        materialized_weight=0,
        materialized_weight_cache={},
        active_clone_paths=[],
        active_paths=[],
        observe_number=observe_number,
        observe_value_kind=observe_value_kind,
    )

    payload = payload_to_json(aes, ctx, opts.scope, header)
    # A recovered header value cannot resolve even a valid body target.
    ctx.path_events.clear()
    header_document = header_to_json(header, ctx, opts.scope)
    document = scope_to_json_document(opts.scope, header_document, payload)

    result: dict[str, object] = {"document": document}
    meta: dict[str, object] = {}
    if errors:
        meta["errors"] = errors
    if warnings:
        meta["warnings"] = warnings
    if meta:
        result["meta"] = meta
    return result


class MapEntries(list[dict[str, object]]):
    """Source-ordered map entries with the same JSON representation as a list."""

    def get(self, path: str) -> dict[str, object] | None:
        """Find one exact canonical address within this result."""
        return next((entry for entry in self if entry["path"] == path), None)

    def subtree(self, path: str) -> Iterable[dict[str, object]]:
        """Visit only entries in this result at or below the canonical address."""
        for entry in self:
            address = entry["path"]
            if isinstance(address, str) and (address == path or is_descendant_path(address, path)):
                yield entry


def _map_occurrences(path: str, event: dict, projection: Projection, *, flat: bool):
    # Ordinary assignments already include their child events. Only metadata
    # and header fields supplied separately need a complete tree walk.
    pending = [iter([(path, event["key"], event)])]
    while pending:
        try:
            address, key, entry = next(pending[-1])
        except StopIteration:
            pending.pop()
            continue
        if not projection.includes(address):
            continue
        value = unwrap_typed_value(entry.get("value"))
        if not isinstance(value, dict):
            continue
        if projection.selected(address):
            own = {k: v for k, v in value.items() if k not in ("bindings", "children", "elements", "attributes")}
            if value.get("type") in {"NodeLiteral", "TupleLiteral"}:
                own.pop("raw", None)
            identity = entry.get("structuralId") or value.get("structuralId")
            yield {
                "path": address,
                "key": key,
                "datatype": format_datatype(entry.get("datatype") or value.get("datatype")),
                **({"structuralId": identity} if identity is not None else {}),
                "value": normalize_value(own),
                "span": normalize_value(entry.get("span", value.get("span"))),
            }
        pending.append(assignment_children(
            address, value, entry.get("annotations"), entry.get("attributes"),
            flat_assignment=flat and len(pending) == 1,
        ))


def finalize_map(aes: object, options: FinalizeOptions | None = None) -> dict[str, object]:
    """Project validated assignments, checking source diagnostics when available."""
    if isinstance(aes, CompileResult) and aes.conformance_errors():
        return _source_failure(aes)
    opts = options or FinalizeOptions()
    header = opts.header if opts.header is not None else infer_header(aes)
    projection = Projection(opts.materialization, opts.include_paths)
    entries: dict[str, dict] = {}
    diagnostics = []
    header_keys = set(extract_header_keys(header))

    def collect(path: str, event: dict, *, flat: bool) -> None:
        for entry in _map_occurrences(path, event, projection, flat=flat):
            address = entry["path"]
            if address in entries:
                diagnostics.append({"code": "FINALIZE_DUPLICATE_PATH", "path": address,
                                    "message": f"Duplicate path during finalization: {address}"})
            else:
                entries[address] = entry

    events = normalize_aes_input(aes)
    if opts.scope != "payload" and header is not None:
        bindings = {b["key"]: b for b in header.get("bindings", [])}
        # Parser fields carry the authored value (including a node's tag).
        # Direct assignments can supply missing declarations, but their
        # legacy node tags may contain a synthetic namespace prefix.
        declarations = {}
        if not bindings:
            for event in events:
                if not isinstance(event, dict) or event.get("sourcePlane") != "header":
                    continue
                key = event.get("key")
                if isinstance(key, str) and key in header_keys and event.get("path") == append_member(HEADER_ROOT, key):
                    declarations[key] = event
        for key, field in header_field_items(header):
            path = append_member("$.header" if opts.scope == "full" else "$", key)
            if not projection.includes(path):
                continue
            binding = bindings.get(key)
            if binding is None:
                # Preserve Core's field names for nested identities, generic
                # arguments, typed items and attribute blocks in a parsed AST.
                value = encode_ast_value(field) if is_dataclass(field) else field
                binding = {**declarations.get(key, {}), "key": key, "value": value}
            collect(path, binding, flat=False)

    for event in events:
        if not isinstance(event, dict) or not isinstance(event.get("key"), str) or not isinstance(event.get("path"), str):
            continue
        path = event["path"]
        if is_header_event(event, header_keys):
            if header is not None or opts.scope == "payload":
                continue
            if path.startswith(HEADER_ROOT + "."):
                path = "$" + path[len(HEADER_ROOT):]
            if opts.scope == "full":
                path = "$.header" + path[1:]
        elif opts.scope == "header":
            continue
        elif opts.scope == "full":
            path = "$.payload" + path[1:]
        collect(path, event, flat=True)

    result: dict[str, object] = {"document": {"entries": MapEntries(entries.values())}}
    if diagnostics:
        result["meta"] = {"errors" if opts.mode == "strict" else "warnings": diagnostics}
    return result


@dataclass(slots=True)
class Projection:
    materialization: str
    include_paths: list[str] | None

    def __post_init__(self) -> None:
        if self.materialization != "projected":
            self.include_paths = None
        else:
            self.include_paths = [normalize_projection_path(path) for path in self.include_paths or ()]

    def selected(self, path: str) -> bool:
        """A selected root and all its descendants retain their full values."""
        if self.include_paths is None:
            return True
        path = normalize_projection_path(path)
        return any(path == root or is_descendant_path(path, root) for root in self.include_paths)

    def includes(self, path: str) -> bool:
        """Implicit ancestors are visited only to reach selected descendants."""
        if self.selected(path):
            return True
        path = normalize_projection_path(path)
        return any(is_descendant_path(root, path) for root in self.include_paths or ())


@dataclass(slots=True)
class JsonContext:
    strict: bool
    projection: Projection
    errors: list[dict[str, object]]
    warnings: list[dict[str, object]]
    path_events: dict[str, dict[str, object]]
    max_materialized_weight: int | None
    max_reference_depth: int | None
    materialized_weight: int
    materialized_weight_cache: dict[tuple[str, int], tuple[int, bool]]
    active_clone_paths: list[str]
    active_paths: list[str]
    observe_number: Callable[[str, str], None] | None = None
    observe_value_kind: Callable[[str, str], None] | None = None

    def emit(self, level: str, code: str, message: str, path: str | None = None, span: object = None) -> None:
        target = self.errors if level == "error" else self.warnings
        diag = {"level": level, "code": code, "message": message, "phaseLabel": "Finalization"}
        if path is not None:
            diag["path"] = path
        if span is not None:
            diag["span"] = span
        target.append(diag)


def payload_to_json(
    aes: list[dict[str, object]],
    ctx: JsonContext,
    scope: str,
    header: dict[str, object] | None,
) -> dict[str, object]:
    if scope == "header":
        return {}

    document: dict[str, object] = {}
    document_attrs: dict[str, object] = {}

    header_keys = set(extract_header_keys(header))
    for event in aes:
        path = event.get("path")
        key = event.get("key")
        if not isinstance(path, str) or not isinstance(key, str):
            continue
        if not is_top_level_path(path):
            continue
        if is_header_event(event, header_keys):
            continue
        scoped_path = scoped_top_level_path(scope, "payload", key)
        if not ctx.projection.includes(scoped_path):
            continue
        if key in RESERVED_OBJECT_KEYS:
            ctx.emit("error", "FINALIZE_RESERVED_KEY", f"Reserved key cannot be materialized in JSON output: {key}", scoped_path, event.get("span"))
            continue
        if key in document:
            ctx.emit("error" if ctx.strict else "warning", "FINALIZE_DUPLICATE_PATH", f"Duplicate top-level key during JSON finalization: {key}", scoped_path, event.get("span"))
            if ctx.strict:
                continue
        materialize_root_entry(event, ctx, scoped_path, key, document, document_attrs)

    if document_attrs:
        document["@"] = document_attrs
    return document


def header_to_json(header: dict[str, object] | None, ctx: JsonContext, scope: str) -> dict[str, object]:
    if scope == "payload" or header is None:
        return {}

    result: dict[str, object] = {}
    metadata: dict[str, object] = {}
    bindings = {
        entry["key"]: entry for entry in header.get("bindings", [])
        if isinstance(entry, dict) and isinstance(entry.get("key"), str)
    }
    for key, value in header_field_items(header):
        path = scoped_top_level_path(scope, "header", key)
        if not ctx.projection.includes(path):
            continue
        if key in RESERVED_OBJECT_KEYS:
            ctx.emit(
                "error",
                "FINALIZE_RESERVED_KEY",
                f"Reserved key cannot be materialized in JSON output: {key}",
                path,
            )
            continue
        materialize_root_entry(bindings.get(key, {"value": value}), ctx, path, key, result, metadata)
    if metadata:
        result["@"] = metadata
    return result


def scope_to_json_document(scope: str, header: dict[str, object], payload: dict[str, object]) -> dict[str, object]:
    if scope == "header":
        return header
    if scope == "full":
        return {"header": header, "payload": payload}
    return payload


def materialize_root_entry(
    entry: dict[str, object], ctx: JsonContext, path: str, key: str,
    output: dict[str, object], metadata: dict[str, object],
) -> None:
    visit(materialize_entry(normalize_value(entry), ctx, path, key, output, metadata))


def visit(root: Generator):
    # A single value level can include multiple attribute heads. Preserve
    # their traversal order without exhausting the stack at portable depth.
    stack = [root]
    result = None
    try:
        while stack:
            try:
                child = stack[-1].send(result)
            except StopIteration as done:
                stack.pop()
                result = done.value
            else:
                stack.append(child)
                result = None
        return result
    finally:
        for visitor in reversed(stack):
            visitor.close()


@dataclass(slots=True)
class _NodeProjection:
    # Even an empty node shell can acquire receiver metadata after a clone.
    fields: dict[str, object]


def materialize_entry(
    entry: dict[str, object], ctx: JsonContext, path: str, key: str,
    output: dict[str, object], metadata: dict[str, object],
) -> Generator:
    attrs: dict[str, object] = {}
    value = yield materialize_occurrence(entry, ctx, path, attrs, indexed=False)
    if value is not _OMITTED:
        output[key] = value
    if attrs:
        metadata[key] = attrs


def materialize_occurrence(
    entry: dict[str, object], ctx: JsonContext, path: str, metadata: dict[str, object], *, indexed: bool,
) -> Generator:
    value = yield value_to_json(entry.get("value"), ctx, path, metadata, entry.get("datatype"))
    # Receiver attributes are outside a clone's reference depth and budget.
    # Their own expansions are independent unless an enclosing copy paid for them.
    attributes = yield attributes_to_json(entry.get("annotations", entry.get("attributes")), ctx, path)
    if isinstance(value, _NodeProjection):
        fields = value.fields
        if attributes:
            fields["@"] = attributes
        if indexed and "$children" not in fields:
            metadata.update(fields.get("@", {}))
            return _OMITTED
        return fields or _OMITTED
    metadata.update(attributes)
    return value


def value_to_json(
    value: object, ctx: JsonContext, path: str, metadata: dict[str, object],
    datatype: object = None, *, cloned: bool = False,
) -> Generator:
    if not isinstance(value, dict):
        return None

    ctx.active_paths.append(path)
    try:
        value_type = value.get("type")
        if value_type == "TypedValue":
            # Indexed targets below metadata may still have their AST wrapper.
            return (yield value_to_json(value["value"], ctx, path, metadata, datatype, cloned=cloned))
        selected = ctx.projection.selected(path)
        if not selected and value_type not in {"ObjectNode", "ListNode", "TupleLiteral", "NodeLiteral", "CloneReference"}:
            return _OMITTED
        if ctx.observe_value_kind is not None and value_type != "CloneReference":
            ctx.observe_value_kind(path, value_type)
        if value_type in {"StringLiteral", "ProseLiteral"}:
            return value.get("value")
        if value_type == "SymbolicLiteral":
            return symbolic_to_json(value, ctx, path)
        if value_type == "NumberLiteral":
            return number_to_json(value, ctx, path)
        if value_type == "InfinityLiteral":
            return infinity_to_json(value, ctx, path)
        if value_type == "NaNLiteral":
            return nan_to_json(value, ctx, path)
        if value_type == "NullLiteral":
            return null_to_json(value, ctx, path)
        if value_type == "BooleanLiteral":
            return value.get("value")
        if value_type == "ToggleLiteral":
            return value.get("value") in {"yes", "on"}
        if value_type == "HexLiteral":
            # Source JSON retains authored case. Portable inputs have only the payload.
            raw = value.get("raw")
            payload = raw[1:] if isinstance(raw, str) and raw.startswith("#") else str(value.get("value", ""))
            return payload.replace("_", "")
        if value_type == "RadixLiteral":
            return radix_to_json(value, ctx, path, datatype)
        if value_type == "SansaAddressLiteral":
            return value.get("canonical") or value.get("value")
        if value_type in {"EncodingLiteral", "SeparatorLiteral", "DateLiteral", "DateTimeLiteral", "TimeLiteral"}:
            return value.get("value")
        if value_type == "ObjectNode":
            bindings = value.get("bindings")
            obj = yield object_to_json(bindings if isinstance(bindings, list) else [], ctx, path)
            return obj if selected or obj else _OMITTED
        if value_type in {"ListNode", "TupleLiteral"}:
            items = yield indexed_to_json(value.get("elements"), ctx, path, metadata)
            return items if selected or items else _OMITTED
        if value_type == "NodeLiteral":
            return (yield node_to_json(value, ctx, path, metadata, selected, cloned))
        if value_type == "CloneReference":
            resolved = resolve_clone_reference(value, ctx)
            if resolved is not None:
                target_path, target_value = resolved
                if target_path in ctx.active_clone_paths or target_path in ctx.active_paths:
                    ctx.emit(
                        "error",
                        "FINALIZE_REFERENCE_CYCLE",
                        f"Reference cycle during finalization: '{path}' resolves through '{target_path}'",
                        path,
                        value.get("span"),
                    )
                    return reference_to_json("~", value, ctx, path, emit_diagnostic=False)
                observed_depth = len(ctx.active_clone_paths) + 1
                if ctx.max_reference_depth is not None and observed_depth > ctx.max_reference_depth:
                    ctx.emit(
                        "error",
                        "FINALIZE_REFERENCE_DEPTH_EXCEEDED",
                        f"Reference materialization depth {observed_depth} exceeds max_reference_depth {ctx.max_reference_depth}",
                        path,
                        value.get("span"),
                    )
                    return reference_to_json("~", value, ctx, path, emit_diagnostic=False)
                if not consume_clone_budget(target_path, target_value, ctx, path, value.get("span")):
                    return reference_to_json("~", value, ctx, path, emit_diagnostic=False)
                ctx.active_clone_paths.append(target_path)
                try:
                    return (yield value_to_json(target_value, ctx, path, metadata, datatype, cloned=True))
                finally:
                    ctx.active_clone_paths.pop()
            return reference_to_json("~", value, ctx, path)
        if value_type == "PointerReference":
            return reference_to_json("~>", value, ctx, path)
        return None
    finally:
        ctx.active_paths.pop()


def number_to_json(value: dict[str, object], ctx: JsonContext, path: str) -> object:
    raw = str(value.get("value", ""))
    if ctx.observe_number is not None:
        ctx.observe_number(path, raw)
    try:
        number = float(raw) if any(char in raw for char in ".eE") else int(raw, 10)
    except ValueError:
        ctx.emit("error" if ctx.strict else "warning", "FINALIZE_INVALID_NUMBER", f"Invalid numeric literal for JSON output: {raw}", path, value.get("span"))
        return raw

    if abs(float(number)) > MAX_SAFE_INTEGER:
        ctx.emit("error" if ctx.strict else "warning", "FINALIZE_UNSAFE_NUMBER", f"Numeric literal exceeds JSON safe range: {raw}", path, value.get("span"))
        return raw
    return number


def infinity_to_json(value: dict[str, object], ctx: JsonContext, path: str) -> str:
    raw = str(value.get("value", ""))
    ctx.emit(
        "error" if ctx.strict else "warning",
        "FINALIZE_JSON_PROFILE_INFINITY",
        f"Infinity literal is not representable in the strict JSON profile: {raw}",
        path,
        value.get("span"),
    )
    return raw


def symbolic_to_json(value: dict[str, object], ctx: JsonContext, path: str) -> str:
    payload = str(value.get("value", ""))
    ctx.emit(
        "error" if ctx.strict else "warning",
        "FINALIZE_JSON_PROFILE_SYMBOL",
        f"Symbol literal is not losslessly representable in the strict JSON profile: {payload}",
        path,
        value.get("span"),
    )
    return payload


def nan_to_json(value: dict[str, object], ctx: JsonContext, path: str) -> str:
    raw = str(value.get("value", ""))
    ctx.emit(
        "error" if ctx.strict else "warning",
        "FINALIZE_JSON_PROFILE_NAN",
        f"NaN literal is not representable in the strict JSON profile: {raw}",
        path,
        value.get("span"),
    )
    return raw


def null_to_json(value: dict[str, object], ctx: JsonContext, path: str) -> object:
    mode = str(value.get("mode", ""))
    null_value = str(value.get("value", ""))
    raw = str(value.get("raw", ""))
    if mode == "reserved" and null_value == "none":
        return None
    ctx.emit(
        "error" if ctx.strict else "warning",
        "FINALIZE_JSON_PROFILE_NULL",
        f"Null literal is not losslessly representable in the strict JSON profile: {raw}",
        path,
        value.get("span"),
    )
    return raw


def radix_to_json(value: dict[str, object], ctx: JsonContext, path: str, datatype: object) -> str:
    raw = str(value.get("value", ""))
    normalized = raw.replace("_", "")
    resolved = resolve_radix_base_from_datatype(render_datatype(datatype))
    base = resolved.base
    if resolved.invalid or base is not None and exceeds_declared_radix(normalized, base):
        ctx.emit(
            "error" if ctx.strict else "warning",
            "FINALIZE_INVALID_RADIX_BASE",
            "Invalid declared radix base: expected one integral number from 2 to 64" if resolved.invalid else f"Radix literal exceeds declared radix {base}: %{raw}",
            path,
            value.get("span"),
        )
    return normalized


def object_to_json(bindings: list[object], ctx: JsonContext, base_path: str) -> Generator:
    obj: dict[str, object] = {}
    attr_entries: dict[str, object] = {}

    for binding in bindings:
        if not isinstance(binding, dict):
            continue
        key = binding.get("key")
        if not isinstance(key, str):
            continue
        entry_path = format_child_path(base_path, key)
        if not ctx.projection.includes(entry_path):
            continue
        if key in RESERVED_OBJECT_KEYS:
            ctx.emit("error", "FINALIZE_RESERVED_KEY", f"Reserved key cannot be materialized in JSON output: {key}", entry_path, binding.get("span"))
            continue
        if key in obj:
            ctx.emit("error" if ctx.strict else "warning", "FINALIZE_DUPLICATE_PATH", f"Duplicate object key during JSON finalization: {key}", entry_path, binding.get("span"))
            if ctx.strict:
                continue
        yield materialize_entry(binding, ctx, entry_path, key, obj, attr_entries)

    if attr_entries:
        obj["@"] = attr_entries
    return obj


def indexed_to_json(
    children: object, ctx: JsonContext, path: str, metadata: dict[str, object],
) -> Generator:
    result: list[object] = []
    if not isinstance(children, list):
        return result
    items: dict[str, object] = {}
    source_items: dict[str, object] = {}
    # Visit once in source order, even for duplicate or overlapping selections.
    for index, child in enumerate(children):
        child_path = f"{path}[{index}]"
        if not ctx.projection.includes(child_path):
            continue
        attrs: dict[str, object] = {}
        entry = child if isinstance(child, dict) and child.get("type") == "TypedValue" else {"value": child}
        item = yield materialize_occurrence(entry, ctx, child_path, attrs, indexed=True)
        if item is _OMITTED:
            if attrs:
                source_items[str(index)] = attrs
            continue
        if attrs:
            items[str(len(result))] = attrs
        result.append(item)
    if items:
        metadata["@items"] = items
    if source_items:
        metadata["@sourceItems"] = source_items
    return result


def node_to_json(
    node: dict[str, object], ctx: JsonContext, path: str, metadata: dict[str, object],
    selected: bool, cloned: bool,
) -> Generator:
    result: dict[str, object] = {}
    if selected:
        result["$node"] = node.get("tag")
    if not cloned:
        attributes = yield attributes_to_json(node.get("attributes"), ctx, path)
        if attributes:
            result["@"] = attributes
    children = yield indexed_to_json(node.get("children"), ctx, path, metadata)
    if selected or children:
        result["$children"] = children
    return _NodeProjection(result)


def attributes_to_json(attributes: object, ctx: JsonContext, path: str) -> Generator:
    # Compiled assignments hold an annotations map. Nested source values
    # retain the parser's attribute blocks, including nested annotations.
    if isinstance(attributes, dict):
        blocks = [attributes]
    elif isinstance(attributes, list):
        blocks = [block.get("entries") for block in attributes if isinstance(block, dict)]
    else:
        return {}
    result: dict[str, object] = {}
    nested: dict[str, object] = {}
    for entries in blocks:
        if not isinstance(entries, dict):
            continue
        for key, entry in entries.items():
            if not isinstance(key, str) or not isinstance(entry, dict):
                continue
            entry_path = f"{path}.@.{format_annotation_key(key)}"
            if not ctx.projection.includes(entry_path):
                continue
            if key in RESERVED_OBJECT_KEYS or key in {"@items", "@sourceItems"}:
                ctx.emit("error", "FINALIZE_RESERVED_KEY", f"Reserved key cannot be materialized in JSON output: {key}", entry_path, entry.get("span"))
                continue
            yield materialize_entry(entry, ctx, entry_path, key, result, nested)
    if nested:
        result["@"] = nested
    return result


def reference_to_json(prefix: str, value: dict[str, object], ctx: JsonContext, path: str, emit_diagnostic: bool = True) -> str:
    token = prefix + format_reference_path(value.get("path"))
    if not emit_diagnostic:
        return token
    ctx.emit(
        "error" if ctx.strict else "warning",
        "FINALIZE_UNMATERIALIZED_REFERENCE",
        f"Reference cannot be materialized in JSON output: {token}",
        path,
        value.get("span"),
    )
    return token


def resolve_clone_reference(value: dict[str, object], ctx: JsonContext) -> tuple[str, dict[str, object]] | None:
    target_path = reference_target_path(value.get("path"))
    resolved = reference_target_value(target_path, ctx)
    return (target_path, resolved) if resolved is not None else None


def reference_target_value(path: str, ctx: JsonContext) -> dict[str, object] | None:
    event = ctx.path_events.get(path)
    if event is not None:
        return event["value"]
    if ".@." not in path:
        return None
    try:
        details = parse_canonical_path(path)
    except ValueError:
        return None
    for index in range(len(details.prefixes) - 2, -1, -1):
        event = ctx.path_events.get(details.prefixes[index])
        if event is not None:
            return descend_value(event, details.segments[index + 1:])
    return None


def descend_value(carrier: dict[str, object], segments: list[tuple[str, str | int]]) -> dict[str, object] | None:
    value = carrier.get("value")
    for role, key in segments:
        if not isinstance(value, dict):
            return None
        if role == "attribute":
            entry = raw_attribute_entry(carrier, key) or raw_attribute_entry(value, key)
            if entry is None:
                return None
            carrier = entry
            value = entry.get("value")
            continue
        if value.get("type") == "TypedValue":
            value = value.get("value")
            if not isinstance(value, dict):
                return None
        if role == "index":
            children = value.get("children" if value.get("type") == "NodeLiteral" else "elements")
            if not isinstance(children, list) or not isinstance(key, int) or key >= len(children):
                return None
            value = children[key]
            carrier = {}
        else:
            bindings = value.get("bindings")
            member = next(
                (binding for binding in bindings if isinstance(binding, dict) and binding.get("key") == key),
                None,
            ) if isinstance(bindings, list) else None
            if member is None:
                return None
            carrier = member
            value = member.get("value")
    return value if isinstance(value, dict) else None


def raw_attribute_entry(owner: dict[str, object], key: str | int) -> dict[str, object] | None:
    annotations = owner.get("annotations")
    if isinstance(annotations, dict) and isinstance(annotations.get(key), dict):
        return annotations[key]
    attributes = owner.get("attributes")
    if isinstance(attributes, list):
        for block in attributes:
            entries = block.get("entries") if isinstance(block, dict) else None
            if isinstance(entries, dict) and isinstance(entries.get(key), dict):
                return entries[key]
    return None


def reference_target_path(path: object) -> str:
    return format_reference_target(path)


def consume_clone_budget(
    target_path: str,
    value: dict[str, object],
    ctx: JsonContext,
    path: str,
    span: object,
) -> bool:
    # The outer reservation already includes every nested expansion.
    if ctx.max_materialized_weight is None or ctx.active_clone_paths:
        return True

    weight, _ = visit(measure_materialized_weight(value, ctx, path, {target_path}, cloned=True))
    next_weight = ctx.materialized_weight + weight
    if next_weight <= ctx.max_materialized_weight:
        ctx.materialized_weight = next_weight
        return True

    ctx.emit(
        "error",
        "FINALIZE_REFERENCE_BUDGET_EXCEEDED",
        f"Reference materialization budget exceeded for '{target_path}' (budget=maxMaterializedWeight, observed={next_weight}, limit={ctx.max_materialized_weight})",
        path,
        span,
    )
    return False


def measure_materialized_weight(
    value: dict[str, object], ctx: JsonContext, path: str, stack: set[str], *, cloned: bool = False,
) -> Generator:
    """Return (AES occurrences, value present) at the receiving source path.

    Metadata can contribute weight without producing an array element. Object
    ancestors carry member metadata, whereas an array of omitted items does
    not survive. Only whole subtrees are reusable at other destinations.
    """
    kind = value.get("type")
    selected = ctx.projection.selected(path)
    if kind == "CloneReference":
        target = reference_target_path(value.get("path"))
        if (target in stack or target in ctx.active_paths
                or ctx.max_reference_depth is not None and len(stack) >= ctx.max_reference_depth):
            # The nested diagnostic token occupies one slot in the copy.
            return 1, True
        key = (target, len(stack) if ctx.max_reference_depth is not None else 0)
        if selected and key in ctx.materialized_weight_cache:
            return ctx.materialized_weight_cache[key]
        resolved = reference_target_value(target, ctx)
        if resolved is None:
            return 0, selected
        stack.add(target)
        result = yield measure_materialized_weight(resolved, ctx, path, stack, cloned=True)
        stack.remove(target)
        if selected:
            ctx.materialized_weight_cache[key] = result
        return result
    if kind == "TypedValue":
        if cloned:
            return (yield measure_materialized_weight(value["value"], ctx, path, stack, cloned=True))
        return (yield measure_binding_weight(value, ctx, path, stack))
    total = 0
    present = selected
    if kind == "ObjectNode":
        for binding in value.get("bindings", []):
            child = format_child_path(path, binding["key"])
            if binding["key"] not in RESERVED_OBJECT_KEYS and ctx.projection.includes(child):
                weight, emitted = yield measure_binding_weight(binding, ctx, child, stack)
                total += weight
                present |= emitted or weight > 0
    elif kind in {"ListNode", "TupleLiteral", "NodeLiteral"}:
        if kind == "NodeLiteral" and not cloned:
            total += yield measure_attributes_weight(value.get("attributes"), ctx, path, stack)
        for index, child in enumerate(value.get("children" if kind == "NodeLiteral" else "elements", [])):
            child_path = f"{path}[{index}]"
            if ctx.projection.includes(child_path):
                weight, emitted = yield measure_materialized_weight(child, ctx, child_path, stack)
                total += weight
                present |= emitted
    return min(total + int(present), ctx.max_materialized_weight + 1), present


def measure_binding_weight(binding: dict[str, object], ctx: JsonContext, path: str, stack: set[str]) -> Generator:
    total, present = yield measure_materialized_weight(binding["value"], ctx, path, stack)
    total += yield measure_attributes_weight(binding.get("attributes"), ctx, path, stack)
    return total, present


def measure_attributes_weight(attributes: object, ctx: JsonContext, path: str, stack: set[str]) -> Generator:
    total = 0
    if isinstance(attributes, list):
        for block in attributes:
            for key, entry in block.get("entries", {}).items():
                entry_path = f"{path}.@.{format_annotation_key(key)}"
                if ctx.projection.includes(entry_path):
                    weight, _ = yield measure_binding_weight(entry, ctx, entry_path, stack)
                    total += weight
    return total


def format_reference_path(path: object) -> str:
    if not isinstance(path, list):
        return ""
    result = ""
    for index, segment in enumerate(path):
        if isinstance(segment, str):
            if index == 0:
                result += segment if is_identifier_safe(segment) else f'["{escape_string(segment)}"]'
            else:
                result += f".{segment}" if is_identifier_safe(segment) else f'.["{escape_string(segment)}"]'
            continue
        if isinstance(segment, int):
            result += f"[{segment}]"
            continue
        if isinstance(segment, dict) and segment.get("type") == "attr":
            key = segment.get("key")
            if isinstance(key, str):
                result += f".@.{key}" if is_identifier_safe(key) else f'.@.["{escape_string(key)}"]'
    return result


def header_field_items(header: dict[str, object]) -> Iterable[tuple[str, object]]:
    fields = header.get("fields")
    if isinstance(fields, dict):
        return fields.items()
    return []


def extract_header_keys(header: dict[str, object] | None) -> list[str]:
    if header is None:
        return []
    return [key for key, _ in header_field_items(header)]


def is_header_event(event: dict[str, object], header_keys: set[str]) -> bool:
    source_plane = event.get("sourcePlane")
    if source_plane in {"header", "body"}:
        return source_plane == "header"
    path = event.get("path")
    if isinstance(path, str) and path.startswith(HEADER_ROOT + "."):
        return True
    key = event.get("key")
    return isinstance(key, str) and (key.startswith("aeon:") or key in header_keys)


def infer_header(aes: object) -> dict[str, object] | None:
    if isinstance(aes, dict):
        header = aes.get("header")
        return header if isinstance(header, dict) else None
    header = getattr(aes, "header", None)
    return header if isinstance(header, dict) else None


def is_top_level_path(path: str) -> bool:
    if path.startswith('$.["'):
        # A quoted descendant can end in the same delimiter.
        try:
            _, end = json.JSONDecoder().raw_decode(path, 3)
        except ValueError:
            return False
        return path[end:] == "]"
    if not path.startswith("$."):
        return False
    suffix = path[2:]
    return all(ch not in suffix for ch in ".[@")


def scoped_top_level_path(scope: str, branch: str, key: str) -> str:
    base = f"$.{branch}" if scope == "full" else "$"
    return append_member_path(base, key)


def format_child_path(base_path: str, key: str) -> str:
    return append_member_path(base_path, key)


def append_member_path(base_path: str, key: str) -> str:
    if is_identifier_safe(key):
        return f"{base_path}.{key}"
    return f'{base_path}.["{escape_string(key)}"]'


def format_annotation_key(key: str) -> str:
    return key if is_identifier_safe(key) else f'["{escape_string(key)}"]'


def escape_string(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


def is_identifier_safe(value: str) -> bool:
    if not value or not value.isascii():
        return False
    if not (value[0].isalpha() or value[0] == "_"):
        return False
    return all(char.isalnum() or char == "_" for char in value[1:])


def normalize_value(value: object) -> object:
    # The serialized AST can contain several Python containers per value
    # level. Copy it without making the call stack depend on that layout.
    pending = []
    active = set()

    def begin(item: object):
        if isinstance(item, dict):
            result, children = {}, iter(item.items())
        elif isinstance(item, list):
            result, children = [], enumerate(item)
        elif is_dataclass(item):
            result = {}
            children = ((field.name, getattr(item, field.name)) for field in fields(item))
        else:
            return item
        if id(item) in active:
            raise ValueError("Circular value during JSON finalization")
        active.add(id(item))
        pending.append((id(item), result, children))
        return result

    root = begin(value)
    while pending:
        identity, output, children = pending[-1]
        try:
            key, child = next(children)
        except StopIteration:
            active.remove(identity)
            pending.pop()
            continue
        if isinstance(output, list):
            output.append(begin(child))
        else:
            output[key] = begin(child)
    return root


def normalize_aes_input(aes: object) -> list[dict[str, object]]:
    if isinstance(aes, list):
        return aes
    if isinstance(aes, dict):
        internal_events = aes.get("internal_events")
        if isinstance(internal_events, list):
            return internal_events
        events = aes.get("events")
        if isinstance(events, list):
            return events
    internal_events = getattr(aes, "internal_events", None)
    if isinstance(internal_events, list):
        return internal_events
    events = getattr(aes, "events", None)
    if isinstance(events, list):
        return events
    raise TypeError("finalize_json expected AES events or a compile result")


def is_descendant_path(path: str, ancestor: str) -> bool:
    suffix = path[len(ancestor):] if path.startswith(ancestor) else None
    if suffix is None:
        return False
    return suffix.startswith((".", "[", "@", "<"))


def normalize_projection_path(path: str) -> str:
    normalized = path

    def replace_segment(match: re.Match[str]) -> str:
        prefix = match.group(1)
        key = match.group(2)
        if is_identifier_safe(key):
            return f"{prefix}{key}"
        return match.group(0)

    normalized = re.sub(r'(\.)\["([^"\\]+)"\]', replace_segment, normalized)
    normalized = re.sub(r'(@)\["([^"\\]+)"\]', replace_segment, normalized)
    root_match = re.fullmatch(r'\$\["([^"\\]+)"\](.*)', normalized)
    if root_match and is_identifier_safe(root_match.group(1)):
        normalized = f"$.{root_match.group(1)}{root_match.group(2)}"
    return normalized


def declared_radix_base(datatype: object) -> int | None:
    return resolve_radix_base_from_datatype(render_datatype(datatype)).base


def render_datatype(datatype: object) -> str | None:
    if isinstance(datatype, str):
        return datatype
    if not isinstance(datatype, dict):
        return None
    name = datatype.get("name")
    if not isinstance(name, str):
        return None
    generic_args = datatype.get("genericArgs")
    generic = ""
    if isinstance(generic_args, list) and all(isinstance(item, str) for item in generic_args):
        if generic_args:
            generic = "<" + ", ".join(generic_args) + ">"
    suffix = ""
    clarifiers = datatype.get("clarifiers")
    if isinstance(clarifiers, list):
        suffix = "[" + ", ".join(format_clarifier(item) for item in clarifiers) + "]" if clarifiers else ""
    else:
        radix_base = datatype.get("radixBase")
        radix = f"[{radix_base}]" if isinstance(radix_base, int) else ""
        separators = datatype.get("separators")
        if isinstance(separators, list):
            suffix = "".join(f"[{item}]" for item in separators if isinstance(item, str))
        suffix = f"{radix}{suffix}"
    return f"{name}{generic}{suffix}"


def exceeds_declared_radix(value: str, base: int) -> bool:
    for char in value:
        if char in "+-.":
            continue
        digit = radix_digit_value(char)
        if digit is None or digit >= base:
            return True
    return False
