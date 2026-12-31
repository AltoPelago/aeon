import { createHeaderRootPath, formatPath, type AssignmentEvent, type AttributeEntry } from '@altopelago/aeon-aes';
import { tokenize, type Span } from '@altopelago/aeon-lexer';
import { AttributeDepthExceededError, NestingDepthExceededError, isValidProse, parse, ParserError, type Attribute, type AttributeValue, type Binding, type Document, type Header, type ParserOptions, type TypeAnnotation, type Value } from '@altopelago/aeon-parser';

export interface CanonicalAesInput {
    readonly events: readonly AssignmentEvent[];
    /** A retained header also records its presence when it has no assignment events. */
    readonly header?: Pick<Header, 'span'>;
}

export class CanonicalAesError extends Error {
    readonly code = 'CANONICAL_INVALID_AES';

    constructor(readonly path: string, readonly span: Span, reason: string) {
        super(`${reason} at ${path}`);
        this.name = 'CanonicalAesError';
    }
}

interface EventNode {
    readonly event: AssignmentEvent;
    readonly path: string;
    readonly parentValueDepth: number;
    readonly children: EventNode[];
}

type Metadata = Pick<AttributeEntry, 'structuralId' | 'datatype' | 'annotations'>;
type Head = Pick<Binding, 'structuralId' | 'datatype' | 'attributes'>;
type ReadDatatype = (datatype: string, span: Span, path: string) => TypeAnnotation;

type DepthLimits = Required<Pick<ParserOptions, 'maxAttributeDepth' | 'maxValueNestingDepth'>> & Pick<ParserOptions, 'target'>;
type ReadContext = DepthLimits & { readonly readDatatype: ReadDatatype };

const emptyHead: Head = { structuralId: null, datatype: null, attributes: [] };

export function nativeEventKey(plane: AssignmentEvent['sourcePlane'], path: string): string {
    return `${plane ?? 'body'}:${path}`;
}

export function documentFromAes(
    input: CanonicalAesInput, options: ParserOptions & DepthLimits, fallbackSpan: Span,
): { document: Document; eventOrder: readonly string[] } {
    const body: EventNode[] = [];
    const header: EventNode[] = [];
    const nodes = new Map<string, EventNode>();
    const eventOrder: string[] = [];
    for (const event of input.events) {
        const { segments } = event.path;
        const segment = segments.at(-1);
        const path = formatPath(event.path);
        if (segments[0]?.type !== 'root' || segment === undefined || segment.type === 'root' || segment.type === 'header'
            || segments.slice(1).some((part, index) => part.type === 'root' || (part.type === 'header' && index !== 0))) {
            throw new CanonicalAesError(path, event.span, 'Expected an assignment path');
        }
        const key = segment.type === 'member' ? segment.key : String(segment.index);
        if (event.key !== key) throw new CanonicalAesError(path, event.span, 'Assignment key differs from its path');

        const headerPath = segments[1]?.type === 'header';
        const plane = event.sourcePlane ?? (headerPath ? 'header' : 'body');
        if (headerPath && plane !== 'header') {
            throw new CanonicalAesError(path, event.span, 'Header path requires a header assignment');
        }
        const address = nativeEventKey(plane, path);
        if (nodes.has(address)) throw new CanonicalAesError(path, event.span, 'Duplicate assignment');
        let siblings: EventNode[];
        let parentValueDepth = 0;
        if (segments.length === (headerPath ? 3 : 2)) {
            if (segment.type !== 'member' || (plane === 'header' && !headerPath && !key.startsWith('aeon:'))) {
                throw new CanonicalAesError(path, event.span, 'Invalid top-level assignment');
            }
            siblings = plane === 'header' ? header : body;
        } else {
            const parentPath = formatPath({ segments: segments.slice(0, -1) });
            const parent = nodes.get(nativeEventKey(plane, parentPath));
            if (!parent) throw new CanonicalAesError(path, event.span, 'Missing preceding parent assignment');
            const kind = parent.event.value.type;
            const isMember = kind === 'ObjectNode' && segment.type === 'member';
            const isSequence = kind === 'NodeLiteral' || kind === 'ListNode' || kind === 'TupleLiteral';
            const isNextElement = isSequence && segment.type === 'index' && segment.index === parent.children.length;
            if (!isMember && !isNextElement) {
                throw new CanonicalAesError(path, event.span, 'Expected an object member or the next indexed child');
            }
            parentValueDepth = parent.parentValueDepth + 1;
            siblings = parent.children;
        }
        // A rejected container has no need for indexed descendants or AST reconstruction.
        checkedValueDepth(event.value, parentValueDepth, options);
        const node: EventNode = { event, path, parentValueDepth, children: [] };
        siblings.push(node);
        nodes.set(address, node);
        const field = segments[1];
        const normalized = plane === 'header' && !headerPath && field?.type === 'member'
            ? formatPath({ segments: [...createHeaderRootPath().segments,
                { type: 'member', key: field.key.slice('aeon:'.length) }, ...segments.slice(2)] })
            : path;
        eventOrder.push(nativeEventKey(plane, normalized));
    }

    const context: ReadContext = { ...options, readDatatype: datatypeReader(options) };
    const headerBindings = header.map(node => readBinding(node,
        node.event.path.segments[1]?.type === 'header' ? node.event.key : node.event.key.slice('aeon:'.length), context));
    const span = input.header?.span ?? input.events[0]?.span ?? fallbackSpan;
    const document: Document = {
        type: 'Document',
        span,
        header: input.header || header.length > 0 ? {
            type: 'Header',
            span,
            form: 'structured',
            hasStructured: true,
            hasShorthand: false,
            bindings: headerBindings,
            fields: new Map(headerBindings.map(binding => [binding.key, binding.value])),
        } : null,
        bindings: body.map(node => readBinding(node, node.event.key, context)),
        envelope: null,
    };
    return { document, eventOrder };
}

