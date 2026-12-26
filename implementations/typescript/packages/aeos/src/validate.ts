/**
 * @altopelago/aeos-core - AEOS™ Validate
 *
 * Main validation orchestrator for AEOS™ (Another Easy Object Schema).
 */

import type { AES, PortableAesBodyEvent } from './types/aes.js';
import type { SchemaRule, SchemaV1 } from './types/schema.js';
import type { ResultEnvelope } from './types/envelope.js';
import { createPassingEnvelope, createFailingEnvelope } from './types/envelope.js';
import { createDiag, createDiagContext, emitError, emitWarning } from './diag/emit.js';
import { ErrorCodes } from './diag/codes.js';
import { spanToTuple } from './types/spans.js';
import { buildRuleIndex, type RuleIndex } from './rules/schemaIndex.js';
import { admitsRequiredChild, requiredSelectorParts, SELECTOR_COUNT_MAX } from './rules/selectorRequired.js';
import { checkPresence } from './rules/presence.js';
import { checkTypes } from './rules/typeCheck.js';
import { checkReferenceForms } from './rules/referenceForm.js';
import { checkNumericForm } from './rules/numericForm.js';
import { checkStringForm, checkPatterns, matchesPortablePattern } from './rules/stringForm.js';
import { datatypeBase, declaredRadixFromDatatype, invalidDeclaredRadix, parseClarifierValues } from './util/datatypes.js';
import { compareNumericValues } from './util/numericBounds.js';
import type { ConstraintsV1, ResourcePolicyV1 } from './types/schema.js';
import {
    parseAddress,
    resolveAddress,
    type SansaResolveNamespace,
    type PropertyAccess,
} from '@altopelago/sansa';
import {
    formatDatatypeDescriptor,
    aeonRadixDigitValue,
    type AesDatatypeDescriptor,
    type AesNumberLiteral,
    type AesStringLiteral,
    type TelexRecord,
} from '@altopelago/aeon-aes';

const TYPE_ALIASES: Record<string, readonly string[]> = {
    NumberLiteral: ['NumberLiteral'],
    StringLiteral: ['StringLiteral'],
    ProseLiteral: ['ProseLiteral'],
    BooleanLiteral: ['BooleanLiteral'],
    NullLiteral: ['NullLiteral'],
    ObjectNode: ['ObjectNode'],
    ListNode: ['ListNode'],
    ListLiteral: ['ListNode', 'ListLiteral'],
    TupleLiteral: ['TupleLiteral'],
    ToggleLiteral: ['ToggleLiteral'],
    InfinityLiteral: ['InfinityLiteral'],
    NaNLiteral: ['NaNLiteral'],
    HexLiteral: ['HexLiteral'],
    RadixLiteral: ['RadixLiteral'],
    EncodingLiteral: ['EncodingLiteral'],
    SeparatorLiteral: ['SeparatorLiteral'],
    SymbolicLiteral: ['SymbolicLiteral'],
    SansaAddressLiteral: ['SansaAddressLiteral'],
    DateLiteral: ['DateLiteral'],
    TimeLiteral: ['TimeLiteral'],
    DateTimeLiteral: ['DateTimeLiteral'],
    WTCDateTimeLiteral: ['WTCDateTimeLiteral'],
    CloneReference: ['CloneReference'],
    PointerReference: ['PointerReference'],
    NodeLiteral: ['NodeLiteral'],
};

type AttributeInfo = {
    identity?: string;
    type: string;
    raw: string;
    value: string;
    datatype?: string;
    span: [number, number] | null;
    attributes?: ReadonlyMap<string, AttributeInfo>;
};

type EventInfo = {
    fallback?: true;
    nodeTag?: unknown;
    identity?: string;
    type: string;
    raw: string;
    value: string;
    datatype?: string;
    span: [number, number] | null;
    attributes?: ReadonlyMap<string, AttributeInfo>;
    referencePath?: readonly (string | number | { readonly type: 'attr'; readonly key: string })[];
};

type AeosSansaResolveBinding = {
    path: string;
    identity?: string;
    name?: string;
    index?: number;
    info?: EventInfo;
    children: AeosSansaResolveBinding[];
    attributeSpace?: AeosSansaResolveBinding;
};

type SelectorPathMatches = {
    actual: ReadonlySet<string>;
    withScaffolds: ReadonlySet<string>;
};

type IdentitySelectorState = {
    limit: number;
    inspections: number;
    cache: Map<string, SelectorPathMatches | null>;
    namespace?: SansaResolveNamespace<AeosSansaResolveBinding>;
    propertyNamespace?: SansaResolveNamespace<AeosSansaResolveBinding>;
    propertyTopology: boolean;
    originalPaths: ReadonlySet<string> | undefined;
    propertyLimit: number;
    propertyInspections: number;
    propertySelectors: Set<string>;
    selectorRuleBatches: Map<string, SchemaRule>[];
    selectorRuleCounts: Map<string, number>;
    selectorCheckErrors: number;
};

function formatQuotedMemberSegment(key: unknown): string {
    return `.[${JSON.stringify(String(key))}]`;
}

function formatMemberSelector(key: unknown): string {
    const value = String(key);
    return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value)
        ? `.${value}`
        : formatQuotedMemberSegment(value);
}

function appendAttributePath(basePath: string, key: string): string {
    return `${basePath}.@${formatMemberSelector(key)}`;
}

/**
 * Validation options
 */
export interface ValidateOptions {
    /**
     * Enable strict mode (reserved for future use).
     */
    readonly strict?: boolean;
    /**
     * Optional policy for separator literal payloads that end with a declared separator.
     * - off (default): ignore trailing delimiter payload
     * - warn: emit warning
     * - error: emit error
     */
    readonly trailingSeparatorDelimiterPolicy?: 'off' | 'warn' | 'error';

    /** Optional consumer-controlled validation resource limits. */
    readonly resourcePolicy?: ResourcePolicyV1;

}

const DEFAULT_RESOURCE_POLICY: Required<ResourcePolicyV1> = {
    max_events: 100_000,
    max_rules: 10_000,
    max_any_of_cases: 64,
    max_schema_depth: 64,
    max_path_length: 4_096,
    max_reference_resolution_steps: 64,
    max_selector_expansions: 100_000,
    max_identity_inspections: 10_000,
    max_property_inspections: 10_000,
    max_string_length_default: 10_000_000,
    max_container_children_default: 1_000_000,
};

function normalizeResourcePolicy(
    policy: ResourcePolicyV1 | undefined,
    source: string,
    ctx: ReturnType<typeof createDiagContext>
): Partial<Required<ResourcePolicyV1>> {
    if (policy === undefined) return {};
    if (policy === null || typeof policy !== 'object') {
        emitResourceError(ctx, '$', `${source} resource policy must be an object`);
        return {};
    }
    const normalized: Record<string, number> = {};
    for (const key of Object.keys(policy) as (keyof ResourcePolicyV1)[]) {
        if (!(key in DEFAULT_RESOURCE_POLICY)) {
            emitResourceError(ctx, '$', `Unknown ${source} resource policy key: ${String(key)}`);
            continue;
        }
        const value = policy[key];
        if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || key === 'max_identity_inspections' && !Number.isSafeInteger(value))) {
            emitResourceError(ctx, '$', `${source} resource policy ${String(key)} must be a non-negative integer`);
            continue;
        }
        if (value !== undefined) {
            if (key === 'max_property_inspections' && value > 1_000_000) {
                emitResourceError(ctx, '$', `${source} resource policy max_property_inspections exceeds 1000000`);
                continue;
            }
            normalized[key] = value;
        }
    }
    return normalized as Partial<Required<ResourcePolicyV1>>;
}

function resolveResourcePolicy(
    schemaPolicy: ResourcePolicyV1 | undefined,
    optionPolicy: ResourcePolicyV1 | undefined,
    ctx: ReturnType<typeof createDiagContext>
): Required<ResourcePolicyV1> {
    return {
        ...DEFAULT_RESOURCE_POLICY,
        ...normalizeResourcePolicy(schemaPolicy, 'schema', ctx),
        ...normalizeResourcePolicy(optionPolicy, 'option', ctx),
    };
}

function emitResourceError(
    ctx: ReturnType<typeof createDiagContext>,
    path: string,
    message: string,
    span: [number, number] | null = null,
): void {
    emitError(ctx, createDiag(path, span, message, ErrorCodes.INVALID_SCHEMA_POLICY));
}

const STRING_LIKE_VALUE_TYPES = new Set([
    'StringLiteral',
    'ProseLiteral',
    'TrimtickLiteral',
    'SeparatorLiteral',
    'SymbolicLiteral',
    'SansaAddressLiteral',
    'HexLiteral',
    'EncodingLiteral',
    'NullLiteral',
    'DateLiteral',
    'TimeLiteral',
    'DateTimeLiteral',
    'WTCDateTimeLiteral',
]);

function stringLikePayloadLength(event: Pick<EventInfo, 'type' | 'raw' | 'value'>): number | null {
    if (!STRING_LIKE_VALUE_TYPES.has(event.type)) return null;
    const payload = event.value.length > 0 ? event.value : event.raw;
    return payload.length;
}

function enforceStringLengthResourceBudget(
    info: EventInfo | AttributeInfo,
    path: string,
    policy: Required<ResourcePolicyV1>,
    ctx: ReturnType<typeof createDiagContext>
): void {
    const payloadLength = stringLikePayloadLength(info);
    if (payloadLength !== null && payloadLength > policy.max_string_length_default) {
        emitResourceError(ctx, path, `String-like payload length ${payloadLength} exceeds max_string_length_default ${policy.max_string_length_default}`, info.span);
    }
    for (const [key, attribute] of info.attributes ?? []) {
        enforceStringLengthResourceBudget(attribute, appendAttributePath(path, key), policy, ctx);
    }
}

function inspectSchemaResourceShape(
    schema: SchemaV1,
    policy: Required<ResourcePolicyV1>,
    ctx: ReturnType<typeof createDiagContext>
): void {
    for (const rule of schema.rules) {
        const rulePath = typeof rule.path === 'string' && rule.path.length > 0
            ? rule.path
            : typeof rule.selector === 'string' && rule.selector.length > 0
                ? rule.selector
                : '$';
        if (rulePath.length > policy.max_path_length) {
            emitResourceError(ctx, rulePath, `Rule path length ${rulePath.length} exceeds max_path_length ${policy.max_path_length}`);
        }
        inspectConstraintResourceShape(rule.constraints, rulePath, 1, policy, ctx);
    }
    for (const [datatype, constraints] of Object.entries(schema.datatype_rules ?? {})) {
        inspectConstraintResourceShape(constraints, `datatype_rules.${datatype}`, 1, policy, ctx);
    }
}

function inspectConstraintResourceShape(
    constraints: ConstraintsV1,
    path: string,
    depth: number,
    policy: Required<ResourcePolicyV1>,
    ctx: ReturnType<typeof createDiagContext>
): void {
    if (depth > policy.max_schema_depth) {
        emitResourceError(ctx, path, `Schema constraint depth exceeds max_schema_depth ${policy.max_schema_depth}`);
        return;
    }
    if (constraints.any_of !== undefined) {
        if (constraints.any_of.length > policy.max_any_of_cases) {
            emitResourceError(ctx, path, `any_of case count ${constraints.any_of.length} exceeds max_any_of_cases ${policy.max_any_of_cases}`);
        }
        constraints.any_of.forEach((branch, index) => {
            inspectConstraintResourceShape(branch, `${path}.any_of[${index}]`, depth + 1, policy, ctx);
        });
    }
    if (constraints.attributes !== undefined) {
        for (const [key, child] of Object.entries(constraints.attributes)) {
            inspectConstraintResourceShape(child, appendAttributePath(path, key), depth + 1, policy, ctx);
        }
    }
}

