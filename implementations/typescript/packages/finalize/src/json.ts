import { resolveEventSubpath,
    resolveAeonRadixBaseFromDatatype,
    aeonRadixDigitValue,
    formatPath,
    isHeaderPath,
    type AssignmentEvent,
    type AttributeEntry,
} from '@altopelago/aeon-aes';
import type {
    Diagnostic,
    FinalizeHeader,
    FinalizeJsonResult,
    FinalizeMeta,
    FinalizeOptions,
    JsonObject,
    JsonValue,
} from './types.js';
import { finalizeMap } from './finalize.js';
import { formatReferencePath, type ReferencePathPart } from './reference-path.js';
import { createProjectionState, shouldIncludeProjectedPath } from './projection.js';
import { formatDatatypeAnnotation } from './datatype.js';

type Span = AssignmentEvent['span'];
type Value = AssignmentEvent['value'];
type ObjectValue = Extract<Value, { type: 'ObjectNode'; bindings: readonly unknown[] }>;
type Binding = ObjectValue['bindings'][number];
type Attribute = Binding['attributes'][number];
type ProjectionState = ReturnType<typeof createProjectionState>;
type FinalizeScope = 'full' | 'header' | 'payload';
type JsonReferenceStrategy = 'tokens' | 'link-pointers';
type JsonContainer = JsonObject | JsonValue[];
type JsonEndpoint = { owner: JsonContainer; key: string | number };

type ResolvedCloneTarget = {
    value: Value;
    targetPath: string;
};

function toDiagnostic(level: 'error' | 'warning', message: string, path?: string, span?: unknown): Diagnostic {
    return {
        level,
        message,
        ...(path !== undefined ? { path } : {}),
        ...(span !== undefined ? { span: span as any } : {}),
    };
}

function reservedKeyDiagnostic(key: string, path?: string, span?: unknown): Diagnostic {
    return {
        ...toDiagnostic('error', `Reserved key: ${key}`, path, span),
        code: 'FINALIZE_RESERVED_KEY',
    };
}

type JsonContext = {
    strict: boolean;
    errors: Diagnostic[];
    warnings: Diagnostic[];
    referenceStrategy: JsonReferenceStrategy;
    aes: readonly AssignmentEvent[];
    pathToIndex: ReadonlyMap<string, number>;
    maxMaterializedWeight?: number;
    maxReferenceDepth?: number;
    materializedWeight: number;
    materializedWeightCache: Map<string, number>;
    projection: ProjectionState;
    projectedArrayIndices?: WeakMap<JsonValue[], ReadonlyMap<number, number>>;
    activeClonePaths: string[];
    observeValueKind?: FinalizeOptions['observeValueKind'];
    preserveNumberLiteral?: FinalizeOptions['preserveNumberLiteral'];
    observeNumberLiteral?: FinalizeOptions['observeNumberLiteral'];
};

const RESERVED_OBJECT_KEYS = new Set(['@', '$', '$node', '$children', '__proto__', 'constructor', 'prototype']);
const PROTOTYPE_POLLUTING_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const IDENTIFIER_PATH_SEGMENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function appendMemberPath(basePath: string, key: string): string {
    return IDENTIFIER_PATH_SEGMENT.test(key)
        ? `${basePath}.${key}`
        : `${basePath}.[${JSON.stringify(key)}]`;
}

function appendAttributePath(basePath: string, key: string): string {
    return IDENTIFIER_PATH_SEGMENT.test(key)
        ? `${basePath}.@.${key}`
        : `${basePath}.@.[${JSON.stringify(key)}]`;
}

function hasSafeOwnProperty(container: JsonObject, key: string): boolean {
    return !PROTOTYPE_POLLUTING_KEYS.has(key) && Object.prototype.hasOwnProperty.call(container, key);
}
export function finalizeJson(
    aes: readonly AssignmentEvent[],
    options: FinalizeOptions = {}
): FinalizeJsonResult {
    return finalizeJsonInternal(aes, options, 'tokens');
}

export function finalizeLinkedJson(
    aes: readonly AssignmentEvent[],
    options: FinalizeOptions = {}
): FinalizeJsonResult {
    return finalizeJsonInternal(aes, options, 'link-pointers');
}

