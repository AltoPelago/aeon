import { describe, it } from 'node:test';
import assert from 'node:assert';
import { finalizeJson, finalizeLinkedJson } from './json.js';
import { tokenize } from '@altopelago/aeon-lexer';
import { parse } from '@altopelago/aeon-parser';
import { resolvePaths, emitEvents, resolveRefs } from '@altopelago/aeon-aes';

function compileToEvents(input: string, _legacySyntaxFlag: boolean = false, maxAttributeDepth: number = 1) {
    const lexed = tokenize(input);
    assert.deepStrictEqual(lexed.errors, []);

    const ast = parse(lexed.tokens, { maxAttributeDepth });
    assert.deepStrictEqual(ast.errors, []);
    if (!ast.document) throw new Error('Parse failed');
    const resolved = resolvePaths(ast.document, { indexedPaths: true });
    assert.deepStrictEqual(resolved.errors, []);
    const emitted = emitEvents(resolved, { recovery: true });
    assert.deepStrictEqual(emitted.errors, []);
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


it('retains JSON diagnostics for duplicate nested assignments without materializing a map', () => {
    const events = compileToEvents('a={n=1}');
    const duplicated = [...events, events[1]!];
    assert.deepStrictEqual(finalizeJson(duplicated).meta?.errors?.map(e => e.path), ['$.a.n']);
    assert.deepStrictEqual(finalizeJson(duplicated, { mode: 'loose' }).meta?.warnings?.map(e => e.path), ['$.a.n']);
});

describe('Tagged node JSON finalization', () => {
    it('links pointers from and to direct node children', () => {
        const events = compileToEvents('source = "first"\n<tag(~>source)>\nreceiver = ~>tag[0]');
        const result = finalizeLinkedJson(events);
        assert.deepEqual(result.meta?.errors ?? [], []);
        assert.equal(result.document.receiver, 'first');
        result.document.receiver = 'updated';
        assert.equal(result.document.source, 'updated');
        assert.deepEqual(result.document.tag, { $node: 'tag', $children: ['updated'] });
    });

    it('uses authored indices when linking projected node children', () => {
        const source = '<tag("first", "second")>\nkept = ~>tag[1]\nexcluded = ~>tag[0]';
        const result = finalizeLinkedJson(compileToEvents(source), {
            materialization: 'projected', includePaths: ['$.tag[1]', '$.kept', '$.excluded'],
        });
        assert.equal(result.document.kept, 'second');
        assert.deepEqual(result.meta?.errors?.map(error => [error.code, error.path]), [
            ['POINTER_TARGET_NOT_MATERIALIZED', '$.excluded'],
        ]);
        result.document.kept = 'updated';
        assert.deepEqual(result.document.tag, { $children: ['updated'] });
        assert.equal(result.document.excluded, '~>tag[0]');
    });

    it('preserves indexed child annotations on nodes in attributes', () => {
        const events = compileToEvents('host@{<tag(@{x=1} = 2)>} = 0');
        const result = finalizeJson(events);
        assert.deepEqual(result.document, {
            host: 0, '@': { host: { tag: { $node: 'tag', $children: [2] },
                '@': { tag: { '@items': { '0': { x: 1 } } } } } },
        });
    });

    it('includes indexed child annotations when the attribute owner is also a node', () => {
        const result = finalizeJson(compileToEvents('<outer@{<tag(@{x=1} = 2)>}>'));
        assert.deepEqual(result.document, {
            outer: { $node: 'outer', '@': {
                tag: { $node: 'tag', $children: [2] }, '@': { tag: { '@items': { '0': { x: 1 } } } },
            }, $children: [] },
        });
    });

    it('preserves receiver annotations when a clone resolves to a node', () => {
        const events = compileToEvents('<target(1)>\n<host@{b@{flag:n=2}:node=~target}>', false, 2);
        const resolved = resolveRefs(events);
        const receiver = resolved.aes.find(event => event.key === 'host')?.annotations?.get('b');
        assert.equal(receiver?.datatype, 'node');
        assert.equal(receiver?.annotations?.get('flag')?.datatype, 'n');
        const ordinary = compileToEvents('<target(1)>\nhost@{b@{flag:n=2}:node=~target}:n=0', false, 2);
        assert.deepEqual(finalizeJson(resolveRefs(ordinary).aes).document, finalizeJson(ordinary).document);
    });

    it('omits the target binding attributes and places receiver metadata inline after resolution', () => {
        const events = compileToEvents('<pill@{id="primary"}("Go")>\ncopy@{id="secondary"}=~pill\nplain=~pill');
        for (const aes of [events, resolveRefs(events).aes]) {
            assert.deepEqual(finalizeJson(aes, { maxMaterializedWeight: 4 }).document, {
                pill: { $node: 'pill', '@': { id: 'primary' }, $children: ['Go'] },
                copy: { $node: 'pill', '@': { id: 'secondary' }, $children: ['Go'] },
                plain: { $node: 'pill', $children: ['Go'] },
            });
            assert.deepEqual(finalizeJson(aes, { materialization: 'projected', maxMaterializedWeight: 0,
                includePaths: ['$.copy.@.id', '$.plain.@.id'] }), { document: { copy: { '@': { id: 'secondary' } } } });
        }
    });

    it('charges only emitted owners when selecting nested attributes', () => {
        const events = compileToEvents('product={weight@{measure@{verified=true}={unit="kg", precision=2}}=3}\ncopy=~product', false, 2);
        for (const [path, weight] of [['$.copy.weight.@.measure', 5], ['$.copy.weight.@.measure.@.verified', 2]] as const) {
            const selection = { materialization: 'projected', includePaths: [path, path] } as const;
            const limited = finalizeJson(events, { ...selection, maxMaterializedWeight: weight - 1 });
            assert.equal(limited.document.copy, '~product');
            assert.equal(limited.meta?.errors?.[0]?.path, '$.copy');
            assert.equal(finalizeJson(events, { ...selection, maxMaterializedWeight: weight }).meta, undefined);
        }
    });

    it('does not spend rejected reservations or charge omitted indexed owners', () => {
        const events = compileToEvents('items=[1,@{unit="kg"}=3]\nbig=~items\nsmall=~items');
        const result = finalizeJson(events, { materialization: 'projected', maxMaterializedWeight: 1,
            includePaths: ['$.big', '$.small[1].@.unit'] });
        assert.deepEqual(result.meta?.errors?.map(e => [e.code, e.path]), [
            ['FINALIZE_REFERENCE_BUDGET_EXCEEDED', '$.big'],
        ]);
        assert.deepEqual(result.document, { big: '~items', '@': { small: { '@sourceItems': { 1: { unit: 'kg' } } } } });
    });

    it('charges the materialized children of a projected node clone', () => {
        const events = compileToEvents('<big(1,2,3)>\ncopy:node=~big');
        const result = finalizeJson(events, {
            materialization: 'projected', includePaths: ['$.copy[0]'], maxMaterializedWeight: 2,
        });
        assert.deepEqual(result.meta?.errors ?? [], []);
        assert.deepEqual(result.document, { copy: { $children: [1] } });
        assert.ok(finalizeJson(events, { maxMaterializedWeight: 2 }).meta?.errors?.some(
            error => error.code === 'FINALIZE_REFERENCE_BUDGET_EXCEEDED'));
    });
});


describe('Projected JSON selections', () => {
    function project(source: string, ...includePaths: string[]) {
        const result = finalizeJson(compileToEvents(source), { materialization: 'projected', includePaths });
        assert.deepStrictEqual(result.meta?.errors ?? [], []);
        return result.document;
    }

    it('keeps complete selected subtrees and only necessary implicit ancestors', () => {
        const source = '<pill@{id="main",class="hero"}("new","sale")>';
        assert.deepStrictEqual(project(source, '$.pill.@.id'), { pill: { '@': { id: 'main' } } });
        assert.deepStrictEqual(project(source, '$.pill[1]'), { pill: { $children: ['sale'] } });
        assert.deepStrictEqual(project(source, '$.pill[1]', '$.pill'), {
            pill: { $node: 'pill', '@': { id: 'main', class: 'hero' }, $children: ['new', 'sale'] },
        });
        assert.deepStrictEqual(project('box={label@{lang="en"}="hi"}', '$.box.label.@.lang'), {
            box: { '@': { label: { lang: 'en' } } },
        });
        assert.deepStrictEqual(project('box={list=[1,2]}', '$.box.list[99]'), {});
    });

    it('matches whole-document materialization when selecting the root', () => {
        const source = 'rows = [0, [1, @{x=3}=2]]\n<pill@{id="main"}("sale")>\ncopy=~rows';
        assert.deepStrictEqual(project(source, '$', '$.rows[1]'), finalizeJson(compileToEvents(source)).document);
    });

    it('compacts in source order and treats repeated or overlapping selections as one', () => {
        const items = '"S", @{stock=2} = "M", "L", @{stock=4} = "XL"';
        for (const source of [`sizes = [${items}]`, `sizes = (${items})`, `<sizes(${items})>`]) {
            const values = source.startsWith('<') ? { $children: ['M', 'XL'] } : ['M', 'XL'];
            assert.deepStrictEqual(project(source, '$.sizes[3]', '$.sizes[1]', '$.sizes[3]', '$.sizes[1].@.stock'), {
                sizes: values, '@': { sizes: { '@items': { '0': { stock: 2 }, '1': { stock: 4 } } } },
            });
            assert.deepStrictEqual(project(source, '$.sizes[1].@.stock'), {
                '@': { sizes: { '@sourceItems': { '1': { stock: 2 } } } },
            });
            assert.deepStrictEqual(project(source, '$.sizes[1].@.stock', '$.sizes[3]'), {
                sizes: source.startsWith('<') ? { $children: ['XL'] } : ['XL'],
                '@': { sizes: { '@items': { '0': { stock: 4 } }, '@sourceItems': { '1': { stock: 2 } } } },
            });
        }
    });

    it('distinguishes nested omitted owners from emitted items, including literal nulls', () => {
        const source = 'rows = [0, [1, @{x=2}=!none], [2, @{x=3}=!none]]';
        assert.deepStrictEqual(project(source, '$.rows[2][1]', '$.rows[1][1].@.x'), {
            rows: [[null]],
            '@': { rows: {
                '@sourceItems': { '1': { '@sourceItems': { '1': { x: 2 } } } },
                '@items': { '0': { '@items': { '0': { x: 3 } } } },
            } },
        });
    });

    it('keeps an indexed node head inline only when its owner is emitted', () => {
        const source = 'rows = [0, <pill@{id="main"}("sale")>]';
        assert.deepStrictEqual(project(source, '$.rows[1].@.id'), {
            '@': { rows: { '@sourceItems': { '1': { id: 'main' } } } },
        });
        assert.deepStrictEqual(project(source, '$.rows[1].@.id', '$.rows[1][0]'), {
            rows: [{ '@': { id: 'main' }, $children: ['sale'] }],
        });
    });

    it('links compacted values using authored indices even when another item contributes only metadata', () => {
        const events = compileToEvents('sizes = [@{x=1}=1, 2]\nkept=~>sizes[1]\nexcluded=~>sizes[0]');
        const result = finalizeLinkedJson(events, {
            materialization: 'projected', includePaths: ['$.sizes[0].@.x', '$.sizes[1]', '$.kept', '$.excluded'],
        });
        assert.deepStrictEqual(result.meta?.errors?.map(error => [error.code, error.path]), [
            ['POINTER_TARGET_NOT_MATERIALIZED', '$.excluded'],
        ]);
        assert.equal(result.document.kept, 2);
        result.document.kept = 3;
        assert.deepStrictEqual(result.document.sizes, [3]);
    });
});


describe('Finalization (JSON)', { concurrency: false }, () => {
    it('builds JSON output from top-level bindings', () => {
        const events = compileToEvents(
            [
                'name = "AEON"',
                'count = 3',
                'config = {',
                '  host = "localhost"',
                '  port:int32 = 5432',
                '}',
                'flags = [true, false]',
            ].join('\n')
        );
        const result = finalizeJson(events);
        assert.deepStrictEqual(result.document, {
            name: 'AEON',
            count: 3,
            config: {
                host: 'localhost',
                port: 5432,
            },
            flags: [true, false],
        });
    });

    it('records reference diagnostics and preserves tokens', () => {
        const events = compileToEvents('a = 1\nb = ~>a');
        const result = finalizeJson(events, { mode: 'strict' });
        assert.ok(result.meta?.errors && result.meta.errors.length > 0);
        assert.ok(result.meta?.errors?.some((error) => error.code === 'FINALIZE_UNRESOLVED_REFERENCE'));
        assert.strictEqual(result.document.b, '~>a');
    });

    it('materializes clone references as concrete JSON values', () => {
        const events = compileToEvents('ref_source_num:number = 99\nclone001:number = ~ref_source_num');
        const result = finalizeJson(events, { mode: 'strict' });

        assert.equal(result.meta?.errors?.length ?? 0, 0);
        assert.strictEqual(result.document.ref_source_num, 99);
        assert.strictEqual(result.document.clone001, 99);
    });

    it('materializes clone references to quoted top-level keys', () => {
        const events = compileToEvents([
            '"aeon:foo" = 1',
            'copy1 = ~["aeon:foo"]',
            '"a-b" = 2',
            'copy2 = ~["a-b"]',
        ].join('\n'));
        const result = finalizeJson(events, { mode: 'strict' });

        assert.equal(result.meta?.errors?.length ?? 0, 0);
        assert.strictEqual(result.document['aeon:foo'], 1);
        assert.strictEqual(result.document.copy1, 1);
        assert.strictEqual(result.document['a-b'], 2);
        assert.strictEqual(result.document.copy2, 2);
    });

    it('enforces maxMaterializedWeight for repeated clone expansion', () => {
        const events = compileToEvents([
            'big = { a = 1, b = 2, c = 3 }',
            'copy1 = ~big',
            'copy2 = ~big',
        ].join('\n'));
        const result = finalizeJson(events, { mode: 'strict', maxMaterializedWeight: 4 });

        assert.deepStrictEqual(result.document.big, { a: 1, b: 2, c: 3 });
        assert.deepStrictEqual(result.document.copy1, { a: 1, b: 2, c: 3 });
        assert.strictEqual(result.document.copy2, '~big');
        assert.ok(result.meta?.errors?.some((error) => error.code === 'FINALIZE_REFERENCE_BUDGET_EXCEEDED'));
    });

    it('enforces maxMaterializedWeight for transitive clone chains', () => {
        const events = compileToEvents([
            'base = { a = 1, b = 2 }',
            'copy1 = ~base',
            'copy2 = ~copy1',
        ].join('\n'));
        const result = finalizeJson(events, { mode: 'strict', maxMaterializedWeight: 3 });

        assert.deepStrictEqual(result.document.base, { a: 1, b: 2 });
        assert.deepStrictEqual(result.document.copy1, { a: 1, b: 2 });
        assert.strictEqual(result.document.copy2, '~copy1');
        assert.ok(result.meta?.errors?.some((error) => error.code === 'FINALIZE_REFERENCE_BUDGET_EXCEEDED'));
    });

    it('enforces maxReferenceDepth for transitive clone chains', () => {
        const events = compileToEvents([
            'base = { a = 1, b = 2 }',
            'copy1 = ~base',
            'copy2 = ~copy1',
        ].join('\n'));
        const result = finalizeJson(events, { mode: 'strict', maxReferenceDepth: 1 });

        assert.deepStrictEqual(result.document.base, { a: 1, b: 2 });
        assert.deepStrictEqual(result.document.copy1, { a: 1, b: 2 });
        assert.strictEqual(result.document.copy2, '~base');
        assert.ok(result.meta?.errors?.some((error) => error.code === 'FINALIZE_REFERENCE_DEPTH_EXCEEDED'));
    });

    it('links pointer references as live aliases in linked JSON output', () => {
        const events = compileToEvents('a = 2\nb = ~>a');
        const result = finalizeLinkedJson(events, { mode: 'strict' });

        assert.equal(result.meta?.errors?.length ?? 0, 0);
        assert.strictEqual(result.document.a, 2);
        assert.strictEqual(result.document.b, 2);

        result.document.a = 5;
        assert.strictEqual(result.document.b, 5);

        result.document.b = 9;
        assert.strictEqual(result.document.a, 9);
    });

    it('links nested pointer references inside objects and arrays', () => {
        const events = compileToEvents('base = { count = 1 }\nitems = [~>base.count]');
        const result = finalizeLinkedJson(events, { mode: 'strict' });

        assert.equal(result.meta?.errors?.length ?? 0, 0);
        assert.deepStrictEqual(result.document.base, { count: 1 });
        assert.ok(Array.isArray(result.document.items));
        assert.strictEqual(result.document.items[0], 1);

        result.document.base.count = 7;
        assert.strictEqual(result.document.items[0], 7);

        result.document.items[0] = 11;
        assert.strictEqual(result.document.base.count, 11);
    });

    it('emits top-level attribute projection under @', () => {
        const events = compileToEvents('title@{lang="en"} = "Hello"');
        const result = finalizeJson(events, { mode: 'strict' });
        assert.deepStrictEqual(result.document, {
            title: 'Hello',
            '@': {
                title: {
                    lang: 'en',
                },
            },
        });
    });

    it('localizes nested object attributes under @', () => {
        const events = compileToEvents('a@{b=1} = { c@{d=3} = 2 }');
        const result = finalizeJson(events, { mode: 'strict' });
        assert.deepStrictEqual(result.document, {
            a: {
                c: 2,
                '@': {
                    c: {
                        d: 3,
                    },
                },
            },
            '@': {
                a: {
                    b: 1,
                },
            },
        });
    });

    it('projects indexed child attributes under @items for lists', () => {
        const events = compileToEvents('width@{x:string="cm"}:list = [@{unit:string="cm"} = 3]');
        const result = finalizeJson(events, { mode: 'strict' });
        assert.deepStrictEqual(result.document, {
            width: [3],
            '@': {
                width: {
                    x: 'cm',
                    '@items': {
                        '0': {
                            unit: 'cm',
                        },
                    },
                },
            },
        });
    });

    it('projects indexed child attributes under @items for node children', () => {
        const events = compileToEvents('<page:node(@{role:string="title"} = "Hello")>');
        const result = finalizeJson(events, { mode: 'strict' });
        assert.deepStrictEqual(result.document, {
            page: {
                $node: 'page',
                $children: ['Hello'],
            },
            '@': {
                page: {
                    '@items': {
                        '0': {
                            role: 'title',
                        },
                    },
                },
            },
        });
    });

    it('preserves recursively nested attribute heads under @ projection', () => {
        const events = compileToEvents([
            'a@{',
            '  b@{',
            '    c@{',
            '      d = 4',
            '    } = 3',
            '  } = 2',
            '} = 1',
        ].join('\n'), false, 8);
        const result = finalizeJson(events, { mode: 'strict' });

        assert.deepStrictEqual(result.document, {
            a: 1,
            '@': {
                a: {
                    b: 2,
                    '@': {
                        b: {
                            c: 3,
                            '@': {
                                c: {
                                    d: 4,
                                },
                            },
                        },
                    },
                },
            },
        });
    });

    it('uses @ and $children for node JSON projection', () => {
        const events = compileToEvents('<div@{id="main"}("hello")>');
        const result = finalizeJson(events, { mode: 'strict' });
        assert.deepStrictEqual(result.document, {
            div: {
                $node: 'div',
                '@': {
                    id: 'main',
                },
                $children: ['hello'],
            },
        });
    });

    it('errors on reserved JSON projection keys', () => {
        const events = compileToEvents('"@" = 1');
        const result = finalizeJson(events, { mode: 'loose' });
        assert.ok(result.meta?.errors && result.meta.errors.length > 0);
        assert.equal(result.meta?.errors?.[0]?.message, 'Reserved key: @');
        assert.deepStrictEqual(result.document, {});
    });

    it('errors on reserved node projection keys in JSON output', () => {
        const events = compileToEvents('"$node" = 1\n"$children" = 2');
        const result = finalizeJson(events, { mode: 'strict' });
        assert.ok(result.meta?.errors && result.meta.errors.length >= 2);
        assert.equal(result.meta?.errors?.[0]?.message, 'Reserved key: $node');
        assert.deepStrictEqual(result.document, {});
    });

    it('warns on unsafe numeric range in loose mode', () => {
        const events = compileToEvents('big = 9007199254740993');
        const result = finalizeJson(events, { mode: 'loose' });
        assert.ok(result.meta?.warnings && result.meta.warnings.length > 0);
        assert.strictEqual(result.document.big, '9007199254740993');
    });

    it('materializes toggle literal as JSON boolean', () => {
        const events = compileToEvents('debug = yes');
        const result = finalizeJson(events, { mode: 'loose' });
        assert.strictEqual(result.document.debug, true);
    });

    it('materializes time literal as JSON string', () => {
        const events = compileToEvents('opens = 09:30:00+02:40');
        const result = finalizeJson(events, { mode: 'loose' });
        assert.strictEqual(result.document.opens, '09:30:00+02:40');
    });

    it('reports infinity as outside strict JSON profile', () => {
        const events = compileToEvents('limit:infinity = Infinity');
        const result = finalizeJson(events, { mode: 'strict' });

        assert.strictEqual(result.document.limit, 'Infinity');
        assert.ok(result.meta?.errors && result.meta.errors.length > 0);
        assert.strictEqual(result.meta?.errors?.[0]?.message, 'Infinity literal is not representable in the strict JSON profile: Infinity');
    });

    it('reports nan as outside strict JSON profile', () => {
        const events = compileToEvents('limit:nan = NaN');
        const result = finalizeJson(events, { mode: 'strict' });

        assert.strictEqual(result.document.limit, 'NaN');
        assert.ok(result.meta?.errors && result.meta.errors.length > 0);
        assert.strictEqual(result.meta?.errors?.[0]?.message, 'NaN literal is not representable in the strict JSON profile: NaN');
    });

    it('materializes !none as JSON null', () => {
        const events = compileToEvents('limit:null = !none');
        const result = finalizeJson(events, { mode: 'strict' });

        assert.strictEqual(result.document.limit, null);
        assert.deepStrictEqual(result.meta?.errors ?? [], []);
    });

    it('reports non-none null literals as outside strict JSON profile', () => {
        const events = compileToEvents('limit:null = !"postponed"');
        const result = finalizeJson(events, { mode: 'strict' });

        assert.strictEqual(result.document.limit, '!"postponed"');
        assert.ok(result.meta?.errors && result.meta.errors.length > 0);
        assert.strictEqual(result.meta?.errors?.[0]?.code, 'FINALIZE_JSON_PROFILE_NULL');
    });

    it('preserves hex case while stripping underscore separators', () => {
        const events = compileToEvents('color:hex = #Ff_00_Aa');
        const result = finalizeJson(events, { mode: 'strict' });

        assert.strictEqual(result.document.color, 'Ff00Aa');
    });

    it('strips underscore separators from finalized radix strings', () => {
        const events = compileToEvents('mask = %101_0101');
        const result = finalizeJson(events, { mode: 'strict' });
        assert.strictEqual(result.document.mask, '1010101');
    });

    it('materializes SANSA address literals as canonical strings', () => {
        const events = compileToEvents([
            'test:sansa = $.inventory.items[2].sku',
            'name:sansa = ?.name',
            'csv:sansa = $.inventory:csv[","]',
            'match:sansa = $.items.*#text%stringLiteral.("item?*")',
        ].join('\n'));
        const result = finalizeJson(events, { mode: 'strict' });

        assert.strictEqual(result.document.test, '$.inventory.items[2].sku');
        assert.strictEqual(result.document.name, '?.name');
        assert.strictEqual(result.document.csv, '$.inventory:csv[","]');
        assert.strictEqual(result.document.match, '$.items.*#text%stringLiteral.("item?*")');
        assert.deepStrictEqual(result.meta?.errors ?? [], []);
    });

    it('reports radix digits that exceed the declared radix during finalization', () => {
        const events = compileToEvents('mask:radix[10] = %1A');
        const result = finalizeJson(events, { mode: 'strict' });

        assert.strictEqual(result.document.mask, '1A');
        assert.ok((result.meta?.errors?.length ?? 0) > 0);
        assert.match(result.meta?.errors?.[0]?.message ?? '', /declared radix 10/);
    });

    it('reports radix digits that exceed the decimal alias radix during finalization', () => {
        const events = compileToEvents('mask:decimal = %1A');
        const result = finalizeJson(events, { mode: 'strict' });

        assert.strictEqual(result.document.mask, '1A');
        assert.ok((result.meta?.errors?.length ?? 0) > 0);
        assert.match(result.meta?.errors?.[0]?.message ?? '', /declared radix 10/);
    });

    it('keeps declared radix validation working in full-scope nested payload output', () => {
        const events = compileToEvents('config = { mask:radix[10] = %1A }');
        const result = finalizeJson(events, { mode: 'strict', scope: 'full' });

        assert.deepStrictEqual(result.document, {
            header: {},
            payload: {
                config: {
                    mask: '1A',
                },
            },
        });
        assert.ok((result.meta?.errors?.length ?? 0) > 0);
        assert.match(result.meta?.errors?.[0]?.message ?? '', /declared radix 10/);
    });

    it('projects only whitelisted top-level and nested paths', () => {
        const events = compileToEvents('app = { name = "demo", port = 8080 }\nother = "ignore"');
        const result = finalizeJson(events, {
            mode: 'strict',
            materialization: 'projected',
            includePaths: ['$.app.name'],
        });

        assert.deepStrictEqual(result.document, {
            app: {
                name: 'demo',
            },
        });
    });

    it('projects quoted attribute paths without leaking siblings', () => {
        const events = compileToEvents('title@{"x.y"="en", tone="warm"} = "Hello"');
        const result = finalizeJson(events, {
            mode: 'strict',
            materialization: 'projected',
            includePaths: ['$.title.@.["x.y"]'],
        });

        assert.deepStrictEqual(result.document, {
            '@': {
                title: {
                    'x.y': 'en',
                },
            },
        });
    });

    it('preserves indexed unresolved reference token format in core v1', () => {
        const events = compileToEvents('items = [10, 20]\nsecond = ~>items[1]', true);
        const result = finalizeJson(events, { mode: 'strict' });

        assert.ok(result.meta?.errors && result.meta.errors.length > 0);
        assert.ok(result.meta?.errors?.some((error) => error.code === 'FINALIZE_UNRESOLVED_REFERENCE'));
        assert.strictEqual(result.document.second, '~>items[1]');
    });

    it('supports header-only and full finalization scopes', () => {
        const input = 'aeon:mode = "strict"\naeon:profile = "aeon.gp.profile.v1"\nname = "AEON"';
        const events = compileToEvents(input);
        const header = compileHeader(input);

        assert.deepStrictEqual(finalizeJson(events, {
            mode: 'strict',
            scope: 'header',
            header,
        }).document, {
            mode: 'strict',
            profile: 'aeon.gp.profile.v1',
        });

        assert.deepStrictEqual(finalizeJson(events, {
            mode: 'strict',
            scope: 'full',
            header,
        }).document, {
            header: {
                mode: 'strict',
                profile: 'aeon.gp.profile.v1',
            },
            payload: {
                name: 'AEON',
            },
        });
    });

    it('keeps a same-name quoted aeon header key in the payload plane', () => {
        const input = 'aeon:mode = "transport"\n"aeon:mode" = 1';
        const events = compileToEvents(input);
        const header = compileHeader(input);

        assert.deepStrictEqual(finalizeJson(events, {
            mode: 'strict',
            scope: 'full',
            header,
        }).document, {
            header: { mode: 'transport' },
            payload: { 'aeon:mode': 1 },
        });
    });

    it('rejects prototype pollution via __proto__ in strict mode', () => {
        const events = compileToEvents('"__proto__" = { polluted = "yes" }');
        const result = finalizeJson(events, { mode: 'strict' });

        assert.ok(result.meta?.errors && result.meta.errors.length > 0);
        assert.equal(result.meta?.errors?.[0]?.message, 'Reserved key: __proto__');
        assert.deepStrictEqual(result.document, {});
        assert.strictEqual(({} as any).polluted, undefined);
    });

    it('rejects prototype pollution via constructor in loose mode', () => {
        const events = compileToEvents('payload = { constructor = { polluted = "yes" } }');
        const result = finalizeJson(events, { mode: 'loose' });

        assert.ok(result.meta?.errors && result.meta.errors.length > 0);
        assert.equal(result.meta?.errors?.[0]?.message, 'Reserved key: constructor');
        assert.deepStrictEqual(result.document, { payload: {} });
        assert.strictEqual(({} as any).polluted, undefined);
    });

    it('rejects prototype pollution via prototype member names', () => {
        const events = compileToEvents('payload = { prototype = { polluted = "yes" } }');
        const result = finalizeJson(events, { mode: 'strict' });

        assert.ok(result.meta?.errors && result.meta.errors.length > 0);
        assert.equal(result.meta?.errors?.[0]?.message, 'Reserved key: prototype');
        assert.deepStrictEqual(result.document, { payload: {} });
        assert.strictEqual(({} as any).polluted, undefined);
    });

    it('does not traverse pointer targets through prototype chains in linked JSON', () => {
        const events = compileToEvents('base = { safe = 1 }\nlink = ~>base.__proto__.polluted');
        const result = finalizeLinkedJson(events, { mode: 'strict' });

        assert.strictEqual(result.document.link, '~>base.__proto__.polluted');
        assert.ok(result.meta?.errors?.some((error) => error.code === 'POINTER_TARGET_NOT_MATERIALIZED'));
        assert.strictEqual(({} as any).polluted, undefined);
    });

    it('does not traverse pointer targets through constructor segments in linked JSON', () => {
        const events = compileToEvents('base = { safe = 1 }\nlink = ~>base.constructor.prototype.polluted');
        const result = finalizeLinkedJson(events, { mode: 'strict' });

        assert.strictEqual(result.document.link, '~>base.constructor.prototype.polluted');
        assert.ok(result.meta?.errors?.some((error) => error.code === 'POINTER_TARGET_NOT_MATERIALIZED'));
        assert.strictEqual(({} as any).polluted, undefined);
    });
});

describe('symbolic JSON materialization', () => {
    it('fails closed in strict mode and emits the decoded string in loose mode', () => {
        const events = compileToEvents('stage:symbol = |in review|');
        const strict = finalizeJson(events, { mode: 'strict' });
        assert.equal(strict.document.stage, 'in review');
        assert.equal(strict.meta?.errors?.[0]?.code, 'FINALIZE_JSON_PROFILE_SYMBOL');

        const loose = finalizeJson(events, { mode: 'loose' });
        assert.equal(loose.document.stage, 'in review');
        assert.equal(loose.meta?.warnings?.[0]?.code, 'FINALIZE_JSON_PROFILE_SYMBOL');
    });
});

it('links selected metadata in both index spaces and inside copied containers', () => {
    const source = 'a=[0,@{x=2}=3],c=~>a[1].@.x,d=[~>a[1].@.x],e=~d';
    for (const whole of [true, false]) {
        const result = finalizeLinkedJson(compileToEvents(source), {
            materialization: 'projected', includePaths: ['$.c', '$.e', whole ? '$.a[1]' : '$.a[1].@.x'],
        });
        assert.deepEqual(result.meta?.errors ?? [], []);
        result.document.c = 77;
        assert.deepEqual(result.document.e, [77]);
        assert.deepEqual(result.document['@'], { a: whole ? { '@items': { 0: { x: 77 } } }
            : { '@sourceItems': { 1: { x: 77 } } } });
    }
});

it('distinguishes a named node metadata shell from a linkable value', () => {
    const result = finalizeLinkedJson(compileToEvents('<tag@{id=123}("abc")>,p=~>tag,alias=~p,id=~>tag.@.id'), {
        materialization: 'projected', includePaths: ['$.tag.@.id', '$.alias', '$.id'],
    });
    assert.deepEqual(result.meta?.errors?.map(e => [e.code, e.path]), [['POINTER_TARGET_NOT_MATERIALIZED', '$.alias']]);
    result.document.alias = 9;
    result.document.id = 456;
    assert.deepEqual(result.document.tag, { '@': { id: 456 } });
});

it('charges cached pointer hops in selected attributes before installing aliases', () => {
    const events = compileToEvents('a@{x=1,y=~>a.@.x,z=~>a.@.y}=0');
    const limited = finalizeLinkedJson(events, { maxReferenceDepth: 1 });
    assert.deepEqual(limited.meta?.errors?.map(e => [e.code, e.path]), [['FINALIZE_REFERENCE_DEPTH_EXCEEDED', '$.a.@.z']]);
    assert.deepEqual(limited.document['@'], { a: { x: 1, y: 1, z: '~>a.@.y' } });
    const allowed = finalizeLinkedJson(events, { maxReferenceDepth: 2 });
    assert.deepEqual(allowed.document['@'], { a: { x: 1, y: 1, z: 1 } });
    const denied = finalizeLinkedJson(events, { maxReferenceDepth: 0 });
    assert.equal(denied.meta?.errors?.length, 2);
});
