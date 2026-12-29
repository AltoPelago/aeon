/**
 * Phase 11 — Reference Resolution (Resolved AES)
 *
 * Resolves clone references (~) into terminal values while preserving
 * pointer references (~>) as alias tokens. Output remains AES.
 */

import { cloneTargetValue, createCloneMeter } from './materialization.js';
import { buildAnnotations, type AssignmentEvent, type AttributeEntry } from './events.js';
import type { Value, Attribute, AttributeValue, Binding, ReferencePathSegment } from '@altopelago/aeon-parser';
import type { Span } from '@altopelago/aeon-lexer';
import { formatMemberSegment } from './path-format.js';
import { formatPath, isHeaderPath } from './paths.js';
import { formatReferenceTargetPath } from './reference-target.js';
import { indexReferenceOrder, isReferenceToSelf } from './reference-order.js';

export interface ResolveDiagnostic {
    readonly message: string;
    readonly code?: string;
    readonly span?: Span;
    readonly path?: string;
}

export interface ResolveMeta {
    readonly warnings?: readonly ResolveDiagnostic[];
    readonly errors?: readonly ResolveDiagnostic[];
    readonly resolutionMap?: Record<string, string>;
    readonly cycles?: readonly { path: readonly ReferencePathSegment[] }[];
}

export interface ResolveOptions {
    readonly mode?: 'strict' | 'loose';
    /** Inclusive logical clone depth. Defaults to 64 under Aeonic Limits v1. */
    readonly maxReferenceDepth?: number;
    /** Cumulative portable AES occurrences copied during eager resolution. */
    readonly maxMaterializedWeight?: number;
}

interface ResolutionFrame {
    readonly path: string;
    /** Longest chain below this value, excluding the hop to the value itself. */
    depth: number;
}

export interface ResolveResult {
    readonly aes: readonly AssignmentEvent[];
    readonly meta?: ResolveMeta;
}

function withoutStructuralIdentities(value: Value): Value {
    switch (value.type) {
        case 'TypedValue':
            return {
                ...value,
                structuralId: null,
                value: withoutStructuralIdentities(value.value),
                attributes: value.attributes.map(withoutStructuralIdentitiesFromAttribute),
            };
        case 'ObjectNode':
            return {
                ...value,
                bindings: value.bindings.map((binding) => ({
                    ...binding,
                    structuralId: null,
                    value: withoutStructuralIdentities(binding.value),
                    attributes: binding.attributes.map(withoutStructuralIdentitiesFromAttribute),
                })),
                attributes: value.attributes.map(withoutStructuralIdentitiesFromAttribute),
            };
        case 'ListNode':
        case 'TupleLiteral':
            return {
                ...value,
                elements: value.elements.map(withoutStructuralIdentities),
                attributes: value.attributes.map(withoutStructuralIdentitiesFromAttribute),
            };
        case 'NodeLiteral':
            return {
                ...value,
                structuralId: null,
                attributes: value.attributes.map(withoutStructuralIdentitiesFromAttribute),
                children: value.children.map(withoutStructuralIdentities),
            };
        default:
            return value;
    }
}

function withoutStructuralIdentitiesFromAttribute(attribute: Attribute): Attribute {
    const entries = new Map<string, AttributeValue>();
    for (const [key, entry] of attribute.entries) {
        entries.set(key, {
            ...entry,
            structuralId: null,
            value: withoutStructuralIdentities(entry.value),
            attributes: entry.attributes.map(withoutStructuralIdentitiesFromAttribute),
        });
    }
    return { ...attribute, entries };
}