function finalizeJsonInternal(
    aes: readonly AssignmentEvent[],
    options: FinalizeOptions,
    referenceStrategy: JsonReferenceStrategy
): FinalizeJsonResult {
    const strict = (options.mode ?? 'strict') === 'strict';
    const scope = options.scope ?? 'payload';
    const pathToIndex = new Map<string, number>();

    for (let i = 0; i < aes.length; i++) {
        const event = aes[i]!;
        const rootKey = topLevelPayloadMemberKey(event);
        if (!isHeaderPath(event.path) && (rootKey === null || !isHeaderEvent(event, rootKey, options.header))) {
            pathToIndex.set(formatPath(event.path), i);
        }
    }

    const mapResult = finalizeMap(aes, options);
    const errors = mapResult.meta?.errors?.slice() ?? [];
    const warnings = mapResult.meta?.warnings?.slice() ?? [];

    const projection = createProjectionState(options.includePaths, options.materialization);
    const ctx: JsonContext = {
        strict,
        errors,
        warnings,
        referenceStrategy,
        aes,
        pathToIndex,
        ...(options.maxMaterializedWeight !== undefined ? { maxMaterializedWeight: options.maxMaterializedWeight } : {}),
        ...(options.maxReferenceDepth !== undefined ? { maxReferenceDepth: options.maxReferenceDepth } : {}),
        materializedWeight: 0,
        materializedWeightCache: new Map<string, number>(),
        projection,
        ...(projection.projected && referenceStrategy === 'link-pointers'
            ? { projectedArrayIndices: new WeakMap<JsonValue[], ReadonlyMap<number, number>>() } : {}),
        activeClonePaths: [],
        ...(options.observeValueKind ? { observeValueKind: options.observeValueKind } : {}),
        ...(options.preserveNumberLiteral ? { preserveNumberLiteral: options.preserveNumberLiteral } : {}),
        ...(options.observeNumberLiteral ? { observeNumberLiteral: options.observeNumberLiteral } : {}),
    };
    const payload = payloadToJson(aes, ctx, projection, scope, options.header);
    const header = headerToJson(options.header, ctx, projection, scope);
    const document = scopeToJsonDocument(scope, header, payload);

    if (referenceStrategy === 'link-pointers') {
        linkPointerReferences(document, aes, ctx, projection, scope, options.header);
    }

    const meta: FinalizeMeta = {
        ...(errors.length > 0 ? { errors } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
    };

    return Object.keys(meta).length > 0 ? { document, meta } : { document };
}

function payloadToJson(
    aes: readonly AssignmentEvent[],
    ctx: JsonContext,
    projection: ProjectionState,
    scope: FinalizeScope,
    header: FinalizeHeader | undefined
): JsonObject {
    if (scope === 'header') return {};

    const document: JsonObject = {};
    const documentAttrs: JsonObject = {};

    for (const event of aes) {
        if (!isTopLevel(event.path)) continue;
        const segment = event.path.segments[1];
        if (!segment || segment.type !== 'member') continue;
        const key = segment.key;
        if (isHeaderEvent(event, key, header)) {
            continue;
        }
        const eventPath = scopedTopLevelPath(scope, 'payload', key);
        if (!shouldIncludeProjectedPath(eventPath, projection)) continue;
        if (isReservedObjectKey(key)) {
            ctx.errors.push(reservedKeyDiagnostic(key, eventPath, event.span));
            continue;
        }
        if (Object.prototype.hasOwnProperty.call(document, key)) {
            const diag = toDiagnostic(
                ctx.strict ? 'error' : 'warning',
                `Duplicate top-level key during JSON finalization: ${key}`,
                eventPath,
                event.span
            );
            if (ctx.strict) ctx.errors.push(diag);
            else ctx.warnings.push(diag);
            if (ctx.strict) continue;
        }
        document[key] = valueToJson(event.value, ctx, eventPath, projection, event.datatype);
        const attrJson = mergeAttributeJsonObjects(
            ownsNodeAnnotations(event.value, event.span) ? null : annotationsToJson(event.annotations, ctx, eventPath, projection),
            indexedChildAnnotationsToJson(event.value, ctx, eventPath, projection),
        );
        if (attrJson) {
            documentAttrs[key] = attrJson;
        }
    }

    if (Object.keys(documentAttrs).length > 0) {
        document['@'] = documentAttrs;
    }

    return document;
}

function headerToJson(
    header: FinalizeHeader | undefined,
    ctx: JsonContext,
    projection: ProjectionState,
    scope: FinalizeScope
): JsonObject {
    if (scope === 'payload' || !header) return {};

    const document: JsonObject = {};
    for (const [key, value] of header.fields) {
        const fieldPath = scopedTopLevelPath(scope, 'header', key);
        if (!shouldIncludeProjectedPath(fieldPath, projection)) continue;
        if (isReservedObjectKey(key)) {
            ctx.errors.push(reservedKeyDiagnostic(key, fieldPath, value.span));
            continue;
        }
        document[key] = valueToJson(value, ctx, fieldPath, projection);
    }
    return document;
}

function scopeToJsonDocument(scope: FinalizeScope, header: JsonObject, payload: JsonObject): JsonObject {
    if (scope === 'header') return header;
    if (scope === 'full') {
        return {
            header,
            payload,
        };
    }
    return payload;
}

function isTopLevel(path: AssignmentEvent['path']): boolean {
    return path.segments.length === 2 && path.segments[0]?.type === 'root';
}

function valueToJson(
    value: Value,
    ctx: JsonContext,
    path: string,
    projection: ProjectionState,
    datatype?: string
): JsonValue {
    if (ctx.observeValueKind && value.type !== 'TypedValue' && value.type !== 'CloneReference') {
        ctx.observeValueKind(path, value.type);
    }
    switch (value.type) {
        case 'TypedValue':
            return valueToJson(
                value.value,
                ctx,
                path,
                projection,
                value.datatype ? formatDatatypeAnnotation(value.datatype) : datatype
            );
        case 'ProseLiteral':
        case 'StringLiteral':
            return value.value;
        case 'NumberLiteral': {
            ctx.observeNumberLiteral?.(path, value.value);
            const normalized = value.value.replace(/_/g, '');
            if (ctx.preserveNumberLiteral?.(path)) return normalized;
            const numeric = Number(normalized);
            if (Number.isNaN(numeric)) {
                ctx[ctx.strict ? 'errors' : 'warnings'].push({
                    ...toDiagnostic(
                        ctx.strict ? 'error' : 'warning',
                        `Invalid numeric literal for JSON output: ${value.value}`,
                        path,
                        value.span
                    ),
                    code: 'FINALIZE_UNSAFE_NUMBER',
                });
                return value.value;
            }
            if (!Number.isFinite(numeric) || Math.abs(numeric) > Number.MAX_SAFE_INTEGER) {
                ctx[ctx.strict ? 'errors' : 'warnings'].push({
                    ...toDiagnostic(
                        ctx.strict ? 'error' : 'warning',
                        `Numeric literal exceeds JSON safe range: ${value.value}`,
                        path,
                        value.span
                    ),
                    code: 'FINALIZE_UNSAFE_NUMBER',
                });
                return value.value;
            }
            return numeric;
        }
        case 'InfinityLiteral':
            ctx[ctx.strict ? 'errors' : 'warnings'].push({
                ...toDiagnostic(
                    ctx.strict ? 'error' : 'warning',
                    `Infinity literal is not representable in the strict JSON profile: ${value.value}`,
                    path,
                    value.span
                ),
                code: 'FINALIZE_JSON_PROFILE_INFINITY',
            });
            return value.value;
        case 'NaNLiteral':
            ctx[ctx.strict ? 'errors' : 'warnings'].push({
                ...toDiagnostic(
                    ctx.strict ? 'error' : 'warning',
                    `NaN literal is not representable in the strict JSON profile: ${value.value}`,
                    path,
                    value.span
                ),
                code: 'FINALIZE_JSON_PROFILE_NAN',
            });
            return value.value;
        case 'SymbolicLiteral':
            ctx[ctx.strict ? 'errors' : 'warnings'].push({
                ...toDiagnostic(
                    ctx.strict ? 'error' : 'warning',
                    `Symbolic literal is not representable in the strict JSON profile: ${value.raw}`,
                    path,
                    value.span
                ),
                code: 'FINALIZE_JSON_PROFILE_SYMBOL',
            });
            return value.value;
        case 'NullLiteral':
            if (value.mode === 'reserved' && value.value === 'none') {
                return null;
            }
            ctx[ctx.strict ? 'errors' : 'warnings'].push({
                ...toDiagnostic(
                    ctx.strict ? 'error' : 'warning',
                    `Null literal is not losslessly representable in the strict JSON profile: ${value.raw}`,
                    path,
                    value.span
                ),
                code: 'FINALIZE_JSON_PROFILE_NULL',
            });
            return value.raw;
        case 'BooleanLiteral':
            return value.value;
        case 'ToggleLiteral':
            return value.value === 'yes' || value.value === 'on';
        case 'HexLiteral':
            // Source JSON retains authored hex case even though AES normalises it.
            return value.raw.slice(1).replace(/_/g, '');
        case 'RadixLiteral': {
            const normalized = value.value.replace(/_/g, '');
            const resolved = resolveAeonRadixBaseFromDatatype(datatype ?? datatypeForPath(path, ctx));
            const radixBase = resolved.kind === 'base' ? resolved.base : undefined;
            if (resolved.kind === 'invalid' || radixBase !== undefined && exceedsDeclaredRadix(normalized, radixBase)) {
                ctx[ctx.strict ? 'errors' : 'warnings'].push({
                    ...toDiagnostic(
                        ctx.strict ? 'error' : 'warning',
                        resolved.kind === 'invalid'
                            ? 'Invalid declared radix base: expected one integral number from 2 to 64'
                            : `Radix literal exceeds declared radix ${radixBase}: %${value.value}`,
                        path,
                        value.span
                    ),
                    code: 'FINALIZE_INVALID_RADIX_BASE',
                });
            }
            return normalized;
        }
        case 'EncodingLiteral':
        case 'SeparatorLiteral':
        case 'SansaAddressLiteral':
        case 'DateLiteral':
        case 'DateTimeLiteral':
        case 'TimeLiteral':
            return value.value;
        case 'ObjectNode':
            return objectToJson(value.bindings, ctx, path, projection);
        case 'ListNode':
        case 'TupleLiteral':
            return indexedValuesToJson(value.elements, ctx, path, projection);
        case 'NodeLiteral': {
            const nodeAttrs = attributesToJson(value.attributes, ctx, path, projection);
            return {
                $node: value.tag,
                ...(nodeAttrs ? { '@': nodeAttrs } : {}),
                $children: indexedValuesToJson(value.children, ctx, path, projection),
            };
        }
        case 'CloneReference': {
            const resolved = resolveCloneReference(value.path, ctx);
            if (resolved) {
                if (ctx.activeClonePaths.includes(resolved.targetPath)) {
                    pushReferenceDiagnostic(
                        ctx,
                        `Reference cycle detected during JSON finalization: '${resolved.targetPath}'`,
                        'REFERENCE_CYCLE',
                        path,
                        value.span
                    );
                    return referenceToJson('~', value.path, ctx, path, value.span, false);
                }
                const observedDepth = ctx.activeClonePaths.length + 1;
                if (ctx.maxReferenceDepth !== undefined && observedDepth > ctx.maxReferenceDepth) {
                    pushReferenceDiagnostic(
                        ctx,
                        `Reference materialization depth ${observedDepth} exceeds maxReferenceDepth ${ctx.maxReferenceDepth}`,
                        'FINALIZE_REFERENCE_DEPTH_EXCEEDED',
                        path,
                        value.span
                    );
                    return referenceToJson('~', value.path, ctx, path, value.span, false);
                }

                if (!consumeCloneBudget(resolved.targetPath, resolved.value, ctx, path, value.span)) {
                    return referenceToJson('~', value.path, ctx, path, value.span, false);
                }

                ctx.activeClonePaths.push(resolved.targetPath);
                try {
                    return valueToJson(resolved.value, ctx, path, projection, datatype);
                } finally {
                    ctx.activeClonePaths.pop();
                }
            }
            return referenceToJson('~', value.path, ctx, path, value.span);
        }
        case 'PointerReference':
            return referenceToJson('~>', value.path, ctx, path, value.span, ctx.referenceStrategy === 'tokens');
        default:
            return null;
    }
}

function indexedValuesToJson(
    values: readonly Value[], ctx: JsonContext, path: string, projection: ProjectionState,
): JsonValue[] {
    const result: JsonValue[] = [];
    const indices = ctx.projectedArrayIndices ? new Map<number, number>() : undefined;
    for (const [index, value] of values.entries()) {
        const childPath = `${path}[${index}]`;
        if (!shouldIncludeProjectedPath(childPath, projection)) continue;
        indices?.set(index, result.length);
        result.push(valueToJson(value, ctx, childPath, projection));
    }
    if (indices) ctx.projectedArrayIndices?.set(result, indices);
    return result;
}

function objectToJson(bindings: readonly Binding[], ctx: JsonContext, basePath: string, projection: ProjectionState): JsonObject {
    const obj: JsonObject = {};
    const attrEntries: JsonObject = {};
    for (const binding of bindings) {
        const key = binding.key;
        const entryPath = appendMemberPath(basePath, key);
        if (!shouldIncludeProjectedPath(entryPath, projection)) {
            continue;
        }
        if (isReservedObjectKey(key)) {
            ctx.errors.push(reservedKeyDiagnostic(key, entryPath, binding.span));
            continue;
        }
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
            const diag = toDiagnostic(
                ctx.strict ? 'error' : 'warning',
                `Duplicate object key during JSON finalization: ${key}`,
                entryPath,
                binding.span
            );
            if (ctx.strict) ctx.errors.push(diag);
            else ctx.warnings.push(diag);
            if (ctx.strict) continue;
        }
        obj[key] = valueToJson(
            binding.value,
            ctx,
            entryPath,
            projection,
            binding.datatype ? formatDatatypeAnnotation(binding.datatype) : undefined
        );
        const attrJson = mergeAttributeJsonObjects(
            attributesToJson(binding.attributes, ctx, entryPath, projection),
            indexedChildAnnotationsToJson(binding.value, ctx, entryPath, projection),
        );
        if (attrJson) {
            attrEntries[key] = attrJson;
        }
    }
    if (Object.keys(attrEntries).length > 0) {
        obj['@'] = attrEntries;
    }
    return obj;
}

