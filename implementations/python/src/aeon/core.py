from __future__ import annotations

from dataclasses import field, fields, is_dataclass, replace
import json
import re

from typing import Callable, Iterator

from ._compat import dataclass
from ._numbers import format_clarifier
from ._radix import radix_base_from_number
from .ast import (
    Attribute,
    AttributeEntry,
    AttributePathSegment,
    Binding,
    CloneReference,
    DateTimeLiteral,
    Document,
    EncodingLiteral,
    Header,
    HexLiteral,
    ListNode,
    NodeLiteral,
    NumberLiteral,
    ObjectNode,
    PointerReference,
    ProseLiteral,
    RadixLiteral,
    SeparatorLiteral,
    SymbolicLiteral,
    StringLiteral,
    TupleLiteral,
    TypedValue,
    TypeAnnotation,
    Value,
)
from .errors import (
    AeonError,
    AttributeDepthExceededError,
    CustomToggleAliasNotAllowedError,
    CustomDatatypeNotAllowedError,
    DatatypeLiteralMismatchError,
    DuplicateCanonicalPathError,
    ForwardReferenceError,
    InvalidNodeDatatypeError,
    MissingReferenceTargetError,
    SelfReferenceError,
    SyntaxError,
    EventCountExceededError,
    InputSizeExceededError,
    ResourceLimitExceededError,
    UntypedToggleLiteralError,
    UntypedValueInStrictModeError,
)
from .lexer import tokenize
from .parser import STANDARD_FIELDS, parse_tokens
from .inspection import Inspection, input_error
from .preamble import inspect_file_preamble
from .spans import Position, Span

HEADER_ROOT = '$.<"aeon">'


@dataclass(slots=True)
class CompileOptions:
    recovery: bool = False
    max_attribute_depth: int = 1
    max_clarifier_values: int | None = None
    # Deprecated compatibility alias for max_clarifier_values.
    max_separator_depth: int = 1
    max_generic_depth: int = 2
    max_generic_arguments: int = 32
    max_datatype_components: int = 64
    max_value_nesting_depth: int | None = None
    # Deprecated compatibility alias for max_value_nesting_depth.
    max_nesting_depth: int = 256
    max_path_depth: int = 1024
    max_string_codepoints: int = 1_048_576
    max_key_segment_codepoints: int = 1024
    max_list_items: int = 65_536
    max_tuple_items: int = 65_536
    max_path_characters: int = 8192
    max_numeric_literal_characters: int = 1024
    max_structured_comment_characters: int = 1_048_576
    datatype_policy: str | None = None
    profile: str | None = None
    # External mode policy leaves the authored mode claim intact.
    mode: str | None = None
    max_input_bytes: int | None = None
    max_events: int | None = None
    target: str = "header-prose"
    track_non_lf_strings: bool = False

    def effective_max_clarifier_values(self) -> int:
        return self.max_separator_depth if self.max_clarifier_values is None else self.max_clarifier_values

    def effective_max_value_nesting_depth(self) -> int:
        return self.max_nesting_depth if self.max_value_nesting_depth is None else self.max_value_nesting_depth


@dataclass(slots=True)
class CompileResult:
    events: list[dict[str, object]]
    errors: list[AeonError]
    internal_events: list[dict[str, object]] | None = None
    header: dict[str, object] | None = None
    warnings: list[dict[str, object]] = field(default_factory=list)
    inspection: Inspection | None = None

    non_lf_string_span: Span | None = field(default=None, kw_only=True)
    document: Document | None = field(default=None, repr=False, compare=False)
    _datatype_limits: dict[str, int] = field(default_factory=dict, init=False, repr=False, compare=False)
    _output_input: tuple[str, CompileOptions] | None = field(default=None, init=False, repr=False, compare=False)

    def conformance_errors(self) -> list[AeonError]:
        """Default pre-schema gate. An override cannot waive an authored claim."""
        if self.errors:
            return self.errors
        if self.inspection and self.inspection.claim_error:
            return [self.inspection.claim_error]
        return []


@dataclass(slots=True, frozen=True)
class CanonicalSegment:
    type: str
    key: str | None = None
    index: int | None = None


@dataclass(slots=True, frozen=True)
class CanonicalPath:
    segments: tuple[CanonicalSegment, ...]


@dataclass(slots=True)
class ResolvedBinding:
    path: CanonicalPath
    key: str
    value: Value
    span: Span
    datatype: str | None
    annotations: dict[str, dict[str, object]] | None
    structural_id: str | None
    source_plane: str
    descriptor: TypeAnnotation | None = None


RESERVED_KIND_MAP = {
    "string": ("StringLiteral",),
    "boolean": ("BooleanLiteral",),
    "bool": ("BooleanLiteral",),
    "toggle": ("ToggleLiteral",),
    "infinity": ("InfinityLiteral",),
    "nan": ("NaNLiteral",),
    "null": ("NullLiteral",),
    "hex": ("HexLiteral",),
    "date": ("DateLiteral",),
    "time": ("TimeLiteral",),
    "datetime": ("DateTimeLiteral",),
    "wtc": ("WTCDateTimeLiteral",),
    "tuple": ("TupleLiteral",),
    "triple": ("TupleLiteral",),
    "list": ("ListNode",),
    "object": ("ObjectNode",),
    "obj": ("ObjectNode",),
    "envelope": ("ObjectNode",),
    "o": ("ObjectNode",),
    "node": ("NodeLiteral",),
    "trimtick": ("TrimtickStringLiteral",),
    "prose": ("TrimtickStringLiteral",),
    "encoding": ("EncodingLiteral",),
    "base64": ("EncodingLiteral",),
    "embed": ("EncodingLiteral",),
    "inline": ("EncodingLiteral",),
    "radix": ("RadixLiteral",),
    "decimal": ("RadixLiteral",),
    "radix2": ("RadixLiteral",),
    "radix6": ("RadixLiteral",),
    "radix8": ("RadixLiteral",),
    "radix12": ("RadixLiteral",),
    "radix16": ("RadixLiteral",),
    "sep": ("SeparatorLiteral",),
    "kadot": ("SeparatorLiteral",),
    "symbol": ("SymbolicLiteral",),
    "sansa": ("SansaAddressLiteral",),
}

NUMERIC_TYPES = {
    "number",
    "n",
    "int",
    "int8",
    "int16",
    "int32",
    "int64",
    "uint",
    "uint8",
    "uint16",
    "uint32",
    "uint64",
    "float",
    "float32",
    "float64",
}


def compile_source(source: str, options: CompileOptions | None = None) -> CompileResult:
    opts = options or CompileOptions()
    if opts.target == "legacy":
        return _compile(source, opts, None)
    if opts.target != "header-prose":
        raise ValueError(f"Unsupported target: {opts.target}")
    if opts.datatype_policy not in {None, "allow_custom", "reserved_only"}:
        raise ValueError(f"Unsupported datatype policy: {opts.datatype_policy}")
    if opts.mode not in {None, "transport", "custom", "strict"}:
        raise ValueError(f"Unsupported mode: {opts.mode}")
    try:
        byte_length = len(source.encode("utf-8"))
    except UnicodeEncodeError as exc:
        return input_error("INVALID_UNICODE_SCALAR", exc.start, exc.start + 1)
    info = Inspection(source=source)
    # The revised target is fail-closed. No recovered partial stream is publishable.
    effective = replace(opts, recovery=False)
    try:
        result = _compile(source, effective, info, byte_length)
    except RecursionError:
        # Caller-raised descriptor budgets can exceed the host parser stack.
        error = AeonError("Compilation exceeded the Python stack limit", None, "UNSAFE_MAX_NESTING_DEPTH")
        return CompileResult([], [error], inspection=info)
    result.inspection = info
    result._datatype_limits = {
        "max_generic_depth": effective.max_generic_depth,
        "max_generic_arguments": effective.max_generic_arguments,
        "max_clarifier_values": effective.effective_max_clarifier_values(),
        "max_datatype_components": effective.max_datatype_components,
    }
    if not result.conformance_errors():
        result._output_input = source, effective
    return result


