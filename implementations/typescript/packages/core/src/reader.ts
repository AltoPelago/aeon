import { inspectAeon, InputSizeExceededError, type CompileOptions } from './index.js';
import { InspectionState, SourceInputError, type InspectedResult } from './inspection.js';

/**
 * Track UTF-8 scalar boundaries across chunks. TextDecoder rejects malformed input
 * but does not expose a sequence offset, and can reject an overlong lead byte
 * before all of its continuation bytes arrive.
 */
class Utf8Cursor {
    private lead = 0;
    private remaining = 0;
    private start = 0;
    private offset = 0;
    private malformed = false;

    scan(bytes: Uint8Array): boolean {
        for (const byte of bytes) {
            if (this.remaining) {
                if ((byte & 0xc0) !== 0x80) {
                    this.malformed = true;
                    this.remaining = 0;
                    break;
                }
                if (this.offset === this.start + 1) {
                    this.malformed ||= (this.lead === 0xe0 && byte < 0xa0)
                        || (this.lead === 0xed && byte >= 0xa0)
                        || (this.lead === 0xf0 && byte < 0x90)
                        || (this.lead === 0xf4 && byte >= 0x90);
                }
                this.remaining--;
            } else if (this.malformed) {
                break;
            } else if (byte >= 0x80) {
                this.start = this.offset;
                this.lead = byte;
                this.remaining = byte < 0xc0 ? 0 : byte < 0xe0 ? 1 : byte < 0xf0 ? 2 : byte < 0xf8 ? 3 : 0;
                this.malformed = byte < 0xc2 || byte > 0xf4;
            }
            this.offset++;
        }
        return !this.malformed;
    }

    end(): SourceInputError | null {
        return this.malformed || this.remaining ? new SourceInputError('INVALID_UTF8', [this.start, this.offset]) : null;
    }
}

function newDecoder(): TextDecoder {
    // The lexer consumes the optional initial BOM. Keep it here for accurate offsets.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
}

/** Each frame has one streaming UTF-8 decoder and one document parse at EOF. */
export class AeonFrameReader {
    private decoder = newDecoder();
    private cursor = new Utf8Cursor();
    private text = '';
    private size = 0;

    constructor(private readonly options: CompileOptions = {}) {}

    write(chunk: Uint8Array): void {
        if (!chunk.byteLength) return;
        this.size += chunk.byteLength;
        if (this.options.maxInputBytes !== undefined && this.size > this.options.maxInputBytes) return;
        if (this.cursor.scan(chunk)) this.text += this.decoder.decode(chunk, { stream: true });
    }

    endFrame(): InspectedResult {
        try {
            const limit = this.options.maxInputBytes;
            const error = limit !== undefined && this.size > limit
                ? new InputSizeExceededError(this.size, limit)
                : this.cursor.end();
            if (error) return new InspectionState('').finish({ events: [], warnings: [], errors: [error] });
            return inspectAeon(this.text + this.decoder.decode(), this.options);
        } finally {
            this.decoder = newDecoder();
            this.cursor = new Utf8Cursor();
            this.text = '';
            this.size = 0;
        }
    }
}

export function compileBytes(bytes: Uint8Array, options: CompileOptions = {}): InspectedResult {
    const reader = new AeonFrameReader(options);
    reader.write(bytes);
    return reader.endFrame();
}
