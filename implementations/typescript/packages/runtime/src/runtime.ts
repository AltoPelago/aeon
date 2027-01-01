import {
    compile as compileProfile,
    createDefaultRegistry,
    type Diagnostic as ProfileDiagnostic,
    type Profile,
    type ProfileRef,
    type ProfileRegistry,
} from '@altopelago/aeon-profiles';
import {
    compile as compileCore,
    effectiveTelexConfiguration,
    effectiveAesConfiguration,
    type AeonicLimitsV1,
    type AnnotationRecord,
    type GrammarTarget,
    type EffectiveTelexConfiguration,
    type EffectiveAesConfiguration,
} from '@altopelago/aeon-core';
import {
    FILM_VERSION,
    decodeFilm,
    parseTelex,
    resolveRefs,
    validateTelexRecords,
    type AssignmentEvent,
    type Mode,
    type FilmDecodeOptions,
    type FilmStream,
    type ParsedTelex,
    type ResolveDiagnostic,
    type ResolveMeta,
    type TelexValidationOptions,
    type TelexValidationResult,
} from '@altopelago/aeon-aes';
import { materialize } from '@altopelago/aeon-tonic';
import {
    finalizeJson,
    finalizeLinkedJson,
    finalizeMap,
    finalizeNode,
    finalizePortableJson,
    type FinalizeHeader,
    type Diagnostic as FinalizeDiagnostic,
    type FinalizedMap,
    type FinalizedNodeDocument,
    type FinalizeMeta,
    type FinalizeScope,
    type JsonObject,
} from '@altopelago/aeon-finalize';
import { validate, type Diag as SchemaDiagnostic, type PortableAesBodyEvent, type ResultEnvelope, type SchemaV1 } from '@altopelago/aeos-core';

export type RuntimeMode = 'strict' | 'loose';
export type RuntimeOutput = 'json' | 'linked-json' | 'map' | 'node';

export interface RuntimeOptions {
    readonly mode?: RuntimeMode;
    /** Source grammar. Defaults to header-prose. */
    readonly target?: GrammarTarget;
    /** Trusted AEON behavior mode, ahead of profile defaults and document headers. */
    readonly effectiveMode?: Mode;
    /** Runtime preset alias. 'rich' maps to datatypePolicy=allow_custom unless explicitly overridden. */
    readonly preset?: 'rich';
    readonly datatypePolicy?: 'reserved_only' | 'allow_custom';
    readonly profile?: ProfileRef;
    readonly registry?: ProfileRegistry;
    readonly schema?: SchemaV1;
    readonly output?: RuntimeOutput;
    readonly materialization?: 'all' | 'projected';
    readonly includePaths?: readonly string[];
    readonly scope?: FinalizeScope;
    readonly includeAnnotations?: boolean;
    readonly maxInputBytes?: number;
    readonly maxAttributeDepth?: number;
    readonly maxClarifierValues?: number;
    /** @deprecated Use maxClarifierValues. */
    readonly maxSeparatorDepth?: number;
    readonly maxGenericDepth?: number;
    readonly maxGenericArguments?: number;
    readonly maxDatatypeComponents?: number;
    readonly maxValueNestingDepth?: number;
    readonly maxMaterializedWeight?: number;
    readonly maxReferenceDepth?: number;
    readonly trailingSeparatorDelimiterPolicy?: 'off' | 'warn' | 'error';
}

export interface RuntimeDiagnostic {
    readonly level: 'error' | 'warning';
    readonly phase: 5 | 6 | 7 | 8;
    readonly message: string;
    readonly code?: string;
    readonly path?: string;
    readonly span?: unknown;
}

export interface RuntimeMeta {
    readonly errors: readonly RuntimeDiagnostic[];
    readonly warnings: readonly RuntimeDiagnostic[];
    readonly profileId?: string;
    readonly version?: string;
    readonly schema?: ResultEnvelope;
    readonly resolution?: ResolveMeta;
    readonly finalization?: FinalizeMeta;
    readonly telex?: TelexValidationResult;
    readonly film?: {
        readonly valid: true;
        readonly version: typeof FILM_VERSION;
        readonly profile: string;
        readonly projection: string | null;
    };
    readonly effectiveLimits?: EffectiveTelexConfiguration;
    readonly effectiveAesLimits?: EffectiveAesConfiguration;
}

