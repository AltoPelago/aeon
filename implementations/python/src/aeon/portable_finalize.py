from __future__ import annotations

import json
import math
import re
from dataclasses import field
from typing import Generator, Mapping

from ._compat import dataclass
from .finalize import _NodeProjection, visit
from ._radix import radix_digit_value, resolve_radix_base_from_components
from .telex import (
    AEON_DOCUMENT_PROJECTION,
    COMPLETE_AES_PROFILE,
    TelexLimits,
    parse_canonical_path,
    validate_telex_records,
)


MAX_SAFE_INTEGER = 9_007_199_254_740_991
RESERVED_OBJECT_KEYS = {"@", "$", "$node", "$children", "__proto__", "constructor", "prototype"}


@dataclass(slots=True)
class PortableFinalizeOptions:
    mode: str = "strict"
    scope: str = "payload"
    profile: str = COMPLETE_AES_PROFILE
    projection: str | None = None
    registered_fields: list[str] = field(default_factory=list)
    limits: TelexLimits | Mapping[str, object] | None = None
    max_materialized_weight: int | None = None
    max_reference_depth: int | None = None
    version: int = 1


@dataclass(slots=True)
class _IndexedRecord:
    record: int
    address: str
    segment: tuple[str, str | int]


@dataclass(slots=True)
class _Plane:
    by_address: dict[str, _IndexedRecord] = field(default_factory=dict)
    by_parent: dict[str, list[_IndexedRecord]] = field(default_factory=dict)


class _Context:
    def __init__(self, records: list[dict[str, object]], options: PortableFinalizeOptions) -> None:
        self.records = records
        self.strict = options.mode == "strict"
        self.body = _index_plane(records, "path")
        self.header = _index_plane(records, "header")
        self.errors: list[dict[str, object]] = []
        self.warnings: list[dict[str, object]] = []
        self.max_materialized_weight = options.max_materialized_weight
        self.max_reference_depth = options.max_reference_depth
        self.active_clone_paths: list[str] = []
        self.active_addresses: set[str] = set()
        self.weight_cache: dict[tuple[str, bool, int], int] = {}
        self.materialized_weight = 0

    def report(self, code: str, message: str, path: str, always_error: bool = False) -> None:
        diagnostic = {
            "level": "error" if always_error or self.strict else "warning",
            "code": code,
            "message": message,
            "phaseLabel": "Finalization",
            "path": path,
        }
        (self.errors if always_error or self.strict else self.warnings).append(diagnostic)


def finalize_portable_json(
    records: list[dict[str, object]], options: PortableFinalizeOptions | None = None
) -> dict[str, object]:
    opts = options or PortableFinalizeOptions()
    validation = validate_telex_records(
        records,
        profile=opts.profile,
        projection=opts.projection,
        limits=opts.limits,
        registered_fields=opts.registered_fields, version=opts.version,
    )
    errors = [
        {
            "level": "error",
            "code": item["code"],
            "message": item["message"],
            "phaseLabel": "AES validation",
            **({"path": item["path"]} if item.get("path") is not None else {}),
        }
        for item in validation["diagnostics"]
    ]
    if opts.profile != COMPLETE_AES_PROFILE:
        errors.append(
            {
                "level": "error",
                "code": "FINALIZE_PARTIAL_AES_UNSUPPORTED",
                "message": f"Portable JSON materialization requires '{COMPLETE_AES_PROFILE}', received '{opts.profile}'",
                "phaseLabel": "Finalization",
                "path": "$",
            }
        )
    if errors:
        return {"document": _empty_document(opts.scope), "meta": {"errors": errors}}

    ctx = _Context(records, opts)
    payload = {} if opts.scope == "header" else _materialize_root(False, ctx)
    header = (
        {}
        if opts.scope == "payload" or opts.projection != AEON_DOCUMENT_PROJECTION
        else _materialize_root(True, ctx)
    )
    if opts.scope == "full":
        document: object = {"header": header, "payload": payload}
    elif opts.scope == "header":
        document = header
    else:
        document = payload
    result: dict[str, object] = {"document": document}
    meta: dict[str, object] = {}
    if ctx.errors:
        meta["errors"] = ctx.errors
    if ctx.warnings:
        meta["warnings"] = ctx.warnings
    if meta:
        result["meta"] = meta
    return result


def _empty_document(scope: str) -> dict[str, object]:
    return {"header": {}, "payload": {}} if scope == "full" else {}


