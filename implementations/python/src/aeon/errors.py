from __future__ import annotations

import json
import re

from ._compat import dataclass
from .spans import Position, Span


@dataclass(slots=True)
class AeonError(Exception):
    message: str
    span: Span | None
    code: str
    path: str | None = None
    stage: str | None = None

    def __post_init__(self) -> None:
        if self.stage is not None:
            return
        if self.code in {"INPUT_SIZE_EXCEEDED", "UNSAFE_MAX_NESTING_DEPTH"}:
            self.stage = "input"
        elif self.code.startswith("DUPLICATE_") or self.code == "HEADER_CONFLICT" or self.code.endswith("_EXCEEDED"):
            self.stage = "structure"
        elif self.code in {"UNTYPED_TOGGLE_LITERAL", "UNTYPED_VALUE_IN_STRICT_MODE"}:
            self.stage = "presence"
        elif self.code in {"CUSTOM_DATATYPE_NOT_ALLOWED", "CUSTOM_TOGGLE_ALIAS_NOT_ALLOWED"}:
            self.stage = "policy"
        elif self.code in {"DATATYPE_LITERAL_MISMATCH", "INVALID_NODE_DATATYPE"}:
            self.stage = "family"
        elif self.code in {"MISSING_REFERENCE_TARGET", "SELF_REFERENCE", "FORWARD_REFERENCE"}:
            self.stage = "reference"
        elif self.code in {"INVALID_VERSION", "INVALID_PROFILE"}:
            self.stage = "value"
        else:
            self.stage = "syntax"

    def __str__(self) -> str:
        return self.message

    def to_json(self) -> dict[str, object]:
        payload = {
            "code": self.code,
            "path": self.path if self.span is None else self.path or "$",
            "span": self.span.to_json() if self.span is not None else None,
            "message": self.message,
        }
        phase_label = infer_phase_label_from_code(self.code)
        if phase_label is not None:
            payload["phaseLabel"] = phase_label
        return payload


def infer_phase_label_from_code(code: str) -> str | None:
    if code == "INPUT_SIZE_EXCEEDED":
        return "Input Validation"
    if code == "EVENT_COUNT_EXCEEDED":
        return "Core Validation"
    if code == "UNSAFE_MAX_NESTING_DEPTH":
        return "Input Validation"
    if code in {"UNEXPECTED_CHARACTER", "UNTERMINATED_BLOCK_COMMENT", "UNTERMINATED_STRING", "UNTERMINATED_TRIMTICK", "INVALID_STRUCTURAL_IDENTITY"}:
        return "Lexical Analysis"
    if code in {
        "SYNTAX_ERROR",
        "INVALID_ESCAPE",
        "INVALID_DATE",
        "INVALID_TIME",
        "INVALID_DATETIME",
        "INVALID_NUMBER",
        "INVALID_SEPARATOR_CHAR",
        "NESTING_DEPTH_EXCEEDED",
        "CLARIFIER_VALUES_EXCEEDED",
        "GENERIC_ARGUMENTS_EXCEEDED",
        "DATATYPE_COMPONENTS_EXCEEDED",
        "SEPARATOR_DEPTH_EXCEEDED",
        "GENERIC_DEPTH_EXCEEDED",
    }:
        return "Parsing"
    if code in {"HEADER_CONFLICT", "DUPLICATE_KEY", "DUPLICATE_CANONICAL_PATH", "DUPLICATE_STRUCTURAL_IDENTITY", "DATATYPE_LITERAL_MISMATCH"}:
        return "Core Validation"
    if code in {
        "PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED",
        "PROFILE_DATATYPE_CLARIFIER_INVALID",
        "PROFILE_DATATYPE_GENERIC_NOT_ALLOWED",
    }:
        return "Profile Validation"
    if code in {"MISSING_REFERENCE_TARGET", "FORWARD_REFERENCE", "SELF_REFERENCE", "ATTRIBUTE_DEPTH_EXCEEDED"}:
        return "Reference Validation"
    if code in {
        "UNTYPED_TOGGLE_LITERAL",
        "UNTYPED_VALUE_IN_STRICT_MODE",
        "CUSTOM_TOGGLE_ALIAS_NOT_ALLOWED",
        "CUSTOM_DATATYPE_NOT_ALLOWED",
        "INVALID_NODE_DATATYPE",
    }:
        return "Mode Enforcement"
    if code.startswith("FINALIZE_") or code == "TYPE_GUARD_FAILED":
        return "Finalization"
    return None