export interface RuntimeResult {
    readonly aes: readonly AssignmentEvent[];
    readonly annotations?: readonly AnnotationRecord[];
    readonly document?: JsonObject | FinalizedMap | FinalizedNodeDocument;
    readonly meta: RuntimeMeta;
}

export interface TelexRuntimeOptions extends Omit<TelexValidationOptions, 'profile' | 'projection'> {
    readonly mode?: RuntimeMode;
    readonly schema?: SchemaV1;
    readonly scope?: FinalizeScope;
    readonly maxMaterializedWeight?: number;
    readonly maxReferenceDepth?: number;
    readonly trailingSeparatorDelimiterPolicy?: 'off' | 'warn' | 'error';
    /** Trusted, consumer-selected common limits document. */
    readonly aeonicLimits?: AeonicLimitsV1;
}

export interface TelexRuntimeResult {
    readonly aes: ParsedTelex['records'];
    readonly parsed?: ParsedTelex;
    readonly document?: JsonObject;
    readonly meta: RuntimeMeta;
}

export interface FilmRuntimeOptions extends FilmDecodeOptions {
    readonly mode?: RuntimeMode;
    readonly schema?: SchemaV1;
    readonly scope?: FinalizeScope;
    readonly maxMaterializedWeight?: number;
    readonly maxReferenceDepth?: number;
    readonly trailingSeparatorDelimiterPolicy?: 'off' | 'warn' | 'error';
    /** Trusted, consumer-selected common limits document. */
    readonly aeonicLimits?: AeonicLimitsV1;
}

export interface FilmRuntimeResult {
    readonly aes: FilmStream['records'];
    readonly decoded?: FilmStream;
    readonly document?: JsonObject;
    readonly meta: RuntimeMeta;
}

export interface TypedRuntimeOptions<TDocument> extends Omit<RuntimeOptions, 'schema' | 'output'> {
    readonly schema: SchemaV1;
    readonly guard?: (value: unknown) => value is TDocument;
    readonly output?: 'json' | 'linked-json';
}

export interface TypedRuntimeResult<TDocument> extends Omit<RuntimeResult, 'document'> {
    readonly document?: TDocument;
}

export type TypedBinderOptions<TDocument> = Omit<TypedRuntimeOptions<TDocument>, 'schema'>;

function asDiag(level: 'error' | 'warning', phase: 5 | 6 | 7 | 8, source: {
    message: string;
    code?: string;
    path?: string;
    span?: unknown;
}): RuntimeDiagnostic {
    return {
        level,
        phase,
        message: source.message,
        ...(source.code !== undefined ? { code: source.code } : {}),
        ...(source.path !== undefined ? { path: source.path } : {}),
        ...(source.span !== undefined ? { span: source.span } : {}),
    };
}

function resolveProfile(profile: ProfileRef | undefined, registry: ProfileRegistry): Profile | null {
    if (!profile) return registry.get('core') ?? null;
    if (typeof profile === 'string') return registry.get(profile) ?? null;
    return profile;
}

function stripProfileProcessors(profile: Profile): Profile {
    return {
        id: profile.id,
        ...(profile.version !== undefined ? { version: profile.version } : {}),
        compile: profile.compile,
    };
}