function isReservedObjectKey(key: string): boolean {
    return RESERVED_OBJECT_KEYS.has(key);
}

function referenceToJson(
    prefix: '~' | '~>',
    pathParts: readonly ReferencePathPart[],
    ctx: JsonContext,
    path: string,
    span: unknown,
    emitDiagnostic: boolean = true
): JsonValue {
    const token = `${prefix}${formatReferencePath(pathParts)}`;
    if (!emitDiagnostic) {
        return token;
    }
    const diag = toDiagnostic(
        ctx.strict ? 'error' : 'warning',
        `Reference left unresolved during JSON finalization: ${token}`,
        path,
        span
    );
    const coded = { ...diag, code: 'FINALIZE_UNRESOLVED_REFERENCE' };
    if (ctx.strict) ctx.errors.push(coded);
    else ctx.warnings.push(coded);
    return token;
}

function pushReferenceDiagnostic(
    ctx: JsonContext,
    message: string,
    code: string,
    path: string,
    span: unknown
): void {
    ctx.errors.push({
        ...toDiagnostic('error', message, path, span),
        code,
    });
}

function resolveCloneReference(
    pathParts: readonly ReferencePathPart[],
    ctx: JsonContext
): ResolvedCloneTarget | null {
    const targetPath = formatCloneTargetPath(pathParts);

    for (let split = pathParts.length; split >= 1; split--) {
        const prefix = pathParts.slice(0, split);
        if (prefix.some((part) => typeof part === 'object' && part !== null && 'type' in part && part.type === 'attr')) {
            continue;
        }

        const prefixPath = formatCloneTargetPath(prefix);
        const targetIndex = ctx.pathToIndex.get(prefixPath);
        if (targetIndex === undefined) continue;

        const target = ctx.aes[targetIndex];
        if (!target) return null;

        const remainder = pathParts.slice(split);
        if (remainder.length === 0) {
            return { value: target.value, targetPath };
        }

        const resolved = resolveEventSubpath(target, remainder);
        if (resolved) {
            return { value: resolved, targetPath };
        }
    }

    return null;
}