class CanonicalOrderingError(AeonError):
    def __init__(self, code: str, message: str, span: Span) -> None:
        super().__init__(message=message, span=span, code=code)


class SyntaxError(AeonError):
    def __init__(self, message: str, span: Span, path: str | None = None) -> None:
        super().__init__(message=message, span=span, code="SYNTAX_ERROR", path=path)


class InvalidStructuralIdentityError(AeonError):
    def __init__(self, raw: str, span: Span) -> None:
        super().__init__(
            message=f"Invalid structural identity: '{raw}'",
            span=span,
            code="INVALID_STRUCTURAL_IDENTITY",
        )


class DuplicateStructuralIdentityError(AeonError):
    def __init__(self, structural_id: str, span: Span) -> None:
        super().__init__(
            message=f"Duplicate structural identity: '{structural_id}'",
            span=span,
            code="DUPLICATE_STRUCTURAL_IDENTITY",
        )


class InvalidEscapeError(AeonError):
    def __init__(self, message: str, span: Span, path: str | None = None) -> None:
        super().__init__(message=message, span=span, code="INVALID_ESCAPE", path=path)


class UnterminatedStringError(AeonError):
    def __init__(self, delimiter: str, span: Span, path: str | None = None) -> None:
        super().__init__(
            message=f"Unterminated string literal (started with {delimiter})",
            span=span,
            code="UNTERMINATED_STRING",
            path=path,
        )


class InvalidSymbolicLiteralError(AeonError):
    def __init__(self, message: str, span: Span, code: str = "INVALID_SYMBOLIC_LITERAL") -> None:
        super().__init__(message=message, span=span, code=code)


class InvalidNumberError(AeonError):
    def __init__(self, raw: str, span: Span, path: str | None = None) -> None:
        super().__init__(
            message=f"Invalid number literal: '{raw}'",
            span=span,
            code="INVALID_NUMBER",
            path=path,
        )


class InvalidDateError(AeonError):
    def __init__(self, raw: str, span: Span, path: str | None = None) -> None:
        super().__init__(
            message=f"Invalid date literal: '{raw}'",
            span=span,
            code="INVALID_DATE",
            path=path,
        )


class InvalidTimeError(AeonError):
    def __init__(self, raw: str, span: Span, path: str | None = None) -> None:
        super().__init__(
            message=f"Invalid time literal: '{raw}'",
            span=span,
            code="INVALID_TIME",
            path=path,
        )


class InvalidDateTimeError(AeonError):
    def __init__(self, raw: str, span: Span, path: str | None = None) -> None:
        super().__init__(
            message=f"Invalid datetime literal: '{raw}'",
            span=span,
            code="INVALID_DATETIME",
            path=path,
        )


class InvalidSeparatorCharError(AeonError):
    def __init__(self, char: str, span: Span, path: str | None = None) -> None:
        super().__init__(
            message=f"Invalid separator character '{char}'",
            span=span,
            code="INVALID_SEPARATOR_CHAR",
            path=path,
        )


class ClarifierValuesExceededError(AeonError):
    def __init__(self, observed: int, limit: int, span: Span) -> None:
        super().__init__(
            message=f"Clarifier value count {observed} exceeds max_clarifier_values {limit}",
            span=span,
            code="CLARIFIER_VALUES_EXCEEDED",
        )


# Backwards-compatible import alias. New diagnostics always use the canonical
# counter name and code.
SeparatorDepthExceededError = ClarifierValuesExceededError


class NestingDepthExceededError(AeonError):
    def __init__(self, observed: int, limit: int, span: Span) -> None:
        super().__init__(
            message=f"Value nesting depth {observed} exceeds max_value_nesting_depth {limit}",
            span=span,
            code="NESTING_DEPTH_EXCEEDED",
        )