function finalizeByOutput(
    aes: readonly AssignmentEvent[],
    output: RuntimeOutput,
    mode: RuntimeMode,
    options: {
        readonly materialization?: RuntimeOptions['materialization'];
        readonly includePaths?: RuntimeOptions['includePaths'];
        readonly scope?: RuntimeOptions['scope'];
        readonly header?: FinalizeHeader;
        readonly maxMaterializedWeight?: RuntimeOptions['maxMaterializedWeight'];
        readonly maxReferenceDepth?: RuntimeOptions['maxReferenceDepth'];
    }
): {
    readonly document: JsonObject | FinalizedMap | FinalizedNodeDocument;
    readonly meta?: FinalizeMeta;
} {
    const finalizeOptions = {
        mode,
        ...(options.materialization !== undefined ? { materialization: options.materialization } : {}),
        ...(options.includePaths !== undefined ? { includePaths: options.includePaths } : {}),
        ...(options.scope !== undefined ? { scope: options.scope } : {}),
        ...(options.header !== undefined ? { header: options.header } : {}),
        ...(options.maxMaterializedWeight !== undefined ? { maxMaterializedWeight: options.maxMaterializedWeight } : {}),
        ...(options.maxReferenceDepth !== undefined ? { maxReferenceDepth: options.maxReferenceDepth } : {}),
    };
    if (output === 'map') return finalizeMap(aes, finalizeOptions);
    if (output === 'node') return finalizeNode(aes, finalizeOptions);
    if (output === 'linked-json') return finalizeLinkedJson(aes, finalizeOptions);
    return finalizeJson(aes, finalizeOptions);
}

function appendProfileDiagnostics(
    errors: RuntimeDiagnostic[],
    warnings: RuntimeDiagnostic[],
    diagnostics: readonly ProfileDiagnostic[] | undefined
): void {
    if (!diagnostics) return;
    for (const diag of diagnostics) {
        if (diag.level === 'error') {
            errors.push(asDiag('error', 5, diag));
        } else {
            warnings.push(asDiag('warning', 5, diag));
        }
    }
}

function appendSchemaDiagnostics(
    errors: RuntimeDiagnostic[],
    warnings: RuntimeDiagnostic[],
    diagnostics: readonly SchemaDiagnostic[],
    level: 'error' | 'warning'
): void {
    for (const diag of diagnostics) {
        const target = level === 'error' ? errors : warnings;
        target.push(asDiag(level, 6, {
            message: diag.message,
            code: diag.code,
            path: diag.path,
            span: diag.span,
        }));
    }
}

function appendResolveDiagnostics(
    errors: RuntimeDiagnostic[],
    warnings: RuntimeDiagnostic[],
    diagnostics: readonly ResolveDiagnostic[] | undefined,
    level: 'error' | 'warning'
): void {
    if (!diagnostics) return;
    for (const diag of diagnostics) {
        const target = level === 'error' ? errors : warnings;
        target.push(asDiag(level, 7, diag));
    }
}

function appendFinalizeDiagnostics(
    errors: RuntimeDiagnostic[],
    warnings: RuntimeDiagnostic[],
    diagnostics: readonly FinalizeDiagnostic[] | undefined,
    level: 'error' | 'warning'
): void {
    if (!diagnostics) return;
    for (const diag of diagnostics) {
        const target = level === 'error' ? errors : warnings;
        target.push(asDiag(level, 8, diag));
    }
}