function consumeCloneBudget(
    targetPath: string,
    value: Value,
    ctx: JsonContext,
    path: string,
    span: unknown
): boolean {
    if (ctx.maxMaterializedWeight === undefined) {
        return true;
    }

    const weight = measureMaterializedWeight(value, ctx, targetPath, new Set<string>(), path);
    const nextWeight = ctx.materializedWeight + weight;
    if (nextWeight <= ctx.maxMaterializedWeight) {
        ctx.materializedWeight = nextWeight;
        return true;
    }

    pushReferenceDiagnostic(
        ctx,
        `Reference materialization budget exceeded for '${targetPath}' (budget=maxMaterializedWeight, observed=${nextWeight}, limit=${ctx.maxMaterializedWeight})`,
        'FINALIZE_REFERENCE_BUDGET_EXCEEDED',
        path,
        span
    );
    return false;
}

function measureMaterializedWeight(
    value: Value,
    ctx: JsonContext,
    currentPath: string,
    stack: Set<string>,
    projectedPath: string,
): number {
    if (stack.has(currentPath)) {
        return 1;
    }

    switch (value.type) {
        case 'TypedValue':
            return measureMaterializedWeight(value.value, ctx, currentPath, stack, projectedPath);
        case 'ProseLiteral':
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
        case 'PointerReference':
            return 1;
        case 'CloneReference': {
            const resolved = resolveCloneReference(value.path, ctx);
            if (!resolved) {
                return 1;
            }
            if (!ctx.projection.projected && ctx.materializedWeightCache.has(resolved.targetPath)) {
                return ctx.materializedWeightCache.get(resolved.targetPath)!;
            }
            const nextStack = new Set(stack);
            nextStack.add(currentPath);
            const weight = measureMaterializedWeight(resolved.value, ctx, resolved.targetPath, nextStack, projectedPath);
            if (!ctx.projection.projected) ctx.materializedWeightCache.set(resolved.targetPath, weight);
            return weight;
        }
        case 'ObjectNode':
            return value.bindings.reduce((sum, binding) => {
                const childPath = appendMemberPath(currentPath, binding.key);
                const childProjectionPath = appendMemberPath(projectedPath, binding.key);
                if (!shouldIncludeProjectedPath(childProjectionPath, ctx.projection)) return sum;
                return sum
                    + measureMaterializedWeight(binding.value, ctx, childPath, stack, childProjectionPath)
                    + measureAttributeWeight(binding.attributes, ctx, childPath, stack, childProjectionPath)
                    + measureIndexedAttributeWeight(binding.value, ctx, childPath, stack, childProjectionPath);
            }, 0);
        case 'ListNode':
        case 'TupleLiteral':
            return value.elements.reduce((sum, element, index) => {
                const childPath = `${currentPath}[${index}]`;
                const childProjectionPath = `${projectedPath}[${index}]`;
                return shouldIncludeProjectedPath(childProjectionPath, ctx.projection)
                    ? sum + measureMaterializedWeight(element, ctx, childPath, stack, childProjectionPath)
                    : sum;
            }, 0) + measureAttributeWeight(value.attributes, ctx, currentPath, stack, projectedPath);
        case 'NodeLiteral':
            return 1
                + measureAttributeWeight(value.attributes, ctx, currentPath, stack, projectedPath)
                + value.children.reduce((sum, child, index) => {
                    const childPath = `${currentPath}[${index}]`;
                    const childProjectionPath = `${projectedPath}[${index}]`;
                    return shouldIncludeProjectedPath(childProjectionPath, ctx.projection)
                        ? sum + measureMaterializedWeight(child, ctx, childPath, stack, childProjectionPath)
                        : sum;
                }, 0);
        default:
            return 1;
    }
}

