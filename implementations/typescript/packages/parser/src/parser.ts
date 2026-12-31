import { ReferenceReader } from './reference-address.js';
import { type Token, TokenType, createSpan, type Span } from '@altopelago/aeon-lexer';
import {
    parseAddressOrThrow,
    renderAddress,
    SansaParseError,
    type SansaAddress,
} from '@altopelago/sansa';
import type {
    Document,
    Header,
    Binding,
    Value,
    TypeAnnotation,
    ClarifierValue,
    Attribute,
    AttributeValue,
    ObjectNode,
    ListNode,
    TupleLiteral,
    NodeLiteral,
    StringLiteral,
    ProseLiteral,
    NumberLiteral,
    InfinityLiteral,
    NaNLiteral,
    NullLiteral,
    BooleanLiteral,
    ToggleLiteral,
    HexLiteral,
    DateLiteral,
    DateTimeLiteral,
    TimeLiteral,
    SeparatorLiteral,
    SymbolicLiteral,
    SansaAddressLiteral,
    CloneReference,
    PointerReference,
    ReferencePathSegment,
} from './ast.js';
import {
    ParserError,
    SyntaxError,
    DuplicateKeyError,
    DuplicateStructuralIdentityError,
    ClarifierValuesExceededError,
    ParserLimitExceededError,
    GenericDepthExceededError,
    GenericArgumentsExceededError,
    DatatypeComponentsExceededError,
    AttributeDepthExceededError,
    NestingDepthExceededError,
} from './errors.js';
import { normalizeProse } from './prose.js';
import { applyTrimticks } from './trimticks.js';
import { normalizeNumberLiteral, formatClarifierValue } from './number.js';

/**
 * Parser options
 */
export interface ParserOptions {
    /** Explicit development grammar. Omit for the released grammar. */
    readonly target?: 'header-prose';
    /** Native occurrence budget, including header fields and attributes. */
    readonly maxEvents?: number;
    /** Maximum native selector depth. The header namespace adds one step. */
    readonly maxPathDepth?: number;
    /** Unicode code points in a rendered occurrence path, including its root. */
    readonly maxPathCharacters?: number;
    /** Decoded codepoints per literal, after prose normalisation. */
    readonly maxStringCodepoints?: number;
    /** Source characters per number, including numeric datatype clarifiers. */
    readonly maxNumericLiteralCharacters?: number;
    /** Decoded codepoints per member, attribute key or node tag. */
    readonly maxKeySegmentCodepoints?: number;
    /** Per-container budgets checked before parsing each list or tuple item. */
    readonly maxListItems?: number;
    readonly maxTupleItems?: number;
    /** Track the source span of the first decoded string value containing CR. Defaults to false. */
    readonly trackNonLfStrings?: boolean;
    /** Maximum nesting depth for attribute heads (default: 1) */
    readonly maxAttributeDepth?: number;
    /** Maximum clarifier values on one datatype descriptor (default: 1). */
    readonly maxClarifierValues?: number;
    /** @deprecated Use maxClarifierValues. */
    readonly maxSeparatorDepth?: number;
    /** Maximum nesting depth for open generic argument lists (default: 2) */
    readonly maxGenericDepth?: number;
    /** Maximum generic arguments on one datatype descriptor (default: 32). */
    readonly maxGenericArguments?: number;
    /** Maximum aggregate components in one recursive datatype (default: 64). */
    readonly maxDatatypeComponents?: number;
    /** Maximum nesting depth for header field and body values (default: 256). */
    readonly maxValueNestingDepth?: number;
    /** @deprecated Use maxValueNestingDepth. */
    readonly maxNestingDepth?: number;
}

/**
 * Parse result
 */
export interface ParseResult {
    readonly document: Document | null;
    readonly errors: readonly ParserError[];
    readonly nonLfStringSpan?: Span;
}

/**
 * Recursive-descent parser for AEON documents
 */
const emptyParserTokens: readonly Token[] = Object.freeze([]);

class Parser {
    private tokens: readonly Token[];
    private readonly headerProse: boolean;
    private bindingPath = '$';
    private pathDepth = 0;
    private readonly maxStringCodepoints: number;
    private readonly maxNumericLiteralCharacters: number;
    private readonly maxKeySegmentCodepoints: number;
    private readonly maxListItems: number;
    private readonly maxTupleItems: number;
    private readonly maxPathDepth: number;
    private readonly maxPathCharacters: number;
    private readonly maxEvents: number | undefined;
    private eventCount = 0;
    private readonly trackNonLfStrings: boolean;
    private nonLfStringSpan: Span | undefined;
    private readonly maxAttributeDepth: number;
    private readonly maxClarifierValues: number;
    private readonly maxGenericDepth: number;
    private readonly maxGenericArguments: number;
    private readonly maxDatatypeComponents: number;
    private readonly maxValueNestingDepth: number;
    private currentNestingDepth: number = 0;
    private current: number = 0;
    private readonly errors: ParserError[] = [];
    private structuralIdentities: Map<string, Span> | undefined;
    private recoveryBraceEnds: ReadonlyMap<number, number> | undefined;

    constructor(tokens: readonly Token[], options: ParserOptions = {}) {
        this.tokens = tokens;
        this.headerProse = options.target === 'header-prose';
        this.maxStringCodepoints = options.maxStringCodepoints ?? 1_048_576;
        this.maxNumericLiteralCharacters = options.maxNumericLiteralCharacters ?? 1024;
        this.maxKeySegmentCodepoints = options.maxKeySegmentCodepoints ?? 1024;
        this.maxListItems = options.maxListItems ?? 65_536;
        this.maxTupleItems = options.maxTupleItems ?? 65_536;
        this.maxPathDepth = options.maxPathDepth ?? 1024;
        this.maxPathCharacters = options.maxPathCharacters ?? 8192;
        this.maxEvents = this.headerProse ? options.maxEvents : undefined;
        this.trackNonLfStrings = options.trackNonLfStrings ?? false;
        this.maxAttributeDepth = options.maxAttributeDepth ?? 1;
        this.maxClarifierValues = options.maxClarifierValues ?? options.maxSeparatorDepth ?? 1;
        this.maxGenericDepth = options.maxGenericDepth ?? 2;
        this.maxGenericArguments = options.maxGenericArguments ?? 32;
        this.maxDatatypeComponents = options.maxDatatypeComponents ?? 64;
        this.maxValueNestingDepth = options.maxValueNestingDepth ?? options.maxNestingDepth ?? 256;
    }

    /**
     * Parse the document
     */
    parse(headerOnly = false): ParseResult {
        try {
            const document = this.parseDocument(headerOnly);
            // Error stacks may retain this receiver; operation scratch is done.
            this.tokens = emptyParserTokens;
            this.structuralIdentities = undefined;
            this.recoveryBraceEnds = undefined;
            this.referenceReader = undefined;
            return {
                document,
                errors: this.errors,
                ...(this.nonLfStringSpan && this.errors.length === 0
                    ? { nonLfStringSpan: this.nonLfStringSpan }
                    : {}),
            };
        } catch (e) {
            if (e instanceof ParserError) {
                this.errors.push(e);
            } else if (this.headerProse) {
                // A host parser failure cannot certify a successful empty document.
                if (!(e instanceof RangeError)) throw e;
                this.errors.push(new ParserError('Host parser limit exceeded', this.peek().span, 'PARSER_LIMIT_EXCEEDED'));
            }
            // Error stacks may retain this receiver; operation scratch is done.
            this.tokens = emptyParserTokens;
            this.structuralIdentities = undefined;
            this.recoveryBraceEnds = undefined;
            this.referenceReader = undefined;
            return {
                document: null,
                errors: this.errors,
            };
        }
    }

