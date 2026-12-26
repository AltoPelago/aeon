"""Lossless source entry points and observations for the header-prose target."""
from __future__ import annotations

import codecs
from array import array
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Iterable

from .errors import AeonError, InputSizeExceededError
from .spans import Position, Span

if TYPE_CHECKING:
    from .core import CompileOptions, CompileResult


@dataclass(slots=True)
class Inspection:
    source: str = ""
    format_id: str | None = None
    header_present: bool | None = None
    wrapper_span: Span | None = None
    declared_mode: str | None = None
    effective_mode: str | None = None
    mode_source: str | None = None
    version: str | None = None
    version_support: str = "undiscovered"
    claim: str = "absent"
    claim_error: AeonError | None = None
    _offsets: array | None = field(default=None, repr=False)

    def byte_span(self, span: Span) -> list[int]:
        """Map parser code points to original UTF-8. Invalid input already uses carrier offsets."""
        if self.source.isascii():
            return [span.start.offset, span.end.offset]
        if self._offsets is None:
            self._offsets = array("Q", [0])
            for c in self.source:
                self._offsets.append(self._offsets[-1] + len(c.encode("utf-8")))
        return [self._offsets[span.start.offset], self._offsets[span.end.offset]]

    def diagnostic(self, error: AeonError) -> dict[str, object]:
        return dict(stage=error.stage, code=error.code, path=error.path, span=self.byte_span(error.span))

    def metadata(self) -> dict[str, object]:
        return dict(
            format_id=self.format_id, header_present=self.header_present,
            declared_mode=self.declared_mode, effective_mode=self.effective_mode,
            mode_source=self.mode_source, version=self.version, version_support=self.version_support,
            claim=self.claim, claim_error=self.diagnostic(self.claim_error) if self.claim_error else None,
        )


def input_error(code: str, start: int, end: int) -> CompileResult:
    from .core import CompileResult

    span = Span(Position(1, start + 1, start), Position(1, end + 1, end))
    error = AeonError("Invalid Unicode input", span, code, stage="input")
    return CompileResult([], [error], inspection=Inspection())


class ByteReader:
    """Incremental strict UTF-8 decoder. Each finish consumes and resets one frame."""

    def __init__(self, options: CompileOptions | None = None):
        from .core import CompileOptions

        self.options = options or CompileOptions()
        self._reset()

    def _reset(self) -> None:
        self._decoder = codecs.getincrementaldecoder("utf-8")("strict")
        self._parts: list[str] = []
        self._count = 0
        self._invalid: tuple[int, int, int] | None = None

    def _extend_invalid(self, data: bytes) -> None:
        # Report the entire ill-formed sequence, even when its bytes straddle chunks.
        start, end, limit = self._invalid
        for b in data:
            if end == limit or not 0x80 <= b <= 0xbf:
                limit = end
                break
            end += 1
        self._invalid = start, end, limit

    def feed(self, chunk: bytes) -> None:
        previous = self._count
        self._count += len(chunk)
        if self.options.max_input_bytes is not None and self._count > self.options.max_input_bytes:
            self._parts.clear()
            return
        if self._invalid:
            self._extend_invalid(chunk)
            return
        buffered, _ = self._decoder.getstate()
        try:
            piece = self._decoder.decode(chunk)
        except UnicodeDecodeError as exc:
            start = previous - len(buffered) + exc.start
            lead = exc.object[exc.start]
            width = 4 if 0xf0 <= lead < 0xf8 else 3 if 0xe0 <= lead < 0xf0 else 2 if 0xc0 <= lead < 0xe0 else 1
            self._invalid = start, start + 1, start + width
            self._extend_invalid(exc.object[exc.start + 1:])
            self._parts.clear()
        else:
            if piece:
                self._parts.append(piece)

    def finish(self) -> CompileResult:
        from .core import CompileResult, compile_source

        try:
            limit = self.options.max_input_bytes
            if limit is not None and self._count > limit:
                zero = Position(1, 1, 0)
                error = InputSizeExceededError(self._count, limit, Span(zero, zero))
                return CompileResult([], [error], inspection=Inspection())
            if self._invalid:
                return input_error("INVALID_UTF8", *self._invalid[:2])
            try:
                self._decoder.decode(b"", final=True)
            except UnicodeDecodeError as exc:
                return input_error("INVALID_UTF8", self._count - len(exc.object), self._count)
            return compile_source("".join(self._parts), self.options)
        finally:
            self._reset()


def compile_bytes(data: bytes, options: CompileOptions | None = None) -> CompileResult:
    reader = ByteReader(options)
    reader.feed(data)
    return reader.finish()


def compile_utf16(units: Iterable[int], options: CompileOptions | None = None) -> CompileResult:
    """Host-unit offsets apply only to a failed UTF-16 decode."""
    from .core import compile_source

    data = b"".join(unit.to_bytes(2, "little") for unit in units)
    try:
        text = data.decode("utf-16-le")
    except UnicodeDecodeError as exc:
        return input_error("INVALID_UNICODE_SCALAR", exc.start // 2, exc.end // 2)
    return compile_source(text, options)