function measureAttributeWeight(
    attributes: readonly Attribute[] | undefined,
    ctx: JsonContext,
    currentPath: string,
    stack: Set<string>,
    projectedPath: string,
): number {
    if (!attributes) return 0;

    let total = 0;
    for (const attr of attributes) {
        for (const [key, entry] of attr.entries) {
            const entryPath = appendAttributePath(currentPath, key);
            const entryProjectionPath = appendAttributePath(projectedPath, key);
            if (!shouldIncludeProjectedPath(entryProjectionPath, ctx.projection)) continue;
            total += measureMaterializedWeight(entry.value, ctx, entryPath, stack, entryProjectionPath);
            total += measureAttributeWeight(entry.attributes, ctx, entryPath, stack, entryProjectionPath);
            total += measureIndexedAttributeWeight(entry.value, ctx, entryPath, stack, entryProjectionPath);
        }
    }
    return total;
}

function measureIndexedAttributeWeight(
    value: Value, ctx: JsonContext, path: string, stack: Set<string>, projectedPath: string,
): number {
    let weight = 0;
    for (const [index, child] of (indexedChildren(value) ?? []).entries()) {
        if (child.type === 'TypedValue' && child.attributes.length > 0) {
            weight += measureAttributeWeight(child.attributes, ctx, `${path}[${index}]`, stack, `${projectedPath}[${index}]`);
        }
    }
    return weight;
}