/**
 * Validate an AES against a schema.
 *
 * This is the main entry point for AEOS validation.
 *
 * AEOS validates representations, not values. It answers:
 * "Is this AES structurally and representationally valid?"
 *
 * AEOS MUST NOT:
 * - Mutate the input AES or schema
 * - Resolve references
 * - Coerce values
 * - Compare numeric magnitudes
 * - Inject defaults
 *
 * @param aes - Assignment Event Stream (readonly)
 * @param schema - AEOS Schema v1 (readonly)
 * @param options - Validation options
 * @returns ResultEnvelope (never contains AES)
 */
export function validate(
    aes: AES,
    schema: SchemaV1,
    options: ValidateOptions = {}
): ResultEnvelope {
    return validateBody(aes, schema, options, false);
}

/** Internal bridge for explicit decoded portable AES/Telex entry points. */
export function validatePortableAes(
    aes: readonly PortableAesBodyEvent[], schema: SchemaV1, options: ValidateOptions = {},
): ResultEnvelope {
    return validateBody(aes, schema, options, true);
}

function validateBody(
    aes: AES, schema: SchemaV1, options: ValidateOptions, propertyTopology: boolean,
): ResultEnvelope {
    const trailingSeparatorPolicy = options.trailingSeparatorDelimiterPolicy ?? 'off';
    // Phase 0 guardrail: inputs are readonly, we never mutate
    // TypeScript enforces this at compile time via readonly types

    // TODO: Phase 7 - String form constraints
    // Phase 8a: schema-side datatype label allowlist during rule indexing
    // Phase 8b: datatype-wide semantic rules via schema.datatype_rules
    // TODO: Phase 9 - Guarantees

    // Phase 1: Envelope plumbing
    const ctx = createDiagContext();
    const resourcePolicy = resolveResourcePolicy(schema.resource_policy, options.resourcePolicy, ctx);
    if (ctx.errors.length > 0) {
        return createFailingEnvelope(ctx.errors, ctx.warnings, {});
    }
    if (aes.length > resourcePolicy.max_events) {
        emitResourceError(ctx, '$', `AES event count ${aes.length} exceeds max_events ${resourcePolicy.max_events}`);
    }
    if (schema.rules.length > resourcePolicy.max_rules) {
        emitResourceError(ctx, '$', `Schema rule count ${schema.rules.length} exceeds max_rules ${resourcePolicy.max_rules}`);
    }
    inspectSchemaResourceShape(schema, resourcePolicy, ctx);
    if (ctx.errors.length > 0) {
        return createFailingEnvelope(ctx.errors, ctx.warnings, {});
    }

    // Phase 3: (moved to run after Phase 2)

    // Helpers: format canonical path (local, no runtime AEON deps)
    function formatCanonicalPath(path: any): string {
        if (typeof path === 'string') return path;
        if (!path || !Array.isArray(path.segments)) return '$';
        let result = '';
        for (const segment of path.segments) {
            switch (segment.type) {
                case 'root':
                    result = '$';
                    break;
                case 'header':
                    result += '.<"aeon">';
                    break;
                case 'member':
                    if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(segment.key)) {
                        result += `.${segment.key}`;
                    } else {
                        result += formatQuotedMemberSegment(segment.key);
                    }
                    break;
                case 'index':
                    result += `[${String(segment.index)}]`;
                    break;
                default:
                    break;
            }
        }
        return result;
    }

    function toTuple(span: any): [number, number] | null {
        if (!span) return null;
        if (typeof span === 'string') {
            const match = span.match(/^(0|[1-9][0-9]*):(0|[1-9][0-9]*)$/u);
            return match === null ? null : [Number(match[1]), Number(match[2])];
        }
        if (Array.isArray(span) && span.length === 2 && typeof span[0] === 'number') return span as [number, number];
        if (span.start && span.end && typeof span.start.offset === 'number') return spanToTuple(span);
        return null;
    }

    function decodeSeparatorChars(datatype: string | undefined): string[] {
        if (!datatype) return [];
        if (datatypeBase(datatype).toLowerCase() !== 'sep') return [];
        return parseClarifierValues(datatype).filter((value): value is string => typeof value === 'string');
    }

    // Phase 2 — Baseline invariants
    const seen = new Map<string, any>();
    const eventsByPath = new Map<string, EventInfo>();
    const containerArity = new Map<string, number>();

    function hydrateIndexedFallback(basePath: string, value: any, fallbackSpan: [number, number] | null): void {
        const isContainer = value?.type === 'TupleLiteral' || value?.type === 'ListLiteral' || value?.type === 'ListNode' || value?.type === 'NodeLiteral';
        const elements = Array.isArray(value?.elements) ? value.elements : Array.isArray(value?.children) ? value.children : null;
        if (!isContainer || !elements) return;
        for (let i = 0; i < elements.length; i++) {
            const elementPath = `${basePath}[${i}]`;
            if (eventsByPath.has(elementPath)) continue;
            const element = elements[i];
            const attributes = buildAttributeInfoMap(element?.attributes);
            const info: EventInfo = {
                fallback: true,
                ...(typeof element?.structuralId === 'string' ? { identity: element.structuralId } : {}),
                ...(element?.type === 'NodeLiteral' ? {nodeTag: element.tag} : {}),
                type: typeof element?.type === 'string' ? element.type : 'Unknown',
                raw: typeof element?.raw === 'string' ? element.raw : '',
                value: typeof element?.value === 'string' ? element.value : '',
                span: toTuple(element?.span) ?? fallbackSpan,
                ...(Array.isArray(element?.path) ? { referencePath: element.path as readonly (string | number | { readonly type: 'attr'; readonly key: string })[] } : {}),
                ...(attributes ? { attributes } : {}),
            };
            eventsByPath.set(elementPath, info);
            addAttributeEvents(elementPath, attributes, true);
        }
    }

    function buildAttributeInfoMap(attributes: ReadonlyMap<string, unknown> | Record<string, unknown> | undefined): ReadonlyMap<string, AttributeInfo> | undefined {
        const sourceEntries = attributes instanceof Map
            ? Array.from(attributes.entries())
            : attributes && typeof attributes === 'object'
                ? Object.entries(attributes)
                : [];
        if (sourceEntries.length === 0) return undefined;
        const mapped = new Map<string, AttributeInfo>();
        for (const [key, entry] of sourceEntries) {
            const valueNode = (entry as any)?.value;
            const nestedAttributes = buildAttributeInfoMap((entry as any)?.annotations as ReadonlyMap<string, unknown> | Record<string, unknown> | undefined);
            const info: AttributeInfo = {
                ...(typeof (entry as any)?.structuralId === 'string' ? { identity: (entry as any).structuralId as string } : {}),
                ...(valueNode?.type === 'NodeLiteral' ? {nodeTag: valueNode.tag} : {}),
                type: typeof valueNode?.type === 'string' ? valueNode.type : 'Unknown',
                raw: typeof valueNode?.raw === 'string' ? valueNode.raw : '',
                value: typeof valueNode?.value === 'string' ? valueNode.value : '',
                ...(typeof (entry as any)?.datatype === 'string' ? { datatype: (entry as any).datatype as string } : {}),
                span: toTuple(valueNode?.span),
                ...(nestedAttributes ? { attributes: nestedAttributes } : {}),
            };
            mapped.set(String(key), info);
        }
        return mapped;
    }

    function addAttributeEvents(basePath: string, attributes: ReadonlyMap<string, AttributeInfo> | undefined, fallback?: true): void {
        if (!attributes) return;
        for (const [key, attribute] of attributes.entries()) {
            const attributePath = appendAttributePath(basePath, key);
            const existing = eventsByPath.get(attributePath);
            if (fallback && existing && !existing.fallback) continue;
            eventsByPath.set(attributePath, {
                ...(fallback ? { fallback } : {}),
                ...(attribute.identity !== undefined ? { identity: attribute.identity } : {}),
                type: attribute.type,
                raw: attribute.raw,
                value: attribute.value,
                ...(attribute.datatype !== undefined ? { datatype: attribute.datatype } : {}),
                span: attribute.span,
                ...(attribute.attributes ? { attributes: attribute.attributes } : {}),
            });
            addAttributeEvents(attributePath, attribute.attributes, fallback);
        }
    }

    for (let i = 0; i < aes.length; i++) {
        const event = aes[i] as any;
        const pathStr = formatCanonicalPath(event.path);
        const portable = isPortableTelexRecord(event);
        if (pathStr.length > resourcePolicy.max_path_length) {
            emitResourceError(ctx, pathStr, `Path length ${pathStr.length} exceeds max_path_length ${resourcePolicy.max_path_length}`, toTuple(event.span));
        }

        if (Array.isArray(event.path?.segments)) {
            for (const seg of event.path.segments) {
                if (seg?.type === 'index') {
                    const idx = seg.index;
                    const validNumeric = typeof idx === 'number' && Number.isInteger(idx) && idx >= 0;
                    if (!validNumeric) {
                        emitError(ctx, createDiag(pathStr, toTuple(event.span), `Invalid index segment format at ${pathStr}`, ErrorCodes.INVALID_INDEX_FORMAT));
                    }
                }
            }
        }

        // Uniqueness
        if (seen.has(pathStr)) {
            const spanTuple = toTuple(event.span);
            const diag = createDiag(pathStr, spanTuple, `Duplicate binding: ${pathStr}`, ErrorCodes.DUPLICATE_BINDING);
            emitError(ctx, diag);
        } else {
            seen.set(pathStr, event.span);
            // Collect event info for Phase 5-7 checks
            if (portable) {
                const value = typeof event.value === 'string' ? event.value : '';
                const datatype = portableDatatype(event);
                const info: EventInfo = {
                    ...(typeof event.identity === 'string' ? { identity: event.identity } : {}),
                    ...(event.kind === 'NodeLiteral' ? {nodeTag: event.tag} : {}),
                    type: event.kind,
                    raw: value,
                    value,
                    ...(datatype !== undefined ? { datatype } : {}),
                    span: toTuple(event.span),
                    ...((event.kind === 'CloneReference' || event.kind === 'PointerReference')
                        && typeof event.value === 'string'
                        ? { referencePath: parsePortableReferencePath(event.value) }
                        : {}),
                };
                eventsByPath.set(pathStr, info);
            } else if (event.value && typeof event.value.type === 'string') {
                const attributes = buildAttributeInfoMap(event.annotations);
                const info: EventInfo = {
                    ...(typeof event.structuralId === 'string' ? { identity: event.structuralId } : {}),
                    ...(event.value.type === 'NodeLiteral' && 'tag' in event.value ? {nodeTag: event.value.tag} : {}),
                    type: event.value.type,
                    raw: typeof event.value.raw === 'string' ? event.value.raw : '',
                    value: typeof event.value.value === 'string' ? event.value.value : '',
                    ...(typeof event.datatype === 'string' ? { datatype: event.datatype } : {}),
                    span: toTuple(event.span),
                    ...(Array.isArray(event.value.path) ? { referencePath: event.value.path as readonly (string | number | { readonly type: 'attr'; readonly key: string })[] } : {}),
                    ...(attributes ? { attributes } : {}),
                };
                eventsByPath.set(pathStr, info);
                addAttributeEvents(pathStr, attributes);
                if ((event.value.type === 'TupleLiteral' || event.value.type === 'ListLiteral' || event.value.type === 'ListNode')
                    && Array.isArray((event.value as any).elements)) {
                    containerArity.set(pathStr, (event.value as any).elements.length);
                    if ((event.value as any).elements.length > resourcePolicy.max_container_children_default) {
                        emitResourceError(ctx, pathStr, `Container child count ${(event.value as any).elements.length} exceeds max_container_children_default ${resourcePolicy.max_container_children_default}`, toTuple(event.span));
                    }
                    hydrateIndexedFallback(pathStr, event.value, toTuple(event.span));
                } else if (event.value.type === 'ObjectNode' && Array.isArray((event.value as any).bindings)) {
                    containerArity.set(pathStr, (event.value as any).bindings.length);
                    if ((event.value as any).bindings.length > resourcePolicy.max_container_children_default) {
                        emitResourceError(ctx, pathStr, `Container child count ${(event.value as any).bindings.length} exceeds max_container_children_default ${resourcePolicy.max_container_children_default}`, toTuple(event.span));
                    }
                } else if (event.value.type === 'NodeLiteral' && Array.isArray((event.value as any).children)) {
                    containerArity.set(pathStr, (event.value as any).children.length);
                    if ((event.value as any).children.length > resourcePolicy.max_container_children_default) {
                        emitResourceError(ctx, pathStr, `Container child count ${(event.value as any).children.length} exceeds max_container_children_default ${resourcePolicy.max_container_children_default}`, toTuple(event.span));
                    }
                    hydrateIndexedFallback(pathStr, event.value, toTuple(event.span));
                }
            }
        }

        // Register index even for first occurrence
    }
    hydratePortableAttributes(eventsByPath, aes);
    hydratePortableContainerArities(aes, containerArity, resourcePolicy, ctx, toTuple);
    for (const [path, info] of eventsByPath) {
        enforceStringLengthResourceBudget(info, path, resourcePolicy, ctx);
    }

    // Optional separator literal trailing-delimiter policy
    if (trailingSeparatorPolicy !== 'off') {
        for (const event of aes as readonly any[]) {
            const portable = isPortableTelexRecord(event);
            const kind = portable ? event.kind : event?.value?.type;
            if (kind !== 'SeparatorLiteral') continue;
            const payload = portable
                ? (typeof event.value === 'string' ? event.value : '')
                : (typeof event.value.value === 'string' ? event.value.value : '');
            if (payload.length === 0) continue;

            const separators = decodeSeparatorChars(portable
                ? portableDatatype(event)
                : (typeof event.datatype === 'string' ? event.datatype : undefined));
            if (separators.length === 0) continue;

            const lastChar = payload[payload.length - 1]!;
            if (!separators.includes(lastChar)) continue;

            const pathStr = formatCanonicalPath(event.path);
            const diag = createDiag(
                pathStr,
                toTuple(event.span),
                `Separator literal payload ends with declared separator '${lastChar}'`,
                ErrorCodes.TRAILING_SEPARATOR_DELIMITER
            );
            if (trailingSeparatorPolicy === 'warn') emitWarning(ctx, diag);
            else emitError(ctx, diag);
        }
    }

    // Phase 3: Build rule index from schema (run after baseline invariants)
    const errorCountBeforeSchemaIndex = ctx.errors.length;
    const ruleIndex = buildRuleIndex(schema, ctx);
    if (ctx.errors.length > errorCountBeforeSchemaIndex) {
        return createFailingEnvelope(ctx.errors, ctx.warnings, {});
    }
    const identityState: IdentitySelectorState = {limit: resourcePolicy.max_identity_inspections, inspections: 0, cache: new Map(), propertyTopology, originalPaths: propertyTopology ? new Set(aes.flatMap(event => typeof event.path === 'string' ? [event.path] : [])) : undefined, propertyLimit: resourcePolicy.max_property_inspections, propertyInspections: 0, propertySelectors: new Set(), selectorRuleBatches: [], selectorRuleCounts: new Map(), selectorCheckErrors: 0};
    const selectorExpansionBudget = { count: 0, incompleteCandidate: false };
    const plannedSelectorMatches = new Map<SchemaRule, ReadonlySet<string>>();
    const expandedRuleIndex = expandSelectorRules(
        ruleIndex, schema, eventsByPath, ctx, resourcePolicy, selectorExpansionBudget, identityState, plannedSelectorMatches,
    );
    if (selectorExpansionBudget.incompleteCandidate) {
        return createFailingEnvelope(ctx.errors, ctx.warnings, {});
    }
    const effectiveRuleIndex = mergeDatatypeRules(expandedRuleIndex, schema.datatype_rules, eventsByPath);

    // Phase 4: Presence checks (required fields)
    const boundPaths = new Set(eventsByPath.keys());
    checkPresence(effectiveRuleIndex, boundPaths, ctx);
    checkWorldPolicy(
        schema, aes as readonly { key?: string; path?: unknown; span?: unknown }[],
        boundPaths, eventsByPath, ctx, identityState, plannedSelectorMatches,
    );

    const ruleBatches = [effectiveRuleIndex, ...identityState.selectorRuleBatches.map(batch =>
        mergeDatatypeRules(batch, schema.datatype_rules, eventsByPath, expandedRuleIndex))];
    const checkedBatches: {rules: RuleIndex; events: ReadonlyMap<string, EventInfo>}[] = [];
    for (const [batchIndex, batch] of ruleBatches.entries()) {
        // Phase 5: Type checks (literal kind)
        checkReferenceForms(batchIndex === 0 ? schema : {...schema, reference_policy: 'allow'}, batch, eventsByPath, ctx);

        const effectiveEventsByPath = resolveReferenceFormEvents(batch, eventsByPath, resourcePolicy, ctx, batchIndex > 0);
        const selectedRuleIndex = selectAnyOfRules(batch, effectiveEventsByPath, ctx, schema.datatype_rules);
        checkTypes(selectedRuleIndex, effectiveEventsByPath, ctx, batchIndex === 0 ? effectiveEventsByPath : eventsByPath);

        // Phase 5b: core v1 arity/cardinality checks for tuple/list/node containers
        for (const [path, rule] of selectedRuleIndex) {
            const { length_exact, min_children, max_children } = rule.constraints;
            if (length_exact === undefined && min_children === undefined && max_children === undefined) continue;
            const actualLength = containerArity.get(path);
            if (actualLength === undefined) continue;
            const span = eventsByPath.get(path)?.span ?? null;
            if (typeof length_exact === 'number' && actualLength !== length_exact) {
                emitError(ctx, createDiag(
                    path,
                    span,
                    `Container cardinality mismatch: expected exactly ${length_exact} children, got ${actualLength}`,
                    ErrorCodes.TUPLE_ARITY_MISMATCH
                ));
            }
            if (typeof min_children === 'number' && actualLength < min_children) {
                emitError(ctx, createDiag(
                    path,
                    span,
                    `Container cardinality mismatch: expected at least ${min_children} children, got ${actualLength}`,
                    ErrorCodes.CONTAINER_CARDINALITY_MISMATCH
                ));
            }
            if (typeof max_children === 'number' && actualLength > max_children) {
                emitError(ctx, createDiag(
                    path,
                    span,
                    `Container cardinality mismatch: expected at most ${max_children} children, got ${actualLength}`,
                    ErrorCodes.CONTAINER_CARDINALITY_MISMATCH
                ));
            }
        }

        checkLexicalLiteralConstraints(selectedRuleIndex, effectiveEventsByPath, ctx);

        // Phase 5c: constraints that widen NumberLiteral type acceptance to infinity/NaN
        for (const [path, rule] of selectedRuleIndex) {
            const event = effectiveEventsByPath.get(path);
            if (!event) continue;
            if (event.type === 'InfinityLiteral' && rule.constraints.allow_infinity !== true) {
                continue;
            }
            if (event.type === 'NaNLiteral' && rule.constraints.allow_nan !== true) {
                continue;
            }
            if ((event.type === 'InfinityLiteral' || event.type === 'NaNLiteral')
                && rule.constraints.type !== undefined
                && !isNumericExpectedType(rule.constraints.type)) {
                const span = eventsByPath.get(path)?.span ?? null;
                emitError(ctx, createDiag(
                    path,
                    span,
                    `Type mismatch: expected ${rule.constraints.type}, got ${event.type}`,
                    ErrorCodes.TYPE_MISMATCH
                ));
            }
        }

        // Phase 6: Numeric form constraints (sign, digit count)
        checkNumericForm(selectedRuleIndex, effectiveEventsByPath, ctx);

        // Phase 7: String form constraints (length, pattern)
        checkStringForm(selectedRuleIndex, effectiveEventsByPath, ctx);
        checkPatterns(selectedRuleIndex, effectiveEventsByPath, ctx);
        checkedBatches.push({rules: selectedRuleIndex, events: effectiveEventsByPath});
    }
    function* selectedRuleEntries(): Generator<[string, SchemaRule]> {
        for (const batch of checkedBatches) yield* batch.rules;
    }
    const primaryEvents = checkedBatches[0]!.events;
    checkAttributePolicy(schema, selectedRuleEntries(), primaryEvents, ctx);
    for (const batch of checkedBatches) checkAttributeConstraints(batch.rules, batch.events, schema.datatype_rules, ctx);
    checkDatatypeRules(schema.datatype_rules, primaryEvents, ctx);

    if (ctx.errors.length > 0) {
        return createFailingEnvelope(ctx.errors, ctx.warnings, {});
    }

    // Phase 9: Guarantees (advisory, non-semantic)
    const guarantees: Record<string, readonly string[]> = {};

    // Helper: add a tag to a path's guarantee list
    function addGuarantee(path: string, tag: string) {
        const existing = guarantees[path];
        const list = existing ? [...existing] : [];
        if (!list.includes(tag)) list.push(tag);
        guarantees[path] = list;
    }

    // Mark presence for all bound paths
    for (const p of Array.from(boundPaths)) {
        addGuarantee(p, 'present');
    }

    // Representation guarantees based on literal forms
    const intRe = /^[+-]?\d+$/;
    const floatRe = /^[+-]?(?:\d+\.\d*|\d*\.\d+|\d+)(?:[eE][+-]?\d+)?$/;

    for (const [path, info] of eventsByPath.entries()) {
        const t = info.type;
        const raw = typeof info.raw === 'string' ? info.raw : '';
        const val = typeof info.value === 'string' ? info.value : '';

        if (t === 'NumberLiteral') {
            if (intRe.test(raw)) addGuarantee(path, 'integer-representable');
            if (floatRe.test(raw)) addGuarantee(path, 'float-representable');
        } else if (t === 'StringLiteral' || t === 'ProseLiteral') {
            if (intRe.test(val)) addGuarantee(path, 'integer-representable');
            if (floatRe.test(val)) addGuarantee(path, 'float-representable');
            if (val === 'true' || val === 'false') addGuarantee(path, 'boolean-representable');
            if (val.length > 0) addGuarantee(path, 'non-empty-string');
        } else if (t === 'BooleanLiteral') {
            addGuarantee(path, 'boolean-representable');
        }
    }

    return createPassingEnvelope(guarantees, ctx.warnings);
}

