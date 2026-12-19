import test from 'node:test';
import assert from 'node:assert/strict';
import vectors from '../../../../../test-fixtures/header-cutover-source-0.1.json' with { type: 'json' };
import {
    encodeHeaderCutoverFilm,
    encodeTelex,
    HeaderCutoverError,
    LEGACY_HEADER_MAPPING_REVISION,
    LEGACY_FILM_LAYOUT_REVISION,
    projectHeaderCutoverSource,
    readHeaderCutoverFilm,
    readHeaderCutoverTelex,
    REVISED_HEADER_MAPPING_REVISION,
    TAGGED_FILM_LAYOUT_REVISION,
} from './index.js';

const revisions = {
    legacy: LEGACY_HEADER_MAPPING_REVISION,
    revised: REVISED_HEADER_MAPPING_REVISION,
} as const;

function project(source: string, mapping: 'legacy' | 'revised') {
    return projectHeaderCutoverSource(source, {
        coreRevision: REVISED_HEADER_MAPPING_REVISION,
        outputMappingRevision: revisions[mapping],
    });
}

test('experimental CTS 0.1 source vectors project both planes through Telex and Film', () => {
    assert.equal(vectors.authority_revision, '830e188a6b5bdfd418bdf149ecf1cd6c97be127f');
    assert.equal(vectors.suite_sha256, '193fe9a5edbb4465daa23a154b30b8bf9c91a9c3b3a7ad9f6ec9447fcc7806a9');
    assert.equal(vectors.cases.length, 8);
    let runs = 0;
    for (const vector of vectors.cases) {
        for (const mappingName of vector.mappings) {
            const mapping = mappingName as 'legacy' | 'revised';
            const expected = vector[mapping];
            assert.ok(expected, `${vector.id}: ${mapping}`);
            const result = project(vector.source, mapping);
            assert.deepEqual(result.records, expected.records, `${vector.id}: ${mapping} records`);
            assert.deepEqual(result.nativeAddresses, vector.native_addresses, `${vector.id}: ${mapping} native addresses`);
            const telex = encodeTelex(result.records, {
                profile: 'aes.complete.v1', projection: 'aeon.document.v1',
            });
            assert.equal(telex, expected.telex, `${vector.id}: ${mapping} Telex`);
            assert.deepEqual(readHeaderCutoverTelex(telex, {
                inputMappingRevision: revisions[mapping],
                routeMappingRevision: revisions[mapping],
                requireDocumentProjection: true,
            }).nativeAddresses, vector.native_addresses);
            const filmContext = {
                inputMappingRevision: revisions[mapping],
                routeMappingRevision: revisions[mapping],
                filmLayoutRevision: vector.film_layout === 'legacy'
                    ? LEGACY_FILM_LAYOUT_REVISION : TAGGED_FILM_LAYOUT_REVISION,
                requireDocumentProjection: true,
            };
            const film = encodeHeaderCutoverFilm({
                profile: 'aes.complete.v1', profileExplicit: true,
                projection: 'aeon.document.v1', projectionExplicit: true,
                records: result.records,
            }, filmContext);
            assert.equal(Buffer.from(film).toString('hex'), expected.film_hex,
                `${vector.id}: ${mapping} Film`);
            const decodedFilm = readHeaderCutoverFilm(film, filmContext);
            assert.deepEqual(decodedFilm.stream.records, result.records);
            assert.deepEqual(decodedFilm.nativeAddresses, vector.native_addresses);
            runs += 1;
        }
    }
    assert.equal(runs, 15);
});

test('source projection checks trusted pins before syntax and preserves legacy admission', () => {
    const source = 'aeon:poem = {}';
    for (const context of [
        { outputMappingRevision: REVISED_HEADER_MAPPING_REVISION },
        { coreRevision: REVISED_HEADER_MAPPING_REVISION },
    ]) {
        assert.throws(() => projectHeaderCutoverSource('broken = {', context),
            (error: unknown) => error instanceof HeaderCutoverError && error.code === 'AES_COMPAT_CONTEXT_REQUIRED');
    }
    assert.throws(() => projectHeaderCutoverSource(source, {
        coreRevision: 'f'.repeat(40), outputMappingRevision: REVISED_HEADER_MAPPING_REVISION,
    }), (error: unknown) => error instanceof HeaderCutoverError && error.code === 'AES_COMPAT_UNSUPPORTED_CONTRACT');
    assert.throws(() => projectHeaderCutoverSource(source, {
        coreRevision: REVISED_HEADER_MAPPING_REVISION, outputMappingRevision: 'f'.repeat(40),
    }), (error: unknown) => error instanceof HeaderCutoverError && error.code === 'AES_COMPAT_UNSUPPORTED_CONTRACT');
    assert.deepEqual(project(source, 'legacy').records, [
        { header: '$.["aeon:poem"]', kind: 'ObjectNode' },
    ]);
});

