from __future__ import annotations

import json
import re
import sys
from collections.abc import Collection, Generator
from typing import cast

from ._compat import dataclass
from ._numbers import normalize_number_literal, format_clarifier
from .ast import (
    Attribute,
    AttributeEntry,
    AttributePathSegment,
    Binding,
    BooleanLiteral,
    CloneReference,
    DateLiteral,
    DateTimeLiteral,
    Document,
    EncodingLiteral,
    InfinityLiteral,
    NaNLiteral,
    NullLiteral,
    Header,
    HexLiteral,
    ListNode,
    NodeLiteral,
    NumberLiteral,
    ObjectNode,
    PointerReference,
    ProseLiteral,
    RadixLiteral,
    ReferencePathSegment,
    SansaAddressLiteral,
    SeparatorLiteral,
    SymbolicLiteral,
    StringLiteral,
    ToggleLiteral,
    TimeLiteral,
    TupleLiteral,
    TypedValue,
    TypeAnnotation,
    Value,
)
from .errors import (
    AeonError,
    AttributeDepthExceededError,
    EventCountExceededError,
    ResourceLimitExceededError,
    DuplicateStructuralIdentityError,
    DatatypeComponentsExceededError,
    GenericArgumentsExceededError,
    GenericDepthExceededError,
    HeaderConflictError,
    InvalidSeparatorCharError,
    NestingDepthExceededError,
    ClarifierValuesExceededError,
    SyntaxError,
    UnsafeMaxNestingDepthError,
)
from .lexer import Token
from ._reference_path import ReferenceCursor
from .sansa import parse_address
from .spans import Position, Span
from .prose import normalize_prose

STANDARD_FIELDS = {"mode": "symbol", "version": "kadot", "profile": "string"}

RESERVED_ATTRIBUTE_KEYS = {"@", "@items", "@sourceItems", "__proto__", "constructor", "prototype"}

RESERVED_NULL_SENTINELS = {"none", "notSet", "notApplicable", "tombstone"}
BARE_KEY_TOKEN_KINDS = {"IDENT", "TRUE", "FALSE", "YES", "NO", "ON", "OFF"}
DATATYPE_NAME_TOKEN_KINDS = BARE_KEY_TOKEN_KINDS

PARSER_STACK_SAFE_MAX_NESTING_DEPTH = 512
# Downstream AST consumers support the portable 256-level nesting limit.
HEADER_PROSE_MAX_NESTING_DEPTH = 256


@dataclass(slots=True)
class ParseResult:
    document: Document | None
    errors: list[Exception]
    non_lf_string_span: Span | None = None


