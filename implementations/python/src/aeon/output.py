"""Header/prose output. Validate before exposing any covered bytes."""
from __future__ import annotations

from dataclasses import fields, is_dataclass, replace

from ._canonical_ordering import _orders, _Renderer
from .aes import AesError, project_aes, validate_events
from .ast import ObjectNode
from .canonical import format_string, format_symbolic, format_trimtick_line
from .core import CompileOptions, CompileResult, compile_source, resolve_paths
from .errors import CanonicalOrderingError
from .lexer import tokenize
from .parser import RESERVED_NULL_SENTINELS
from .telex import AEON_DOCUMENT_PROJECTION, COMPLETE_AES_PROFILE, format_datatype_descriptor, parse_canonical_path


class OutputError(ValueError):
    def __init__(self, stage, code, path=None, span=None):
        super().__init__(code)
        self.details = dict(stage=stage, code=code, path=path, span=span)

    def diagnostic(self):
        return self.details.copy()


def _unchanged(result: CompileResult, replay: CompileResult) -> bool:
    # Deep dataclass equality can exhaust the stack on a valid document.
    pending = [(result, replay)]
    while pending:
        actual, expected = pending.pop()
        if type(actual) is not type(expected):
            return False
        if is_dataclass(expected):
            # Inspection populates its byte offset cache lazily.
            pending.extend((getattr(actual, f.name), getattr(expected, f.name))
                           for f in fields(expected) if f.name != "_offsets")
        elif isinstance(expected, dict):
            if tuple(actual) != tuple(expected):
                return False
            pending.extend(zip(actual.values(), expected.values()))
        elif isinstance(expected, (list, tuple)):
            if len(actual) != len(expected):
                return False
            pending.extend(zip(actual, expected))
        elif actual != expected:
            return False
    return True


def _emit(source: str | CompileResult, *, gp: bool) -> bytes:
    if isinstance(source, str):
        result = compile_source(source, CompileOptions(target="header-prose", mode="transport" if gp else None))
    elif source._output_input is not None:
        # Only the original source and policy can establish a fresh admission.
        result = compile_source(*source._output_input)
        if not _unchanged(source, result):
            raise OutputError("input", "MODIFIED_COMPILE_RESULT")
    else:
        result = source
    return _emit_checked(result, gp=gp)


def _emit_checked(result: CompileResult, *, gp: bool) -> bytes:
    info = result.inspection
    if info is None:
        raise ValueError("Header/prose inspection required")
    if result.errors:
        raise OutputError(**info.diagnostic(result.errors[0]))
    if info.claim_error:
        error = info.diagnostic(info.claim_error)
        if gp:
            error["stage"] = "claim"
        raise OutputError(**error)
    if result._output_input is None:
        raise OutputError("input", "UNVERIFIED_COMPILE_RESULT")
    doc = result.document
    if doc is None:
        raise OutputError("input", "MISSING_DOCUMENT")
    if gp:
        for index, binding in enumerate(doc.bindings):
            if binding.key != "aeon:envelope" or not binding.datatype or binding.datatype.name != "securityEnvelope":
                continue
            if index != len(doc.bindings) - 1 or not isinstance(binding.value, ObjectNode):
                raise OutputError("envelope", "INVALID_ENVELOPE")
            # Core permits a trailing comma, but GP permits only whitespace and comments.
            tail = tokenize(info.source[binding.span.end.offset:], header_prose=True)
            if tail.errors or any(token.kind not in {"NEWLINE", "EOF"} for token in tail.tokens):
                raise OutputError("envelope", "INVALID_ENVELOPE")
            doc = replace(doc, bindings=doc.bindings[:index])
    resolved, errors = resolve_paths(doc, header_prose=True)
    if errors:
        raise OutputError(**info.diagnostic(errors[0]))
    try:
        return _Renderer(doc, _orders(doc, 1_000_000, resolved), revised=True).render().encode("utf-8")
    except CanonicalOrderingError as error:
        raise OutputError("canonical", error.code, span=info.byte_span(error.span)) from error


def canonical_bytes(source: str | CompileResult) -> bytes:
    return _emit(source, gp=False)


def gp_covered_bytes(source: str | CompileResult) -> bytes:
    return _emit(source, gp=True)


