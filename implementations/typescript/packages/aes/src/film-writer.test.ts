import assert from 'node:assert/strict';
import test from 'node:test';
import {
    decodeFilm, encodeHeaderCutoverFilm, FilmDecodeError, HeaderCutoverError,
    LEGACY_HEADER_MAPPING_REVISION, LEGACY_FILM_LAYOUT_REVISION,
    readHeaderCutoverFilm, TAGGED_FILM_LAYOUT_REVISION,
    type FilmStream,
} from './index.js';

const pins = {
    inputMappingRevision: LEGACY_HEADER_MAPPING_REVISION,
    routeMappingRevision: LEGACY_HEADER_MAPPING_REVISION,
    filmLayoutRevision: TAGGED_FILM_LAYOUT_REVISION,
};

function fromHex(hex: string): Uint8Array {
    return Uint8Array.from(hex.match(/../gu) ?? [], pair => Number.parseInt(pair, 16));
}

test('pinned Film writer reproduces frozen scalar and datatype frames', () => {
    // Frozen Film v1 scalar and datatype fixtures from the existing reader tests.
    for (const hex of [
        '4f5f5fff010012000109242e6d6573736167650568656c6c6f',
        '4f5f5fff010018020203242e610f046c69737401000603696e740000000130',
        '4f5f5fff01002d020203242e6124046c69737401001b06637573746f6d0001021039303037313939323534373430393933000130',
    ]) {
        const expected = fromHex(hex);
        const stream = decodeFilm(expected);
        const encoded = encodeHeaderCutoverFilm(stream, pins);
        assert.deepEqual(encoded, expected);
        assert.deepEqual(readHeaderCutoverFilm(encoded, pins).stream, stream);
    }
});

test('Film writer preserves nested datatype, origin, span and sorted extensions', () => {
    const stream: FilmStream = {
        profile: 'aes.partial.v1', profileExplicit: true,
        projection: null, projectionExplicit: false,
        records: [{
            path: '$.item', kind: 'NumberLiteral', value: '42',
            datatype: 'list', generics: [{ datatype: 'int', generics: [], clarifiers: [] }],
            clarifiers: [{ kind: 'StringLiteral', value: '.' }], identity: 'binding-0',
            origin: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
            span: '10:20', 'x.example.note': 'café', 'x.example.alpha': 'a',
        }],
    };
    const bytes = encodeHeaderCutoverFilm(stream, pins, { registeredFields: ['x.example.note', 'x.example.alpha'] });
    assert.deepEqual(readHeaderCutoverFilm(bytes, pins, {
        registeredFields: ['x.example.note', 'x.example.alpha'],
    }).stream, stream);
    const text = new TextDecoder().decode(bytes);
    assert.ok(text.indexOf('x.example.alpha') < text.indexOf('x.example.note'));
});

test('legacy Film rejects a tagged node that its physical layout cannot preserve', () => {
    const stream: FilmStream = {
        profile: 'aes.partial.v1', profileExplicit: true,
        projection: null, projectionExplicit: false,
        records: [{ path: '$.foo', kind: 'NodeLiteral', tag: 'foo' }],
    };
    assert.throws(() => encodeHeaderCutoverFilm(stream, {
        ...pins, filmLayoutRevision: LEGACY_FILM_LAYOUT_REVISION,
    }), (error: unknown) => error instanceof FilmDecodeError && error.code === 'FILM_ENCODE_ERROR');
    const tagged = encodeHeaderCutoverFilm(stream, pins);
    assert.deepEqual(readHeaderCutoverFilm(tagged, pins).stream, stream);
});

test('Film writer checks trusted pins before touching stream and enforces each byte budget', () => {
    let reads = 0;
    const stream: FilmStream = {
        profile: 'aes.complete.v1', profileExplicit: false,
        projection: null, projectionExplicit: false,
        get records() { reads += 1; return [{ path: '$.x', kind: 'StringLiteral', value: 'hello' }]; },
    };
    assert.throws(() => encodeHeaderCutoverFilm(stream, {
        routeMappingRevision: pins.routeMappingRevision, filmLayoutRevision: pins.filmLayoutRevision,
    }),
        (error: unknown) => error instanceof HeaderCutoverError && error.code === 'AES_COMPAT_CONTEXT_REQUIRED');
    assert.throws(() => encodeHeaderCutoverFilm(stream, {
        inputMappingRevision: pins.inputMappingRevision, routeMappingRevision: pins.routeMappingRevision,
    }),
        (error: unknown) => error instanceof HeaderCutoverError && error.code === 'AES_COMPAT_CONTEXT_REQUIRED');
    assert.equal(reads, 0);
    for (const options of [
        { maxInputBytes: 5 }, { maxRecordBytes: 2 },
        { maxFieldBytes: 2 }, { maxBufferedBytes: 2 },
    ]) {
        assert.throws(() => encodeHeaderCutoverFilm(stream, pins, options),
            (error: unknown) => error instanceof FilmDecodeError && error.code === 'FILM_LIMIT_EXCEEDED');
    }
    assert.throws(() => encodeHeaderCutoverFilm(stream, pins, { aesLimits: { maxEvents: 0 } }),
        (error: unknown) => error instanceof HeaderCutoverError && error.code === 'AES_LIMIT_EXCEEDED');
    assert.throws(() => encodeHeaderCutoverFilm(stream, pins, { limits: { maxEvents: 0 } }),
        (error: unknown) => error instanceof HeaderCutoverError && error.code === 'AES_LIMIT_EXCEEDED');
    const large: FilmStream = {
        profile: 'aes.complete.v1', profileExplicit: false,
        projection: null, projectionExplicit: false,
        records: [{ path: '$.x', kind: 'StringLiteral', value: 'x'.repeat(2048) }],
    };
    for (const options of [{ maxRecordBytes: 10 }, { maxBufferedBytes: 10 }, { maxInputBytes: 6 }]) {
        assert.throws(() => encodeHeaderCutoverFilm(large, pins, options),
            (error: unknown) => error instanceof FilmDecodeError && error.code === 'FILM_LIMIT_EXCEEDED');
    }
});

test('small output budgets reject a large field before its UTF-8 allocation', () => {
    const stream: FilmStream = {
        profile: 'aes.complete.v1', profileExplicit: false,
        projection: null, projectionExplicit: false,
        records: [{ path: '$.x', kind: 'StringLiteral', value: 'x'.repeat(2048) }],
    };
    const original = TextEncoder.prototype.encode;
    const encodedLengths: number[] = [];
    TextEncoder.prototype.encode = function(input?: string) {
        encodedLengths.push(input?.length ?? 0);
        return original.call(this, input);
    };
    try {
        for (const options of [{ maxRecordBytes: 10 }, { maxInputBytes: 6 }]) {
            assert.throws(() => encodeHeaderCutoverFilm(stream, pins, options),
                (error: unknown) => error instanceof FilmDecodeError && error.code === 'FILM_LIMIT_EXCEEDED');
        }
    } finally {
        TextEncoder.prototype.encode = original;
    }
    assert.ok(encodedLengths.every(length => length <= 3), `encoded lengths: ${encodedLengths}`);
});
