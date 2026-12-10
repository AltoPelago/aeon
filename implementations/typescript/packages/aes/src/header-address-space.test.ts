import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenize } from '@altopelago/aeon-lexer';
import { parse } from '@altopelago/aeon-parser';
import fixtures from '../../../../../test-fixtures/header-address-space.json' with { type: 'json' };
import {
    adaptTypeScriptAssignmentEventsToPortableAes, createPortableEventPathMap, emitEvents, enforceMode, formatPath, resolvePaths,
    resolveRefs, validateReferences,
} from './index.js';

for (const fixture of fixtures) {
    for (const indexedPaths of [false, true]) {
        test(`header address space: ${fixture.id}, indexed=${indexedPaths}`, () => {
            const parsed = parse(tokenize(fixture.source).tokens);
            assert.deepEqual(parsed.errors, []);
            assert.ok(parsed.document);
            const { events, errors } = emitEvents(resolvePaths(parsed.document, { indexedPaths }));
            assert.deepEqual(errors, []);
            assert.deepEqual(validateReferences(events).errors.map(error => error.code), fixture.errors);
            if (indexedPaths && fixture.addresses) {
                const paths = events.map(event => formatPath(event.path));
                assert.equal(new Set(paths).size, paths.length);
                for (const address of fixture.addresses) assert.ok(paths.includes(address), address);

                const body = adaptTypeScriptAssignmentEventsToPortableAes(events).events;
                const document = adaptTypeScriptAssignmentEventsToPortableAes(events, { includeHeaders: true }).events;
                assert.deepEqual(document.filter(event => event.path !== undefined), body);
                assert.ok(document.some(event => event.header === '$.["aeon:poem"].sections[0].title'));
                assert.ok(body.some(event => event.path === '$.["aeon:poem"]'));
                const report = adaptTypeScriptAssignmentEventsToPortableAes(events, { includeHeaders: true }).report;
                const change = report.changes.find(item =>
                    item.code === 'AES_COMPAT_HEADER_PROJECTED' && item.sourcePath === '$.<"aeon">.poem.sections[0].title');
                assert.equal(change?.targetPath, '$.["aeon:poem"].sections[0].title');
                assert.equal(createPortableEventPathMap(events).get(change.sourcePath!), change.targetPath);
            }
            if (fixture.id === 'body-target') {
                const resolved = resolveRefs(events);
                assert.equal(resolved.meta?.errors, undefined);
                const copy = resolved.aes.find(event => event.key === 'copy')?.value;
                assert.equal(copy?.type, 'NumberLiteral');
                assert.equal(copy.raw, '4');
                assert.equal(resolved.aes.find(event => event.key === 'pointer')?.value.type, 'PointerReference');
            } else if (fixture.id === 'missing-body-target') {
                assert.equal(resolveRefs(events).meta?.errors?.[0]?.code, 'RESOLVE_MISSING_TARGET');
            }
        });
    }
}

test('strict mode identifies the structural header without an explicit source plane', () => {
    const parsed = parse(tokenize('aeon:mode = "strict"\nbody:number = 4').tokens);
    assert.ok(parsed.document);
    const { events } = emitEvents(resolvePaths(parsed.document, { indexedPaths: true }));
    const eventsWithoutPlane = events.map(({ sourcePlane: _sourcePlane, ...event }) => event);
    assert.deepEqual(enforceMode(eventsWithoutPlane, parsed.document.header).errors, []);
});