def _compile(source: str, opts: CompileOptions, info: Inspection | None, byte_length: int | None = None) -> CompileResult:
    revised = info is not None
    warnings = compile_portability_warnings(opts)
    if opts.max_input_bytes is not None:
        actual_bytes = byte_length if byte_length is not None else len(source.encode("utf-8"))
        if actual_bytes > opts.max_input_bytes:
            # Legacy diagnostics anchored the frame at the beginning of the source.
            span = None
            if not revised:
                zero = Position(line=1, column=1, offset=0)
                span = Span(start=zero, end=zero)
            error = InputSizeExceededError(actual_bytes, opts.max_input_bytes, span)
            return CompileResult(events=[], errors=[error], warnings=warnings)
    if revised:
        info.format_id = inspect_file_preamble(source, target=opts.target).format
    lex_result = tokenize(source, header_prose=revised)
    if lex_result.errors and not opts.recovery:
        return CompileResult(events=[], errors=lex_result.errors, warnings=warnings)

    parse_result = parse_tokens(
        source,
        lex_result.tokens,
        header_prose=revised,
        track_non_lf_strings=opts.track_non_lf_strings,
        max_events=opts.max_events,
        max_path_depth=opts.max_path_depth,
        max_path_characters=opts.max_path_characters,
        max_string_codepoints=opts.max_string_codepoints,
        max_numeric_literal_characters=opts.max_numeric_literal_characters,
        max_key_segment_codepoints=opts.max_key_segment_codepoints,
        max_list_items=opts.max_list_items,
        max_tuple_items=opts.max_tuple_items,
        max_clarifier_values=opts.effective_max_clarifier_values(),
        max_generic_depth=opts.max_generic_depth,
        max_generic_arguments=opts.max_generic_arguments,
        max_datatype_components=opts.max_datatype_components,
        max_attribute_depth=opts.max_attribute_depth,
        max_value_nesting_depth=opts.effective_max_value_nesting_depth(),
    )
    parse_errors = [coerce_error(error) for error in parse_result.errors]
    if parse_errors and not opts.recovery:
        return CompileResult(events=[], errors=[*lex_result.errors, *parse_errors], warnings=warnings)
    if parse_result.document is None:
        return CompileResult(events=[], errors=[*lex_result.errors, *parse_errors], warnings=warnings)

    structure_error = validate_source_structure(parse_result.document, opts)
    if structure_error is not None:
        return CompileResult(events=[], errors=[*lex_result.errors, *parse_errors, structure_error], warnings=warnings)
    structured_comment_error = validate_structured_comment_limits(source, opts.max_structured_comment_characters, header_prose=revised)
    if structured_comment_error is not None:
        return CompileResult(events=[], errors=[*lex_result.errors, *parse_errors, structured_comment_error], warnings=warnings)

    resolved_bindings, path_errors = resolve_paths(parse_result.document, header_prose=revised)
    if path_errors and not opts.recovery:
        return CompileResult(events=[], errors=[*lex_result.errors, *parse_errors, *path_errors], warnings=warnings)
    if not revised:
        for binding in resolved_bindings:
            depth = max(0, len(binding.path.segments) - 1)
            if depth > opts.max_path_depth:
                return CompileResult(events=[], errors=[ResourceLimitExceededError("max_path_depth", depth, opts.max_path_depth)], warnings=warnings)
            characters = len(format_path(binding.path))
            if characters > opts.max_path_characters:
                return CompileResult(events=[], errors=[ResourceLimitExceededError("max_path_characters", characters, opts.max_path_characters)], warnings=warnings)

    # A datatype can follow only a legal, earlier body occurrence. In
    # particular, neither a later value nor a header can supply its family.
    reference_errors = []
    if revised:
        reference_errors = validate_references(
            resolved_bindings, opts.max_attribute_depth, parse_result.document.header, header_prose=True,
        )
        for error in reference_errors:
            if error.code == "ATTRIBUTE_DEPTH_EXCEEDED":
                return CompileResult([], [error], warnings=warnings)
        declaration_error = inspect_header(parse_result.document, resolved_bindings, opts, info)
        if declaration_error:
            return CompileResult([], [declaration_error], warnings=warnings)
    if revised and info.version_support == "unsupported":
        version = parse_result.document.header.fields["version"]
        warnings.append(info.diagnostic(AeonError(
            "Unsupported AEON version", version.span, "UNSUPPORTED_VERSION", HEADER_ROOT + ".version", "capability",
        )))
    gp_active = uses_gp_profile(opts, parse_result.document)
    mode_errors = enforce_mode(
        parse_result.document, resolved_bindings, opts.datatype_policy, info.effective_mode if revised else opts.mode,
        header_prose=revised,
        invalid_references=frozenset(error.span.start.offset for error in reference_errors),
        custom_datatype_kinds=gp_custom_datatype_kinds if gp_active else None,
    )
    if revised and reference_errors:
        # Presence at the owner and earlier authored claims precede an
        # invalid reference. Do not let a later error mask that occurrence.
        first = min(error.span.start.offset for error in reference_errors)
        earlier = [error for error in mode_errors if error.span.start.offset < first]
        return CompileResult([], [*earlier, *reference_errors], warnings=warnings)
    if mode_errors and not opts.recovery:
        return CompileResult(events=[], errors=[*lex_result.errors, *parse_errors, *path_errors, *mode_errors], warnings=warnings)

    if not revised:
        reference_errors = validate_references(
            resolved_bindings, opts.max_attribute_depth, parse_result.document.header, header_prose=False,
        )
    profile_errors = (
        validate_gp_datatypes(parse_result.document, resolved_bindings, replace(opts, mode=info.effective_mode) if revised else opts)
        if gp_active
        else []
    )
    all_errors = [*lex_result.errors, *parse_errors, *path_errors, *mode_errors, *reference_errors, *profile_errors]
    if (reference_errors or profile_errors) and not opts.recovery:
        return CompileResult(events=[], errors=all_errors, warnings=warnings)

    if revised and info.declared_mode:
        claim_errors = enforce_mode(
            parse_result.document, resolved_bindings, None, info.declared_mode, header_prose=True,
            custom_datatype_kinds=gp_custom_datatype_kinds if gp_active else None,
        )
        info.claim = "failed" if claim_errors else "verified"
        if claim_errors:
            info.claim_error = claim_errors[0]
            info.claim_error.stage = "claim"
    internal_events = [resolved_binding_to_event(binding, include_annotations=True) for binding in resolved_bindings]
    event_count = len(internal_events)
    if not revised and opts.max_events is not None and event_count > opts.max_events:
        return CompileResult(
            events=[],
            errors=[*all_errors, EventCountExceededError(event_count, opts.max_events)],
            warnings=warnings,
        )
    events = [
        event
        for index, event in enumerate(internal_events)
        # Direct header fields live in the separate header result.
        if not (
            resolved_bindings[index].source_plane == "header"
            and (revised or len(resolved_bindings[index].path.segments) == 3)
        )
    ]
    return CompileResult(
        events=events,
        errors=all_errors,
        internal_events=internal_events,
        header=header_to_result(parse_result.document),
        document=parse_result.document if revised else None,
        non_lf_string_span=parse_result.non_lf_string_span,
        warnings=warnings,
    )


def validate_source_structure(document: Document, options: CompileOptions) -> AeonError | None:
    def check_key(key: str) -> ResourceLimitExceededError | None:
        return ResourceLimitExceededError("max_key_segment_codepoints", len(key), options.max_key_segment_codepoints) if len(key) > options.max_key_segment_codepoints else None

    def check_datatype(datatype: TypeAnnotation | None) -> ResourceLimitExceededError | None:
        if datatype is None:
            return None
        for clarifier in datatype.clarifiers:
            if isinstance(clarifier, str) and len(clarifier) > options.max_string_codepoints:
                return ResourceLimitExceededError("max_string_codepoints", len(clarifier), options.max_string_codepoints, datatype.span)
        return None

    def check_reference(value: CloneReference | PointerReference) -> ResourceLimitExceededError | None:
        depth = len(value.path)
        if depth > options.max_path_depth:
            return ResourceLimitExceededError("max_path_depth", depth, options.max_path_depth, value.span)
        rendered = "$"
        for segment in value.path:
            if isinstance(segment, int):
                rendered += f"[{segment}]"
            elif isinstance(segment, str):
                rendered += f".{segment}" if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", segment) else ".[" + json.dumps(segment, ensure_ascii=False) + "]"
            else:
                rendered += f".@.{segment.key}" if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", segment.key) else ".@.[" + json.dumps(segment.key, ensure_ascii=False) + "]"
        if len(rendered) > options.max_path_characters:
            return ResourceLimitExceededError("max_path_characters", len(rendered), options.max_path_characters, value.span)
        return None

    def check_value(value: Value) -> ResourceLimitExceededError | None:
        if isinstance(value, (StringLiteral, ProseLiteral, SymbolicLiteral)):
            return ResourceLimitExceededError("max_string_codepoints", len(value.value), options.max_string_codepoints, value.span) if len(value.value) > options.max_string_codepoints else None
        if isinstance(value, NumberLiteral):
            return ResourceLimitExceededError("max_numeric_literal_characters", len(value.raw), options.max_numeric_literal_characters, value.span) if len(value.raw) > options.max_numeric_literal_characters else None
        if isinstance(value, ListNode) and len(value.elements) > options.max_list_items:
            return ResourceLimitExceededError("max_list_items", len(value.elements), options.max_list_items, value.span)
        if isinstance(value, TupleLiteral) and len(value.elements) > options.max_tuple_items:
            return ResourceLimitExceededError("max_tuple_items", len(value.elements), options.max_tuple_items, value.span)
        if isinstance(value, NodeLiteral):
            return check_key(value.tag) or check_datatype(value.datatype)
        if isinstance(value, (CloneReference, PointerReference)):
            return check_reference(value)
        return None

    # Count each native occurrence once, including metadata. Iterator frames
    # retain only active iterators and never materialize a projection.
    def attributes(blocks: list[Attribute]):
        for block in blocks:
            for key, entry in block.entries.items():
                yield AttributePathSegment(key=key), entry

    def roots(bindings: list[Binding], blocks: list[Attribute]):
        yield from attributes(blocks)
        for binding in bindings:
            yield binding.key, binding

    def children(blocks: list[Attribute], value: Value):
        yield from attributes(blocks)
        if isinstance(value, (ObjectNode, ListNode, TupleLiteral, NodeLiteral)):
            yield from attributes(value.attributes)
            if isinstance(value, ObjectNode):
                for binding in value.bindings:
                    yield binding.key, binding
            else:
                yield from enumerate(value.children if isinstance(value, NodeLiteral) else value.elements)

    # Occurrence paths are checked during parsing. Reference targets are independent.
    pending = [roots(document.bindings, [])]
    if document.header is not None:
        pending.append(roots(document.header.bindings, document.header.wrapper_attributes))
    while pending:
        siblings = pending[-1]
        try:
            segment, item = next(siblings)
        except StopIteration:
            pending.pop()
            continue
        if not isinstance(segment, int):
            key = segment.key if isinstance(segment, AttributePathSegment) else segment
            if error := check_key(key):
                return error
        if isinstance(item, (Binding, AttributeEntry, TypedValue)):
            if error := check_datatype(item.datatype):
                return error
            value, blocks = item.value, item.attributes
        else:
            value, blocks = item, []
        if error := check_value(value):
            return error
        if blocks or isinstance(value, (ObjectNode, ListNode, TupleLiteral, NodeLiteral)):
            pending.append(children(blocks, value))
    return None