class Parser:
    def __init__(
        self,
        source: str,
        tokens: list[Token],
        max_clarifier_values: int = 1,
        max_generic_depth: int = 2,
        max_generic_arguments: int = 32,
        max_datatype_components: int = 64,
        max_attribute_depth: int = 1,
        max_value_nesting_depth: int = 256,
        *,
        allow_literal_word_headers: bool = True,
        header_prose: bool = False,
        max_events: int | None = None,
        max_path_depth: int = 1024,
        max_path_characters: int = 8192,
        max_string_codepoints: int = 1_048_576,
        max_numeric_literal_characters: int = 1024,
        max_key_segment_codepoints: int = 1024,
        max_list_items: int = 65_536,
        max_tuple_items: int = 65_536,
        track_non_lf_strings: bool = False,
    ) -> None:
        self.header_prose = header_prose
        self.max_events = max_events if header_prose else None
        self.max_path_depth = max_path_depth
        self.max_path_characters = max_path_characters
        self.path_lengths: list[int] = []
        self.max_string_codepoints = max_string_codepoints
        self.max_numeric_literal_characters = max_numeric_literal_characters
        self.max_key_segment_codepoints = max_key_segment_codepoints
        self.max_list_items = max_list_items
        self.max_tuple_items = max_tuple_items
        self.event_count = 0
        self.in_header = False
        self.selectors: list[ReferencePathSegment] = []
        self.source = source
        self.tokens = tokens
        self.current = 0
        self.max_clarifier_values = max_clarifier_values
        self.max_generic_depth = max_generic_depth
        self.max_generic_arguments = max_generic_arguments
        self.max_datatype_components = max_datatype_components
        self.max_attribute_depth = max_attribute_depth
        self.max_value_nesting_depth = max_value_nesting_depth
        self.allow_literal_word_headers = allow_literal_word_headers
        self.track_non_lf_strings = track_non_lf_strings
        self.non_lf_string_span: Span | None = None
        self.current_nesting_depth = 0
        self.errors: list[Exception] = []
        self.deferred_errors: list[Exception] = []
        self.structural_identities: set[str] = set()

    def skip_layout(self) -> None:
        while self.check("NEWLINE"):
            self.advance()

    def parse(self) -> ParseResult:
        try:
            document = self.parse_document()
            return ParseResult(
                document=document,
                errors=self.errors,
                non_lf_string_span=None if self.errors else self.non_lf_string_span,
            )
        except AeonError as error:
            self.errors.append(error)
            return ParseResult(document=None, errors=self.errors)

    def parse_document(self) -> Document:
        start = self.peek().span.start
        header: Header | None = None
        bindings: list[Binding] = []
        if self.header_prose:
            self.skip_layout()
            if self.check("COLON"):
                self.in_header = True
                header = self.parse_initial_header()
                self.in_header = False
            while not self.check("EOF"):
                bindings.append(self.parse_binding())
                self.consume_member_delimiter("EOF", "Expected top-level binding delimiter")
            return Document(header, bindings, Span(start, self.peek().span.end))

        self.skip_separators()
        if self.is_header_start():
            header = self.parse_header()
        self.skip_separators()
        while not self.check("EOF"):
            try:
                if bindings and self.is_structured_header_start():
                    token = self.peek()
                    self.errors.append(
                        SyntaxError(
                            "Structured headers must precede body bindings",
                            token.span,
                        )
                    )
                    self.parse_header(structured_only=True)
                    self.skip_separators()
                    continue
                binding = self.parse_binding()
                bindings.append(binding)
                if not self.check("EOF") and not self.check("NEWLINE") and not self.check("COMMA"):
                    raise SyntaxError("Expected top-level binding delimiter", self.peek().span)
            except AeonError as error:
                self.errors.append(error)
                if self.deferred_errors:
                    self.errors.extend(self.deferred_errors)
                    self.deferred_errors.clear()
                self.synchronize_to_top_level_binding()
            self.skip_separators()
        end = self.previous().span.end
        return Document(header=header, bindings=bindings, span=Span(start=start, end=end))

    def synchronize_to_top_level_binding(self) -> None:
        if not self.check("EOF"):
            self.advance()
        while not self.check("EOF"):
            at_line_start = self.peek().span.start.column == 1
            if at_line_start and (
                self.check("LANGLE")
                or (self.is_key_token(self.peek()) and (self.check_next("EQUALS") or self.check_next("COLON")))
            ):
                return
            self.advance()

    def is_header_start(self) -> bool:
        if not self.check("IDENT") or self.peek().value != "aeon":
            return False
        header = self.header_token_indices()
        if header is None:
            return False
        _, field_index, equals_index = header
        field_token = self.tokens[field_index]
        equals_token = self.tokens[equals_index] if equals_index is not None else None
        if field_token.kind == "IDENT" and field_token.value == "envelope" and equals_token is not None:
            return False
        # A literal word followed by a datatype suffix still starts a body binding.
        return field_token.kind == "IDENT" or (self.allow_literal_word_headers and equals_token is not None)

    def is_structured_header_start(self) -> bool:
        header = self.header_token_indices()
        if header is None:
            return False
        _, field_index, equals_index = header
        field_token = self.tokens[field_index]
        return (
            field_token.kind == "IDENT"
            and field_token.value == "header"
            and (equals_index is not None or self.tokens[self.skip_layout_index(field_index + 1)].kind == "AT")
        )

    def skip_layout_index(self, index: int) -> int:
        while index < len(self.tokens) and self.tokens[index].kind == "NEWLINE":
            index += 1
        return index

    def header_token_indices(self) -> tuple[int, int, int | None] | None:
        if not self.check("IDENT") or self.peek().value != "aeon":
            return None
        colon_index = self.skip_layout_index(self.current + 1)
        if colon_index >= len(self.tokens) or self.tokens[colon_index].kind != "COLON":
            return None
        field_index = self.skip_layout_index(colon_index + 1)
        if field_index >= len(self.tokens) or self.tokens[field_index].kind not in BARE_KEY_TOKEN_KINDS:
            return None
        equals_index = self.skip_layout_index(field_index + 1)
        if equals_index >= len(self.tokens) or self.tokens[equals_index].kind != "EQUALS":
            equals_index = None
        return colon_index, field_index, equals_index

    def parse_initial_header(self) -> Header:
        """Only the initial root slot gives a colon namespace meaning."""
        start = self.peek().span.start
        bindings: list[Binding] = []
        expanded = False
        while self.check("COLON"):
            marker = self.advance()
            self.skip_layout()
            token = self.peek()
            wrapper = token.kind == "IDENT" and token.value == "aeon"
            if expanded or (wrapper and bindings):
                raise AeonError("Mixed or repeated header", marker.span, "HEADER_CONFLICT")
            if wrapper:
                expanded = True
                self.advance()
                self.skip_layout()
                if not self.check("EQUALS"):
                    # A forbidden identity token can span more than its introducer.
                    pos = self.peek().span.start
                    end = self.peek().span.end
                    if self.check("STRUCTURAL_IDENTITY"):
                        end = Position(pos.line, pos.column + 1, pos.offset + 1)
                    raise SyntaxError("Expected '=' after the bare header wrapper", Span(pos, end))
                self.advance()
                self.skip_layout()
                bindings = self.parse_tree(self.parse_object()).bindings
                if not bindings:
                    raise SyntaxError("The header must contain a field", self.previous().span)
            else:
                binding = self.parse_binding(header_start=marker.span.start)
                if binding.key in STANDARD_FIELDS and binding.datatype is None and not isinstance(binding.value, NodeLiteral):
                    binding.datatype = TypeAnnotation(
                        STANDARD_FIELDS[binding.key], [], [], token.span, intrinsic=True,
                    )
                bindings.append(binding)
            end = self.previous().span.end
            self.consume_member_delimiter("EOF", "Expected header field delimiter")
        return Header(bindings, {b.key: b.value for b in bindings}, expanded, not expanded, Span(start, end))

    def parse_header(self, *, structured_only: bool = False) -> Header:
        start = self.peek().span.start
        bindings: list[Binding] = []
        fields: dict[str, Value] = {}
        wrapper_attributes: list[Attribute] = []
        has_structured = False
        has_shorthand = False
        end = start
        is_header_start = self.is_structured_header_start if structured_only else self.is_header_start
        while is_header_start():
            field_start = self.peek().span.start
            self.advance()
            self.skip_separators()
            self.consume("COLON", "Expected ':' after 'aeon'")
            self.skip_separators()
            field_token = self.consume_one_of(BARE_KEY_TOKEN_KINDS, "Expected header field name")
            field_name = field_token.value
            binding = self.parse_binding(header_key=field_name, header_start=field_start)
            end = binding.span.end
            if field_name == "header" and isinstance(binding.value, ObjectNode):
                has_structured = True
                wrapper_attributes.extend(binding.attributes)
                for field in binding.value.bindings:
                    if isinstance(field.value, NodeLiteral) and field.key.startswith("aeon:") and len(field.key) > 5:
                        field.key = field.key[5:]
                    bindings.append(field)
                    fields[field.key] = field.value
            else:
                has_shorthand = True
                bindings.append(binding)
                fields[field_name] = binding.value
            if not self.check("EOF") and not self.check("NEWLINE") and not self.check("COMMA"):
                raise SyntaxError("Expected header binding delimiter", self.peek().span)
            self.skip_separators()
        if has_structured and has_shorthand:
            self.errors.append(HeaderConflictError(Span(start=start, end=end)))
        return Header(
            bindings=bindings, fields=fields, has_structured=has_structured,
            has_shorthand=has_shorthand, span=Span(start=start, end=end),
            wrapper_attributes=wrapper_attributes,
        )

    def parse_tree(self, root: Generator):
        """Drive recursive grammar productions without growing the Python call stack.

        Each production yields a child parser and receives the completed child.
        Keep the active selectors until its caller resumes, including attributes
        and anonymous items which have no binding frame of their own.
        """
        stack = [root]
        # Preserve the legacy parser's stack budget for recursive consumers
        # such as canonicalization. The revised target uses its value limit.
        legacy_budget = None if self.header_prose else sys.getrecursionlimit()
        result = None
        try:
            while stack:
                try:
                    child = stack[-1].send(result)
                except StopIteration as done:
                    stack.pop()
                    result = done.value
                else:
                    if legacy_budget is not None and len(stack) >= legacy_budget:
                        raise AeonError("Parser stack limit exceeded", self.peek().span, "UNSAFE_MAX_NESTING_DEPTH")
                    stack.append(child)
                    result = None
            return result
        except AeonError as error:
            if self.header_prose and (
                isinstance(error, (NestingDepthExceededError, DuplicateStructuralIdentityError))
                or (error.code == "DUPLICATE_KEY" and error.path is None)
            ):
                from .core import HEADER_ROOT, format_reference_target_path
                root_path = HEADER_ROOT if self.in_header else "$"
                error.path = root_path + format_reference_target_path(self.selectors)[1:]
            raise
        finally:
            for parser in reversed(stack):
                parser.close()
            self.selectors.clear()
            self.path_lengths.clear()

    def enter_node_key(self, token: Token, *, attribute: bool = False) -> None:
        if self.header_prose:
            if not self.is_key_token(token):
                return  # The node parser diagnoses a missing or malformed tag.
            self.key_from_token(token)
        self.enter_selector(AttributePathSegment(key=token.value) if attribute else token.value, token.span)

    def enter_selector(self, segment: ReferencePathSegment, span: Span) -> None:
        if self.header_prose:
            from .core import HEADER_ROOT, format_reference_target_path
            parent = self.path_lengths[-1] if self.path_lengths else len(HEADER_ROOT if self.in_header else "$")
            length = parent + len(format_reference_target_path([segment])) - 1
            if length > self.max_path_characters:
                raise ResourceLimitExceededError("max_path_characters", length, self.max_path_characters, span)
            self.path_lengths.append(length)
        self.selectors.append(segment)

    def leave_selector(self) -> None:
        self.selectors.pop()
        if self.header_prose:
            self.path_lengths.pop()

    def admit_event(self, start: Position) -> None:
        """Reserve the occurrence before reading its key, attributes or value."""
        if not self.header_prose:
            return
        if self.max_events is not None and self.event_count >= self.max_events:
            raise EventCountExceededError(self.event_count + 1, self.max_events, Span(start, start))
        depth = int(self.in_header) + len(self.selectors) + 1
        if depth > self.max_path_depth:
            raise ResourceLimitExceededError("max_path_depth", depth, self.max_path_depth, Span(start, start))
        self.event_count += 1

    def parse_binding(self, *, header_key: str | None = None, header_start: Position | None = None) -> Binding:
        return self.parse_tree(self.binding(header_key=header_key, header_start=header_start))

    def binding(self, *, header_key: str | None = None, header_start: Position | None = None) -> Generator[Generator, object, Binding]:
        self.admit_event(header_start or self.peek().span.start)
        key_index = self.skip_layout_index(self.current + 1) if self.check("LANGLE") else self.current
        name = self.tokens[key_index]
        key_span = name.span if self.header_prose else None
        start = header_start or self.peek().span.start
        if header_key is None:
            if self.check("LANGLE"):
                self.enter_node_key(name)
                node = cast(NodeLiteral, (yield self.parse_value()))
                self.leave_selector()
                return Binding(key=node.tag, value=node, datatype=None, attributes=[],
                               span=Span(start, cast(Span, node.span).end), key_span=key_span)
            key = self.key_from_token(self.consume_key_token("Expected binding key"))
        else:
            key = header_key
            self.skip_separators()
        self.enter_selector(key, name.span)
        if header_key is None:
            self.skip_layout()
        structural_id = self.parse_optional_structural_identity()
        self.skip_layout()
        attributes: list[Attribute] = []
        if self.check("AT"):
            attributes.append((yield self.parse_attribute(1)))
            self.skip_layout()
            if self.check("AT"):
                raise SyntaxError("Only one attribute block is allowed before a binding datatype", self.peek().span)
        datatype: TypeAnnotation | None = None
        if self.check("COLON"):
            self.advance()
            self.skip_layout()
            datatype = self.parse_type_annotation()
            self.skip_layout()
        self.consume("EQUALS", f"Expected '=' after key '{key}'")
        if header_key is None and not self.header_prose:
            self.skip_separators()
        else:
            self.skip_layout()
        # The structured header groups fields without adding a value nesting level.
        if header_key == "header" and self.check("LBRACE"):
            value = yield self.parse_object()
        else:
            value = yield self.parse_value(allow_node=False)
        end = self.previous().span.end
        if self.check("AT"):
            raise SyntaxError("Postfix literal attributes are not valid Core v1 syntax", self.peek().span)
        self.leave_selector()
        return Binding(key=key, value=value, datatype=datatype, attributes=attributes, span=Span(start=start, end=end), structural_id=structural_id, key_span=key_span)

    def parse_attribute(self, depth: int) -> Generator[Generator, object, Attribute]:
        if depth > self.max_attribute_depth:
            raise AttributeDepthExceededError("$", depth, self.max_attribute_depth, self.peek().span)
        start = self.peek().span.start
        self.consume("AT", "Expected '@'")
        self.skip_layout()
        self.consume("LBRACE", "Expected '{' after '@'")
        entries: dict[str, AttributeEntry] = {}
        self.skip_layout()
        while not self.check("RBRACE") and not (self.header_prose and self.check("EOF")):
            self.admit_event(self.peek().span.start)
            if self.check("LANGLE"):
                name = self.tokens[self.skip_layout_index(self.current + 1)]
                self.enter_node_key(name, attribute=True)
                node = cast(NodeLiteral, (yield self.parse_value(node_attribute_depth=depth + 1)))
                span = cast(Span, node.head_span)
                if node.tag in RESERVED_ATTRIBUTE_KEYS:
                    raise SyntaxError(f"Reserved attribute key: {node.tag}", span)
                if node.tag in entries:
                    raise AeonError(message=f"Duplicate key: '{node.tag}'", span=name.span if self.header_prose else span, code="DUPLICATE_KEY")
                self.leave_selector()
                entries[node.tag] = AttributeEntry(value=node, datatype=None, span=node.span)
                self.consume_member_delimiter("RBRACE", "Expected attribute delimiter")
                continue
            key_token = self.consume_key_token("Expected attribute key")
            entry_start = key_token.span.start
            key = self.key_from_token(key_token)
            self.enter_selector(AttributePathSegment(key=key), key_token.span)
            if key in RESERVED_ATTRIBUTE_KEYS:
                raise SyntaxError(f"Reserved attribute key: {key}", key_token.span)
            if key in entries:
                raise AeonError(message=f"Duplicate key: '{key}'", span=key_token.span, code="DUPLICATE_KEY")
            self.skip_layout()
            structural_id = self.parse_optional_structural_identity()
            self.skip_layout()
            attributes: list[Attribute] = []
            if self.check("AT"):
                attributes.append((yield self.parse_attribute(depth + 1)))
                self.skip_layout()
                if self.check("AT"):
                    raise SyntaxError("Only one attribute block is allowed before an attribute entry datatype", self.peek().span)
            datatype: TypeAnnotation | None = None
            if self.check("COLON"):
                self.advance()
                self.skip_layout()
                datatype = self.parse_type_annotation()
                self.skip_layout()
            self.consume("EQUALS", "Expected '=' in attribute")
            self.skip_value_layout()
            value = yield self.parse_value(allow_node=False)
            self.leave_selector()
            entries[key] = AttributeEntry(
                value=value,
                datatype=datatype,
                attributes=attributes,
                structural_id=structural_id,
                span=Span(start=entry_start, end=value.span.end if value.span else self.previous().span.end),
            )
            self.consume_member_delimiter("RBRACE", "Expected attribute delimiter")
        end = self.consume("RBRACE", "Expected '}' to close attribute").span.end
        return Attribute(entries=entries, span=Span(start=start, end=end))

    def parse_type_annotation(
        self,
        generic_depth: int = 0,
        components: list[int] | None = None,
        generic_names: list[tuple[str, Span]] | None = None,
    ) -> TypeAnnotation:
        if generic_names is None:
            generic_names = []
        if components is None:
            components = [0]
        self.count_datatype_component(components, self.peek().span)
        start = self.peek().span.start
        name_token = self.peek()
        if name_token.kind not in DATATYPE_NAME_TOKEN_KINDS:
            raise SyntaxError("Expected type name", name_token.span)
        self.advance()
        name = name_token.value
        if self.header_prose and generic_depth:
            generic_names.append((name, name_token.span))
        end = name_token.span.end
        generic_args: list[str] = []
        clarifiers: list[str | int | float | NumberLiteral] = []
        self.skip_layout()
        if self.check("LANGLE"):
            if generic_depth + 1 > self.max_generic_depth:
                raise GenericDepthExceededError(generic_depth + 1, self.max_generic_depth, self.peek().span)
            self.advance()
            self.skip_layout()
            generic_args.append(self.parse_generic_argument(generic_depth, components, generic_names))
            self.enforce_generic_argument_count(len(generic_args))
            self.skip_layout()
            while self.check("COMMA"):
                self.advance()
                self.skip_layout()
                generic_args.append(self.parse_generic_argument(generic_depth, components, generic_names))
                self.enforce_generic_argument_count(len(generic_args))
                self.skip_layout()
            end = self.consume("RANGLE", "Expected '>' to close generic arguments").span.end
            self.skip_layout()
        if self.check("LBRACKET"):
            self.advance()
            self.skip_layout()
            while True:
                token = self.peek()
                if token.kind == "RBRACKET":
                    if not clarifiers:
                        raise SyntaxError("Datatype clarifier must contain at least one string or number", token.span)
                    break
                if token.kind not in {"STRING", "NUMBER"}:
                    raise SyntaxError("Expected clarifier value", token.span)
                self.advance()
                if len(clarifiers) >= self.max_clarifier_values:
                    raise ClarifierValuesExceededError(len(clarifiers) + 1, self.max_clarifier_values, token.span)
                self.count_datatype_component(components, token.span)
                if token.kind == "STRING":
                    self.check_string_limit(token.value, token.span)
                    self.observe_string(token.value, token.span)
                    clarifiers.append(token.value)
                else:
                    clarifiers.append(self.number_literal(token))
                self.skip_layout()
                if self.check("RBRACKET"):
                    break
                self.consume("COMMA", "Expected ',' between clarifier values")
                self.skip_layout()
            end = self.consume("RBRACKET", "Expected ']' to close datatype clarifier").span.end
            self.skip_layout()
            if self.check("LBRACKET"):
                raise SyntaxError('Datatype clarifiers must use a single bracketed list like \'sep["/", "."]\'', self.peek().span)
        return TypeAnnotation(
            name=name,
            generic_args=generic_args,
            clarifiers=clarifiers,
            generic_names=tuple(generic_names) if not generic_depth else (),
            span=Span(start=start, end=end),
        )

    def parse_generic_argument(
        self, generic_depth: int, components: list[int], generic_names: list[tuple[str, Span]],
    ) -> str:
        token = self.peek()
        if token.kind not in DATATYPE_NAME_TOKEN_KINDS:
            raise SyntaxError("Expected generic argument", token.span)
        nested = self.parse_type_annotation(generic_depth + 1, components, generic_names)
        return self.format_type_annotation(nested)

    def enforce_generic_argument_count(self, observed: int) -> None:
        if observed > self.max_generic_arguments:
            raise GenericArgumentsExceededError(observed, self.max_generic_arguments, self.previous().span)

    def count_datatype_component(self, components: list[int], span: Span) -> None:
        components[0] += 1
        if components[0] > self.max_datatype_components:
            raise DatatypeComponentsExceededError(components[0], self.max_datatype_components, span)

    def format_type_annotation(self, annotation: TypeAnnotation) -> str:
        generic_suffix = ""
        if annotation.generic_args:
            generic_suffix = "<" + ", ".join(annotation.generic_args) + ">"
        clarifier_suffix = ""
        if annotation.clarifiers:
            clarifier_suffix = "[" + ", ".join(self.format_clarifier(value) for value in annotation.clarifiers) + "]"
        return f"{annotation.name}{generic_suffix}{clarifier_suffix}"

    @staticmethod
    def format_clarifier(value: str | int | float | NumberLiteral) -> str:
        return format_clarifier(value)

    def parse_separator_char(self) -> str:
        token = self.peek()
        if token.kind in {
            "IDENT",
            "NUMBER",
            "STRING",
            "SYMBOL",
            "DOT",
            "AT",
            "HASH",
            "DOLLAR",
            "PERCENT",
            "AMPERSAND",
            "CARET",
            "EQUALS",
            "TILDE",
            "LANGLE",
            "RANGLE",
            "COLON",
            "COMMA",
            "SEMICOLON",
            "LBRACKET",
            "RBRACKET",
        }:
            value = token.value
            self.advance()
        else:
            raise SyntaxError("Expected separator character", token.span)
        if len(value) != 1 or not self.is_allowed_separator_spec_char(value):
            raise InvalidSeparatorCharError(value, token.span)
        return value

    def parse_custom_bracket_spec(self) -> str:
        token = self.peek()
        if token.kind == "RBRACKET":
            raise SyntaxError("Expected separator character", token.span)
        if token.kind in {
            "IDENT",
            "NUMBER",
            "STRING",
            "SYMBOL",
            "DOT",
            "AT",
            "HASH",
            "DOLLAR",
            "PERCENT",
            "AMPERSAND",
            "CARET",
            "EQUALS",
            "TILDE",
            "LANGLE",
            "RANGLE",
            "COLON",
            "COMMA",
            "SEMICOLON",
            "LBRACKET",
            "RBRACKET",
        }:
            value = token.value
            self.advance()
            return value
        raise SyntaxError("Expected separator character", token.span)

    def record_legacy_node_followup_error(self) -> None:
        for index in range(self.current + 2, len(self.tokens) - 3):
            token = self.tokens[index]
            if token.kind == "EOF":
                return
            if token.kind != "COLON":
                continue
            name_token = self.tokens[index + 1]
            angle_token = self.tokens[index + 2]
            arg_token = self.tokens[index + 3]
            if name_token.kind != "IDENT" or angle_token.kind != "LANGLE":
                continue
            if arg_token.kind in {"IDENT", "NUMBER"}:
                continue
            self.deferred_errors.append(SyntaxError("Expected generic argument", arg_token.span))
            return

    @staticmethod
    def is_allowed_separator_spec_char(value: str) -> bool:
        return bool(re.fullmatch(r"[A-Za-z0-9!#$%&*+\-.:;=?@^_|~<>]", value))

    def number_literal(self, token: Token) -> NumberLiteral:
        raw = token.value
        if self.header_prose and len(raw) > self.max_numeric_literal_characters:
            raise ResourceLimitExceededError(
                "max_numeric_literal_characters", len(raw), self.max_numeric_literal_characters, token.span
            )
        return NumberLiteral(value=normalize_number_literal(raw), raw=raw, span=token.span)

    def check_string_limit(self, value: str, span: Span) -> None:
        if self.header_prose and len(value) > self.max_string_codepoints:
            raise ResourceLimitExceededError("max_string_codepoints", len(value), self.max_string_codepoints, span)

    def parse_value(self, node_attribute_depth: int = 1, *, allow_node: bool = True) -> Generator[Generator, object, Value]:
        if not allow_node and self.check("LANGLE"):
            raise SyntaxError("A node declaration carries its own tag and metadata", self.peek().span)
        counts_toward_nesting = self.check("LANGLE") or self.check("LBRACE") or self.check("LBRACKET") or self.check("LPAREN")
        if counts_toward_nesting:
            self.current_nesting_depth += 1
            if self.current_nesting_depth > self.max_value_nesting_depth:
                observed_depth = self.current_nesting_depth
                self.current_nesting_depth -= 1
                raise NestingDepthExceededError(observed_depth, self.max_value_nesting_depth, self.peek().span)
        try:
            if self.check("LANGLE"):
                return (yield self.parse_node(node_attribute_depth))
            if self.check("RANGLE"):
                if not self.header_prose:
                    return self.parse_trimtick_string()
                prose = self.parse_prose()
                self.check_string_limit(prose.value, prose.span)
                return prose
            if self.check("IDENT") and self.check_next("LANGLE"):
                self.record_legacy_node_followup_error()
                raise SyntaxError("Node values must use the '<tag>' or '<tag(...)>' forms", self.peek().span)
            if self.check("LBRACE"):
                return (yield self.parse_object())
            if self.check("LBRACKET"):
                return (yield self.parse_list())
            if self.check("LPAREN"):
                return (yield self.parse_tuple())
            if self.check("TILDE_ARROW"):
                return self.parse_pointer_reference()
            if self.check("TILDE"):
                return self.parse_clone_reference()
            literal = self.parse_literal()
            if isinstance(literal, (StringLiteral, SymbolicLiteral)):
                self.check_string_limit(literal.value, literal.span)
            return literal
        finally:
            if counts_toward_nesting:
                self.current_nesting_depth -= 1

    def parse_anonymous_value(self) -> Generator[Generator, object, Value]:
        if not self.check("STRUCTURAL_IDENTITY") and not self.check("COLON") and not self.check("AT"):
            return (yield self.parse_value())
        start = self.peek().span.start
        structural_id = self.parse_optional_structural_identity()
        self.skip_layout()
        attributes: list[Attribute] = []
        if self.check("AT"):
            attributes.append((yield self.parse_attribute(1)))
            self.skip_layout()
            if self.check("AT"):
                raise SyntaxError("Only one attribute block is allowed before an anonymous value datatype", self.peek().span)
        datatype = None
        if self.check("COLON"):
            self.advance()
            self.skip_layout()
            datatype = self.parse_type_annotation()
        self.skip_layout()
        self.consume("EQUALS", "Expected '=' after anonymous value head")
        self.skip_value_layout()
        value = yield self.parse_value(allow_node=False)
        return TypedValue(
            datatype=datatype,
            attributes=attributes,
            value=value,
            span=Span(start=start, end=value.span.end if value.span else self.previous().span.end),
            structural_id=structural_id,
        )

    def parse_optional_structural_identity(self) -> str | None:
        if not self.check("STRUCTURAL_IDENTITY"):
            return None
        token = self.advance()
        structural_id = token.value
        if structural_id in self.structural_identities:
            raise DuplicateStructuralIdentityError(structural_id, token.span)
        self.structural_identities.add(structural_id)
        return structural_id

    def parse_node(self, attribute_depth: int) -> Generator[Generator, object, NodeLiteral]:
        start = self.consume("LANGLE", "Expected '<' to start node literal").span.start
        self.skip_layout()
        tag_token = self.consume_key_token("Expected node tag after '<'")
        tag = self.key_from_token(tag_token)
        head_start = tag_token.span.start
        head_end = tag_token.span.end
        self.skip_layout()
        structural_id = self.parse_optional_structural_identity()
        if structural_id is not None:
            head_end = self.previous().span.end
        self.skip_layout()
        attributes: list[Attribute] = []
        if self.check("AT"):
            attributes.append((yield self.parse_attribute(attribute_depth)))
            head_end = attributes[-1].span.end
            self.skip_layout()
            if self.check("AT"):
                raise SyntaxError("Only one attribute block is allowed before a node datatype", self.peek().span)
        datatype: TypeAnnotation | None = None
        if self.check("COLON"):
            self.advance()
            self.skip_layout()
            datatype = self.parse_type_annotation()
            head_end = datatype.span.end
            self.skip_layout()
        children: list[Value] = []
        if self.check("RANGLE"):
            end = self.advance().span.end
            return NodeLiteral(
                tag=tag,
                attributes=attributes,
                datatype=datatype,
                children=children,
                span=Span(start=start, end=end),
                structural_id=structural_id,
                head_span=Span(start=head_start, end=head_end),
            )
        self.consume("LPAREN", "Expected '(' or '>' after node tag")
        self.skip_layout()
        while not self.check("RPAREN") and not (self.header_prose and self.check("EOF")):
            child_start = self.peek().span.start
            self.admit_event(child_start)
            self.enter_selector(len(children), Span(child_start, child_start))
            children.append((yield self.parse_anonymous_value()))
            self.leave_selector()
            self.consume_member_delimiter("RPAREN", "Expected node child delimiter")
        self.consume("RPAREN", "Expected ')' to close node children")
        self.skip_layout()
        end = self.consume("RANGLE", "Expected '>' after node children").span.end
        return NodeLiteral(
            tag=tag,
            attributes=attributes,
            datatype=datatype,
            children=children,
            span=Span(start=start, end=end),
            structural_id=structural_id,
            head_span=Span(start=head_start, end=head_end),
        )

    def parse_object(self) -> Generator[Generator, object, ObjectNode]:
        opening = self.consume("LBRACE", "Expected '{'").span
        start = opening.start
        bindings: list[Binding] = []
        self.skip_layout()
        while not self.check("RBRACE"):
            if self.header_prose and self.check("EOF"):
                raise SyntaxError("Expected '}' to close object", opening)
            binding = yield self.binding()
            bindings.append(binding)
            self.consume_member_delimiter("RBRACE", "Expected object member delimiter")
        end = self.consume("RBRACE", "Expected '}' to close object").span.end
        return ObjectNode(bindings=bindings, attributes=[], span=Span(start=start, end=end))

    def admit_item(self, index: int, counter: str, limit: int) -> None:
        start = self.peek().span.start
        self.admit_event(start)
        if self.header_prose and index >= limit:
            raise ResourceLimitExceededError(counter, index + 1, limit, Span(start, start))
        self.enter_selector(index, Span(start, start))

    def parse_list(self) -> Generator[Generator, object, ListNode]:
        start = self.consume("LBRACKET", "Expected '['").span.start
        elements: list[Value] = []
        self.skip_layout()
        while not self.check("RBRACKET") and not (self.header_prose and self.check("EOF")):
            self.admit_item(len(elements), "max_list_items", self.max_list_items)
            elements.append((yield self.parse_anonymous_value()))
            self.leave_selector()
            self.consume_member_delimiter("RBRACKET", "Expected list delimiter")
        end = self.consume("RBRACKET", "Expected ']' to close list").span.end
        return ListNode(elements=elements, attributes=[], span=Span(start=start, end=end))

    def parse_tuple(self) -> Generator[Generator, object, TupleLiteral]:
        start = self.consume("LPAREN", "Expected '('").span.start
        elements: list[Value] = []
        self.skip_layout()
        while not self.check("RPAREN") and not (self.header_prose and self.check("EOF")):
            self.admit_item(len(elements), "max_tuple_items", self.max_tuple_items)
            elements.append((yield self.parse_anonymous_value()))
            self.leave_selector()
            if self.check("COMMA"):
                self.advance()
                self.skip_layout()
                if self.check("RPAREN"):
                    break
                if self.check("COMMA"):
                    raise SyntaxError("Expected tuple delimiter", self.peek().span)
                continue
            if self.check("RPAREN"):
                break
            if self.check("NEWLINE"):
                self.skip_layout()
                continue
            raise SyntaxError("Expected tuple delimiter", self.peek().span)
        end = self.consume("RPAREN", "Expected ')' to close tuple").span.end
        return TupleLiteral(elements=elements, attributes=[], raw="", span=Span(start=start, end=end))

    def parse_clone_reference(self) -> CloneReference:
        start = self.consume("TILDE", "Expected '~'").span.start
        path = self.parse_path()
        return CloneReference(path=path, span=Span(start=start, end=self.previous().span.end))

    def parse_pointer_reference(self) -> PointerReference:
        start = self.consume("TILDE_ARROW", "Expected '~>'").span.start
        path = self.parse_path()
        return PointerReference(path=path, span=Span(start=start, end=self.previous().span.end))

    def parse_path(self) -> list[ReferencePathSegment]:
        reader = ReferenceCursor(self)
        if not self.header_prose:
            return reader.read_path()
        self.skip_layout()  # The operator is separate from the address.
        first = self.current
        try:
            path = reader.read_path()
        except SyntaxError:
            # Include the unexpected token to locate layout in an incomplete path.
            stop = self.next_non_newline_index(self.current)
            self.check_path_gaps(first, len(self.tokens) if stop is None else stop + 1)
            raise
        self.check_path_gaps(first, self.current)
        return path

    def check_path_gaps(self, first: int, stop: int) -> None:
        end = None
        for index in range(first, stop):
            token = self.tokens[index]
            if token.kind == "NEWLINE":
                continue
            if end is not None and end.offset != token.span.start.offset:
                raise SyntaxError("Reference addresses must be contiguous", Span(end, token.span.start))
            end = token.span.end

    def observe_string(self, value: str, span: Span) -> None:
        if (
            self.track_non_lf_strings
            and self.non_lf_string_span is None
            and not self.errors
            and not self.deferred_errors
            and "\r" in value
        ):
            self.non_lf_string_span = span

    def parse_literal(self) -> Value:
        token = self.peek()
        if token.kind == "IDENT" and token.value == "Infinity":
            self.advance()
            return InfinityLiteral(value="Infinity", raw="Infinity", span=token.span)
        if token.kind == "IDENT" and token.value == "NaN":
            self.advance()
            return NaNLiteral(value="NaN", raw="NaN", span=token.span)
        if token.kind == "SYMBOL" and token.value == "-" and self.check_next("IDENT") and self.tokens[self.current + 1].value == "Infinity":
            start = self.advance().span.start
            infinity = self.advance()
            return InfinityLiteral(value="-Infinity", raw="-Infinity", span=Span(start=start, end=infinity.span.end))
        if token.kind == "SYMBOL" and token.value == "-" and self.check_next("IDENT") and self.tokens[self.current + 1].value == "NaN":
            start = self.advance().span.start
            nan = self.advance()
            return NaNLiteral(value="-NaN", raw="-NaN", span=Span(start=start, end=nan.span.end))
        if token.kind == "SYMBOL" and token.value == "!":
            return self.parse_null_literal()
        if token.kind == "STRING":
            self.advance()
            self.observe_string(token.value, token.span)
            return StringLiteral(value=token.value, raw=token.value, delimiter=cast(str, token.quote), span=token.span)
        if token.kind == "NUMBER":
            self.advance()
            return self.number_literal(token)
        if token.kind in {"TRUE", "FALSE"}:
            self.advance()
            return BooleanLiteral(value=token.value == "true", raw=token.value, span=token.span)
        if token.kind in {"YES", "NO", "ON", "OFF"}:
            self.advance()
            return ToggleLiteral(value=cast(str, token.value), raw=token.value, span=token.span)
        if token.kind == "HEX":
            self.advance()
            return HexLiteral(value=token.value[1:].replace("_", "").lower(), raw=token.value, span=token.span)
        if token.kind == "RADIX":
            self.advance()
            return RadixLiteral(value=token.value[1:].replace("_", ""), raw=token.value, span=token.span)
        if token.kind == "ENCODING":
            self.advance()
            return EncodingLiteral(value=token.value[1:], raw=token.value, span=token.span)
        if token.kind == "DATE":
            self.advance()
            return DateLiteral(value=token.value, raw=token.value, span=token.span)
        if token.kind == "DATETIME":
            self.advance()
            return DateTimeLiteral(value=token.value, raw=token.value, span=token.span)
        if token.kind == "TIME":
            self.advance()
            return TimeLiteral(value=token.value, raw=token.value, span=token.span)
        if token.kind == "SEPARATOR":
            self.advance()
            return SeparatorLiteral(value=token.value[1:], raw=token.value, span=token.span)
        if token.kind == "SYMBOLIC":
            self.advance()
            return SymbolicLiteral(value=token.value, raw=token.raw or f"|{token.value}|", span=token.span)
        if token.kind == "SANSA_ADDRESS":
            self.advance()
            result = parse_address(token.value)
            if not result["ok"]:
                errors = result.get("errors")
                if isinstance(errors, list) and errors:
                    first = errors[0]
                    message = first.get("message") if isinstance(first, dict) else None
                    raise SyntaxError(str(message or "Invalid SANSA address literal"), token.span)
                raise SyntaxError("Invalid SANSA address literal", token.span)
            address = result["address"]
            canonical = str(address.get("canonical") if isinstance(address, dict) else token.value)
            return SansaAddressLiteral(
                address=address if isinstance(address, dict) else {},
                value=canonical,
                raw=token.value,
                canonical=canonical,
                span=token.span,
            )
        raise SyntaxError(f"Unexpected token '{token.value}'", token.span)

    def parse_null_literal(self) -> NullLiteral:
        bang = self.advance()
        token = self.peek()

        if token.kind == "IDENT":
            span = Span(start=bang.span.start, end=token.span.end)
            if token.value not in RESERVED_NULL_SENTINELS:
                raise AeonError(
                    message=f"Invalid null sentinel '{token.value}'",
                    span=span,
                    code="INVALID_NULL_SENTINEL",
                )
            self.advance()
            return NullLiteral(mode="reserved", value=token.value, raw=f"!{token.value}", span=span)

        if token.kind == "STRING":
            span = Span(start=bang.span.start, end=token.span.end)
            value = token.value
            if value == "":
                raise AeonError(
                    message="Null reason must not be empty",
                    span=span,
                    code="INVALID_NULL_REASON_EMPTY",
                )
            if is_ascii_whitespace_only(value):
                raise AeonError(
                    message="Null reason must not be ASCII-whitespace-only",
                    span=span,
                    code="INVALID_NULL_REASON_WHITESPACE",
                )
            if value in RESERVED_NULL_SENTINELS:
                raise AeonError(
                    message=f"Null reason collides with reserved sentinel '{value}'",
                    span=span,
                    code="INVALID_NULL_REASON_COLLISION",
                )
            self.advance()
            return NullLiteral(mode="reason", value=value, raw=f"!{json.dumps(value)}", span=span)

        raise AeonError(
            message="Null literal must be followed by a reserved sentinel or quoted reason",
            span=bang.span,
            code="INVALID_NULL_LITERAL",
        )

    def parse_prose(self) -> ProseLiteral:
        marker = self.advance()
        token = self.peek()
        if token.kind != "STRING" or token.quote != "`" or marker.span.end.offset != token.span.start.offset:
            raise SyntaxError("Expected a backtick immediately after '>'", marker.span)
        self.advance()
        return ProseLiteral(
            value=normalize_prose(token.value), raw=token.value, span=Span(marker.span.start, token.span.end),
        )

    def parse_trimtick_string(self) -> StringLiteral:
        start_token = self.advance()

        if not self.check("STRING") or self.peek().quote != "`":
            raise SyntaxError("Trimtick marker must be followed by a backtick string", self.peek().span)

        token = self.advance()
        raw_value = token.value
        value = apply_trimticks(raw_value)
        span = Span(start=start_token.span.start, end=token.span.end)
        self.observe_string(value, span)
        return StringLiteral(
            value=value,
            raw=raw_value,
            delimiter="`",
            trimticks={"rawValue": raw_value},
            span=span,
        )

    def key_from_token(self, token: Token) -> str:
        if token.kind == "STRING" and token.quote == "`":
            raise SyntaxError("Backtick-quoted keys are not supported", token.span)
        if self.header_prose and len(token.value) > self.max_key_segment_codepoints:
            raise ResourceLimitExceededError(
                "max_key_segment_codepoints", len(token.value), self.max_key_segment_codepoints, token.span
            )
        return token.value

    def skip_value_layout(self) -> None:
        if self.header_prose:
            self.skip_layout()
        else:
            self.skip_separators()

    def skip_separators(self) -> None:
        while self.check("NEWLINE") or self.check("COMMA"):
            self.advance()

    def consume_member_delimiter(self, terminator: str, message: str) -> None:
        saw_newline = False
        while self.check("NEWLINE"):
            self.advance()
            saw_newline = True
        if self.check("COMMA"):
            self.advance()
            self.skip_layout()
            if self.check("COMMA"):
                raise SyntaxError(message, self.peek().span)
            return
        if self.check(terminator):
            return
        if saw_newline:
            return
        raise SyntaxError(message, self.peek().span)

    def check(self, kind: str) -> bool:
        return self.peek().kind == kind

    def check_next(self, kind: str) -> bool:
        if self.current + 1 >= len(self.tokens):
            return False
        return self.tokens[self.current + 1].kind == kind

    def is_key_token(self, token: Token) -> bool:
        return token.kind in BARE_KEY_TOKEN_KINDS or token.kind == "STRING"

    def next_non_newline_index(self, index: int) -> int | None:
        while index < len(self.tokens) and self.tokens[index].kind == "NEWLINE":
            index += 1
        return index if index < len(self.tokens) else None

    def peek(self) -> Token:
        return self.tokens[self.current]

    def previous(self) -> Token:
        return self.tokens[self.current - 1]

    def advance(self) -> Token:
        if not self.check("EOF"):
            self.current += 1
        return self.tokens[self.current - 1]

    def consume(self, kind: str, message: str) -> Token:
        if self.check(kind):
            return self.advance()
        raise SyntaxError(message, self.peek().span)

    def consume_one_of(self, kinds: Collection[str], message: str) -> Token:
        if self.peek().kind in kinds:
            return self.advance()
        raise SyntaxError(message, self.peek().span)

    def consume_key_token(self, message: str) -> Token:
        if self.is_key_token(self.peek()):
            return self.advance()
        raise SyntaxError(message, self.peek().span)