export function runRuntime(input: string, options: RuntimeOptions = {}): RuntimeResult {
    const mode = options.mode ?? 'strict';
    const { target = 'header-prose' } = options;
    const output = options.output ?? 'json';
    const includeAnnotations = options.includeAnnotations ?? false;
    const scope = options.scope ?? 'payload';
    const maxInputBytes = options.maxInputBytes;
    const maxAttributeDepth = options.maxAttributeDepth ?? 1;
    const maxGenericDepth = options.maxGenericDepth ?? 2;
    const maxGenericArguments = options.maxGenericArguments ?? 32;
    const maxDatatypeComponents = options.maxDatatypeComponents ?? 64;
    const maxValueNestingDepth = options.maxValueNestingDepth;

    const errors: RuntimeDiagnostic[] = [];
    const warnings: RuntimeDiagnostic[] = [];

    const registry = options.registry ?? createDefaultRegistry();
    const profile = resolveProfile(options.profile, registry);

    if (!profile) {
        errors.push(asDiag('error', 5, {
            message: `Unknown profile: ${String(options.profile ?? 'core')}`,
            code: 'PROFILE_NOT_FOUND',
        }));
        return {
            aes: [],
            meta: { errors, warnings },
        };
    }

    if (profile.processors && profile.processors.length > 0) {
        warnings.push(asDiag('warning', 5, {
            message: `Profile '${profile.id}' processors were skipped to enforce phase order (schema before resolve).`,
            code: 'PROFILE_PROCESSORS_SKIPPED',
        }));
    }

    const effectiveMode = options.effectiveMode ?? profile.coreDefaults?.mode;
    const maxClarifierValues = options.maxClarifierValues ?? options.maxSeparatorDepth ?? profile.coreDefaults?.maxClarifierValues ?? 1;
    const legacyDefaults = target === 'legacy' && profile.coreDefaults === undefined && options.effectiveMode === undefined;
    const datatypePolicy = options.datatypePolicy
        ?? (options.preset === 'rich' ? 'allow_custom' : profile.coreDefaults?.datatypePolicy)
        ?? (legacyDefaults ? 'reserved_only' : undefined);
    const compileResult = compileProfile(input, {
        target,
        profile: stripProfileProcessors(profile),
        registry,
        mode,
        ...(effectiveMode ? { effectiveMode } : {}),
        ...(datatypePolicy ? { datatypePolicy } : {}),
        ...(maxInputBytes !== undefined ? { maxInputBytes } : {}),
        maxAttributeDepth,
        maxClarifierValues,
        maxGenericDepth,
        maxGenericArguments,
        maxDatatypeComponents,
        ...(maxValueNestingDepth !== undefined ? { maxValueNestingDepth } : {}),
    });

    const needCoreMetadata = includeAnnotations || scope !== 'payload';
    const coreResult = needCoreMetadata
        ? compileCore(input, {
            target,
            recovery: mode === 'loose',
            ...(effectiveMode ? { mode: effectiveMode } : {}),
            ...(datatypePolicy ? { datatypePolicy } : {}),
            ...(maxInputBytes !== undefined ? { maxInputBytes } : {}),
            maxAttributeDepth,
            maxClarifierValues,
            maxGenericDepth,
            maxGenericArguments,
            maxDatatypeComponents,
            ...(maxValueNestingDepth !== undefined ? { maxValueNestingDepth } : {}),
            emitAnnotations: includeAnnotations,
        })
        : null;

    const annotations = includeAnnotations ? (coreResult?.annotations ?? []) : undefined;

    appendProfileDiagnostics(errors, warnings, compileResult.meta?.errors);
    appendProfileDiagnostics(errors, warnings, compileResult.meta?.warnings);

    let aes = compileResult.aes;

    if ((mode === 'strict' || target !== 'legacy' || output === 'map') && errors.length > 0) {
        return {
            aes,
            ...(annotations ? { annotations } : {}),
            meta: {
                errors,
                warnings,
                ...(compileResult.meta?.profileId ? { profileId: compileResult.meta.profileId } : {}),
                ...(compileResult.meta?.version ? { version: compileResult.meta.version } : {}),
            },
        };
    }

    let schemaResult: ResultEnvelope | undefined;
    if (options.schema) {
        schemaResult = validate(aes, options.schema, {
            ...(options.trailingSeparatorDelimiterPolicy !== undefined
                ? { trailingSeparatorDelimiterPolicy: options.trailingSeparatorDelimiterPolicy }
                : {}),
        });
        appendSchemaDiagnostics(errors, warnings, schemaResult.errors, 'error');
        appendSchemaDiagnostics(errors, warnings, schemaResult.warnings, 'warning');

        if (mode === 'strict' && schemaResult.errors.length > 0) {
            return {
                aes,
                ...(annotations ? { annotations } : {}),
                meta: {
                    errors,
                    warnings,
                    ...(compileResult.meta?.profileId ? { profileId: compileResult.meta.profileId } : {}),
                    ...(compileResult.meta?.version ? { version: compileResult.meta.version } : {}),
                    schema: schemaResult,
                },
            };
        }
    }

    // JSON must decide which occurrences survive projection and reserve
    // weight before copying. Eager expansion would bypass both decisions.
    // Maps preserve symbolic references regardless of selection.
    const deferExpansion = output === 'map' || (output === 'json' || output === 'linked-json')
        && (options.materialization === 'projected' || options.maxMaterializedWeight !== undefined);
    const resolved = deferExpansion ? { aes, meta: undefined } : resolveRefs(aes, {
        mode,
        ...(options.maxReferenceDepth !== undefined ? { maxReferenceDepth: options.maxReferenceDepth } : {}),
        ...(options.maxMaterializedWeight !== undefined ? { maxMaterializedWeight: options.maxMaterializedWeight } : {}),
    });
    appendResolveDiagnostics(errors, warnings, resolved.meta?.errors, 'error');
    appendResolveDiagnostics(errors, warnings, resolved.meta?.warnings, 'warning');

    aes = resolved.aes;

    const tonicResult = materialize({
        aes,
        ...(annotations ? { annotations } : {}),
    });
    aes = tonicResult.aes;
    const materializedAnnotations = tonicResult.annotations;

    if (mode === 'strict' && resolved.meta?.errors && resolved.meta.errors.length > 0) {
        return {
            aes,
            ...(materializedAnnotations ? { annotations: materializedAnnotations } : {}),
            meta: {
                errors,
                warnings,
                ...(compileResult.meta?.profileId ? { profileId: compileResult.meta.profileId } : {}),
                ...(compileResult.meta?.version ? { version: compileResult.meta.version } : {}),
                ...(schemaResult ? { schema: schemaResult } : {}),
                ...(resolved.meta ? { resolution: resolved.meta } : {}),
            },
        };
    }

    const finalized = finalizeByOutput(aes, output, mode, {
        materialization: options.materialization,
        includePaths: options.includePaths,
        scope,
        ...(coreResult?.header ? { header: coreResult.header } : {}),
        ...(options.maxMaterializedWeight !== undefined ? { maxMaterializedWeight: options.maxMaterializedWeight } : {}),
        ...(options.maxReferenceDepth !== undefined ? { maxReferenceDepth: options.maxReferenceDepth } : {}),
    });
    appendFinalizeDiagnostics(errors, warnings, finalized.meta?.errors, 'error');
    appendFinalizeDiagnostics(errors, warnings, finalized.meta?.warnings, 'warning');

    return {
        aes,
        ...(materializedAnnotations ? { annotations: materializedAnnotations } : {}),
        document: finalized.document,
        meta: {
            errors,
            warnings,
            ...(compileResult.meta?.profileId ? { profileId: compileResult.meta.profileId } : {}),
            ...(compileResult.meta?.version ? { version: compileResult.meta.version } : {}),
            ...(schemaResult ? { schema: schemaResult } : {}),
            ...(resolved.meta ? { resolution: resolved.meta } : {}),
            ...(finalized.meta ? { finalization: finalized.meta } : {}),
        },
    };
}

