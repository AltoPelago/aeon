import type { Span } from '@altopelago/aeon-lexer';
import type { SansaAddress } from '@altopelago/sansa';
import type { TrimtickMetadata } from './trimticks.js';

/**
 * Base node interface
 */
export interface ASTNode {
    readonly span: Span;
}

/**
 * AEON Document
 */
export interface Document extends ASTNode {
    readonly type: 'Document';
    readonly header: Header | null;
    readonly bindings: readonly Binding[];
    readonly envelope: Envelope | null;
}

/**
 * Document header
 */
export interface Header extends ASTNode {
    readonly type: 'Header';
    readonly form: 'structured' | 'shorthand';
    /** Whether a structured header (aeon:header = {...}) was present */
    readonly hasStructured: boolean;
    /** Whether any shorthand header fields (aeon:mode = ...) were present */
    readonly hasShorthand: boolean;
    /** Full header bindings preserved for canonicalization and structural tooling */
    readonly bindings: readonly Binding[];
    readonly fields: ReadonlyMap<string, Value>;
}

/**
 * Binding (key = value)
 */
export interface Binding extends ASTNode {
    readonly type: 'Binding';
    readonly key: string;
    readonly keySpan?: Span;
    readonly structuralId: string | null;
    readonly value: Value;
    readonly datatype: TypeAnnotation | null;
    readonly attributes: readonly Attribute[];
}

/**
 * Type annotation
 */
export interface TypeAnnotation extends ASTNode {
    readonly type: 'TypeAnnotation';
    /** The shorthand field name itself declares this datatype. */
    readonly intrinsic?: true;
    readonly name: string;
    readonly genericArgs: readonly string[];
    /** Source tokens in descriptor order, excluding the outer name and clarifiers. */
    readonly genericNames?: readonly { readonly name: string; readonly span: Span }[];
    readonly clarifiers: readonly ClarifierValue[];
}

/** Parsed numeric clarifiers are exact NumberLiteral nodes; native numbers
 * remain accepted for annotations constructed by callers. */
export type ClarifierValue = string | number | NumberLiteral;

/**
 * Attribute (@{...})
 */
export interface Attribute extends ASTNode {
    readonly type: 'Attribute';
    readonly entries: ReadonlyMap<string, AttributeValue>;
}

/**
 * Attribute value (may have its own type annotation)
 */
export interface AttributeValue {
    readonly structuralId: string | null;
    readonly value: Value;
    readonly datatype: TypeAnnotation | null;
    readonly attributes: readonly Attribute[];
    /** Complete attribute-entry source range when retained by the parser. */
    readonly span?: Span;
}

/**
 * Envelope binding metadata
 */
export interface Envelope extends ASTNode {
    readonly type: 'Envelope';
    readonly fields: ReadonlyMap<string, Value>;
}

/**
 * Value union type
 */
export type Value =
    | TypedValue
    | StringLiteral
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
    | SeparatorLiteral
    | SymbolicLiteral
    | SansaAddressLiteral
    | DateLiteral
    | DateTimeLiteral
    | TimeLiteral
    | ObjectNode
    | ListNode
    | TupleLiteral
    | NodeLiteral
    | CloneReference
    | PointerReference;

/**
 * Anonymous headed value (:type = value, @{...} = value, or @{...}:type = value),
 * valid only inside value containers.
 */
export interface TypedValue extends ASTNode {
    readonly type: 'TypedValue';
    readonly structuralId: string | null;
    readonly datatype: TypeAnnotation | null;
    readonly attributes: readonly Attribute[];
    readonly value: Value;
}

/**
 * String literal
 */
export interface StringLiteral extends ASTNode {
    readonly type: 'StringLiteral';
    readonly value: string;
    readonly raw: string;
    readonly delimiter: '"' | "'" | '`';
    readonly trimticks?: TrimtickMetadata;
}

/** Intrinsically normalised prose. The datatype remains on the owning binding. */
export interface ProseLiteral extends ASTNode {
    readonly type: 'ProseLiteral';
    readonly value: string;
    readonly raw: string;
}

/**
 * Number literal
 */
export interface NumberLiteral extends ASTNode {
    readonly type: 'NumberLiteral';
    readonly value: string;
    readonly raw: string;
}

/**
 * Infinity literal
 */
export interface InfinityLiteral extends ASTNode {
    readonly type: 'InfinityLiteral';
    readonly value: 'Infinity' | '-Infinity';
    readonly raw: 'Infinity' | '-Infinity';
}