function checkWorldPolicy(
    schema: SchemaV1,
    aes: readonly { key?: string; path?: unknown; span?: unknown; sourcePlane?: 'header' | 'body' }[],
    boundPaths: ReadonlySet<string>,
    eventsByPath: ReadonlyMap<string, EventInfo>,
    ctx: ReturnType<typeof createDiagContext>,
    identityState: IdentitySelectorState,
    plannedSelectorMatches: ReadonlyMap<SchemaRule, ReadonlySet<string>>,
): void {
    if ((schema.world ?? 'open') !== 'closed') return;

    const exactPaths = new Set<string>();
    const selectorMatches = new Map<string, ReadonlySet<string> | null>();
    const matchedSets = new Set<ReadonlySet<string>>();
    for (const rule of schema.rules) {
        if (typeof rule.path === 'string' && rule.path.length > 0) {
            exactPaths.add(rule.path);
            continue;
        }
        if (typeof rule.selector !== 'string' || rule.selector.length === 0) continue;
        let matched = plannedSelectorMatches.get(rule);
        if (matched === undefined) {
            if (!selectorMatches.has(rule.selector)) {
                selectorMatches.set(rule.selector, resolveSansaSelectorPathSet(rule.selector, eventsByPath, ctx, identityState));
            }
            matched = selectorMatches.get(rule.selector) ?? undefined;
        }
        if (matched) matchedSets.add(matched);
    }
    const selectorPaths = [...matchedSets];
    for (const event of aes) {
        const path = formatCanonicalPathLocal(event.path);
        if (event.sourcePlane === 'header' || path.startsWith('$.<"aeon">.')) continue;
        if (!boundPaths.has(path)) continue;
        if (exactPaths.has(path) || selectorPaths.some(matches => matches.has(path))) continue;
        emitError(ctx, createDiag(
            path,
            toTupleLocal(event.span),
            `Binding '${path}' is not allowed by closed-world schema`,
            ErrorCodes.UNEXPECTED_BINDING
        ));
    }
}

