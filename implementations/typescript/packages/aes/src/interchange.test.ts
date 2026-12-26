import test from 'node:test';
import assert from 'node:assert/strict';
import {
    Telex2Reader, createFilm2Reader, decodeTelex2, decodeFilm2, encodeTelex2, encodeFilm2,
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