function formatCloneTargetPath(pathParts: readonly ReferencePathPart[]): string {
    if (pathParts.length === 0) return '$';
    let result = '$';
    for (const part of pathParts) {
        if (typeof part === 'number') {
            result += `[${part}]`;
        } else if (typeof part === 'string') {
            result = appendMemberPath(result, part);
        } else {
            result = appendAttributePath(result, part.key);
        }
    }
    return result;
}

function attributesToJson(
    attributes: readonly Attribute[],
    ctx: JsonContext,
    path: string,
    projection: ProjectionState
): JsonObject | null {
    if (!attributes || attributes.length === 0) return null;
    const obj: JsonObject = {};
    const nestedAttrEntries: JsonObject = {};
    for (const attr of attributes) {
        for (const [key, entry] of attr.entries) {
            const entryPath = appendAttributePath(path, key);
            if (!shouldIncludeProjectedPath(entryPath, projection)) {
                continue;
            }
            if (isReservedObjectKey(key)) {
                ctx.errors.push(reservedKeyDiagnostic(key, entryPath, entry.value.span));
                continue;
            }
            obj[key] = valueToJson(
                entry.value,
                ctx,
                entryPath,
                projection,
                entry.datatype ? formatDatatypeAnnotation(entry.datatype) : undefined
            );
            const nested = mergeAttributeJsonObjects(
                attributesToJson(entry.attributes, ctx, entryPath, projection),
                indexedChildAnnotationsToJson(entry.value, ctx, entryPath, projection),
            );
            if (nested) {
                nestedAttrEntries[key] = nested;
            }
        }
    }
    if (Object.keys(nestedAttrEntries).length > 0) {
        obj['@'] = nestedAttrEntries;
    }
    return Object.keys(obj).length > 0 ? obj : null;
}

function indexedChildren(value: Value): readonly Value[] | undefined {
    if (value.type === 'ListNode' || value.type === 'TupleLiteral') return value.elements;
    return value.type === 'NodeLiteral' ? value.children : undefined;
}

function indexedChildAnnotationsToJson(
    value: Value,
    ctx: JsonContext,
    path: string,
    projection: ProjectionState
): JsonObject | null {
    const children = indexedChildren(value);
    if (!children) return null;

    const itemAttrs: JsonObject = {};
    for (const [index, child] of children.entries()) {
        if (child.type !== 'TypedValue' || child.attributes.length === 0) {
            continue;
        }
        const childPath = `${path}[${index}]`;
        const attrJson = attributesToJson(child.attributes, ctx, childPath, projection);
        if (attrJson) {
            itemAttrs[String(index)] = attrJson;
        }
    }

    return Object.keys(itemAttrs).length > 0 ? { '@items': itemAttrs } : null;
}

function mergeAttributeJsonObjects(left: JsonObject | null, right: JsonObject | null): JsonObject | null {
    if (left && right) {
        return { ...left, ...right };
    }
    return left ?? right;
}

function datatypeForPath(path: string, ctx: JsonContext): string | undefined {
    const canonicalPath = canonicalFinalizePath(path);
    const index = ctx.pathToIndex.get(canonicalPath);
    return index === undefined ? undefined : ctx.aes[index]?.datatype;
}