def validate_structured_comment_limits(source: str, limit: int, *, header_prose: bool = True) -> ResourceLimitExceededError | None:
    from .annotations import scan_structured_comments

    for comment in scan_structured_comments(source, include_host=True, header_prose=header_prose):
        payload = comment.raw[3:] if comment.form == "line" else comment.raw[2:-2]
        if len(payload) > limit:
            return ResourceLimitExceededError("max_structured_comment_characters", len(payload), limit, comment.span)
    return None


def compile_portability_warnings(options: CompileOptions) -> list[dict[str, object]]:
    defaults = CompileOptions()
    warnings: list[dict[str, object]] = []
    warn_if_above(
        warnings,
        "AEON_NON_PORTABLE_POLICY_DEPTH",
        "max_attribute_depth",
        options.max_attribute_depth,
        8,
        defaults.max_attribute_depth,
    )
    warn_if_above(
        warnings,
        "AEON_NON_PORTABLE_POLICY_DEPTH",
        "max_clarifier_values",
        options.effective_max_clarifier_values(),
        8,
        defaults.effective_max_clarifier_values(),
    )
    warn_if_above(
        warnings,
        "AEON_NON_PORTABLE_POLICY_DEPTH",
        "max_generic_depth",
        options.max_generic_depth,
        8,
        defaults.max_generic_depth,
    )
    warn_if_above(
        warnings,
        "AEON_NON_PORTABLE_CONTAINER_NESTING_DEPTH",
        "max_value_nesting_depth",
        options.effective_max_value_nesting_depth(),
        64,
        defaults.effective_max_value_nesting_depth(),
    )
    if options.max_events is not None:
        warn_if_above(
            warnings,
            "AEON_NON_PORTABLE_EVENT_BUDGET",
            "max_events",
            options.max_events,
            100_000,
            defaults.max_events,
        )
    return warnings


def warn_if_above(
    warnings: list[dict[str, object]],
    code: str,
    policy: str,
    observed: int,
    portable_floor: int,
    default_value: int | None,
) -> None:
    if observed == default_value or observed <= portable_floor:
        return
    warnings.append(
        {
            "code": code,
            "path": "$",
            "policy": policy,
            "observed": observed,
            "portableFloor": portable_floor,
            "message": f"{policy} {observed} exceeds the AEON v1 portable floor {portable_floor}",
        }
    )


def header_to_result(document: Document) -> dict[str, object] | None:
    if document.header is None:
        return None
    return {
        "fields": document.header.fields,
        "bindings": [binding_to_json(binding) for binding in document.header.bindings],
        "order": [binding.key for binding in document.header.bindings],
        "span": document.header.span.to_json(),
    }


def coerce_error(error: Exception) -> AeonError:
    if isinstance(error, AeonError):
        return error
    zero = Position(line=1, column=1, offset=0)
    return SyntaxError(str(error) or error.__class__.__name__, Span(start=zero, end=zero))


AEON_GP_PROFILE_ID = "aeon.gp.profile.v1"

SET_TO_ELEVEN_PROFILE_ID = "set.to.eleven.v1"

GP_GENERIC_DATATYPES = {"list", "tuple", "triple", "object", "node", "null", "nan", "infinity", "symbol"}
RESERVED_V1_DATATYPES = {
    "n", "number", "int", "int8", "int16", "int32", "int64",
    "uint", "uint8", "uint16", "uint32", "uint64",
    "float", "float32", "float64",
    "string", "trimtick", "prose", "boolean", "bool", "toggle", "infinity", "nan",
    "hex", "date", "time", "datetime", "wtc",
    "encoding", "base64", "embed", "inline",
    "radix", "decimal", "radix2", "radix6", "radix8", "radix12", "radix16",
    "sep", "kadot", "symbol",
    "tuple", "triple", "list", "object", "obj", "envelope", "o", "node", "null", "sansa",
}

GP_DATATYPE_CLARIFIER_RULES = {
    "decimal": "none",
    "radix16": "none",
    "kadot": "none",
    "symbol": "none",
    "radix": "radix_base",
    "sep": "separator_chars",
    "separator": "separator_chars",
    "encoding": "encoding_name",
    "inline": "encoding_name",
    "embed": "encoding_name",
}


@dataclass(frozen=True, slots=True)
class GpNumericClarifier:
    raw: str


def uses_gp_profile(options: CompileOptions, document: Document) -> bool:
    if options.profile == AEON_GP_PROFILE_ID:
        return True
    if options.target == "header-prose" or options.profile == SET_TO_ELEVEN_PROFILE_ID or document.header is None:
        return False
    profile = document.header.fields.get("profile")
    return isinstance(profile, StringLiteral) and profile.value == AEON_GP_PROFILE_ID


def validate_gp_datatypes(
    document: Document, bindings: list[ResolvedBinding], options: CompileOptions,
) -> list[AeonError]:
    errors: list[AeonError] = []
    for binding in bindings:
        if binding.datatype is None or (options.target == "legacy" and should_skip_header_binding_for_mode(document, binding)):
            continue
        surface = parse_gp_datatype_surface(binding.datatype)
        if surface is None:
            continue
        is_node = isinstance(binding.value, NodeLiteral)
        if is_node and gp_custom_datatype_kinds(binding.datatype) and expected_kinds_for_reserved_datatype(binding.datatype, options.target == "header-prose") is None:
            continue
        validate_gp_datatype_surface(
            surface,
            format_path(binding.path),
            binding.span,
            errors,
            value_kind(binding.value),
            position="node_head" if is_node else "binding",
        )
    mode = normalize_mode(options.mode) if options.mode is not None else extract_mode(document)
    allow_custom = effective_datatype_policy(mode, options.datatype_policy) == "allow_custom"
    lookup = {format_path(binding.path): binding for binding in bindings} if allow_custom else None
    validate_gp_unprojected_claims(document.bindings, errors, lookup, header_prose=options.target == "header-prose")
    return errors


def validate_gp_unprojected_claims(
    bindings: list[Binding], errors: list[AeonError], lookup: dict[str, ResolvedBinding] | None,
    *, header_prose: bool,
) -> None:
    # Metadata claims have no separate AssignmentEvents. Keep
    # traversal iterative and visit authored nodes, not materialized copies.
    tasks = []
    terminal_values: dict[int, Value] = {}
    value_errors: list[AeonError] = []

    def member(path: str, key: str) -> str:
        return path + (f".{key}" if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key) else f".[{json.dumps(key, ensure_ascii=False)}]")

    def push_binding(binding: Binding, parent: str, metadata: bool) -> None:
        tasks.append((binding.value, member(parent, binding.key), metadata, binding.datatype, binding.attributes, binding.span))

    def attributes(blocks: list[Attribute], path: str) -> None:
        for block in reversed(blocks):
            for key, entry in reversed(list(block.entries.items())):
                tasks.append((entry.value, member(path + ".@", key), True, entry.datatype, entry.attributes, entry.span or entry.value.span))

    def check(datatype: TypeAnnotation | None, value: Value, path: str, span: Span, *, node_head: bool = False) -> None:
        if datatype is not None:
            rendered = format_datatype(datatype)
            if lookup is not None and not node_head and datatype.generic_args and expected_kinds_for_reserved_datatype(rendered, header_prose) is None:
                expected = ("ListNode", "TupleLiteral")
                kind = datatype_check_kind(value, lookup, rendered, terminal_values)
                if kind not in (*expected, "CloneReference", "PointerReference"):
                    value_errors.append(DatatypeLiteralMismatchError(path, rendered, kind, expected, span))
            surface = parse_gp_datatype_surface(rendered)
            if surface is not None:
                validate_gp_datatype_surface(
                    surface, path, span, errors, value_kind(value),
                    position="node_head" if node_head else "binding",
                )

    for binding in reversed(bindings):
        push_binding(binding, "$", False)
    while tasks:
        value, path, metadata, datatype, attrs, span = tasks.pop()
        if metadata:
            if isinstance(value, NodeLiteral):
                check(value.datatype, value, path, value.span or span, node_head=True)
            else:
                check(datatype, value, path, span)
        if isinstance(value, TypedValue):
            if metadata:
                check(value.datatype, value.value, path, value.span)
            tasks.append((value.value, path, metadata, None, [], value.span))
            attributes(value.attributes, path)
        elif isinstance(value, ObjectNode):
            for binding in reversed(value.bindings):
                push_binding(binding, path, metadata)
            attributes(value.attributes, path)
        elif isinstance(value, (ListNode, TupleLiteral)):
            for index in range(len(value.elements) - 1, -1, -1):
                child = value.elements[index]
                tasks.append((child, f"{path}[{index}]", metadata, None, [], child.span))
            attributes(value.attributes, path)
        elif isinstance(value, NodeLiteral):
            for index in range(len(value.children) - 1, -1, -1):
                child = value.children[index]
                tasks.append((child, f"{path}[{index}]", metadata, None, [], child.span))
            attributes(value.attributes, path)
        attributes(attrs, path)
    errors[:0] = value_errors


