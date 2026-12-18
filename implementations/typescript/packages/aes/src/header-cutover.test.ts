import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { describe, it } from 'node:test';
import {
    AEON_DOCUMENT_PROJECTION as projection,
    PARTIAL_AES_PROFILE,
    decodeFilm,
    inspectHeaderCutoverFilmLayout,
    LEGACY_FILM_LAYOUT_REVISION,
    LEGACY_HEADER_MAPPING_REVISION,
    readHeaderCutoverFilm,
    readHeaderCutoverTelex,
    REVISED_HEADER_MAPPING_REVISION,
    TAGGED_FILM_LAYOUT_REVISION,
    validateHeaderCutoverRecords,
    validateTelex,
} from './index.js';

const legacy = {
    inputMappingRevision: LEGACY_HEADER_MAPPING_REVISION,
    routeMappingRevision: LEGACY_HEADER_MAPPING_REVISION,
};
const revised = {
    inputMappingRevision: REVISED_HEADER_MAPPING_REVISION,
    routeMappingRevision: REVISED_HEADER_MAPPING_REVISION,
};
const frame = (record: string): string => `telex.aes=1\nprojection=${projection}\n\n${record}\n`;
const overlap = frame('header=$.["aeon:mode"]\nkind=StringLiteral\nvalue=strict');
const filmOverlap = Buffer.from(
    '4f5f5fff01021061656f6e2e646f63756d656e742e76311901010f242e5b2261656f6e3a6d6f6465225d06737472696374', 'hex',
);