/**
 * Run the portable runtime path for an already-encoded Telex stream.
 *
 * Telex is decoded and checked as portable AES before schema validation or
 * materialization. Parser-AST profiles, AEON source processors, and tonics are
 * intentionally absent from this transport-neutral path.
 */
export function runTelexRuntime(input: string, options: TelexRuntimeOptions = {}): TelexRuntimeResult {
    const mode = options.mode ?? 'strict';
    const scope = options.scope ?? 'payload';
    const effectiveLimits = runtimeEffectiveTelexConfiguration(options);
    const codecOptions = effectiveLimits ? { ...effectiveLimits.telex, ...options } : options;
    const errors: RuntimeDiagnostic[] = [];
    const warnings: RuntimeDiagnostic[] = [];
    let parsed: ParsedTelex;

    try {
        parsed = parseTelex(input, codecOptions);
    } catch (error) {
        const failure = error as { readonly code?: string; readonly message?: string };
        errors.push(asDiag('error', 5, {
            code: failure.code ?? 'TELEX_SYNTAX_ERROR',
            message: failure.message ?? String(error),
        }));
        return { aes: [], meta: { errors, warnings, ...(effectiveLimits ? { effectiveLimits } : {}) } };
    }

    const telex = validateTelexRecords(parsed.records, {
        ...codecOptions,
        profile: parsed.profile,
        projection: parsed.projection,
    });
    for (const diagnostic of telex.diagnostics) {
        errors.push(asDiag('error', 5, diagnostic));
    }
    if (!telex.valid) {
        return {
            aes: parsed.records,
            parsed,
            meta: { errors, warnings, telex, ...(effectiveLimits ? { effectiveLimits } : {}) },
        };
    }

    let schemaResult: ResultEnvelope | undefined;
    if (options.schema) {
        const body = parsed.records.filter((record): record is PortableAesBodyEvent => (
            typeof record.path === 'string'
            && typeof record.kind === 'string'
            && record.header === undefined
        ));
        schemaResult = validate(body, options.schema, {
            ...(options.trailingSeparatorDelimiterPolicy !== undefined
                ? { trailingSeparatorDelimiterPolicy: options.trailingSeparatorDelimiterPolicy }
                : {}),
        });
        appendSchemaDiagnostics(errors, warnings, schemaResult.errors, 'error');
        appendSchemaDiagnostics(errors, warnings, schemaResult.warnings, 'warning');
        if (mode === 'strict' && schemaResult.errors.length > 0) {
            return {
                aes: parsed.records,
                parsed,
                meta: { errors, warnings, telex, schema: schemaResult, ...(effectiveLimits ? { effectiveLimits } : {}) },
            };
        }
    }

    const finalized = finalizePortableJson(parsed.records, {
        ...(effectiveLimits?.finalization ?? {}),
        ...options,
        target: 'legacy',
        profile: parsed.profile,
        projection: parsed.projection,
        mode,
        scope,
    });
    appendFinalizeDiagnostics(errors, warnings, finalized.meta?.errors, 'error');
    appendFinalizeDiagnostics(errors, warnings, finalized.meta?.warnings, 'warning');

    return {
        aes: parsed.records,
        parsed,
        document: finalized.document,
        meta: {
            errors,
            warnings,
            telex,
            ...(effectiveLimits ? { effectiveLimits } : {}),
            ...(schemaResult ? { schema: schemaResult } : {}),
            ...(finalized.meta ? { finalization: finalized.meta } : {}),
        },
    };
}