def validate_gp_datatype_surface(
    surface: dict[str, object],
    path: str,
    span: Span,
    errors: list[AeonError],
    literal_family: str | None = None,
    *,
    position: str = "binding",
) -> None:
    name = str(surface["name"])
    args = surface["args"]
    if args:
        message = None
        if position == "node_head" and name != "node":
            message = "Profile only allows generic arguments on node head datatype :node"
        elif position == "binding" and name == "node" and any(
            arg["name"] != "node" and arg["name"] in RESERVED_V1_DATATYPES for arg in args
        ):
            message = "Profile binding datatype :node accepts only node or custom datatype arguments"
        elif name in RESERVED_V1_DATATYPES and name not in GP_GENERIC_DATATYPES:
            message = f"Profile does not allow generic arguments on datatype ':{name}'"
        if message is not None:
            errors.append(AeonError(message, span, "PROFILE_DATATYPE_GENERIC_NOT_ALLOWED", path))

    clarifiers = surface.get("clarifiers")
    if position == "node_head" and isinstance(clarifiers, list):
        errors.append(AeonError(
            "Profile does not allow clarifiers on node head datatypes",
            span, "PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED", path,
        ))
    elif isinstance(clarifiers, list):
        rule = GP_DATATYPE_CLARIFIER_RULES.get(name)
        if rule is None and literal_family in {"SeparatorLiteral", "RadixLiteral"}:
            pass
        elif rule == "radix_base":
            valid = (
                len(clarifiers) == 1
                and isinstance(clarifiers[0], GpNumericClarifier)
                and radix_base_from_number(clarifiers[0].raw) is not None
            )
            if not valid:
                errors.append(
                    AeonError(
                        f"Profile datatype ':{name}' expects exactly one integral radix-base clarifier from 2 to 64",
                        span,
                        "PROFILE_DATATYPE_CLARIFIER_INVALID",
                        path,
                    )
                )
        elif rule == "separator_chars":
            if not clarifiers or any(not isinstance(value, str) for value in clarifiers):
                errors.append(
                    AeonError(
                        f"Profile datatype ':{name}' expects string separator-character clarifiers",
                        span,
                        "PROFILE_DATATYPE_CLARIFIER_INVALID",
                        path,
                    )
                )
        elif rule == "encoding_name":
            if len(clarifiers) != 1 or not isinstance(clarifiers[0], str):
                errors.append(
                    AeonError(
                        f"Profile datatype ':{name}' expects exactly one string encoding-name clarifier",
                        span,
                        "PROFILE_DATATYPE_CLARIFIER_INVALID",
                        path,
                    )
                )
        else:
            errors.append(
                AeonError(
                    f"Profile does not allow clarifiers on datatype ':{name}'",
                    span,
                    "PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED",
                    path,
                )
            )

    for arg in args:
        validate_gp_datatype_surface(arg, path, span, errors, position="argument")


def parse_gp_datatype_surface(source: str) -> dict[str, object] | None:
    text = source.strip()
    if not text or not (text[0].isalpha() or text[0] == "_"):
        return None
    name_end = 1
    while name_end < len(text) and (text[name_end].isalnum() or text[name_end] == "_"):
        name_end += 1
    name = text[:name_end]
    index = skip_gp_whitespace(text, name_end)

    args: list[dict[str, object]] = []
    if index < len(text) and text[index] == "<":
        end = find_gp_matching_delimiter(text, index, "<", ">")
        if end is None:
            return None
        for part in split_gp_top_level(text[index + 1 : end], ","):
            stripped = part.strip()
            if stripped:
                parsed = parse_gp_datatype_surface(stripped)
                if parsed is None:
                    return None
                args.append(parsed)
        index = skip_gp_whitespace(text, end + 1)

    clarifiers: list[object] | None = None
    if index < len(text) and text[index] == "[":
        end = find_gp_matching_delimiter(text, index, "[", "]")
        if end is None:
            return None
        try:
            # Keep numeric tokens exact; strings still decode as strings.
            parsed = json.loads("[" + text[index + 1 : end] + "]", parse_int=GpNumericClarifier, parse_float=GpNumericClarifier)
        except json.JSONDecodeError:
            return None
        if not isinstance(parsed, list):
            return None
        clarifiers = parsed
        index = skip_gp_whitespace(text, end + 1)

    if index != len(text):
        return None

    return {"name": name, "args": args, "clarifiers": clarifiers}


def find_gp_matching_delimiter(source: str, start: int, open_char: str, close_char: str) -> int | None:
    depth = 0
    quote: str | None = None
    escaped = False
    for index in range(start, len(source)):
        char = source[index]
        if quote is not None:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == quote:
                quote = None
            continue
        if char in {'"', "'", "`"}:
            quote = char
            continue
        if char == open_char:
            depth += 1
        elif char == close_char:
            depth -= 1
            if depth == 0:
                return index
            if depth < 0:
                return None
    return None


def split_gp_top_level(source: str, delimiter: str) -> list[str]:
    parts: list[str] = []
    start = 0
    angle_depth = 0
    square_depth = 0
    quote: str | None = None
    escaped = False
    for index, char in enumerate(source):
        if quote is not None:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == quote:
                quote = None
            continue
        if char in {'"', "'", "`"}:
            quote = char
        elif char == "<":
            angle_depth += 1
        elif char == ">":
            angle_depth = max(0, angle_depth - 1)
        elif char == "[":
            square_depth += 1
        elif char == "]":
            square_depth = max(0, square_depth - 1)
        elif char == delimiter and angle_depth == 0 and square_depth == 0:
            parts.append(source[start:index])
            start = index + 1
    parts.append(source[start:])
    return parts


def skip_gp_whitespace(source: str, index: int) -> int:
    while index < len(source) and source[index].isspace():
        index += 1
    return index


def resolve_paths(document: Document, *, header_prose: bool = True) -> tuple[list[ResolvedBinding], list[AeonError]]:
    bindings: list[ResolvedBinding] = []
    errors: list[AeonError] = []
    seen: set[tuple[str, str]] = set()
    root = CanonicalPath(segments=(CanonicalSegment(type="root"),))

    if document.header is not None:
        header_root = CanonicalPath(segments=(*root.segments, CanonicalSegment(type="header")))
        for binding in document.header.bindings:
            if not header_prose and isinstance(binding.value, NodeLiteral):
                binding = replace(binding, value=replace(binding.value, tag=f"aeon:{binding.key}"))
            resolve_binding(binding, header_root, bindings, errors, seen, "header")

    for binding in document.bindings:
        resolve_binding(binding, root, bindings, errors, seen, "body")
    return bindings, errors


def resolve_binding(
    binding: Binding,
    parent: CanonicalPath,
    bindings: list[ResolvedBinding],
    errors: list[AeonError],
    seen: set[tuple[str, str]],
    source_plane: str,
) -> None:
    path = extend_member(parent, binding.key)
    path_str = format_path(path)
    registry_key = (source_plane, path_str)
    if registry_key in seen:
        errors.append(DuplicateCanonicalPathError(path_str, binding.key_span or binding.span))
        return
    seen.add(registry_key)
    bindings.append(
        ResolvedBinding(
            path=path,
            key=binding.key,
            value=binding.value,
            span=binding.span,
            descriptor=binding.value.datatype if isinstance(binding.value, NodeLiteral) else binding.datatype,
            datatype=format_datatype(binding.value.datatype if isinstance(binding.value, NodeLiteral) else binding.datatype),
            annotations=build_annotations(binding.attributes),
            structural_id=binding.value.structural_id if isinstance(binding.value, NodeLiteral) else binding.structural_id,
            source_plane=source_plane,
        )
    )
    resolve_value(binding.value, path, bindings, errors, seen, source_plane)


def resolve_value(value: Value, parent: CanonicalPath, bindings: list[ResolvedBinding], errors: list[AeonError], seen: set[tuple[str, str]], source_plane: str) -> None:
    value = unwrap_typed_value(value)
    if isinstance(value, ObjectNode):
        local_keys: set[str] = set()
        for binding in value.bindings:
            if binding.key in local_keys:
                if binding.key_span:
                    errors.append(DuplicateCanonicalPathError(format_path(extend_member(parent, binding.key)), binding.key_span))
                else:
                    errors.append(AeonError(message=f"Duplicate key: '{binding.key}'", span=binding.span, code="DUPLICATE_KEY"))
                continue
            local_keys.add(binding.key)
            resolve_binding(binding, parent, bindings, errors, seen, source_plane)
        return
    if isinstance(value, (ListNode, TupleLiteral, NodeLiteral)):
        elements = value.children if isinstance(value, NodeLiteral) else value.elements
        for index, element in enumerate(elements):
            element_value = unwrap_typed_value(element)
            element_datatype = format_datatype(element.datatype) if isinstance(element, (TypedValue, NodeLiteral)) else None
            element_annotations = build_annotations(element.attributes) if isinstance(element, TypedValue) else None
            element_path = extend_index(parent, index)
            path_str = format_path(element_path)
            registry_key = (source_plane, path_str)
            if registry_key in seen:
                errors.append(DuplicateCanonicalPathError(path_str, element.span))
                continue
            seen.add(registry_key)
            bindings.append(
                ResolvedBinding(
                    path=element_path,
                    key=str(index),
                    value=element_value,
                    span=element.span,
                    descriptor=element.datatype if isinstance(element, (TypedValue, NodeLiteral)) else None,
                    datatype=element_datatype,
                    annotations=element_annotations,
                    structural_id=element.structural_id if isinstance(element, (TypedValue, NodeLiteral)) else None,
                    source_plane=source_plane,
                )
            )
            resolve_value(element_value, element_path, bindings, errors, seen, source_plane)
        return

def build_annotations(attributes: list[Attribute]) -> dict[str, dict[str, object]] | None:
    if not attributes:
        return None
    result: dict[str, dict[str, object]] = {}
    for attribute in attributes:
        for key, entry in attribute.entries.items():
            mapped = {
                "value": entry.value,
                "datatype": format_datatype(entry.datatype),
                "descriptor": entry.datatype,
                "structuralId": entry.structural_id,
                "span": entry.span,
            }
            nested = build_annotations(entry.attributes)
            if nested is not None:
                mapped["annotations"] = nested
            result[key] = mapped
    return result