function readBinding(node: EventNode, key: string, context: ReadContext): Binding {
    const { event, path, parentValueDepth } = node;
    const head = event.value.type === 'NodeLiteral' ? emptyHead
        : readHead(event, event.span, path, context, parentValueDepth);
    const value = readEventValue(node, context);
    if (value.type === 'NodeLiteral' && value.tag !== key) {
        throw new CanonicalAesError(path, event.span, 'Node tag differs from its member key');
    }
    return { type: 'Binding', key, ...head, value, span: event.span };
}

function readEventValue(node: EventNode, context: ReadContext): Value {
    const { event, path, children, parentValueDepth } = node;
    const { value } = event;
    if (value.type === 'TypedValue') {
        throw new CanonicalAesError(path, event.span, 'Expected anonymous head metadata on the assignment event');
    }
    if ('attributes' in value && value.type !== 'NodeLiteral') {
        checkEmbeddedAttributes(value.attributes, parentValueDepth + 1, 1, context);
    }
    // Native container events also carry their original AST children. The indexed
    // events are authoritative here so edits cannot be hidden by a stale parent.
    switch (value.type) {
        case 'ObjectNode':
            return { ...value, bindings: children.map(child => readBinding(child, child.event.key, context)) };
        case 'ListNode':
        case 'TupleLiteral':
            return { ...value, elements: children.map(child => readElement(child, context)) };
        case 'NodeLiteral':
            return {
                ...value,
                ...readHead(event, event.span, path, context, parentValueDepth + 1),
                children: children.map(child => readElement(child, context)),
            };
        default:
            return value;
    }
}

function readElement(node: EventNode, context: ReadContext): Value {
    const { event, path, parentValueDepth } = node;
    if (event.value.type === 'NodeLiteral'
        || (event.structuralId == null && event.datatype === undefined && event.annotations === undefined)) {
        return readEventValue(node, context);
    }
    const head = readHead(event, event.span, path, context, parentValueDepth);
    return { type: 'TypedValue', ...head, value: readEventValue(node, context), span: event.span };
}

function readHead(
    source: Metadata, span: Span, path: string, context: ReadContext, valueDepth: number, attributeDepth = 1,
): Head {
    const structuralId = source.structuralId ?? null;
    const datatype = source.datatype === undefined ? null : context.readDatatype(source.datatype, span, path);
    if (source.annotations === undefined || source.annotations.size === 0) return { ...emptyHead, structuralId, datatype };
    checkAttributeDepth(attributeDepth, span, context);

    const entries = new Map<string, AttributeValue>();
    for (const [key, entry] of source.annotations) {
        const value = entry.value;
        const entrySpan = entry.span ?? value.span;
        // Native attributes live on their owner rather than in the flat event list.
        // Direct node attributes use their node head within the enclosing value depth.
        if (value.type === 'NodeLiteral') {
            if (value.tag !== key) throw new CanonicalAesError(path, entrySpan, 'Attribute node tag differs from its key');
            const depth = checkedValueDepth(value, valueDepth, context);
            const head = readHead(entry, entrySpan, path, context, depth, attributeDepth + 1);
            for (const child of value.children) checkEmbeddedValue(child, depth, context);
            entries.set(key, { ...emptyHead, value: { ...value, ...head }, span: entrySpan });
        } else {
            const head = readHead(entry, entrySpan, path, context, valueDepth, attributeDepth + 1);
            checkEmbeddedValue(value, valueDepth, context);
            entries.set(key, { ...head, value, span: entrySpan });
        }
    }
    return { structuralId, datatype, attributes: [{ type: 'Attribute', entries, span }] };
}