/**
 * Run the portable runtime path for a reader-first Film v1 stream.
 *
 * Film decoding performs complete AES validation before schema validation or
 * materialization. This surface deliberately provides no Film encoder.
 */
export function runFilmRuntime(input: Uint8Array, options: FilmRuntimeOptions = {}): FilmRuntimeResult {
    const mode = options.mode ?? 'strict';
    const scope = options.scope ?? 'payload';
    const effectiveLimits = runtimeEffectiveAesConfiguration(options);
    const codecOptions = effectiveLimits
        ? { ...options, aesLimits: effectiveLimits.aes }
        : options;
    const errors: RuntimeDiagnostic[] = [];
    const warnings: RuntimeDiagnostic[] = [];
    let decoded: FilmStream;

    try {
        decoded = decodeFilm(input, codecOptions);
    } catch (error) {
        const failure = error as { readonly code?: string; readonly message?: string };
        errors.push(asDiag('error', 5, {
            code: failure.code ?? 'FILM_DECODE_ERROR',
            message: failure.message ?? String(error),
        }));
        return { aes: [], meta: { errors, warnings, ...(effectiveLimits ? { effectiveAesLimits: effectiveLimits } : {}) } };
    }

    const film = {
        valid: true as const,
        version: FILM_VERSION,
        profile: decoded.profile,
        projection: decoded.projection,
    };

    let schemaResult: ResultEnvelope | undefined;
    if (options.schema) {
        const body = decoded.records.filter((record): record is PortableAesBodyEvent => (
            typeof record.path === 'string'
            && typeof record.kind === 'string'
            && record.header === undefined
        ));
        schemaResult = validate(body, options.schema, {
            ...(options.trailingSeparatorDelimiterPolicy !== undefined
                ? { trailingSeparatorDelimiterPolicy: options.trailingSeparatorDelimiterPolicy }
                : {}),
        });
        appendSchemaDiagnostics(errors, warnings, schemaResult.errors, 'error');
        appendSchemaDiagnostics(errors, warnings, schemaResult.warnings, 'warning');
        if (mode === 'strict' && schemaResult.errors.length > 0) {
            return {
                aes: decoded.records,
                decoded,
                meta: {
                    errors,
                    warnings,
                    film,
                    schema: schemaResult,
                    ...(effectiveLimits ? { effectiveAesLimits: effectiveLimits } : {}),
                },
            };
        }
    }

    const finalized = finalizePortableJson(decoded.records, {
        ...(effectiveLimits?.finalization ?? {}),
        ...(effectiveLimits?.aes ?? {}),
        ...options,
        ...runtimeFilmAesValidationOptions(options),
        target: 'legacy',
        profile: decoded.profile,
        projection: decoded.projection,
        mode,
        scope,
    });
    appendFinalizeDiagnostics(errors, warnings, finalized.meta?.errors, 'error');
    appendFinalizeDiagnostics(errors, warnings, finalized.meta?.warnings, 'warning');

    return {
        aes: decoded.records,
        decoded,
        document: finalized.document,
        meta: {
            errors,
            warnings,
            film,
            ...(effectiveLimits ? { effectiveAesLimits: effectiveLimits } : {}),
            ...(schemaResult ? { schema: schemaResult } : {}),
            ...(finalized.meta ? { finalization: finalized.meta } : {}),
        },
    };
}