describe('experimental header cutover readers', () => {
    it('checks external pins before attempting carrier syntax', () => {
        for (const [context, code] of [
            [{}, 'AES_COMPAT_CONTEXT_REQUIRED'],
            [{ ...revised, inputMappingRevision: null }, 'AES_COMPAT_CONTEXT_REQUIRED'],
            [{ ...revised, routeMappingRevision: null }, 'AES_COMPAT_CONTEXT_REQUIRED'],
            [{ ...revised, inputMappingRevision: 'f'.repeat(40) }, 'AES_COMPAT_UNSUPPORTED_CONTRACT'],
            [{ ...revised, inputMappingRevision: LEGACY_HEADER_MAPPING_REVISION }, 'AES_COMPAT_MAPPING_MISMATCH'],
            [{ ...legacy, inputMappingRevision: REVISED_HEADER_MAPPING_REVISION }, 'AES_COMPAT_MAPPING_MISMATCH'],
        ] as const) {
            assert.throws(() => readHeaderCutoverTelex('invalid', context), { code, stage: 'context' });
            assert.throws(() => readHeaderCutoverFilm(Uint8Array.of(0xff), {
                ...context, filmLayoutRevision: TAGGED_FILM_LAYOUT_REVISION,
            }), { code, stage: 'context' });
        }
        assert.throws(() => readHeaderCutoverFilm(Uint8Array.of(0xff), revised),
            { code: 'AES_COMPAT_CONTEXT_REQUIRED', stage: 'context' });
        assert.throws(() => readHeaderCutoverFilm(Uint8Array.of(0xff), { ...revised, filmLayoutRevision: 'unknown' }),
            { code: 'AES_COMPAT_UNSUPPORTED_CONTRACT', stage: 'context' });
    });

    it('interprets identical carrier bytes under each mapping independently of Film layout', () => {
        assert.deepEqual(readHeaderCutoverTelex(overlap, legacy).nativeAddresses, ['$.<"aeon">.mode']);
        assert.deepEqual(readHeaderCutoverTelex(overlap, revised).nativeAddresses, ['$.<"aeon">.["aeon:mode"]']);
        for (const filmLayoutRevision of [LEGACY_FILM_LAYOUT_REVISION, TAGGED_FILM_LAYOUT_REVISION]) {
            const original = readHeaderCutoverFilm(filmOverlap, { ...legacy, filmLayoutRevision });
            const candidate = readHeaderCutoverFilm(filmOverlap, { ...revised, filmLayoutRevision });
            assert.deepEqual(original.stream, candidate.stream);
            assert.deepEqual(original.nativeAddresses, ['$.<"aeon">.mode']);
            assert.deepEqual(candidate.nativeAddresses, ['$.<"aeon">.["aeon:mode"]']);
        }
        assert.deepEqual(decodeFilm(filmOverlap).records, readHeaderCutoverTelex(overlap, legacy).stream.records);
    });

    it('accepts revised bare, quoted and empty keys while keeping the body plane distinct', () => {
        const input = frame('header=$.poem\nkind=ObjectNode\n\n'
            + 'header=$.poem.["é:key"]\nkind=StringLiteral\nvalue=header\n\n'
            + 'header=$.[""]\nkind=NumberLiteral\nvalue=1\n\n'
            + 'path=$.poem\nkind=NumberLiteral\nvalue=2');
        assert.deepEqual(readHeaderCutoverTelex(input, revised).nativeAddresses,
            ['$.<"aeon">.poem', '$.<"aeon">.poem.["é:key"]', '$.<"aeon">.[""]', '$.poem']);
        assert.throws(() => readHeaderCutoverTelex(input, legacy), { code: 'AES_INVALID_HEADER_PATH' });
        assert.equal(validateTelex(input).valid, false);
        assert.equal(validateTelex(overlap).valid, true);
    });

    it('requires canonical first header members and plane-local ancestry and order', () => {
        for (const header of ['$', '$[0]', '$.@.poem', '$.<"aeon">.poem', '$.["poem"]']) {
            assert.throws(() => validateHeaderCutoverRecords(
                [{ header, kind: 'ObjectNode' }], revised, { projection },
            ), { code: 'AES_INVALID_HEADER_PATH', stage: 'aes' });
        }
        const parent = { header: '$.poem', kind: 'ObjectNode' };
        const child = { header: '$.poem.protocol', kind: 'StringLiteral', value: 'v1' };
        const matchingBody = { path: '$.poem', kind: 'ObjectNode' };
        const partial = { profile: PARTIAL_AES_PROFILE, projection };
        validateHeaderCutoverRecords([parent, child], revised, partial);
        assert.throws(() => validateHeaderCutoverRecords([child, matchingBody], revised, partial),
            { code: 'AES_MISSING_PARENT' });
        assert.throws(() => validateHeaderCutoverRecords([matchingBody, parent], revised, partial),
            { code: 'AES_HEADER_ORDER' });
        assert.throws(() => validateHeaderCutoverRecords([parent, parent], revised, partial),
            { code: 'AES_DUPLICATE_PATH' });
        assert.throws(() => validateHeaderCutoverRecords([
            parent, { path: '$.ref', kind: 'CloneReference', value: '$.poem' },
        ], revised, { projection }), { code: 'AES_MISSING_REFERENCE_TARGET' });
        assert.throws(() => validateHeaderCutoverRecords([parent], revised),
            { code: 'AES_HEADER_REQUIRES_PROJECTION' });
        validateHeaderCutoverRecords([matchingBody], revised);
        assert.throws(() => validateHeaderCutoverRecords([matchingBody],
            { ...revised, requireDocumentProjection: true }), { code: 'AES_HEADER_REQUIRES_PROJECTION' });
    });

    it('rejects stale tags and enforces AES event and Film input bounds', () => {
        assert.throws(() => validateHeaderCutoverRecords([
            { header: '$.extra', kind: 'NodeLiteral', tag: 'aeon:extra' },
        ], revised, { projection }), { code: 'AES_INVALID_TAG' });
        assert.throws(() => validateHeaderCutoverRecords(
            [{}, {}], revised, { projection, maxEvents: 1 },
        ), { code: 'AES_LIMIT_EXCEEDED' });
        assert.throws(() => readHeaderCutoverFilm(filmOverlap, {
            ...revised, filmLayoutRevision: LEGACY_FILM_LAYOUT_REVISION,
        }, { maxInputBytes: filmOverlap.byteLength - 1 }), { code: 'FILM_LIMIT_EXCEEDED' });
    });

    it('decodes the archived node layouts only under their named Film layout', () => {
        const legacyNode = Buffer.from('4f5f5fff01010e6165732e7061727469616c2e763109001406242e6e6f6465', 'hex');
        const taggedNode = Buffer.from('4f5f5fff01000c001905242e74616703746167', 'hex');
        assert.deepEqual(inspectHeaderCutoverFilmLayout(legacyNode, LEGACY_FILM_LAYOUT_REVISION).records,
            [{ path: '$.node', kind: 'NodeLiteral' }]);
        assert.deepEqual(inspectHeaderCutoverFilmLayout(taggedNode, TAGGED_FILM_LAYOUT_REVISION).records,
            [{ path: '$.tag', kind: 'NodeLiteral', tag: 'tag' }]);
        assert.throws(() => inspectHeaderCutoverFilmLayout(legacyNode, TAGGED_FILM_LAYOUT_REVISION),
            { code: 'FILM_INVALID_KIND' });
        assert.throws(() => inspectHeaderCutoverFilmLayout(taggedNode, LEGACY_FILM_LAYOUT_REVISION),
            { code: 'FILM_INVALID_KIND' });
    });
});
