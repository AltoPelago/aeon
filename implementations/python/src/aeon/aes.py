"""Header-prose AES. Native paths identify both planes without a root event."""
from __future__ import annotations

from typing import Iterable, Mapping

from .annotations import build_annotation_stream, parse_span
from .core import HEADER_ROOT, CompileResult
from .inspection import Inspection
from .portable import apply_source_provenance, create_source_context, project_portable_events
from .prose import is_valid_prose, normalize_prose
from .telex import AEON_DOCUMENT_PROJECTION, COMPLETE_AES_PROFILE, PARTIAL_AES_PROFILE, _validate_aes_records


class AesError(ValueError):
    def __init__(self, code: str, message: str, path: str | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.path = path

    def diagnostic(self) -> dict[str, object]:
        return dict(stage="aes", code=self.code, path=self.path, span=None)


def validate_aes(records: Iterable[Mapping[str, object]], *, partial: bool = False) -> None:
    """Validate established document records, without AEON datatype or header-field policy."""
    result = _validate_aes_records(
        records, profile=PARTIAL_AES_PROFILE if partial else COMPLETE_AES_PROFILE,
        projection=AEON_DOCUMENT_PROJECTION, header_prose=True,
    )
    if not result["valid"]:
        error = result["diagnostics"][0]
        path = error.get("path")
        if error["code"] in {"AES_INVALID_PATH", "AES_INVALID_HEADER_PATH"}:
            path = None
        raise AesError(error["code"], error["message"], path)


def construct_prose(text: str, *, path: str) -> dict[str, object]:
    return {"path": path, "kind": "ProseLiteral", "value": normalize_prose(text)}


def convert_prose(event: Mapping[str, object]) -> dict[str, object]:
    """Explicitly convert one untyped string. Never reinterpret a declaration."""
    validate_aes([event], partial=True)
    if event["kind"] != "StringLiteral" or "datatype" in event:
        raise AesError("AES_INVALID_VALUE", "Conversion requires an untyped string", event.get("path"))
    return {**event, "kind": "ProseLiteral", "value": normalize_prose(event["value"])}


def _checked_source(result: CompileResult) -> Inspection:
    if result.errors:
        raise result.errors[0]
    if result.inspection is None:
        raise ValueError("Compile with target='header-prose' before projecting this vocabulary")
    return result.inspection


def _records(events, *, with_spans=False):
    records = project_portable_events(events, header_mapping="native", with_literal_spans=with_spans)
    for record in records:
        if record["kind"] == "ProseLiteral" and not is_valid_prose(record.get("value")):
            raise AesError("AES_INVALID_VALUE", "Invalid established prose", record["path"])
    return records


def native_aes(result: CompileResult, *, with_spans: bool = False) -> list[dict[str, object]]:
    """Emit authored-order native records with optional original byte ranges."""
    info = _checked_source(result)
    events = result.internal_events or []
    records = _records(events, with_spans=with_spans)
    for record in records:
        binding = record.pop("span", None)
        if with_spans:
            literal = record.pop("literalSpan")
            record["binding_span"] = info.byte_span(parse_span(binding))
            record["literal_span"] = info.byte_span(parse_span(literal))
    return records


def project_aes(
    result: CompileResult, *, include_headers: bool = True, source_provenance: bool = False,
) -> list[dict[str, object]]:
    """Project one complete document or only its body. Keep literal 'aeon:' text."""
    info = _checked_source(result)
    context = create_source_context(info.source.encode("utf-8")) if source_provenance else None
    events = result.internal_events if include_headers else result.events
    output = []
    for record in _records(events or []):
        if record["path"].startswith(HEADER_ROOT + "."):
            record["header"] = "$" + record.pop("path")[len(HEADER_ROOT):]
        output.append(apply_source_provenance(record, context))
    return output


def inspect_annotations(result: CompileResult) -> list[dict[str, object]]:
    """The expanded wrapper is an annotation target, never an AES event."""
    info = _checked_source(result)
    events = result.internal_events or []
    if info.wrapper_span:
        events = [{"path": HEADER_ROOT, "span": info.wrapper_span.to_json()}, *events]
    records = build_annotation_stream(info.source, events, header_prose=True)
    for record in records:
        record["span"] = info.byte_span(parse_span(record["span"]))
    return records
