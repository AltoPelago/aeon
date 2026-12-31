import { inspectHeaderPrefix, type CompileResult } from '@altopelago/aeon-core';
import { Transform } from 'node:stream';

export interface FrameOptions {
    readonly maxFrameBytes?: number;
    readonly maxBufferBytes?: number;
    /** @deprecated Use maxFrameBytes. */
    readonly maxFrameSize?: number;
    /** @deprecated Use maxBufferBytes. */
    readonly maxBufferSize?: number;
}

export interface HeaderInfo {
    version?: string;
    mode?: 'transport' | 'strict' | 'custom';
    format?: string;
    profile?: string;
    schema?: string;
    schemas?: Readonly<Record<string, string>>;
    encoding?: string;
}

export interface HeaderInspectionOptions {
    readonly maxHeaderBytes?: number;
}

export interface TransportDiagnostic {
    readonly level: 'error' | 'warning';
    readonly code: string;
    readonly message: string;
}

export interface HeaderInspectionResult {
    readonly header: HeaderInfo;
    /** null means inspection failed before presence or absence could be established. */
    readonly headerPresent: boolean | null;
    /** Exact optional //! host signal, independent of the header's format field. */
    readonly formatId: string | null;
    readonly errors: readonly TransportDiagnostic[];
    readonly warnings: readonly TransportDiagnostic[];
}

export class TransportError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
        super(`${code}: ${message}`);
        this.code = code;
    }
}

const DEFAULT_MAX_FRAME = 16 * 1024 * 1024;
const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024;
const DEFAULT_MAX_HEADER = 64 * 1024;

export function encodeFrame(payload: Uint8Array | string, options: FrameOptions = {}): Uint8Array {
    const data = toBytes(payload);
    const maxFrameBytes = options.maxFrameBytes ?? options.maxFrameSize ?? DEFAULT_MAX_FRAME;
    if (data.length > maxFrameBytes) {
        throw new TransportError('FRAME_TOO_LARGE', `Frame size ${data.length} exceeds max_frame_bytes ${maxFrameBytes}`);
    }
    const header = new Uint8Array(4);
    const length = data.length >>> 0;
    header[0] = (length >>> 24) & 0xff;
    header[1] = (length >>> 16) & 0xff;
    header[2] = (length >>> 8) & 0xff;
    header[3] = length & 0xff;
    const framed = new Uint8Array(4 + data.length);
    framed.set(header, 0);
    framed.set(data, 4);
    return framed;
}

export function decodeFrame(
    buffer: Uint8Array,
    options: FrameOptions = {}
): { frame: Uint8Array; rest: Uint8Array } | null {
    if (buffer.length < 4) return null;
    const length =
        (buffer[0]! << 24) |
        (buffer[1]! << 16) |
        (buffer[2]! << 8) |
        buffer[3]!;
    const maxFrameBytes = options.maxFrameBytes ?? options.maxFrameSize ?? DEFAULT_MAX_FRAME;
    if (length < 0 || length > maxFrameBytes) {
        throw new TransportError('FRAME_TOO_LARGE', `Frame size ${length} exceeds max_frame_bytes ${maxFrameBytes}`);
    }
    if (buffer.length < 4 + length) return null;
    const frame = buffer.slice(4, 4 + length);
    const rest = buffer.slice(4 + length);
    return { frame, rest };
}

export class FrameDecoder {
    private buffer: Uint8Array;
    private readonly options: FrameOptions;

    constructor(options: FrameOptions = {}) {
        this.options = options;
        this.buffer = new Uint8Array(0);
    }

    push(chunk: Uint8Array): Uint8Array[] {
        this.buffer = concatBytes(this.buffer, chunk);
        const maxBufferBytes = this.options.maxBufferBytes ?? this.options.maxBufferSize ?? DEFAULT_MAX_BUFFER;
        if (this.buffer.length > maxBufferBytes) {
            throw new TransportError('BUFFER_TOO_LARGE', `Buffer size ${this.buffer.length} exceeds max_buffer_bytes ${maxBufferBytes}`);
        }
        const frames: Uint8Array[] = [];
        while (true) {
            const decoded = decodeFrame(this.buffer, this.options);
            if (!decoded) break;
            frames.push(decoded.frame);
            this.buffer = decoded.rest;
        }
        return frames;
    }

