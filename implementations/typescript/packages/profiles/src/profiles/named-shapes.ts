import { formatPath, formatReferenceTargetPath, indexReferenceOrder, type AssignmentEvent } from '@altopelago/aeon-aes';
import type { Span } from '@altopelago/aeon-lexer';
import type { CompileCtx, NamedShapeSemantics } from '../types.js';

type Value = AssignmentEvent['value'];
type Payload = Exclude<Value, { type: 'TypedValue' }>;
type Structure = Extract<Payload, { type: 'ListNode' | 'TupleLiteral' | 'ObjectNode' | 'NodeLiteral' }>;

export type NamedShapeChecker = (name: string, value: Value, path: string, span: Span) => void;

export const SHAPE_KINDS = {
    list: 'ListNode', tuple: 'TupleLiteral', object: 'ObjectNode', node: 'NodeLiteral',
} as const;

function payload(value: Value): Payload {
    while (value.type === 'TypedValue') value = value.value;
    return value;
}

function isStructure(value: Payload): value is Structure {
    return value.type === 'ListNode' || value.type === 'TupleLiteral' || value.type === 'ObjectNode' || value.type === 'NodeLiteral';
}

function isReference(value: Payload): value is Extract<Payload, { type: 'CloneReference' | 'PointerReference' }> {
    return value.type === 'CloneReference' || value.type === 'PointerReference';
}

function numericKey(value: string): string {
    const [coefficient = '', exponent = '0'] = value.split('e');
    const negative = coefficient.startsWith('-');
    const [integer = '', fraction = ''] = (negative ? coefficient.slice(1) : coefficient).split('.');
    const digits = (integer + fraction).replace(/^0+/, '');
    if (!digits) return '0';
    let end = digits.length;
    while (digits[end - 1] === '0') end--;
    const scale = BigInt(exponent) + BigInt(digits.length - end - fraction.length);
    return `${negative ? '-' : ''}${digits.slice(0, end)}e${scale}`;
}

/** Intern the value shape without copying the source spelling or recursively
 * expanding references. Attribute blocks, type claims, and identities are
 * outside this equality. Object members compare by name, sequences by position. */
function createValueKeys(): (value: Payload) => number {
    const ids = new Map<string, number>();
    const known = new WeakMap<Payload, number>();
    function key(value: Payload): number {
        const previous = known.get(value);
        if (previous !== undefined) return previous;
        let content: unknown;
        switch (value.type) {
            case 'ObjectNode': {
                const members = value.bindings.map(binding => [binding.key, key(payload(binding.value))] as const);
                members.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
                content = members;
                break;
            }
            case 'NodeLiteral': content = [value.tag, value.children.map(child => key(payload(child)))]; break;
            case 'ListNode':
            case 'TupleLiteral': content = value.elements.map(element => key(payload(element))); break;
            case 'NumberLiteral': content = numericKey(value.value); break;
            case 'NullLiteral': content = [value.mode, value.value]; break;
            case 'CloneReference':
            case 'PointerReference': content = formatReferenceTargetPath(value.path); break;
            default: content = value.value;
        }
        const representation = JSON.stringify([value.type, content]);
        const id = ids.get(representation) ?? ids.size;
        ids.set(representation, id);
        known.set(value, id);
        return id;
    }
    return key;
}

export function createNamedShapeChecker(
    rules: ReadonlyMap<string, NamedShapeSemantics>,
    aes: readonly AssignmentEvent[],
    ctx: Pick<CompileCtx, 'error'>,
): NamedShapeChecker {
    const key = createValueKeys();
    let targets: Map<Payload, Payload> | undefined;

    function inspect(value: Value): Payload | undefined {
        const current = payload(value);
        if (!isReference(current)) return current;
        if (!targets) {
            targets = new Map();
            const index = indexReferenceOrder(aes);
            for (const claim of index.claims) {
                const target = index.targets.get(formatReferenceTargetPath(claim.reference.path));
                if (!target || target.ordinal > claim.ordinal) continue;
                const resolved = payload(target.value);
                const final = isReference(resolved) ? targets.get(resolved) : resolved;
                if (final) targets.set(claim.reference, final);
            }
        }
        return targets.get(current);
    }

    return (name, value, path, span) => {
        const rule = rules.get(name);
        if (!rule) return;
        const shape = inspect(value);
        if (!shape) return; // Core already diagnosed the reference.
        const expected = SHAPE_KINDS[rule.base];
        if (shape.type !== expected || !isStructure(shape)) {
            ctx.error({ code: 'PROFILE_SHAPE_KIND_MISMATCH', message: `:${name} requires a ${rule.base}`, path, span });
            return;
        }

        const items = shape.type === 'ObjectNode' ? shape.bindings.map(binding => binding.value)
            : shape.type === 'NodeLiteral' ? shape.children : shape.elements;
        if ('length' in rule && rule.length !== undefined && items.length !== rule.length) {
            ctx.error({ code: 'PROFILE_SHAPE_LENGTH_MISMATCH', message: `:${name} expects ${rule.length} elements, got ${items.length}`, path, span });
        }
        const unique = ('unique' in rule && rule.unique) || ('uniqueChildren' in rule && rule.uniqueChildren);
        const seen = unique ? new Set<number | string>() : undefined;
        let firstKind: string | undefined;
        for (const [index, child] of items.entries()) {
            const item = inspect(child);
            if (!item) continue;
            const childPath = shape.type === 'ObjectNode'
                ? path + formatPath({ segments: [{ type: 'root' }, { type: 'member', key: shape.bindings[index]!.key }] }).slice(1)
                : `${path}[${index}]`;
            const location = { path: childPath, span: child.span };
            const structural = isStructure(item);
            if ('childContent' in rule && rule.childContent !== 'any' && structural !== (rule.childContent === 'structural')) {
                ctx.error({ code: 'PROFILE_SHAPE_CHILD_CONTENT', message: `:${name} allows ${rule.childContent} children only`, ...location });
            }
            firstKind ??= item.type;
            if (!rule.heterogeneous && item.type !== firstKind) {
                ctx.error({ code: 'PROFILE_SHAPE_MIXED_KINDS', message: `:${name} expects ${firstKind}, got ${item.type}`, ...location });
            }
            if (!seen) continue;
            // Node rules use tags and scalar values. Collection rules compare whole values.
            const identity = 'uniqueChildren' in rule && structural
                ? item.type === 'NodeLiteral' ? item.tag : undefined
                : key(item);
            if (identity === undefined) continue;
            if (seen.has(identity)) {
                const repeated = typeof identity === 'string' ? `child tag ${JSON.stringify(identity)}` : 'value';
                ctx.error({ code: 'PROFILE_SHAPE_DUPLICATE', message: `:${name} has a duplicate ${repeated}`, ...location });
            }
            seen.add(identity);
        }
    };
}
