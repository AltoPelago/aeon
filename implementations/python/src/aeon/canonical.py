from __future__ import annotations

import json
import re

from ._compat import dataclass
from ._numbers import normalize_number_literal, format_clarifier
from .ast import (
    Attribute,
    AttributePathSegment,
    Binding,
    BooleanLiteral,
    CloneReference,
    DateLiteral,
    DateTimeLiteral,
    Document,
    EncodingLiteral,
    InfinityLiteral,
    NullLiteral,
    NaNLiteral,
    Header,
    HexLiteral,
    ListNode,
    NodeLiteral,
    NumberLiteral,
    ObjectNode,
    PointerReference,
    RadixLiteral,
    SansaAddressLiteral,
    SeparatorLiteral,
    SymbolicLiteral,
    ProseLiteral,
    StringLiteral,
    ToggleLiteral,
    TimeLiteral,
    TupleLiteral,
    TypedValue,
    TypeAnnotation,
    Value,
)
from .errors import AeonError, CanonicalOrderingError
from .lexer import tokenize
from .parser import parse_tokens
from .spans import Position, Span


@dataclass(frozen=True, slots=True)
class CanonicalWarning:
    code: str
    message: str
    span: Span


@dataclass(slots=True)
class CanonicalResult:
    text: str
    errors: list[AeonError]
    warnings: tuple[CanonicalWarning, ...] = ()


@dataclass(slots=True)
class CanonicalizeOptions:
    max_attribute_depth: int = 1
    max_clarifier_values: int = 1
    max_generic_depth: int = 2
    max_generic_arguments: int = 32
    max_datatype_components: int = 64
    # Explicit lexical-v1 retains historical source bytes.
    ordering: str = "reference-safe-v1"
    max_ordering_edges: int = 1_000_000
    max_value_nesting_depth: int = 256
    warn_newlines: bool = False
    target: str = "header-prose"


def _zero_span() -> Span:
    pos = Position(line=1, column=1, offset=0)
    return Span(start=pos, end=pos)


DEFAULT_HEADER = {
    "encoding": StringLiteral(value="utf-8", raw="utf-8", delimiter='"', span=_zero_span()),
    "mode": StringLiteral(value="transport", raw="transport", delimiter='"', span=_zero_span()),
    "profile": StringLiteral(value="core", raw="core", delimiter='"', span=_zero_span()),
    "version": StringLiteral(value="1.0", raw="1.0", delimiter='"', span=_zero_span()),
}


def canonicalize(source: str, options: CanonicalizeOptions | None = None) -> CanonicalResult:
    effective = options or CanonicalizeOptions()
    try:
        if effective.target == "header-prose":
            return _canonicalize_revised(source, effective)
        if effective.target != "legacy":
            raise ValueError(f"Unsupported target: {effective.target}")
        has_bom = source.startswith("\ufeff")
        source = strip_leading_bom(source)
        lex_result = tokenize(source, header_prose=False)
        if lex_result.errors:
            return CanonicalResult(text="", errors=lex_result.errors)
        parse_result = parse_tokens(
            source,
            lex_result.tokens, header_prose=False,
            max_attribute_depth=effective.max_attribute_depth,
            max_clarifier_values=effective.max_clarifier_values,
            max_generic_depth=effective.max_generic_depth,
            max_generic_arguments=effective.max_generic_arguments,
            max_datatype_components=effective.max_datatype_components,
            max_value_nesting_depth=effective.max_value_nesting_depth,
            allow_literal_word_headers=effective.ordering != "lexical-v1",
            track_non_lf_strings=effective.warn_newlines,
        )
        if parse_result.errors or parse_result.document is None:
            return CanonicalResult(text="", errors=[error for error in parse_result.errors if isinstance(error, AeonError)])
        if effective.ordering not in ("lexical-v1", "reference-safe-v1"):
            return CanonicalResult(text="", errors=[CanonicalOrderingError(
                "CANONICAL_ORDERING_INVALID_OPTION", "Unknown canonical ordering contract", parse_result.document.span
            )])
        if effective.ordering == "reference-safe-v1":
            from ._canonical_ordering import canonicalize_document

            result = canonicalize_document(parse_result.document, effective)
        else:
            header = parse_result.document.header
            if header is not None and header.wrapper_attributes:
                return CanonicalResult(text="", errors=[CanonicalOrderingError(
                    "CANONICAL_ORDERING_CONFLICT", "Structured header wrapper metadata cannot be rendered", header.span
                )])
            result = CanonicalResult(text=render_document(parse_result.document), errors=[])
        span = parse_result.non_lf_string_span
        if not result.errors and span is not None:
            result.warnings = (CanonicalWarning(
                code="CANONICAL_NON_LF_NEWLINE",
                message="String value contains CRLF or bare CR. AEON recommends LF for portable text.",
                span=restore_bom_offset(span) if has_bom else span,
            ),)
        return result
    except RecursionError:
        return CanonicalResult(text="", errors=[AeonError(
            "Canonicalization exceeded the Python stack limit", _zero_span(), "UNSAFE_MAX_NESTING_DEPTH"
        )])