def resolved_binding_to_event(binding: ResolvedBinding, include_annotations: bool = False) -> dict[str, object]:
    event = {
        "path": format_path(binding.path),
        "key": binding.key,
        "sourcePlane": binding.source_plane,
        "datatype": binding.datatype,
        "span": binding.span.to_json(),
        "value": value_to_json(binding.value),
    }
    if include_annotations and binding.annotations is not None:
        event["annotations"] = annotations_to_json(binding.annotations)
    if binding.structural_id is not None:
        event["structuralId"] = binding.structural_id
    return event

def annotations_to_json(annotations: dict[str, dict[str, object]]) -> dict[str, dict[str, object]]:
    result: dict[str, dict[str, object]] = {}
    for key, entry in annotations.items():
        mapped = {
            "value": value_to_json(entry["value"]),
            "datatype": entry["datatype"],
            "structuralId": entry["structuralId"],
            "span": entry["span"].to_json() if isinstance(entry.get("span"), Span) else None,
        }
        nested = entry.get("annotations")
        if isinstance(nested, dict):
            mapped["annotations"] = annotations_to_json(nested)
        result[key] = mapped
    return result


def value_to_json(value: Value) -> dict[str, object]:
    # A value may contain bindings whose attributes contain more values.
    # Allocate each child in place and populate it outside its parent's call.
    pending: list[tuple[Value, dict[str, object]]] = []

    def enqueue(child: Value) -> dict[str, object]:
        payload: dict[str, object] = {}
        pending.append((child, payload))
        return payload

    result = enqueue(value)
    while pending:
        value, payload = pending.pop()
        if not is_dataclass(value):
            raise TypeError("Unsupported value")
        payload["type"] = value.type
        for field in fields(value):
            key = field.name
            if key == "type":
                continue
            raw = getattr(value, key)
            if raw is None and key not in {"span", "datatype"}:
                continue
            if key == "span":
                payload[key] = raw.to_json() if raw is not None else None
            elif key == "head_span":
                payload["headSpan"] = raw.to_json() if raw is not None else None
            elif key == "datatype":
                payload[key] = type_annotation_to_json(raw)
            elif key == "structural_id":
                payload["structuralId"] = raw
            elif key == "attributes":
                payload[key] = [attribute_to_json(item, enqueue) for item in raw]
            elif key == "trimticks":
                payload[key] = raw
            elif key == "bindings":
                payload[key] = [binding_to_json(item, enqueue) for item in raw]
            elif key in {"elements", "children"}:
                payload[key] = [enqueue(item) for item in raw]
            elif key == "value" and isinstance(value, TypedValue):
                payload[key] = enqueue(raw)
            elif key == "path":
                payload[key] = reference_path_to_json(raw)
            else:
                payload[key] = raw
    return result


def binding_to_json(binding: Binding, encode=value_to_json) -> dict[str, object]:
    return {
        "type": "Binding",
        "key": binding.key,
        "structuralId": binding.structural_id,
        "datatype": type_annotation_to_json(binding.datatype),
        "attributes": [attribute_to_json(item, encode) for item in binding.attributes],
        "value": encode(binding.value),
        "span": binding.span.to_json(),
    }


def attribute_to_json(attribute: Attribute, encode=value_to_json) -> dict[str, object]:
    return {
        "type": "Attribute",
        "entries": {
            key: {
                "structuralId": entry.structural_id,
                "datatype": type_annotation_to_json(entry.datatype),
                "attributes": [attribute_to_json(item, encode) for item in entry.attributes],
                "value": encode(entry.value),
                "span": entry.span.to_json() if entry.span is not None else None,
            }
            for key, entry in attribute.entries.items()
        },
        "span": attribute.span.to_json(),
    }


def standard_field_error(binding: ResolvedBinding) -> AeonError | None:
    path = format_path(binding.path)
    datatype = STANDARD_FIELDS[binding.key]
    expected = RESERVED_KIND_MAP[datatype]
    value = binding.value
    if binding.datatype is not None and binding.datatype != datatype:
        return DatatypeLiteralMismatchError(path, binding.datatype, value.type, expected, binding.descriptor.span)
    if value.type not in expected:
        return DatatypeLiteralMismatchError(path, datatype, value.type, expected, value.span)
    if binding.key == "mode" and value.value not in {"transport", "strict", "custom"}:
        return AeonError("Unknown AEON mode", value.span, "INVALID_MODE", path, "declaration")
    if binding.key == "version" and not re.fullmatch(r"[0-9]+(?:[.][0-9]+)*", value.value):
        return AeonError("Expected an ASCII dotted version", value.span, "INVALID_VERSION", path)
    if binding.key == "profile" and not any(
        not c.isspace() or "\x1c" <= c <= "\x1f" for c in value.value
    ):
        return AeonError("Expected a nonblank profile", value.span, "INVALID_PROFILE", path)
    return None


def inspect_header(
    document: Document, bindings: list[ResolvedBinding], options: CompileOptions, info: Inspection,
) -> AeonError | None:
    header = document.header
    info.header_present = header is not None
    if header and header.has_structured:
        info.wrapper_span = header.span
    direct = {b.key: b for b in bindings if b.source_plane == "header" and len(b.path.segments) == 3}
    if "mode" in direct:
        if isinstance(direct["mode"].value, (CloneReference, PointerReference)):
            reference = direct["mode"].value
            error = MissingReferenceTargetError(format_reference_target_path(reference.path), reference.span)
            error.path = HEADER_ROOT + ".mode"
            return error
        error = standard_field_error(direct["mode"])
        if error:
            error.stage = "declaration"
            return error
        info.declared_mode = direct["mode"].value.value
        info.claim = "unchecked"
    info.effective_mode = options.mode or info.declared_mode or "transport"
    info.mode_source = "external" if options.mode else "declared" if info.declared_mode else "default"
    version = direct.get("version")
    if version is None:
        info.version_support = "absent"
    elif version.datatype is None and info.effective_mode != "transport":
        info.version_support = "undiscovered"
    elif standard_field_error(version):
        info.version_support = "invalid"
    else:
        info.version = version.value.value
        info.version_support = "supported" if info.version == "1.0" else "unsupported"
    return None


def missing_datatype_error(binding: ResolvedBinding, mode: str) -> AeonError:
    path = format_path(binding.path)
    if mode == "strict" and value_kind(binding.value) == "ToggleLiteral":
        return UntypedToggleLiteralError(path, binding.span)
    return UntypedValueInStrictModeError(path, binding.span)


def denied_generic(path: str, descriptor: TypeAnnotation | None) -> AeonError | None:
    if descriptor:
        for name, span in descriptor.generic_names:
            if expected_kinds_for_reserved_datatype(name, True) is None:
                return CustomDatatypeNotAllowedError(path, name, span)
    return None


def enforce_mode(
    document: Document,
    bindings: list[ResolvedBinding],
    datatype_policy: str | None,
    effective_mode: str | None = None,
    *,
    header_prose: bool = True,
    invalid_references: frozenset[int] = frozenset(),
    custom_datatype_kinds: Callable[[str], tuple[str, ...] | None] | None = None,
) -> list[AeonError]:
    mode = normalize_mode(effective_mode) if effective_mode is not None else extract_mode(document)
    effective_policy = effective_datatype_policy(mode, datatype_policy)
    errors: list[AeonError] = []
    lookup = {format_path(binding.path): binding for binding in bindings}
    terminal_values: dict[int, Value] = {}
    for binding in bindings:
        if not header_prose and should_skip_header_binding_for_mode(document, binding):
            continue
        path = format_path(binding.path)
        is_node = isinstance(binding.value, NodeLiteral)
        needs_type = (
            binding.datatype is None and not is_node and binding.path.segments[-1].type != "index"
            and mode in {"strict", "custom"}
        )
        if header_prose and needs_type:
            # An untyped owner precedes its metadata in native occurrence order.
            errors.append(missing_datatype_error(binding, mode))
            continue
        invalid_reference = (
            isinstance(binding.value, (CloneReference, PointerReference))
            and binding.value.span.start.offset in invalid_references
        )
        if (header_prose and not invalid_reference and binding.source_plane == "header"
                and len(binding.path.segments) == 3 and binding.key in STANDARD_FIELDS):
            problem = standard_field_error(binding)
            if problem:
                errors.append(problem)
                continue
        errors.extend(validate_annotation_entries(
            binding.annotations, path, binding.span, lookup, mode, effective_policy, terminal_values, header_prose, invalid_references,
        ))
        if is_node:
            errors.extend(validate_annotation_entries(
                build_annotations(binding.value.attributes), path, binding.span, lookup, mode, effective_policy, terminal_values, header_prose, invalid_references,
            ))
            if not header_prose and mode == "strict" and binding.datatype is not None and datatype_base(binding.datatype) != "node":
                errors.append(InvalidNodeDatatypeError(path, binding.datatype, binding.span))
                continue
        if invalid_reference:
            continue
        if binding.datatype is None:
            if needs_type or (header_prose and mode == "strict" and value_kind(binding.value) == "ToggleLiteral"):
                errors.append(missing_datatype_error(binding, mode))
            continue
        expected = expected_kinds_for_reserved_datatype(binding.datatype, header_prose)
        kinds = expected or (custom_datatype_kinds(binding.datatype) if custom_datatype_kinds else None)
        is_switch = not header_prose and datatype_base(binding.datatype) == "switch"
        actual_kind = (
            datatype_check_kind(binding.value, lookup, binding.datatype, terminal_values)
            if kinds is not None or is_switch or (not header_prose and mode == "strict")
            else None
        )
        if is_switch and actual_kind == "ToggleLiteral":
            errors.append(
                CustomToggleAliasNotAllowedError(
                    format_path(binding.path),
                    binding.datatype,
                    binding.span,
                )
            )
            continue
        if (header_prose or mode != "transport") and expected is None and effective_policy == "reserved_only":
            errors.append(CustomDatatypeNotAllowedError(path, binding.datatype, binding.descriptor.span if header_prose else binding.span))
            continue
        if header_prose and effective_policy == "reserved_only":
            denied = denied_generic(path, binding.descriptor)
            if denied:
                errors.append(denied)
                continue
        if not header_prose and mode == "strict" and expected is None and actual_kind == "ToggleLiteral":
            errors.append(
                CustomToggleAliasNotAllowedError(
                    format_path(binding.path),
                    binding.datatype,
                    binding.span,
                )
            )
            continue
        if kinds is not None and actual_kind not in kinds:
            errors.append(
                DatatypeLiteralMismatchError(
                    format_path(binding.path),
                    binding.datatype,
                    actual_kind,
                    kinds,
                    binding.value.span if header_prose else binding.span,
                )
            )
    return errors


