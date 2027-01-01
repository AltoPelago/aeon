from __future__ import annotations

import json
from dataclasses import dataclass
from os import PathLike
from pathlib import Path
from typing import Any, Literal

from . import _native
from ._loading import LoadedDocument, LoadedTelexDocument
from ._models import CompileResult, Diagnostic, Event, Position, Span
from .errors import CompileError, NativeError, TelexError


Target = Literal["header-prose", "legacy"]


def _legacy(target: Target) -> bool:
    if target not in ("header-prose", "legacy"):
        raise ValueError("target must be 'header-prose' or 'legacy'")
    return target == "legacy"


def compile(source: str, *, target: Target = "header-prose") -> CompileResult:
    """Compile one complete AEON source string with the native Rust engine."""

    try:
        result = _native.compile_native(source, _legacy(target))
    except RuntimeError as error:
        raise NativeError(str(error)) from error
    return result


def compile_to_telex(source: str, *, target: Target = "header-prose") -> bytes:
    """Compile AEON to encoded AES/Telex without per-event Python objects."""

    try:
        ok, payload = _native.compile_telex(source, _legacy(target))
    except RuntimeError as error:
        raise NativeError(str(error)) from error
    if ok:
        return payload
    diagnostics = tuple(_diagnostic(item) for item in json.loads(payload))
    raise CompileError(diagnostics)


def canonicalize(
    source: str,
    *,
    target: Target = "header-prose",
    ordering: Literal["lexical-v1", "reference-safe-v1"] = "reference-safe-v1",
    max_ordering_edges: int = 1_000_000,
    max_attribute_depth: int = 1,
) -> str:
    """Canonicalize natively with reference-safe ordering (canonical CTS 0.4).

    Invalid options raise ValueError. Source/ordering failures raise CompileError
    without partial text. Limits affect only the reference-safe contract;
    lexical-v1 requires target="legacy".
    """

    _validate_canonical_options(ordering, max_ordering_edges, max_attribute_depth)

    try:
        ok, payload = _native.canonicalize_native(
            source, ordering, max_ordering_edges, max_attribute_depth, _legacy(target),
        )
    except RuntimeError as error:
        raise NativeError(str(error)) from error
    if ok:
        return payload.decode("utf-8")
    raise CompileError(_diagnostic(item) for item in json.loads(payload))


@dataclass(frozen=True, slots=True)
class CanonicalWarning:
    code: str
    message: str
    span: Span


def canonicalize_with_newline_warnings(
    source: str,
    *,
    target: Target = "header-prose",
    ordering: Literal["lexical-v1", "reference-safe-v1"] = "reference-safe-v1",
    max_ordering_edges: int = 1_000_000,
    max_attribute_depth: int = 1,
) -> tuple[str, CanonicalWarning | None]:
    """Return canonical text and an optional advisory for a decoded CRLF or bare CR."""
    _validate_canonical_options(ordering, max_ordering_edges, max_attribute_depth)
    try:
        ok, payload, warning = _native.canonicalize_with_newline_warnings_native(
            source, ordering, max_ordering_edges, max_attribute_depth, _legacy(target),
        )
    except RuntimeError as error:
        raise NativeError(str(error)) from error
    if not ok:
        raise CompileError(_diagnostic(item) for item in json.loads(payload))
    if warning is None:
        return payload.decode("utf-8"), None
    data = json.loads(warning)
    return payload.decode("utf-8"), CanonicalWarning(data["code"], data["message"], _span(data["span"]))


def _validate_canonical_options(ordering: str, max_ordering_edges: int, max_attribute_depth: int) -> None:
    if ordering not in ("lexical-v1", "reference-safe-v1"):
        raise ValueError("unknown canonical ordering")
    for name, value in (("max_ordering_edges", max_ordering_edges), ("max_attribute_depth", max_attribute_depth)):
        if type(value) is not int or not 0 <= value <= 2**53 - 1:
            raise ValueError(f"{name} must be a non-negative safe integer (not bool)")


def canonicalize_telex(source: str | bytes, *, target: Target = "header-prose") -> str:
    """Decode and re-encode a Telex stream in canonical form."""

    text = _text(source)
    try:
        ok, payload = _native.canonicalize_telex_native(text, _legacy(target))
    except RuntimeError as error:
        raise NativeError(str(error)) from error
    if ok:
        return payload.decode("utf-8")
    error = json.loads(payload)
    raise TelexError((error,))


def load_text(
    source: str,
    *,
    target: Target = "header-prose",
    mode: str = "strict",
    scope: str = "payload",
    schema: str | None = None,
    schema_file: str | PathLike[str] | None = None,
) -> LoadedDocument:
    """Compile and JSON-materialise AEON while retaining all reports."""

    try:
        payload = json.loads(
            _native.load_json(source, mode, scope, _schema_text(schema, schema_file), _legacy(target))
        )
    except RuntimeError as error:
        raise NativeError(str(error)) from error
    finalization = payload.get("finalization") or {}
    return LoadedDocument(
        source=source,
        compile=_compile_result(payload["compile"]),
        document=payload.get("document"),
        finalization_errors=tuple(
            _diagnostic(item) for item in finalization.get("errors", ())
        ),
        finalization_warnings=tuple(
            _diagnostic(item) for item in finalization.get("warnings", ())
        ),
        validation=payload.get("validation"),
        schema_error=payload.get("schemaError"),
    )


def load_file(
    path: str | PathLike[str],
    *,
    target: Target = "header-prose",
    max_input_bytes: int | None = None,
    mode: str = "strict",
    scope: str = "payload",
    schema: str | None = None,
    schema_file: str | PathLike[str] | None = None,
) -> LoadedDocument:
    """Read, compile, and JSON-materialise an UTF-8 AEON file."""

    return load_text(
        _read_file(path, target, max_input_bytes, telex=False),
        target=target,
        mode=mode,
        scope=scope,
        schema=schema,
        schema_file=schema_file,
    )


