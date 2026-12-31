import { AEON_DOCUMENT_PROJECTION, COMPLETE_AES_PROFILE, type AesStream, type PortableAesCompatibilityEvent } from '@altopelago/aeon-aes';
import { reconstruct } from './reconstruct.js';
import { inspectAeon, type AEONError, type GrammarTarget } from '@altopelago/aeon-core';
import { failure, output, outputFromInspection, type DocumentOutput, type OutputDiagnostic, type OutputOptions } from './output.js';
import { tokenize, type Span } from '@altopelago/aeon-lexer';
import { normalizeNumberLiteral, parse, ParserError, type ParserOptions, type Document, type Binding, type Value, type TypeAnnotation, type Attribute, type AttributeValue } from '@altopelago/aeon-parser';
import { formatReferencePath } from './reference-path.js';
import { formatDatatypeAnnotation } from './datatype.js';
import { emitEvents, formatPath, resolvePaths, validateReferences, type AssignmentEvent } from '@altopelago/aeon-aes';
import { CanonicalOrderingError, referenceSafeOrders, reorderDocument } from './ordering.js';
import { CanonicalAesError, documentFromAes, nativeEventKey, type CanonicalAesInput } from './from-aes.js';

export { CanonicalOrderingError } from './ordering.js';
export { CanonicalAesError, type CanonicalAesInput } from './from-aes.js';

/** Canonicalize the interoperable Telex wire format; AEON source uses canonicalize(). */
export { canonicalizeTelex } from '@altopelago/aeon-aes';
export type { TelexLimitOptions, TelexRecord } from '@altopelago/aeon-aes';

interface ReferenceFormatter {
    readonly format: (path: Parameters<typeof formatReferencePath>[0]) => string;
    readonly referenceSafe: boolean;
    readonly revised?: boolean;
}

// Immutable stateless formatting policy; no per-operation sessions or handles.
const referenceSafeFormatter: ReferenceFormatter = Object.freeze({
    format: (path: Parameters<typeof formatReferencePath>[0]) => formatReferencePath(path, formatString),
    referenceSafe: true,
});
const startOfInput = {
    start: { line: 1, column: 1, offset: 0 },
    end: { line: 1, column: 1, offset: 0 },
};

export type CanonicalError = AEONError | CanonicalOrderingError | CanonicalAesError
    | (Error & { code: string; diagnostic: OutputDiagnostic });

export interface CanonicalWarning {
    readonly code: 'CANONICAL_NON_LF_NEWLINE' | 'UNSUPPORTED_VERSION';
    readonly severity: 'warning';
    readonly message: string;
    readonly span: Span;
}

export interface CanonicalResult {
    readonly text: string;
    readonly errors: readonly CanonicalError[];
    /** Present when an enabled advisory applies to successful canonical output. */
    readonly warnings?: readonly CanonicalWarning[];
}

export interface CanonicalizeOptions {
    /** Defaults to header-prose. lexical-v1 requires an explicit legacy target. */
    readonly target?: GrammarTarget;
    /** Report an advisory for CRLF or bare CR in a decoded string value. Defaults to false. */
    readonly warnNewlines?: boolean;
    /** Canonical contract. Default: reference-safe-v1; lexical-v1 retains historical bytes. */
    readonly ordering?: 'lexical-v1' | 'reference-safe-v1';
    /** Maximum distinct projected dependency edges for reference-safe-v1. Default: 1,000,000. */
    readonly maxOrderingEdges?: number;
    /** Maximum clarifier values on one datatype descriptor. Default: 1. */
    readonly maxClarifierValues?: number;
    /** @deprecated Use maxClarifierValues. */
    readonly maxSeparatorDepth?: number;
    /** Maximum nesting depth for attribute heads. Default: 1. */
    readonly maxAttributeDepth?: number;
    /** Maximum nesting depth for nested generic type annotations. Default: 1. */
    readonly maxGenericDepth?: number;
    /** Maximum generic arguments on one datatype descriptor. Default: 32. */
    readonly maxGenericArguments?: number;
    /** Maximum aggregate components in one recursive datatype. Default: 64. */
    readonly maxDatatypeComponents?: number;
    /** Maximum nesting depth for value containers. Default: 256. */
    readonly maxValueNestingDepth?: number;
}

export type CanonicalizeAesOptions = Omit<CanonicalizeOptions, 'warnNewlines' | 'ordering'>;

export interface EmitObjectOptions {
    readonly target?: GrammarTarget;
    readonly includeHeader?: boolean;
    readonly header?: Readonly<Record<string, string | number | boolean>>;
    readonly sortKeys?: boolean;
}

export interface EmitError {
    readonly code: 'UNSUPPORTED_VALUE' | 'INVALID_NUMBER';
    readonly path: string;
    readonly message: string;
}

export interface EmitResult {
    readonly text: string;
    readonly errors: readonly EmitError[];
}

const DEFAULT_HEADER: Record<string, Value> = {
    encoding: {
        type: 'StringLiteral',
        value: 'utf-8',
        raw: 'utf-8',
        delimiter: '"',
        span: { start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 1, offset: 0 } },
    },
    mode: {
        type: 'StringLiteral',
        value: 'transport',
        raw: 'transport',
        delimiter: '"',
        span: { start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 1, offset: 0 } },
    },
    profile: {
        type: 'StringLiteral',
        value: 'core',
        raw: 'core',
        delimiter: '"',
        span: { start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 1, offset: 0 } },
    },
    version: {
        type: 'StringLiteral',
        value: '1.0',
        raw: '1.0',
        delimiter: '"',
        span: { start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 1, offset: 0 } },
    },
};

function stripLeadingBom(input: string): string {
    return input.startsWith('\uFEFF') ? input.slice(1) : input;
}

