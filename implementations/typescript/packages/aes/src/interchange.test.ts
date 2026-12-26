import test from 'node:test';
import assert from 'node:assert/strict';
import {
    AesStreamError, FilmDecodeError, Telex2Reader, createFilm2Reader, decodeTelex2, decodeFilm2, encodeTelex2, encodeFilm2,
    readAesEvents, writeAesEvents, importAesEvents, exportAesEvents, aesIntegrityDigest, aesIntegrityBytes, parseTelex, decodeFilm,
} from './index.js';

const stream = {
    context: { projection: 'aeon.document.v1' },
    events: [
        { header: '$.z', kind: 'ProseLiteral', value: 'Hello' },
        { header: '$.a', kind: 'ProseLiteral', value: '😀' },
        { path: '$.x', kind: 'ProseLiteral', value: 'Hello' },
    ],
};

test('bytewise reads retain context omission and split multibyte payloads', () => {
    const telex = encodeTelex2(stream);
    const film = encodeFilm2(stream);
    const textReader = new Telex2Reader();
    const binaryReader = createFilm2Reader();
    for (const byte of telex) textReader.write(Uint8Array.of(byte));
    for (const byte of film) binaryReader.push(Uint8Array.of(byte));
    assert.deepEqual(textReader.finish(), stream);
    const result = binaryReader.finish();
    assert.equal(result.status, 'complete');
    assert.deepEqual(writeAesEvents(result.stream), stream);
    assert.throws(() => decodeFilm(film), { code: 'FILM_INVALID_PREAMBLE' });
    assert.throws(() => parseTelex(new TextDecoder().decode(telex)), { code: 'TELEX_INVALID_PREAMBLE' });
    assert.throws(() => decodeFilm2(film.slice(0, -1)), { code: 'FILM_TRUNCATED' });
    assert.throws(() => decodeTelex2(Uint8Array.of(255)), { code: 'TELEX_INVALID_UTF8' });
    assert.throws(() => decodeTelex2(Uint8Array.of(0xef, 0xbb, 0xbf, ...telex)), { code: 'TELEX_BOM' });
    assert.throws(() => decodeTelex2(telex, { maxEvents: 2 }), { code: 'TELEX_LIMIT_EXCEEDED' });
    assert.throws(() => decodeFilm2(film, { maxInputBytes: 1 }), { code: 'FILM_LIMIT_EXCEEDED' });
});

test('indexed node heads and tagged nodes require independent negotiation', () => {
    const node = { path: '$.n', kind: 'NodeLiteral' };
    const head = { path: '$.n[0]', kind: 'NodeHead', value: 'n' };
    const body = { path: '$.n[0][0]', kind: 'ProseLiteral', value: 'one\n  two' };
    for (const events of [[node], [node, head, body], [node, head, { ...head, path: '$.n[1]' }]]) {
        const indexed = { context: {}, events };
        assert.deepEqual(decodeTelex2(encodeTelex2(indexed)), indexed);
        assert.deepEqual(decodeFilm2(encodeFilm2(indexed)), indexed);
        assert.throws(() => decodeFilm2(encodeFilm2(indexed), { nodes: 'tagged' }), { code: 'FILM_INVALID_KIND' });
    }
    const tagged = { context: {}, events: [{ ...node, tag: 'n' }] };
    const wire = encodeFilm2(tagged, { nodes: 'tagged' });
    assert.throws(() => decodeFilm2(wire), { code: 'FILM_INVALID_KIND' });
    assert.deepEqual(decodeFilm2(wire, { nodes: 'tagged' }), tagged);
    assert.throws(() => readAesEvents({ context: {}, events: [node, { ...body, path: '$.n[0]' }] }));
});

test('full validation precedes scope selection and integrity ordering', () => {
    const policy = { scope: 'aes.scope.document.v1', ordering: 'aes.order.canonical-semantic.v1',
        provenance: 'aes.provenance.excluded.v1', digest: 'sha256' } as const;
    assert.equal(aesIntegrityDigest(stream, policy), '27bc5c258bc100778dcaacdcd8e982e7012ce68c7442f8ece41c2393d448bbee');
    assert.notDeepEqual(aesIntegrityBytes(stream, policy), aesIntegrityBytes(stream, { ...policy, ordering: 'aes.order.exact.v1' }));
    const bad = { ...stream, events: [{ ...stream.events[0]!, value: ' Hello' }] };
    const bodyOnly = () => aesIntegrityBytes(bad, { ...policy, scope: 'aes.scope.body.v1' });
    for (const run of [() => encodeFilm2(bad), () => encodeTelex2(bad), () => readAesEvents(bad), bodyOnly]) {
        assert.throws(run, { code: 'AES_INVALID_VALUE' });
    }
    assert.equal(bad.events[0]?.value, ' Hello');
});

