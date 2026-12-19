/** Explicit reader for the unpublished AES header projection cutover candidate. */

import { decodeFilmSyntaxForLayout, normalizeAesLimits, validateDecodedStream } from './film-internal.js';
import { encodeFilmForLayout } from './film-writer-internal.js';
import type { FilmDecodeOptions, FilmSyntaxStream, FilmStream } from './film.js';
import { nativeAddressFromValidatedRecord, validateTelexRecordsForMapping } from './telex-internal.js';
import {
    AEON_DOCUMENT_PROJECTION,
    normalizeTelexLimits,
    parseTelex,
    type ParsedTelex,
    type TelexValidationOptions,
    type TelexValidationResult,
} from './telex.js';

export const LEGACY_HEADER_MAPPING_REVISION = '7a38fe417835c107e5a0539062120fdccb379bff';
export const REVISED_HEADER_MAPPING_REVISION = '197989f5f30a7181dd57f794f4ffdb96ea02a127';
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

export interface HeaderCutoverRead<Stream> {
    readonly stream: Stream;
    /** Native addresses in record order, retaining header and body identity. */
    readonly nativeAddresses: readonly string[];
}

export class HeaderCutoverError extends Error {
    constructor(
        readonly code: string,
        readonly stage: 'context' | 'aes',
        message: string,
    ) {
        super(message);
        this.name = 'HeaderCutoverError';
    }
}

type Mapping = 'legacy' | 'revised';

function selectMapping(context: HeaderCutoverContext | null | undefined): Mapping {
    const input = context?.inputMappingRevision;
    const route = context?.routeMappingRevision;
    if (input == null || route == null) {
        throw new HeaderCutoverError('AES_COMPAT_CONTEXT_REQUIRED', 'context',
            'Both input and route mapping revisions are required');
    }
    if ((input !== LEGACY_HEADER_MAPPING_REVISION && input !== REVISED_HEADER_MAPPING_REVISION)
        || (route !== LEGACY_HEADER_MAPPING_REVISION && route !== REVISED_HEADER_MAPPING_REVISION)) {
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