function resolveReferenceFormEvents(
    ruleIndex: ReadonlyMap<string, { constraints: ConstraintsV1 }>,
    eventsByPath: ReadonlyMap<string, EventInfo>,
    resourcePolicy: Required<ResourcePolicyV1>,
    ctx: ReturnType<typeof createDiagContext>,
    selectedOnly = false,
): ReadonlyMap<string, EventInfo> {
    const resolved = selectedOnly ? new Map<string, EventInfo>() : new Map(eventsByPath);
    if (selectedOnly) for (const path of ruleIndex.keys()) {
        const event = eventsByPath.get(path);
        if (event) resolved.set(path, event);
    }
    for (const [path, rule] of ruleIndex.entries()) {
        if ((rule.constraints as any).resolve_reference_form !== true) continue;
        const event = eventsByPath.get(path);
        if (!event || !isReferenceType(event.type) || !event.referencePath) continue;
        const resolutionState = { exhausted: false };
        const terminal = resolveTerminalReferenceEvent(event, eventsByPath, new Set<string>(), resourcePolicy.max_reference_resolution_steps, resolutionState);
        if (!terminal) {
            if (resolutionState.exhausted) {
                emitResourceError(ctx, path, `Reference resolution exceeded max_reference_resolution_steps ${resourcePolicy.max_reference_resolution_steps}`, event.span);
            }
            resolved.delete(path);
            continue;
        }
        resolved.set(path, {
            ...terminal,
            span: event.span,
        });
    }
    return resolved;
}

function expandSelectorRules(
    ruleIndex: RuleIndex,
    schema: SchemaV1,
    eventsByPath: ReadonlyMap<string, EventInfo>,
    ctx: ReturnType<typeof createDiagContext>,
    resourcePolicy: Required<ResourcePolicyV1>,
    expansionBudget: { count: number; incompleteCandidate: boolean },
    identityState: IdentitySelectorState,
    plannedSelectorMatches: Map<SchemaRule, ReadonlySet<string>>,
): RuleIndex {
    const expanded = new Map(ruleIndex);
    const requiredParts = new Map<string, NonNullable<ReturnType<typeof requiredSelectorParts>>>();
    for (const rule of schema.rules) {
        const { selector, constraints } = rule;
        if (selector === undefined || requiredParts.has(selector)) continue;
        if (constraints.required !== true) continue;
        const parts = requiredSelectorParts(selector);
        if (parts) requiredParts.set(selector, parts);
    }
    const requiredPrefixes = new Map<string, ReadonlySet<string>>();
    const ordinaryMatches = new Map<string, ReadonlySet<string>>();
    const countedMatches = new Map<string, ReadonlySet<string>>();
    const primaryCandidates = new Set<string>();
    for (const rule of schema.rules) {
        if (typeof rule.selector !== 'string' || rule.selector.length === 0) continue;
        if (typeof rule.path === 'string' && rule.path.length > 0) continue;
        const { required, find_at_least, find_at_most } = rule.constraints;
        const each = required === true;
        const counted = find_at_least !== undefined || find_at_most !== undefined;
        const candidate = each || counted;
        const parts = requiredParts.get(rule.selector);
        const selection = parts?.prefix ?? rule.selector;
        const matchCache = counted ? countedMatches : ordinaryMatches;
        const cachedFields = parts && !each ? matchCache.get(rule.selector) : undefined;
        const resolvedPaths = cachedFields ?? (parts ? requiredPrefixes.get(selection) : undefined) ??
            resolveSansaSelectorPathSet(selection, eventsByPath, ctx, identityState, rule.selector, parts !== undefined);
        const fields = (parts || counted) && !cachedFields ? new Set<string>() : undefined;
        if (fields || cachedFields) plannedSelectorMatches.set(rule, cachedFields ?? fields!);
        if (resolvedPaths === null) continue;
        if (parts && !cachedFields) requiredPrefixes.set(selection, resolvedPaths);
        const propertySelector = identityState.propertySelectors.has(selection);
        const originalPaths = candidate || propertySelector ? identityState.originalPaths : undefined;
        const fieldExists = (path: string) =>
            eventsByPath.has(path) && (!originalPaths || originalPaths.has(path));
        let count = 0;
        for (const path of resolvedPaths) {
            const actualPath = parts && !cachedFields ? path + parts.suffix : path;
            const present = fieldExists(actualPath);
            const parent = each && parts ? eventsByPath.get(path) : undefined;
            const eligible = parent && parts && !parent.fallback && fieldExists(path) && admitsRequiredChild(parent.type, parts.childSpace);
            if (!present && !eligible) continue;
            expansionBudget.count += 1;
            if (expansionBudget.count > resourcePolicy.max_selector_expansions) {
                emitResourceError(ctx, rule.selector, `Selector expansion count exceeds max_selector_expansions ${resourcePolicy.max_selector_expansions}`);
                expansionBudget.incompleteCandidate = parts !== undefined || candidate;
                return expanded;
            }
            if (!present) {
                emitError(ctx, createDiag(actualPath, null, `Missing required field: ${actualPath}`, ErrorCodes.MISSING_REQUIRED_FIELD));
                identityState.selectorCheckErrors++;
                continue;
            }
            count++;
            fields?.add(actualPath);
            const existing = expanded.get(actualPath);
            const matchedRule = { ...rule, path: actualPath };
            if (!existing) {
                expanded.set(actualPath, matchedRule);
                if (candidate) primaryCandidates.add(actualPath);
                continue;
            }

            let additional: SchemaRule;
            if (!candidate && primaryCandidates.delete(actualPath)) {
                // Let the first ordinary rule keep precedence over later ordinary rules.
                expanded.set(actualPath, matchedRule);
                additional = existing;
            } else if (candidate || propertySelector) {
                additional = matchedRule;
            } else {
                continue;
            }
            const layer = identityState.selectorRuleCounts.get(actualPath) ?? 0;
            identityState.selectorRuleCounts.set(actualPath, layer + 1);
            (identityState.selectorRuleBatches[layer] ??= new Map()).set(actualPath, additional);
        }
        if (parts && !each && fields) matchCache.set(rule.selector, fields);
        if (counted &&
            (count < (find_at_least ?? 0) || count > (find_at_most ?? SELECTOR_COUNT_MAX))) {
            emitError(ctx, createDiag(rule.selector, null,
                `Selector found ${count} matches outside ${find_at_least ?? 0} through ${find_at_most ?? SELECTOR_COUNT_MAX}`,
                ErrorCodes.SELECTOR_CARDINALITY_MISMATCH));
            identityState.selectorCheckErrors++;
        }
    }
    return expanded;
}

function selectAnyOfRules(
    ruleIndex: RuleIndex,
    eventsByPath: ReadonlyMap<string, EventInfo>,
    ctx: ReturnType<typeof createDiagContext>,
    datatypeRules: SchemaV1['datatype_rules'],
): RuleIndex {
    const selected = new Map(ruleIndex);
    for (const [path, rule] of ruleIndex.entries()) {
        if (!Array.isArray(rule.constraints.any_of)) continue;
        const event = eventsByPath.get(path);
        if (!event) continue;
        const outer = withoutAnyOf(rule.constraints);
        // Evaluate each candidate's attribute map independently. A shallow
        // merge with a shared map would drop one side of the conjunction.
        function match(candidate: ConstraintsV1): boolean {
            if (!constraintBranchMatchesEvent(candidate, event!)) return false;
            if (candidate.attributes || candidate.closed_attributes) {
                const probe = createDiagContext();
                validateAttributeMap(path, event!.attributes, candidate, datatypeRules, probe);
                if (probe.errors.length) return false;
            }
            return !candidate.any_of || candidate.any_of.some(match);
        }
        const branch = rule.constraints.any_of.find(match);
        if (!branch) {
            emitError(ctx, createDiag(
                path,
                event.span,
                `Value does not match any allowed constraint branch at ${path}`,
                ErrorCodes.TYPE_MISMATCH
            ));
            selected.set(path, { ...rule, constraints: outer });
            continue;
        }
        selected.set(path, { ...rule, constraints: { ...branch, ...outer } });
    }
    return selected;
}

function withoutAnyOf(constraints: ConstraintsV1): ConstraintsV1 {
    const { any_of: _anyOf, ...rest } = constraints;
    return rest;
}

function patternMatches(pattern: string | undefined, value: string): boolean {
    return matchesPortablePattern(pattern, value);
}

function constraintBranchMatchesEvent(
    constraints: ConstraintsV1,
    event: EventInfo,
): boolean {
    if (constraints.type_is !== undefined) {
        const containerOk = constraints.type_is === 'list'
            ? (event.type === 'ListLiteral' || event.type === 'ListNode')
            : event.type === 'TupleLiteral';
        if (!containerOk) return false;
    }
    if (constraints.type !== undefined && !constraintTypeMatches(event.type, constraints.type, event.raw, constraints)) {
        return false;
    }
    if (constraints.datatype !== undefined && event.datatype !== constraints.datatype) {
        return false;
    }
    if (event.type === 'NullLiteral' && !nullValueMatches(event.value, constraints)) {
        return false;
    }
    if (event.type === 'ToggleLiteral' && constraints.toggle_pair !== undefined && constraints.toggle_pair !== 'any') {
        const value = (event.raw || event.value).toLowerCase();
        const allowed = constraints.toggle_pair === 'yes_no'
            ? ['yes', 'no']
            : constraints.toggle_pair === 'on_off'
                ? ['on', 'off']
                : [];
        if (allowed.length > 0 && !allowed.includes(value)) return false;
    }
    if (isStringType(event.type)) {
        const valueLength = event.value.length;
        if (constraints.min_length !== undefined && valueLength < constraints.min_length) return false;
        if (constraints.max_length !== undefined && valueLength > constraints.max_length) return false;
        if (!patternMatches(constraints.pattern, event.value)) return false;
    }
    if (hasDigitFormConstraints(constraints) && isDigitFormLiteral(event.type)) {
        const digitCount = countFormDigits(event.type, event.raw);
        if (constraints.sign === 'unsigned' && isFormNegative(event.raw)) return false;
        if (constraints.min_digits !== undefined && digitCount < constraints.min_digits) return false;
        if (constraints.max_digits !== undefined && digitCount > constraints.max_digits) return false;
        if (event.type === 'RadixLiteral' && constraints.radix !== undefined && !radixConstraintMatches(event.datatype, event.raw, constraints)) return false;
        if (constraints.min_value !== undefined || constraints.max_value !== undefined) {
            const normalized = normalizeRangeLiteral(event.type, event.raw);
            if (normalized === null) return false;
            if (constraints.min_value !== undefined && compareNumericValues(normalized, constraints.min_value) === -1) return false;
            if (constraints.max_value !== undefined && compareNumericValues(normalized, constraints.max_value) === 1) return false;
        }
    }
    return true;
}

