/** Explicit reader for the unpublished AES header projection cutover candidate. */

import { decodeFilmSyntaxForLayout, normalizeAesLimits, validateDecodedStream } from './film-internal.js';
import { encodeFilmForLayout } from './film-writer-internal.js';
import { FilmDecodeError, type FilmDecodeOptions, type FilmSyntaxStream, type FilmStream } from './film.js';
import { encodeTelexForStaging, nativeAddressFromValidatedRecord, parseCanonicalDataPath, validateTelexRecordsForMapping } from './telex-internal.js';
import { formatMemberSegment } from './path-format.js';
import {
    AEON_DOCUMENT_PROJECTION,
    normalizeTelexLimits,
    parseTelex,
    type ParsedTelex,
    type TelexRecord,
    TelexSyntaxError,
    type TelexValidationOptions,
    type TelexValidationResult,
} from './telex.js';

export const LEGACY_HEADER_MAPPING_REVISION = '7a38fe417835c107e5a0539062120fdccb379bff';
export const REVISED_HEADER_MAPPING_REVISION = '197989f5f30a7181dd57f794f4ffdb96ea02a127';
export const CANONICAL_HEADER_MAPPING_REVISION = '08397dcbd5a77ab3357906befac4757b9c07496e';
export const LEGACY_FILM_LAYOUT_REVISION = '242daa4214237cdc70d512b593c126615ab0556b';
export const TAGGED_FILM_LAYOUT_REVISION = '7fd63f608aaa5925af21a49e5285ddc29f6910e6';

export interface HeaderCutoverContext {
    /** Trusted revision committed by the input's external context. */
    readonly inputMappingRevision?: string | null;
    /** Trusted revision selected for this route. */
    readonly routeMappingRevision?: string | null;
    readonly requireDocumentProjection?: boolean;
}

export interface HeaderCutoverFilmContext extends HeaderCutoverContext {
    readonly filmLayoutRevision?: string | null;
}

export interface HeaderCutoverReprojectionContext {
    readonly sourceMappingRevision?: string | null;
    readonly targetMappingRevision?: string | null;
}

export interface HeaderCutoverReprojectionResult {
    readonly records: readonly TelexRecord[];
}

/** The application verifier has authenticated this binding, including its claim identity. */
export interface HeaderCutoverVerifiedMappingBinding {
    readonly mappingRevision: string;
    readonly claimId: string;
}

export interface HeaderCutoverMigrationEvidence {
    /** Identity of the protected stream or integrity claim, as selected by the caller's verifier. */
    readonly claimId: string;
    /** Opaque evidence passed only to the application's binding verifier. */
    readonly mappingBinding: unknown;
}

export interface HeaderCutoverMigrationContext extends HeaderCutoverReprojectionContext {
    /** Verify the protected content against claimId; input data alone has no authority. */
    readonly verifyContentClaim: (claimId: string) => boolean;
    /** Authenticate a binding and return the revision and claim identity it covers. */
    readonly verifyMappingBinding: (evidence: unknown) => HeaderCutoverVerifiedMappingBinding | null;
}

export interface HeaderCutoverRead<Stream> {
    readonly stream: Stream;
    /** Native addresses in record order, retaining header and body identity. */
    readonly nativeAddresses: readonly string[];
}

export class HeaderCutoverError extends Error {
    constructor(
        readonly code: string,
        readonly stage: 'context' | 'aes' | 'reprojection' | 'integrity',
        message: string,
    ) {
        super(message);
        this.name = 'HeaderCutoverError';
    }
}

/** Terminal validation failed after an internal provisional carrier was produced. */
export class HeaderCutoverStagedError extends Error {
    readonly releasedBytes = 0;
    readonly discardStaging = true;

    constructor(
        readonly code: string,
        readonly stage: HeaderCutoverError['stage'] | 'telex' | 'film',
        readonly stagedBytes: number,
        cause: Error,
    ) {
        super(cause.message, { cause });
        this.name = 'HeaderCutoverStagedError';
    }
}

export interface HeaderCutoverStagedTelex {
    readonly wire: string;
    readonly releasedBytes: number;
    readonly discardStaging: false;
}

export interface HeaderCutoverStagedFilm {
    readonly bytes: Uint8Array;
    readonly releasedBytes: number;
    readonly discardStaging: false;
}

type Mapping = 'legacy' | 'revised';

