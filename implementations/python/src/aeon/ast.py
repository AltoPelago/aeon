from __future__ import annotations

from dataclasses import field
from typing import Literal

from ._compat import dataclass
from .spans import Span


@dataclass(slots=True)
class TypeAnnotation:
    name: str
    generic_args: list[str]
    # Numeric source clarifiers use the same exact AST nodes as value numbers.
    # Native numbers remain accepted in caller-constructed annotations.
    clarifiers: list[str | int | float | NumberLiteral]
    span: Span
    intrinsic: bool = False
    # Source-only name tokens in preorder, independent of rendered arguments.
    generic_names: tuple[tuple[str, Span], ...] = ()


@dataclass(slots=True)
class AttributeEntry:
    value: "Value"
    datatype: TypeAnnotation | None
    attributes: list["Attribute"] = field(default_factory=list)
    structural_id: str | None = None
    span: Span | None = None


@dataclass(slots=True)
class Attribute:
    entries: dict[str, AttributeEntry]
    span: Span


@dataclass(slots=True)
class Binding:
    key: str
    value: "Value"
    datatype: TypeAnnotation | None
    attributes: list[Attribute]
    span: Span
    structural_id: str | None = None
    key_span: Span | None = None


@dataclass(slots=True)
class Header:
    bindings: list[Binding]
    fields: dict[str, "Value"]
    has_structured: bool
    has_shorthand: bool
    span: Span
    wrapper_attributes: list[Attribute] = field(default_factory=list)


@dataclass(slots=True)
class Document:
    header: Header | None
    bindings: list[Binding]
    span: Span


@dataclass(slots=True)
class StringLiteral:
    type: Literal["StringLiteral"] = "StringLiteral"
    value: str = ""
    raw: str = ""
    delimiter: Literal['"', "'", "`"] = '"'
    trimticks: dict[str, object] | None = None
    span: Span | None = None


@dataclass(slots=True)
class ProseLiteral:
    type: Literal["ProseLiteral"] = "ProseLiteral"
    value: str = ""
    raw: str = ""
    span: Span | None = None


@dataclass(slots=True)
class NumberLiteral:
    type: Literal["NumberLiteral"] = "NumberLiteral"
    value: str = ""
    raw: str = ""
    span: Span | None = None


@dataclass(slots=True)
class InfinityLiteral:
    type: Literal["InfinityLiteral"] = "InfinityLiteral"
    value: Literal["Infinity", "-Infinity"] = "Infinity"
    raw: Literal["Infinity", "-Infinity"] = "Infinity"
    span: Span | None = None


@dataclass(slots=True)
class NaNLiteral:
    type: Literal["NaNLiteral"] = "NaNLiteral"
    value: Literal["NaN", "-NaN"] = "NaN"
    raw: Literal["NaN", "-NaN"] = "NaN"
    span: Span | None = None


@dataclass(slots=True)
class NullLiteral:
    type: Literal["NullLiteral"] = "NullLiteral"
    mode: Literal["reserved", "reason"] = "reserved"
    value: str = ""
    raw: str = ""
    span: Span | None = None


@dataclass(slots=True)
class BooleanLiteral:
    type: Literal["BooleanLiteral"] = "BooleanLiteral"
    value: bool = False
    raw: str = ""
    span: Span | None = None


@dataclass(slots=True)
class ToggleLiteral:
    type: Literal["ToggleLiteral"] = "ToggleLiteral"
    value: Literal["yes", "no", "on", "off"] = "on"
    raw: str = ""
    span: Span | None = None


@dataclass(slots=True)
class HexLiteral:
    type: Literal["HexLiteral"] = "HexLiteral"
    value: str = ""
    raw: str = ""
    span: Span | None = None


@dataclass(slots=True)
class RadixLiteral:
    type: Literal["RadixLiteral"] = "RadixLiteral"
    value: str = ""
    raw: str = ""
    span: Span | None = None


@dataclass(slots=True)
class EncodingLiteral:
    type: Literal["EncodingLiteral"] = "EncodingLiteral"
    value: str = ""
    raw: str = ""
    span: Span | None = None


