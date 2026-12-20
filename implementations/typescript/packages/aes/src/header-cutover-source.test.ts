import test from 'node:test';
import assert from 'node:assert/strict';
import vectors from '../../../../../test-fixtures/header-cutover-source-0.1.json' with { type: 'json' };
import {
    encodeHeaderCutoverFilm,
    CANONICAL_HEADER_MAPPING_REVISION,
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

test('canonical pin projects the revised header without changing the Core pin', () => {
    const projected = projectHeaderCutoverSource('aeon:poem = "yes"', {
        coreRevision: REVISED_HEADER_MAPPING_REVISION,
        outputMappingRevision: CANONICAL_HEADER_MAPPING_REVISION,
    });
    assert.equal(projected.records[0]?.header, '$.poem');
});

test('experimental CTS 0.1 source vectors preserve named headers and reject duplicates', () => {
    assert.equal(vectors.authority_revision, 'bafd696b09c1b18b0b67e7ceca4fe2263be0e4b1');
    assert.equal(vectors.suite_sha256, '72b6d45807a6a7332bc226455e86f53766bb79efe7fade8e9896743695340a7e');
    assert.equal(vectors.cases.length, 12);
    let runs = 0;
    let rejections = 0;
    for (const vector of vectors.cases) {
        for (const mappingName of vector.mappings) {
            const mapping = mappingName as 'legacy' | 'revised';
            if (!('native_addresses' in vector)) {
                const expected = vector[mapping];
                assert.equal(expected.ok, false, `${vector.id}: ${mapping} expected rejection`);
                assert.throws(() => project(vector.source, mapping),
                    (error: unknown) => error instanceof HeaderCutoverError
                        && error.code === expected.diagnostic_code
                        && error.stage === expected.stage,
                    `${vector.id}: ${mapping} rejection`);
                rejections += 1;
                continue;
            }
            const expected = vector[mapping];
            assert.ok(expected, `${vector.id}: ${mapping}`);
            const result = project(vector.source, mapping);
            assert.deepEqual(result.records, expected.records, `${vector.id}: ${mapping} records`);
            assert.deepEqual(result.nativeAddresses, vector.native_addresses, `${vector.id}: ${mapping} native addresses`);
            const telex = encodeTelex(result.records, {
                profile: 'aes.complete.v1', projection: 'aeon.document.v1',
            });
            assert.equal(telex, expected.telex, `${vector.id}: ${mapping} Telex`);
            const decodedTelex = readHeaderCutoverTelex(telex, {
                inputMappingRevision: revisions[mapping],
                routeMappingRevision: revisions[mapping],
                requireDocumentProjection: true,
            });
            assert.deepEqual(decodedTelex.nativeAddresses, vector.native_addresses);
            assert.deepEqual(decodedTelex.stream.records, result.records);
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
    assert.equal(runs, 21);
    assert.equal(rejections, 2);
});

test('named header nodes keep their decoded names and tags across both mappings', () => {
    const cases = [
        {
            source: 'aeon:header = { <extra("note")> }\n<extra("body")>',
            native: ['$.<"aeon">.extra', '$.<"aeon">.extra[0]', '$.extra', '$.extra[0]'],
            legacy: '$.["aeon:extra"]', revised: '$.extra',
            legacyTag: 'aeon:extra', revisedTag: 'extra',
            body: true,
        },
        {
            source: 'aeon:header = { <"aeon:extra"("note")> }',
            native: ['$.<"aeon">.["aeon:extra"]', '$.<"aeon">.["aeon:extra"][0]'],
            legacy: '$.["aeon:aeon:extra"]', revised: '$.["aeon:extra"]',
            legacyTag: 'aeon:aeon:extra', revisedTag: 'aeon:extra',
            body: false,
        },
    ];
    for (const vector of cases) {
        for (const mapping of ['legacy', 'revised'] as const) {
            const address = vector[mapping];
            const tag = mapping === 'legacy' ? vector.legacyTag : vector.revisedTag;
            const records = [
                { header: address, kind: 'NodeLiteral', tag },
                { header: `${address}[0]`, kind: 'StringLiteral', value: 'note' },
                ...(vector.body ? [
                    { path: '$.extra', kind: 'NodeLiteral', tag: 'extra' },
                    { path: '$.extra[0]', kind: 'StringLiteral', value: 'body' },
                ] : []),
            ];
            const projected = project(vector.source, mapping);
            assert.deepEqual(projected.records, records);
            assert.deepEqual(projected.nativeAddresses, vector.native);
            const context = {
                inputMappingRevision: revisions[mapping],
                routeMappingRevision: revisions[mapping],
                filmLayoutRevision: TAGGED_FILM_LAYOUT_REVISION,
                requireDocumentProjection: true,
            };
            const telex = encodeTelex(projected.records, {
                profile: 'aes.complete.v1', projection: 'aeon.document.v1',
            });
            assert.deepEqual(readHeaderCutoverTelex(telex, context).stream.records, records);
            const film = encodeHeaderCutoverFilm({
                profile: 'aes.complete.v1', profileExplicit: true,
                projection: 'aeon.document.v1', projectionExplicit: true,
                records: projected.records,
            }, context);
            assert.deepEqual(readHeaderCutoverFilm(film, context).stream.records, records);
        }
    }
    assert.throws(() => projectHeaderCutoverSource('aeon:header = { <extra("note")> }', {
        coreRevision: REVISED_HEADER_MAPPING_REVISION,
        outputMappingRevision: REVISED_HEADER_MAPPING_REVISION,
    }, { maxEvents: 1 }),
    (error: unknown) => error instanceof HeaderCutoverError && error.code === 'AES_LIMIT_EXCEEDED');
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
