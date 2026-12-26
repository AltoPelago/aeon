/** Bounded canonical Film v1 encoder for already validated logical AES records. */

import type { FilmDecodeOptions, FilmStream } from './film.js';
import { FilmDecodeError, FILM_V1_PREAMBLE, FILM_V2_PREAMBLE, KIND_NAMES, VALUELESS_KINDS, normalizeFilmLimits } from './film-internal.js';
import type { AesDatatypeDescriptor, TelexRecord } from './telex.js';

type Layout = 'legacy' | 'tagged';
type Limits = ReturnType<typeof normalizeFilmLimits>;
const UTF8 = new TextEncoder();
const MAX_U64 = (1n << 64n) - 1n;
const MAX_U64_TEXT = MAX_U64.toString();
const CORE_FIELDS = new Set([
    'path', 'header', 'kind', 'tag', 'datatype', 'generics', 'clarifiers',
    'identity', 'value', 'origin', 'span',
]);
const EXTENSION_NAME = /^x\.[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u;

function encodeError(code: string, component: string, record: number | null, message: string): FilmDecodeError {
    return new FilmDecodeError(code, message, { component, record });
}

class Writer {
    readonly #chunks: Uint8Array[] = [];
    #size = 0;

    constructor(
        private readonly bounds: readonly { counter: string; max: number }[],
        private readonly component: string,
        private readonly record: number | null,
    ) {}

    get size(): number { return this.#size; }

    remaining(): { counter: string; bytes: number } {
        let bound = { counter: 'max_input_bytes', bytes: Number.MAX_SAFE_INTEGER - this.#size };
        for (const { counter, max } of this.bounds) {
            if (max - this.#size < bound.bytes) bound = { counter, bytes: max - this.#size };
        }
        return bound;
    }

    require(length: number): void {
        const next = this.#size + length;
        if (!Number.isSafeInteger(next)) {
            throw encodeError('FILM_INTEGER_OVERFLOW', this.component, this.record,
                'Film byte count exceeds the JavaScript safe-integer domain');
        }
        for (const { counter, max } of this.bounds) {
            if (next > max) {
                throw encodeError('FILM_LIMIT_EXCEEDED', this.component, this.record,
                    `${counter} observed ${next}, limit ${max}`);
            }
        }
    }

    push(bytes: Uint8Array | readonly number[]): void {
        const length = bytes.length;
        this.require(length);
        this.#chunks.push(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes));
        this.#size += length;
    }

    byte(value: number): void { this.push([value]); }

    uleb(value: bigint): void {
        if (value < 0n || value > MAX_U64) {
            throw encodeError('FILM_INTEGER_OVERFLOW', this.component, this.record,
                'Unsigned Film integer exceeds u64');
        }
        const bytes: number[] = [];
        let remaining = value;
        do {
            const digit = Number(remaining & 0x7fn);
            remaining >>= 7n;
            bytes.push(digit | (remaining === 0n ? 0 : 0x80));
        } while (remaining !== 0n);
        this.push(bytes);
    }

    output(): Uint8Array {
        const result = new Uint8Array(this.#size);
        let offset = 0;
        for (const chunk of this.#chunks) {
            result.set(chunk, offset);
            offset += chunk.length;
        }
        return result;
    }
}

function utf8Length(value: string, max: number, writer: Writer, component: string, record: number | null): number {
    let size = 0;
    const remaining = writer.remaining();
    for (let i = 0; i < value.length; i += 1) {
        const unit = value.charCodeAt(i);
        if (unit >= 0xd800 && unit <= 0xdbff) {
            if (i + 1 >= value.length || value.charCodeAt(i + 1) < 0xdc00 || value.charCodeAt(i + 1) > 0xdfff) {
                throw encodeError('FILM_ENCODE_ERROR', component, record, 'Film strings require valid Unicode scalars');
            }
            size += 4;
            i += 1;
        } else if (unit >= 0xdc00 && unit <= 0xdfff) {
            throw encodeError('FILM_ENCODE_ERROR', component, record, 'Film strings require valid Unicode scalars');
        } else {
            size += unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3;
        }
        if (size > max) {
            throw encodeError('FILM_LIMIT_EXCEEDED', component, record,
                `max_field_bytes observed ${size}, limit ${max}`);
        }
        if (size + 1 > remaining.bytes) {
            throw encodeError('FILM_LIMIT_EXCEEDED', component, record,
                `${remaining.counter} requires at least ${size + 1} more bytes, remaining ${remaining.bytes}`);
        }
    }
    return size;
}

function pushString(writer: Writer, value: string, limits: Limits, component: string, record: number | null): void {
    if (typeof value !== 'string') throw encodeError('FILM_ENCODE_ERROR', component, record, 'Film field must be a string');
    const size = utf8Length(value, limits.maxFieldBytes, writer, component, record);
    writer.uleb(BigInt(size));
    writer.require(size);
    const bytes = UTF8.encode(value);
    if (bytes.length !== size) throw encodeError('FILM_ENCODE_ERROR', component, record, 'Film UTF-8 length changed');
    writer.push(bytes);
}

function descriptor(
    value: AesDatatypeDescriptor,
    limits: Limits,
    record: number,
    maxEncodedBytes: number,
): Uint8Array {
    const body = new Writer([
        { counter: 'max_field_bytes', max: limits.maxFieldBytes },
        { counter: 'max_record_bytes', max: maxEncodedBytes },
    ], 'datatype', record);
    pushString(body, value.datatype, limits, 'datatype-name', record);
    body.uleb(BigInt(value.generics.length));
    for (const generic of value.generics) {
        if ('kind' in generic) {
            throw encodeError('FILM_ENCODE_ERROR', 'generic-tag', record, 'Film generics require datatype descriptors');
        }
        body.byte(0x00);
        const nested = descriptor(generic, limits, record, Math.max(0, body.remaining().bytes - 1));
        body.uleb(BigInt(nested.length));
        body.push(nested);
    }
    body.uleb(BigInt(value.clarifiers.length));
    for (const clarifier of value.clarifiers) {
        body.byte(clarifier.kind === 'NumberLiteral' ? 0x02 : 0x01);
        pushString(body, clarifier.value, limits, 'clarifier-value', record);
    }
    return body.output();
}

function kindCode(kind: string, layout: Layout, record: number, version: number): number {
    if (version === 2 && kind === 'ProseLiteral') return 0x1a;
    if (layout === 'legacy' && kind === 'NodeLiteral') return 0x14;
    if (layout === 'legacy' && kind === 'NodeHead') return 0x15;
    if (layout === 'tagged' && kind === 'NodeHead') {
        throw encodeError('FILM_ENCODE_ERROR', 'kind', record, 'NodeHead is not in the tagged Film layout');
    }
    const index = (KIND_NAMES as readonly (string | undefined)[]).indexOf(kind);
    if (index < 0) throw encodeError('FILM_ENCODE_ERROR', 'kind', record, `Unassigned Film kind: ${kind}`);
    return index + 1;
}

function spanInteger(value: string, record: number): bigint {
    if (value.length > MAX_U64_TEXT.length
        || (value.length === MAX_U64_TEXT.length && value > MAX_U64_TEXT)) {
        throw encodeError('FILM_INTEGER_OVERFLOW', 'span', record, 'Film span endpoint exceeds u64');
    }
    return BigInt(value);
}

function recordBytes(record: TelexRecord, index: number, limits: Limits, layout: Layout, version: number, maxInputPayloadBytes: number): Uint8Array {
    const payload = new Writer([
        { counter: 'max_record_bytes', max: limits.maxRecordBytes },
        { counter: 'max_buffered_bytes', max: limits.maxBufferedBytes },
        { counter: 'max_input_bytes', max: maxInputPayloadBytes },
    ], 'record', index);
    const header = record.header !== undefined;
    const address = header ? record.header : record.path;
    if (typeof address !== 'string' || typeof record.kind !== 'string') {
        throw encodeError('FILM_ENCODE_ERROR', 'record', index, 'Film record requires an address and kind');
    }
    let control = header ? 0x01 : 0;
    if (record.datatype !== undefined) control |= 0x02;
    if (record.identity !== undefined) control |= 0x04;
    if (record.origin !== undefined) control |= 0x08;
    if (record.span !== undefined) control |= 0x10;
    payload.push([control, kindCode(record.kind, layout, index, version)]);
    pushString(payload, address, limits, 'address', index);
    if (record.datatype !== undefined) {
        const encoded = descriptor({
            datatype: record.datatype,
            generics: record.generics ?? [],
            clarifiers: record.clarifiers ?? [],
        }, limits, index, Math.max(0, payload.remaining().bytes - 1));
        payload.uleb(BigInt(encoded.length));
        payload.push(encoded);
    }
    if (record.identity !== undefined) pushString(payload, record.identity, limits, 'identity', index);
    if (record.kind === 'NodeLiteral' && layout === 'tagged') {
        pushString(payload, record.tag!, limits, 'tag', index);
    } else if (record.kind === 'NodeLiteral' && (version === 1 || record.tag !== undefined)) {
        throw encodeError('FILM_ENCODE_ERROR', 'tag', index,
            'The legacy Film layout cannot preserve a NodeLiteral tag');
    } else if (!(VALUELESS_KINDS as Set<string>).has(record.kind)) {
        pushString(payload, record.value!, limits, 'value', index);
    }
    if (record.origin !== undefined) {
        if (!/^sha256:[0-9a-f]{64}$/u.test(record.origin)) {
            throw encodeError('FILM_ENCODE_ERROR', 'origin', index, 'Film origin requires a lowercase SHA-256 digest');
        }
        payload.push(Uint8Array.from(record.origin.slice(7).match(/../gu)!, pair => Number.parseInt(pair, 16)));
    }
    if (record.span !== undefined) {
        const match = /^(0|[1-9][0-9]*):(0|[1-9][0-9]*)$/u.exec(record.span);
        if (match === null) throw encodeError('FILM_ENCODE_ERROR', 'span', index, 'Film span must be start:end');
        const start = spanInteger(match[1]!, index);
        const end = spanInteger(match[2]!, index);
        if (start >= end) throw encodeError('FILM_ENCODE_ERROR', 'span', index, 'Film span requires start < end');
        payload.uleb(start);
        payload.uleb(end);
    }
    const extensions = Object.entries(record).filter(([name]) => !CORE_FIELDS.has(name)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    for (const [name, value] of extensions) {
        if (!EXTENSION_NAME.test(name) || typeof value !== 'string') {
            throw encodeError('FILM_ENCODE_ERROR', 'extension-name', index, 'Invalid Film extension');
        }
        pushString(payload, name, limits, 'extension-name', index);
        pushString(payload, value, limits, 'extension-value', index);
    }
    return payload.output();
}

export function encodeFilmForLayout(stream: FilmStream, options: FilmDecodeOptions, layout: Layout, version: 1 | 2 = 1): Uint8Array {
    const limits = normalizeFilmLimits(options);
    if (typeof stream.profile !== 'string' || typeof stream.profileExplicit !== 'boolean'
        || (stream.profileExplicit ? stream.profile.length === 0 : stream.profile !== 'aes.complete.v1')
        || typeof stream.projectionExplicit !== 'boolean'
        || (stream.projectionExplicit ? typeof stream.projection !== 'string' || stream.projection.length === 0 : stream.projection !== null)) {
        throw encodeError('FILM_ENCODE_ERROR', 'stream-context', null, 'Inconsistent Film stream context');
    }
    const output = new Writer([{ counter: 'max_input_bytes', max: limits.maxInputBytes }], 'stream', null);
    output.push(version === 2 ? FILM_V2_PREAMBLE : FILM_V1_PREAMBLE);
    output.byte((stream.profileExplicit ? 0x01 : 0) | (stream.projectionExplicit ? 0x02 : 0));
    if (stream.profileExplicit) pushString(output, stream.profile, limits, 'profile', null);
    if (stream.projectionExplicit) pushString(output, stream.projection!, limits, 'projection', null);
    for (const [index, record] of stream.records.entries()) {
        const payload = recordBytes(record, index, limits, layout, version,
            Math.max(0, output.remaining().bytes - 1));
        output.uleb(BigInt(payload.length));
        output.push(payload);
    }
    return output.output();
}
