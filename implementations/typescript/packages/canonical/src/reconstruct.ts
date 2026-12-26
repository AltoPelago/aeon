import { adaptTypeScriptAssignmentEventsToPortableAes, formatDatatypeDescriptor, parseAesPath, validateAesEvents,
    type PortableAesCompatibilityEvent as Event, type AesSegment } from '@altopelago/aeon-aes';
import { inspectAeon } from '@altopelago/aeon-core';
import { failure, type DocumentOutput, type OutputOptions } from './output.js';

interface Node {
    event: Event;
    segment: AesSegment;
    attributes: Node[];
    children: Node[];
}

interface Spellings {
    quote: (value: string) => string;
    symbol: (value: string) => string;
    prose: (value: string) => string;
}

// Build ordinary expanded syntax only after validating established payloads.
// The resulting document must project back to exactly the same semantic records.
function render(node: Node, format: Spellings): string {
    const { event, segment, attributes, children } = node;
    const name = segment.type === 'index' ? '' : format.quote(segment.value);
    const identity = event.identity === undefined ? '' : '\\' + event.identity + '\\';
    const join = (items: Node[]) => items.map(item => render(item, format)).join(', ');
    const metadata = attributes.length ? '@{' + join(attributes) + '}' : '';
    const datatype = event.datatype === undefined ? '' : ':' + formatDatatypeDescriptor({
        datatype: event.datatype, generics: event.generics!, clarifiers: event.clarifiers!,
    });
    const suffix = identity + metadata + datatype;
    if (event.kind === 'NodeLiteral') {
        return '<' + format.quote(event.tag!) + suffix + (children.length ? '(' + join(children) + ')' : '') + '>';
    }
    const head = name + suffix;
    const value = event.value!;
    function payload(): string {
        switch (event.kind) {
            case 'ObjectNode': return '{' + join(children) + '}';
            case 'ListNode': return '[' + join(children) + ']';
            case 'TupleLiteral': return '(' + join(children) + ')';
            case 'ProseLiteral': return format.prose(value);
            case 'StringLiteral': return format.quote(value);
            case 'SymbolicLiteral': return '|' + format.symbol(value) + '|';
            case 'SeparatorLiteral': return '^' + value;
            case 'HexLiteral': return '#' + value;
            case 'RadixLiteral': return '%' + value;
            case 'EncodingLiteral': return '&' + value;
            case 'PointerReference': return '~>' + value.slice(2);
            case 'CloneReference': return '~' + value.slice(2);
            case 'NullLiteral':
                // Core forbids a quoted reason from colliding with a sentinel.
                return '!' + (['none', 'notSet', 'notApplicable', 'tombstone'].includes(value)
                    ? value : format.quote(value));
            default: return value;
        }
    }
    return (head ? head + ' = ' : '') + payload();
}

function address(event: Event): string {
    return event.header === undefined ? event.path! : 'header:' + event.header;
}

function equivalent(left: Event, right: Event): boolean {
    const descriptor = (event: Event) => event.datatype === undefined ? null : formatDatatypeDescriptor({
        datatype: event.datatype, generics: event.generics!, clarifiers: event.clarifiers!,
    });
    return left.kind === right.kind && left.tag === right.tag && left.value === right.value
        && left.identity === right.identity && descriptor(left) === descriptor(right);
}

export function reconstruct(events: readonly Event[], options: OutputOptions, format: Spellings,
    emit: (source: string, options: OutputOptions) => DocumentOutput): DocumentOutput {
    const diagnostic = validateAesEvents(events).diagnostics[0];
    if (diagnostic) return failure('aes', diagnostic.code, diagnostic.path ?? null);
    const roots: Node[] = [];
    const fields: Node[] = [];
    const nodes = new Map<string, Node>();
    const invalid = () => failure('canonical', 'CANONICAL_INVALID_AES');
    try {
        for (const event of events) {
            const { prefixes, segments } = parseAesPath(event.header ?? event.path!);
            const segment = segments.at(-1)!;
            const node: Node = { event, segment, attributes: [], children: [] };
            if (segments.length === 1) {
                if (segment.type !== 'member') return invalid();
                (event.header === undefined ? roots : fields).push(node);
            } else {
                const parent = nodes.get((event.header === undefined ? '' : 'header:') + prefixes.at(-2)!);
                if (!parent) return invalid();
                if (segment.type === 'index' && segment.value !== parent.children.length) return invalid();
                (segment.type === 'attribute' ? parent.attributes : parent.children).push(node);
            }
            nodes.set(address(event), node);
        }
        const list = (items: Node[]) => items.map(item => render(item, format)).join('\n');
        const source = (fields.length ? ':aeon = {\n' + list(fields) + '\n}\n' : '') + list(roots);
        const compiled = inspectAeon(source, options);
        if (!compiled.errors.length) {
            const projected = adaptTypeScriptAssignmentEventsToPortableAes(compiled.events, {
                includeHeaders: true, headerMapping: 'revised',
            }).events;
            if (projected.length !== events.length || projected.some((event, index) => {
                const node = nodes.get(address(event));
                return !node || node.event !== events[index] || !equivalent(node.event, event);
            })) return invalid();
        }
        const out = emit(source, options);
        const warnings = out.warnings.map(warning => ({ ...warning, span: null }));
        return out.ok ? { ...out, warnings } : { ...out, warnings, error: { ...out.error, span: null } };
    } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError) return invalid();
        throw error;
    }
}