function canonicalFinalizePath(path: string): string {
    if (path === '$.payload' || path === '$.header') return '$';
    if (path.startsWith('$.payload.')) return `$.${path.slice('$.payload.'.length)}`;
    if (path.startsWith('$.payload.@')) return `$.${path.slice('$.payload'.length)}`;
    if (path.startsWith('$.header.')) return `$.${path.slice('$.header.'.length)}`;
    if (path.startsWith('$.header.@')) return `$.${path.slice('$.header'.length)}`;
    return path;
}

function exceedsDeclaredRadix(value: string, base: number): boolean {
    for (const ch of value) {
        if (ch === '+' || ch === '-' || ch === '.') continue;
        const digit = aeonRadixDigitValue(ch);
        if (digit == null || digit >= base) {
            return true;
        }
    }
    return false;
}

function ownsNodeAnnotations(value: Value, span: Span | undefined): boolean {
    return value.type === 'NodeLiteral' && (span === undefined || span.start.offset === value.span.start.offset);
}

function annotationsToJson(
    annotations: AssignmentEvent['annotations'],
    ctx: JsonContext,
    path: string,
    projection: ProjectionState
): JsonObject | null {
    if (!annotations || annotations.size === 0) return null;
    const obj: JsonObject = {};
    const nestedAttrEntries: JsonObject = {};
    for (const [key, entry] of annotations.entries() as IterableIterator<[string, AttributeEntry]>) {
        const entryPath = appendAttributePath(path, key);
        if (!shouldIncludeProjectedPath(entryPath, projection)) {
            continue;
        }
        if (isReservedObjectKey(key)) {
            ctx.errors.push(reservedKeyDiagnostic(key, entryPath, entry.value.span));
            continue;
        }
        obj[key] = valueToJson(entry.value, ctx, entryPath, projection, entry.datatype);
        const nested = mergeAttributeJsonObjects(
            ownsNodeAnnotations(entry.value, entry.span) ? null : annotationsToJson(entry.annotations, ctx, entryPath, projection),
            indexedChildAnnotationsToJson(entry.value, ctx, entryPath, projection),
        );
        if (nested) {
            nestedAttrEntries[key] = nested;
        }
    }
    if (Object.keys(nestedAttrEntries).length > 0) {
        obj['@'] = nestedAttrEntries;
    }
    return Object.keys(obj).length > 0 ? obj : null;
}

function scopedTopLevelPath(scope: FinalizeScope, branch: 'header' | 'payload', key: string): string {
    const basePath = scope === 'full' ? `$.${branch}` : '$';
    return appendMemberPath(basePath, key);
}

function isHeaderEvent(event: AssignmentEvent, key: string, header: FinalizeHeader | undefined): boolean {
    if (event.sourcePlane !== undefined) return event.sourcePlane === 'header';
    if (key === 'aeon:header') return true;
    if (!header || !key.startsWith('aeon:')) return false;
    return header.fields.has(key.slice('aeon:'.length));
}

function linkPointerReferences(
    document: JsonObject,
    aes: readonly AssignmentEvent[],
    ctx: JsonContext,
    projection: ProjectionState,
    scope: FinalizeScope,
    header: FinalizeHeader | undefined
): void {
    if (scope === 'header') {
        return;
    }

    const payloadRoot = scope === 'full' ? document.payload : document;
    if (!isContainer(payloadRoot)) {
        return;
    }

    for (const event of aes) {
        if (event.value.type !== 'PointerReference') continue;

        const topLevelKey = topLevelPayloadMemberKey(event);
        if (topLevelKey && isHeaderEvent(event, topLevelKey, header)) {
            continue;
        }

        const sourcePath = scope === 'full'
            ? `$.payload${formatPath(event.path).slice(1)}`
            : formatPath(event.path);
        if (!shouldIncludeProjectedPath(sourcePath, projection)) {
            continue;
        }

        const sourceEndpoint = endpointFromCanonicalPath(payloadRoot, event.path.segments.slice(1), ctx);
        if (!sourceEndpoint) {
            pushLinkDiagnostic(
                ctx,
                `Pointer source path could not be materialized: ${sourcePath}`,
                'POINTER_SOURCE_NOT_MATERIALIZED',
                sourcePath,
                event.span
            );
            continue;
        }

        const targetEndpoint = endpointFromReferencePath(payloadRoot, event.value.path, ctx);
        if (!targetEndpoint) {
            pushLinkDiagnostic(
                ctx,
                `Pointer target could not be materialized: ~>${formatReferencePath(event.value.path)}`,
                'POINTER_TARGET_NOT_MATERIALIZED',
                sourcePath,
                event.span
            );
            continue;
        }

        Object.defineProperty(sourceEndpoint.owner, sourceEndpoint.key, {
            enumerable: true,
            configurable: true,
            get() {
                return readJsonEndpoint(targetEndpoint);
            },
            set(next: JsonValue) {
                writeContainerValue(targetEndpoint.owner, targetEndpoint.key, next);
            },
        });
    }
}