def reconstruct_bytes(
    events: list[dict], *, gp: bool = False, profile: str = COMPLETE_AES_PROFILE,
    projection: str | None = AEON_DOCUMENT_PROJECTION,
) -> bytes:
    """Recompile a complete AES document in authored order, optionally applying GP coverage."""
    validate_events(events, profile=profile, projection=projection)
    if profile != COMPLETE_AES_PROFILE or projection != AEON_DOCUMENT_PROJECTION:
        raise OutputError("aes", "INCOMPLETE_DOCUMENT")
    children = {}
    rows = []
    for row in events:
        plane = "header" if "header" in row else "path"
        address = row[plane]
        path = parse_canonical_path(address)
        parent = path.prefixes[-2] if len(path.prefixes) > 1 else "$"
        segment = path.segments[-1]
        children.setdefault((plane, parent, segment[0] == "attribute"), []).append(address)
        rows.append((len(path.segments), plane, segment, row))

    rendered = {}
    def members(plane, address, attributes=False):
        return ", ".join(rendered.pop((plane, child)) for child in children.get((plane, address, attributes), ()))

    def render(plane, segment, row):
        address = row[plane]
        kind = row["kind"]
        attrs = members(plane, address, True)
        head = "" if segment[0] == "index" else format_string(segment[1])
        if kind == "NodeLiteral":
            head = format_string(row["tag"])
        if "identity" in row:
            head += "\\" + row["identity"] + "\\"
        if attrs:
            head += "@{" + attrs + "}"
        if "datatype" in row:
            descriptor = {field: row[field] for field in ("datatype", "generics", "clarifiers")}
            head += ":" + format_datatype_descriptor(descriptor)
        body = members(plane, address)
        if kind == "NodeLiteral":
            return "<" + head + ("(" + body + ")" if body else "") + ">"
        if kind in {"ObjectNode", "ListNode", "TupleLiteral"}:
            delimiters = {"ObjectNode": "{}", "ListNode": "[]", "TupleLiteral": "()"}[kind]
            value = delimiters[0] + body + delimiters[1]
        elif kind == "ProseLiteral":
            value = ">`" + format_trimtick_line(row["value"]) + "`"
        elif kind == "StringLiteral":
            value = format_string(row["value"])
        elif kind == "SymbolicLiteral":
            value = format_symbolic(row["value"])
        elif kind in {"CloneReference", "PointerReference"}:
            value = ("~" if kind == "CloneReference" else "~>") + row["value"][2:]
        elif kind in {"SeparatorLiteral", "HexLiteral", "RadixLiteral", "EncodingLiteral"}:
            prefix = {"SeparatorLiteral": "^", "HexLiteral": "#", "RadixLiteral": "%", "EncodingLiteral": "&"}
            value = prefix[kind] + row["value"]
        elif kind == "NullLiteral":
            raw = row["value"]
            value = "!" + (raw if raw in RESERVED_NULL_SENTINELS else format_string(raw))
        elif kind in {
            "NumberLiteral", "BooleanLiteral", "InfinityLiteral", "NaNLiteral",
            "ToggleLiteral", "DateLiteral", "TimeLiteral", "DateTimeLiteral", "WTCDateTimeLiteral",
            "SansaAddressLiteral",
        }:
            value = row["value"]
        else:
            raise OutputError("aes", "UNREPRESENTABLE_EVENT", address)
        return (head + " = " if head else "") + value

    # Fold deepest rows first, keeping each parent's authored sibling order.
    for _, plane, segment, row in sorted(rows, key=lambda entry: entry[0], reverse=True):
        rendered[plane, row[plane]] = render(plane, segment, row)
    header = members("header", "$")
    source = (":aeon = {" + header + "}\n" if header else "") + members("path", "$")
    result = compile_source(source, CompileOptions(target="header-prose", mode="transport" if gp else None))
    try:
        # Check envelope placement before canonical ordering can change the authored order.
        data = _emit_checked(result, gp=gp)
    except OutputError as error:
        error.details["span"] = None
        raise
    if project_aes(result) != events:
        raise OutputError("aes", "LOSSY_RECONSTRUCTION")
    return data


def _structural(value) -> bytes:
    if value is None:
        return b"n"
    if isinstance(value, str):
        try:
            data = value.encode("utf-8")
        except UnicodeEncodeError as error:
            raise AesError("AES_INTEGRITY_INVALID_LOGICAL_VALUE", "Invalid Unicode") from error
        return f"s{len(data)}:".encode() + data
    if isinstance(value, list):
        return f"l{len(value)}:".encode() + b"".join(map(_structural, value))
    if isinstance(value, dict):
        # Scalar order is unsigned UTF-8 order, independent of the locale.
        return f"m{len(value)}:".encode() + b"".join(
            _structural(key) + _structural(value[key]) for key in sorted(value)
        )
    raise AesError("AES_INTEGRITY_INVALID_LOGICAL_VALUE", "Expected null, string, list or map")


def aes_integrity_bytes(
    records, *, scope: str, ordering: str, provenance: str, digest: str = "sha256",
    profile: str = COMPLETE_AES_PROFILE, projection: str | None = None,
    nodes: str = "tagged", registered_fields=(),
) -> bytes:
    """Return aes.integrity.v1 bytes, validating both planes before selecting scope."""
    items = list(records)
    validate_events(items, profile=profile, projection=projection, nodes=nodes, registered_fields=registered_fields)
    document = scope == "aes.scope.document.v1"
    if scope != "aes.scope.body.v1" and not (document and projection == AEON_DOCUMENT_PROJECTION):
        raise AesError("AES_INTEGRITY_UNSUPPORTED_SCOPE", "Scope unavailable for this projection")
    if provenance not in {"aes.provenance.included.v1", "aes.provenance.excluded.v1"}:
        raise AesError("AES_INTEGRITY_UNSUPPORTED_PROVENANCE", "Unknown provenance policy")
    if digest != "sha256":
        raise AesError("AES_INTEGRITY_UNSUPPORTED_DIGEST", "Expected sha256")
    covered = [dict(row) for row in items if document or "path" in row]
    if provenance == "aes.provenance.excluded.v1":
        for row in covered:
            row.pop("origin", None)
            row.pop("span", None)
    if ordering == "aes.order.canonical-semantic.v1":
        def address(row):
            return (0, row["header"]) if "header" in row else (1, row["path"])

        if len(set(map(address, covered))) != len(covered):
            raise AesError("AES_INTEGRITY_AMBIGUOUS_CANONICAL_ORDER", "Repeated covered address")
        covered.sort(key=address)
    elif ordering != "aes.order.exact.v1":
        raise AesError("AES_INTEGRITY_UNSUPPORTED_ORDERING", "Unknown ordering policy")
    return b"aes.integrity.v1\x00" + _structural(dict(
        integrity="aes.integrity.v1", events="aes.events.v1", profile=profile, projection=projection,
        ordering=ordering, scope=scope, provenance=provenance, digest=digest, records=covered,
    ))