def _index_plane(records: list[dict[str, object]], field_name: str) -> _Plane:
    plane = _Plane()
    for index, record in enumerate(records):
        address = record.get(field_name)
        if not isinstance(address, str):
            continue
        try:
            details = parse_canonical_path(address)
        except ValueError:
            continue
        if not details.segments:
            continue
        parent = "$" if len(details.prefixes) == 1 else details.prefixes[-2]
        indexed = _IndexedRecord(index, address, details.segments[-1])
        plane.by_address[address] = indexed
        plane.by_parent.setdefault(parent, []).append(indexed)
    return plane


def _materialize_root(header: bool, ctx: _Context) -> dict[str, object]:
    result: dict[str, object] = {}
    attributes: dict[str, object] = {}
    for child in _structural_children(ctx.header if header else ctx.body, "$"):
        segment_kind, raw_key = child.segment
        if segment_kind != "member":
            continue
        key = str(raw_key)
        if not _safe_member(key, child.address, ctx):
            continue
        result[key] = visit(_materialize_entry(child, ctx, child.address, attributes, key))
    if attributes:
        result["@"] = attributes
    return result


def _materialize_entry(
    indexed: _IndexedRecord, ctx: _Context, output_path: str, attributes: dict[str, object], key: str,
) -> Generator:
    metadata: dict[str, object] = {}
    ctx.active_addresses.add(indexed.address)
    try:
        # Authored node heads precede their children. Clone receivers attach
        # their own attributes after the target value has been admitted.
        is_node = ctx.records[indexed.record]["kind"] == "NodeLiteral"
        if is_node:
            own = yield _attributes_to_json(indexed, ctx, output_path)
        value = yield _materialize_record(indexed, ctx, output_path, metadata)
        if not is_node:
            own = yield _attributes_to_json(indexed, ctx, output_path)
    finally:
        ctx.active_addresses.remove(indexed.address)
    # Only the receiving occurrence attaches attributes. A cloned node
    # retains its tag and children, and takes the receiver's head attributes.
    if isinstance(value, _NodeProjection):
        value = value.fields
        if own:
            value["@"] = own
    elif own:
        metadata.update(own)
    if metadata:
        attributes[key] = metadata
    return value


def _materialize_record(
    indexed: _IndexedRecord, ctx: _Context, output_path: str, metadata: dict[str, object],
    receiver: Mapping[str, object] | None = None,
) -> Generator:
    record = ctx.records[indexed.record]
    if receiver is None:
        receiver = record
    kind = str(record.get("kind", ""))
    value = str(record.get("value", ""))
    if kind in {"StringLiteral", "ProseLiteral"}:
        return value
    if kind == "SymbolicLiteral":
        ctx.report(
            "FINALIZE_JSON_PROFILE_SYMBOL",
            f"Symbol literal is not losslessly representable in the strict JSON profile: {value}",
            output_path,
        )
        return value
    if kind == "NumberLiteral":
        return _number_value(value, output_path, ctx)
    if kind in {"InfinityLiteral", "NaNLiteral"}:
        code = "FINALIZE_JSON_PROFILE_NAN" if kind == "NaNLiteral" else "FINALIZE_JSON_PROFILE_INFINITY"
        ctx.report(code, f"The {kind} value '{value}' is not representable in strict JSON", output_path)
        return value
    if kind == "NullLiteral":
        return _null_value(value, output_path, ctx)
    if kind == "BooleanLiteral":
        return value == "true"
    if kind == "ToggleLiteral":
        return value in {"yes", "on"}
    if kind in {
        "HexLiteral", "EncodingLiteral", "SeparatorLiteral", "SansaAddressLiteral",
        "DateLiteral", "TimeLiteral", "DateTimeLiteral", "WTCDateTimeLiteral",
    }:
        return value
    if kind == "RadixLiteral":
        return _radix_value(receiver, value, output_path, ctx)
    if kind == "ObjectNode":
        return (yield _materialize_object(indexed, ctx, output_path))
    if kind in {"ListNode", "TupleLiteral"}:
        return (yield _materialize_indexed(indexed, ctx, output_path, metadata))
    if kind == "NodeLiteral":
        return (yield _materialize_node(indexed, ctx, output_path, metadata))
    if kind == "CloneReference":
        return (yield _materialize_clone(indexed, ctx, output_path, metadata, receiver))
    if kind == "PointerReference":
        token = _reference_token("~>", value)
        ctx.report("FINALIZE_UNRESOLVED_REFERENCE", f"Pointer reference remains symbolic during JSON materialization: {token}", output_path)
        return token
    ctx.report("FINALIZE_UNSUPPORTED_AES_KIND", f"Unsupported portable AES kind '{kind}'", output_path, True)
    return None