function runtimeFilmAesValidationOptions(options: FilmDecodeOptions): TelexValidationOptions {
    const {
        filmLimits: _filmLimits,
        maxInputBytes: _maxInputBytes,
        maxRecordBytes: _maxRecordBytes,
        maxFieldBytes: _maxFieldBytes,
        maxBufferedBytes: _maxBufferedBytes,
        aesLimits,
        limits,
        ...shared
    } = options;
    return { ...shared, ...(limits ?? {}), ...(aesLimits ?? {}) };
}

function runtimeEffectiveAesConfiguration(
    options: FilmRuntimeOptions,
): EffectiveAesConfiguration | undefined {
    if (!options.aeonicLimits) return undefined;
    const selected = effectiveAesConfiguration(options.aeonicLimits);
    const aes = { ...selected.aes };
    const overrides = runtimeFilmAesValidationOptions(options);
    let overridesApplied = false;
    for (const key of Object.keys(aes) as (keyof typeof aes)[]) {
        const override = overrides[key];
        if (override !== undefined && override !== aes[key]) {
            aes[key] = override;
            overridesApplied = true;
        }
    }
    const finalization = { ...selected.finalization };
    for (const key of ['maxReferenceDepth', 'maxMaterializedWeight'] as const) {
        const override = options[key];
        if (override !== undefined && override !== finalization[key]) {
            finalization[key] = override;
            overridesApplied = true;
        }
    }
    return { ...selected, aes, finalization, overridesApplied };
}

function runtimeEffectiveTelexConfiguration(
    options: TelexRuntimeOptions,
): EffectiveTelexConfiguration | undefined {
    if (!options.aeonicLimits) return undefined;
    const selected = effectiveTelexConfiguration(options.aeonicLimits);
    const telex = { ...selected.telex };
    const finalization = { ...selected.finalization };
    let overridesApplied = false;
    for (const key of Object.keys(telex) as (keyof typeof telex)[]) {
        const override = options[key];
        if (override !== undefined && override !== telex[key]) {
            telex[key] = override;
            overridesApplied = true;
        }
    }
    for (const key of ['maxReferenceDepth', 'maxMaterializedWeight'] as const) {
        const override = options[key];
        if (override !== undefined && override !== finalization[key]) {
            finalization[key] = override;
            overridesApplied = true;
        }
    }
    return { ...selected, telex, finalization, overridesApplied };
}

