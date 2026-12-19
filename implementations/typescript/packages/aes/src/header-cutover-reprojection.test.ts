import assert from 'node:assert/strict';
import test from 'node:test';
import {
    HeaderCutoverError, LEGACY_HEADER_MAPPING_REVISION,
    REVISED_HEADER_MAPPING_REVISION, reprojectHeaderCutoverRecords,
    type TelexRecord,
} from './index.js';

const legacy = LEGACY_HEADER_MAPPING_REVISION;
const revised = REVISED_HEADER_MAPPING_REVISION;
const documentOptions = { profile: 'aes.complete.v1', projection: 'aeon.document.v1' };

test('reprojection checks both external mapping pins before accessing records', () => {
    let reads = 0;
    const records: TelexRecord[] = [{ header: '$.x', kind: 'ObjectNode' }];
    Object.defineProperty(records, 0, { get() { reads += 1; throw new Error('record accessed'); } });
    for (const context of [
        { sourceMappingRevision: revised },
        { sourceMappingRevision: revised, targetMappingRevision: 'f'.repeat(40) },
    ]) {
        assert.throws(() => reprojectHeaderCutoverRecords(records, context, documentOptions),
            (error: unknown) => error instanceof HeaderCutoverError && error.stage === 'context');
    }
    assert.equal(reads, 0);
});

test('reprojection preserves native identity, provenance, descendants and body values', () => {
    const records: TelexRecord[] = [
        {
            header: '$.["aeon:λ"]', kind: 'NodeLiteral', tag: 'aeon:λ',
            origin: `sha256:${'a'.repeat(64)}`, span: '0:2',
        },
        { header: '$.["aeon:λ"][0]', kind: 'NodeLiteral', tag: 'indexed' },
        { header: '$.["aeon:container"]', kind: 'ObjectNode' },
        { header: '$.["aeon:container"].child', kind: 'NodeLiteral', tag: 'child' },
        { path: '$.addr', kind: 'SansaAddressLiteral', value: '$.["aeon:λ"]' },
    ];
    const forward = reprojectHeaderCutoverRecords(records, {
        sourceMappingRevision: legacy, targetMappingRevision: revised,
    }, documentOptions).records;
    assert.deepEqual(forward, [
        { ...records[0], header: '$.["λ"]', tag: 'λ' },
        { ...records[1], header: '$.["λ"][0]' },
        { ...records[2], header: '$.container' },
        { ...records[3], header: '$.container.child' },
        records[4],
    ]);
    assert.notStrictEqual(forward[0], records[0]);
    assert.notStrictEqual(forward[4], records[4]);
    assert.deepEqual(reprojectHeaderCutoverRecords(forward, {
        sourceMappingRevision: revised, targetMappingRevision: legacy,
    }, documentOptions).records, records);
    assert.equal(records[0]?.header, '$.["aeon:λ"]');
});

test('reprojection fails closed on unrepresentable roots and target-side limits', () => {
    assert.throws(() => reprojectHeaderCutoverRecords([
        { header: '$.[""]', kind: 'NumberLiteral', value: '1' },
    ], { sourceMappingRevision: revised, targetMappingRevision: legacy }, documentOptions),
    (error: unknown) => error instanceof HeaderCutoverError
        && error.code === 'AES_COMPAT_UNREPRESENTABLE' && error.stage === 'reprojection');
    assert.throws(() => reprojectHeaderCutoverRecords([
        { header: '$.x', kind: 'ObjectNode' },
    ], { sourceMappingRevision: revised, targetMappingRevision: legacy }, {
        ...documentOptions, maxPathCharacters: 5,
    }), (error: unknown) => error instanceof HeaderCutoverError
        && error.code === 'AES_LIMIT_EXCEEDED' && error.stage === 'reprojection');
    assert.throws(() => reprojectHeaderCutoverRecords([
        { header: '$.x', kind: 'NodeLiteral', tag: 'stale' },
    ], { sourceMappingRevision: revised, targetMappingRevision: legacy }, documentOptions),
    (error: unknown) => error instanceof HeaderCutoverError
        && error.code === 'AES_INVALID_TAG' && error.stage === 'aes');
});