def load_telex_text(
    source: str | bytes,
    *,
    target: Target = "header-prose",
    mode: str = "strict",
    scope: str = "payload",
    schema: str | None = None,
    schema_file: str | PathLike[str] | None = None,
) -> LoadedTelexDocument:
    """Decode, validate, and JSON-materialise a complete Telex stream."""

    text = _text(source)
    try:
        payload = json.loads(
            _native.load_telex_json(text, mode, scope, _schema_text(schema, schema_file), _legacy(target))
        )
    except RuntimeError as error:
        raise NativeError(str(error)) from error
    finalization = payload.get("finalization") or {}
    return LoadedTelexDocument(
        source=text,
        document=payload.get("document"),
        finalization_errors=tuple(
            _diagnostic(item) for item in finalization.get("errors", ())
        ),
        finalization_warnings=tuple(
            _diagnostic(item) for item in finalization.get("warnings", ())
        ),
        validation=payload.get("validation"),
        error_kind=payload.get("errorKind"),
        error=payload.get("error"),
    )


def load_telex_file(
    path: str | PathLike[str],
    *,
    target: Target = "header-prose",
    max_input_bytes: int | None = None,
    mode: str = "strict",
    scope: str = "payload",
    schema: str | None = None,
    schema_file: str | PathLike[str] | None = None,
) -> LoadedTelexDocument:
    """Read and load an UTF-8 Telex file."""

    return load_telex_text(
        _read_file(path, target, max_input_bytes, telex=True),
        target=target,
        mode=mode,
        scope=scope,
        schema=schema,
        schema_file=schema_file,
    )


def _read_file(
    path: str | PathLike[str], target: Target, limit: int | None, *, telex: bool
) -> str:
    legacy = _legacy(target)
    if limit is not None and (type(limit) is not int or limit < 0):
        raise ValueError("max_input_bytes must be a non-negative integer or None")
    if telex:
        ceiling = _native.TELEX_MAX_INPUT_BYTES
        limit = ceiling if limit is None else min(limit, ceiling)
    if limit is None:
        with Path(path).open(encoding="utf-8", newline=None if legacy else "") as file:
            return file.read()

    # Raw reads avoid TextIOWrapper read-ahead and count CRLF before translation.
    data = bytearray()
    with Path(path).open("rb", buffering=0) as file:
        while chunk := file.read(min(65536, limit + 1 - len(data))):
            data.extend(chunk)
            if len(data) > limit:
                raise ValueError(f"INPUT_SIZE_EXCEEDED: file exceeds {limit} bytes")
    text = data.decode("utf-8")
    return text.replace("\r\n", "\n").replace("\r", "\n") if legacy else text


def _text(source: str | bytes) -> str:
    return source.decode("utf-8") if isinstance(source, bytes) else source


def _schema_text(
    schema: str | None, schema_file: str | PathLike[str] | None
) -> str | None:
    if schema is not None and schema_file is not None:
        raise ValueError("schema and schema_file are mutually exclusive")
    if schema_file is not None:
        return Path(schema_file).read_text(encoding="utf-8")
    return schema


def _compile_result(payload: dict[str, Any]) -> CompileResult:
    return CompileResult(
        header_present=payload.get("headerPresent"),
        events=tuple(_event(item) for item in payload["events"]),
        warnings=tuple(_diagnostic(item) for item in payload["warnings"]),
        errors=tuple(_diagnostic(item) for item in payload["errors"]),
    )


def _compile_result_packed(payload: tuple[Any, Any, Any]) -> CompileResult:
    events, warnings, errors = payload
    return CompileResult(
        events=tuple(_event_packed(item) for item in events),
        warnings=tuple(_diagnostic_packed(item) for item in warnings),
        errors=tuple(_diagnostic_packed(item) for item in errors),
    )


def _event_packed(payload: tuple[Any, ...]) -> Event:
    path, key, source_plane, datatype, value_type, structural_id, span = payload
    return Event(
        path=path,
        key=key,
        source_plane=source_plane,
        datatype=datatype,
        value_type=value_type,
        structural_id=structural_id,
        span=_span_packed(span),
    )


def _diagnostic_packed(payload: tuple[Any, ...]) -> Diagnostic:
    code, message, path, span, phase = payload
    return Diagnostic(
        code=code,
        message=message,
        path=path,
        span=_span_packed(span) if span is not None else None,
        phase=phase,
    )


def _span_packed(payload: tuple[int, int, int, int, int, int]) -> Span:
    start_line, start_column, start_offset, end_line, end_column, end_offset = payload
    return Span(
        start=Position(line=start_line, column=start_column, offset=start_offset),
        end=Position(line=end_line, column=end_column, offset=end_offset),
    )


def _event(payload: dict[str, Any]) -> Event:
    return Event(
        path=payload["path"],
        key=payload["key"],
        source_plane=payload["sourcePlane"],
        datatype=payload.get("datatype"),
        value_type=payload["valueType"],
        structural_id=payload.get("structuralId"),
        span=_span(payload["span"]),
    )


def _diagnostic(payload: dict[str, Any]) -> Diagnostic:
    span = payload.get("span")
    return Diagnostic(
        code=payload["code"],
        message=payload["message"],
        path=payload.get("path"),
        span=_span(span) if span is not None else None,
        phase=payload.get("phase"),
    )


def _span(payload: dict[str, Any]) -> Span:
    return Span(start=_position(payload["start"]), end=_position(payload["end"]))


def _position(payload: dict[str, Any]) -> Position:
    return Position(
        line=payload["line"],
        column=payload["column"],
        offset=payload["offset"],
    )