def _canonicalize_revised(source: str, options: CanonicalizeOptions) -> CanonicalResult:
    from ._canonical_ordering import render_revised
    from .core import CompileOptions, compile_source

    compiled = compile_source(source, CompileOptions(
        target=options.target, max_attribute_depth=options.max_attribute_depth,
        max_clarifier_values=options.max_clarifier_values, max_generic_depth=options.max_generic_depth,
        max_generic_arguments=options.max_generic_arguments, max_datatype_components=options.max_datatype_components,
        max_value_nesting_depth=options.max_value_nesting_depth, track_non_lf_strings=options.warn_newlines,
    ))
    if errors := compiled.conformance_errors():
        return CanonicalResult("", errors)
    document = compiled.document
    if options.ordering != "reference-safe-v1":
        return CanonicalResult("", [CanonicalOrderingError(
            "CANONICAL_ORDERING_INVALID_OPTION", "Revised source requires reference-safe-v1", document.span
        )])
    edges = options.max_ordering_edges
    if type(edges) is not int or not 0 <= edges <= 9_007_199_254_740_991:
        return CanonicalResult("", [CanonicalOrderingError(
            "CANONICAL_ORDERING_INVALID_OPTION", "max_ordering_edges must be a non-negative safe integer", document.span
        )])
    try:
        text = render_revised(document, edges)
    except AeonError as error:
        return CanonicalResult("", [error])
    warnings = []
    if compiled.inspection.version_support == "unsupported":
        warnings.append(CanonicalWarning(
            "UNSUPPORTED_VERSION", "Unsupported AEON version", document.header.fields["version"].span,
        ))
    if compiled.non_lf_string_span:
        warnings.append(CanonicalWarning(
            "CANONICAL_NON_LF_NEWLINE",
            "String value contains CRLF or bare CR. AEON recommends LF for portable text.",
            compiled.non_lf_string_span,
        ))
    return CanonicalResult(text, [], tuple(warnings))


def restore_bom_offset(span: Span) -> Span:
    def shift(position: Position) -> Position:
        return Position(position.line, position.column + (position.line == 1), position.offset + 1)

    return Span(shift(span.start), shift(span.end))


def strip_leading_bom(source: str) -> str:
    return source[1:] if source.startswith("\ufeff") else source


def render_document(document: Document) -> str:
    lines: list[str] = []
    lines.extend(render_header(document.header))
    for binding in sorted(document.bindings, key=lambda item: item.key):
        lines.extend(render_binding(binding, 0))
    return "\n".join(lines)


def render_header(header: Header | None) -> list[str]:
    if header is None:
        bindings = [
            Binding(key=key, value=value, datatype=None, attributes=[], span=value.span or _zero_span())
            for key, value in DEFAULT_HEADER.items()
        ]
    else:
        bindings = sorted(header.bindings, key=lambda item: item.key)
    lines = ["aeon:header = {"]
    for binding in bindings:
        lines.extend(render_binding(binding, 2))
    lines.append("}")
    return lines


