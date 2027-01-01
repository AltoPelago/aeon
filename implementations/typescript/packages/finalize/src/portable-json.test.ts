import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tokenize } from '@altopelago/aeon-lexer';
import { parse } from '@altopelago/aeon-parser';
import { emitEvents, projectPortableEvents, resolvePaths, resolveRefs } from '@altopelago/aeon-aes';
import { finalizeJson } from './json.js';
import { finalizePortableJson } from './portable-json.js';

function compileEvents(source: string) {
    const parsed = parse(tokenize(source).tokens, { maxAttributeDepth: 8 });
    assert.ok(parsed.document);
    const emitted = emitEvents(resolvePaths(parsed.document, { indexedPaths: true }));
    assert.deepEqual(emitted.errors, []);
    return emitted.events;
}

describe('portable AES JSON finalization', () => {
    it('projects established prose in both planes without changing ordinary strings', () => {
        const records = [
            { header: '$.x', kind: 'ProseLiteral', value: 'Header' },
            { path: '$.x', kind: 'ProseLiteral', value: 'Hello\n  world' },
            { path: '$.raw', kind: 'StringLiteral', value: '  hello' },
        ];
        assert.deepEqual(finalizePortableJson(records, { projection: 'aeon.document.v1', scope: 'full' }), {
            document: { header: { x: 'Header' }, payload: { x: 'Hello\n  world', raw: '  hello' } },
        });
        assert.equal(finalizePortableJson(records).meta?.errors?.[0]?.code, 'AES_HEADER_REQUIRES_PROJECTION');
    });

    it('rejects unnormalised or over-budget prose before projecting any values', () => {
        const valid = { path: '$.x', kind: 'ProseLiteral', value: 'hello' };
        assert.deepEqual(finalizePortableJson([valid]), { document: { x: 'hello' } });
        const invalid = Object.freeze({ ...valid, path: '$.y', value: '  hello' });
        const rejected = finalizePortableJson([valid, invalid], { mode: 'loose' });
        assert.deepEqual(rejected.document, {});
        assert.equal(rejected.meta?.errors?.[0]?.code, 'AES_INVALID_VALUE');
        assert.equal(rejected.meta?.errors?.[0]?.path, '$.y');
        const limited = finalizePortableJson([valid], { limits: { maxStringCodepoints: 4 } });
        assert.deepEqual(limited.document, {});
        assert.equal(limited.meta?.errors?.[0]?.code, 'AES_LIMIT_EXCEEDED');
    });

    it('preserves validation policy from class getters and non-enumerable options', () => {
        class Policy {
            get maxStringCodepoints() { return 3; }
            get registeredFields() { return ['example.note']; }
        }
        const value = { path: '$.x', kind: 'StringLiteral', value: 'abc' };
        const options = new Policy();
        assert.deepEqual(finalizePortableJson([{ ...value, 'example.note': 'ok' }], options), {
            document: { x: 'abc' },
        });

        const nested = Object.defineProperty({}, 'limits', { value: { maxStringCodepoints: 3 } });
        for (const policy of [options, nested]) {
            const result = finalizePortableJson([{ ...value, value: 'abcd' }], policy);
            assert.deepEqual(result.document, {});
            assert.equal(result.meta?.errors?.[0]?.code, 'AES_LIMIT_EXCEEDED');
        }
    });

    it('uses the selected vocabulary even when the stream contains no prose', () => {
        const records = [{ path: '$.x', kind: 'NumberLiteral', value: '1.00' }];
        assert.equal(finalizePortableJson(records).meta?.errors?.[0]?.code, 'AES_INVALID_VALUE');
        assert.deepEqual(finalizePortableJson(records, { target: 'legacy' }), { document: { x: 1 } });
    });

    it('materializes flat containers and clone references without a parser AST', () => {
        const result = finalizePortableJson([
            { path: '$.base', kind: 'ObjectNode' },
            { path: '$.base.name', kind: 'StringLiteral', value: 'AEON' },
            { path: '$.base.values', kind: 'ListNode' },
            { path: '$.base.values[0]', kind: 'NumberLiteral', value: '2' },
            { path: '$.base.values[1]', kind: 'NumberLiteral', value: '3' },
            { path: '$.copy', kind: 'CloneReference', value: '$.base' },
        ]);

        assert.deepEqual(result.document, {
            base: { name: 'AEON', values: [2, 3] },
            copy: { name: 'AEON', values: [2, 3] },
        });
        assert.equal(result.meta?.errors?.length ?? 0, 0);
    });

    it('matches the legacy JSON result for a rich AEON-origin stream', () => {
        const events = compileEvents(String.raw`config\ROOT\@{scope\META\ = "test"} = {
  title:string = "Demo"
  values:list<int> = [2, 3, 4]
  <tag\CARD\@{role = "button"}:node(\CHILD\@{lang = "en"}:string = "hello", true)>
}
copy = ~config.values
pointer = ~>config.title`);
        const legacy = finalizeJson(events, { mode: 'loose' });
        const portable = finalizePortableJson(projectPortableEvents(events), { mode: 'loose' });

        assert.deepEqual(portable.document, legacy.document);
        assert.deepEqual(
            portable.meta?.warnings?.map(({ code, path }) => ({ code, path })),
            legacy.meta?.warnings?.map(({ code, path }) => ({ code, path })),
        );
    });

    it('retains nested indexed metadata including through clones and enforces their weight', () => {
        const events = compileEvents('rows = [[@{x=1} = 2], <tag@{id=2}(@{x=1} = 3)>]\ncopy=~rows');
        const records = projectPortableEvents(events);
        const metadata = { '@items': {
            '0': { '@items': { '0': { x: 1 } } },
            '1': { '@items': { '0': { x: 1 } } },
        } };
        const result = finalizePortableJson(records, { maxMaterializedWeight: 8 });
        assert.deepEqual(result.meta?.errors ?? [], []);
        assert.deepEqual(result.document['@'], { rows: metadata, copy: metadata });
        assert.deepEqual(result.document, finalizeJson(events).document);
        const limited = finalizePortableJson(records, { maxMaterializedWeight: 7 });
        assert.equal(limited.meta?.errors?.[0]?.code, 'FINALIZE_REFERENCE_BUDGET_EXCEEDED');
        assert.equal(limited.document.copy, '~rows');
    });

    it('places receiver attributes on named and indexed cloned nodes, charging nested references once', () => {
        const events = compileEvents('label="copy"\n<pill@{id="source"}("Go")>\ncopy@{id=~label}=~pill\nrows=[@{id="item"}=~pill]');
        const records = projectPortableEvents(events);
        const complete = finalizePortableJson(records, { maxMaterializedWeight: 5 });
        assert.equal(complete.meta, undefined);
        assert.deepEqual(complete.document, {
            label: 'copy',
            pill: { $node: 'pill', '@': { id: 'source' }, $children: ['Go'] },
            copy: { $node: 'pill', '@': { id: 'copy' }, $children: ['Go'] },
            rows: [{ $node: 'pill', '@': { id: 'item' }, $children: ['Go'] }],
        });
        assert.deepEqual(complete.document, finalizeJson(events, { maxMaterializedWeight: 5 }).document);
        const limited = finalizePortableJson(records, { maxMaterializedWeight: 4 });
        assert.equal(limited.meta?.errors?.[0]?.path, '$.rows[0]');
    });

    it('reserves receiver payloads before independently expanding receiver attributes', () => {
        for (const [source, path, expected] of [
            ['a={x=1}\nb@{q=~a}=~a', '$.b.@.q', { a: { x: 1 }, b: { x: 1 }, '@': { b: { q: '~a' } } }],
            ['x="one"\n<pill@{id="src"}("Go")>\nb@{id=~x}=~pill', '$.b.@.id', {
                x: 'one', pill: { $node: 'pill', '@': { id: 'src' }, $children: ['Go'] },
                b: { $node: 'pill', '@': { id: '~x' }, $children: ['Go'] },
            }],
            ['a={x=1}\nb=[@{q=~a}=~a]', '$.b[0].@.q', {
                a: { x: 1 }, b: [{ x: 1 }], '@': { b: { '@items': { 0: { q: '~a' } } } },
            }],
            ['a={x=1}\nb={v@{q=~a}=~a}', '$.b.v.@.q', {
                a: { x: 1 }, b: { v: { x: 1 }, '@': { v: { q: '~a' } } },
            }],
            ['x=1\n<badge@{id="src"}("a")>\nb@{v@{id=~x}=~badge}=1', '$.b.@.v.@.id', {
                x: 1, badge: { $node: 'badge', '@': { id: 'src' }, $children: ['a'] }, b: 1,
                '@': { b: { v: { $node: 'badge', '@': { id: '~x' }, $children: ['a'] } } },
            }],
            ['x=1\n<b@{z=~x,a=~x}(~x)>', '$.b[0]', {
                x: 1, b: { $node: 'b', '@': { z: 1, a: 1 }, $children: ['~x'] },
            }],
        ] as const) {
            const events = compileEvents(source);
            const options = { maxMaterializedWeight: 2, maxAttributeDepth: 2 };
            for (const result of [finalizeJson(events, options), finalizePortableJson(projectPortableEvents(events), options)]) {
                assert.deepEqual(result.document, expected);
                assert.deepEqual(result.meta?.errors?.map(e => [e.code, e.path]), [
                    ['FINALIZE_REFERENCE_BUDGET_EXCEEDED', path],
                ]);
            }
            const eager = resolveRefs(events, options);
            assert.deepEqual(eager.meta?.errors?.map(e => [e.code, e.path]), [
                ['FINALIZE_REFERENCE_BUDGET_EXCEEDED', path],
            ]);
        }
    });

    it('charges once per final occurrence and destination across transitive copies', () => {
        const events = compileEvents('a=1\nb=[~a,~a]\nc=[~b,~b]');
        for (const maxMaterializedWeight of [7, 8]) {
            const native = finalizeJson(events, { maxMaterializedWeight });
            const portable = finalizePortableJson(projectPortableEvents(events), { maxMaterializedWeight });
            assert.deepEqual(portable.document, native.document);
            assert.equal(portable.meta?.errors?.[0]?.path, maxMaterializedWeight === 7 ? '$.c[1]' : undefined);
        }
    });

    it('applies clone depth and materialized-weight limits', () => {
        const records = [
            { path: '$.base', kind: 'ObjectNode' },
            { path: '$.base.a', kind: 'NumberLiteral', value: '1' },
            { path: '$.base.b', kind: 'NumberLiteral', value: '2' },
            { path: '$.copy1', kind: 'CloneReference', value: '$.base' },
            { path: '$.copy2', kind: 'CloneReference', value: '$.copy1' },
        ] as const;
        const depth = finalizePortableJson(records, { maxReferenceDepth: 1 });
        const weight = finalizePortableJson(records, { maxMaterializedWeight: 3 });

        assert.ok(depth.meta?.errors?.some((diagnostic) => diagnostic.code === 'FINALIZE_REFERENCE_DEPTH_EXCEEDED'));
        assert.ok(weight.meta?.errors?.some((diagnostic) => diagnostic.code === 'FINALIZE_REFERENCE_BUDGET_EXCEEDED'));
    });

    it('counts the intrinsic tag when measuring an empty node clone', () => {
        const result = finalizePortableJson([
            { path: '$.value', kind: 'NodeLiteral', tag: 'value' },
            { path: '$.copy', kind: 'CloneReference', value: '$.value' },
        ], { maxMaterializedWeight: 0 });
        assert.ok(result.meta?.errors?.some(diagnostic => diagnostic.code === 'FINALIZE_REFERENCE_BUDGET_EXCEEDED'));
    });

    it('rejects the former portable NodeHead representation', () => {
        const result = finalizePortableJson([
            { path: '$.value', kind: 'NodeLiteral', tag: 'value' },
            { path: '$.value[0]', kind: 'NodeHead', value: 'first' },
        ]);
        assert.deepEqual(result.document, {});
        assert.ok(result.meta?.errors?.some(diagnostic => diagnostic.code === 'AES_UNKNOWN_KIND'));
    });

    it('rejects sparse indexes without allocating up to an attacker-controlled index', () => {
        const result = finalizePortableJson([
            { path: '$.values', kind: 'ListNode' },
            { path: '$.values[999999999999999999999999]', kind: 'StringLiteral', value: 'far away' },
        ]);

        assert.deepEqual(result.document, { values: [] });
        assert.ok(result.meta?.errors?.some((diagnostic) => diagnostic.code === 'FINALIZE_NON_CONTIGUOUS_INDEX'));
    });
});