function resolveTerminalReferenceEvent(
    event: EventInfo,
    eventsByPath: ReadonlyMap<string, EventInfo>,
    activePaths: Set<string>,
    remainingSteps: number,
    state: { exhausted: boolean },
): EventInfo | null {
    if (!isReferenceType(event.type) || !event.referencePath) {
        return event;
    }
    if (remainingSteps <= 0) {
        state.exhausted = true;
        return null;
    }

    const targetPath = formatReferenceLookupPath(event.referencePath);
    if (activePaths.has(targetPath)) {
        return null;
    }
    const target = eventsByPath.get(targetPath);
    if (!target) {
        return null;
    }

    activePaths.add(targetPath);
    const resolved = isReferenceType(target.type)
        ? resolveTerminalReferenceEvent(target, eventsByPath, activePaths, remainingSteps - 1, state)
        : target;
    activePaths.delete(targetPath);
    return resolved;
}

function formatReferenceLookupPath(
    segments: readonly (string | number | { readonly type: 'attr'; readonly key: string })[],
): string {
    if (segments.length === 0) return '$';
    let out = '$';
    for (const segment of segments) {
        if (typeof segment === 'number') {
            out += `[${segment}]`;
            continue;
        }
        if (typeof segment === 'string') {
            out += /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(segment)
                ? `.${segment}`
                : formatQuotedMemberSegment(segment);
            continue;
        }
        out = appendAttributePath(out, segment.key);
    }
    return out;
}

function matchesAllowedPath(actualPath: string, allowedPath: string): boolean {
    return actualPath === allowedPath;
}

function resolveSansaSelectorPathSet(
    selector: string,
    eventsByPath: ReadonlyMap<string, EventInfo>,
    ctx: ReturnType<typeof createDiagContext>,
    identityState: IdentitySelectorState,
    diagnosticPath = selector,
    includeScaffolds = false,
): ReadonlySet<string> | null {
    const parsed = selector.includes('\\') || selector.includes('&') ? parseAddress(selector) : undefined;
    const hasIdentity = parsed?.ok === true && parsed.address.selectors.some(s => s.type === 'childIdentity');
    const hasProperty = parsed?.ok === true && parsed.address.selectors.some(s => s.type === 'propertyFilter');
    if (hasProperty) identityState.propertySelectors.add(selector);
    if (hasProperty && !identityState.propertyTopology) {
        emitError(ctx, createDiag(diagnosticPath, null, 'Property selectors require the portable AES/Telex validation entry point', ErrorCodes.INVALID_SCHEMA_POLICY));
        return null;
    }
    // Reuse prior resolutions even after a selector or resource failure.
    const cached = hasIdentity || hasProperty;
    if (cached && identityState.cache.has(selector)) {
        const matches = identityState.cache.get(selector);
        return (includeScaffolds ? matches?.withScaffolds : matches?.actual) ?? null;
    }
    // A missing field or count mismatch does not prevent resolving an independent rule.
    if (hasProperty && ctx.errors.length > identityState.selectorCheckErrors) return null;
    const namespace = hasProperty
        ? (identityState.propertyNamespace ??= createAeosSansaResolveNamespace(eventsByPath, identityState, true))
        : hasIdentity
        ? (identityState.namespace ??= createAeosSansaResolveNamespace(eventsByPath, identityState))
        : createAeosSansaResolveNamespace(eventsByPath);
    const result = resolveAddress(selector, namespace, cached ? {
        maxIdentityInspections: Math.max(0, identityState.limit - identityState.inspections),
        maxPropertyInspections: Math.max(0, identityState.propertyLimit - identityState.propertyInspections),
    } : undefined);
    if (!result.ok) {
        const first = result.errors[0];
        emitError(ctx, createDiag(
            diagnosticPath,
            null,
            first ? `Invalid or unsupported SANSA selector: ${first.message}` : `Invalid or unsupported SANSA selector: ${diagnosticPath}`,
            ErrorCodes.INVALID_SCHEMA_POLICY,
        ));
        if (cached) identityState.cache.set(selector, null);
        return null;
    }

    const actual = new Set<string>();
    const scaffolds: string[] = [];
    for (const { path } of result.bindings) {
        if (eventsByPath.has(path) && (!hasProperty || identityState.originalPaths?.has(path) === true)) {
            actual.add(path);
        } else if (cached || includeScaffolds) {
            scaffolds.push(path);
        }
    }
    const withScaffolds = scaffolds.length > 0 ? new Set([...actual, ...scaffolds]) : actual;
    if (cached) identityState.cache.set(selector, { actual, withScaffolds });
    return includeScaffolds ? withScaffolds : actual;
}

function createAeosSansaResolveNamespace(
    eventsByPath: ReadonlyMap<string, EventInfo>,
    identityState?: IdentitySelectorState,
    withProperties = false,
): SansaResolveNamespace<AeosSansaResolveBinding> {
    const root = buildAeosSansaResolveTree(eventsByPath, withProperties, withProperties ? identityState?.originalPaths : undefined);
    let properties: PropertyAccess<AeosSansaResolveBinding> | undefined;
    if (withProperties && identityState) {
        const parents = new Map<AeosSansaResolveBinding, AeosSansaResolveBinding | undefined>([[root, undefined]]);
        const pending = [root];
        while (pending.length) {
            const binding = pending.pop()!;
            // Canonical positional order is established once during namespace construction.
            binding.children.sort((a, b) => a.index !== undefined && b.index !== undefined ? a.index - b.index : 0);
            for (const child of binding.children) { parents.set(child, binding); pending.push(child); }
            if (binding.attributeSpace) { parents.set(binding.attributeSpace, binding); pending.push(binding.attributeSpace); }
        }
        const inside = (binding: AeosSansaResolveBinding, boundary: AeosSansaResolveBinding): boolean => {
            if (!parents.has(binding) || !parents.has(boundary)) return false;
            let current: AeosSansaResolveBinding | undefined = binding;
            while (current) { if (current === boundary) return true; current = parents.get(current); }
            return false;
        };
        properties = {
            scope(binding, context) {
                identityState.propertyInspections += 1;
                if (!inside(binding, context.scopeRoot) || !inside(context.evaluationRoot, context.scopeRoot)) return 'outside';
                return binding === context.scopeRoot ? 'root' : 'inside';
            },
            key: binding => binding.name,
            nodeKind: binding => binding.info?.type === 'NodeLiteral' ? 'NodeLiteral' : 'Other',
            nodeTag(binding) {
                const tag = binding.info?.nodeTag;
                if (tag !== undefined && typeof tag !== 'string') throw {type:'SansaPropertyAccessFault', kind:'invalidMetadata'};
                return tag;
            },
        };
    }
    return {
        root,
        ...(properties ? {properties} : {}),
        ...(identityState ? {identity: (binding: AeosSansaResolveBinding) => { identityState.inspections += 1; return binding.identity; }} : {}),
        children: (binding) => binding.children,
        member: (binding, name) => binding.children.find((child) => child.name === name),
        position: (binding, index) => binding.children.find((child) => child.index === index),
        attributeSpace: (binding) => binding.attributeSpace,
        name: (binding) => binding.name,
        index: (binding) => binding.index,
        semanticType: (binding) => binding.info?.datatype,
        representationKind: (binding) => binding.info?.type,
    };
}

function buildAeosSansaResolveTree(eventsByPath: ReadonlyMap<string, EventInfo>, portable = false, originalPaths?: ReadonlySet<string>): AeosSansaResolveBinding {
    const root: AeosSansaResolveBinding = { path: '$', children: [] };
    for (const [path, info] of [...eventsByPath.entries()].sort((a, b) => a[0].length - b[0].length)) {
        if (originalPaths === undefined || originalPaths.has(path)) insertAeosSansaResolvePath(root, path, info, portable);
    }
    return root;
}

function insertAeosSansaResolvePath(root: AeosSansaResolveBinding, path: string, info: EventInfo, portable: boolean): void {
    // Source event positions are not selector literals; keep their admitted range.
    const parsed = parseAddress(path, portable ? {maxPositionIndex: Number.MAX_SAFE_INTEGER} : undefined);
    if (!parsed.ok) return;
    if (parsed.address.root.kind !== 'absolute') return;

    let current = root;
    let currentPath = '$';
    for (const selector of parsed.address.selectors) {
        switch (selector.type) {
            case 'member':
                currentPath += formatMemberSelector(selector.name);
                current = getOrCreateChildBinding(current, currentPath, { name: selector.name });
                break;
            case 'position':
                currentPath += `[${selector.index}]`;
                current = getOrCreateChildBinding(current, currentPath, { index: selector.index });
                break;
            case 'attributeSpace':
                currentPath += '.@';
                current.attributeSpace ??= { path: currentPath, children: [] };
                current = current.attributeSpace;
                break;
            default:
                return;
        }
    }
    current.path = path;
    current.info = info;
    if (info.identity !== undefined) current.identity = info.identity;
}

function getOrCreateChildBinding(
    parent: AeosSansaResolveBinding,
    path: string,
    identity: { readonly name?: string; readonly index?: number },
): AeosSansaResolveBinding {
    const existing = parent.children.find((child) =>
        identity.name !== undefined
            ? child.name === identity.name
            : child.index === identity.index
    );
    if (existing) return existing;
    const child: AeosSansaResolveBinding = { path, children: [], ...identity };
    parent.children.push(child);
    return child;
}

function collectAllowedAttributePaths(ruleIndex: Iterable<[string, { constraints: ConstraintsV1 }]>): string[] {
    const allowed: string[] = [];
    function visit(basePath: string, constraints: ConstraintsV1): void {
        if (basePath.includes('.@.')) {
            allowed.push(basePath);
        }
        const attributes = constraints.attributes;
        if (!attributes) return;
        for (const [key, childConstraints] of Object.entries(attributes)) {
            visit(appendAttributePath(basePath, key), childConstraints);
        }
    }
    for (const [path, rule] of ruleIndex) {
        visit(path, rule.constraints);
    }
    return allowed;
}

function collectAttributeEntries(
    eventsByPath: ReadonlyMap<string, EventInfo>,
): { path: string; span: [number, number] | null }[] {
    const entries: { path: string; span: [number, number] | null }[] = [];
    function visit(basePath: string, attributes: ReadonlyMap<string, AttributeInfo> | undefined): void {
        if (!attributes) return;
        for (const [key, entry] of attributes.entries()) {
            const path = appendAttributePath(basePath, key);
            entries.push({ path, span: entry.span });
            visit(path, entry.attributes);
        }
    }
    for (const [path, event] of eventsByPath) {
        visit(path, event.attributes);
    }
    return entries;
}

function checkAttributePolicy(
    schema: SchemaV1,
    ruleIndex: Iterable<[string, { constraints: ConstraintsV1 }]>,
    eventsByPath: ReadonlyMap<string, EventInfo>,
    ctx: ReturnType<typeof createDiagContext>,
): void {
    const policy = schema.attribute_policy ?? 'inherit_world';
    if (policy === 'inherit_world' && (schema.world ?? 'open') !== 'closed') return;
    if (policy !== 'inherit_world' && policy !== 'forbid') return;

    const attributeEntries = collectAttributeEntries(eventsByPath);
    if (attributeEntries.length === 0) return;

    const allowedPaths = policy === 'inherit_world'
        ? collectAllowedAttributePaths(ruleIndex)
        : [];
    for (const entry of attributeEntries) {
        if (allowedPaths.some((allowedPath) => matchesAllowedPath(entry.path, allowedPath))) continue;
        emitError(ctx, createDiag(
            entry.path,
            entry.span,
            policy === 'forbid'
                ? `Attribute '${entry.path}' is forbidden by schema attribute_policy`
                : `Attribute '${entry.path}' is not allowed by closed-world schema`,
            ErrorCodes.UNEXPECTED_ATTRIBUTE_ENTRY
        ));
    }
}