def should_skip_header_binding_for_mode(document: Document, binding: ResolvedBinding) -> bool:
    if binding.source_plane:
        return binding.source_plane == "header"
    if document.header is None:
        return False
    prefix = "aeon:"
    if not binding.key.startswith(prefix):
        return False
    return binding.key[len(prefix) :] in document.header.fields


def _visit_metadata(root: Iterator) -> None:
    """Resume each metadata visitor after all its children in source order.

    One value level can cross several attribute heads. Keep those continuations
    on an explicit stack so they cannot exhaust the interpreter call stack.
    """
    pending = [root]
    while pending:
        try:
            pending.append(next(pending[-1]))
        except StopIteration:
            pending.pop()


def validate_references(
    bindings: list[ResolvedBinding], max_attribute_depth: int, header: Header | None = None, *, header_prose: bool = True,
) -> list[AeonError]:
    # Index actual occurrences, including metadata members, rather than assigning
    # every metadata target the ordinal of its enclosing payload binding.
    targets: dict[str, int] = {}
    candidates: dict[str, tuple[int, list[object], int]] = {}
    payloads: dict[str, int] = {}
    claims: list[tuple[CloneReference | PointerReference, list[object], int, str]] = []
    errors: list[AeonError] = []
    ordinal = 0
    plane = "header"
    event_index = 0

    for index, binding in enumerate(bindings):
        if binding.source_plane == "body":
            payloads.setdefault(format_path(binding.path), index)

    def raw_attributes(attributes: list[Attribute], path: list[object], targetable=True, owner=None) -> Iterator:
        for attribute in attributes:
            for key, entry in attribute.entries.items():
                child = [*path, AttributePathSegment(key=key)]
                yield raw_attributes(entry.attributes, child, targetable, child if targetable else owner)
                yield headed(entry.value, child, targetable=targetable, owner=child if targetable else owner)

    def headed(value: Value | None, path: list[object], annotations=None, targetable=True, owner=None, descend=True) -> Iterator:
        nonlocal ordinal
        owner = path if owner is None else owner
        for key, entry in (annotations or {}).items():
            yield headed(entry["value"], [*path, AttributePathSegment(key=key)], entry.get("annotations"))
        while isinstance(value, TypedValue):
            yield raw_attributes(value.attributes, path, targetable, owner)
            value = value.value
        if isinstance(value, (ObjectNode, ListNode, TupleLiteral)):
            yield raw_attributes(value.attributes, path, targetable, owner)
        elif isinstance(value, NodeLiteral):
            yield raw_attributes(value.attributes, path, targetable, owner)
        if isinstance(value, (CloneReference, PointerReference)):
            claims.append((value, path if targetable else owner, ordinal, plane))
            ordinal += 1
        if targetable and plane == "body":
            candidates.setdefault(format_reference_target_path(path), (ordinal, path, event_index))
        ordinal += 1
        if not descend:
            return
        if isinstance(value, ObjectNode):
            seen: dict[str, Binding] = {}
            for binding in value.bindings:
                child = [*path, binding.key]
                first = seen.get(binding.key)
                if first is not None:
                    if header_prose or isinstance(first.value, NodeLiteral) or isinstance(binding.value, NodeLiteral):
                        child_path = format_reference_target_path(child)
                        if plane == "header":
                            child_path = HEADER_ROOT + child_path[1:]
                        errors.append(DuplicateCanonicalPathError(child_path, binding.key_span or binding.span))
                    continue
                seen[binding.key] = binding
                yield raw_attributes(binding.attributes, child, targetable, child if targetable else owner)
                yield headed(binding.value, child, targetable=targetable, owner=child if targetable else owner)
        elif isinstance(value, (ListNode, TupleLiteral, NodeLiteral)):
            children = value.children if isinstance(value, NodeLiteral) else value.elements
            for index, child in enumerate(children):
                child_path = [*path, index]
                yield headed(child, child_path, targetable=targetable, owner=child_path if targetable else owner)

    # Resolved bindings already encode retained payload subtrees and paths.
    # Visit only metadata, which has no independent event stream.
    if header is not None:
        _visit_metadata(raw_attributes(header.wrapper_attributes, []))
    seen_events: set[tuple[str, str]] = set()
    for index, binding in enumerate(bindings):
        plane = binding.source_plane
        event_index = index
        key = (plane, format_path(binding.path))
        if key in seen_events:
            continue
        seen_events.add(key)
        segments = binding.path.segments
        path = [
            segment.key if segment.type == "member" else segment.index
            for segment in segments if segment.type in {"member", "index"}
        ]
        _visit_metadata(headed(binding.value, path, binding.annotations, descend=False))

    for key, (target_ordinal, path, index) in candidates.items():
        # Payload bindings never contain an attribute selector. Look up the
        # owner once instead of rendering every prefix of deep metadata.
        length = next((i for i, segment in enumerate(path) if isinstance(segment, AttributePathSegment)), len(path))
        if payloads.get(format_reference_target_path(path[:length])) == index:
            targets[key] = target_ordinal

    for reference, path, source_index, source_plane in claims:
        before = len(errors)
        source_path = format_reference_target_path(path)
        target_path = format_reference_target_path(reference.path)
        depth = sum(isinstance(segment, AttributePathSegment) for segment in reference.path)
        if depth > max_attribute_depth:
            errors.append(AttributeDepthExceededError(target_path, depth, max_attribute_depth, reference.span))
        elif source_plane == "header":
            errors.append(MissingReferenceTargetError(target_path, reference.span))
        elif reference_is_self(path, reference.path):
            errors.append(SelfReferenceError(source_path, reference.span))
        elif target_path not in targets:
            errors.append(MissingReferenceTargetError(target_path, reference.span))
        elif targets[target_path] > source_index:
            errors.append(ForwardReferenceError(source_path, target_path, reference.span))
        if header_prose and len(errors) != before:
            errors[-1].path = HEADER_ROOT + source_path[1:] if source_plane == "header" else source_path
    return errors


def reference_is_self(source: list[object], target: list[object]) -> bool:
    if source == target:
        return True
    attribute_indices = [index for index, segment in enumerate(source) if isinstance(segment, AttributePathSegment)]
    if any(source[:index] == target for index in attribute_indices):
        return True
    payload = source[:attribute_indices[0]] if attribute_indices else source
    owner_length = len(payload)
    while owner_length > 0 and isinstance(payload[owner_length - 1], int):
        owner_length -= 1
    return owner_length < len(payload) and payload[:owner_length] == target


def datatype_check_kind(
    value: Value,
    lookup: dict[str, ResolvedBinding],
    datatype: str,
    terminal_values: dict[int, Value],
) -> str:
    current = unwrap_typed_value(value)
    seen: set[int] | None = None
    while isinstance(current, (CloneReference, PointerReference)):
        identity = id(current)
        cached = terminal_values.get(identity)
        if cached is not None:
            current = cached
            break
        if seen is None:
            seen = set()
        if identity in seen:
            return datatype_value_kind(datatype, current)
        seen.add(identity)
        target = resolve_reference_value(current, lookup)
        if target is None:
            return datatype_value_kind(datatype, current)
        current = unwrap_typed_value(target)
    if seen:
        for identity in seen:
            terminal_values[identity] = current
    return datatype_value_kind(datatype, current)