function compareKeys(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalize(input: string, options: CanonicalizeOptions = {}): CanonicalResult {
    return canonicalizationResult(() => options.target === 'legacy'
        ? canonicalizeSource(input, options)
        : canonicalizeRevised(input, options));
}

function canonicalizeRevised(input: string, options: CanonicalizeOptions): CanonicalResult {
    if (options.ordering !== undefined && options.ordering !== 'reference-safe-v1') {
        return { text: '', errors: [new CanonicalOrderingError('CANONICAL_ORDERING_INVALID_OPTION',
            'The header-prose grammar requires reference-safe-v1 ordering', startOfInput)] };
    }
    const settings = { ...options, trackNonLfStrings: options.warnNewlines === true };
    const source = inspectAeon(input, settings);
    const result = outputFromInspection(source, settings, renderRevised);
    const warnings: CanonicalWarning[] = [];
    const version = source.header?.fields.get('version');
    if (version && source.inspection.versionSupport === 'unsupported') {
        warnings.push({ code: 'UNSUPPORTED_VERSION', severity: 'warning', span: version.span,
            message: 'Unsupported version ' + source.inspection.version });
    }
    if (result.ok && result.nonLfStringSpan) {
        warnings.push({ code: 'CANONICAL_NON_LF_NEWLINE', severity: 'warning', span: result.nonLfStringSpan,
            message: 'String value contains CRLF or bare CR. AEON recommends LF for portable text.' });
    }
    return {
        text: result.ok ? result.text : '',
        errors: result.ok ? [] : source.errors.length ? source.errors
            : [Object.assign(new Error(result.error.code), { code: result.error.code, diagnostic: result.error })],
        ...(warnings.length ? { warnings } : {}),
    };
}

/** Canonicalize a complete stream of native AEON assignment events before reference resolution. */
export function canonicalizeAes(input: CanonicalAesInput, options: CanonicalizeAesOptions = {}): CanonicalResult {
    return canonicalizationResult(() => {
        const parserOptions = canonicalParserOptions(options);
        const { document, eventOrder } = documentFromAes(input, parserOptions, startOfInput);
        if (options.target !== 'legacy') {
            const authored = referenceState(document, parserOptions.maxAttributeDepth, eventOrder);
            if (authored.errors.length) return { text: '', errors: authored.errors };
            return canonicalizeRevised(renderRevised(document), options);
        }
        return canonicalizeDocument(document, options, parserOptions, { eventOrder });
    });
}

function canonicalizationResult(run: () => CanonicalResult): CanonicalResult {
    try {
        return run();
    } catch (error) {
        if (error instanceof CanonicalAesError || error instanceof ParserError) return { text: '', errors: [error] };
        if (!(error instanceof RangeError) || !error.message.includes('call stack')) throw error;
        return {
            text: '',
            errors: [new ParserError('Canonicalization exceeded the available JavaScript stack', startOfInput, 'UNSAFE_MAX_NESTING_DEPTH')],
        };
    }
}

function canonicalParserOptions(options: CanonicalizeAesOptions) {
    return {
        ...(options.target !== 'legacy' ? { target: 'header-prose' as const } : {}),
        maxAttributeDepth: options.maxAttributeDepth ?? 1,
        maxClarifierValues: options.maxClarifierValues ?? options.maxSeparatorDepth ?? 1,
        maxGenericDepth: options.maxGenericDepth ?? 2,
        maxGenericArguments: options.maxGenericArguments ?? 32,
        maxDatatypeComponents: options.maxDatatypeComponents ?? 64,
        maxValueNestingDepth: options.maxValueNestingDepth ?? 256,
    };
}

function canonicalizeSource(source: string, options: CanonicalizeOptions): CanonicalResult {
    const input = stripLeadingBom(source);
    const lex = tokenize(input);
    if (lex.errors.length > 0) {
        return { text: '', errors: lex.errors };
    }

    const parserOptions = canonicalParserOptions(options);
    const parsed = parse(lex.tokens, options.warnNewlines
        ? { ...parserOptions, trackNonLfStrings: true }
        : parserOptions);
    if (parsed.errors.length > 0) {
        return { text: '', errors: parsed.errors };
    }
    if (!parsed.document) {
        return {
            text: '',
            errors: [new ParserError('Canonical parser could not produce a document', lex.tokens[0]?.span ?? startOfInput, 'CANONICAL_INPUT_PARSE_FAILED')],
        };
    }

    const span = parsed.nonLfStringSpan;
    const warning: CanonicalWarning | undefined = span === undefined ? undefined : {
        code: 'CANONICAL_NON_LF_NEWLINE',
        severity: 'warning',
        message: 'String value contains CRLF or bare CR. AEON recommends LF for portable text.',
        span: input.length === source.length ? span : restoreBomOffset(span),
    };

    return canonicalizeDocument(parsed.document, options, parserOptions, {
        ordering: options.ordering ?? 'reference-safe-v1',
        ...(warning === undefined ? {} : { warning }),
    });
}

function canonicalizeDocument(
    document: Document,
    options: CanonicalizeAesOptions,
    parserOptions: ParserOptions & { maxAttributeDepth: number },
    { ordering = 'reference-safe-v1', warning, eventOrder }: {
        ordering?: NonNullable<CanonicalizeOptions['ordering']>;
        warning?: CanonicalWarning;
        eventOrder?: readonly string[];
    } = {},
): CanonicalResult {
    if (ordering !== 'lexical-v1' && ordering !== 'reference-safe-v1') {
        return { text: '', errors: [new CanonicalOrderingError('CANONICAL_ORDERING_INVALID_OPTION', 'Unknown canonical ordering contract', document.span)] };
    }
    if (ordering === 'lexical-v1') {
        const text = renderDocument(reorderDocument(document));
        return warning === undefined ? { text, errors: [] } : { text, errors: [], warnings: [warning] };
    }
    const maxEdges = options.maxOrderingEdges ?? 1_000_000;
    if (!Number.isSafeInteger(maxEdges) || maxEdges < 0) {
        return { text: '', errors: [new CanonicalOrderingError('CANONICAL_ORDERING_INVALID_OPTION', 'maxOrderingEdges must be a non-negative safe integer', document.span)] };
    }
    // Core legality only: no reference evaluation, profile/schema approval,
    // or default header insertion before validating the authored document.
    const authored = referenceState(document, parserOptions.maxAttributeDepth, eventOrder);
    if (authored.errors.length > 0) return { text: '', errors: authored.errors };
    let text: string;
    try {
        const orders = referenceSafeOrders(document, maxEdges, authored.events);
        text = renderDocument(reorderDocument(document, orders), referenceSafeFormatter);
    } catch (error) {
        if (!(error instanceof CanonicalOrderingError)) throw error;
        return { text: '', errors: [error] };
    }
    // Fail closed if rendering introduces any invalid reference or syntax.
    const emittedLex = tokenize(text);
    const emitted = parse(emittedLex.tokens, parserOptions);
    if (emittedLex.errors.length > 0 || emitted.errors.length > 0 || !emitted.document
        || referenceState(emitted.document, parserOptions.maxAttributeDepth).errors.length > 0) {
        return { text: '', errors: [new CanonicalOrderingError('CANONICAL_ORDERING_CONFLICT', 'Canonical output failed Core reference validation', document.span)] };
    }
    return warning === undefined ? { text, errors: [] } : { text, errors: [], warnings: [warning] };
}

function restoreBomOffset(span: Span): Span {
    const shift = (position: Span['start']) => ({
        ...position,
        column: position.column + (position.line === 1 ? 1 : 0),
        offset: position.offset + 1,
    });
    return { start: shift(span.start), end: shift(span.end) };
}

function referenceState(document: Document, maxAttributeDepth: number, eventOrder?: readonly string[]) {
    const emitted = emitEvents(resolvePaths(document, { indexedPaths: true }));
    if (emitted.errors.length > 0) return emitted;
    if (eventOrder === undefined) {
        return { events: emitted.events, errors: validateReferences(emitted.events, { maxAttributeDepth }).errors };
    }

    // Validate reconstructed payloads rather than the stale trees retained on
    // the input, but use the input order before grouping planes and subtrees.
    const eventsByKey = new Map<string, AssignmentEvent>();
    for (const event of emitted.events) {
        eventsByKey.set(nativeEventKey(event.sourcePlane, formatPath(event.path)), event);
    }
    const events: AssignmentEvent[] = [];
    for (const key of eventOrder) {
        const event = eventsByKey.get(key);
        if (!event) break;
        events.push(event);
    }
    if (events.length !== eventOrder.length || events.length !== emitted.events.length) {
        return { events: [], errors: [new CanonicalOrderingError(
            'CANONICAL_ORDERING_CONFLICT', 'Reconstructed event paths differ from the native input', document.span,
        )] };
    }
    return { events, errors: validateReferences(events, { maxAttributeDepth }).errors };
}

// The number of lines in a single prose value can exceed the JS argument limit.
function appendLines(lines: string[], rendered: readonly string[], start = 0): void {
    for (let i = start; i < rendered.length; i++) lines.push(rendered[i]!);
}

export function emitFromObject(
    object: Readonly<Record<string, unknown>>,
    options: EmitObjectOptions = {}
): EmitResult {
    if (options.target !== undefined && options.target !== 'header-prose' && options.target !== 'legacy') {
        throw new TypeError('Unsupported AEON grammar target');
    }
    const includeHeader = options.includeHeader ?? false;
    const sortKeys = options.sortKeys ?? true;
    const errors: EmitError[] = [];
    const lines: string[] = [];

    if (includeHeader) {
        const legacy = options.target === 'legacy';
        const fields = options.header && (legacy || Object.keys(options.header).length) ? options.header : (legacy ? {
            encoding: 'utf-8',
            mode: 'strict',
            profile: 'aeon.gp.profile.v1',
            version: 1,
        } : { version: '1.0' });
        appendLines(lines, renderHeaderFromObject(fields, sortKeys, errors, legacy));
    }

    appendLines(lines, renderObjectBindingsFromObject(object, 0, '$', sortKeys, errors));

    if (errors.length > 0) {
        return { text: '', errors };
    }
    const text = lines.join('\n');
    if (includeHeader && options.target !== 'legacy') {
        const checked = inspectAeon(text, { emitAnnotations: false });
        const error = checked.inspection.diagnostics[0] ?? checked.inspection.claimError;
        if (error) return { text: '', errors: [{
            code: 'UNSUPPORTED_VALUE', path: error.path ?? '$', message: error.code,
        }] };
    }
    return { text, errors: [] };
}

function renderDocument(document: Document, referencePath: ReferenceFormatter = { format: formatReferencePath, referenceSafe: false }): string {
    const lines: string[] = [];
    if (referencePath.revised) {
        if (document.header) {
            lines.push(':aeon = {');
            for (const field of document.header.bindings) appendLines(lines, renderBinding(field, 2, referencePath));
            lines.push('}');
            if (document.bindings.length) lines.push('');
        }
        if (!document.header && !document.bindings.length) return '';
    } else {
        appendLines(lines, renderHeader(document, referencePath));
    }

    const bindings = document.bindings;
    for (const binding of bindings) {
        appendLines(lines, renderBinding(binding, 0, referencePath));
    }
    // Join the terminal newline once, avoiding a second retained string/rope.
    lines.push('');
    return lines.length === 1 ? '\n' : lines.join('\n');
}

function renderHeader(document: Document, referencePath: ReferenceFormatter): string[] {
    const bindings = document.header
        ? document.header.bindings
        : Object.entries(DEFAULT_HEADER)
            .map(([key, value]) => ({
                type: 'Binding' as const,
                key,
                structuralId: null,
                value,
                datatype: null,
                attributes: [],
                span: value.span,
            }))
            .sort((a, b) => compareKeys(a.key, b.key));
    const lines: string[] = [];
    lines.push('aeon:header = {');
    for (const binding of bindings) {
        appendLines(lines, renderBinding(binding, 2, referencePath));
    }
    lines.push('}');
    return lines;
}

function renderBinding(binding: Binding, indent: number, referencePath: ReferenceFormatter): string[] {
    const prefix = ' '.repeat(indent);
    if (binding.value.type === 'NodeLiteral') {
        const lines = renderNodeValue(binding.value, indent, { inlineOnly: true }, referencePath);
        if (lines.length === 1) return [`${prefix}${lines[0]}`];
        return lines;
    }
    const key = `${formatHeadKey(binding.key, binding, referencePath)}${renderStructuralId(binding.structuralId)}${renderAttributes(binding.attributes, referencePath)}${renderType(binding.datatype)}`;

    if (binding.value.type === 'ObjectNode') {
        return renderObjectBinding(prefix, key, binding.value, indent, referencePath);
    }
    if (binding.value.type === 'ListNode') {
        return renderListBinding(prefix, key, binding.value, indent, referencePath);
    }
    if (binding.value.type === 'TupleLiteral') {
        return renderTupleBinding(prefix, key, binding.value, indent, referencePath);
    }
    const valueLines = renderValue(binding.value, indent, { inlineOnly: true }, referencePath);
    valueLines[0] = `${prefix}${key} = ${valueLines[0] ?? ''}`;
    return valueLines;
}

function renderTupleBinding(prefix: string, key: string, tuple: Value, indent: number, referencePath: ReferenceFormatter): string[] {
    const tupleNode = tuple as Extract<Value, { type: 'TupleLiteral' }>;
    const elements = tupleNode.elements;
    const simple = elements.every(isSimpleValue);
    if (simple) {
        const rendered = elements.map((element) => renderValue(element, indent + 1, { inlineOnly: true }, referencePath)[0]).join(', ');
        return [`${prefix}${key} = (${rendered})`];
    }

    const lines: string[] = [];
    lines.push(`${prefix}${key} = (`);
    elements.forEach((element, index) => {
        const itemLines = renderValue(element, indent + 2, { inlineOnly: false }, referencePath);
        if (itemLines.length > 0 && !(itemLines[0] ?? '').startsWith(' '.repeat(indent + 2))) {
            itemLines[0] = `${' '.repeat(indent + 2)}${itemLines[0] ?? ''}`;
        }
        const lastIndex = itemLines.length - 1;
        if (index < elements.length - 1 && lastIndex >= 0) {
            itemLines[lastIndex] = `${itemLines[lastIndex]},`;
        }
        appendLines(lines, itemLines);
    });
    lines.push(`${prefix})`);
    return lines;
}

function renderObjectBinding(prefix: string, key: string, obj: Value, indent: number, referencePath: ReferenceFormatter): string[] {
    const lines: string[] = [];
    lines.push(`${prefix}${key} = {`);
    const objectNode = obj as Extract<Value, { type: 'ObjectNode' }>;
    const sorted = objectNode.bindings;
    for (const binding of sorted) {
        appendLines(lines, renderBinding(binding, indent + 2, referencePath));
    }
    lines.push(`${prefix}}`);
    return lines;
}

function renderListBinding(prefix: string, key: string, list: Value, indent: number, referencePath: ReferenceFormatter): string[] {
    const listNode = list as Extract<Value, { type: 'ListNode' }>;
    const elements = listNode.elements;
    const simple = elements.every(isSimpleValue);
    if (simple) {
        const rendered = elements.map((element) => renderValue(element, indent + 1, { inlineOnly: true }, referencePath)[0]).join(', ');
        return [`${prefix}${key} = [${rendered}]`];
    }

    const lines: string[] = [];
    lines.push(`${prefix}${key} = [`);
    elements.forEach((element, index) => {
        const itemLines = renderValue(element, indent + 2, { inlineOnly: false }, referencePath);
        if (itemLines.length > 0 && !(itemLines[0] ?? '').startsWith(' '.repeat(indent + 2))) {
            itemLines[0] = `${' '.repeat(indent + 2)}${itemLines[0] ?? ''}`;
        }
        const lastIndex = itemLines.length - 1;
        if (index < elements.length - 1 && lastIndex >= 0) {
            itemLines[lastIndex] = `${itemLines[lastIndex]},`;
        }
        appendLines(lines, itemLines);
    });
    lines.push(`${prefix}]`);
    return lines;
}

function renderValue(value: Value, indent: number, opts: { inlineOnly: boolean }, referencePath: ReferenceFormatter): string[] {
    const prefix = ' '.repeat(indent);
    switch (value.type) {
        case 'TypedValue': {
            const rendered = renderValue(value.value, indent, opts, referencePath);
            const head = `${renderStructuralId(value.structuralId)}${renderAttributes(value.attributes, referencePath)}${renderType(value.datatype)}`;
            if (referencePath.referenceSafe && head === '') return rendered;
            if (rendered.length === 0) {
                return [`${head} = `];
            }
            // An attributed container already includes its layout indentation;
            // the enclosing sequence supplies the head's indentation. Keep
            // historical bytes unchanged outside the explicit new contract.
            const first = referencePath.referenceSafe ? (rendered[0] ?? '').trimStart() : (rendered[0] ?? '');
            rendered[0] = `${head} = ${first}`;
            return rendered;
        }
        case 'ProseLiteral':
            return formatTrimticks(value.value, indent);
        case 'StringLiteral':
            return value.trimticks
                ? formatTrimticks(value.value, indent)
                : [formatString(value.value)];
        case 'NumberLiteral':
            return [formatNumber(value.raw)];
        case 'InfinityLiteral':
        case 'NaNLiteral':
            return [value.raw];
        case 'NullLiteral':
            return [formatNullLiteral(value)];
        case 'BooleanLiteral':
            return [formatBoolean(value)];
        case 'ToggleLiteral':
            return [value.value];
        case 'HexLiteral':
            return [`#${value.value.replace(/_/g, '').toLowerCase()}`];
        case 'RadixLiteral':
            return [`%${value.value.replace(/_/g, '')}`];
        case 'EncodingLiteral':
            return [`&${formatEncoding(value.value)}`];
        case 'SeparatorLiteral':
            return [`^${formatSeparator(value.raw)}`];
        case 'SymbolicLiteral':
            return [`|${formatSymbolic(value.value)}|`];
        case 'SansaAddressLiteral':
            return [value.canonical];
        case 'DateLiteral':
        case 'DateTimeLiteral':
        case 'TimeLiteral':
            return [value.value];
        case 'CloneReference':
            return [`~${referencePath.format(value.path)}`];
        case 'PointerReference':
            return [`~>${referencePath.format(value.path)}`];
        case 'ObjectNode': {
            const lines: string[] = [];
            lines.push(`${prefix}{`.trimEnd());
            const sorted = value.bindings;
            for (const binding of sorted) {
                appendLines(lines, renderBinding(binding, indent + 2, referencePath));
            }
            lines.push(`${prefix}}`.trimEnd());
            return lines;
        }
        case 'ListNode': {
            if (opts.inlineOnly && value.elements.every(isSimpleValue)) {
                const rendered = value.elements.map((el) => renderValue(el, indent + 1, { inlineOnly: true }, referencePath)[0]).join(', ');
                return [`[${rendered}]`];
            }
            const lines: string[] = [];
            lines.push(`${prefix}[`.trimEnd());
            value.elements.forEach((element, index) => {
                const itemLines = renderValue(element, indent + 2, { inlineOnly: false }, referencePath);
                if (itemLines.length > 0 && !(itemLines[0] ?? '').startsWith(' '.repeat(indent + 2))) {
                    itemLines[0] = `${' '.repeat(indent + 2)}${itemLines[0] ?? ''}`;
                }
                const lastIndex = itemLines.length - 1;
                if (index < value.elements.length - 1 && lastIndex >= 0) {
                    itemLines[lastIndex] = `${itemLines[lastIndex]},`;
                }
                appendLines(lines, itemLines);
            });
            lines.push(`${prefix}]`.trimEnd());
            return lines;
        }
        case 'TupleLiteral': {
            if (opts.inlineOnly && value.elements.every(isSimpleValue)) {
                const rendered = value.elements.map((el) => renderValue(el, indent + 1, { inlineOnly: true }, referencePath)[0]).join(', ');
                return [`(${rendered})`];
            }
            const lines: string[] = [];
            lines.push(`${prefix}(`.trimEnd());
            value.elements.forEach((element, index) => {
                const itemLines = renderValue(element, indent + 2, { inlineOnly: false }, referencePath);
                if (itemLines.length > 0 && !(itemLines[0] ?? '').startsWith(' '.repeat(indent + 2))) {
                    itemLines[0] = `${' '.repeat(indent + 2)}${itemLines[0] ?? ''}`;
                }
                const lastIndex = itemLines.length - 1;
                if (index < value.elements.length - 1 && lastIndex >= 0) {
                    itemLines[lastIndex] = `${itemLines[lastIndex]},`;
                }
                appendLines(lines, itemLines);
            });
            lines.push(`${prefix})`.trimEnd());
            return lines;
        }
        case 'NodeLiteral':
            return renderNodeValue(value, indent, opts, referencePath);
        default:
            return [''];
    }
}

function renderNodeValue(
    value: Extract<Value, { type: 'NodeLiteral' }>,
    indent: number,
    opts: { inlineOnly: boolean },
    referencePath: ReferenceFormatter
): string[] {
    const prefix = ' '.repeat(indent);
    const head = `<${formatHeadKey(value.tag, value, referencePath, true)}${renderStructuralId(value.structuralId)}${renderAttributes(value.attributes, referencePath)}${renderType(value.datatype)}`;
    const children = value.children;
    const simple = children.every(isSimpleValue);

    if (children.length === 0) {
        return [`${head}>`];
    }

    if (opts.inlineOnly && simple) {
        const rendered = children.map((child) => renderValue(child, indent + 1, { inlineOnly: true }, referencePath)[0]).join(', ');
        return [`${head}(${rendered})>`];
    }

    const lines: string[] = [];
    lines.push(`${prefix}${head}(`.trimEnd());
    children.forEach((child, index) => {
        const itemLines = renderValue(child, indent + 2, { inlineOnly: true }, referencePath);
        if (itemLines.length > 0 && !(itemLines[0] ?? '').startsWith(' '.repeat(indent + 2))) {
            itemLines[0] = `${' '.repeat(indent + 2)}${itemLines[0] ?? ''}`;
        }
        const lastIndex = itemLines.length - 1;
        if (index < children.length - 1 && lastIndex >= 0) {
            itemLines[lastIndex] = `${itemLines[lastIndex]},`;
        }
        appendLines(lines, itemLines);
    });
    lines.push(`${prefix})>`.trimEnd());
    return lines;
}

function renderType(datatype: TypeAnnotation | null): string {
    if (!datatype) return '';
    return formatDatatypeAnnotation(datatype);
}

function renderStructuralId(structuralId: string | null | undefined): string {
    return structuralId ? `\\${structuralId}\\` : '';
}

function renderAttributes(attributes: readonly Attribute[], referencePath: ReferenceFormatter): string {
    if (!attributes || attributes.length === 0) return '';
    const entries = new Map<string, AttributeValue>();
    for (const attr of attributes) {
        for (const [key, value] of attr.entries) {
            entries.set(key, value);
        }
    }
    const sorted = Array.from(entries.entries());
    // Empty heads carry no metadata and native Core does not retain their
    // presence. Normalize them away only for the experimental contract.
    if (referencePath.referenceSafe && sorted.length === 0) return '';
    const rendered = sorted.map(([key, value]) => {
        if (value.value.type === 'NodeLiteral') return renderValueInline(value.value, referencePath);
        const nestedAttributes = renderAttributes(value.attributes, referencePath);
        const type = value.datatype ? renderType(value.datatype) : '';
        const formatted = renderValueInline(value.value, referencePath);
        return `${formatHeadKey(key, value, referencePath)}${renderStructuralId(value.structuralId)}${nestedAttributes}${type} = ${formatted}`;
    });
    return `@{${rendered.join(', ')}}`;
}

function renderValueInline(value: Value, referencePath: ReferenceFormatter): string {
    return renderCompactInlineValue(value, referencePath);
}

function renderCompactInlineValue(value: Value, referencePath: ReferenceFormatter): string {
    switch (value.type) {
        case 'TypedValue': {
            const head = `${renderStructuralId(value.structuralId)}${renderAttributes(value.attributes, referencePath)}${renderType(value.datatype)}`;
            const rendered = renderCompactInlineValue(value.value, referencePath);
            return referencePath.referenceSafe && head === '' ? rendered : `${head} = ${rendered}`;
        }
        case 'ProseLiteral':
            return '>`' + formatTrimtickLine(value.value) + '`';
        case 'StringLiteral':
            return value.trimticks
                ? formatCompactTrimtick(value.value)
                : formatString(value.value);
        case 'NumberLiteral':
            return formatNumber(value.raw);
        case 'InfinityLiteral':
        case 'NaNLiteral':
            return value.raw;
        case 'NullLiteral':
            return formatNullLiteral(value);
        case 'BooleanLiteral':
            return formatBoolean(value);
        case 'ToggleLiteral':
            return value.value;
        case 'HexLiteral':
            return `#${value.value.replace(/_/g, '').toLowerCase()}`;
        case 'RadixLiteral':
            return `%${value.value.replace(/_/g, '')}`;
        case 'EncodingLiteral':
            return `&${formatEncoding(value.value)}`;
        case 'SeparatorLiteral':
            return `^${formatSeparator(value.raw)}`;
        case 'SymbolicLiteral':
            return `|${formatSymbolic(value.value)}|`;
        case 'SansaAddressLiteral':
            return value.canonical;
        case 'DateLiteral':
        case 'DateTimeLiteral':
        case 'TimeLiteral':
            return value.value;
        case 'CloneReference':
            return `~${referencePath.format(value.path)}`;
        case 'PointerReference':
            return `~>${referencePath.format(value.path)}`;
        case 'ObjectNode': {
            const bindings = value.bindings.map((binding) => {
                if (binding.value.type === 'NodeLiteral') return renderCompactInlineValue(binding.value, referencePath);
                const key = `${formatHeadKey(binding.key, binding, referencePath)}${renderStructuralId(binding.structuralId)}${renderAttributes(binding.attributes, referencePath)}${renderType(binding.datatype)}`;
                return `${key} = ${renderCompactInlineValue(binding.value, referencePath)}`;
            });
            return `{ ${bindings.join(', ')} }`;
        }
        case 'ListNode':
            return `[${value.elements.map((element) => renderCompactInlineValue(element, referencePath)).join(', ')}]`;
        case 'TupleLiteral':
            return `(${value.elements.map((element) => renderCompactInlineValue(element, referencePath)).join(', ')})`;
        case 'NodeLiteral': {
            const head = `<${formatHeadKey(value.tag, value, referencePath, true)}${renderStructuralId(value.structuralId)}${renderAttributes(value.attributes, referencePath)}${renderType(value.datatype)}`;
            if (value.children.length === 0) {
                return `${head}>`;
            }
            return `${head}(${value.children.map((child) => renderCompactInlineValue(child, referencePath)).join(', ')})>`;
        }
        default:
            return renderValue(value, 0, { inlineOnly: true }, referencePath)[0] ?? '';
    }
}

function formatEncoding(value: string): string {
    return value;
}

function renderHeaderFromObject(
    header: Readonly<Record<string, string | number | boolean>>,
    sortKeys: boolean,
    errors: EmitError[],
    legacy: boolean,
): string[] {
    const keys = Object.keys(header);
    if (sortKeys) {
        keys.sort(compareKeys);
    }
    const lines: string[] = [];
    lines.push(legacy ? 'aeon:header = {' : ':aeon = {');
    for (const key of keys) {
        const value = header[key];
        const path = legacy ? `$.aeon:header.${key}` : `$.<"aeon">.${key}`;
        let rendered: string | null;
        if (!legacy && key === 'mode' && (value === 'strict' || value === 'custom' || value === 'transport')) {
            rendered = `|${value}|`;
        } else if (!legacy && key === 'version' && typeof value === 'string' && /^[0-9]+(?:\.[0-9]+)*$/.test(value)) {
            rendered = '^' + value;
        } else {
            rendered = renderScalarFromObject(value, path, errors);
        }
        if (rendered === null) {
            continue;
        }
        lines.push(`  ${formatBindingKey(key)} = ${rendered}`);
    }
    lines.push('}');
    return lines;
}

function renderObjectBindingsFromObject(
    object: Readonly<Record<string, unknown>>,
    indent: number,
    path: string,
    sortKeys: boolean,
    errors: EmitError[]
): string[] {
    const keys = Object.keys(object);
    if (sortKeys) {
        keys.sort(compareKeys);
    }
    const lines: string[] = [];
    for (const key of keys) {
        const value = object[key];
        if (value === undefined) {
            errors.push({
                code: 'UNSUPPORTED_VALUE',
                path: `${path}.${key}`,
                message: `Unsupported value type for key "${key}": undefined`,
            });
            continue;
        }
        const rendered = renderObjectValue(value, indent, `${path}.${key}`, sortKeys, errors);
        if (rendered === null) {
            continue;
        }
        const prefix = ' '.repeat(indent);
        if (rendered.length === 1) {
            lines.push(`${prefix}${formatBindingKey(key)} = ${rendered[0] ?? ''}`);
            continue;
        }
        lines.push(`${prefix}${formatBindingKey(key)} = ${rendered[0] ?? ''}`);
        appendLines(lines, rendered, 1);
    }
    return lines;
}

function renderObjectValue(
    value: unknown,
    indent: number,
    path: string,
    sortKeys: boolean,
    errors: EmitError[]
): string[] | null {
    const scalar = renderScalarFromObject(value, path, errors);
    if (scalar !== null) {
        return [scalar];
    }

    if (Array.isArray(value)) {
        if (value.every((item) => isScalarObjectValue(item))) {
            const renderedItems: string[] = [];
            for (let i = 0; i < value.length; i++) {
                const rendered = renderScalarFromObject(value[i], `${path}[${i}]`, errors);
                if (rendered === null) {
                    return null;
                }
                renderedItems.push(rendered);
            }
            return [`[${renderedItems.join(', ')}]`];
        }

        const prefix = ' '.repeat(indent);
        const lines: string[] = [];
        lines.push('[');
        for (let i = 0; i < value.length; i++) {
            const itemLines = renderObjectValue(value[i], indent + 2, `${path}[${i}]`, sortKeys, errors);
            if (itemLines === null) {
                return null;
            }
            if (itemLines.length === 1) {
                const suffix = i < value.length - 1 ? ',' : '';
                lines.push(`${' '.repeat(indent + 2)}${itemLines[0] ?? ''}${suffix}`);
                continue;
            }
            lines.push(`${' '.repeat(indent + 2)}${itemLines[0] ?? ''}`);
            for (let j = 1; j < itemLines.length; j++) {
                lines.push(itemLines[j] ?? '');
            }
            if (i < value.length - 1) {
                const idx = lines.length - 1;
                lines[idx] = `${lines[idx] ?? ''},`;
            }
        }
        lines.push(`${prefix}]`);
        return lines;
    }

    if (isPlainObject(value)) {
        const keys = Object.keys(value);
        if (sortKeys) {
            keys.sort(compareKeys);
        }
        const prefix = ' '.repeat(indent);
        const lines: string[] = [];
        lines.push('{');
        for (const key of keys) {
            const child = value[key];
            if (child === undefined) {
                errors.push({
                    code: 'UNSUPPORTED_VALUE',
                    path: `${path}.${key}`,
                    message: `Unsupported value type for key "${key}": undefined`,
                });
                return null;
            }
            const childLines = renderObjectValue(child, indent + 2, `${path}.${key}`, sortKeys, errors);
            if (childLines === null) {
                return null;
            }
            const entryPrefix = `${' '.repeat(indent + 2)}${formatBindingKey(key)} = `;
            if (childLines.length === 1) {
                lines.push(`${entryPrefix}${childLines[0] ?? ''}`);
                continue;
            }
            lines.push(`${entryPrefix}${childLines[0] ?? ''}`);
            appendLines(lines, childLines, 1);
        }
        lines.push(`${prefix}}`);
        return lines;
    }

    return null;
}

function renderScalarFromObject(value: unknown, path: string, errors: EmitError[]): string | null {
    if (typeof value === 'string') {
        return formatString(value);
    }
    if (typeof value === 'boolean') {
        return value ? 'true' : 'false';
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            errors.push({
                code: 'INVALID_NUMBER',
                path,
                message: `Invalid number at ${path}: only finite numbers can be emitted to AEON`,
            });
            return null;
        }
        return formatNumber(String(value));
    }
    if (value === null) {
        errors.push({
            code: 'UNSUPPORTED_VALUE',
            path,
            message: `Unsupported value type at ${path}: null`,
        });
        return null;
    }
    return null;
}