def render_binding(binding: Binding, indent: int) -> list[str]:
    prefix = " " * indent
    identity = f"\\{binding.structural_id}\\" if binding.structural_id is not None else ""
    key = f"{format_binding_key(binding.key)}{identity}{render_attributes(binding.attributes)}{render_type(binding.datatype)}"

    if isinstance(binding.value, ObjectNode):
        lines = [f"{prefix}{key} = {{"]
        for child in sorted(binding.value.bindings, key=lambda item: item.key):
            lines.extend(render_binding(child, indent + 2))
        lines.append(f"{prefix}}}")
        return lines
    if isinstance(binding.value, ListNode):
        return render_list_binding(prefix, key, binding.value, indent)
    if isinstance(binding.value, TupleLiteral):
        return render_tuple_binding(prefix, key, binding.value, indent)
    if isinstance(binding.value, NodeLiteral):
        lines = render_node_value(binding.value, indent, inline_only=False)
        return [prefix + lines[0].lstrip(), *lines[1:]]

    value_lines = render_value(binding.value, indent, inline_only=True)
    if len(value_lines) == 1:
        return [f"{prefix}{key} = {value_lines[0]}"]
    return [f"{prefix}{key} = {value_lines[0]}", *value_lines[1:]]


def render_list_binding(prefix: str, key: str, value: ListNode, indent: int) -> list[str]:
    if all(is_simple_value(element) for element in value.elements):
        rendered = ", ".join(render_value(element, indent + 1, inline_only=True)[0] for element in value.elements)
        return [f"{prefix}{key} = [{rendered}]"]

    lines = [f"{prefix}{key} = ["]
    for index, element in enumerate(value.elements):
        item_lines = render_value(element, indent + 2, inline_only=False)
        if item_lines and not item_lines[0].startswith(" " * (indent + 2)):
            item_lines[0] = f"{' ' * (indent + 2)}{item_lines[0]}"
        if index < len(value.elements) - 1:
            item_lines[-1] = f"{item_lines[-1]},"
        lines.extend(item_lines)
    lines.append(f"{prefix}]")
    return lines


def render_tuple_binding(prefix: str, key: str, value: TupleLiteral, indent: int) -> list[str]:
    if all(is_simple_value(element) for element in value.elements):
        rendered = ", ".join(render_value(element, indent + 1, inline_only=True)[0] for element in value.elements)
        return [f"{prefix}{key} = ({rendered})"]

    lines = [f"{prefix}{key} = ("]
    for index, element in enumerate(value.elements):
        item_lines = render_value(element, indent + 2, inline_only=False)
        if item_lines and not item_lines[0].startswith(" " * (indent + 2)):
            item_lines[0] = f"{' ' * (indent + 2)}{item_lines[0]}"
        if index < len(value.elements) - 1:
            item_lines[-1] = f"{item_lines[-1]},"
        lines.extend(item_lines)
    lines.append(f"{prefix})")
    return lines