function selectMapping(context: HeaderCutoverContext | null | undefined): Mapping {
    const input = context?.inputMappingRevision;
    const route = context?.routeMappingRevision;
    if (input == null || route == null) {
        throw new HeaderCutoverError('AES_COMPAT_CONTEXT_REQUIRED', 'context',
            'Both input and route mapping revisions are required');
    }
    if ((input !== LEGACY_HEADER_MAPPING_REVISION && input !== REVISED_HEADER_MAPPING_REVISION && input !== CANONICAL_HEADER_MAPPING_REVISION)
        || (route !== LEGACY_HEADER_MAPPING_REVISION && route !== REVISED_HEADER_MAPPING_REVISION && route !== CANONICAL_HEADER_MAPPING_REVISION)) {
        throw new HeaderCutoverError('AES_COMPAT_UNSUPPORTED_CONTRACT', 'context',
            'The input or route names an unsupported mapping revision');
    }
    if (input !== route) {
        throw new HeaderCutoverError('AES_COMPAT_MAPPING_MISMATCH', 'context',
            'The input and route commit to different mapping revisions');
    }
    return input === LEGACY_HEADER_MAPPING_REVISION ? 'legacy' : 'revised';
}

function selectFilmLayout(revision: string | null | undefined): 'legacy' | 'tagged' {
    if (revision == null) {
        throw new HeaderCutoverError('AES_COMPAT_CONTEXT_REQUIRED', 'context',
            'An explicit Film layout revision is required');
    }
    switch (revision) {
        case LEGACY_FILM_LAYOUT_REVISION: return 'legacy';
        case TAGGED_FILM_LAYOUT_REVISION: return 'tagged';
        default:
            throw new HeaderCutoverError('AES_COMPAT_UNSUPPORTED_CONTRACT', 'context',
                'The route names an unsupported Film layout revision');
    }
}

function enforceRouteProjection(projection: string | null | undefined, context: HeaderCutoverContext): void {
    if (context.requireDocumentProjection === true && projection !== AEON_DOCUMENT_PROJECTION) {
        throw new HeaderCutoverError('AES_HEADER_REQUIRES_PROJECTION', 'aes',
            'The route requires the AEON document projection');
    }
}

function validateRecords(
    records: readonly unknown[],
    mapping: Mapping,
    context: HeaderCutoverContext,
    options: TelexValidationOptions,
): void {
    enforceRouteProjection(options.projection, context);
    if (!Array.isArray(records)) throw new TypeError('Expected an array of decoded AES records');
    const limits = normalizeTelexLimits(options);
    if (records.length > limits.maxEvents) {
        throw new HeaderCutoverError('AES_LIMIT_EXCEEDED', 'aes', 'AES record count exceeds maxEvents');
    }
    const validation: TelexValidationResult = validateTelexRecordsForMapping(records, { ...options, limits }, mapping);
    if (!validation.valid) {
        const first = validation.diagnostics[0];
        throw new HeaderCutoverError(first?.code ?? 'AES_INVALID_EVENT', 'aes',
            first?.message ?? 'Portable AES validation failed');
    }
}

/** Validate logical records already decoded by the caller under explicit external pins. */
export function validateHeaderCutoverRecords(
    records: readonly unknown[],
    context: HeaderCutoverContext,
    options: TelexValidationOptions = {},
): void {
    validateRecords(records, selectMapping(context), context, options);
}

/** Read a complete Telex stream under explicitly pinned input and route mappings. */
export function readHeaderCutoverTelex(
    input: string,
    context: HeaderCutoverContext,
    options: TelexValidationOptions = {},
): HeaderCutoverRead<ParsedTelex> {
    const mapping = selectMapping(context);
    const stream = parseTelex(input, options);
    validateRecords(stream.records, mapping, context, {
        ...options, profile: stream.profile, projection: stream.projection,
    });
    return { stream, nativeAddresses: stream.records.map(record => nativeAddressFromValidatedRecord(record, mapping)) };
}

/** Inspect the selected Film grammar without claiming semantic AES acceptance. */
export function inspectHeaderCutoverFilmLayout(
    input: Uint8Array,
    filmLayoutRevision: string | null | undefined,
    options: FilmDecodeOptions = {},
): FilmSyntaxStream {
    const layout = selectFilmLayout(filmLayoutRevision);
    return decodeFilmSyntaxForLayout(input, options, layout) as FilmSyntaxStream;
}