/**
 * NaN literal
 */
export interface NaNLiteral extends ASTNode {
    readonly type: 'NaNLiteral';
    readonly value: 'NaN' | '-NaN';
    readonly raw: 'NaN' | '-NaN';
}

/**
 * Null literal
 */
export interface NullLiteral extends ASTNode {
    readonly type: 'NullLiteral';
    readonly mode: 'reserved' | 'reason';
    readonly value: string;
    readonly raw: string;
}

/**
 * Boolean literal
 */
export interface BooleanLiteral extends ASTNode {
    readonly type: 'BooleanLiteral';
    readonly value: boolean;
    readonly raw: string;
}

/**
 * Toggle literal (yes/no/on/off)
 */
export interface ToggleLiteral extends ASTNode {
    readonly type: 'ToggleLiteral';
    readonly value: 'yes' | 'no' | 'on' | 'off';
    readonly raw: string;
}

/**
 * Hex literal. The payload uses lowercase digits without separators.
 * The raw token retains the sigil, case and separators.
 */
export interface HexLiteral extends ASTNode {
    readonly type: 'HexLiteral';
    readonly value: string;
    readonly raw: string;
}

/**
 * Radix literal (%1011)
 */
export interface RadixLiteral extends ASTNode {
    readonly type: 'RadixLiteral';
    readonly value: string;
    readonly raw: string;
}

/**
 * Encoding literal (&Base64...)
 */
export interface EncodingLiteral extends ASTNode {
    readonly type: 'EncodingLiteral';
    readonly value: string;
    readonly raw: string;
}

/**
 * Separator literal (^content)
 */
export interface SeparatorLiteral extends ASTNode {
    readonly type: 'SeparatorLiteral';
    readonly value: string;
    readonly raw: string;
}

/**
 * Symbolic literal (|atomic symbolic value|)
 */
export interface SymbolicLiteral extends ASTNode {
    readonly type: 'SymbolicLiteral';
    readonly value: string;
    readonly raw: string;
}

/**
 * SANSA address literal ($.path or $.path:qualifier)
 */
export interface SansaAddressLiteral extends ASTNode {
    readonly type: 'SansaAddressLiteral';
    readonly address: SansaAddress;
    readonly value: string;
    readonly raw: string;
    readonly canonical: string;
}

/**
 * Date literal
 */
export interface DateLiteral extends ASTNode {
    readonly type: 'DateLiteral';
    readonly value: string;
    readonly raw: string;
}

/**
 * DateTime literal
 */
export interface DateTimeLiteral extends ASTNode {
    readonly type: 'DateTimeLiteral';
    readonly value: string;
    readonly raw: string;
}

/**
 * Time literal
 */
export interface TimeLiteral extends ASTNode {
    readonly type: 'TimeLiteral';
    readonly value: string;
    readonly raw: string;
}

/**
 * Object node
 */
export interface ObjectNode extends ASTNode {
    readonly type: 'ObjectNode';
    readonly bindings: readonly Binding[];
    readonly attributes: readonly Attribute[];
}

/**
 * List node
 */
export interface ListNode extends ASTNode {
    readonly type: 'ListNode';
    readonly elements: readonly Value[];
    readonly attributes: readonly Attribute[];
}

/**
 * Tuple node
 */
export interface TupleLiteral extends ASTNode {
    readonly type: 'TupleLiteral';
    readonly elements: readonly Value[];
    readonly attributes: readonly Attribute[];
    readonly raw: string;
}

/**
 * Node literal (<tag(...)>)
 */
export interface NodeLiteral extends ASTNode {
    readonly type: 'NodeLiteral';
    readonly tag: string;
    /** Tag token through the final identity, attribute, or datatype head component. */
    readonly headSpan?: Span;
    readonly structuralId: string | null;
    readonly attributes: readonly Attribute[];
    readonly datatype: TypeAnnotation | null;
    readonly children: readonly Value[];
}

/**
 * Clone reference (~path)
 */
export interface CloneReference extends ASTNode {
    readonly type: 'CloneReference';
    readonly path: readonly ReferencePathSegment[];
}

/**
 * Pointer reference (~>path)
 */
export interface PointerReference extends ASTNode {
    readonly type: 'PointerReference';
    readonly path: readonly ReferencePathSegment[];
}

export interface ReferenceAttrSegment {
    readonly type: 'attr';
    readonly key: string;
}

/**
 * Reference path segment (member, index, and attribute segments)
 */
export type ReferencePathSegment = string | number | ReferenceAttrSegment;
