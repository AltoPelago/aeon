import type { Attribute, ReferencePathSegment, Value } from '@altopelago/aeon-parser';
import { formatMemberSegment } from './path-format.js';

/** A reference targets a value. Attributes on its outer binding stay there. */
export function cloneTargetValue(value: Value): Value {
    if (value.type === 'TypedValue') {
        return { ...value, attributes: [], value: cloneTargetValue(value.value) };
    }
    if ('attributes' in value && value.attributes.length) return { ...value, attributes: [] };
    return value;
}

interface Selection {
    selected(path: string): boolean;
    visit(path: string): boolean;
}

interface Size {
    /** Omitted items may contribute metadata without occupying an array slot. */
    emitted: boolean;
    weight: number;
}

const omitted = { emitted: false, weight: 0 };
const scalar = { emitted: true, weight: 1 };

/**
 * Count final occurrences before expansion. One reservation covers all nested
 * copies at this destination. A cache hit saves traversal, never budget.
 */
export function createCloneMeter(
    limit: number,
    maxDepth: number,
    resolve: (path: readonly ReferencePathSegment[]) => Value | undefined,
    selection?: Selection,
) {
    const cache = new WeakMap<Value, Map<number, Size>>();
    const active = new Set<Value>();
    let spent = 0;
    const add = (left: number, right: number): number =>
        right > Number.MAX_SAFE_INTEGER - left ? Infinity : left + right;

    function attributes(blocks: readonly Attribute[], path: string, depth: number): number {
        let weight = 0;
        for (const block of blocks) {
            for (const [key, entry] of block.entries) {
                const childPath = path + '.@' + formatMemberSegment(key);
                if (selection && !selection.visit(childPath)) continue;
                weight = add(weight, attributes(entry.attributes, childPath, depth));
                weight = add(weight, measure(entry.value, childPath, depth).weight);
            }
        }
        return weight;
    }

    function target(value: Value, path: string, depth: number): Size {
        // The resolver reports cycles/depth errors. Do not follow those edges
        // during the preflight count. A failed edge leaves a symbolic token.
        if (depth > maxDepth || active.has(value)) return scalar;
        const complete = !selection || selection.selected(path);
        const cached = complete && cache.get(value)?.get(depth);
        if (cached) return cached;
        active.add(value);
        try {
            const size = measure(cloneTargetValue(value), path, depth);
            if (complete) {
                const costs = cache.get(value) ?? new Map<number, Size>();
                costs.set(depth, size);
                cache.set(value, costs);
            }
            return size;
        } finally {
            active.delete(value);
        }
    }

    function measure(value: Value, path: string, depth: number): Size {
        const selected = !selection || selection.selected(path);
        switch (value.type) {
            case 'TypedValue': {
                const inner = measure(value.value, path, depth);
                return { emitted: inner.emitted, weight: add(inner.weight, attributes(value.attributes, path, depth)) };
            }
            case 'CloneReference': {
                const next = resolve(value.path);
                return next ? target(next, path, depth + 1) : scalar;
            }
            case 'ObjectNode': {
                let weight = 0;
                for (const binding of value.bindings) {
                    const childPath = path + formatMemberSegment(binding.key);
                    if (selection && !selection.visit(childPath)) continue;
                    weight = add(weight, attributes(binding.attributes, childPath, depth));
                    weight = add(weight, measure(binding.value, childPath, depth).weight);
                }
                // Object members' metadata lives inside the containing object.
                return selected || weight ? { emitted: true, weight: add(weight, 1) } : omitted;
            }
            case 'NodeLiteral':
            case 'ListNode':
            case 'TupleLiteral': {
                const children = value.type === 'NodeLiteral' ? value.children : value.elements;
                let weight = value.type === 'NodeLiteral' ? attributes(value.attributes, path, depth) : 0;
                let emitted = selected;
                for (const [index, child] of children.entries()) {
                    const childPath = path + '[' + index + ']';
                    if (selection && !selection.visit(childPath)) continue;
                    const item = measure(child, childPath, depth);
                    emitted ||= item.emitted;
                    weight = add(weight, item.weight);
                }
                // Indexed metadata and node attribute shells can stand alone.
                return { emitted, weight: emitted ? add(weight, 1) : weight };
            }
            default: return selected ? scalar : omitted;
        }
    }

    return (value: Value, path: string) => {
        const weight = target(value, path, 1).weight;
        const observed = add(spent, weight);
        const accepted = observed <= limit && Number.isSafeInteger(observed);
        if (accepted) spent = observed;
        return { accepted, observed };
    };
}