/** Read Film and return native addresses only after complete validation under the selected AES mapping. */
export function readHeaderCutoverFilm(
    input: Uint8Array,
    context: HeaderCutoverFilmContext,
    options: FilmDecodeOptions = {},
): HeaderCutoverRead<FilmStream> {
    const mapping = selectMapping(context);
    const syntax = inspectHeaderCutoverFilmLayout(input, context.filmLayoutRevision, options);
    enforceRouteProjection(syntax.projection, context);
    validateDecodedStream(syntax, input.byteLength, options, mapping);
    // Validation above establishes the logical AES record shape.
    const stream = syntax as FilmStream;
    return { stream, nativeAddresses: stream.records.map(record => nativeAddressFromValidatedRecord(record, mapping)) };
}

/** Encode validated logical AES records under explicit header and Film layout pins. */
export function encodeHeaderCutoverFilm(
    stream: FilmStream,
    context: HeaderCutoverFilmContext,
    options: FilmDecodeOptions = {},
): Uint8Array {
    const mapping = selectMapping(context);
    const layout = selectFilmLayout(context.filmLayoutRevision);
    validateRecords(stream.records, mapping, context, {
        profile: stream.profile, projection: stream.projection,
        registeredFields: options.registeredFields ?? [],
        limits: normalizeAesLimits(options),
    });
    return encodeFilmForLayout(stream, options, layout);
}

function discardStaged(error: unknown, stagedBytes: number): never {
    if (error instanceof HeaderCutoverError || error instanceof FilmDecodeError) {
        throw new HeaderCutoverStagedError(error.code, error.stage, stagedBytes, error);
    }
    if (error instanceof TelexSyntaxError) {
        throw new HeaderCutoverStagedError(error.code, 'telex', stagedBytes, error);
    }
    throw error;
}

/** Encode privately, then validate the exact Telex bytes before making them available. */
export function encodeHeaderCutoverTelexStaged(
    records: readonly TelexRecord[],
    context: HeaderCutoverContext,
    options: TelexValidationOptions = {},
): HeaderCutoverStagedTelex {
    const mapping = selectMapping(context);
    const { projection, registeredFields: _registeredFields, ...encodeOptions } = options;
    const wire = encodeTelexForStaging(records, projection == null ? encodeOptions : { ...encodeOptions, projection });
    const stagedBytes = new TextEncoder().encode(wire).byteLength;
    try {
        validateRecords(records, mapping, context, options);
        readHeaderCutoverTelex(wire, context, options);
    } catch (error) {
        discardStaged(error, stagedBytes);
    }
    return { wire, releasedBytes: stagedBytes, discardStaging: false };
}

/** Encode privately, then validate the exact Film bytes before making them available. */
export function encodeHeaderCutoverFilmStaged(
    stream: FilmStream,
    context: HeaderCutoverFilmContext,
    options: FilmDecodeOptions = {},
): HeaderCutoverStagedFilm {
    const mapping = selectMapping(context);
    const layout = selectFilmLayout(context.filmLayoutRevision);
    const aesLimits = normalizeAesLimits(options);
    if (!Array.isArray(stream.records)) throw new TypeError('Expected an array of decoded AES records');
    if (stream.records.length > aesLimits.maxEvents) {
        throw new HeaderCutoverError('AES_LIMIT_EXCEEDED', 'aes', 'AES record count exceeds maxEvents');
    }
    const bytes = encodeFilmForLayout(stream, options, layout);
    try {
        validateRecords(stream.records, mapping, context, {
            profile: stream.profile, projection: stream.projection,
            registeredFields: options.registeredFields ?? [],
            limits: aesLimits,
        });
        readHeaderCutoverFilm(bytes, context, options);
    } catch (error) {
        const stagedBytes = bytes.byteLength;
        bytes.fill(0);
        discardStaged(error, stagedBytes);
    }
    return { bytes, releasedBytes: bytes.byteLength, discardStaging: false };
}

function reprojectRecord(record: TelexRecord, source: Mapping, target: Mapping): TelexRecord {
    if (record.header === undefined) return { ...record };
    const { segments, prefixes } = parseCanonicalDataPath(record.header);
    // Complete source validation has established a canonical first header member.
    const sourceMember = segments[0]!.value as string;
    const nativeMember = source === 'legacy' ? sourceMember.slice('aeon:'.length) : sourceMember;
    if (target === 'legacy' && nativeMember === '') {
        throw new HeaderCutoverError('AES_COMPAT_UNREPRESENTABLE', 'reprojection',
            'An empty first header member cannot be represented in the legacy mapping');
    }
    const targetMember = target === 'legacy' ? `aeon:${nativeMember}` : nativeMember;
    const header = `$${formatMemberSegment(targetMember)}${record.header.slice(prefixes[0]!.length)}`;
    // Only a named node directly under the header root changes its terminal tag.
    const rootTag = record.kind === 'NodeLiteral' && segments.length === 1 ? { tag: targetMember } : {};
    return { ...record, header, ...rootTag };
}

