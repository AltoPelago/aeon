import { COMPLETE_AES_PROFILE, normalizeTelexLimits, type AesDiagnostic, type TelexLimitOptions, type TelexRecord } from './telex.js';
import { encodeTelexV2Records, limitDiagnostic, nativeAddressFromValidatedRecord, validateTelexRecordsForMapping } from './telex-internal.js';
import { IncrementalTelexDecoder } from './telex-incremental-internal.js';
import type { FilmDecodeOptions, FilmStream, IncrementalFilmDecoder } from './film.js';
import { IncrementalFilmDecoder as FilmReader, normalizeAesLimits } from './film-internal.js';
import { encodeFilmForLayout } from './film-writer-internal.js';

export type NodeModel = 'indexed' | 'tagged';
export interface AesStream {
    readonly context: { readonly profile?: string; readonly projection?: string };
    readonly events: readonly TelexRecord[];
}
export interface EventOptions extends TelexLimitOptions {
    readonly nodes?: NodeModel;
    readonly registeredFields?: readonly string[];
}
export interface Film2Options extends FilmDecodeOptions {
    readonly nodes?: NodeModel;
}

export class AesStreamError extends Error {
    readonly code: string;
    constructor(readonly diagnostics: readonly AesDiagnostic[]) {
        super(diagnostics[0]!.message);
        this.code = diagnostics[0]!.code;
    }
}

function layout(nodes: NodeModel = 'indexed') {
    if (nodes !== 'indexed' && nodes !== 'tagged') throw new TypeError('Unknown AES node model');
    return nodes === 'indexed' ? 'legacy' : 'tagged';
}

/** Validate before taking ownership. Context omissions survive both directions. */
export function readAesEvents(stream: AesStream, options: EventOptions = {}): FilmStream {
    const { context, events } = stream;
    if (Object.keys(stream).some(key => key !== 'context' && key !== 'events')
        || !context || typeof context !== 'object' || Array.isArray(context)
        || Object.keys(context).some(key => key !== 'projection' && key !== 'profile')
        || Object.values(context).some(value => typeof value !== 'string')) {
        throw new TypeError('Invalid AES context');
    }
    const profile = context.profile ?? COMPLETE_AES_PROFILE;
    const projection = context.projection ?? null;
    const validation = validateTelexRecordsForMapping(events, {
        ...options, profile, projection,
    }, 'revised', 'header-prose', layout(options.nodes) === 'legacy');
    if (!validation.valid) throw new AesStreamError(validation.diagnostics);
    return {
        profile, projection, profileExplicit: context.profile !== undefined, projectionExplicit: projection !== null,
        records: structuredClone(events),
    };
}

function explicitContext(stream: Omit<FilmStream, 'records'>): AesStream['context'] {
    if ((!stream.profileExplicit && stream.profile !== COMPLETE_AES_PROFILE)
        || stream.projectionExplicit !== (stream.projection !== null)) throw new TypeError('Inconsistent AES context');
    return {
        ...(stream.profileExplicit ? { profile: stream.profile } : {}),
        ...(stream.projectionExplicit ? { projection: stream.projection! } : {}),
    };
}

export function writeAesEvents(stream: FilmStream, options: EventOptions = {}): AesStream {
    const context = explicitContext(stream);
    const validated = readAesEvents({ context, events: stream.records }, options);
    return { context, events: validated.records };
}

export interface NativeEventStream {
    readonly context: AesStream['context'];
    readonly events: readonly (TelexRecord & { readonly path: string; readonly header?: never })[];
}

/** Map plane-relative portable headers to native AEON addresses after full validation. */
export function importAesEvents(stream: AesStream, options: EventOptions = {}): NativeEventStream {
    const validated = readAesEvents(stream, options);
    return {
        context: explicitContext(validated),
        events: validated.records.map(record => {
            const { header: _header, ...rest } = record;
            return { ...rest, path: nativeAddressFromValidatedRecord(record, 'revised') };
        }),
    };
}

/** Validate edits to native addressed events before publishing a portable stream. */
export function exportAesEvents(stream: NativeEventStream, options: EventOptions = {}): AesStream {
    const { maxEvents } = normalizeTelexLimits(options);
    if (stream.events.length > maxEvents) {
        throw new AesStreamError([limitDiagnostic('max_events', stream.events.length, maxEvents)]);
    }
    const prefix = '$.<"aeon">';
    const events = stream.events.map(({ path, ...rest }) => {
        if ('header' in rest) throw new TypeError('Native events require exactly one path');
        return path.startsWith(prefix) ? { header: '$' + path.slice(prefix.length), ...rest } : { path, ...rest };
    });
    const validated = readAesEvents({ context: stream.context, events }, options);
    return { context: explicitContext(validated), events: validated.records };
}

/** Provisional records remain private until both syntax and AES finalization succeed. */
export class Telex2Reader {
    readonly #decoder: IncrementalTelexDecoder;
    readonly #events: TelexRecord[] = [];

    constructor(private readonly options: EventOptions = {}) {
        this.#decoder = new IncrementalTelexDecoder(options, 2);
    }

    write(bytes: Uint8Array): void {
        for (const record of this.#decoder.push(bytes).records) this.#events.push(record);
    }

    finish(): AesStream {
        const { records, completion } = this.#decoder.push(new Uint8Array(), { final: true });
        for (const record of records) this.#events.push(record);
        const stream = { context: explicitContext(completion!), events: this.#events };
        readAesEvents(stream, this.options);
        return stream;
    }
}

export function decodeTelex2(input: Uint8Array, options: EventOptions = {}): AesStream {
    const reader = new Telex2Reader(options);
    reader.write(input);
    return reader.finish();
}

export function encodeTelex2(stream: AesStream, options: EventOptions = {}): Uint8Array {
    const validated = readAesEvents(stream, options);
    const text = encodeTelexV2Records(validated.records, { ...options, ...explicitContext(validated) });
    return new TextEncoder().encode(text);
}

/** As for v1, incremental Film records are provisional until status is complete. */
export function createFilm2Reader(options: Film2Options = {}): IncrementalFilmDecoder {
    return new FilmReader(options, 2, layout(options.nodes)) as unknown as IncrementalFilmDecoder;
}

export function decodeFilm2(input: Uint8Array, options: Film2Options = {}): AesStream {
    const result = createFilm2Reader(options).push(input, { final: true });
    if (result.status !== 'complete') throw new Error('Film decoder failed to finalize');
    return { context: explicitContext(result.stream), events: result.stream.records };
}

export function encodeFilm2(stream: AesStream, options: Film2Options = {}): Uint8Array {
    const validated = readAesEvents(stream, { ...options, limits: normalizeAesLimits(options) });
    return encodeFilmForLayout(validated, options, layout(options.nodes), 2);
}