def render_value(value: Value, indent: int, inline_only: bool) -> list[str]:
    prefix = " " * indent

    if isinstance(value, TypedValue):
        rendered = render_value(value.value, indent, inline_only) if value.value is not None else [""]
        identity = f"\\{value.structural_id}\\" if value.structural_id is not None else ""
        head = f"{identity}{render_attributes(value.attributes)}{render_type(value.datatype)}"
        if not rendered:
            return [f"{head} = "]
        return [f"{head} = {rendered[0]}", *rendered[1:]]
    if isinstance(value, StringLiteral):
        return format_trimticks(value.value, indent) if value.trimticks is not None else [format_string(value.value)]
    if isinstance(value, NumberLiteral):
        return [format_number(value.raw or value.value)]
    if isinstance(value, InfinityLiteral):
        return [value.raw]
    if isinstance(value, NaNLiteral):
        return [value.raw]
    if isinstance(value, NullLiteral):
        return [format_null_literal(value)]
    if isinstance(value, BooleanLiteral):
        return ["true" if value.value else "false"]
    if isinstance(value, ToggleLiteral):
        return [value.value]
    if isinstance(value, HexLiteral):
        return [f"#{value.value.replace('_', '').lower()}"]
    if isinstance(value, RadixLiteral):
        return [f"%{value.value.replace('_', '')}"]
    if isinstance(value, EncodingLiteral):
        return [f"&{format_encoding_literal(value.value)}"]
    if isinstance(value, SeparatorLiteral):
        return [f"^{format_separator(value.raw or value.value)}"]
    if isinstance(value, SymbolicLiteral):
        return [format_symbolic(value.value)]
    if isinstance(value, SansaAddressLiteral):
        return [value.canonical or value.value or value.raw]
    if isinstance(value, (DateLiteral, DateTimeLiteral, TimeLiteral)):
        return [value.value]
    if isinstance(value, CloneReference):
        return [f"~{render_reference_path(value.path)}"]
    if isinstance(value, PointerReference):
        return [f"~>{render_reference_path(value.path)}"]
    if isinstance(value, ObjectNode):
        lines = [f"{prefix}{{".rstrip()]
        for binding in sorted(value.bindings, key=lambda item: item.key):
            lines.extend(render_binding(binding, indent + 2))
        lines.append(f"{prefix}}}".rstrip())
        return lines
    if isinstance(value, ListNode):
        if inline_only and all(is_simple_value(element) for element in value.elements):
            rendered = ", ".join(render_value(element, indent + 1, inline_only=True)[0] for element in value.elements)
            return [f"[{rendered}]"]
        lines = [f"{prefix}[".rstrip()]
        for index, element in enumerate(value.elements):
            item_lines = render_value(element, indent + 2, inline_only=False)
            if item_lines and not item_lines[0].startswith(" " * (indent + 2)):
                item_lines[0] = f"{' ' * (indent + 2)}{item_lines[0]}"
            if index < len(value.elements) - 1:
                item_lines[-1] = f"{item_lines[-1]},"
            lines.extend(item_lines)
        lines.append(f"{prefix}]".rstrip())
        return lines
    if isinstance(value, TupleLiteral):
        if inline_only and all(is_simple_value(element) for element in value.elements):
            rendered = ", ".join(render_value(element, indent + 1, inline_only=True)[0] for element in value.elements)
            return [f"({rendered})"]
        lines = [f"{prefix}(".rstrip()]
        for index, element in enumerate(value.elements):
            item_lines = render_value(element, indent + 2, inline_only=False)
            if item_lines and not item_lines[0].startswith(" " * (indent + 2)):
                item_lines[0] = f"{' ' * (indent + 2)}{item_lines[0]}"
            if index < len(value.elements) - 1:
                item_lines[-1] = f"{item_lines[-1]},"
            lines.extend(item_lines)
        lines.append(f"{prefix})".rstrip())
        return lines
    if isinstance(value, NodeLiteral):
        return render_node_value(value, indent, inline_only)
    return [""]


def render_node_value(value: NodeLiteral, indent: int, inline_only: bool) -> list[str]:
    prefix = " " * indent
    identity = f"\\{value.structural_id}\\" if value.structural_id is not None else ""
    head = f"<{format_node_tag(value)}{identity}{render_attributes(value.attributes)}{render_type(value.datatype)}"
    simple = all(is_simple_value(child) for child in value.children)

    if not value.children:
        return [f"{head}>"]
    if inline_only and simple:
        rendered = ", ".join(render_value(child, indent + 1, inline_only=True)[0] for child in value.children)
        return [f"{head}({rendered})>"]

    lines = [f"{prefix}{head}(".rstrip()]
    for index, child in enumerate(value.children):
        item_lines = render_value(child, indent + 2, inline_only=True)
        if item_lines and not item_lines[0].startswith(" " * (indent + 2)):
            item_lines[0] = f"{' ' * (indent + 2)}{item_lines[0]}"
        if index < len(value.children) - 1:
            item_lines[-1] = f"{item_lines[-1]},"
        lines.extend(item_lines)
    lines.append(f"{prefix})>".rstrip())
    return lines


def render_attributes(attributes: list[Attribute]) -> str:
    if not attributes:
        return ""

    merged_entries = {}
    for attribute in attributes:
        for key, value in attribute.entries.items():
            merged_entries[key] = value

    rendered = []
    for key, entry in sorted(merged_entries.items(), key=lambda item: item[0]):
        if isinstance(entry.value, NodeLiteral):
            rendered.append(render_compact_inline_value(entry.value))
            continue
        identity = f"\\{entry.structural_id}\\" if entry.structural_id is not None else ""
        rendered.append(
            f"{format_binding_key(key)}{identity}{render_attributes(entry.attributes)}{render_type(entry.datatype)} = {render_value_inline(entry.value)}"
        )
    return f"@{{{', '.join(rendered)}}}"