function checkDatatypeRules(
    datatypeRules: Readonly<Record<string, ConstraintsV1>> | undefined,
    eventsByPath: ReadonlyMap<string, {
        type: string;
        raw: string;
        value: string;
        datatype?: string;
        span: [number, number] | null;
    }>,
    ctx: ReturnType<typeof createDiagContext>,
): void {
    if (!datatypeRules) return;

    for (const [path, event] of eventsByPath.entries()) {
        if (!event.datatype) continue;
        const constraints = datatypeRules[datatypeBase(event.datatype).toLowerCase()];
        if (!constraints) continue;

        if (constraints.type && !datatypeTypeMatches(event.type, constraints.type, event.raw)) {
            emitError(ctx, createDiag(
                path,
                event.span,
                `Datatype rule mismatch for ':${event.datatype}': expected ${constraints.type}, got ${event.type}`,
                ErrorCodes.TYPE_MISMATCH
            ));
            continue;
        }

        if (event.type !== 'NumberLiteral') continue;

        const raw = event.raw;
        const digitCount = countIntegerDigits(raw);

        if (constraints.sign === 'unsigned' && isNegative(raw)) {
            emitError(ctx, createDiag(
                path,
                event.span,
                `Datatype rule violation for ':${event.datatype}': expected unsigned numeric form`,
                ErrorCodes.NUMERIC_FORM_VIOLATION
            ));
            continue;
        }

        if (constraints.min_digits !== undefined && digitCount < constraints.min_digits) {
            emitError(ctx, createDiag(
                path,
                event.span,
                `Datatype rule violation for ':${event.datatype}': expected min ${constraints.min_digits} digits, got ${digitCount}`,
                ErrorCodes.NUMERIC_FORM_VIOLATION
            ));
            continue;
        }

        if (constraints.max_digits !== undefined && digitCount > constraints.max_digits) {
            emitError(ctx, createDiag(
                path,
                event.span,
                `Datatype rule violation for ':${event.datatype}': expected max ${constraints.max_digits} digits, got ${digitCount}`,
                ErrorCodes.NUMERIC_FORM_VIOLATION
            ));
            continue;
        }

        if (constraints.min_value !== undefined || constraints.max_value !== undefined) {
            const normalized = normalizeRangeLiteral(event.type, raw);
            if (!normalized) {
                emitError(ctx, createDiag(
                    path,
                    event.span,
                    `Datatype rule violation for ':${event.datatype}': range constraints require numeric literal form`,
                    ErrorCodes.NUMERIC_FORM_VIOLATION
                ));
                continue;
            }

            if (constraints.min_value !== undefined && compareNumericValues(normalized, constraints.min_value) === -1) {
                emitError(ctx, createDiag(
                    path,
                    event.span,
                    `Datatype rule violation for ':${event.datatype}': expected value >= ${constraints.min_value}, got ${normalized}`,
                    ErrorCodes.NUMERIC_FORM_VIOLATION
                ));
                continue;
            }
            if (constraints.max_value !== undefined && compareNumericValues(normalized, constraints.max_value) === 1) {
                emitError(ctx, createDiag(
                    path,
                    event.span,
                    `Datatype rule violation for ':${event.datatype}': expected value <= ${constraints.max_value}, got ${normalized}`,
                    ErrorCodes.NUMERIC_FORM_VIOLATION
                ));
            }
        }
    }
}

function mergeDatatypeRules(
    ruleIndex: RuleIndex,
    datatypeRules: Readonly<Record<string, ConstraintsV1>> | undefined,
    eventsByPath: ReadonlyMap<string, EventInfo>,
    primaryRules?: RuleIndex,
): RuleIndex {
    if (!datatypeRules) return ruleIndex;
    const merged = new Map<string, SchemaRule>();
    for (const [path, rule] of ruleIndex.entries()) {
        merged.set(path, { ...rule, constraints: { ...rule.constraints } });
    }
    const entries = primaryRules ? [...ruleIndex.keys()].map(path => [path, eventsByPath.get(path)] as const) : eventsByPath.entries();
    for (const [path, event] of entries) {
        if (!event?.datatype) continue;
        const datatypeRule = datatypeRules[datatypeBase(event.datatype).toLowerCase()];
        if (!datatypeRule) continue;
        const existing = merged.get(path);
        const constraints = existing?.constraints ?? {};
        const primaryConstraints = primaryRules?.get(path)?.constraints;
        // A supplemental rule must not reinstate a default overridden by the primary rule.
        const defaults = primaryConstraints
            ? Object.fromEntries(Object.entries(datatypeRule).filter(([key]) => !Object.hasOwn(primaryConstraints, key)))
            : datatypeRule;
        merged.set(path, {
            path,
            constraints: { ...defaults, ...constraints },
        });
    }
    return merged;
}

function checkAttributeConstraints(
    ruleIndex: ReadonlyMap<string, { constraints: ConstraintsV1 }>,
    eventsByPath: ReadonlyMap<string, EventInfo>,
    datatypeRules: Readonly<Record<string, ConstraintsV1>> | undefined,
    ctx: ReturnType<typeof createDiagContext>,
): void {
    for (const [path, rule] of ruleIndex) {
        if (!rule.constraints.attributes && rule.constraints.closed_attributes !== true) continue;
        const event = eventsByPath.get(path);
        if (!event) continue;
        validateAttributeMap(path, event.attributes, rule.constraints, datatypeRules, ctx);
    }
}

function validateAttributeMap(
    basePath: string,
    attributes: ReadonlyMap<string, AttributeInfo> | undefined,
    constraints: ConstraintsV1,
    datatypeRules: Readonly<Record<string, ConstraintsV1>> | undefined,
    ctx: ReturnType<typeof createDiagContext>,
): void {
    const requiredAttributes = constraints.attributes ?? {};
    for (const [key, childConstraints] of Object.entries(requiredAttributes)) {
        const childPath = appendAttributePath(basePath, key);
        const entry = attributes?.get(key);
        if (childConstraints.required === true && !entry) {
            emitError(ctx, createDiag(
                childPath,
                null,
                `Missing required field: ${childPath}`,
                ErrorCodes.MISSING_REQUIRED_FIELD
            ));
            continue;
        }
        if (!entry) continue;
        validateAttributeEntry(childPath, entry, childConstraints, datatypeRules, ctx);
    }

    if (constraints.closed_attributes === true && attributes) {
        const allowed = new Set(Object.keys(requiredAttributes));
        for (const key of attributes.keys()) {
            if (allowed.has(key)) continue;
            const childPath = appendAttributePath(basePath, key);
            emitError(ctx, createDiag(
                childPath,
                attributes.get(key)?.span ?? null,
                `Attribute '${childPath}' is not allowed by closed attribute constraints`,
                ErrorCodes.UNEXPECTED_ATTRIBUTE_ENTRY
            ));
        }
    }
}

function validateAttributeEntry(
    path: string,
    entry: AttributeInfo,
    constraints: ConstraintsV1,
    datatypeRules: Readonly<Record<string, ConstraintsV1>> | undefined,
    ctx: ReturnType<typeof createDiagContext>,
): void {
    const effectiveConstraints = mergeDatatypeRuleConstraints(constraints, entry.datatype, datatypeRules);
    if (effectiveConstraints.type_is !== undefined) {
        const containerOk = effectiveConstraints.type_is === 'list'
            ? (entry.type === 'ListLiteral' || entry.type === 'ListNode')
            : entry.type === 'TupleLiteral';
        if (!containerOk) {
            emitError(ctx, createDiag(
                path,
                entry.span,
                `Container kind mismatch: expected ${effectiveConstraints.type_is}, got ${entry.type}`,
                ErrorCodes.WRONG_CONTAINER_KIND
            ));
        }
    }

    if (effectiveConstraints.type !== undefined && !constraintTypeMatches(entry.type, effectiveConstraints.type, entry.raw, effectiveConstraints)) {
        emitError(ctx, createDiag(
            path,
            entry.span,
            `Type mismatch: expected ${effectiveConstraints.type}, got ${entry.type}`,
            ErrorCodes.TYPE_MISMATCH
        ));
    }

    checkLexicalLiteralConstraint(path, entry, effectiveConstraints, ctx);

    if (effectiveConstraints.datatype !== undefined && entry.datatype !== effectiveConstraints.datatype) {
        emitError(ctx, createDiag(
            path,
            entry.span,
            `Datatype mismatch: expected ${effectiveConstraints.datatype}, got ${entry.datatype ?? '<none>'}`,
            ErrorCodes.TYPE_MISMATCH
        ));
    }

    if (effectiveConstraints.reference === 'require' && !isReferenceType(entry.type)) {
        emitError(ctx, createDiag(
            path,
            entry.span,
            `Reference required at ${path}, got ${entry.type}`,
            ErrorCodes.REFERENCE_REQUIRED
        ));
    } else if (effectiveConstraints.reference === 'forbid' && isReferenceType(entry.type)) {
        emitError(ctx, createDiag(
            path,
            entry.span,
            `Reference not allowed at ${path}, got ${entry.type}`,
            ErrorCodes.REFERENCE_FORBIDDEN
        ));
    }

    if (effectiveConstraints.reference === 'require' && effectiveConstraints.reference_kind && effectiveConstraints.reference_kind !== 'either') {
        const expectedType = effectiveConstraints.reference_kind === 'clone' ? 'CloneReference' : 'PointerReference';
        if (entry.type !== expectedType) {
            emitError(ctx, createDiag(
                path,
                entry.span,
                `Reference kind mismatch at ${path}: expected ${expectedType}, got ${entry.type}`,
                ErrorCodes.REFERENCE_KIND_MISMATCH
            ));
        }
    }

    if (hasDigitFormConstraints(effectiveConstraints) && isDigitFormLiteral(entry.type)) {
        const digitCount = countFormDigits(entry.type, entry.raw);
        if ((entry.type === 'NumberLiteral' || entry.type === 'RadixLiteral') && effectiveConstraints.sign === 'unsigned' && isFormNegative(entry.raw)) {
            emitError(ctx, createDiag(
                path,
                entry.span,
                `Numeric form violation: expected unsigned, got negative`,
                ErrorCodes.NUMERIC_FORM_VIOLATION
            ));
        }
        if (effectiveConstraints.min_digits !== undefined && digitCount < effectiveConstraints.min_digits) {
            emitError(ctx, createDiag(
                path,
                entry.span,
                `Numeric form violation: expected min ${effectiveConstraints.min_digits} digits, got ${digitCount}`,
                ErrorCodes.NUMERIC_FORM_VIOLATION
            ));
        }
        if (effectiveConstraints.max_digits !== undefined && digitCount > effectiveConstraints.max_digits) {
            emitError(ctx, createDiag(
                path,
                entry.span,
                `Numeric form violation: expected max ${effectiveConstraints.max_digits} digits, got ${digitCount}`,
                ErrorCodes.NUMERIC_FORM_VIOLATION
            ));
        }
        if (entry.type === 'RadixLiteral' && effectiveConstraints.radix !== undefined) {
            const declaredRadix = declaredRadixFromDatatype(entry.datatype);
            if (invalidDeclaredRadix(entry.datatype)
                || (declaredRadix === null && effectiveConstraints.allow_unspecified_radix !== true)
                || (declaredRadix !== null && declaredRadix !== effectiveConstraints.radix)) {
                emitError(ctx, createDiag(
                    path,
                    entry.span,
                    `Numeric form violation: expected declared radix ${effectiveConstraints.radix}`,
                    ErrorCodes.NUMERIC_FORM_VIOLATION
                ));
                return;
            }
            const invalidDigit = firstInvalidRadixDigit(entry.raw, effectiveConstraints.radix);
            if (invalidDigit !== null) {
                emitError(ctx, createDiag(
                    path,
                    entry.span,
                    `Numeric form violation: radix literal digit '${invalidDigit}' is outside radix ${effectiveConstraints.radix}`,
                    ErrorCodes.NUMERIC_FORM_VIOLATION
                ));
            }
        }
        if (effectiveConstraints.min_value !== undefined || effectiveConstraints.max_value !== undefined) {
            const normalized = normalizeRangeLiteral(entry.type, entry.raw);
            if (normalized === null) {
                emitError(ctx, createDiag(
                    path,
                    entry.span,
                    'Numeric form violation: range constraints require numeric literal form',
                    ErrorCodes.NUMERIC_FORM_VIOLATION
                ));
                return;
            }
            if (effectiveConstraints.min_value !== undefined
                && compareNumericValues(normalized, effectiveConstraints.min_value) === -1) {
                emitError(ctx, createDiag(
                    path,
                    entry.span,
                    `Numeric form violation: expected value >= ${effectiveConstraints.min_value}, got ${normalized}`,
                    ErrorCodes.NUMERIC_FORM_VIOLATION
                ));
            }
            if (effectiveConstraints.max_value !== undefined
                && compareNumericValues(normalized, effectiveConstraints.max_value) === 1) {
                emitError(ctx, createDiag(
                    path,
                    entry.span,
                    `Numeric form violation: expected value <= ${effectiveConstraints.max_value}, got ${normalized}`,
                    ErrorCodes.NUMERIC_FORM_VIOLATION
                ));
            }
        }
    }

    if (isStringType(entry.type)) {
        if (effectiveConstraints.min_length !== undefined && entry.value.length < effectiveConstraints.min_length) {
            emitError(ctx, createDiag(
                path,
                entry.span,
                `String length violation: expected min length ${effectiveConstraints.min_length}, got ${entry.value.length}`,
                ErrorCodes.STRING_LENGTH_VIOLATION
            ));
        }
        if (effectiveConstraints.max_length !== undefined && entry.value.length > effectiveConstraints.max_length) {
            emitError(ctx, createDiag(
                path,
                entry.span,
                `String length violation: expected max length ${effectiveConstraints.max_length}, got ${entry.value.length}`,
                ErrorCodes.STRING_LENGTH_VIOLATION
            ));
        }
        if (effectiveConstraints.pattern !== undefined && !patternMatches(effectiveConstraints.pattern, entry.value)) {
            emitError(ctx, createDiag(
                path,
                entry.span,
                `Pattern mismatch: value does not match ${effectiveConstraints.pattern}`,
                ErrorCodes.PATTERN_MISMATCH
            ));
        }
    }

    if (effectiveConstraints.attributes || effectiveConstraints.closed_attributes === true) {
        validateAttributeMap(path, entry.attributes, effectiveConstraints, datatypeRules, ctx);
    }
}