export function resolveRefs(
    aes: readonly AssignmentEvent[],
    options: ResolveOptions = {}
): ResolveResult {
    const strict = (options.mode ?? 'strict') === 'strict';
    const maxReferenceDepth = options.maxReferenceDepth ?? 64;
    const errors: ResolveDiagnostic[] = [];
    const warnings: ResolveDiagnostic[] = [];
    const resolutionMap: Record<string, string> = {};
    const cycles: { path: readonly ReferencePathSegment[] }[] = [];

    // Share Core's exact-path, source-plane and metadata availability rules.
    // Attributes have no independent AssignmentEvents, but are real targets.
    const { targets, claims } = indexReferenceOrder(aes);
    // Compatibility lookup can synthesize indexed targets. Only emitted
    // paths tell us which list topology the caller actually supplied.
    const emitted = new Set(aes.map(event => formatPath(event.path)));
    const claimByPath = new Map(claims.map(claim => [claim.sourcePath, claim]));

    const reserve = options.maxMaterializedWeight === undefined ? undefined : createCloneMeter(
        options.maxMaterializedWeight, maxReferenceDepth,
        path => targets.get(formatReferenceTargetPath(path))?.value,
    );
    // The same authored clone can be encountered in its enclosing AST and
    // again in its own assignment event. Reserve for that occurrence once.
    const authored = new Map<string, boolean>();
    const resolvedCache = new Map<string, { value: Value; depth: number }>();

    function addDiag(
        target: 'error' | 'warning',
        message: string,
        code: string,
        span: Span | undefined,
        path: string | undefined
    ): void {
        const diag: ResolveDiagnostic = {
            message,
            code,
            ...(span !== undefined ? { span } : {}),
            ...(path !== undefined ? { path } : {}),
        };
        if (target === 'error') errors.push(diag);
        else warnings.push(diag);
    }

    function resolveClone(
        ref: Extract<Value, { type: 'CloneReference' }>,
        sourcePath: string,
        sourceIndex: number,
        stack: readonly ResolutionFrame[]
    ): Value {
        const targetPath = formatReferenceTargetPath(ref.path);
        const claim = claimByPath.get(sourcePath);
        const event = aes[sourceIndex];
        const header = claim?.header ?? (event !== undefined && (event.sourcePlane === 'header' || isHeaderPath(event.path)));

        if (!header && (claim ? isReferenceToSelf(claim.path, ref.path) : targetPath === sourcePath)) {
            addDiag(
                strict ? 'error' : 'warning',
                `Self reference: '${sourcePath}' references itself`,
                'RESOLVE_SELF_REFERENCE',
                ref.span,
                sourcePath
            );
            return { ...ref, type: 'CloneReference' } as Value;
        }

        const target = header ? undefined : targets.get(targetPath);
        if (target === undefined) {
            addDiag(
                strict ? 'error' : 'warning',
                `Missing reference target: '${targetPath}'`,
                'RESOLVE_MISSING_TARGET',
                ref.span,
                sourcePath
            );
            return { ...ref, type: 'CloneReference' } as Value;
        }

        const targetIndex = target.eventIndex;
        if (claim ? target.ordinal > claim.ordinal : targetIndex > sourceIndex) {
            addDiag(
                strict ? 'error' : 'warning',
                `Forward reference: '${sourcePath}' references '${targetPath}' defined later`,
                'RESOLVE_FORWARD_REFERENCE',
                ref.span,
                sourcePath
            );
            return { ...ref, type: 'CloneReference' } as Value;
        }

        if (stack.some(frame => frame.path === targetPath)) {
            cycles.push({ path: [...ref.path] });
            addDiag(
                strict ? 'error' : 'warning',
                `Reference cycle detected at '${targetPath}'`,
                'RESOLVE_CYCLE',
                ref.span,
                sourcePath
            );
            return { ...ref, type: 'CloneReference' } as Value;
        }

        const observedDepth = stack.length;
        if (observedDepth > maxReferenceDepth) {
            addDiag(
                strict ? 'error' : 'warning',
                `Reference resolution depth ${observedDepth} exceeds maxReferenceDepth ${maxReferenceDepth}`,
                'RESOLVE_REFERENCE_DEPTH_EXCEEDED',
                ref.span,
                sourcePath
            );
            return { ...ref, type: 'CloneReference' } as Value;
        }

        if (reserve && stack.length === 1) {
            if (!authored.has(sourcePath)) {
                const { accepted, observed } = reserve(target.value, sourcePath);
                authored.set(sourcePath, accepted);
                if (!accepted) {
                    addDiag('error',
                        `Reference materialization budget exceeded (observed=${observed}, limit=${options.maxMaterializedWeight})`,
                        'FINALIZE_REFERENCE_BUDGET_EXCEEDED', ref.span, sourcePath);
                }
            }
            if (!authored.get(sourcePath)) return ref;
        }

        // A cache hit saves work, never logical hops. Walk an over-budget
        // target normally to report the first failing reference in either mode.
        let resolved = resolvedCache.get(targetPath);
        if (!resolved || observedDepth + resolved.depth > maxReferenceDepth) {
            const frame = { path: targetPath, depth: 0 };
            const diagnostics = errors.length + warnings.length;
            // A compatibility subpath can resolve to an object inside an
            // unindexed list. Its emitted members still belong to the owner.
            const owner = !emitted.has(targetPath) && typeof ref.path.at(-1) === 'number'
                ? formatPath(aes[targetIndex]!.path) : undefined;
            const value = resolveValue(cloneTargetValue(target.value), targetPath, targetIndex, [...stack, frame], owner);
            resolved = { value, depth: frame.depth };
            if (errors.length + warnings.length === diagnostics) resolvedCache.set(targetPath, resolved);
        }
        const parent = stack[stack.length - 1]!;
        parent.depth = Math.max(parent.depth, 1 + resolved.depth);
        resolutionMap[`${sourcePath}::${targetPath}`] = targetPath;
        return withoutStructuralIdentities(resolved.value);
    }

    function resolveValue(
        value: Value, sourcePath: string, sourceIndex: number, stack: readonly ResolutionFrame[],
        listOwner?: string,
    ): Value {
        switch (value.type) {
            case 'TypedValue': {
                const next = resolveValue(value.value, sourcePath, sourceIndex, stack, listOwner);
                const attributes = value.attributes.map(attr => resolveAttribute(attr, sourcePath, sourceIndex, stack));
                return next === value.value && attributes.every((attr, i) => attr === value.attributes[i])
                    ? value : { ...value, attributes, value: next };
            }
            case 'CloneReference':
                return resolveClone(value, sourcePath, sourceIndex, stack);
            case 'PointerReference':
                return value;
            case 'ObjectNode': {
                let changed = false;
                const bindings = value.bindings.map((binding) => {
                    const suffix = formatMemberSegment(binding.key);
                    // Legacy lists emit object members directly under the list.
                    // Keep actual item coordinates for unrepresented occurrences.
                    const path = listOwner && emitted.has(listOwner + suffix) ? listOwner + suffix : sourcePath + suffix;
                    const next = resolveBinding(binding, path, sourceIndex, stack);
                    changed ||= next !== binding;
                    return next;
                });
                const attributes = value.attributes.map((attr) => {
                    const next = resolveAttribute(attr, sourcePath, sourceIndex, stack);
                    changed ||= next !== attr;
                    return next;
                });
                return changed ? { ...value, bindings, attributes } : value;
            }
            case 'ListNode': {
                let changed = false;
                const elements = value.elements.map((element, index) => {
                    const itemPath = sourcePath + '[' + index + ']';
                    const owner = emitted.has(itemPath) ? undefined : listOwner ?? sourcePath;
                    const next = resolveValue(element, itemPath, sourceIndex, stack, owner);
                    changed ||= next !== element;
                    return next;
                });
                const attributes = value.attributes.map((attr) => {
                    const next = resolveAttribute(attr, sourcePath, sourceIndex, stack);
                    changed ||= next !== attr;
                    return next;
                });
                return changed ? { ...value, elements, attributes } : value;
            }
            case 'TupleLiteral': {
                let changed = false;
                const elements = value.elements.map((element, index) => {
                    const next = resolveValue(element, sourcePath + '[' + index + ']', sourceIndex, stack);
                    changed ||= next !== element;
                    return next;
                });
                const attributes = value.attributes.map((attr) => {
                    const next = resolveAttribute(attr, sourcePath, sourceIndex, stack);
                    changed ||= next !== attr;
                    return next;
                });
                return changed ? { ...value, elements, attributes } : value;
            }
            case 'NodeLiteral': {
                let changed = false;
                const attributes = value.attributes.map((attr) => {
                    const next = resolveAttribute(attr, sourcePath, sourceIndex, stack);
                    changed ||= next !== attr;
                    return next;
                });
                const children = value.children.map((child, index) => {
                    const next = resolveValue(child, sourcePath + '[' + index + ']', sourceIndex, stack);
                    changed ||= next !== child;
                    return next;
                });
                return changed ? { ...value, attributes, children } : value;
            }
            default:
                return value;
        }
    }

    function resolveBinding(
        binding: Binding,
        sourcePath: string,
        sourceIndex: number,
        stack: readonly ResolutionFrame[]
    ): Binding {
        const nextValue = resolveValue(binding.value, sourcePath, sourceIndex, stack);
        let changed = nextValue !== binding.value;
        const attributes = binding.attributes.map((attr) => {
            const next = resolveAttribute(attr, sourcePath, sourceIndex, stack);
            changed ||= next !== attr;
            return next;
        });
        return changed ? { ...binding, value: nextValue, attributes } : binding;
    }

    function resolveAttribute(
        attr: Attribute,
        sourcePath: string,
        sourceIndex: number,
        stack: readonly ResolutionFrame[]
    ): Attribute {
        let changed = false;
        const entries = new Map<string, AttributeValue>();
        for (const [key, entry] of attr.entries) {
            const entryPath = sourcePath + '.@' + formatMemberSegment(key);
            const nextValue = resolveValue(entry.value, entryPath, sourceIndex, stack);
            const nextAttributes = entry.attributes.map((nested) => {
                const next = resolveAttribute(nested, entryPath, sourceIndex, stack);
                changed ||= next !== nested;
                return next;
            });
            const nextEntry = nextValue === entry.value && nextAttributes.every((item, index) => item === entry.attributes[index])
                ? entry
                : { ...entry, value: nextValue, attributes: nextAttributes };
            if (nextEntry !== entry) changed = true;
            entries.set(key, nextEntry);
        }
        return changed ? { ...attr, entries } : attr;
    }

    const resolvedEvents: AssignmentEvent[] = [];
    for (let i = 0; i < aes.length; i++) {
        const event = aes[i]!;
        const sourcePath = formatPath(event.path);
        const stack = [{ path: sourcePath, depth: 0 }];
        const nextValue = resolveValue(event.value, sourcePath, i, stack);

        const resolveAnnotationEntries = (
            entries: ReadonlyMap<string, AttributeEntry>, parent = sourcePath
        ): ReadonlyMap<string, AttributeEntry> => {
            const updated = new Map<string, AttributeEntry>();
            for (const [key, entry] of entries) {
                const entryPath = parent + '.@' + formatMemberSegment(key);
                const nextValueEntry = resolveValue(entry.value, entryPath, i, stack);
                let nextAnnotationsEntry = entry.annotations;
                if (entry.annotations) {
                    if (entry.value.type === 'NodeLiteral' && nextValueEntry.type === 'NodeLiteral') {
                        if (nextValueEntry !== entry.value) nextAnnotationsEntry = buildAnnotations(nextValueEntry.attributes, entry.value.attributes);
                    } else {
                        nextAnnotationsEntry = resolveAnnotationEntries(entry.annotations, entryPath);
                    }
                }
                const nextEntry = nextValueEntry === entry.value && nextAnnotationsEntry === entry.annotations
                    ? entry
                    : { ...entry, value: nextValueEntry, ...(nextAnnotationsEntry ? { annotations: nextAnnotationsEntry } : {}) };
                updated.set(key, nextEntry);
            }
            return updated;
        };

        let annotationsChanged = false;
        let nextAnnotations = event.annotations;
        if (event.annotations && event.value.type === 'NodeLiteral' && nextValue.type === 'NodeLiteral') {
            if (nextValue !== event.value) nextAnnotations = buildAnnotations(nextValue.attributes, event.value.attributes);
        } else if (event.annotations) {
            const updated = resolveAnnotationEntries(event.annotations);
            annotationsChanged = Array.from(updated.entries()).some(([key, entry]) => event.annotations?.get(key) !== entry);
            nextAnnotations = annotationsChanged ? updated : event.annotations;
        }

        const changed = nextValue !== event.value || annotationsChanged;
        if (!changed) {
            resolvedEvents.push(event);
            continue;
        }

        const nextEvent: AssignmentEvent = {
            ...event,
            value: nextValue,
        };

        if (nextAnnotations) {
            (nextEvent as { annotations: ReadonlyMap<string, AttributeEntry> }).annotations =
                nextAnnotations;
        }

        resolvedEvents.push(nextEvent);
    }

    const hasErrors = errors.length > 0;
    const meta: ResolveMeta = {
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(errors.length > 0 ? { errors } : {}),
        ...(Object.keys(resolutionMap).length > 0 ? { resolutionMap } : {}),
        ...(cycles.length > 0 ? { cycles } : {}),
    };
    const hasMeta = Object.keys(meta).length > 0;

    if (strict && hasErrors) {
        return hasMeta ? { aes: [], meta } : { aes: [] };
    }

    return hasMeta ? { aes: resolvedEvents, meta } : { aes: resolvedEvents };
}