def render_type(datatype: TypeAnnotation | None) -> str:
    if datatype is None:
        return ""
    text = datatype.name
    if datatype.generic_args:
        text += "<" + ", ".join(datatype.generic_args) + ">"
    if datatype.clarifiers:
        text += "[" + ", ".join(format_clarifier(value) for value in datatype.clarifiers) + "]"
    return f":{text}"


def render_value_inline(value: Value) -> str:
    return render_compact_inline_value(value)


def render_compact_inline_value(value: Value) -> str:
    if isinstance(value, TypedValue):
        return f"{render_attributes(value.attributes)}{render_type(value.datatype)} = {render_compact_inline_value(value.value)}"
    if isinstance(value, StringLiteral):
        return format_compact_trimtick(value.value) if value.trimticks is not None else format_string(value.value)
    if isinstance(value, NumberLiteral):
        return format_number(value.raw or value.value)
    if isinstance(value, InfinityLiteral):
        return value.raw
    if isinstance(value, NaNLiteral):
        return value.raw
    if isinstance(value, NullLiteral):
        return format_null_literal(value)
    if isinstance(value, BooleanLiteral):
        return "true" if value.value else "false"
    if isinstance(value, ToggleLiteral):
        return value.value
    if isinstance(value, HexLiteral):
        return f"#{value.value.replace('_', '').lower()}"
    if isinstance(value, RadixLiteral):
        return f"%{value.value.replace('_', '')}"
    if isinstance(value, EncodingLiteral):
        return f"&{format_encoding_literal(value.value)}"
    if isinstance(value, SeparatorLiteral):
        return f"^{format_separator(value.raw or value.value)}"
    if isinstance(value, SymbolicLiteral):
        return format_symbolic(value.value)
    if isinstance(value, SansaAddressLiteral):
        return value.canonical or value.value or value.raw
    if isinstance(value, (DateLiteral, DateTimeLiteral, TimeLiteral)):
        return value.value
    if isinstance(value, CloneReference):
        return f"~{render_reference_path(value.path)}"
    if isinstance(value, PointerReference):
        return f"~>{render_reference_path(value.path)}"
    if isinstance(value, ObjectNode):
        bindings = []
        for binding in sorted(value.bindings, key=lambda item: item.key):
            if isinstance(binding.value, NodeLiteral):
                bindings.append(render_compact_inline_value(binding.value))
                continue
            key = f"{format_binding_key(binding.key)}{render_attributes(binding.attributes)}{render_type(binding.datatype)}"
            bindings.append(f"{key} = {render_compact_inline_value(binding.value)}")
        return "{ " + ", ".join(bindings) + " }" if bindings else "{ }"
    if isinstance(value, ListNode):
        return "[" + ", ".join(render_compact_inline_value(element) for element in value.elements) + "]"
    if isinstance(value, TupleLiteral):
        return "(" + ", ".join(render_compact_inline_value(element) for element in value.elements) + ")"
    if isinstance(value, NodeLiteral):
        identity = f"\\{value.structural_id}\\" if value.structural_id is not None else ""
        head = f"<{format_node_tag(value)}{identity}{render_attributes(value.attributes)}{render_type(value.datatype)}"
        if not value.children:
            return f"{head}>"
        return f"{head}({', '.join(render_compact_inline_value(child) for child in value.children)})>"
    return ""


def render_reference_path(path: list[object]) -> str:
    if not path:
        return ""
    result = ""
    for index, segment in enumerate(path):
        if isinstance(segment, int):
            result += f"[{segment}]"
            continue
        if isinstance(segment, AttributePathSegment):
            if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", segment.key):
                result += f".@.{segment.key}"
            else:
                result += f".@.[{format_string(segment.key)}]"
            continue
        member = str(segment)
        if index > 0:
            result += "."
        if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", member):
            result += member
        else:
            result += f"[{format_string(member)}]"
    return result