function pushLinkDiagnostic(
    ctx: JsonContext,
    message: string,
    code: string,
    path: string,
    span: unknown
): void {
    const diag = {
        ...toDiagnostic(ctx.strict ? 'error' : 'warning', message, path, span),
        code,
    };
    if (ctx.strict) ctx.errors.push(diag);
    else ctx.warnings.push(diag);
}

function topLevelPayloadMemberKey(event: AssignmentEvent): string | null {
    const segment = event.path.segments[1];
    if (!segment || segment.type !== 'member') return null;
    return segment.key;
}

function endpointFromCanonicalPath(
    root: JsonValue,
    segments: readonly AssignmentEvent['path']['segments'][number][],
    ctx: JsonContext,
): JsonEndpoint | null {
    if (segments.length === 0) return null;
    const parentSegments = segments.slice(0, -1);
    const last = segments[segments.length - 1];
    if (!last || last.type === 'root' || last.type === 'header') return null;
    const owner = traverseCanonicalSegments(root, parentSegments, ctx);
    if (!owner) return null;
    return locateJsonEndpoint(owner, last.type === 'member' ? last.key : last.index, ctx);
}

function endpointFromReferencePath(
    root: JsonValue,
    pathParts: readonly ReferencePathPart[],
    ctx: JsonContext,
): JsonEndpoint | null {
    if (pathParts.length === 0) return null;
    const parentParts = pathParts.slice(0, -1);
    const last = pathParts[pathParts.length - 1];
    if (last === undefined || typeof last === 'object') {
        return null;
    }
    const owner = traverseReferenceParts(root, parentParts, ctx);
    return owner ? locateJsonEndpoint(owner, last, ctx) : null;
}

function traverseCanonicalSegments(
    current: JsonValue,
    segments: readonly AssignmentEvent['path']['segments'][number][],
    ctx: JsonContext,
): JsonContainer | null {
    let node: JsonValue = current;
    for (const segment of segments) {
        if (segment.type === 'root') continue;
        if (segment.type === 'header' || !isContainer(node)) return null;
        const next: JsonValue | undefined = segment.type === 'member'
            ? readContainerValue(node, segment.key, ctx)
            : readContainerValue(node, segment.index, ctx);
        if (next === undefined) return null;
        node = next;
    }
    return isContainer(node) ? node : null;
}

function traverseReferenceParts(
    current: JsonValue,
    parts: readonly ReferencePathPart[],
    ctx: JsonContext,
): JsonContainer | null {
    let node: JsonValue = current;
    for (const part of parts) {
        if (typeof part === 'object') {
            return null;
        }
        if (!isContainer(node)) return null;
        const next = readContainerValue(node, part, ctx);
        if (next === undefined) return null;
        node = next;
    }
    return isContainer(node) ? node : null;
}

function isContainer(value: JsonValue | undefined): value is JsonContainer {
    return Array.isArray(value) || (!!value && typeof value === 'object');
}

function locateJsonEndpoint(owner: JsonContainer, key: string | number, ctx: JsonContext): JsonEndpoint | null {
    if (typeof key === 'string') {
        return hasSafeOwnProperty(owner as JsonObject, key) ? { owner, key } : null;
    }
    const items = Array.isArray(owner) ? owner : owner.$children;
    if (!Array.isArray(items)) return null;
    const projected = ctx.projectedArrayIndices?.get(items);
    const index = projected ? projected.get(key) : key;
    return index !== undefined && Object.hasOwn(items, index) ? { owner: items, key: index } : null;
}

function readContainerValue(container: JsonContainer, key: string | number, ctx: JsonContext): JsonValue | undefined {
    const endpoint = locateJsonEndpoint(container, key, ctx);
    return endpoint ? readJsonEndpoint(endpoint) : undefined;
}

function readJsonEndpoint({ owner, key }: JsonEndpoint): JsonValue | undefined {
    return typeof key === 'number' ? (owner as JsonValue[])[key] : (owner as JsonObject)[key];
}

function writeContainerValue(container: JsonContainer, key: string | number, value: JsonValue): void {
    if (typeof key === 'number') {
        (container as JsonValue[])[key] = value;
        return;
    }
    if (!hasSafeOwnProperty(container as JsonObject, key)) {
        return;
    }
    const descriptor = Object.getOwnPropertyDescriptor(container, key);
    if (!descriptor) {
        return;
    }
    if (typeof descriptor.set === 'function') {
        descriptor.set.call(container, value);
        return;
    }
    if (!Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
        return;
    }
    Object.defineProperty(container, key, {
        value,
        writable: descriptor.writable ?? true,
        enumerable: descriptor.enumerable ?? true,
        configurable: descriptor.configurable ?? true,
    });
}
