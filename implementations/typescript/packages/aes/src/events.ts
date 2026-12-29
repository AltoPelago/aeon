import type { Span } from '@altopelago/aeon-lexer';
import type { Value, TypeAnnotation, Attribute } from '@altopelago/aeon-parser';
import {
    type CanonicalPath,
    type CanonicalBinding,
    type PathResolutionResult,
    PathResolutionError,
    formatNormalizedPath,
} from './paths.js';
import { formatDatatypeAnnotation } from './datatype.js';

/**
 * Assignment Event - emitted for each binding
 * 
 * This is the core semantic unit of AEON. Each binding produces exactly one event.
 * Events are emitted in document order and contain the original AST values
 * without any transformation or evaluation.
 */
export interface AssignmentEvent {
    /** Canonical path to the binding (e.g., $.config.db.host) */
    readonly path: CanonicalPath;
    /** Derived SANSA selector path for dispatch ergonomics (e.g., $.config.db.items.*) */
    readonly normalizedPath?: string;
    /** Local key name (e.g., "host") */
    readonly key: string;
    /** Source document plane; independent of the textual key prefix. */
    readonly sourcePlane?: 'header' | 'body';
    /** Optional structural occurrence identity from the source binding. */
    readonly structuralId?: string | null;
    /** Original AST value node - NOT evaluated or transformed */
    readonly value: Value;
    /** Source location of the binding */
    readonly span: Span;
    /** Datatype hint if present (e.g., "int32") */
    readonly datatype?: string;
    readonly genericNames?: TypeAnnotation['genericNames'];
    readonly datatypeSpan?: Span;
    readonly intrinsicDatatype?: true;
    /** Attributes if present */
    readonly annotations?: ReadonlyMap<string, AttributeEntry>;
}

/**
 * Attribute entry
 */
export interface AttributeEntry {
    readonly structuralId?: string | null;
    readonly value: Value;
    readonly datatype?: string;
    readonly genericNames?: TypeAnnotation['genericNames'];
    readonly annotations?: ReadonlyMap<string, AttributeEntry>;
    readonly datatypeSpan?: Span;
    /** Native UTF-16 source range retained for explicit portable conversion. */
    readonly span?: Span;
}

/**
 * Event emission result
 * 
 * Note: errors may include both EventEmissionError and PathResolutionError
 * (propagated from the resolution phase for fail-closed semantics).
 */
export interface EventEmissionResult {
    readonly events: readonly AssignmentEvent[];
    readonly errors: readonly (EventEmissionError | PathResolutionError)[];
}

/**
 * Event emission error (should be rare - indicates internal inconsistency)
 */
export class EventEmissionError extends Error {
    readonly span: Span;
    readonly code: string;

    constructor(message: string, span: Span, code: string = 'EVENT_ERROR') {
        super(message);
        this.name = 'EventEmissionError';
        this.span = span;
        this.code = code;
    }
}

/**
 * Event emission options
 */
export interface EventEmissionOptions {
    /** 
     * Enable recovery mode: emit events for valid bindings even if errors exist.
     * Default: false (fail-closed - no events on any error)
     */
    readonly recovery?: boolean;
}

/**
 * Emit Assignment Events from resolved bindings
 * 
 * This is a projection step - it transforms resolved bindings into events
 * without any evaluation, resolution, or transformation of values.
 * 
 * Events are emitted in document order (the order bindings appear in source).
 * 
 * **Fail-closed behavior**: If the resolution result contains any errors,
 * this function returns an empty event array (unless recovery mode is enabled).
 * This ensures downstream consumers never receive a partial event stream.
 */
export function emitEvents(
    resolved: PathResolutionResult,
    options: EventEmissionOptions = {}
): EventEmissionResult {
    // Propagate resolution errors to event emission result
    const allErrors: (EventEmissionError | PathResolutionError)[] = [...resolved.errors];

    // FAIL-CLOSED: If there are resolution errors and recovery is not enabled,
    // return empty events. This is a non-negotiable safety requirement.
    if (resolved.errors.length > 0 && !options.recovery) {
        return {
            events: [],
            errors: allErrors,
        };
    }

    // Emit one event per resolved binding, in document order
    // The bindings are already in document order from the path resolver
    const events: AssignmentEvent[] = [];
    for (const canonicalBinding of resolved.bindings) {
        const event = createEvent(canonicalBinding);
        events.push(event);
    }

    return {
        events,
        errors: allErrors,
    };
}

/**
 * Create an AssignmentEvent from a CanonicalBinding
 */
function createEvent(cb: CanonicalBinding): AssignmentEvent {
    const binding = cb.binding;
    const metadata = binding.value.type === 'NodeLiteral' ? binding.value : binding;

    // Build base event
    const event: AssignmentEvent = {
        path: cb.path,
        normalizedPath: formatNormalizedPath(cb.path),
        key: binding.key,
        sourcePlane: cb.sourcePlane,
        ...(metadata.structuralId !== null ? { structuralId: metadata.structuralId } : {}),
        value: binding.value,
        ...(metadata.datatype?.genericNames && { genericNames: metadata.datatype.genericNames }),
        ...(metadata.datatype?.intrinsic ? { intrinsicDatatype: true as const }
            : binding.keySpan && metadata.datatype ? { datatypeSpan: metadata.datatype.span } : {}),
        span: cb.span,
    };

    // Add optional datatype if present
    if (metadata.datatype) {
        (event as { datatype: string }).datatype = formatDatatypeAnnotation(metadata.datatype);
    }

    // Add annotations if attributes present
    if (metadata.attributes.length > 0) {
        (event as { annotations: ReadonlyMap<string, AttributeEntry> }).annotations =
            buildAnnotations(metadata.attributes);
    }

    return event;
}

/**
 * Build annotations map from attributes
 */
export function buildAnnotations(
    attributes: readonly Attribute[],
    authoredAttributes = attributes,
): ReadonlyMap<string, AttributeEntry> {
    const result = new Map<string, AttributeEntry>();

    for (const [index, attr] of attributes.entries()) {
        for (const [key, entry] of attr.entries) {
            const authored = authoredAttributes[index]?.entries.get(key) ?? entry;
            const directNode = authored.value.type === 'NodeLiteral' && entry.value.type === 'NodeLiteral';
            const metadata = directNode ? entry.value : entry;
            const authoredMetadata = directNode && authored.value.type === 'NodeLiteral' ? authored.value : authored;
            const attrEntry: AttributeEntry = {
                ...(metadata.structuralId !== null ? { structuralId: metadata.structuralId } : {}),
                value: entry.value,
                ...(metadata.datatype?.genericNames && { genericNames: metadata.datatype.genericNames }),
                ...(metadata.datatype && !metadata.datatype.intrinsic ? { datatypeSpan: metadata.datatype.span } : {}),
                ...(entry.span !== undefined ? { span: entry.span } : {}),
            };
            if (metadata.datatype) {
                (attrEntry as { datatype: string }).datatype = formatDatatypeAnnotation(metadata.datatype);
            }
            const nestedAnnotations = buildAnnotations(metadata.attributes, authoredMetadata.attributes);
            if (nestedAnnotations.size > 0) {
                (attrEntry as { annotations: ReadonlyMap<string, AttributeEntry> }).annotations = nestedAnnotations;
            }
            result.set(key, attrEntry);
        }
    }

    return result;
}

// Re-export for backward compatibility
export { TypeAnnotation };