def format_encoding_literal(value: str) -> str:
    return value


def format_node_tag(node: NodeLiteral) -> str:
    if node.tag == "aeon" and node.datatype is not None and not node.attributes and node.structural_id is None:
        return format_string(node.tag)
    return node.tag if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", node.tag) else format_string(node.tag)


def format_binding_key(key: str) -> str:
    return key if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", key) else format_string(key)


def format_null_literal(value: NullLiteral) -> str:
    return f"!{value.value}" if value.mode == "reserved" else f"!{format_string(value.value)}"


def format_string(value: str) -> str:
    out: list[str] = []
    for char in value:
        if char == '"':
            out.append('\\"')
        elif char == "\\":
            out.append("\\\\")
        elif char == "\n":
            out.append("\\n")
        elif char == "\r":
            out.append("\\r")
        elif char == "\t":
            out.append("\\t")
        else:
            code = ord(char)
            if code < 0x20:
                out.append(f"\\u{code:04x}")
            else:
                out.append(char)
    return '"' + "".join(out) + '"'


def format_symbolic(value: str) -> str:
    out: list[str] = []
    for char in value:
        if char == "|":
            out.append("\\|")
        elif char == "\\":
            out.append("\\\\")
        elif char == "\n":
            out.append("\\n")
        elif char == "\r":
            out.append("\\r")
        elif char == "\t":
            out.append("\\t")
        else:
            code = ord(char)
            if code < 0x20:
                out.append(f"\\u{code:04x}")
            else:
                out.append(char)
    return "|" + "".join(out) + "|"


def format_trimticks(value: str, indent: int) -> list[str]:
    if "\n" not in value:
        return [format_compact_trimtick(value)]
    nonblank = [line for line in value.split("\n") if line]
    if nonblank and all(line.startswith(" ") for line in nonblank):
        return [format_compact_trimtick(value)]
    prefix = " " * indent
    body_prefix = " " * (indent + 2)
    return [">`", *(f"{body_prefix}{format_trimtick_line(line)}" for line in value.split("\n")), f"{prefix}`"]


def format_compact_trimtick(value: str) -> str:
    if "\n" not in value:
        return f">`{format_trimtick_line(value)}`"
    lines = value.split("\n")
    first_nonblank = next((line for line in lines if line), "")
    gutter = "\t" if first_nonblank.startswith(" ") else " "
    protected_value = "\n".join("" if not line else f"{gutter}{line}" for line in lines)
    if value.startswith("\n"):
        protected_value = "\n" + protected_value
    return f">`{format_trimtick_line(protected_value)}`"


def format_trimtick_line(value: str) -> str:
    out: list[str] = []
    for char in value:
        if char == "\\":
            out.append("\\\\")
        elif char == "`":
            out.append("\\`")
        elif char == "\n":
            out.append("\\n")
        elif char == "\r":
            out.append("\\r")
        elif char == "\t":
            out.append("\\t")
        elif ord(char) < 0x20:
            out.append(f"\\u{ord(char):04x}")
        else:
            out.append(char)
    return "".join(out)


def format_number(raw: str) -> str:
    return normalize_number_literal(raw)


def format_separator(raw: str) -> str:
    return raw[1:] if raw.startswith("^") else raw


def is_simple_value(value: Value) -> bool:
    if isinstance(value, ProseLiteral):
        return "\n" not in value.value
    if isinstance(value, TypedValue):
        return value.value is not None and is_simple_value(value.value)
    if isinstance(value, StringLiteral) and value.trimticks is not None and "\n" in value.value:
        return False
    return isinstance(
        value,
        (
        StringLiteral,
        NumberLiteral,
        InfinityLiteral,
        NaNLiteral,
        NullLiteral,
        BooleanLiteral,
            ToggleLiteral,
            HexLiteral,
            RadixLiteral,
            EncodingLiteral,
            SeparatorLiteral,
            SymbolicLiteral,
            SansaAddressLiteral,
            DateLiteral,
            DateTimeLiteral,
            TimeLiteral,
            CloneReference,
            PointerReference,
        ),
    )