def _materialize_object(indexed: _IndexedRecord, ctx: _Context, output_path: str) -> Generator:
    result: dict[str, object] = {}
    attributes: dict[str, object] = {}
    for child in _structural_children(_plane_for(indexed, ctx), indexed.address):
        if child.segment[0] != "member":
            continue
        key = str(child.segment[1])
        child_path = _descendant_path(indexed, child, output_path)
        if not _safe_member(key, child_path, ctx):
            continue
        result[key] = yield _materialize_entry(child, ctx, child_path, attributes, key)
    if attributes:
        result["@"] = attributes
    return result


def _materialize_indexed(
    indexed: _IndexedRecord, ctx: _Context, output_path: str, metadata: dict[str, object],
) -> Generator:
    children = [item for item in _structural_children(_plane_for(indexed, ctx), indexed.address) if item.segment[0] == "index"]
    children.sort(key=lambda item: int(item.segment[1]))
    result: list[object] = []
    items: dict[str, object] = {}
    for child in children:
        if child.segment[1] != len(result):
            ctx.report("FINALIZE_NON_CONTIGUOUS_INDEX", f"Indexed AES container cannot materialize non-contiguous index {child.segment[1]}", output_path, True)
            continue
        child_path = _descendant_path(indexed, child, output_path)
        result.append((yield _materialize_entry(child, ctx, child_path, items, str(len(result)))))
    if items:
        metadata["@items"] = items
    return result


def _materialize_node(
    indexed: _IndexedRecord, ctx: _Context, output_path: str, metadata: dict[str, object],
) -> Generator:
    result: dict[str, object] = {"$node": ctx.records[indexed.record]["tag"]}
    result["$children"] = yield _materialize_indexed(indexed, ctx, output_path, metadata)
    return _NodeProjection(result)


def _materialize_clone(
    indexed: _IndexedRecord,
    ctx: _Context,
    output_path: str,
    metadata: dict[str, object],
    receiver: Mapping[str, object],
) -> Generator:
    target_path = str(ctx.records[indexed.record].get("value", ""))
    target = ctx.body.by_address.get(target_path)
    if target is None:
        token = _reference_token("~", target_path)
        ctx.report("FINALIZE_UNRESOLVED_REFERENCE", f"Clone reference target is unavailable: {token}", output_path)
        return token
    if target_path in ctx.active_clone_paths or target_path in ctx.active_addresses:
        ctx.report("REFERENCE_CYCLE", f"Reference cycle detected during JSON materialization: '{target_path}'", output_path, True)
        return _reference_token("~", target_path)
    observed_depth = len(ctx.active_clone_paths) + 1
    if ctx.max_reference_depth is not None and observed_depth > ctx.max_reference_depth:
        ctx.report("FINALIZE_REFERENCE_DEPTH_EXCEEDED", f"Reference materialization depth {observed_depth} exceeds maxReferenceDepth {ctx.max_reference_depth}", output_path, True)
        return _reference_token("~", target_path)
    if ctx.max_materialized_weight is not None and not ctx.active_clone_paths:
        weight = yield _measure_weight(target, ctx, set(), depth=1)
        observed = ctx.materialized_weight + weight
        if observed > ctx.max_materialized_weight:
            ctx.report("FINALIZE_REFERENCE_BUDGET_EXCEEDED", f"Reference materialization budget exceeded for '{target_path}' (budget=maxMaterializedWeight, observed={observed}, limit={ctx.max_materialized_weight})", output_path, True)
            return _reference_token("~", target_path)
        ctx.materialized_weight = observed
    ctx.active_clone_paths.append(target_path)
    try:
        return (yield _materialize_record(target, ctx, output_path, metadata, receiver))
    finally:
        ctx.active_clone_paths.pop()