function formatBindingKey(key: string): string {
    return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) ? key : formatString(key);
}

function formatHeadKey(key: string, head: Pick<Binding, 'structuralId' | 'attributes' | 'datatype'>, contract: ReferenceFormatter, isNodeTag = false): string {
    // `aeon:` is lexed as a namespace token, not a key followed by a type.
    // Only emitted head components can separate it; empty attributes vanish.
    const hasAttributes = head.attributes.some(attribute => attribute.entries.size > 0);
    return !contract.revised && (contract.referenceSafe || isNodeTag) && key === 'aeon' && head.datatype !== null && !head.structuralId && !hasAttributes
        ? formatString(key) : formatBindingKey(key);
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function isScalarObjectValue(value: unknown): boolean {
    return typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number';
}

function formatString(value: string): string {
    let out = '';
    for (let i = 0; i < value.length; i++) {
        const ch = value[i]!;
        switch (ch) {
            case '"':
                out += '\\"';
                break;
            case '\\':
                out += '\\\\';
                break;
            case '\n':
                out += '\\n';
                break;
            case '\r':
                out += '\\r';
                break;
            case '\t':
                out += '\\t';
                break;
            default: {
                const code = ch.charCodeAt(0);
                if (code < 0x20) {
                    out += `\\u${code.toString(16).padStart(4, '0')}`;
                } else {
                    out += ch;
                }
                break;
            }
        }
    }
    return `"${out}"`;
}

function formatTrimticks(value: string, indent: number): string[] {
    if (!value.includes('\n')) {
        return [formatCompactTrimtick(value)];
    }
    const nonblank = value.split('\n').filter((line) => line.length > 0);
    if (nonblank.length > 0 && nonblank.every((line) => line.startsWith(' '))) {
        return [formatCompactTrimtick(value)];
    }
    const prefix = ' '.repeat(indent);
    const bodyPrefix = ' '.repeat(indent + 2);
    return [
        '>`',
        ...value.split('\n').map((line) => `${bodyPrefix}${formatTrimtickLine(line)}`),
        `${prefix}\``,
    ];
}

function formatCompactTrimtick(value: string): string {
    if (!value.includes('\n')) {
        return `>\`${formatTrimtickLine(value)}\``;
    }
    const firstNonblank = value.split('\n').find((line) => line.length > 0) ?? '';
    const gutter = firstNonblank.startsWith(' ') ? '\t' : ' ';
    let protectedValue = value
        .split('\n')
        .map((line) => line.length === 0 ? '' : `${gutter}${line}`)
        .join('\n');
    if (value.startsWith('\n')) protectedValue = `\n${protectedValue}`;
    return `>\`${formatTrimtickLine(protectedValue)}\``;
}

function formatTrimtickLine(value: string): string {
    let out = '';
    for (const ch of value) {
        switch (ch) {
            case '\\': out += '\\\\'; break;
            case '`': out += '\\`'; break;
            case '\n': out += '\\n'; break;
            case '\r': out += '\\r'; break;
            case '\t': out += '\\t'; break;
            default: {
                const code = ch.codePointAt(0)!;
                out += code < 0x20 ? `\\u${code.toString(16).padStart(4, '0')}` : ch;
                break;
            }
        }
    }
    return out;
}

function formatBoolean(value: Extract<Value, { type: 'BooleanLiteral' }>): string {
    return value.raw?.toLowerCase() === 'true' || value.raw?.toLowerCase() === 'false'
        ? value.raw.toLowerCase()
        : value.value ? 'true' : 'false';
}

function formatNullLiteral(value: Extract<Value, { type: 'NullLiteral' }>): string {
    return value.mode === 'reserved' ? `!${value.value}` : `!${formatString(value.value)}`;
}

function formatNumber(raw: string): string {
    return normalizeNumberLiteral(raw);
}

function formatSeparator(raw: string): string {
    return raw.startsWith('^') ? raw.slice(1) : raw;
}

function formatSymbolic(value: string): string {
    let out = '';
    for (const ch of value) {
        switch (ch) {
            case '|': out += '\\|'; break;
            case '\\': out += '\\\\'; break;
            case '\n': out += '\\n'; break;
            case '\r': out += '\\r'; break;
            case '\t': out += '\\t'; break;
            default: {
                const code = ch.charCodeAt(0);
                out += code < 0x20 ? `\\u${code.toString(16).padStart(4, '0')}` : ch;
            }
        }
    }
    return out;
}

function isSimpleValue(value: Value): boolean {
    if (value.type === 'ProseLiteral') return !value.value.includes('\n');
    if (value.type === 'StringLiteral' && value.trimticks && value.value.includes('\n')) {
        return false;
    }
    if (value.type === 'TypedValue') {
        return isSimpleValue(value.value);
    }
    switch (value.type) {
        case 'StringLiteral':
        case 'NumberLiteral':
        case 'InfinityLiteral':
        case 'NaNLiteral':
        case 'NullLiteral':
        case 'BooleanLiteral':
        case 'ToggleLiteral':
        case 'HexLiteral':
        case 'RadixLiteral':
        case 'EncodingLiteral':
        case 'SeparatorLiteral':
        case 'SymbolicLiteral':
        case 'SansaAddressLiteral':
        case 'DateLiteral':
        case 'DateTimeLiteral':
        case 'TimeLiteral':
        case 'CloneReference':
        case 'PointerReference':
            return true;
        default:
            return false;
    }
}

export type { DocumentOutput, OutputDiagnostic, OutputOptions } from './output.js';

function renderRevised(document: Document): string {
    return renderDocument(document, { ...referenceSafeFormatter, revised: true });
}

/** Header and prose revision. Empty success and failure have disjoint result shapes. */
export function canonicalizeHeaderProse(input: string | Uint8Array, options: OutputOptions = {}): DocumentOutput {
    return output(input, options, false, renderRevised);
}

/** GP input after validating the original document, including any declared mode. */
export function gpCoveredBytes(input: string | Uint8Array, options: OutputOptions = {}): DocumentOutput {
    return output(input, options, true, renderRevised);
}

const spellings = {
    quote: formatString,
    symbol: formatSymbolic,
    prose: (value: string) => '>`' + formatTrimtickLine(value) + '`',
};

/** Reconstruct complete, unambiguous document events. No source spans are invented. */
export function reconstructHeaderProse(events: readonly PortableAesCompatibilityEvent[], options: OutputOptions = {}): DocumentOutput {
    return reconstruct(events, options, spellings, canonicalizeHeaderProse);
}

/** Check the GP envelope in authored order, before canonical ordering can change its placement. */
export function gpCoveredStream(stream: AesStream, options: OutputOptions = {}): DocumentOutput {
    if (!stream || !Array.isArray(stream.events) || !stream.context
        || Object.keys(stream).some(key => key !== 'events' && key !== 'context')
        || Object.keys(stream.context).some(key => key !== 'profile' && key !== 'projection')
        || stream.context.projection !== AEON_DOCUMENT_PROJECTION
        || (stream.context.profile !== undefined && stream.context.profile !== COMPLETE_AES_PROFILE)) {
        return failure('aes', 'INCOMPLETE_DOCUMENT');
    }
    return reconstruct(stream.events, options, spellings, gpCoveredBytes);
}