    // ============================================
    // Document parsing
    // ============================================

    private parseDocument(headerOnly: boolean): Document {
        const start = this.peek().span.start;
        let header: Header | null = null;
        const bindings: Binding[] = [];
        const keys = new Set<string>();

        // Check for header forms
        if (this.headerProse) {
            if (this.check(TokenType.Colon)) header = this.parseInitialHeader();
        } else if (this.isHeaderStart()) {
            header = this.parseHeader();
        }

        if (headerOnly) {
            return {
                type: 'Document', header, bindings, envelope: null,
                // The first body token (or EOF) bounds the inspected prefix.
                span: createSpan(start, this.peek().span.start),
            };
        }

        // Parse body bindings
        while (!this.isAtEnd()) {
            try {
                if (!this.headerProse && bindings.length > 0 && this.isStructuredHeaderStart()) {
                    const headerStart = this.peek();
                    this.errors.push(
                        new SyntaxError(
                            'Structured headers must precede body bindings',
                            headerStart.span,
                            'top-level binding',
                            'aeon:header'
                        )
                    );
                    this.parseHeader();
                    continue;
                }
                const binding = this.parseBinding();
                if (binding) {
                    if (keys.has(binding.key)) {
                        this.errors.push(new DuplicateKeyError(binding.key, binding.keySpan ?? binding.span, this.rootKeyPath(binding.key)));
                    } else {
                        keys.add(binding.key);
                    }
                    bindings.push(binding);
                    this.consumeSeparatorOrLineBreak(TokenType.EOF, 'Expected \',\' or newline between top-level bindings');
                }
            } catch (e) {
                if (e instanceof ParserError) {
                    if (e.code === 'EVENT_COUNT_EXCEEDED' || e.code === 'MAX_PATH_DEPTH_EXCEEDED'
                        || e instanceof ParserLimitExceededError) throw e;
                    this.errors.push(e);
                    this.synchronize();
                } else {
                    throw e;
                }
            }
        }

        const end = this.previous().span.end;
        return {
            type: 'Document',
            header,
            // A singleton needs no growth capacity; avoid copying larger documents.
            bindings: bindings.length === 1 ? [bindings[0]!] : bindings,
            envelope: null,
            span: createSpan(start, end),
        };
    }

