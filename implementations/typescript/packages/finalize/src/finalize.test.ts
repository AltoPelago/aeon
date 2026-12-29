import { describe, it } from 'node:test';
import assert from 'node:assert';
import { finalizeMap, mapSubtree } from './finalize.js';
import { tokenize } from '@altopelago/aeon-lexer';
import { parse } from '@altopelago/aeon-parser';
import { resolvePaths, emitEvents } from '@altopelago/aeon-aes';

function compileToEvents(input: string) {
    const tokens = tokenize(input).tokens;
    const ast = parse(tokens, { maxAttributeDepth: 8 });
    if (!ast.document) throw new Error('Parse failed');
    const resolved = resolvePaths(ast.document, { indexedPaths: true });
    const emitted = emitEvents(resolved, { recovery: true });
    return emitted.events;
}

function compileHeader(input: string) {
    const tokens = tokenize(input).tokens;
    const ast = parse(tokens);
    if (!ast.document?.header) throw new Error('Header parse failed');
    return {
        fields: ast.document.header.fields,
        span: ast.document.header.span,
        form: ast.document.header.form,
    };
}

describe('Finalization (Map)', () => {
    it('builds a deterministic path map', () => {
        const events = compileToEvents('a = 1\nb = "x"');
        const result = finalizeMap(events);
        assert.strictEqual(result.document.entries.size, 2);
        assert.ok(result.document.entries.has('$.a'));
        assert.ok(result.document.entries.has('$.b'));
    });

    it('preserves structural identities on entries and nested annotations', () => {
        const events = compileToEvents(String.raw`value\ROOT\@{source\META\@{detail\DETAIL\ = "nested"}:string = "user"} = 1`);
        const result = finalizeMap(events);
        const entry = result.document.entries.get('$.value');

        assert.strictEqual(entry?.structuralId, 'ROOT');
        assert.strictEqual(result.document.entries.get('$.value.@.source')?.structuralId, 'META');
        assert.strictEqual(result.document.entries.get('$.value.@.source')?.datatype, 'string');
        assert.strictEqual(result.document.entries.get('$.value.@.source.@.detail')?.structuralId, 'DETAIL');
    });

    it('unions subtrees once in source order without carrying ancestor values', () => {
        const events = compileToEvents('a={b@{meta={k:number=2}}=[1,2], bob=3}\nx=4');
        const { document, meta } = finalizeMap(events, {
            materialization: 'projected',
            includePaths: ['$.x', '$.a.b[1]', '$.a.b', '$.a.b', '$.a.missing'],
        });
        assert.strictEqual(meta, undefined);
        assert.deepStrictEqual([...document.entries.keys()], [
            '$.a.b', '$.a.b.@.meta', '$.a.b.@.meta.k', '$.a.b[0]', '$.a.b[1]', '$.x',
        ]);
        const b = document.entries.get('$.a.b')!;
        assert.strictEqual(b.datatype, undefined);
        assert.ok(!('annotations' in b));
        assert.ok(!('elements' in b.value));
        assert.ok(!('bindings' in document.entries.get('$.a.b.@.meta')!.value));
        assert.strictEqual(document.entries.get('$.a.b.@.meta.k')?.datatype, 'number');
        assert.strictEqual(document.entries.get('$.a'), undefined);
        assert.deepStrictEqual([...mapSubtree(document, '$.a.b.@.meta')].map(e => e.path),
            ['$.a.b.@.meta', '$.a.b.@.meta.k']);
        assert.deepStrictEqual([...mapSubtree(document, '$.a.bob')], []);
        assert.strictEqual(events[1]!.value.type, 'ListNode');
        assert.ok('elements' in events[1]!.value && events[1]!.value.elements.length === 2);
    });

    it('preserves source indices and keeps node children and attributes independent', () => {
        const events = compileToEvents('a=[0, <n@{x="a"}("b")>]');
        const select = (...includePaths: string[]) =>
            finalizeMap(events, { materialization: 'projected', includePaths }).document.entries;
        assert.deepStrictEqual([...select('$.a[1]').keys()], ['$.a[1]', '$.a[1].@.x', '$.a[1][0]']);
        assert.deepStrictEqual([...select('$.a[1][0]').keys()], ['$.a[1][0]']);
        const node = select('$.a[1]').get('$.a[1]')!.value;
        assert.ok(node.type === 'NodeLiteral' && node.tag === 'n');
        assert.ok(!('children' in node) && !('attributes' in node));
        assert.deepStrictEqual([...select('$')], [...finalizeMap(events).document.entries]);
        assert.strictEqual(select('$.a[5]').size, 0);
        assert.strictEqual(select().size, 0);
    });

    it('checks duplicate occurrences only within the selected map', () => {
        const events = [...compileToEvents('a=1'), ...compileToEvents('a=2\nb=3')];
        const result = finalizeMap(events, { materialization: 'projected', includePaths: ['$.b'] });
        assert.strictEqual(result.meta, undefined);
        assert.deepStrictEqual([...result.document.entries.keys()], ['$.b']);
    });

    it('strict mode records duplicate path errors', () => {
        const events = [
            ...compileToEvents('a = 1'),
            ...compileToEvents('a = 2'),
        ];
        const result = finalizeMap(events, { mode: 'strict' });
        assert.ok(result.meta?.errors && result.meta.errors.length > 0);
    });

    it('loose mode records duplicate path warnings', () => {
        const events = [
            ...compileToEvents('a = 1'),
            ...compileToEvents('a = 2'),
        ];
        const result = finalizeMap(events, { mode: 'loose' });
        assert.ok(result.meta?.warnings && result.meta.warnings.length > 0);
    });

    it('supports scoped header and full map projections', () => {
        const input = 'aeon:mode = "strict"\nname = "AEON"';
        const events = compileToEvents(input);
        const header = compileHeader(input);

        const headerOnly = finalizeMap(events, {
            scope: 'header',
            header,
        });
        assert.deepStrictEqual(Array.from(headerOnly.document.entries.keys()), ['$.mode']);

        const full = finalizeMap(events, {
            scope: 'full',
            header,
        });
        assert.deepStrictEqual(Array.from(full.document.entries.keys()), ['$.header.mode', '$.payload.name']);
    });

    it('keeps header attribute declarations separate from same-key payloads', () => {
        const input = ':extra@{lang:string="en"}:object={n=2}\nextra=1';
        const syntax = { target: 'header-prose' } as const;
        const { document: ast } = parse(tokenize(input, syntax).tokens, syntax);
        assert.ok(ast?.header);
        const header = ast.header;
        const { events } = emitEvents(resolvePaths(ast, { indexedPaths: true }));
        const { document, meta } = finalizeMap(events, { scope: 'full', header });
        assert.strictEqual(meta, undefined);
        assert.deepStrictEqual([...document.entries.keys()], [
            '$.header.extra', '$.header.extra.@.lang', '$.header.extra.n', '$.payload.extra',
        ]);
        assert.strictEqual(document.entries.get('$.header.extra')?.datatype, 'object');
        assert.strictEqual(document.entries.get('$.header.extra.@.lang')?.datatype, 'string');
        assert.deepStrictEqual([...finalizeMap(events, { header }).document.entries.keys()], ['$.extra']);
    });

    it('selects attributes without their owners', () => {
        const events = compileToEvents('title@{lang="en", meta={ keep=2 }} = "Hello"\ncard = { label@{meta={ keep=3, "x.y"=4 }} = "Hi" }\n<pill@{id="main", meta={ keep=5 }}("new")>');

        const topLevel = finalizeMap(events, {
            materialization: 'projected',
            includePaths: ['$.title.@.lang', '$.title.@.meta.keep'],
        });
        assert.deepStrictEqual(Array.from(topLevel.document.entries.keys()), ['$.title.@.lang', '$.title.@.meta.keep']);

        const nested = finalizeMap(events, {
            materialization: 'projected',
            includePaths: ['$.card.label.@.meta.keep', '$.card.label.@.meta.["x.y"]'],
        });
        assert.deepStrictEqual(Array.from(nested.document.entries.keys()), ['$.card.label.@.meta.keep', '$.card.label.@.meta.["x.y"]']);

        const node = finalizeMap(events, {
            materialization: 'projected',
            includePaths: ['$.pill.@.id', '$.pill.@.meta.keep'],
        });
        assert.deepStrictEqual(Array.from(node.document.entries.keys()), ['$.pill.@.id', '$.pill.@.meta.keep']);
    });
});