    flush(): Uint8Array[] {
        if (this.buffer.length > 0) {
            throw new TransportError('INCOMPLETE_FRAME', 'Trailing bytes without a complete frame');
        }
        return [];
    }
}

export function createFrameEncoderStream(options: FrameOptions = {}): Transform {
    return new Transform({
        readableObjectMode: false,
        writableObjectMode: false,
        transform(chunk, _encoding, callback) {
            try {
                const data = typeof chunk === 'string' ? chunk : (chunk as Uint8Array);
                const framed = encodeFrame(data, options);
                callback(null, framed);
            } catch (err) {
                callback(err as Error);
            }
        },
    });
}

export function createFrameDecoderStream(options: FrameOptions = {}): Transform {
    const decoder = new FrameDecoder(options);
    return new Transform({
        readableObjectMode: true,
        writableObjectMode: false,
        transform(chunk, _encoding, callback) {
            try {
                const frames = decoder.push(chunk as Uint8Array);
                for (const frame of frames) {
                    this.push(frame);
                }
                callback();
            } catch (err) {
                callback(err as Error);
            }
        },
        flush(callback) {
            try {
                decoder.flush();
                callback();
            } catch (err) {
                callback(err as Error);
            }
        },
    });
}

/** Project literal fields only. No extension configures the decoder or selects a processor. */
export function headerMetadata(parsed: CompileResult['header']): HeaderInfo {
    const header: HeaderInfo = {};
    if (!parsed) return header;
    for (const key of ['format', 'encoding', 'profile', 'schema'] as const) {
        const field = parsed.fields.get(key);
        if (field?.type === 'StringLiteral') header[key] = field.value;
    }
    const contexts = parsed.fields.get('schemas');
    if (contexts?.type === 'ObjectNode') {
        header.schemas = Object.fromEntries(contexts.bindings.flatMap(({ key, value }) =>
            value.type === 'StringLiteral' ? [[key, value.value]] : []));
    }
    return header;
}

export function inspectHeader(input: string | Uint8Array, options: HeaderInspectionOptions = {}): HeaderInspectionResult {
    const maxHeaderBytes = options.maxHeaderBytes ?? DEFAULT_MAX_HEADER;
    const size = typeof input === 'string' ? Buffer.byteLength(input, 'utf8') : input.byteLength;
    const failed = (code: string, message: string): HeaderInspectionResult => ({
        header: {}, headerPresent: null, formatId: null,
        errors: [{ level: 'error', code, message }], warnings: [],
    });
    if (size > maxHeaderBytes) {
        return failed('HEADER_TOO_LARGE', `Header inspection input size ${size} exceeds max_header_bytes ${maxHeaderBytes}`);
    }
    let source: string;
    try {
        // Preserve the optional leading BOM for Core, including discovery offsets.
        source = typeof input === 'string' ? input : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input);
    } catch {
        return failed('INVALID_UTF8', 'Invalid UTF-8 sequence');
    }
    const result = inspectHeaderPrefix(source);
    const error = result.errors[0];
    if (error) return failed(error.code, error.message);

    const header = headerMetadata(result.header);
    if (result.declaredMode !== null) header.mode = result.declaredMode;
    if (result.version !== null) header.version = result.version;
    return {
        header, headerPresent: result.header !== undefined, formatId: result.formatId, errors: [],
        warnings: result.warnings.map(({ code, message }) => ({ level: 'warning', code, message })),
    };
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
    if (a.length === 0) return b.slice();
    if (b.length === 0) return a.slice();
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
}

function toBytes(payload: Uint8Array | string): Uint8Array {
    if (typeof payload === 'string') {
        return new TextEncoder().encode(payload);
    }
    return payload;
}