test('source projection fails closed on syntax, references, profile and resource limits', () => {
    assert.throws(() => project('aeon:poem = {', 'revised'),
        (error: unknown) => error instanceof HeaderCutoverError && error.stage === 'aes');
    assert.throws(() => project('aeon:poem = {}\nref = ~["aeon:poem"]', 'revised'),
        (error: unknown) => error instanceof HeaderCutoverError && error.code === 'MISSING_REFERENCE_TARGET');
    assert.throws(() => projectHeaderCutoverSource('aeon:poem = {}', {
        coreRevision: REVISED_HEADER_MAPPING_REVISION, outputMappingRevision: REVISED_HEADER_MAPPING_REVISION,
    }, { projection: null }),
    (error: unknown) => error instanceof HeaderCutoverError && error.code === 'AES_HEADER_REQUIRES_PROJECTION');
    assert.throws(() => projectHeaderCutoverSource('aeon:poem = {}', {
        coreRevision: REVISED_HEADER_MAPPING_REVISION, outputMappingRevision: REVISED_HEADER_MAPPING_REVISION,
    }, { maxInputBytes: 4 }),
    (error: unknown) => error instanceof HeaderCutoverError && error.code === 'AES_LIMIT_EXCEEDED');
    assert.throws(() => projectHeaderCutoverSource('aeon:poem = {}', {
        coreRevision: REVISED_HEADER_MAPPING_REVISION, outputMappingRevision: REVISED_HEADER_MAPPING_REVISION,
    }, { maxEvents: 0 }),
    (error: unknown) => error instanceof HeaderCutoverError && error.code === 'AES_LIMIT_EXCEEDED');
    assert.throws(() => project('aeon:header = { "" = 1 }', 'legacy'),
        (error: unknown) => error instanceof HeaderCutoverError && error.code === 'AES_COMPAT_UNREPRESENTABLE');
    for (const count of [8, 512]) {
        const source = `a@{x = [${Array(count).fill('1').join(',')}]} = 1`;
        assert.throws(() => projectHeaderCutoverSource(source, {
            coreRevision: REVISED_HEADER_MAPPING_REVISION, outputMappingRevision: REVISED_HEADER_MAPPING_REVISION,
        }, { maxEvents: 1 }),
        (error: unknown) => error instanceof HeaderCutoverError && error.code === 'AES_LIMIT_EXCEEDED'
            && error.stage === 'aes');
    }
});

test('projected event cap stops attribute traversal before later elements are read', async () => {
    const { tokenize } = await import('@altopelago/aeon-lexer');
    const { parse } = await import('@altopelago/aeon-parser');
    const { emitEvents, resolvePaths, adaptTypeScriptAssignmentEventsToPortableAes } = await import('./index.js');
    const document = parse(tokenize('a@{x = [1,2,3]} = 1').tokens).document!;
    const event = emitEvents(resolvePaths(document, { indexedPaths: true })).events[0]!;
    const entry = event.annotations?.get('x');
    assert.equal(entry?.value.type, 'ListNode');
    if (entry?.value.type !== 'ListNode') return;
    const elements = [...entry.value.elements];
    let reads = 0;
    Object.defineProperty(elements, 0, { get() { reads += 1; throw new Error('read past cap'); } });
    const guarded = { ...event, annotations: new Map([['x', {
        ...entry, value: { ...entry.value, elements },
    }]]) };
    assert.throws(() => adaptTypeScriptAssignmentEventsToPortableAes([guarded], {
        includeHeaders: true, maxProjectedEvents: 1,
    }), (error: unknown) => error instanceof Error && 'code' in error && error.code === 'AES_LIMIT_EXCEEDED');
    assert.equal(reads, 0);
});

test('existing named compatibility adapter still emits the published mapping', async () => {
    const { tokenize } = await import('@altopelago/aeon-lexer');
    const { parse } = await import('@altopelago/aeon-parser');
    const { emitEvents, resolvePaths, adaptTypeScriptAssignmentEventsToPortableAes } = await import('./index.js');
    const document = parse(tokenize('aeon:poem = {}').tokens).document!;
    const events = emitEvents(resolvePaths(document, { indexedPaths: true })).events;
    assert.deepEqual(adaptTypeScriptAssignmentEventsToPortableAes(events, { includeHeaders: true }).events, [
        { header: '$.["aeon:poem"]', kind: 'ObjectNode' },
    ]);
});