def validate_annotation_entries(
    annotations: dict[str, dict[str, object]] | None,
    owner_path: str,
    span: Span,
    lookup: dict[str, ResolvedBinding],
    mode: str,
    effective_policy: str,
    terminal_values: dict[int, Value],
    header_prose: bool = True,
    invalid_references: frozenset[int] = frozenset(),
) -> list[AeonError]:
    errors: list[AeonError] = []

    def claim(
        value: Value, descriptor: TypeAnnotation | None, path: str, location: Span, *, named: bool,
    ) -> None:
        if isinstance(value, NodeLiteral):
            descriptor = value.datatype
        datatype = format_datatype(descriptor)
        if isinstance(value, NodeLiteral):
            if not header_prose and datatype is not None and mode == "strict" and datatype_base(datatype) != "node":
                errors.append(InvalidNodeDatatypeError(path, datatype, location))
                return
        if datatype is None:
            if (named or header_prose) and mode == "strict" and value_kind(value) == "ToggleLiteral":
                errors.append(UntypedToggleLiteralError(path, location))
            elif named and not isinstance(value, NodeLiteral) and mode in {"strict", "custom"}:
                errors.append(UntypedValueInStrictModeError(path, location))
            return
        if isinstance(value, (CloneReference, PointerReference)) and value.span.start.offset in invalid_references:
            return
        expected = expected_kinds_for_reserved_datatype(datatype, header_prose)
        if (header_prose or mode != "transport") and expected is None and effective_policy == "reserved_only":
            errors.append(CustomDatatypeNotAllowedError(path, datatype, descriptor.span if header_prose else location))
        elif header_prose and effective_policy == "reserved_only" and (denied := denied_generic(path, descriptor)):
            errors.append(denied)
        elif expected is not None:
            actual = datatype_check_kind(value, lookup, datatype, terminal_values)
            if actual not in expected:
                errors.append(DatatypeLiteralMismatchError(path, datatype, actual, expected, value.span if header_prose else location))

    def entries(items: dict[str, dict[str, object]] | None, owner: str, location: Span) -> Iterator:
        for key, entry in (items or {}).items():
            path = owner + ".@" + format_reference_target_path([key])[1:]
            value = entry["value"]
            entry_span = entry.get("span") or location
            claim(value, entry.get("descriptor"), path, entry_span, named=True)
            yield walk(value, path, entry_span, node_payload=header_prose)
            yield entries(entry.get("annotations"), path, entry_span)

    def walk(value: Value, path: str, location: Span, *, node_payload: bool) -> Iterator:
        if isinstance(value, TypedValue):
            if node_payload:
                claim(value.value, value.datatype, path, value.span or location, named=False)
            yield entries(build_annotations(value.attributes), path, location)
            yield walk(value.value, path, location, node_payload=node_payload)
        elif isinstance(value, NodeLiteral):
            yield entries(build_annotations(value.attributes), path, location)
            for index, child in enumerate(value.children):
                child_path = f"{path}[{index}]"
                if isinstance(child, NodeLiteral) or (header_prose and not isinstance(child, TypedValue)):
                    claim(child, None, child_path, child.span or location, named=False)
                yield walk(child, child_path, child.span or location, node_payload=True)
        elif isinstance(value, ObjectNode):
            for binding in value.bindings:
                member = path + format_reference_target_path([binding.key])[1:]
                if node_payload or isinstance(binding.value, NodeLiteral):
                    claim(binding.value, binding.datatype, member, binding.span, named=node_payload)
                yield entries(build_annotations(binding.attributes), member, binding.span)
                yield walk(binding.value, member, binding.span, node_payload=node_payload)
        elif isinstance(value, (ListNode, TupleLiteral)):
            for index, child in enumerate(value.elements):
                child_path = f"{path}[{index}]"
                if isinstance(child, NodeLiteral) or (header_prose and not isinstance(child, TypedValue)):
                    claim(child, None, child_path, child.span or location, named=False)
                yield walk(child, child_path, child.span or location, node_payload=node_payload)

    _visit_metadata(entries(annotations, owner_path, span))
    return errors


def resolve_reference_value(
    value: Value,
    lookup: dict[str, ResolvedBinding],
) -> Value | None:
    value = unwrap_typed_value(value)
    if not isinstance(value, (CloneReference, PointerReference)):
        return value
    resolution = resolve_mode_reference_target(value.path, lookup)
    if resolution is None:
        return None
    _, target, remainder = resolution
    return resolve_reference_subpath(target.value, target.annotations, remainder, lookup)


def resolve_mode_reference_target(path: list[object], lookup: dict[str, ResolvedBinding]) -> tuple[str, ResolvedBinding, list[object]] | None:
    for split in range(len(path), 0, -1):
        prefix = path[:split]
        if any(isinstance(segment, AttributePathSegment) for segment in prefix):
            continue
        prefix_path = format_reference_target_path(prefix)
        binding = lookup.get(prefix_path)
        if binding is None:
            continue
        remainder = path[split:]
        if not remainder:
            return prefix_path, binding, remainder
        if resolve_reference_subpath(binding.value, binding.annotations, remainder, lookup) is not None:
            return prefix_path, binding, remainder
    return None


def resolve_reference_subpath(
    value: Value,
    annotations: dict[str, dict[str, object]] | None,
    remainder: list[object],
    lookup: dict[str, ResolvedBinding],
) -> Value | None:
    context_annotations = select_annotations(annotations, value)
    context_value = unwrap_typed_value(value)
    for segment in remainder:
        if isinstance(segment, AttributePathSegment):
            if context_annotations is None or segment.key not in context_annotations:
                return None
            entry = context_annotations[segment.key]
            context_value = unwrap_typed_value(entry["value"])
            context_annotations = select_annotations(entry.get("annotations"), context_value)
            continue
        if isinstance(segment, str):
            if not isinstance(context_value, ObjectNode):
                return None
            child = next((binding for binding in context_value.bindings if binding.key == segment), None)
            if child is None:
                return None
            context_value = unwrap_typed_value(child.value)
            context_annotations = select_annotations(build_annotations(child.attributes), context_value)
            continue
        if isinstance(segment, int):
            if isinstance(context_value, (ListNode, TupleLiteral)):
                elements = context_value.elements
            elif isinstance(context_value, NodeLiteral):
                elements = context_value.children
            else:
                return None
            if segment < 0 or segment >= len(elements):
                return None
            context_annotations = select_annotations(None, elements[segment])
            context_value = unwrap_typed_value(elements[segment])
            continue
        return None
    return context_value


def select_annotations(
    preferred: dict[str, dict[str, object]] | None,
    value: Value,
) -> dict[str, dict[str, object]] | None:
    if preferred:
        return preferred
    return build_value_annotations(value)


def build_value_annotations(value: Value) -> dict[str, dict[str, object]] | None:
    if isinstance(value, TypedValue) and value.attributes:
        return build_annotations(value.attributes)
    value = unwrap_typed_value(value)
    if not isinstance(value, (ObjectNode, ListNode, TupleLiteral, NodeLiteral)):
        return None
    return build_annotations(value.attributes)


def iter_references(value: Value):
    value = unwrap_typed_value(value)
    if isinstance(value, (CloneReference, PointerReference)):
        yield value
        return
    if isinstance(value, ObjectNode):
        for binding in value.bindings:
            yield from iter_references(binding.value)
            for attribute in binding.attributes:
                yield from iter_attribute_references(attribute)
        return
    if isinstance(value, (ListNode, TupleLiteral)):
        for element in value.elements:
            yield from iter_references(element)
        return
    if isinstance(value, NodeLiteral):
        for attribute in value.attributes:
            yield from iter_attribute_references(attribute)
        for child in value.children:
            yield from iter_references(child)


def iter_owned_references(value: Value):
    value = unwrap_typed_value(value)
    if isinstance(value, (CloneReference, PointerReference)):
        yield value
        return
    if isinstance(value, ObjectNode):
        for attribute in value.attributes:
            yield from iter_attribute_references(attribute)
        return
    if isinstance(value, (ListNode, TupleLiteral)):
        for attribute in value.attributes:
            yield from iter_attribute_references(attribute)
        return
    if isinstance(value, NodeLiteral):
        for attribute in value.attributes:
            yield from iter_attribute_references(attribute)
        for child in value.children:
            yield from iter_references(child)


def iter_attribute_references(attribute: Attribute):
    for entry in attribute.entries.values():
        for nested in entry.attributes:
            yield from iter_attribute_references(nested)
        yield from iter_references(entry.value)


def iter_annotation_references(annotations: dict[str, dict[str, object]] | None):
    if annotations is None:
        return
    for entry in annotations.values():
        nested = entry.get("annotations")
        if isinstance(nested, dict):
            yield from iter_annotation_references(nested)
        value = entry.get("value")
        if isinstance(value, (CloneReference, PointerReference, ObjectNode, ListNode, TupleLiteral, NodeLiteral, TypedValue)):
            yield from iter_references(value)


def resolve_reference_target(
    path: list[object],
    lookup: dict[str, ResolvedBinding],
    order: dict[str, int],
) -> int | None:
    first_attr_index = next((index for index, segment in enumerate(path) if isinstance(segment, AttributePathSegment)), len(path))
    prefix_segments = path[:first_attr_index]
    prefix_path = format_path(reference_prefix_to_canonical(prefix_segments))
    binding = lookup.get(prefix_path)
    if binding is None:
        return None
    if first_attr_index == len(path):
        return order.get(prefix_path)
    context_value = unwrap_typed_value(binding.value)
    context_annotations = binding.annotations
    for segment in path[first_attr_index:]:
        if isinstance(segment, AttributePathSegment):
            if context_annotations is None or segment.key not in context_annotations:
                return None
            entry = context_annotations[segment.key]
            context_value = unwrap_typed_value(entry["value"])
            nested_annotations = entry.get("annotations")
            context_annotations = nested_annotations if isinstance(nested_annotations, dict) else None
            continue
        if isinstance(segment, int):
            if isinstance(context_value, (ListNode, TupleLiteral)):
                elements = context_value.elements
            elif isinstance(context_value, NodeLiteral):
                elements = context_value.children
            else:
                return None
            if segment < 0 or segment >= len(elements):
                return None
            context_value = unwrap_typed_value(elements[segment])
            context_annotations = None
            continue
        if isinstance(context_value, ObjectNode):
            nested = next((item for item in context_value.bindings if item.key == segment), None)
            if nested is None:
                return None
            context_value = unwrap_typed_value(nested.value)
            context_annotations = build_annotations(nested.attributes)
            continue
        return None
    return order.get(prefix_path)


def reference_prefix_to_canonical(segments: list[object]) -> CanonicalPath:
    path = CanonicalPath(segments=(CanonicalSegment(type="root"),))
    for segment in segments:
        if isinstance(segment, int):
            path = extend_index(path, segment)
        else:
            path = extend_member(path, str(segment))
    return path