    private rootKeyPath(key: string): string {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
            return `$.${key}`;
        }
        return `$.[${JSON.stringify(key)}]`;
    }

    /** Parse both initial forms with ordinary binding, attribute and node grammar. */
    private parseInitialHeader(): Header {
        const start = this.peek().span.start;
        const fields = new Map<string, Value>();
        const bindings: Binding[] = [];
        let structured = false;
        let end = start;
        this.bindingPath = '$.<"aeon">';
        this.pathDepth = 1;
        while (this.check(TokenType.Colon)) {
            const colon = this.advance();
            const name = this.peek();
            const wrapper = name.type === TokenType.Identifier && name.value === 'aeon';
            if (structured || (bindings.length > 0 && wrapper)) {
                throw new ParserError('A document permits one header form', colon.span, 'HEADER_CONFLICT');
            }
            if (wrapper) {
                structured = true;
                this.advance();
                if (this.check(TokenType.StructuralIdentity)) {
                    const { start } = this.peek().span;
                    const marker = createSpan(start, { ...start, column: start.column + 1, offset: start.offset + 1 });
                    throw new SyntaxError('A header wrapper cannot carry identity', marker, '=', this.peek().value);
                }
                this.consume(TokenType.Equals, "Expected '=' after :aeon");
                if (!this.check(TokenType.LeftBrace)) {
                    throw new SyntaxError('Expected header fields', this.peek().span, '{', this.peek().value);
                }
                // Namespace braces do not consume value depth.
                const object = this.parseObject();
                if (!object.bindings.length) {
                    throw new SyntaxError('Empty header', this.previous().span, 'field', '}');
                }
                for (const binding of object.bindings) {
                    bindings.push(binding);
                    fields.set(binding.key, binding.value);
                }
                end = object.span.end;
            } else {
                const binding = this.parseBinding(colon.span);
                if (!binding) throw new SyntaxError('Expected header field', name.span, 'field', name.value);
                const { key, value } = binding;
                if (fields.has(key)) {
                    throw new DuplicateKeyError(key, binding.keySpan ?? name.span, this.bindingPath + this.rootKeyPath(key).slice(1));
                }
                const intrinsic = key === 'version' ? 'kadot' : key === 'mode' ? 'symbol' : key === 'profile' ? 'string' : null;
                const datatype = binding.datatype ?? (intrinsic && value.type !== 'NodeLiteral'
                    ? { type: 'TypeAnnotation' as const, intrinsic: true as const, name: intrinsic, genericArgs: [], clarifiers: [], span: name.span }
                    : null);
                end = binding.span.end;
                bindings.push({ ...binding, datatype, span: createSpan(colon.span.start, end) });
                fields.set(key, value);
            }
            this.consumeSeparatorOrLineBreak(TokenType.EOF, 'Expected comma or newline after header');
        }
        this.bindingPath = '$';
        this.pathDepth = 0;
        return {
            type: 'Header', form: structured ? 'structured' : 'shorthand',
            hasStructured: structured, hasShorthand: !structured,
            bindings, fields, span: createSpan(start, end),
        };
    }

    private isHeaderStart(): boolean {
        if (!this.check(TokenType.Identifier)) return false;
        const token = this.peek();
        if (token.value !== 'aeon') return false;
        // Look ahead for colon
        if (this.current + 1 < this.tokens.length) {
            const next = this.tokens[this.current + 1]!;
            if (next.type !== TokenType.Colon) return false;
            const nextNext = this.tokens[this.current + 2];
            const nextNextNext = this.tokens[this.current + 3];
            if (
                nextNext?.type === TokenType.Identifier &&
                nextNext.value === 'envelope' &&
                nextNextNext?.type === TokenType.Equals
            ) {
                return false;
            }
            return true;
        }
        return false;
    }

    private isStructuredHeaderStart(): boolean {
        if (!this.isHeaderStart()) return false;
        const fieldToken = this.tokens[this.current + 2];
        const equalsToken = this.tokens[this.current + 3];
        return fieldToken?.type === TokenType.Identifier
            && fieldToken.value === 'header'
            && equalsToken?.type === TokenType.Equals;
    }

    private parseHeader(): Header {
        const start = this.peek().span.start;
        const fields = new Map<string, Value>();
        const bindings: Binding[] = [];
        let hasStructured = false;
        let hasShorthand = false;
        const seenShorthandFields = new Set<string>();

        // Parse header lines (aeon:xxx = ...)
        while (this.isHeaderStart()) {
            const fieldStart = this.peek().span.start;
            this.advance(); // consume 'aeon'
            this.consume(TokenType.Colon, "Expected ':' after 'aeon'");
            const fieldToken = this.peek();
            if (!this.isBareKeyToken(fieldToken)) {
                throw new SyntaxError('Expected header field name', fieldToken.span, 'bare key', fieldToken.value);
            }
            this.advance();
            const fieldName = fieldToken.value;
            this.consume(TokenType.Equals, "Expected '=' in header");

            if (fieldName === 'header') {
                hasStructured = true;
                // The structured header groups fields. Depth starts at each field value,
                // as in the shorthand header, and counts any containers inside that value.
                const value = this.check(TokenType.LeftBrace) ? this.parseObject() : this.parseAssignedValue();
                // Extract fields from structured header
                if (value.type === 'ObjectNode') {
                    for (const binding of value.bindings) {
                        bindings.push(binding);
                        fields.set(binding.key, binding.value);
                    }
                }
            } else {
                hasShorthand = true;
                const value = this.parseAssignedValue();
                const bindingSpan = createSpan(fieldStart, value.span.end);
                bindings.push({
                    type: 'Binding',
                    key: fieldName,
                    structuralId: null,
                    value,
                    datatype: null,
                    attributes: [],
                    span: bindingSpan,
                });
                if (seenShorthandFields.has(fieldName)) {
                    this.errors.push(new DuplicateKeyError(`aeon:${fieldName}`, fieldToken.span));
                }
                seenShorthandFields.add(fieldName);
                fields.set(fieldName, value);
            }

            this.consumeSeparatorOrLineBreak(TokenType.EOF, 'Expected \',\' or newline between header bindings');
        }

        const end = this.previous().span.end;
        const form: 'structured' | 'shorthand' = hasStructured ? 'structured' : 'shorthand';
        return {
            type: 'Header',
            form,
            hasStructured,
            hasShorthand,
            bindings,
            fields,
            span: createSpan(start, end),
        };
    }

    // ============================================
    // Binding parsing
    // ============================================

    private admitEvent({ start }: Span): void {
        if (!this.headerProse) return;
        if (this.maxEvents !== undefined && this.eventCount >= this.maxEvents) {
            throw new ParserError(
                `Event count ${this.eventCount + 1} exceeds configured limit of ${this.maxEvents}`,
                createSpan(start, start), 'EVENT_COUNT_EXCEEDED'
            );
        }
        if (this.pathDepth >= this.maxPathDepth) {
            throw new ParserError(
                `max_path_depth observed value ${this.pathDepth + 1} exceeds configured limit ${this.maxPathDepth}`,
                createSpan(start, start), 'MAX_PATH_DEPTH_EXCEEDED'
            );
        }
        this.eventCount++;
    }

    private extendPath(segment: string, span: Span): void {
        // UTF-16 length bounds the scalar count. Surrogate pairs count once.
        if (this.bindingPath.length + segment.length > this.maxPathCharacters) {
            let length = 0;
            for (const _ of this.bindingPath) length++;
            for (const _ of segment) length++;
            if (length > this.maxPathCharacters) {
                throw new ParserLimitExceededError('max_path_characters', length, this.maxPathCharacters, span);
            }
        }
        this.bindingPath += segment;
    }

    private parseBinding(marker?: Span): Binding | null {
        if (!this.headerProse) return this.parseBindingContents();
        const parentDepth = this.pathDepth;
        this.admitEvent(marker ?? this.peek().span);
        this.pathDepth++;
        const name = this.check(TokenType.LeftAngle) ? this.peekNext() : this.peek();
        const parent = this.bindingPath;
        if (name && this.isKeyToken(name)) {
            this.checkKeyLimit(name);
            this.extendPath(this.rootKeyPath(name.value).slice(1), name.span);
        }
        try {
            const binding = this.parseBindingContents();
            return binding && name ? { ...binding, keySpan: name.span } : binding;
        } finally {
            this.bindingPath = parent;
            this.pathDepth = parentDepth;
        }
    }

    private parseBindingContents(): Binding | null {
        // Skip any stray newlines at the start
        // (handled by lexer not including newlines by default)

        if (this.isAtEnd()) return null;

        const start = this.peek().span.start;

        if (this.check(TokenType.LeftAngle)) {
            const value = this.parseValue() as NodeLiteral;
            return {
                type: 'Binding',
                key: value.tag,
                structuralId: null,
                value,
                datatype: null,
                attributes: [],
                span: value.span,
            };
        }

        // Parse key
        if (!this.isKeyToken(this.peek())) {
            if (this.isAtEnd()) return null;
            throw new SyntaxError(
                `Expected key, found '${this.peek().value}'`,
                this.peek().span,
                'key',
                this.peek().value
            );
        }
        const keyToken = this.advance();
        const key = this.keyFromToken(keyToken);

        const structuralId = this.parseOptionalStructuralIdentity();

        // Parse optional attributes @{...}
        const attributes: Attribute[] = [];
        if (this.check(TokenType.At)) {
            attributes.push(this.parseAttribute(1));
            if (this.check(TokenType.At)) {
                throw new SyntaxError(
                    'Only one attribute block is allowed before a binding datatype',
                    this.peek().span,
                    ': or =',
                    this.peek().value
                );
            }
        }

        // Parse optional datatype :type
        let datatype: TypeAnnotation | null = null;
        if (this.check(TokenType.Colon)) {
            this.advance(); // consume :
            datatype = this.parseTypeAnnotation();
        }

        // Expect =
        if (!this.check(TokenType.Equals)) {
            throw new SyntaxError(
                `Expected '=' after key '${key}'`,
                this.peek().span,
                '=',
                this.peek().value
            );
        }
        this.advance(); // consume =

        // Parse value
        const value = this.parseAssignedValue();

        const end = this.previous().span.end;
        return {
            type: 'Binding',
            key,
            structuralId,
            value,
            datatype,
            attributes,
            span: createSpan(start, end),
        };
    }

    private parseAttribute(depth: number): Attribute {
        if (depth > this.maxAttributeDepth) {
            throw new AttributeDepthExceededError(depth, this.maxAttributeDepth, this.peek().span);
        }
        const start = this.peek().span.start;
        this.advance(); // consume @
        this.consume(TokenType.LeftBrace, "Expected '{' after '@'");

        const entries = new Map<string, AttributeValue>();

        while (!this.check(TokenType.RightBrace) && !this.isAtEnd()) {
            const parentDepth = this.pathDepth;
            this.admitEvent(this.peek().span);
            this.pathDepth++;
            if (this.check(TokenType.LeftAngle)) {
                const parent = this.bindingPath;
                const tag = this.peekNext();
                if (this.headerProse && tag && this.isKeyToken(tag)) {
                    this.checkKeyLimit(tag);
                    this.extendPath('.@' + this.rootKeyPath(tag.value).slice(1), tag.span);
                }
                const value = this.parseValue(depth + 1) as NodeLiteral;
                if (RESERVED_ATTRIBUTE_KEYS.has(value.tag)) {
                    throw new SyntaxError(
                        `Reserved attribute key: ${value.tag}`, value.headSpan ?? value.span, 'non-reserved attribute key', value.tag
                    );
                }
                if (entries.has(value.tag)) {
                    this.errors.push(new DuplicateKeyError(value.tag, this.headerProse && tag ? tag.span : value.headSpan ?? value.span,
                        this.headerProse ? this.bindingPath : undefined));
                }
                this.bindingPath = parent;
                this.pathDepth = parentDepth;
                entries.set(value.tag, { structuralId: null, value, datatype: null, attributes: [], span: value.span });
                this.consumeSeparatorOrLineBreak(TokenType.RightBrace, 'Expected a comma or newline between attribute entries');
                continue;
            }
            const attrKeyToken = this.consumeKeyToken("Expected attribute key");
            const entryStart = attrKeyToken.span.start;
            const attrKey = this.keyFromToken(attrKeyToken);
            this.checkKeyLimit(attrKeyToken);
            const parent = this.bindingPath;
            if (this.headerProse) this.extendPath('.@' + this.rootKeyPath(attrKey).slice(1), attrKeyToken.span);
            if (RESERVED_ATTRIBUTE_KEYS.has(attrKey)) {
                throw new SyntaxError(
                    `Reserved attribute key: ${attrKey}`,
                    attrKeyToken.span,
                    'non-reserved attribute key',
                    attrKeyToken.value
                );
            }
            const structuralId = this.parseOptionalStructuralIdentity();
            const attributes: Attribute[] = [];
            if (this.check(TokenType.At)) {
                attributes.push(this.parseAttribute(depth + 1));
                if (this.check(TokenType.At)) {
                    throw new SyntaxError(
                        'Only one attribute block is allowed before an attribute entry datatype',
                        this.peek().span,
                        ': or =',
                        this.peek().value
                    );
                }
            }

            // Optional datatype
            let attrDatatype: TypeAnnotation | null = null;
            if (this.check(TokenType.Colon)) {
                this.advance();
                attrDatatype = this.parseTypeAnnotation();
            }

            this.consume(TokenType.Equals, "Expected '=' in attribute");
            const attrValue = this.parseAssignedValue();

            if (entries.has(attrKey)) {
                this.errors.push(new DuplicateKeyError(attrKey, attrKeyToken.span, this.headerProse ? this.bindingPath : undefined));
            }
            this.bindingPath = parent;
            this.pathDepth = parentDepth;
            entries.set(attrKey, {
                structuralId,
                value: attrValue,
                datatype: attrDatatype,
                attributes,
                span: createSpan(entryStart, attrValue.span.end),
            });

            if (!this.check(TokenType.RightBrace)) {
                this.consumeSeparatorOrLineBreak(TokenType.RightBrace, 'Expected \',\' or newline between attribute entries');
            }
        }

        this.consume(TokenType.RightBrace, "Expected '}' to close attribute");
        const end = this.previous().span.end;

        return {
            type: 'Attribute',
            entries,
            span: createSpan(start, end),
        };
    }

    private parseTypeAnnotation(
        genericDepth: number = 0,
        components: { count: number; names: { name: string; span: Span }[] } = { count: 0, names: [] }
    ): TypeAnnotation {
        this.countDatatypeComponent(components, this.peek().span);
        const start = this.peek().span.start;
        const nameToken = this.peek();
        if (!this.isBareKeyToken(nameToken)) {
            throw new SyntaxError(
                'Expected type name',
                nameToken.span,
                'type name',
                nameToken.value
            );
        }
        this.advance();
        const name = nameToken.value;
        if (this.headerProse && genericDepth > 0) components.names.push({ name, span: nameToken.span });
        const genericArgs: string[] = [];
        const clarifiers: ClarifierValue[] = [];

        // Parse optional generic args: TypeName<arg1, arg2>
        if (this.check(TokenType.LeftAngle)) {
            if (genericDepth + 1 > this.maxGenericDepth) {
                throw new GenericDepthExceededError(genericDepth + 1, this.maxGenericDepth, this.peek().span);
            }
            this.advance(); // consume <
            genericArgs.push(this.parseGenericArgument(genericDepth, components));
            this.enforceGenericArgumentCount(genericArgs.length);

            while (this.check(TokenType.Comma)) {
                this.advance();
                genericArgs.push(this.parseGenericArgument(genericDepth, components));
                this.enforceGenericArgumentCount(genericArgs.length);
            }

            this.consume(TokenType.RightAngle, "Expected '>' to close generic arguments");
        }

        // Parse optional clarifier: [value1, value2, ...]
        if (this.check(TokenType.LeftBracket)) {
            this.advance(); // consume [
            this.parseClarifierValues(clarifiers);
            this.consume(TokenType.RightBracket, "Expected ']' to close datatype clarifier");
            for (let index = 0; index < clarifiers.length; index += 1) {
                this.countDatatypeComponent(components, this.previous().span);
            }
            if (this.check(TokenType.LeftBracket)) {
                throw new SyntaxError(
                    "Datatype clarifiers must use a single bracketed list like 'sep[\"/\", \".\"]'",
                    this.peek().span,
                    'sep["/", "."]',
                    this.peek().value
                );
            }
        }

        const end = this.previous().span.end;
        return {
            type: 'TypeAnnotation',
            name,
            genericArgs,
            ...(genericDepth === 0 && components.names.length ? { genericNames: components.names } : {}),
            clarifiers,
            span: createSpan(start, end),
        };
    }

    private parseGenericArgument(genericDepth: number, components: { count: number; names: { name: string; span: Span }[] }): string {
        const token = this.peek();
        if (!this.isBareKeyToken(token)) {
            throw new SyntaxError(
                'Expected generic argument',
                token.span,
                'generic argument',
                token.value
            );
        }

        const type = this.parseTypeAnnotation(genericDepth + 1, components);
        return this.formatTypeAnnotation(type);
    }

    private enforceGenericArgumentCount(observed: number): void {
        if (observed > this.maxGenericArguments) {
            throw new GenericArgumentsExceededError(observed, this.maxGenericArguments, this.previous().span);
        }
    }

    private countDatatypeComponent(components: { count: number }, span: Span): void {
        components.count += 1;
        if (components.count > this.maxDatatypeComponents) {
            throw new DatatypeComponentsExceededError(components.count, this.maxDatatypeComponents, span);
        }
    }

    private formatTypeAnnotation(type: TypeAnnotation): string {
        const generics = type.genericArgs.length > 0 ? `<${type.genericArgs.join(', ')}>` : '';
        const clarifiers = type.clarifiers.length > 0
            ? `[${type.clarifiers.map(formatClarifierValue).join(', ')}]`
            : '';
        return `${type.name}${generics}${clarifiers}`;
    }

    private parseClarifierValues(values: ClarifierValue[]): void {
        if (this.check(TokenType.RightBracket)) {
            throw new SyntaxError(
                'Datatype clarifier must contain at least one string or number',
                this.peek().span,
                'string or number',
                this.peek().value
            );
        }

        for (;;) {
            const value = this.parseClarifierValue(values.length);
            if (typeof value === 'string') this.checkStringLimit(value, this.previous().span);
            values.push(value);
            if (!this.check(TokenType.Comma)) return;
            this.advance();
        }
    }

    private parseClarifierValue(count: number): ClarifierValue {
        const token = this.peek();
        if ((token.type === TokenType.String || token.type === TokenType.Number) && count >= this.maxClarifierValues) {
            throw new ClarifierValuesExceededError(count + 1, this.maxClarifierValues, token.span);
        }
        if (token.type === TokenType.String) {
            this.advance();
            this.recordStringSpan(token.value, token.span);
            return token.value;
        }
        if (token.type === TokenType.Number) {
            this.advance();
            return this.createNumberLiteral(token);
        }
        throw new SyntaxError(
            'Expected clarifier value',
            token.span,
            'string or number',
            token.value
        );
    }

    // ============================================
    // Value parsing
    // ============================================

    private parseAssignedValue(): Value {
        if (this.check(TokenType.LeftAngle)) {
            throw new SyntaxError(
                'A node declaration carries its own tag and metadata',
                this.peek().span, 'non-node value', this.peek().value
            );
        }
        return this.parseValue();
    }

    private checkKeyLimit(token: Token): void {
        this.checkCodepoints(token.value, token.span, 'max_key_segment_codepoints', this.maxKeySegmentCodepoints);
    }

    private checkStringLimit(value: string, span: Span): void {
        this.checkCodepoints(value, span, 'max_string_codepoints', this.maxStringCodepoints);
    }

    private checkCodepoints(value: string, span: Span, counter: 'max_string_codepoints' | 'max_key_segment_codepoints', limit: number): void {
        if (!this.headerProse || value.length <= limit) return;
        let observed = 0;
        for (const _ of value) observed++;
        if (observed > limit) throw new ParserLimitExceededError(counter, observed, limit, span);
    }

    private parseValue(nodeAttributeDepth = 1): Value {
        const type = this.peek().type;
        // Only container openings own nesting state; scalars need no finally.
        if (type !== TokenType.LeftAngle && type !== TokenType.LeftBrace
            && type !== TokenType.LeftBracket && type !== TokenType.LeftParen) {
            const value = this.doParseValue(nodeAttributeDepth);
            if (value.type === 'StringLiteral' || value.type === 'SymbolicLiteral' || value.type === 'ProseLiteral') {
                this.checkStringLimit(value.value, value.span);
            }
            return value;
        }
        this.currentNestingDepth++;
        const projectedDepth = this.headerProse ? null : this.projectedOpeningContainerDepth();
        if (projectedDepth !== null) {
            this.currentNestingDepth--;
            throw new NestingDepthExceededError(projectedDepth, this.maxValueNestingDepth, this.peek().span);
        }
        if (this.currentNestingDepth > this.maxValueNestingDepth) {
            const observedDepth = this.currentNestingDepth;
            this.currentNestingDepth--;
            throw new NestingDepthExceededError(observedDepth, this.maxValueNestingDepth, this.peek().span, this.headerProse ? this.bindingPath : undefined);
        }
        try {
            return this.doParseValue(nodeAttributeDepth);
        } finally {
            this.currentNestingDepth--;
        }
    }

    private parseContainerValue(index: number, container: 'list' | 'tuple' | 'node'): Value {
        if (!this.headerProse) return this.parseContainerContents();
        const parentDepth = this.pathDepth;
        const span = this.peek().span;
        this.admitEvent(span);
        if (container !== 'node') {
            const limit = container === 'list' ? this.maxListItems : this.maxTupleItems;
            if (index >= limit) {
                throw new ParserLimitExceededError(`max_${container}_items`, index + 1, limit, createSpan(span.start, span.start));
            }
        }
        this.pathDepth++;
        const parent = this.bindingPath;
        this.extendPath(`[${index}]`, createSpan(span.start, span.start));
        try {
            return this.parseContainerContents();
        } finally {
            this.bindingPath = parent;
            this.pathDepth = parentDepth;
        }
    }

    private parseContainerContents(): Value {
        if (!this.check(TokenType.StructuralIdentity) && !this.check(TokenType.Colon) && !this.check(TokenType.At)) {
            return this.parseValue();
        }

        const start = this.peek().span.start;
        const structuralId = this.parseOptionalStructuralIdentity();
        const attributes: Attribute[] = [];
        if (this.check(TokenType.At)) {
            attributes.push(this.parseAttribute(1));
            if (this.check(TokenType.At)) {
                throw new SyntaxError(
                    'Only one attribute block is allowed before an anonymous value datatype',
                    this.peek().span,
                    ': or =',
                    this.peek().value
                );
            }
        }

        let datatype: TypeAnnotation | null = null;
        if (this.check(TokenType.Colon)) {
            this.advance(); // consume :
            datatype = this.parseTypeAnnotation();
        }

        this.consume(TokenType.Equals, "Expected '=' after anonymous value head");
        const value = this.parseAssignedValue();

        return {
            type: 'TypedValue',
            structuralId,
            datatype,
            attributes,
            value,
            span: createSpan(start, value.span.end),
        };
    }

    private projectedOpeningContainerDepth(): number | null {
        let extraDepth = 0;
        for (let index = this.current; index < this.tokens.length; index++) {
            switch (this.tokens[index]?.type) {
                case TokenType.LeftBracket:
                case TokenType.LeftParen:
                case TokenType.LeftBrace:
                case TokenType.LeftAngle:
                    extraDepth++;
                    break;
                default:
                    return this.toProjectedOpeningContainerDepth(extraDepth) > this.maxValueNestingDepth
                        ? this.toProjectedOpeningContainerDepth(extraDepth)
                        : null;
            }
        }
        const projectedDepth = this.toProjectedOpeningContainerDepth(extraDepth);
        return projectedDepth > this.maxValueNestingDepth
            ? projectedDepth
            : null;
    }

    private toProjectedOpeningContainerDepth(extraDepth: number): number {
        return this.currentNestingDepth + Math.max(extraDepth - 1, 0);
    }

    private doParseValue(nodeAttributeDepth: number): Value {
        switch (this.peek().type) {
            case TokenType.LeftAngle:
                return this.parseNode(nodeAttributeDepth);
            case TokenType.Identifier: {
                // A newline can separate this literal from the next node declaration.
                const next = this.peekNext();
                if (next?.type === TokenType.LeftAngle && next.span.start.line === this.peek().span.end.line) {
                    throw new SyntaxError(
                        "Node values must use the '<tag>' or '<tag(...)>' forms",
                        this.peek().span, '<tag>', this.peek().value
                    );
                }
                return this.parseLiteral();
            }
            case TokenType.LeftBrace:
                return this.parseObject();
            case TokenType.LeftBracket:
                return this.parseList();
            case TokenType.LeftParen:
                return this.parseTuple();
            case TokenType.Tilde:
                return this.parseCloneReference();
            case TokenType.TildeArrow:
                return this.parsePointerReference();
            case TokenType.SansaAddressLiteral:
            case TokenType.Dollar:
            case TokenType.Question:
                return this.parseSansaAddressLiteral();
            default:
                return this.parseLiteral();
        }
    }

    private parseNode(attributeDepth: number): NodeLiteral {
        const start = this.peek().span.start;
        this.consume(TokenType.LeftAngle, "Expected '<' to start node literal");
        const headStart = this.peek().span.start;
        const tag = this.parseNodeTag();
        let headEnd = this.previous().span.end;
        const structuralId = this.parseOptionalStructuralIdentity();
        if (structuralId !== null) headEnd = this.previous().span.end;

        const attributes: Attribute[] = [];
        if (this.check(TokenType.At)) {
            attributes.push(this.parseAttribute(attributeDepth));
            headEnd = attributes[attributes.length - 1]!.span.end;
            if (this.check(TokenType.At)) {
                throw new SyntaxError(
                    'Only one attribute block is allowed before a node datatype',
                    this.peek().span,
                    ':, (, or >',
                    this.peek().value
                );
            }
        }

        let datatype: TypeAnnotation | null = null;
        if (this.check(TokenType.Colon)) {
            this.advance(); // consume :
            datatype = this.parseTypeAnnotation();
            headEnd = datatype.span.end;
        }

        const children: Value[] = [];
        if (this.check(TokenType.RightAngle)) {
            this.advance();
            const end = this.previous().span.end;
            return {
                type: 'NodeLiteral',
                tag,
                headSpan: createSpan(headStart, headEnd),
                structuralId,
                attributes,
                datatype,
                children,
                span: createSpan(start, end),
            };
        }

        this.consume(TokenType.LeftParen, "Expected '(' or '>' after node tag");

        while (!this.check(TokenType.RightParen) && !this.isAtEnd()) {
            children.push(this.parseContainerValue(children.length, 'node'));
            if (!this.check(TokenType.RightParen)) {
                this.consumeSeparatorOrLineBreak(TokenType.RightParen, 'Expected \',\' or newline between node children');
            }
        }

        this.consume(TokenType.RightParen, "Expected ')' to close node children");
        this.consume(TokenType.RightAngle, "Expected '>' after node children");
        const end = this.previous().span.end;
        return {
            type: 'NodeLiteral',
            tag,
            headSpan: createSpan(headStart, headEnd),
            structuralId,
            attributes,
            datatype,
            children,
            span: createSpan(start, end),
        };
    }

    private parseNodeTag(): string {
        const token = this.consumeKeyToken("Expected node tag after '<'");
        if (token.type === TokenType.String && token.quote === '`') {
            throw new SyntaxError(
                'Backtick-quoted node tags are not supported',
                token.span,
                'single or double quoted node tag',
                token.value
            );
        }
        this.checkKeyLimit(token);
        return token.value;
    }

    private parseObject(): ObjectNode {
        const opening = this.peek().span;
        const start = opening.start;
        this.advance(); // consume {

        const bindings: Binding[] = [];
        const keys = new Set<string>();
        const attributes: Attribute[] = [];

        while (!this.check(TokenType.RightBrace) && !this.isAtEnd()) {
            if (this.check(TokenType.At)) {
                throw new SyntaxError(
                    'Object attributes must be attached to the object binding or an object member binding',
                    this.peek().span,
                    'object member key',
                    this.peek().value
                );
            }

            if (this.check(TokenType.RightBrace)) break;

            const binding = this.parseBinding();
            if (binding) {
                // Check for duplicate key
                if (keys.has(binding.key)) {
                    this.errors.push(new DuplicateKeyError(binding.key, binding.keySpan ?? binding.span,
                        this.headerProse ? this.bindingPath + this.rootKeyPath(binding.key).slice(1) : undefined));
                } else {
                    keys.add(binding.key);
                }
                bindings.push(binding);
            }

            if (!this.check(TokenType.RightBrace)) {
                this.consumeSeparatorOrLineBreak(TokenType.RightBrace, 'Expected \',\' or newline between object bindings');
            }
        }

        if (!this.check(TokenType.RightBrace)) {
            throw new SyntaxError(
                "Expected '}' to close object",
                this.headerProse ? opening : this.peek().span,
                '}',
                this.peek().value
            );
        }
        this.advance(); // consume }

        const end = this.previous().span.end;
        return {
            type: 'ObjectNode',
            bindings,
            attributes,
            span: createSpan(start, end),
        };
    }

    private parseList(): ListNode {
        const start = this.peek().span.start;
        this.advance(); // consume [

        const elements: Value[] = [];
        const attributes: Attribute[] = [];

        while (!this.check(TokenType.RightBracket) && !this.isAtEnd()) {
            const element = this.parseContainerValue(elements.length, 'list');
            elements.push(element);

            if (!this.check(TokenType.RightBracket)) {
                this.consumeSeparatorOrLineBreak(TokenType.RightBracket, 'Expected \',\' or newline between list elements');
            }
        }

        if (!this.check(TokenType.RightBracket)) {
            throw new SyntaxError(
                "Expected ']' to close list",
                this.peek().span,
                ']',
                this.peek().value
            );
        }
        this.advance(); // consume ]

        const end = this.previous().span.end;
        return {
            type: 'ListNode',
            elements,
            attributes,
            span: createSpan(start, end),
        };
    }

    private parseTuple(): TupleLiteral {
        const start = this.peek().span.start;
        this.advance(); // consume (

        const elements: Value[] = [];
        const attributes: Attribute[] = [];

        while (!this.check(TokenType.RightParen) && !this.isAtEnd()) {
            const element = this.parseContainerValue(elements.length, 'tuple');
            elements.push(element);

            if (this.check(TokenType.Comma)) {
                this.advance();
                while (this.check(TokenType.Newline)) {
                    this.advance();
                }
                if (this.check(TokenType.RightParen)) {
                    break;
                }
                if (this.check(TokenType.Comma)) {
                    throw new SyntaxError(
                        "Expected ',' or newline between tuple elements",
                        this.peek().span,
                        "',' or newline",
                        this.peek().value
                    );
                }
                continue;
            }

            if (!this.check(TokenType.RightParen)) {
                this.consumeSeparatorOrLineBreak(TokenType.RightParen, 'Expected \',\' or newline between tuple elements');
            }
        }

        if (!this.check(TokenType.RightParen)) {
            throw new SyntaxError(
                "Expected ')' to close tuple",
                this.peek().span,
                ')',
                this.peek().value
            );
        }
        this.advance(); // consume )

        const end = this.previous().span.end;
        return {
            type: 'TupleLiteral',
            elements,
            attributes,
            raw: '',
            span: createSpan(start, end),
        };
    }

    private parseCloneReference(): CloneReference {
        const start = this.peek().span.start;
        this.advance(); // consume ~

        const path = this.parsePath();
        const end = this.previous().span.end;

        return {
            type: 'CloneReference',
            path,
            span: createSpan(start, end),
        };
    }

    private parsePointerReference(): PointerReference {
        const start = this.peek().span.start;
        this.advance(); // consume ~>

        const path = this.parsePath();
        const end = this.previous().span.end;

        return {
            type: 'PointerReference',
            path,
            span: createSpan(start, end),
        };
    }

    private parseSansaAddressLiteral(): SansaAddressLiteral {
        const start = this.peek().span.start;
        const { raw, end } = this.check(TokenType.SansaAddressLiteral)
            ? { raw: this.peek().value, end: this.advance().span.end }
            : this.collectSansaAddressSource();
        let address: SansaAddress;

        try {
            address = parseAddressOrThrow(raw);
        } catch (error) {
            if (error instanceof SansaParseError) {
                throw new SyntaxError(error.message, createSpan(start, end), 'SANSA address literal', raw);
            }
            throw error;
        }

        const canonical = renderAddress(address);
        return {
            type: 'SansaAddressLiteral',
            address,
            value: canonical,
            raw,
            canonical,
            span: createSpan(start, end),
        };
    }

    private collectSansaAddressSource(): { raw: string; end: Span['end'] } {
        let raw = '';
        let angleDepth = 0;
        let bracketDepth = 0;
        let parenDepth = 0;
        let end = this.peek().span.end;

        while (!this.isAtEnd()) {
            const token = this.peek();

            if (
                angleDepth === 0
                && bracketDepth === 0
                && parenDepth === 0
                && (
                    token.span.start.line > end.line
                    || token.type === TokenType.Comma
                    || token.type === TokenType.RightBrace
                    || token.type === TokenType.RightBracket
                    || token.type === TokenType.RightParen
                    || token.type === TokenType.Newline
                )
            ) {
                break;
            }

            raw += this.sansaTokenSource(token);
            end = token.span.end;

            switch (token.type) {
                case TokenType.LeftAngle:
                    angleDepth++;
                    break;
                case TokenType.RightAngle:
                    if (angleDepth > 0) angleDepth--;
                    break;
                case TokenType.LeftBracket:
                    bracketDepth++;
                    break;
                case TokenType.RightBracket:
                    if (bracketDepth > 0) bracketDepth--;
                    break;
                case TokenType.LeftParen:
                    parenDepth++;
                    break;
                case TokenType.RightParen:
                    if (parenDepth > 0) parenDepth--;
                    break;
            }

            this.advance();
        }

        return { raw, end };
    }

    private sansaTokenSource(token: Token): string {
        if (token.type === TokenType.String) {
            if (token.quote !== '"') {
                throw new SyntaxError(
                    'SANSA address quoted payloads must use double quotes',
                    token.span,
                    'double-quoted SANSA payload',
                    token.value
                );
            }
            return JSON.stringify(token.value);
        }
        return token.value;
    }

    private referenceReader: ReferenceReader | undefined;
    private parsePath(): ReferencePathSegment[] {
        const reader = this.referenceReader ??= new ReferenceReader(this, this.headerProse);
        if (!this.headerProse) return reader.readPath();
        const first = this.current;
        let path: ReferencePathSegment[];
        try {
            path = reader.readPath();
        } catch (error) {
            // Layout after an incomplete segment is itself the offending span.
            if (error instanceof SyntaxError) this.checkPathGaps(first, this.current + 1);
            throw error;
        }
        this.checkPathGaps(first, this.current);
        return path;
    }

    private checkPathGaps(first: number, end: number): void {
        for (let i = first + 1; i < end; i++) {
            const left = this.tokens[i - 1]!.span.end;
            const right = this.tokens[i]!.span.start;
            if (left.offset !== right.offset) {
                throw new SyntaxError('Reference addresses must be contiguous', createSpan(left, right), null, 'layout');
            }
        }
    }

    private parseLiteral(): Value {
        const token = this.peek();

        switch (token.type) {
            case TokenType.RightAngle:
                return this.headerProse ? this.parseProse() : this.parseTrimtickString();

            case TokenType.String:
                this.advance();
                return this.createStringLiteral(token);

            case TokenType.Number:
                this.advance();
                return this.createNumberLiteral(token);

            case TokenType.Identifier:
                if (token.value === 'Infinity') {
                    this.advance();
                    return this.createInfinityLiteral(token.value as 'Infinity');
                }
                if (token.value === 'NaN') {
                    this.advance();
                    return this.createNaNLiteral(token.value as 'NaN');
                }
                throw new SyntaxError(
                    `Unexpected token '${token.value}'`,
                    token.span,
                    'value',
                    token.value
                );

            case TokenType.Symbol:
                if (token.value === '-' && this.peekNext()?.type === TokenType.Identifier && this.peekNext()?.value === 'Infinity') {
                    const minus = this.advance();
                    const infinity = this.advance();
                    return this.createInfinityLiteral('-Infinity', createSpan(minus.span.start, infinity.span.end));
                }
                if (token.value === '-' && this.peekNext()?.type === TokenType.Identifier && this.peekNext()?.value === 'NaN') {
                    const minus = this.advance();
                    const nan = this.advance();
                    return this.createNaNLiteral('-NaN', createSpan(minus.span.start, nan.span.end));
                }
                if (token.value === '!') {
                    return this.parseNullLiteral();
                }
                throw new SyntaxError(
                    `Unexpected token '${token.value}'`,
                    token.span,
                    'value',
                    token.value
                );

            case TokenType.True:
            case TokenType.False:
                this.advance();
                return this.createBooleanLiteral(token);

            case TokenType.Yes:
            case TokenType.No:
            case TokenType.On:
            case TokenType.Off:
                this.advance();
                return this.createToggleLiteral(token);

            case TokenType.HexLiteral:
                this.advance();
                return this.createHexLiteral(token);

            case TokenType.Date:
                this.advance();
                return this.createDateLiteral(token);

            case TokenType.DateTime:
                this.advance();
                return this.createDateTimeLiteral(token);

            case TokenType.Time:
                this.advance();
                return this.createTimeLiteral(token);

            case TokenType.SeparatorLiteral:
                this.advance();
                return this.createSeparatorLiteral(token);

            case TokenType.SymbolicLiteral:
                this.advance();
                return this.createSymbolicLiteral(token);

            case TokenType.Caret:
                throw new SyntaxError(
                    'Separator literals must contain a payload',
                    token.span,
                    'separator literal payload',
                    token.value
                );

            case TokenType.RadixLiteral:
                this.advance();
                return {
                    type: 'RadixLiteral',
                    value: token.value.slice(1).replace(/_/g, ''),
                    raw: token.value,
                    span: token.span,
                } as Value;

            case TokenType.EncodingLiteral:
                this.advance();
                return {
                    type: 'EncodingLiteral',
                    value: token.value.substring(1), // remove $
                    raw: token.value,
                    span: token.span,
                } as Value;

            default:
                throw new SyntaxError(
                    `Unexpected token '${token.value}'`,
                    token.span,
                    'value',
                    token.value
                );
        }
    }

    private recordStringSpan(value: string, span: Span): void {
        if (this.trackNonLfStrings && this.errors.length === 0
            && this.nonLfStringSpan === undefined && value.includes('\r')) {
            this.nonLfStringSpan = span;
        }
    }

    private createStringLiteral(token: Token): StringLiteral {
        this.recordStringSpan(token.value, token.span);
        return {
            type: 'StringLiteral',
            value: token.value,
            raw: token.value, // Could store original with quotes if needed
            delimiter: token.quote ?? '"',
            span: token.span,
        };
    }

    private parseProse(): ProseLiteral {
        const marker = this.advance();
        const token = this.peek();
        if (token.type !== TokenType.String || token.quote !== '`' || token.span.start.offset !== marker.span.end.offset) {
            throw new SyntaxError('Expected adjacent backtick after prose marker', marker.span, 'prose', token.value);
        }
        this.advance();
        return {
            type: 'ProseLiteral', raw: token.value, value: normalizeProse(token.value),
            span: createSpan(marker.span.start, token.span.end),
        };
    }

    private parseTrimtickString(): StringLiteral {
        const startToken = this.advance();

        if (!this.check(TokenType.String) || this.peek().quote !== '`') {
            throw new SyntaxError(
                'Trimtick marker must be followed by a backtick string',
                this.peek().span,
                'trimticks',
                this.peek().value
            );
        }

        const token = this.advance();
        const rawValue = token.value;
        const value = applyTrimticks(rawValue);
        const span = createSpan(startToken.span.start, token.span.end);
        this.recordStringSpan(value, span);

        return {
            type: 'StringLiteral',
            value,
            raw: rawValue,
            delimiter: '`',
            trimticks: {
                rawValue,
            },
            span,
        };
    }

    private createNumberLiteral(token: Token): NumberLiteral {
        const length = token.value.length;
        if (this.headerProse && length > this.maxNumericLiteralCharacters) {
            throw new ParserLimitExceededError(
                'max_numeric_literal_characters', length, this.maxNumericLiteralCharacters, token.span
            );
        }
        return {
            type: 'NumberLiteral',
            value: normalizeNumberLiteral(token.value),
            raw: token.value,
            span: token.span,
        };
    }

    private createInfinityLiteral(raw: 'Infinity' | '-Infinity', span?: Span): InfinityLiteral {
        return {
            type: 'InfinityLiteral',
            value: raw,
            raw,
            span: span ?? this.previous().span,
        };
    }

    private createNaNLiteral(raw: 'NaN' | '-NaN', span?: Span): NaNLiteral {
        return {
            type: 'NaNLiteral',
            value: raw,
            raw,
            span: span ?? this.previous().span,
        };
    }

    private parseNullLiteral(): NullLiteral {
        const bang = this.advance();
        const next = this.peek();

        if (next.type === TokenType.Identifier) {
            if (!RESERVED_NULL_SENTINELS.has(next.value)) {
                throw new ParserError(
                    `Invalid null sentinel '${next.value}'`,
                    createSpan(bang.span.start, next.span.end),
                    'INVALID_NULL_SENTINEL'
                );
            }
            const ident = this.advance();
            return {
                type: 'NullLiteral',
                mode: 'reserved',
                value: ident.value,
                raw: `!${ident.value}`,
                span: createSpan(bang.span.start, ident.span.end),
            };
        }

        if (next.type === TokenType.String) {
            const string = this.advance();
            const span = createSpan(bang.span.start, string.span.end);
            if (string.value.length === 0) {
                throw new ParserError('Null reason must not be empty', span, 'INVALID_NULL_REASON_EMPTY');
            }
            if (isAsciiWhitespaceOnly(string.value)) {
                throw new ParserError(
                    'Null reason must not be ASCII-whitespace-only',
                    span,
                    'INVALID_NULL_REASON_WHITESPACE'
                );
            }
            if (RESERVED_NULL_SENTINELS.has(string.value)) {
                throw new ParserError(
                    `Null reason collides with reserved sentinel '${string.value}'`,
                    span,
                    'INVALID_NULL_REASON_COLLISION'
                );
            }
            return {
                type: 'NullLiteral',
                mode: 'reason',
                value: string.value,
                raw: `!${JSON.stringify(string.value)}`,
                span,
            };
        }

        throw new ParserError(
            'Null literal must be followed by a reserved sentinel or quoted reason',
            bang.span,
            'INVALID_NULL_LITERAL'
        );
    }

    private createBooleanLiteral(token: Token): BooleanLiteral {
        return {
            type: 'BooleanLiteral',
            value: token.value.toLowerCase() === 'true',
            raw: token.value,
            span: token.span,
        };
    }

    private createToggleLiteral(token: Token): ToggleLiteral {
        const normalized = token.value.toLowerCase();
        if (normalized === 'yes' || normalized === 'no' || normalized === 'on' || normalized === 'off') {
            return {
                type: 'ToggleLiteral',
                value: normalized,
                raw: token.value,
                span: token.span,
            };
        }

        throw new SyntaxError(
            `Unexpected toggle literal '${token.value}'`,
            token.span,
            'toggle literal',
            token.value
        );
    }

    private createHexLiteral(token: Token): HexLiteral {
        return {
            type: 'HexLiteral',
            value: token.value.slice(1).replace(/_/g, '').toLowerCase(),
            raw: token.value,
            span: token.span,
        };
    }

    private createDateLiteral(token: Token): DateLiteral {
        return {
            type: 'DateLiteral',
            value: token.value,
            raw: token.value,
            span: token.span,
        };
    }

    private createDateTimeLiteral(token: Token): DateTimeLiteral {
        return {
            type: 'DateTimeLiteral',
            value: token.value,
            raw: token.value,
            span: token.span,
        };
    }

    private createTimeLiteral(token: Token): TimeLiteral {
        return {
            type: 'TimeLiteral',
            value: token.value,
            raw: token.value,
            span: token.span,
        };
    }

    private createSeparatorLiteral(token: Token): SeparatorLiteral {
        return {
            type: 'SeparatorLiteral',
            value: token.value.substring(1), // remove ^
            raw: token.value,
            span: token.span,
        };
    }

    private createSymbolicLiteral(token: Token): SymbolicLiteral {
        return {
            type: 'SymbolicLiteral',
            value: token.value,
            raw: token.raw ?? `|${token.value}|`,
            span: token.span,
        };
    }

    // ============================================
    // Utility methods
    // ============================================

    private isAtEnd(): boolean {
        return this.peek().type === TokenType.EOF;
    }

    peek(): Token {
        return this.tokens[this.current]!;
    }

    peekAhead(offset: number): Token | undefined { return this.tokens[this.current + offset]; }

    peekNext(): Token | undefined {
        if (this.current + 1 >= this.tokens.length) return undefined;
        return this.tokens[this.current + 1];
    }

    private previous(): Token {
        return this.tokens[this.current - 1] ?? this.tokens[0]!;
    }

    advance(): Token {
        if (!this.isAtEnd()) this.current++;
        return this.previous();
    }

    check(type: TokenType): boolean {
        if (this.isAtEnd()) return false;
        return this.peek().type === type;
    }

    consume(type: TokenType, message: string): Token {
        if (this.check(type)) return this.advance();
        throw new SyntaxError(message, this.peek().span, type, this.peek().value);
    }

    private parseOptionalStructuralIdentity(): string | null {
        if (!this.check(TokenType.StructuralIdentity)) {
            return null;
        }

        const token = this.advance();
        const structuralId = token.value;
        const identities = this.structuralIdentities ??= new Map<string, Span>();
        if (identities.has(structuralId)) {
            this.errors.push(new DuplicateStructuralIdentityError(structuralId, token.span, this.headerProse ? this.bindingPath : undefined));
        } else {
            identities.set(structuralId, token.span);
        }
        return structuralId;
    }

    private keyFromToken(token: Token): string {
        if (token.type === TokenType.String && token.quote === '`') {
            throw new SyntaxError(
                'Backtick-quoted keys are not supported',
                token.span,
                'single or double quoted key',
                token.value
            );
        }
        return token.value;
    }

    private synchronize(): void {
        this.advance();

        while (!this.isAtEnd()) {
            // If we see what looks like the start of a new binding, stop synchronizing
            const next = this.peekNext();
            if (this.check(TokenType.LeftAngle) && next && this.isKeyToken(next)
                && this.peek().span.start.line > this.previous().span.end.line) {
                if (next.span.start.line === this.peek().span.start.line || this.looksLikeMultilineNode()) {
                    return;
                }
            }
            if (this.isBareKeyToken(this.peek())) {
                // Peek ahead to see if this is a binding (identifier followed by = or :)
                if (next && (next.type === TokenType.Equals || next.type === TokenType.Colon || next.type === TokenType.At)) {
                    return;
                }
            }
            this.advance();
        }
    }

    private looksLikeMultilineNode(): boolean {
        let index = this.current + 2;
        if (this.tokens[index]?.type === TokenType.StructuralIdentity) index += 1;
        if (this.tokens[index]?.type === TokenType.At) {
            if (this.tokens[index + 1]?.type !== TokenType.LeftBrace) return false;
            if (!this.recoveryBraceEnds) {
                const opens: number[] = [];
                const ends = new Map<number, number>();
                for (const [offset, token] of this.tokens.entries()) {
                    if (token.type === TokenType.LeftBrace) opens.push(offset);
                    if (token.type === TokenType.RightBrace) {
                        const open = opens.pop();
                        if (open !== undefined) ends.set(open, offset);
                    }
                }
                this.recoveryBraceEnds = ends;
            }
            const end = this.recoveryBraceEnds.get(index + 1);
            if (end === undefined) return false;
            index = end + 1;
        }
        if (this.tokens[index]?.type === TokenType.Colon) {
            const saved = this.current;
            try {
                this.current = index + 1;
                this.parseTypeAnnotation();
                index = this.current;
            } catch (error) {
                if (error instanceof ParserError) return false;
                throw error;
            } finally {
                this.current = saved;
            }
        }
        return this.tokens[index]?.type === TokenType.LeftParen || this.tokens[index]?.type === TokenType.RightAngle;
    }

    private consumeSeparatorOrLineBreak(closeType: TokenType, message: string): void {
        const next = this.peek();

        if (next.type === closeType || next.type === TokenType.EOF) {
            return;
        }
        if (this.check(TokenType.Comma)) {
            this.advance();
            return;
        }
        const prev = this.previous();
        if (next.span.start.line > prev.span.end.line) {
            return;
        }
        throw new SyntaxError(message, next.span, "',' or newline", next.value);
    }

    private isBareKeyToken(token: Token): boolean {
        switch (token.type) {
            case TokenType.Identifier:
            case TokenType.True:
            case TokenType.False:
            case TokenType.Yes:
            case TokenType.No:
            case TokenType.On:
            case TokenType.Off:
                return true;
            default:
                return false;
        }
    }

    isKeyToken(token: Token): boolean {
        return this.isBareKeyToken(token) || token.type === TokenType.String;
    }

    private consumeKeyToken(message: string): Token {
        const token = this.peek();
        if (!this.isKeyToken(token)) {
            throw new SyntaxError(message, token.span, 'key', token.value);
        }
        return this.advance();
    }
}

const RESERVED_NULL_SENTINELS = new Set(['none', 'notSet', 'notApplicable', 'tombstone']);
const RESERVED_ATTRIBUTE_KEYS = new Set(['@', '@items', '@sourceItems', '__proto__', 'constructor', 'prototype']);
/**
 * Parse AEON tokens into an AST
 */
export function parse(tokens: readonly Token[], options?: ParserOptions): ParseResult {
    const parser = new Parser(tokens, options);
    return parser.parse();
}

/** Parse only the initial header. A successful prefix says nothing about the payload. */
export function parseHeaderPrefix(tokens: readonly Token[], options: ParserOptions): ParseResult {
    return new Parser(tokens, options).parse(true);
}

function isAsciiWhitespaceOnly(value: string): boolean {
    return /^[ \t\r\n]+$/.test(value);
}