class GenericDepthExceededError(AeonError):
    def __init__(self, observed: int, limit: int, span: Span) -> None:
        super().__init__(
            message=f"Generic depth {observed} exceeds max_generic_depth {limit}",
            span=span,
            code="GENERIC_DEPTH_EXCEEDED",
        )


class GenericArgumentsExceededError(AeonError):
    def __init__(self, observed: int, limit: int, span: Span) -> None:
        super().__init__(
            message=f"Generic argument count {observed} exceeds max_generic_arguments {limit}",
            span=span,
            code="GENERIC_ARGUMENTS_EXCEEDED",
        )


class DatatypeComponentsExceededError(AeonError):
    def __init__(self, observed: int, limit: int, span: Span) -> None:
        super().__init__(
            message=f"Datatype component count {observed} exceeds max_datatype_components {limit}",
            span=span,
            code="DATATYPE_COMPONENTS_EXCEEDED",
        )


class UnsafeMaxNestingDepthError(AeonError):
    def __init__(self, requested: int, safe_limit: int, span: Span | None = None) -> None:
        zero = Position(line=1, column=1, offset=0)
        super().__init__(
            message=(
                f"Requested max_nesting_depth {requested} exceeds parser-safe limit {safe_limit}"
            ),
            span=span or Span(start=zero, end=zero),
            code="UNSAFE_MAX_NESTING_DEPTH",
        )


class EventCountExceededError(AeonError):
    def __init__(self, actual: int, limit: int, span: Span | None = None) -> None:
        zero = Position(line=1, column=1, offset=0)
        super().__init__(
            message=f"Event count {actual} exceeds configured limit of {limit}",
            span=span or Span(start=zero, end=zero),
            code="EVENT_COUNT_EXCEEDED",
        )


class ResourceLimitExceededError(AeonError):
    def __init__(self, counter: str, observed: int, limit: int, span: Span | None = None) -> None:
        zero = Position(line=1, column=1, offset=0)
        code = re.sub(r"(?<!^)(?=[A-Z])", "_", counter).upper() + "_EXCEEDED"
        super().__init__(
            message=f"{counter} observed value {observed} exceeds configured limit {limit}",
            span=span or Span(start=zero, end=zero),
            code=code,
        )
        self.counter = counter
        self.observed = observed
        self.limit = limit


def _key_from_path(path: str) -> str:
    if ".[" in path and path.endswith("]"):
        quoted = path[path.rfind(".[") + 2 : -1]
        if quoted.startswith('"') and quoted.endswith('"'):
            try:
                parsed = json.loads(quoted)
                if isinstance(parsed, str):
                    return parsed
            except json.JSONDecodeError:
                return quoted.strip('"')
    if "." in path:
        return path.rsplit(".", 1)[1]
    return path.removeprefix("$")


class DuplicateCanonicalPathError(AeonError):
    def __init__(self, path: str, span: Span) -> None:
        key = _key_from_path(path)
        super().__init__(
            message=f"Duplicate key: '{key}'",
            span=span,
            code="DUPLICATE_KEY",
            path=path,
        )


class HeaderConflictError(AeonError):
    def __init__(self, span: Span) -> None:
        super().__init__(
            message="Header conflict: cannot use both structured header (aeon:header) and shorthand header fields",
            span=span,
            code="HEADER_CONFLICT",
        )


class UntypedValueInStrictModeError(AeonError):
    def __init__(self, path: str, span: Span) -> None:
        super().__init__(
            message=f"Untyped value in strict mode: '{path}' requires explicit type annotation",
            span=span,
            code="UNTYPED_VALUE_IN_STRICT_MODE",
            path=path,
        )


class UntypedToggleLiteralError(AeonError):
    def __init__(self, path: str, span: Span) -> None:
        super().__init__(
            message=f"Untyped toggle literal in typed mode: '{path}' requires ':toggle' type annotation",
            span=span,
            code="UNTYPED_TOGGLE_LITERAL",
            path=path,
        )