def _measure_weight(
    indexed: _IndexedRecord, ctx: _Context, stack: set[str], depth: int, *, member: bool = False,
) -> Generator:
    """Reserve one expanded tree. A direct target excludes its own attributes."""
    if indexed.address in stack or indexed.address in ctx.active_addresses:
        return 0
    key = (indexed.address, member, depth if ctx.max_reference_depth is not None else 0)
    if key in ctx.weight_cache:
        return ctx.weight_cache[key]
    stack.add(indexed.address)
    kind = ctx.records[indexed.record].get("kind")
    plane = _plane_for(indexed, ctx)
    weight = 1
    if kind == "CloneReference":
        target = ctx.body.by_address.get(str(ctx.records[indexed.record].get("value", "")))
        # Keep the symbolic record charge if the next hop is denied.
        if target and (ctx.max_reference_depth is None or depth < ctx.max_reference_depth):
            weight = yield _measure_weight(target, ctx, stack, depth + 1)
    else:
        for child in _structural_children(plane, indexed.address):
            weight += yield _measure_weight(child, ctx, stack, depth, member=True)
    if member:
        for attr in _attribute_children(plane, indexed.address):
            weight += yield _measure_weight(attr, ctx, stack, depth, member=True)
    stack.remove(indexed.address)
    ctx.weight_cache[key] = min(weight, ctx.max_materialized_weight + 1)
    return ctx.weight_cache[key]


def _attributes_to_json(indexed: _IndexedRecord, ctx: _Context, output_path: str) -> Generator:
    result: dict[str, object] = {}
    nested: dict[str, object] = {}
    for child in _attribute_children(_plane_for(indexed, ctx), indexed.address):
        key = str(child.segment[1])
        child_path = _descendant_path(indexed, child, output_path)
        if not _safe_member(key, child_path, ctx, attribute=True):
            continue
        result[key] = yield _materialize_entry(child, ctx, child_path, nested, key)
    if nested:
        result["@"] = nested
    return result or None


# A cloned descendant keeps its suffix from the input stream.
def _descendant_path(parent: _IndexedRecord, child: _IndexedRecord, output_path: str) -> str:
    if output_path == parent.address:
        return child.address
    return output_path + child.address[len(parent.address):]


def _structural_children(plane: _Plane, parent: str) -> list[_IndexedRecord]:
    return [item for item in plane.by_parent.get(parent, []) if item.segment[0] != "attribute"]


def _attribute_children(plane: _Plane, parent: str) -> list[_IndexedRecord]:
    return [item for item in plane.by_parent.get(parent, []) if item.segment[0] == "attribute"]


def _plane_for(indexed: _IndexedRecord, ctx: _Context) -> _Plane:
    return ctx.header if "header" in ctx.records[indexed.record] else ctx.body


def _number_value(value: str, path: str, ctx: _Context) -> object:
    normalized = value.replace("_", "")
    try:
        if re.fullmatch(r"[+-]?[0-9]+", normalized):
            number: int | float = int(normalized)
        else:
            number = float(normalized)
        if not math.isfinite(number) or abs(number) > MAX_SAFE_INTEGER:
            raise ValueError
        return number
    except ValueError:
        ctx.report("FINALIZE_UNSAFE_NUMBER", f"Numeric literal is not safely representable in JSON: {value}", path)
        return value


def _null_value(value: str, path: str, ctx: _Context) -> object:
    if value == "none":
        return None
    ctx.report("FINALIZE_JSON_PROFILE_NULL", f"Null literal is not losslessly representable in strict JSON: {value}", path)
    if value in {"notSet", "notApplicable", "tombstone"}:
        return f"!{value}"
    return "!" + json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _radix_value(record: Mapping[str, object], value: str, path: str, ctx: _Context) -> str:
    normalized = value.replace("_", "")
    resolved = resolve_radix_base_from_components(record.get("datatype"), record.get("clarifiers", []))
    base = resolved.base
    if resolved.invalid:
        ctx.report("FINALIZE_INVALID_RADIX_BASE", "Invalid declared radix base: expected one integral number from 2 to 64", path)
    elif base is not None:
        for char in normalized:
            digit = radix_digit_value(char)
            if char not in "+-." and (digit is None or digit >= base):
                ctx.report("FINALIZE_INVALID_RADIX_BASE", f"Radix literal exceeds declared radix {base}: %{normalized}", path)
                break
    return normalized


def _safe_member(key: str, path: str, ctx: _Context, *, attribute: bool = False) -> bool:
    if key not in RESERVED_OBJECT_KEYS and not (attribute and key in {"@items", "@sourceItems"}):
        return True
    ctx.report("FINALIZE_RESERVED_KEY", f"Reserved key: {key}", path, True)
    return False


def _reference_token(prefix: str, target: str) -> str:
    return prefix + (target[2:] if target.startswith("$.") else target)