/** Validate under the source pin, then convert and validate under the target pin. */
export function reprojectHeaderCutoverRecords(
    records: readonly TelexRecord[],
    context: HeaderCutoverReprojectionContext,
    options: TelexValidationOptions = {},
): HeaderCutoverReprojectionResult {
    if (context?.sourceMappingRevision == null || context.targetMappingRevision == null) {
        throw new HeaderCutoverError('AES_COMPAT_CONTEXT_REQUIRED', 'context',
            'Both source and target mapping revisions are required for reprojection');
    }
    const source = selectMapping({
        inputMappingRevision: context.sourceMappingRevision,
        routeMappingRevision: context.sourceMappingRevision,
    });
    const target = selectMapping({
        inputMappingRevision: context.targetMappingRevision,
        routeMappingRevision: context.targetMappingRevision,
    });
    validateRecords(records, source, {
        inputMappingRevision: context.sourceMappingRevision,
        routeMappingRevision: context.sourceMappingRevision,
    }, options);
    const projected = records.map(record => reprojectRecord(record, source, target));
    try {
        validateRecords(projected, target, {
            inputMappingRevision: context.targetMappingRevision,
            routeMappingRevision: context.targetMappingRevision,
        }, options);
    } catch (error) {
        if (error instanceof HeaderCutoverError && error.stage === 'aes') {
            throw new HeaderCutoverError(error.code, 'reprojection', error.message);
        }
        throw error;
    }
    return { records: projected };
}

/** Admit a cross-cutover claim only after trusted content and same-claim mapping verification. */
export function admitHeaderCutoverMigrationEvidence(
    evidence: HeaderCutoverMigrationEvidence,
    context: HeaderCutoverMigrationContext,
): void {
    // Resolve both revisions before invoking verifiers or interpreting evidence.
    const sourceMappingRevision = context?.sourceMappingRevision ?? null;
    const targetMappingRevision = context?.targetMappingRevision ?? null;
    selectMapping({
        inputMappingRevision: sourceMappingRevision,
        routeMappingRevision: sourceMappingRevision,
    });
    selectMapping({
        inputMappingRevision: targetMappingRevision,
        routeMappingRevision: targetMappingRevision,
    });
    const verifyContentClaim = context.verifyContentClaim;
    const verifyMappingBinding = context.verifyMappingBinding;
    if (typeof verifyContentClaim !== 'function'
        || typeof verifyMappingBinding !== 'function') {
        throw new HeaderCutoverError('AES_COMPAT_CONTEXT_REQUIRED', 'context',
            'Trusted content and mapping-binding verifiers are required');
    }
    const claimId = evidence?.claimId;
    if (typeof claimId !== 'string' || claimId.length === 0) {
        throw new HeaderCutoverError('AES_INTEGRITY_CLAIM_REQUIRED', 'integrity',
            'A protected stream or claim identity is required');
    }
    let authenticated: HeaderCutoverVerifiedMappingBinding | null;
    try {
        const mappingBinding = evidence.mappingBinding;
        authenticated = verifyMappingBinding.call(context, mappingBinding);
    } catch {
        throw new HeaderCutoverError('AES_INTEGRITY_VERIFICATION_FAILED', 'integrity',
            'The trusted mapping-binding verifier failed');
    }
    if (!authenticated || authenticated.mappingRevision !== sourceMappingRevision
        || authenticated.claimId !== claimId) {
        throw new HeaderCutoverError('AES_INTEGRITY_MAPPING_BINDING_REQUIRED', 'integrity',
            'The protected claim requires an authenticated binding to its source mapping revision');
    }
    let contentVerified: boolean;
    try {
        contentVerified = verifyContentClaim.call(context, claimId);
    } catch {
        throw new HeaderCutoverError('AES_INTEGRITY_VERIFICATION_FAILED', 'integrity',
            'The trusted content verifier failed');
    }
    if (contentVerified !== true) {
        throw new HeaderCutoverError('AES_INTEGRITY_CLAIM_MISMATCH', 'integrity',
            'The protected content does not match its verified claim');
    }
}