function mergeDatatypeRuleConstraints(
    constraints: ConstraintsV1,
    datatype: string | undefined,
    datatypeRules: Readonly<Record<string, ConstraintsV1>> | undefined,
): ConstraintsV1 {
    if (!datatype || !datatypeRules) return constraints;
    const datatypeRule = datatypeRules[datatypeBase(datatype).toLowerCase()];
    if (!datatypeRule) return constraints;
    return { ...datatypeRule, ...constraints };
}

function constraintTypeMatches(actualType: string, expectedType: string, raw: string, constraints?: ConstraintsV1): boolean {
    if (constraints?.nullable === true && actualType === 'NullLiteral') return true;
    if (constraints?.allow_infinity === true && actualType === 'InfinityLiteral' && isNumericExpectedType(expectedType)) return true;
    if (constraints?.allow_nan === true && actualType === 'NaNLiteral' && isNumericExpectedType(expectedType)) return true;
    if (actualType === expectedType) return true;
    if (actualType === 'DateTimeLiteral' && expectedType === 'WTCDateTimeLiteral' && raw.includes('&')) return true;
    if (actualType === 'NumberLiteral') {
        if (expectedType === 'IntegerLiteral') return /^[+-]?\d[\d_]*$/.test(raw);
        if (expectedType === 'FloatLiteral') return /^[+-]?(?:\d[\d_]*\.\d[\d_]*|\d[\d_]*\.|\.\d[\d_]*|\d[\d_]*[eE][+-]?\d[\d_]*)$/.test(raw);
    }
    const satisfies = TYPE_ALIASES[actualType];
    return Boolean(satisfies?.includes(expectedType));
}

function isNumericExpectedType(expectedType: string): boolean {
    return expectedType === 'NumberLiteral' || expectedType === 'IntegerLiteral' || expectedType === 'FloatLiteral';
}

function checkLexicalLiteralConstraints(
    ruleIndex: ReadonlyMap<string, { readonly constraints: ConstraintsV1 }>,
    events: ReadonlyMap<string, EventInfo>,
    ctx: ReturnType<typeof createDiagContext>,
): void {
    for (const [path, rule] of ruleIndex) {
        const event = events.get(path);
        if (!event) continue;
        checkLexicalLiteralConstraint(path, event, rule.constraints, ctx);
    }
}

function checkLexicalLiteralConstraint(
    path: string,
    event: Pick<EventInfo, 'type' | 'raw' | 'value' | 'span'>,
    constraints: ConstraintsV1,
    ctx: ReturnType<typeof createDiagContext>,
): void {
    checkTemporalFieldConstraints(path, event, constraints, ctx);
    checkTemporalContextPolicy(path, event, constraints, ctx);

    if (event.type === 'NullLiteral' && !nullValueMatches(event.value, constraints)) {
        emitError(ctx, createDiag(
            path,
            event.span,
            `Null value mismatch: expected ${formatExpectedNullValues(constraints)}, got ${event.value || '<none>'}`,
            ErrorCodes.NULL_VALUE_MISMATCH
        ));
    }

    if (event.type === 'ToggleLiteral' && constraints.toggle_pair !== undefined && constraints.toggle_pair !== 'any') {
        const value = (event.raw || event.value).toLowerCase();
        const allowed = constraints.toggle_pair === 'yes_no'
            ? ['yes', 'no']
            : constraints.toggle_pair === 'on_off'
                ? ['on', 'off']
                : [];
        if (allowed.length > 0 && !allowed.includes(value)) {
            emitError(ctx, createDiag(
                path,
                event.span,
                `Toggle pair mismatch: expected ${constraints.toggle_pair}, got ${value || '<none>'}`,
                ErrorCodes.TOGGLE_PAIR_MISMATCH
            ));
        }
    }
}

function checkTemporalContextPolicy(
    path: string,
    event: Pick<EventInfo, 'type' | 'raw' | 'value' | 'span'>,
    constraints: ConstraintsV1,
    ctx: ReturnType<typeof createDiagContext>,
): void {
    if (constraints.temporal_context_policy === undefined) return;
    if (event.type === 'NullLiteral' && constraints.nullable === true) return;
    const isWtc = event.type === 'WTCDateTimeLiteral'
        || (event.type === 'DateTimeLiteral' && (event.raw || event.value).includes('&'));
    if (!isWtc) {
        emitError(ctx, createDiag(
            path,
            event.span,
            `Temporal context policy is inapplicable to ${event.type}`,
            ErrorCodes.CONSTRAINT_INAPPLICABLE
        ));
        return;
    }
    const value = event.value.replace(/^@/, '');
    const separator = value.lastIndexOf('&');
    if (separator < 0) return;
    const temporal = value.slice(0, separator);
    const context = value.slice(separator + 1);
    const nonUtcTimescale = context === 'TAI' || context === 'UT1' || context === 'TT' || context === 'GPS';
    const anchor = /(Z|[+-]\d{2}:\d{2})$/.exec(temporal)?.[1];
    if (nonUtcTimescale && anchor !== undefined && anchor !== '-00:00') {
        emitError(ctx, createDiag(
            path,
            event.span,
            `Temporal context conflict: UTC-relative anchor ${anchor} conflicts with timescale ${context}`,
            ErrorCodes.TEMPORAL_CONTEXT_CONFLICT
        ));
    }
}

function checkTemporalFieldConstraints(
    path: string,
    event: Pick<EventInfo, 'type' | 'raw' | 'value' | 'span'>,
    constraints: ConstraintsV1,
    ctx: ReturnType<typeof createDiagContext>,
): void {
    const hasSecondConstraint = constraints.temporal_max_second !== undefined;
    const hasFractionConstraint = constraints.temporal_max_fraction_digits !== undefined;
    const hasYearConstraint = constraints.temporal_min_year !== undefined || constraints.temporal_max_year !== undefined;
    if (!hasSecondConstraint && !hasFractionConstraint && !hasYearConstraint) return;
    if (event.type === 'NullLiteral' && constraints.nullable === true) return;

    const carriesSeconds = event.type === 'TimeLiteral'
        || event.type === 'DateTimeLiteral'
        || event.type === 'WTCDateTimeLiteral';
    const carriesYear = event.type === 'DateLiteral'
        || event.type === 'DateTimeLiteral'
        || event.type === 'WTCDateTimeLiteral';

    if (((hasSecondConstraint || hasFractionConstraint) && !carriesSeconds) || (hasYearConstraint && !carriesYear)) {
        emitError(ctx, createDiag(
            path,
            event.span,
            `Temporal field constraint is inapplicable to ${event.type}`,
            ErrorCodes.CONSTRAINT_INAPPLICABLE
        ));
        return;
    }

    const value = event.value.replace(/^@/, '');
    if (hasSecondConstraint || hasFractionConstraint) {
        const clock = event.type === 'TimeLiteral' ? value : value.slice(value.indexOf('T') + 1);
        const secondMatch = /^(?:\d{2}):(?:\d{2}):(\d{2})(?:\.(\d+))?/.exec(clock);
        if (secondMatch !== null) {
            const second = Number.parseInt(secondMatch[1]!, 10);
            if (hasSecondConstraint && second > constraints.temporal_max_second!) {
                emitError(ctx, createDiag(
                    path,
                    event.span,
                    `Temporal field constraint mismatch: second ${second} exceeds maximum ${constraints.temporal_max_second}`,
                    ErrorCodes.TEMPORAL_FIELD_CONSTRAINT_MISMATCH
                ));
            }
            const fractionDigits = secondMatch[2]?.length;
            if (hasFractionConstraint && fractionDigits !== undefined && fractionDigits > constraints.temporal_max_fraction_digits!) {
                emitError(ctx, createDiag(
                    path,
                    event.span,
                    `Temporal field constraint mismatch: fractional precision ${fractionDigits} digits exceeds maximum ${constraints.temporal_max_fraction_digits}`,
                    ErrorCodes.TEMPORAL_FIELD_CONSTRAINT_MISMATCH
                ));
            }
        }
    }

    if (hasYearConstraint) {
        const yearMatch = /^(\d{4})-/.exec(value);
        if (yearMatch !== null) {
            const year = Number.parseInt(yearMatch[1]!, 10);
            if (constraints.temporal_min_year !== undefined && year < constraints.temporal_min_year) {
                emitError(ctx, createDiag(
                    path,
                    event.span,
                    `Temporal field constraint mismatch: year ${year} is below minimum ${constraints.temporal_min_year}`,
                    ErrorCodes.TEMPORAL_FIELD_CONSTRAINT_MISMATCH
                ));
            }
            if (constraints.temporal_max_year !== undefined && year > constraints.temporal_max_year) {
                emitError(ctx, createDiag(
                    path,
                    event.span,
                    `Temporal field constraint mismatch: year ${year} exceeds maximum ${constraints.temporal_max_year}`,
                    ErrorCodes.TEMPORAL_FIELD_CONSTRAINT_MISMATCH
                ));
            }
        }
    }
}