def parse_tokens(
    source: str,
    tokens: list[Token],
    max_clarifier_values: int | None = None,
    max_generic_depth: int = 2,
    max_generic_arguments: int = 32,
    max_datatype_components: int = 64,
    max_attribute_depth: int = 1,
    max_value_nesting_depth: int | None = None,
    max_separator_depth: int = 1,
    max_nesting_depth: int = 256,
    *,
    allow_literal_word_headers: bool = True,
    header_prose: bool = False,
    max_events: int | None = None,
    max_path_depth: int = 1024,
    max_path_characters: int = 8192,
    max_string_codepoints: int = 1_048_576,
    max_numeric_literal_characters: int = 1024,
    max_key_segment_codepoints: int = 1024,
    max_list_items: int = 65_536,
    max_tuple_items: int = 65_536,
    track_non_lf_strings: bool = False,
) -> ParseResult:
    effective_clarifier_values = max_separator_depth if max_clarifier_values is None else max_clarifier_values
    effective_value_nesting_depth = max_nesting_depth if max_value_nesting_depth is None else max_value_nesting_depth
    safe_limit = HEADER_PROSE_MAX_NESTING_DEPTH if header_prose else PARSER_STACK_SAFE_MAX_NESTING_DEPTH
    if effective_value_nesting_depth > safe_limit:
        return ParseResult(
            document=None,
            errors=[
                UnsafeMaxNestingDepthError(
                    effective_value_nesting_depth,
                    safe_limit,
                )
            ],
        )
    return Parser(
        source,
        tokens,
        max_clarifier_values=effective_clarifier_values,
        max_generic_depth=max_generic_depth,
        max_generic_arguments=max_generic_arguments,
        max_datatype_components=max_datatype_components,
        max_attribute_depth=max_attribute_depth,
        max_value_nesting_depth=effective_value_nesting_depth,
        allow_literal_word_headers=allow_literal_word_headers,
        header_prose=header_prose,
        max_events=max_events,
        max_path_depth=max_path_depth,
        max_path_characters=max_path_characters,
        max_string_codepoints=max_string_codepoints,
        max_numeric_literal_characters=max_numeric_literal_characters,
        max_key_segment_codepoints=max_key_segment_codepoints,
        max_list_items=max_list_items,
        max_tuple_items=max_tuple_items,
        track_non_lf_strings=track_non_lf_strings,
    ).parse()


def apply_trimticks(raw: str) -> str:
    if "\n" not in raw:
        return raw

    lines = raw.split("\n")
    if lines and is_blank_line(lines[0]):
        lines.pop(0)
    while lines and is_blank_line(lines[-1]):
        lines.pop()
    if not lines:
        return ""

    normalized = ["" if is_blank_line(line) else line for line in lines]

    non_empty = [line for line in normalized if line]
    if not non_empty:
        return ""

    gutter = "\t" if non_empty[0].startswith("\t") else " "
    common_indent = min(count_leading_gutter(line, gutter) for line in non_empty)
    return "\n".join("" if not line else line[common_indent:] for line in normalized)


def is_blank_line(line: str) -> bool:
    return re.match(r"^[ \t]*$", line) is not None


def count_leading_gutter(line: str, gutter: str) -> int:
    index = 0
    while index < len(line) and line[index] == gutter:
        index += 1
    return index


def is_ascii_whitespace_only(value: str) -> bool:
    return bool(value) and all(char in {" ", "\t", "\n", "\r"} for char in value)