class CustomToggleAliasNotAllowedError(AeonError):
    def __init__(self, path: str, datatype: str, span: Span) -> None:
        super().__init__(
            message=(
                f"Custom toggle alias not allowed at '{path}': "
                f"use ':toggle' instead of ':{datatype}'"
            ),
            span=span,
            code="CUSTOM_TOGGLE_ALIAS_NOT_ALLOWED",
            path=path,
        )


class DatatypeLiteralMismatchError(AeonError):
    def __init__(self, path: str, datatype: str, actual_kind: str, expected: tuple[str, ...], span: Span) -> None:
        super().__init__(
            message=(
                f"Datatype/literal mismatch at '{path}': datatype ':{datatype}' "
                f"expects {' or '.join(expected)}, got {actual_kind}"
            ),
            span=span,
            code="DATATYPE_LITERAL_MISMATCH",
            path=path,
        )


class InvalidCustomDatatypeBracketShapeError(AeonError):
    def __init__(self, path: str, datatype: str, actual_kind: str, span: Span) -> None:
        super().__init__(
            message=(
                f"Datatype/literal mismatch at '{path}': datatype ':{datatype}' "
                f"has bracket specs incompatible with both SeparatorLiteral and RadixLiteral, got {actual_kind}"
            ),
            span=span,
            code="DATATYPE_LITERAL_MISMATCH",
            path=path,
        )


class IncompatibleCustomDatatypeAdornmentsError(AeonError):
    def __init__(self, path: str, datatype: str, actual_kind: str, span: Span) -> None:
        super().__init__(
            message=(
                f"Datatype/literal mismatch at '{path}': datatype ':{datatype}' "
                f"combines incompatible generic and bracket constraints, got {actual_kind}"
            ),
            span=span,
            code="DATATYPE_LITERAL_MISMATCH",
            path=path,
        )


class CustomDatatypeNotAllowedError(AeonError):
    def __init__(self, path: str, datatype: str, span: Span) -> None:
        super().__init__(
            message=(
                f"Custom datatype not allowed under reserved_only at '{path}': "
                f"':{datatype}' requires --datatype-policy allow_custom"
            ),
            span=span,
            code="CUSTOM_DATATYPE_NOT_ALLOWED",
            path=path,
        )


class InvalidNodeDatatypeError(AeonError):
    def __init__(self, path: str, datatype: str, span: Span) -> None:
        super().__init__(
            message=(
                f"Invalid node datatype in strict mode at '{path}': "
                f"expected ':node', got ':{datatype}'"
            ),
            span=span,
            code="INVALID_NODE_DATATYPE",
            path=path,
        )


class MissingReferenceTargetError(AeonError):
    def __init__(self, target_path: str, span: Span) -> None:
        super().__init__(
            message=f"Missing reference target: '{target_path}'",
            span=span,
            code="MISSING_REFERENCE_TARGET",
        )


class ForwardReferenceError(AeonError):
    def __init__(self, source_path: str, target_path: str, span: Span) -> None:
        super().__init__(
            message=f"Forward reference: '{source_path}' references '{target_path}' defined later",
            span=span,
            code="FORWARD_REFERENCE",
        )


class SelfReferenceError(AeonError):
    def __init__(self, source_path: str, span: Span) -> None:
        super().__init__(
            message=f"Self reference: '{source_path}' references itself",
            span=span,
            code="SELF_REFERENCE",
        )


class AttributeDepthExceededError(AeonError):
    def __init__(self, target_path: str, observed: int, limit: int, span: Span) -> None:
        super().__init__(
            message=(
                f"Attribute depth {observed} exceeds max_attribute_depth {limit} "
                f"for '{target_path}'"
            ),
            span=span,
            code="ATTRIBUTE_DEPTH_EXCEEDED",
        )


class UnterminatedBlockCommentError(AeonError):
    def __init__(self, span: Span) -> None:
        super().__init__(
            message="Unterminated block comment",
            span=span,
            code="UNTERMINATED_BLOCK_COMMENT",
        )


class InputSizeExceededError(AeonError):
    def __init__(self, actual_bytes: int, max_bytes: int, span: Span | None = None) -> None:
        super().__init__(
            message=f"Input size {actual_bytes} bytes exceeds configured limit of {max_bytes} bytes",
            span=span,
            code="INPUT_SIZE_EXCEEDED",
        )