test('native headers remain independent from equally named body members', () => {
    const input = { ...stream, events: [
        { header: '$.x', kind: 'ProseLiteral', value: 'header' },
        { path: '$.x', kind: 'ProseLiteral', value: 'body' },
    ] };
    const native = importAesEvents(input);
    assert.deepEqual(native.events.map(({ path }) => path), ['$.<"aeon">.x', '$.x']);
    assert.deepEqual(exportAesEvents(native), input);
    const changed = { ...native.events[0]!, value: ' bad' };
    assert.throws(() => exportAesEvents({ ...native, events: [changed] }), { code: 'AES_INVALID_VALUE' });
    assert.throws(() => exportAesEvents({ ...native, context: {} }));
});

test('indexed heads enforce local shape and Unicode tag length even in partial streams', () => {
    const head = { path: '$.n[0]', kind: 'NodeHead', value: '😀a' };
    const partial = { profile: 'aes.partial.v1' };
    for (const path of ['$.n', '$.n.name', '$.n.@.x']) {
        assert.throws(() => readAesEvents({ context: partial, events: [{ ...head, path }] }),
            { code: 'AES_INVALID_NODE_HEAD' });
    }
    const list = { events: [{ path: '$.n', kind: 'ListNode' }, head] };
    assert.throws(() => readAesEvents({ context: {}, ...list }), { code: 'AES_INVALID_NODE_HEAD' });
    readAesEvents({ context: partial, ...list });
    const limits = { maxKeySegmentCodepoints: 1 };
    for (const input of [
        { context: partial, events: [head] },
        { context: {}, events: [{ path: '$.n', kind: 'NodeLiteral' }, head] },
    ]) {
        readAesEvents(input, { maxKeySegmentCodepoints: 2 });
        const telex = encodeTelex2(input);
        const film = encodeFilm2(input);
        for (const run of [
            () => readAesEvents(input, limits), () => encodeTelex2(input, limits), () => decodeTelex2(telex, limits),
            () => encodeFilm2(input, { aesLimits: limits }), () => decodeFilm2(film, { aesLimits: limits }),
        ]) {
            assert.throws(run, (error: unknown) => {
                assert.ok(error instanceof AesStreamError || error instanceof FilmDecodeError);
                const diagnostic = error.diagnostics[0]!;
                assert.equal(diagnostic.code, 'AES_LIMIT_EXCEEDED');
                assert.equal(diagnostic.counter, 'max_key_segment_codepoints');
                assert.equal(diagnostic.observed, 2);
                assert.equal(diagnostic.field, 'value');
                return true;
            });
        }
    }
});

test('body integrity checks Unicode scalar fields in excluded headers', () => {
    const policy = { scope: 'aes.scope.body.v1', ordering: 'aes.order.exact.v1',
        provenance: 'aes.provenance.excluded.v1', digest: 'sha256' } as const;
    const header = { header: '$.h', kind: 'StringLiteral', value: '😀' };
    const options = { registeredFields: ['x.example.note'] };
    aesIntegrityBytes({ context: stream.context, events: [header] }, policy, options);
    for (const field of ['value', 'identity', 'x.example.note']) {
        const input = { context: stream.context, events: [{ ...header, [field]: '\ud800' }] };
        assert.throws(() => aesIntegrityBytes(input, policy, options),
            { code: field === 'value' ? 'AES_INVALID_VALUE' : 'AES_INVALID_PAYLOAD' });
    }
});

test('native export guards the count before mapping rows and skips rejected path ancestry', () => {
    const row = { get path(): string { throw new Error('read past event cap'); }, kind: 'ListNode' };
    assert.throws(() => exportAesEvents({ context: {}, events: [row, row] }, { limits: { maxEvents: 1 } }),
        { code: 'AES_LIMIT_EXCEEDED' });
    const path = '$' + '.a'.repeat(64);
    assert.throws(() => readAesEvents({ context: {}, events: [{ path, kind: 'ListNode' }] }, { maxPathDepth: 1 }),
        (error: unknown) => {
            assert.ok(error instanceof AesStreamError);
            assert.deepEqual(error.diagnostics.map(({ counter, observed }) => [counter, observed]), [['max_path_depth', 64]]);
            return true;
        });
});
