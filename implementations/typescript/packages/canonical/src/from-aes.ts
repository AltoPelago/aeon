import { formatPath, type AssignmentEvent, type AttributeEntry } from '@altopelago/aeon-aes';
import { tokenize, type Span } from '@altopelago/aeon-lexer';
import { parse, type AttributeValue, type Binding, type Document, type Header, type ParserOptions, type TypeAnnotation, type Value } from '@altopelago/aeon-parser';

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
    readonly children: EventNode[];
}

type Metadata = Pick<AttributeEntry, 'structuralId' | 'datatype' | 'annotations'>;
type Head = Pick<Binding, 'structuralId' | 'datatype' | 'attributes'>;
type ReadDatatype = (datatype: string, span: Span, path: string) => TypeAnnotation;

const emptyHead: Head = { structuralId: null, datatype: null, attributes: [] };

export function documentFromAes(input: CanonicalAesInput, options: ParserOptions, fallbackSpan: Span): Document {
    const body: EventNode[] = [];
    const header: EventNode[] = [];
    const nodes = new Map<string, EventNode>();
    for (const event of input.events) {
        const { segments } = event.path;
        const segment = segments.at(-1);
        const path = formatPath(event.path);
        if (segments[0]?.type !== 'root' || segment === undefined || segment.type === 'root'
            || segments.slice(1).some(part => part.type === 'root')) {
            throw new CanonicalAesError(path, event.span, 'Expected an assignment path');
        }
        const key = segment.type === 'member' ? segment.key : String(segment.index);
        if (event.key !== key) throw new CanonicalAesError(path, event.span, 'Assignment key differs from its path');

        const plane = event.sourcePlane ?? 'body';
        const address = `${plane}:${path}`;
        if (nodes.has(address)) throw new CanonicalAesError(path, event.span, 'Duplicate assignment');
        const node: EventNode = { event, path, children: [] };
        if (segments.length === 2) {
            if (segment.type !== 'member' || (plane === 'header' && !key.startsWith('aeon:'))) {
                throw new CanonicalAesError(path, event.span, 'Invalid top-level assignment');
            }
            (plane === 'header' ? header : body).push(node);
        } else {
            const parentPath = formatPath({ segments: segments.slice(0, -1) });
            const parent = nodes.get(`${plane}:${parentPath}`);
            if (!parent) throw new CanonicalAesError(path, event.span, 'Missing preceding parent assignment');
            const kind = parent.event.value.type;
            const isMember = kind === 'ObjectNode' && segment.type === 'member';
            const isSequence = kind === 'NodeLiteral' || kind === 'ListNode' || kind === 'TupleLiteral';
            const isNextElement = isSequence && segment.type === 'index' && segment.index === parent.children.length;
            if (!isMember && !isNextElement) {
                throw new CanonicalAesError(path, event.span, 'Expected an object member or the next indexed child');
            }
            parent.children.push(node);
        }
        nodes.set(address, node);
    }

    const readDatatype = datatypeReader(options);
    const headerBindings = header.map(node => readBinding(node, node.event.key.slice('aeon:'.length), readDatatype));
    const span = input.header?.span ?? input.events[0]?.span ?? fallbackSpan;
    return {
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
        bindings: body.map(node => readBinding(node, node.event.key, readDatatype)),
        envelope: null,
    };
}

function readBinding(node: EventNode, key: string, readDatatype: ReadDatatype): Binding {
    const { event, path } = node;
    const value = readEventValue(node, readDatatype);
    if (value.type === 'NodeLiteral' && value.tag !== key) {
        throw new CanonicalAesError(path, event.span, 'Node tag differs from its member key');
    }
    const head = value.type === 'NodeLiteral' ? emptyHead : readHead(event, event.span, path, readDatatype);
    return { type: 'Binding', key, ...head, value, span: event.span };
}

function readEventValue(node: EventNode, readDatatype: ReadDatatype): Value {
    const { event, path, children } = node;
    const { value } = event;
    // Native container events also carry their original AST children. The indexed
    // events are authoritative here so edits cannot be hidden by a stale parent.
    switch (value.type) {
        case 'ObjectNode':
            return { ...value, bindings: children.map(child => readBinding(child, child.event.key, readDatatype)) };
        case 'ListNode':
        case 'TupleLiteral':
            return { ...value, elements: children.map(child => readElement(child, readDatatype)) };
        case 'NodeLiteral':
            return {
                ...value,
                ...readHead(event, event.span, path, readDatatype),
                children: children.map(child => readElement(child, readDatatype)),
            };
        case 'TypedValue':
            throw new CanonicalAesError(path, event.span, 'Expected anonymous head metadata on the assignment event');
        default:
            return value;
    }
}

function readElement(node: EventNode, readDatatype: ReadDatatype): Value {
    const { event, path } = node;
    const value = readEventValue(node, readDatatype);
    if (value.type === 'NodeLiteral' || (event.structuralId == null && event.datatype === undefined && event.annotations === undefined)) {
        return value;
    }
    return { type: 'TypedValue', ...readHead(event, event.span, path, readDatatype), value, span: event.span };
}

function readHead(source: Metadata, span: Span, path: string, readDatatype: ReadDatatype): Head {
    const structuralId = source.structuralId ?? null;
    const datatype = source.datatype === undefined ? null : readDatatype(source.datatype, span, path);
    if (source.annotations === undefined) return { ...emptyHead, structuralId, datatype };

    const entries = new Map<string, AttributeValue>();
    for (const [key, entry] of source.annotations) {
        const entrySpan = entry.span ?? entry.value.span;
        const head = readHead(entry, entrySpan, path, readDatatype);
        const value = entry.value;
        // Native attributes live on their owner rather than in the flat event list.
        if (value.type === 'NodeLiteral') {
            if (value.tag !== key) throw new CanonicalAesError(path, entrySpan, 'Attribute node tag differs from its key');
            entries.set(key, { ...emptyHead, value: { ...value, ...head }, span: entrySpan });
        } else {
            entries.set(key, { ...head, value, span: entrySpan });
        }
    }
    return { structuralId, datatype, attributes: [{ type: 'Attribute', entries, span }] };
}

function datatypeReader(options: ParserOptions): ReadDatatype {
    const cache = new Map<string, TypeAnnotation>();
    return (datatype, span, path) => {
        const cached = cache.get(datatype);
        if (cached) return { ...cached, span };

        // Native head metadata stores the descriptor as text. Reuse the AEON
        // grammar, including exact numeric clarifiers, to recover its annotation.
        const prefix = 'value:';
        const lexed = tokenize(`${prefix}${datatype} = 0`);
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