function nullValueMatches(value: string, constraints: ConstraintsV1): boolean {
    const expected = expectedNullValues(constraints);
    return expected.length === 0 || expected.includes(value);
}

function expectedNullValues(constraints: ConstraintsV1): readonly string[] {
    const values: string[] = [];
    if (constraints.null_value !== undefined) values.push(constraints.null_value);
    if (constraints.null_values !== undefined) values.push(...constraints.null_values);
    return values;
}

function formatExpectedNullValues(constraints: ConstraintsV1): string {
    const values = expectedNullValues(constraints);
    return values.length > 0 ? values.join(' | ') : '<any>';
}

function isReferenceType(type: string): boolean {
    return type === 'CloneReference' || type === 'PointerReference';
}

function datatypeTypeMatches(actualType: string, expectedType: string, raw: string): boolean {
    if (actualType === expectedType) return true;
    if (actualType === 'DateTimeLiteral' && expectedType === 'WTCDateTimeLiteral' && raw.includes('&')) return true;
    if (actualType === 'NumberLiteral') {
        if (expectedType === 'IntegerLiteral') {
            return /^[+-]?\d[\d_]*$/.test(raw);
        }
        if (expectedType === 'FloatLiteral') {
            return /^[+-]?(?:\d[\d_]*\.\d[\d_]*|\d[\d_]*\.|\.\d[\d_]*|\d[\d_]*[eE][+-]?\d[\d_]*)$/.test(raw);
        }
    }
    if (actualType === 'NumberLiteral' && expectedType === 'NumberLiteral') return true;
    return false;
}

function normalizeRangeLiteral(type: string, raw: string): string | null {
    const normalized = raw.replace(/_/g, '');
    if (type !== 'FloatLiteral' && type !== 'NumberLiteral' && type !== 'IntegerLiteral') return null;
    return compareNumericValues(normalized, normalized) === null ? null : normalized;
}

function countIntegerDigits(raw: string): number {
    return raw.replace(/^[+-]/, '').replace(/_/g, '').split('.')[0]?.length ?? 0;
}

function hasDigitFormConstraints(constraints: ConstraintsV1): boolean {
    return constraints.sign !== undefined
        || constraints.min_digits !== undefined
        || constraints.max_digits !== undefined
        || constraints.radix !== undefined
        || constraints.min_value !== undefined
        || constraints.max_value !== undefined;
}

function isDigitFormLiteral(type: string): boolean {
    return type === 'NumberLiteral' || type === 'HexLiteral' || type === 'RadixLiteral';
}

function radixConstraintMatches(datatype: string | undefined, raw: string, constraints: ConstraintsV1): boolean {
    if (constraints.radix === undefined) return true;
    const declaredRadix = declaredRadixFromDatatype(datatype);
    if (invalidDeclaredRadix(datatype) || declaredRadix === null && constraints.allow_unspecified_radix !== true) return false;
    if (declaredRadix !== null && declaredRadix !== constraints.radix) return false;
    return firstInvalidRadixDigit(raw, constraints.radix) === null;
}

function isStringType(type: string): boolean {
    return type === 'StringLiteral' || type === 'ProseLiteral'
        || type === 'TrimtickLiteral'
        || type === 'TrimtickStringLiteral'
        || type === 'SeparatorLiteral'
        || type === 'SansaAddressLiteral'
        || type === 'NullLiteral'
        || type === 'EncodingLiteral'
        || type === 'DateLiteral'
        || type === 'TimeLiteral'
        || type === 'DateTimeLiteral'
        || type === 'WTCDateTimeLiteral';
}

function countFormDigits(type: string, raw: string): number {
    if (type === 'NumberLiteral') return countIntegerDigits(raw);
    const body = raw
        .replace(/^[#%^]/, '')
        .replace(/^[+-]/, '')
        .replace(/_/g, '');
    let count = 0;
    for (const char of body) {
        if ((char >= '0' && char <= '9') || ((char >= 'A' && char <= 'Z') || (char >= 'a' && char <= 'z') || char === '&' || char === '!')) {
            count++;
        }
    }
    return count;
}

function firstInvalidRadixDigit(raw: string, radix: number): string | null {
    const body = raw.replace(/^%/, '').replace(/^[+-]/, '').replace(/_/g, '');
    for (const char of body) {
        const value = aeonRadixDigitValue(char);
        if (value !== null && value >= radix) return char;
    }
    return null;
}

function isNegative(raw: string): boolean {
    return raw.startsWith('-');
}

function isFormNegative(raw: string): boolean {
    return /^[$#%^]?-/.test(raw) || raw.startsWith('-');
}

function isPortableTelexRecord(value: unknown): value is PortableAesBodyEvent {
    if (value === null || typeof value !== 'object') return false;
    const record = value as Readonly<Record<string, unknown>>;
    return typeof record.path === 'string' && typeof record.kind === 'string' && record.header === undefined;
}

function portableDatatype(record: TelexRecord): string | undefined {
    if (typeof record.datatype !== 'string') return undefined;
    if (!Array.isArray(record.generics) || !Array.isArray(record.clarifiers)) return record.datatype;
    return formatDatatypeDescriptor({
        datatype: record.datatype,
        generics: record.generics as readonly AesDatatypeDescriptor[],
        clarifiers: record.clarifiers as readonly (AesStringLiteral | AesNumberLiteral)[],
    });
}

type PortablePathSegment =
    | { readonly type: 'member'; readonly key: string }
    | { readonly type: 'attribute'; readonly key: string }
    | { readonly type: 'index'; readonly index: number };

function parsePortablePath(path: string): { readonly segments: readonly PortablePathSegment[]; readonly prefixes: readonly string[] } {
    if (!path.startsWith('$')) throw new TypeError(`Expected absolute portable AES path: ${path}`);
    const segments: PortablePathSegment[] = [];
    const prefixes: string[] = [];
    let cursor = 1;
    while (cursor < path.length) {
        const start = cursor;
        let type: 'member' | 'attribute' | 'index';
        if (path.startsWith('.@.', cursor)) {
            type = 'attribute';
            cursor += 3;
        } else if (path[cursor] === '.') {
            type = 'member';
            cursor += 1;
        } else if (path[cursor] === '[') {
            const match = path.slice(cursor).match(/^\[(0|[1-9][0-9]*)\]/u);
            if (match === null) throw new TypeError(`Invalid portable AES index: ${path}`);
            cursor += match[0].length;
            segments.push({ type: 'index', index: Number(match[1]) });
            prefixes.push(path.slice(0, cursor));
            continue;
        } else {
            throw new TypeError(`Invalid portable AES path: ${path}`);
        }

        let key: string;
        if (path[cursor] === '[' && path[cursor + 1] === '"') {
            let end = cursor + 2;
            let escaped = false;
            for (; end < path.length; end += 1) {
                const character = path[end];
                if (escaped) escaped = false;
                else if (character === '\\') escaped = true;
                else if (character === '"') break;
            }
            if (path[end] !== '"' || path[end + 1] !== ']') throw new TypeError(`Invalid quoted member: ${path}`);
            key = JSON.parse(path.slice(cursor + 1, end + 1)) as string;
            cursor = end + 2;
        } else {
            const match = path.slice(cursor).match(/^[A-Za-z_][A-Za-z0-9_]*/u);
            if (match === null) throw new TypeError(`Invalid portable AES member: ${path}`);
            key = match[0];
            cursor += key.length;
        }
        segments.push({ type, key });
        prefixes.push(path.slice(0, cursor));
        if (cursor === start) throw new TypeError(`Invalid portable AES path: ${path}`);
    }
    return { segments, prefixes };
}

function parsePortableReferencePath(path: string): readonly (string | number | { readonly type: 'attr'; readonly key: string })[] {
    return parsePortablePath(path).segments.map((segment) => {
        if (segment.type === 'index') return segment.index;
        if (segment.type === 'attribute') return { type: 'attr' as const, key: segment.key };
        return segment.key;
    });
}

function hydratePortableAttributes(eventsByPath: Map<string, EventInfo>, aes: AES): void {
    const attributes = aes
        .filter(isPortableTelexRecord)
        .map((record) => {
            try {
                return { record, details: parsePortablePath(record.path) };
            } catch {
                return null;
            }
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        .filter(({ details }) => details.segments.at(-1)?.type === 'attribute')
        .sort((a, b) => a.details.segments.length - b.details.segments.length);

    for (const { record, details } of attributes) {
        const final = details.segments.at(-1);
        if (final?.type !== 'attribute') continue;
        const ownerPath = details.prefixes.at(-2) ?? '$';
        const owner = eventsByPath.get(ownerPath);
        const attribute = eventsByPath.get(record.path);
        if (owner === undefined || attribute === undefined) continue;
        const mapped = new Map(owner.attributes ?? []);
        mapped.set(final.key, attribute);
        owner.attributes = mapped;
    }
}

function hydratePortableContainerArities(
    aes: AES,
    containerArity: Map<string, number>,
    resourcePolicy: Required<ResourcePolicyV1>,
    ctx: ReturnType<typeof createDiagContext>,
    toTuple: (span: unknown) => [number, number] | null,
): void {
    const records = aes.filter(isPortableTelexRecord);
    if (records.length === 0) return;
    const details = new Map<string, ReturnType<typeof parsePortablePath>>();
    for (const record of records) {
        try {
            details.set(record.path, parsePortablePath(record.path));
        } catch {
            // The portable AES validation layer reports malformed paths.
        }
    }
    for (const record of records) {
        if (!['ObjectNode', 'ListNode', 'TupleLiteral', 'NodeLiteral'].includes(record.kind)) continue;
        let count = 0;
        for (const candidate of records) {
            const candidateDetails = details.get(candidate.path);
            if (candidateDetails === undefined) continue;
            const parent = candidateDetails.prefixes.at(-2) ?? '$';
            const last = candidateDetails.segments.at(-1);
            if (parent !== record.path || last === undefined) continue;
            if (record.kind === 'ObjectNode' ? last.type === 'member' : last.type === 'index') count += 1;
        }
        containerArity.set(record.path, count);
        if (count > resourcePolicy.max_container_children_default) {
            emitResourceError(
                ctx,
                record.path,
                `Container child count ${count} exceeds max_container_children_default ${resourcePolicy.max_container_children_default}`,
                toTuple(record.span),
            );
        }
    }
}

function formatCanonicalPathLocal(path: any): string {
    if (typeof path === 'string') return path;
    if (!path || !Array.isArray(path.segments)) return '$';
    let result = '';
    for (const segment of path.segments) {
        switch (segment.type) {
            case 'root':
                result = '$';
                break;
            case 'header':
                result += '.<"aeon">';
                break;
            case 'member':
                if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(segment.key)) {
                    result += `.${segment.key}`;
                } else {
                    result += formatQuotedMemberSegment(segment.key);
                }
                break;
            case 'index':
                result += `[${String(segment.index)}]`;
                break;
            default:
                break;
        }
    }
    return result;
}

function toTupleLocal(span: any): [number, number] | null {
    if (!span) return null;
    if (typeof span === 'string') {
        const match = span.match(/^(0|[1-9][0-9]*):(0|[1-9][0-9]*)$/u);
        return match === null ? null : [Number(match[1]), Number(match[2])];
    }
    if (Array.isArray(span) && span.length === 2 && typeof span[0] === 'number') return span as [number, number];
    if (span.start && span.end && typeof span.start.offset === 'number') return spanToTuple(span);
    return null;
}