function checkedValueDepth(value: Value, parentDepth: number, limits: DepthLimits): number {
    // Reject edits that would change literal kind or payload when read back.
    if ((value.type === 'ProseLiteral' && (!limits.target || !isValidProse(value.value)))
        || (value.type === 'StringLiteral' && value.trimticks && limits.target)) {
        throw new ParserError('Invalid native prose value for this grammar', value.span, 'CANONICAL_INVALID_AES');
    }
    switch (value.type) {
        case 'ObjectNode':
        case 'ListNode':
        case 'TupleLiteral':
        case 'NodeLiteral': {
            const depth = parentDepth + 1;
            if (depth > limits.maxValueNestingDepth) {
                throw new NestingDepthExceededError(depth, limits.maxValueNestingDepth, value.span);
            }
            return depth;
        }
        default:
            return parentDepth;
    }
}

function checkAttributeDepth(depth: number, span: Span, limits: DepthLimits): void {
    if (depth > limits.maxAttributeDepth) {
        throw new AttributeDepthExceededError(depth, limits.maxAttributeDepth, span);
    }
}

// Annotation payload children remain in the AST. Value containers add one level;
// each ordinary binding or anonymous head starts a new attribute depth.
function checkEmbeddedValue(value: Value, parentDepth: number, limits: DepthLimits, nodeAttributeDepth = 1): void {
    const depth = checkedValueDepth(value, parentDepth, limits);
    if ('attributes' in value) {
        checkEmbeddedAttributes(value.attributes, depth, nodeAttributeDepth, limits);
    }
    switch (value.type) {
        case 'TypedValue':
            checkEmbeddedValue(value.value, depth, limits);
            break;
        case 'ObjectNode':
            for (const binding of value.bindings) {
                checkEmbeddedAttributes(binding.attributes, depth, 1, limits);
                checkEmbeddedValue(binding.value, depth, limits);
            }
            break;
        case 'ListNode':
        case 'TupleLiteral':
            for (const child of value.elements) checkEmbeddedValue(child, depth, limits);
            break;
        case 'NodeLiteral':
            for (const child of value.children) checkEmbeddedValue(child, depth, limits);
            break;
    }
}

function checkEmbeddedAttributes(attributes: readonly Attribute[], valueDepth: number, depth: number, limits: DepthLimits): void {
    for (const attribute of attributes) {
        checkAttributeDepth(depth, attribute.span, limits);
        for (const entry of attribute.entries.values()) {
            checkEmbeddedAttributes(entry.attributes, valueDepth, depth + 1, limits);
            checkEmbeddedValue(entry.value, valueDepth, limits, depth + 1);
        }
    }
}

function datatypeReader(options: ParserOptions): ReadDatatype {
    const cache = new Map<string, TypeAnnotation>();
    return (datatype, span, path) => {
        const cached = cache.get(datatype);
        if (cached) return { ...cached, span };

        // Native head metadata stores the descriptor as text. Reuse the AEON
        // grammar, including exact numeric clarifiers, to recover its annotation.
        const prefix = 'value:';
        const lexed = tokenize(`${prefix}${datatype} = 0`, options.target ? { target: options.target } : {});
        const parsed = parse(lexed.tokens, options);
        const annotation = parsed.document?.bindings[0]?.datatype;
        if (lexed.errors.length || parsed.errors.length || !annotation
            || annotation.span.start.offset !== prefix.length
            || annotation.span.end.offset !== prefix.length + datatype.length) {
            throw new CanonicalAesError(path, span, 'Invalid datatype descriptor');
        }
        cache.set(datatype, annotation);
        return { ...annotation, span };
    };
}
