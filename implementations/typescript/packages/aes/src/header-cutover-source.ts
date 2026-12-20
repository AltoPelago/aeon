/** Opt-in source projection for the experimental AES v1 header cutover. */

import { tokenize } from '@altopelago/aeon-lexer';
import { parse } from '@altopelago/aeon-parser';
import { emitEvents } from './events.js';
import {
    HeaderCutoverError,
    LEGACY_HEADER_MAPPING_REVISION,
    REVISED_HEADER_MAPPING_REVISION,
    CANONICAL_HEADER_MAPPING_REVISION,
    validateHeaderCutoverRecords,
} from './header-cutover.js';
import { formatMemberSegment } from './path-format.js';
import { resolvePaths } from './paths.js';
import { adaptTypeScriptAssignmentEventsToPortableAes, PortableAesSourceError } from './portable.js';
import { validateReferences } from './references.js';
import { nativeAddressFromValidatedRecord } from './telex-internal.js';
import {
    AEON_DOCUMENT_PROJECTION,
    COMPLETE_AES_PROFILE,
    normalizeTelexLimits,
    type TelexRecord,
    type TelexValidationOptions,
} from './telex.js';

export interface HeaderCutoverSourceContext {
    /** Trusted revision of the native Core header model used to parse the source. */
    readonly coreRevision?: string | null;
    /** Trusted revision selected for the projected AES records. */
    readonly outputMappingRevision?: string | null;
}

export interface HeaderCutoverSourceResult {
    /** Complete, validated AES records with explicit header and body planes. */
    readonly records: readonly TelexRecord[];
    readonly nativeAddresses: readonly string[];
}

type Mapping = 'legacy' | 'revised';
const LEGACY_HEADER_ROOT = /^\$\.\[("(?:\\.|[^"\\])*")\]/u;

function selectSourceMapping(context: HeaderCutoverSourceContext | null | undefined): Mapping {
    if (context?.coreRevision == null || context.outputMappingRevision == null) {
        throw new HeaderCutoverError('AES_COMPAT_CONTEXT_REQUIRED', 'context',
            'Core and output mapping revisions are required before source projection');
    }
    if (context.coreRevision !== REVISED_HEADER_MAPPING_REVISION
        || (context.outputMappingRevision !== LEGACY_HEADER_MAPPING_REVISION
            && context.outputMappingRevision !== REVISED_HEADER_MAPPING_REVISION
            && context.outputMappingRevision !== CANONICAL_HEADER_MAPPING_REVISION)) {
        throw new HeaderCutoverError('AES_COMPAT_UNSUPPORTED_CONTRACT', 'context',
            'The Core or output mapping revision is unsupported');
    }
    return context.outputMappingRevision === LEGACY_HEADER_MAPPING_REVISION ? 'legacy' : 'revised';
}

function projectHeaderRecord(record: TelexRecord, mapping: Mapping): TelexRecord {
    if (record.header === undefined) return record;
    const match = LEGACY_HEADER_ROOT.exec(record.header);
    if (match === null) {
        throw new HeaderCutoverError('AES_COMPAT_HEADER_PATH_MISSING', 'aes',
            'A projected header must start with its legacy root member');
    }
    const legacyMember = JSON.parse(match[1]!) as string;
    if (!legacyMember.startsWith('aeon:')) {
        throw new HeaderCutoverError('AES_COMPAT_HEADER_PATH_MISSING', 'aes',
            'A projected header must retain its synthetic root member');
    }
    const revisedMember = legacyMember.slice('aeon:'.length);
    if (mapping === 'legacy' && revisedMember === '') {
        throw new HeaderCutoverError('AES_COMPAT_UNREPRESENTABLE', 'aes',
            'An empty first header member cannot be represented in the legacy mapping');
    }
    const suffix = record.header.slice(match[0].length);
    const header = mapping === 'legacy'
        ? record.header
        : `$${formatMemberSegment(revisedMember)}${suffix}`;
    // A named node directly under the header root follows the selected
    // address mapping. Descendant and body tags keep their own terminal keys.
    const rootTag = record.kind === 'NodeLiteral' && suffix === ''
        ? { tag: mapping === 'legacy' ? legacyMember : revisedMember }
        : {};
    return { ...record, header, ...rootTag };
}

/**
 * Project one AEON source into complete logical AES records under trusted pins.
 * This API does not encode Film or switch the existing projection helpers.
 * Source provenance is omitted until the separate provenance qualification.
 */
export function projectHeaderCutoverSource(
    source: string,
    context: HeaderCutoverSourceContext,
    options: TelexValidationOptions = {},
): HeaderCutoverSourceResult {
    const mapping = selectSourceMapping(context);
    if (options.profile !== undefined && options.profile !== COMPLETE_AES_PROFILE) {
        throw new HeaderCutoverError('AES_COMPAT_UNSUPPORTED_CONTRACT', 'context',
            'This source projector requires the complete AES profile');
    }
    if (options.projection !== undefined && options.projection !== AEON_DOCUMENT_PROJECTION) {
        throw new HeaderCutoverError('AES_HEADER_REQUIRES_PROJECTION', 'context',
            'This source projector requires the AEON document projection');
    }
    if (typeof source !== 'string') throw new TypeError('AEON source must be a string');
    const limits = normalizeTelexLimits(options);
    if (source.length > limits.maxInputBytes
        || new TextEncoder().encode(source).byteLength > limits.maxInputBytes) {
        throw new HeaderCutoverError('AES_LIMIT_EXCEEDED', 'aes', 'AEON source exceeds maxInputBytes');
    }

    const lexed = tokenize(source);
    if (lexed.errors.length > 0) {
        const first = lexed.errors[0]!;
        throw new HeaderCutoverError(first.code, 'aes', first.message);
    }
    const parsed = parse(lexed.tokens);
    if (parsed.errors.length > 0 || parsed.document === null) {
        const first = parsed.errors[0];
        throw new HeaderCutoverError(first?.code ?? 'AES_INVALID_SOURCE', 'aes',
            first?.message ?? 'AEON source did not produce a document');
    }
    const emitted = emitEvents(resolvePaths(parsed.document, { indexedPaths: true }));
    if (emitted.errors.length > 0) {
        const first = emitted.errors[0]!;
        throw new HeaderCutoverError(first.code, 'aes', first.message);
    }
    if (emitted.events.length > limits.maxEvents) {
        throw new HeaderCutoverError('AES_LIMIT_EXCEEDED', 'aes', 'AEON source exceeds maxEvents');
    }
    const references = validateReferences(emitted.events);
    if (references.errors.length > 0) {
        const first = references.errors[0]!;
        throw new HeaderCutoverError(first.code, 'aes', first.message);
    }
    let projected;
    try {
        projected = adaptTypeScriptAssignmentEventsToPortableAes(references.events, {
            includeHeaders: true, maxProjectedEvents: limits.maxEvents,
        });
    } catch (error) {
        if (error instanceof PortableAesSourceError && error.code === 'AES_LIMIT_EXCEEDED') {
            throw new HeaderCutoverError(error.code, 'aes', error.message);
        }
        throw error;
    }
    const records = projected.events.map(event => projectHeaderRecord(event as TelexRecord, mapping));
    const revision = context.outputMappingRevision!;
    validateHeaderCutoverRecords(records, {
        inputMappingRevision: revision,
        routeMappingRevision: revision,
        requireDocumentProjection: true,
    }, { ...options, limits, profile: COMPLETE_AES_PROFILE, projection: AEON_DOCUMENT_PROJECTION });
    return {
        records,
        nativeAddresses: records.map(record => nativeAddressFromValidatedRecord(record, mapping)),
    };
}