export function runTypedRuntime<TDocument>(
    input: string,
    options: TypedRuntimeOptions<TDocument>
): TypedRuntimeResult<TDocument> {
    const mode = options.mode ?? 'strict';
    const runtimeOptions: RuntimeOptions = {
        ...(options.target !== undefined && { target: options.target }),
        mode,
        ...(options.effectiveMode !== undefined ? { effectiveMode: options.effectiveMode } : {}),
        ...(options.preset !== undefined ? { preset: options.preset } : {}),
        ...(options.datatypePolicy !== undefined ? { datatypePolicy: options.datatypePolicy } : {}),
        schema: options.schema,
        output: 'json',
        ...(options.maxAttributeDepth !== undefined ? { maxAttributeDepth: options.maxAttributeDepth } : {}),
        ...(options.maxClarifierValues !== undefined ? { maxClarifierValues: options.maxClarifierValues } : {}),
        ...(options.maxSeparatorDepth !== undefined ? { maxSeparatorDepth: options.maxSeparatorDepth } : {}),
        ...(options.maxGenericDepth !== undefined ? { maxGenericDepth: options.maxGenericDepth } : {}),
        ...(options.maxGenericArguments !== undefined ? { maxGenericArguments: options.maxGenericArguments } : {}),
        ...(options.maxDatatypeComponents !== undefined ? { maxDatatypeComponents: options.maxDatatypeComponents } : {}),
        ...(options.maxValueNestingDepth !== undefined ? { maxValueNestingDepth: options.maxValueNestingDepth } : {}),
        ...(options.maxMaterializedWeight !== undefined ? { maxMaterializedWeight: options.maxMaterializedWeight } : {}),
        ...(options.maxReferenceDepth !== undefined ? { maxReferenceDepth: options.maxReferenceDepth } : {}),
        ...(options.materialization !== undefined ? { materialization: options.materialization } : {}),
        ...(options.includePaths !== undefined ? { includePaths: options.includePaths } : {}),
        ...(options.scope !== undefined ? { scope: options.scope } : {}),
        ...(options.trailingSeparatorDelimiterPolicy !== undefined
            ? { trailingSeparatorDelimiterPolicy: options.trailingSeparatorDelimiterPolicy }
            : {}),
        ...(options.includeAnnotations !== undefined ? { includeAnnotations: options.includeAnnotations } : {}),
        ...(options.maxInputBytes !== undefined ? { maxInputBytes: options.maxInputBytes } : {}),
        ...(options.profile !== undefined ? { profile: options.profile } : {}),
        ...(options.registry !== undefined ? { registry: options.registry } : {}),
    };
    const base = runRuntime(input, runtimeOptions);

    const errors: RuntimeDiagnostic[] = [...base.meta.errors];
    const warnings: RuntimeDiagnostic[] = [...base.meta.warnings];

    if (base.document === undefined) {
        return {
            aes: base.aes,
            ...(base.annotations !== undefined ? { annotations: base.annotations } : {}),
            meta: {
                ...base.meta,
                errors,
                warnings,
            },
        };
    }

    const candidate = base.document as unknown;
    if (options.guard && !options.guard(candidate)) {
        const diag = asDiag(mode === 'strict' ? 'error' : 'warning', 8, {
            message: 'Typed runtime guard rejected finalized JSON output.',
            code: 'TYPE_GUARD_FAILED',
        });

        if (mode === 'strict') {
            errors.push(diag);
            return {
                aes: base.aes,
                ...(base.annotations !== undefined ? { annotations: base.annotations } : {}),
                meta: {
                    ...base.meta,
                    errors,
                    warnings,
                },
            };
        }

        warnings.push(diag);
    }

    return {
        aes: base.aes,
        ...(base.annotations !== undefined ? { annotations: base.annotations } : {}),
        document: candidate as TDocument,
        meta: {
            ...base.meta,
            errors,
            warnings,
        },
    };
}

export function createTypedRuntimeBinder<TDocument>(
    schema: SchemaV1,
    options: TypedBinderOptions<TDocument> = {}
): (input: string) => TypedRuntimeResult<TDocument> {
    return (input: string) => runTypedRuntime<TDocument>(input, {
        ...options,
        schema,
    });
}