def extract_mode(document: Document) -> str:
    if document.header is None:
        return "transport"
    mode_value = document.header.fields.get("mode")
    if mode_value is not None and getattr(mode_value, "type", None) == "StringLiteral":
        return normalize_mode(getattr(mode_value, "value", ""))
    return "transport"


def normalize_mode(mode: str) -> str:
    lowered = mode.lower()
    if lowered in {"transport", "strict", "custom"}:
        return lowered
    return "transport"


def effective_datatype_policy(mode: str, datatype_policy: str | None) -> str:
    if datatype_policy is not None:
        return datatype_policy
    return "reserved_only" if mode == "strict" else "allow_custom"


def expected_kinds_for_reserved_datatype(datatype: str, header_prose: bool = True) -> tuple[str, ...] | None:
    base = datatype_base(datatype)
    if header_prose and base in {"trimtick", "prose"}:
        return ("ProseLiteral",) if base == "prose" else None
    if base in NUMERIC_TYPES:
        return ("NumberLiteral",)
    return RESERVED_KIND_MAP.get(base)


def gp_custom_datatype_kinds(datatype: str) -> tuple[str, ...] | None:
    if datatype_has_generic_args(datatype):
        return ("ListNode", "TupleLiteral")
    return None


def datatype_base(datatype: str) -> str:
    end = len(datatype)
    for marker in ("<", "["):
        index = datatype.find(marker)
        if index >= 0:
            end = min(end, index)
    return datatype[:end]


def datatype_has_generic_args(datatype: str) -> bool:
    bracket_depth = 0
    generic_start = -1
    quote: str | None = None
    escaped = False
    for index, char in enumerate(datatype):
        if quote is not None:
            if escaped:
                escaped = False
            elif char == '\\':
                escaped = True
            elif char == quote:
                quote = None
            continue
        if char in ('"', "'"):
            quote = char
            continue
        if char == "[":
            bracket_depth += 1
            continue
        if char == "]":
            bracket_depth = max(0, bracket_depth - 1)
            continue
        if bracket_depth > 0:
            continue
        if char == "<":
            generic_start = index
            continue
        if char == ">" and generic_start >= 0:
            return True
    return False


def datatype_bracket_specs(datatype: str) -> list[str]:
    specs: list[str] = []
    generic_depth = 0
    bracket_start = -1

    for index, char in enumerate(datatype):
        if char == "<":
            generic_depth += 1
            continue
        if char == ">":
            generic_depth = max(0, generic_depth - 1)
            continue
        if generic_depth > 0:
            continue
        if char == "[":
            bracket_start = index + 1
            continue
        if char == "]" and bracket_start >= 0:
            specs.append(datatype[bracket_start:index])
            bracket_start = -1

    return specs


def value_kind(value: Value) -> str:
    value = unwrap_typed_value(value)
    if isinstance(value, StringLiteral):
        return "TrimtickStringLiteral" if value.trimticks is not None else "StringLiteral"
    if isinstance(value, DateTimeLiteral):
        return "WTCDateTimeLiteral" if value.raw and "&" in value.raw else "DateTimeLiteral"
    if isinstance(value, SeparatorLiteral):
        return "SeparatorLiteral"
    if isinstance(value, SymbolicLiteral):
        return "SymbolicLiteral"
    if isinstance(value, HexLiteral):
        return "HexLiteral" if has_valid_literal_underscores(value.raw) else "InvalidHexLiteral"
    if isinstance(value, RadixLiteral):
        return "RadixLiteral" if has_valid_radix_literal(value.raw) else "InvalidRadixLiteral"
    if isinstance(value, EncodingLiteral):
        return "EncodingLiteral" if has_valid_encoding_literal(value.raw) else "InvalidEncodingLiteral"
    return getattr(value, "type")


def datatype_value_kind(datatype: str, value: Value) -> str:
    value = unwrap_typed_value(value)
    if datatype_base(datatype) == "base64" and isinstance(value, EncodingLiteral):
        return "EncodingLiteral" if has_valid_base64url_literal(value.raw) else "InvalidEncodingLiteral"
    return value_kind(value)


def unwrap_typed_value(value: Value) -> Value:
    if isinstance(value, TypedValue) and value.value is not None:
        return value.value
    return value


def has_valid_literal_underscores(raw: str) -> bool:
    body = raw[1:] if raw else ""
    if not body or body.startswith("_") or body.endswith("_") or "__" in body:
        return False
    return True


def is_valid_radix_digit(char: str) -> bool:
    return char.isalnum() or char in {"&", "!"}


def has_valid_radix_literal(raw: str) -> bool:
    body = raw[1:] if raw else ""
    if not body:
        return False
    index = 1 if body[0] in {"+", "-"} else 0
    if index >= len(body):
        return False
    saw_digit = False
    saw_decimal = False
    prev_was_digit = False
    saw_digit_before_decimal = False
    while index < len(body):
        char = body[index]
        if is_valid_radix_digit(char):
            saw_digit = True
            prev_was_digit = True
            if not saw_decimal:
                saw_digit_before_decimal = True
        elif char == "_":
            if not prev_was_digit or index + 1 >= len(body) or not is_valid_radix_digit(body[index + 1]):
                return False
            prev_was_digit = False
        elif char == ".":
            if saw_decimal or index + 1 >= len(body) or not is_valid_radix_digit(body[index + 1]):
                return False
            if not prev_was_digit and saw_digit_before_decimal:
                return False
            saw_decimal = True
            prev_was_digit = False
        else:
            return False
        index += 1
    return saw_digit and prev_was_digit


def has_valid_encoding_literal(raw: str) -> bool:
    if not raw.startswith("&"):
        return False
    body = raw[1:] if raw else ""
    if not body or not re.fullmatch(r"[A-Za-z0-9_-]+={0,2}", body):
        return False
    padding_index = body.find("=")
    return padding_index == -1 or all(char == "=" for char in body[padding_index:])


def has_valid_base64url_literal(raw: str) -> bool:
    if not has_valid_encoding_literal(raw):
        return False
    body = raw[1:]
    padding_length = 2 if body.endswith("==") else 1 if body.endswith("=") else 0
    data = body[:-padding_length] if padding_length else body
    remainder = len(data) % 4
    if remainder == 1:
        return False
    if padding_length and len(body) % 4 != 0:
        return False
    if padding_length == 1 and remainder != 3:
        return False
    if padding_length == 2 and remainder != 2:
        return False
    last = base64url_sextet(data[-1])
    if remainder == 2 and last & 0x0F:
        return False
    if remainder == 3 and last & 0x03:
        return False
    return True


def base64url_sextet(char: str) -> int:
    if "A" <= char <= "Z":
        return ord(char) - ord("A")
    if "a" <= char <= "z":
        return ord(char) - ord("a") + 26
    if "0" <= char <= "9":
        return ord(char) - ord("0") + 52
    return 62 if char == "-" else 63


def format_datatype(datatype: TypeAnnotation | None) -> str | None:
    if datatype is None:
        return None
    name = datatype.name
    generic = ""
    if datatype.generic_args:
        generic = "<" + ", ".join(datatype.generic_args) + ">"
    clarifiers = ""
    if datatype.clarifiers:
        clarifiers = "[" + ", ".join(format_clarifier(value) for value in datatype.clarifiers) + "]"
    return f"{name}{generic}{clarifiers}"


def type_annotation_to_json(datatype: TypeAnnotation | None) -> dict[str, object] | None:
    if datatype is None:
        return None
    name = datatype.name
    return {
        "type": "TypeAnnotation",
        **({"intrinsic": True} if datatype.intrinsic else {}),
        "name": name,
        "genericArgs": datatype.generic_args,
        "clarifiers": [value_to_json(value) if isinstance(value, NumberLiteral) else value for value in datatype.clarifiers],
        "span": datatype.span.to_json(),
    }


def extend_member(path: CanonicalPath, key: str) -> CanonicalPath:
    return CanonicalPath(segments=(*path.segments, CanonicalSegment(type="member", key=key)))


def extend_index(path: CanonicalPath, index: int) -> CanonicalPath:
    return CanonicalPath(segments=(*path.segments, CanonicalSegment(type="index", index=index)))


def format_path(path: CanonicalPath) -> str:
    parts: list[str] = []
    for segment in path.segments:
        if segment.type == "root":
            parts.append("$")
        elif segment.type == "header":
            parts.append(HEADER_ROOT[1:])
        elif segment.type == "member":
            assert segment.key is not None
            if is_identifier_safe(segment.key):
                parts.append(f".{segment.key}")
            else:
                parts.append(f'.[{json.dumps(segment.key, ensure_ascii=False)}]')
        elif segment.type == "index":
            assert segment.index is not None
            parts.append(f"[{segment.index}]")
    return "".join(parts)


def format_reference_target_path(path: list[object]) -> str:
    result = "$"
    for segment in path:
        if isinstance(segment, AttributePathSegment):
            if is_identifier_safe(segment.key):
                result += f".@.{segment.key}"
            else:
                result += f'.@.[{json.dumps(segment.key, ensure_ascii=False)}]'
        elif isinstance(segment, int):
            result += f"[{segment}]"
        else:
            key = str(segment)
            if is_identifier_safe(key):
                result += f".{key}"
            else:
                result += f'.[{json.dumps(key, ensure_ascii=False)}]'
    return result


def reference_path_to_json(path: list[object]) -> list[object]:
    result: list[object] = []
    for segment in path:
        if isinstance(segment, AttributePathSegment):
            result.append({"type": "attr", "key": segment.key})
        else:
            result.append(segment)
    return result


def is_identifier_safe(value: str) -> bool:
    if not value or not value.isascii():
        return False
    if not (value[0].isalpha() or value[0] == "_"):
        return False
    return all(char.isalnum() or char == "_" for char in value[1:])
