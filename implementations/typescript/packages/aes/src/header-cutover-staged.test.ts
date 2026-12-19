import assert from 'node:assert/strict';
import test from 'node:test';
import {
    AEON_DOCUMENT_PROJECTION, encodeHeaderCutoverFilm, encodeHeaderCutoverFilmStaged,
    encodeHeaderCutoverTelexStaged, encodeTelex, HeaderCutoverStagedError,
    readHeaderCutoverFilm, readHeaderCutoverTelex,
    REVISED_HEADER_MAPPING_REVISION, TAGGED_FILM_LAYOUT_REVISION,
    type FilmStream, type TelexRecord,
} from './index.js';

const projection = AEON_DOCUMENT_PROJECTION;
const context = {
    inputMappingRevision: REVISED_HEADER_MAPPING_REVISION,
    routeMappingRevision: REVISED_HEADER_MAPPING_REVISION,
};
const filmContext = { ...context, filmLayoutRevision: TAGGED_FILM_LAYOUT_REVISION };
const telexOptions = { profile: 'aes.complete.v1', projection };
const valid: TelexRecord[] = [
    { header: '$.poem', kind: 'ObjectNode' },
    { path: '$.poem', kind: 'ObjectNode' },
];
const lateHeader: TelexRecord[] = [valid[1]!, valid[0]!];
const film = (records: readonly TelexRecord[]): FilmStream => ({
    profile: 'aes.complete.v1', profileExplicit: true,
    projection, projectionExplicit: true, records,
});

test('staged Telex and Film release exact bytes only after complete validation', () => {
    const telex = encodeHeaderCutoverTelexStaged(valid, context, telexOptions);
    assert.equal(telex.wire, encodeTelex(valid, telexOptions));
    assert.equal(telex.releasedBytes, new TextEncoder().encode(telex.wire).byteLength);
    assert.equal(telex.discardStaging, false);
    assert.deepEqual(readHeaderCutoverTelex(telex.wire, context).stream.records, valid);

    const stagedFilm = encodeHeaderCutoverFilmStaged(film(valid), filmContext);
    assert.deepEqual(stagedFilm.bytes, encodeHeaderCutoverFilm(film(valid), filmContext));
    assert.equal(stagedFilm.releasedBytes, stagedFilm.bytes.byteLength);
    assert.equal(stagedFilm.discardStaging, false);
    assert.deepEqual(readHeaderCutoverFilm(stagedFilm.bytes, filmContext).stream.records, valid);
});

test('late header discards provisional Telex and Film without releasing bytes', () => {
    for (const run of [
        () => encodeHeaderCutoverTelexStaged(lateHeader, context, telexOptions),
        () => encodeHeaderCutoverFilmStaged(film(lateHeader), filmContext),
    ]) {
        assert.throws(run, (error: unknown) => error instanceof HeaderCutoverStagedError
            && error.code === 'AES_HEADER_ORDER' && error.stage === 'aes'
            && error.stagedBytes > 0 && error.releasedBytes === 0
            && error.discardStaging === true && error.cause instanceof Error);
    }
});

test('staged encoders reject missing or unknown pins before reading record elements', () => {
    let reads = 0;
    const records: TelexRecord[] = [valid[0]!];
    Object.defineProperty(records, 0, { get() { reads += 1; throw new Error('record accessed'); } });
    assert.throws(() => encodeHeaderCutoverTelexStaged(records, {
        ...context, inputMappingRevision: null,
    }, telexOptions), { code: 'AES_COMPAT_CONTEXT_REQUIRED', stage: 'context' });
    assert.throws(() => encodeHeaderCutoverFilmStaged(film(records), {
        ...filmContext, filmLayoutRevision: 'unsupported',
    }), { code: 'AES_COMPAT_UNSUPPORTED_CONTRACT', stage: 'context' });
    assert.equal(reads, 0);
});

test('staged output obeys carrier byte limits before returning anything', () => {
    assert.throws(() => encodeHeaderCutoverTelexStaged(valid, context, {
        ...telexOptions, maxInputBytes: 12,
    }), { code: 'TELEX_LIMIT_EXCEEDED' });
    assert.throws(() => encodeHeaderCutoverFilmStaged(film(valid), filmContext, {
        maxInputBytes: 12,
    }), { code: 'FILM_LIMIT_EXCEEDED' });
});

test('impossible Telex bytes and Film event count reject before visiting record elements', () => {
    let reads = 0;
    const records: TelexRecord[] = new Array(20);
    for (let index = 0; index < records.length; index += 1) {
        Object.defineProperty(records, index, {
            get() { reads += 1; return { path: `$.p${index}`, kind: 'ObjectNode' }; },
        });
    }
    assert.throws(() => encodeHeaderCutoverTelexStaged(records, context, {
        ...telexOptions, maxInputBytes: 64,
    }), { code: 'TELEX_LIMIT_EXCEEDED' });
    assert.equal(reads, 0);
    assert.throws(() => encodeHeaderCutoverTelexStaged(records, context, {
        ...telexOptions, maxInputBytes: 200,
    }), { code: 'TELEX_LIMIT_EXCEEDED' });
    assert.ok(reads > 0 && reads < records.length, `incremental byte guard read ${reads} records`);
    reads = 0;
    assert.throws(() => encodeHeaderCutoverFilmStaged(film(records), filmContext, {
        aesLimits: { maxEvents: 1 },
    }), { code: 'AES_LIMIT_EXCEEDED', stage: 'aes' });
    assert.equal(reads, 0);
});

test('Telex byte allowance counts UTF-8 and stanza separators exactly', () => {
    for (const value of ['é', '🙂', '漢字', 'é\n🙂']) {
        const records: TelexRecord[] = [{ path: '$.name', kind: 'StringLiteral', value }];
        const wire = encodeTelex(records, telexOptions);
        const bytes = new TextEncoder().encode(wire).byteLength;
        assert.equal(encodeTelex(records, { ...telexOptions, maxInputBytes: bytes }), wire);
        assert.throws(() => encodeTelex(records, {
            ...telexOptions, maxInputBytes: bytes - 1,
        }), { code: 'TELEX_LIMIT_EXCEEDED' });
    }
});

test('staged Telex rejects an oversized raw field and declaration before escaping', () => {
    const large = '\\'.repeat(1_000);
    assert.throws(() => encodeHeaderCutoverTelexStaged([
        { path: '$.name', kind: 'StringLiteral', value: large },
    ], context, { ...telexOptions, maxInputBytes: 200 }), { code: 'TELEX_LIMIT_EXCEEDED' });
    assert.throws(() => encodeHeaderCutoverTelexStaged([], context, {
        profile: large, maxInputBytes: 200,
    }), { code: 'TELEX_LIMIT_EXCEEDED' });
    assert.throws(() => encodeHeaderCutoverTelexStaged([], context, {
        projection: large, maxInputBytes: 200,
    }), { code: 'TELEX_LIMIT_EXCEEDED' });
});