@dataclass(slots=True)
class DateLiteral:
    type: Literal["DateLiteral"] = "DateLiteral"
    value: str = ""
    raw: str = ""
    span: Span | None = None


@dataclass(slots=True)
class DateTimeLiteral:
    type: Literal["DateTimeLiteral"] = "DateTimeLiteral"
    value: str = ""
    raw: str = ""
    span: Span | None = None


@dataclass(slots=True)
class TimeLiteral:
    type: Literal["TimeLiteral"] = "TimeLiteral"
    value: str = ""
    raw: str = ""
    span: Span | None = None


@dataclass(slots=True)
class SeparatorLiteral:
    type: Literal["SeparatorLiteral"] = "SeparatorLiteral"
    value: str = ""
    raw: str = ""
    span: Span | None = None


@dataclass(slots=True)
class SymbolicLiteral:
    type: Literal["SymbolicLiteral"] = "SymbolicLiteral"
    value: str = ""
    raw: str = ""
    span: Span | None = None


@dataclass(slots=True)
class SansaAddressLiteral:
    type: Literal["SansaAddressLiteral"] = "SansaAddressLiteral"
    address: dict[str, object] = field(default_factory=dict)
    value: str = ""
    raw: str = ""
    canonical: str = ""
    span: Span | None = None


@dataclass(slots=True)
class ObjectNode:
    type: Literal["ObjectNode"] = "ObjectNode"
    bindings: list[Binding] = field(default_factory=list)
    attributes: list[Attribute] = field(default_factory=list)
    span: Span | None = None


@dataclass(slots=True)
class ListNode:
    type: Literal["ListNode"] = "ListNode"
    elements: list["Value"] = field(default_factory=list)
    attributes: list[Attribute] = field(default_factory=list)
    span: Span | None = None


@dataclass(slots=True)
class TupleLiteral:
    type: Literal["TupleLiteral"] = "TupleLiteral"
    elements: list["Value"] = field(default_factory=list)
    attributes: list[Attribute] = field(default_factory=list)
    raw: str = ""
    span: Span | None = None


@dataclass(slots=True)
class NodeLiteral:
    type: Literal["NodeLiteral"] = "NodeLiteral"
    tag: str = ""
    attributes: list[Attribute] = field(default_factory=list)
    datatype: TypeAnnotation | None = None
    children: list["Value"] = field(default_factory=list)
    span: Span | None = None
    structural_id: str | None = None
    head_span: Span | None = None


@dataclass(slots=True)
class TypedValue:
    type: Literal["TypedValue"] = "TypedValue"
    datatype: TypeAnnotation | None = None
    attributes: list[Attribute] = field(default_factory=list)
    value: "Value" | None = None
    span: Span | None = None
    structural_id: str | None = None


@dataclass(slots=True, frozen=True)
class AttributePathSegment:
    type: Literal["attr"] = "attr"
    key: str = ""


ReferencePathSegment = str | int | AttributePathSegment


@dataclass(slots=True)
class CloneReference:
    type: Literal["CloneReference"] = "CloneReference"
    path: list[ReferencePathSegment] = field(default_factory=list)
    span: Span | None = None


@dataclass(slots=True)
class PointerReference:
    type: Literal["PointerReference"] = "PointerReference"
    path: list[ReferencePathSegment] = field(default_factory=list)
    span: Span | None = None


Value = (
    TypedValue
    |
    StringLiteral
    | ProseLiteral
    | NumberLiteral
    | InfinityLiteral
    | NaNLiteral
    | NullLiteral
    | BooleanLiteral
    | ToggleLiteral
    | HexLiteral
    | RadixLiteral
    | EncodingLiteral
    | DateLiteral
    | DateTimeLiteral
    | TimeLiteral
    | SeparatorLiteral
    | SymbolicLiteral
    | SansaAddressLiteral
    | ObjectNode
    | ListNode
    | TupleLiteral
    | NodeLiteral
    | CloneReference
    | PointerReference
)
