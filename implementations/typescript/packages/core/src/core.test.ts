import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
    adaptTypeScriptAssignmentEventsToPortableAes,
    compile,
    compileToTelex,
    exportTelex,
    checkTelexCompleteness,
    formatPath,
    inspectFilePreamble,
    parseTelex,
    validateTelex,
    VERSION,
    type CompileResult,
    type CompileOptions,
} from './index.js';

// =============================================================================
// API SURFACE SMOKE TEST
// =============================================================================

describe('API Surface', () => {
    it('should export compile function', () => {
        assert.strictEqual(typeof compile, 'function');
    });

    it('should export formatPath utility', () => {
        assert.strictEqual(typeof formatPath, 'function');
    });

    it('should export VERSION constant', () => {
        assert.strictEqual(typeof VERSION, 'string');
    });

    it('should return CompileResult from compile()', () => {
        const result: CompileResult = compile('a = 1');
        assert.ok(Array.isArray(result.events));
        assert.ok(Array.isArray(result.errors));
        assert.ok(Array.isArray(result.warnings));
        assert.strictEqual(result.warnings.length, 0);
    });

    it('should accept CompileOptions', () => {
        const options: CompileOptions = { recovery: true };
        const result = compile('a = 1', options);
        assert.ok(result);
    });

    it('should export portable Telex without changing compile()', () => {
        const result = compileToTelex('aeon:mode = "transport"\na = 1', { compile: { target: 'legacy' } });

        assert.strictEqual(result.compile.errors.length, 0);
        assert.strictEqual(result.records.length, 1);
        assert.match(result.telex ?? '', /^telex\.aes=1\n/u);
        assert.match(result.telex ?? '', /path=\$\.a\nkind=NumberLiteral\nvalue=1/u);
    });

    it('should opt into source-backed UTF-8 provenance when exact bytes are supplied', () => {
        const source = '\uFEFFanswer = "😀"';
        const sourceBytes = Buffer.from(source, 'utf8');
        const result = compileToTelex(source, { sourceBytes });

        assert.strictEqual(result.compile.errors.length, 0);
        assert.strictEqual(result.records[0]?.span, `3:${sourceBytes.length}`);
        assert.match(String(result.records[0]?.origin), /^sha256:[0-9a-f]{64}$/u);
        assert.match(result.telex ?? '', /origin=sha256:[0-9a-f]{64}\nspan=3:18/u);
    });

    it('should expose the named legacy-to-portable compatibility adapter', () => {
        const compiled = compile('a = 1');
        const converted = adaptTypeScriptAssignmentEventsToPortableAes(compiled.events);

        assert.strictEqual(converted.report.sourceContract, 'aeon.typescript.assignment-events.v0');
        assert.strictEqual(converted.report.targetContract, 'aes.events.v1');
        assert.deepStrictEqual(converted.events.map(({ path }) => path), ['$.a']);
    });

    it('should expose the quick Telex completeness check', () => {
        const result = checkTelexCompleteness('telex.aes=1\n\npath=$.nested.answer\nkind=NumberLiteral\nvalue=42\n');
        assert.strictEqual(result.complete, false);
        assert.deepStrictEqual(result.missing.map(({ path }) => path), ['$.nested']);
    });

    it('should include headers only through the explicit AEON document projection', () => {
        const result = compileToTelex('aeon:mode = "transport"\na = 1', { compile: { target: 'legacy' }, includeHeaders: true });

        assert.match(result.telex ?? '', /projection=aeon\.document\.v1/u);
        assert.match(result.telex ?? '', /header=\$\.mode/u);
        const firstRecord = result.records[0];
        assert.ok(firstRecord && 'header' in firstRecord);
        assert.strictEqual(firstRecord.header, '$.mode');
    });

    it('should keep nested structured-header records in the header plane', () => {
        const source = 'aeon:header = { mode = "transport", metadata = { owner = "team" } }\na = 1';
        const result = compileToTelex(source, { compile: { target: 'legacy' }, includeHeaders: true });

        assert.strictEqual(result.compile.errors.length, 0);
        assert.match(result.telex ?? '', /header=\$\.metadata\.owner/u);
        assert.doesNotMatch(result.telex ?? '', /path=\$\.\["aeon:metadata"\]/u);
    });

    it('should preserve literal-word shorthand fields and their value kinds in the header plane', () => {
        const source = 'aeon:yes = "yes"\naeon:true = false\naeon:on = off\n"aeon:yes" = "body"';
        const result = compileToTelex(source, { compile: { target: 'legacy' }, includeHeaders: true });

        assert.deepStrictEqual(result.compile.errors, []);
        const records = result.records.map((record) => [
            'header' in record ? ['header', record.header] : ['body', record.path],
            record.kind,
            record.value,
        ]);
        assert.deepStrictEqual(records, [
            [['header', '$.yes'], 'StringLiteral', 'yes'],
            [['header', '$.true'], 'BooleanLiteral', 'false'],
            [['header', '$.on'], 'ToggleLiteral', 'off'],
            [['body', '$.["aeon:yes"]'], 'StringLiteral', 'body'],
        ]);
    });

    it('should preserve quoted aeon-prefixed payload keys beside actual headers', () => {
        const source = 'aeon:mode = "transport"\n"aeon:mode" = 1';
        const body = compileToTelex(source, { compile: { target: 'legacy' } });
        const document = compileToTelex(source, { compile: { target: 'legacy' }, includeHeaders: true });

        assert.deepStrictEqual(document.compile.events.map((event) => event.sourcePlane), ['header', 'body']);
        assert.match(body.telex ?? '', /path=\$\.\["aeon:mode"\]/u);
        assert.doesNotMatch(body.telex ?? '', /header=/u);
        assert.match(document.telex ?? '', /header=\$\.mode/u);
        assert.match(document.telex ?? '', /path=\$\.\["aeon:mode"\]/u);
    });

    it('uses one v1 address for both header spellings while quoted keys stay in the body', () => {
        const shorthand = compileToTelex('aeon:poem = "header"\n"aeon:poem" = "body"', { compile: { target: 'legacy' }, includeHeaders: true });
        const structured = compileToTelex('aeon:header = { poem = "header" }\n"aeon:poem" = "body"', { compile: { target: 'legacy' }, includeHeaders: true });
        assert.deepStrictEqual(shorthand.compile.errors, []);
        assert.deepStrictEqual(structured.compile.errors, []);
        assert.deepStrictEqual(shorthand.records, structured.records);
        assert.deepStrictEqual(shorthand.records.map(record => 'header' in record ? record.header : record.path),
            ['$.poem', '$.["aeon:poem"]']);
        assert.strictEqual(shorthand.telex, structured.telex);
        assert.strictEqual(validateTelex(shorthand.telex!).valid, true);
        assert.deepStrictEqual(parseTelex(shorthand.telex!).records, shorthand.records);
        assert.strictEqual(exportTelex(shorthand.compile.events, {
            target: 'legacy',
            includeHeaders: true,
            headerFieldNames: [...shorthand.compile.header!.fields.keys()],
        }), shorthand.telex);
    });

    it('exports header members that have no legacy mapping and preserves named node tags', () => {
        for (const [source, expected] of [
            ['aeon:header = { "" = 1 }', [{ header: '$.[""]', kind: 'NumberLiteral', value: '1' }]],
            ['aeon:header = { <extra>, <"aeon:extra"> }', [
                { header: '$.extra', kind: 'NodeLiteral', tag: 'extra' },
                { header: '$.["aeon:extra"]', kind: 'NodeLiteral', tag: 'aeon:extra' },
            ]],
        ] as const) {
            const result = compileToTelex(source, { compile: { target: 'legacy' }, includeHeaders: true });
            assert.deepStrictEqual(result.compile.errors, []);
            assert.deepStrictEqual(result.records, expected);
            assert.strictEqual(validateTelex(result.telex!).valid, true);
            assert.strictEqual(exportTelex(result.compile.events, {
                target: 'legacy',
                includeHeaders: true,
                headerFieldNames: [...result.compile.header!.fields.keys()],
            }), result.telex);
        }
    });

    it('applies caller-selected Telex limits to document exports', () => {
        const compiled = compile('aeon:mode = "x"\na = 1', { target: 'legacy' });
        assert.deepStrictEqual(compiled.errors, []);
        const body = compiled.events.find(event => event.sourcePlane === 'body')!;
        const deepBody = { ...body, path: {
            segments: [{ type: 'root' as const }, ...Array.from({ length: 1025 }, () => ({ type: 'member' as const, key: 'a' }))],
        } };
        assert.match(exportTelex([compiled.events[0]!, deepBody], {
            target: 'legacy',
            includeHeaders: true,
            headerFieldNames: ['mode'],
            limits: { maxPathDepth: 1100 },
        }), /header=\$\.mode/u);
    });

    it('should accept maxInputBytes in CompileOptions', () => {
        const options: CompileOptions = { maxInputBytes: 16 };
        const result = compile('a = 1', options);
        assert.ok(result);
    });

    it('should fail closed when emitted events exceed maxEvents', () => {
        const result = compile('a = 1\nb = 2', { maxEvents: 1 });
        assert.strictEqual(result.events.length, 0);
        assert.strictEqual(result.errors.length, 1);
        assert.strictEqual(result.errors[0]!.code, 'EVENT_COUNT_EXCEEDED');
    });

    it('should accept maxNestingDepth in CompileOptions', () => {
        const options: CompileOptions = { maxNestingDepth: 64 };
        const result = compile('a = 1', options);
        assert.ok(result);
    });

    it('should warn when explicit policy ceilings exceed portable floors', () => {
        const result = compile('a = 1', {
            maxAttributeDepth: 9,
            maxSeparatorDepth: 9,
            maxGenericDepth: 9,
            maxNestingDepth: 65,
            maxEvents: 100_001,
        });

        assert.strictEqual(result.errors.length, 0);
        assert.deepStrictEqual(result.warnings.map((warning) => warning.code), [
            'AEON_NON_PORTABLE_POLICY_DEPTH',
            'AEON_NON_PORTABLE_CLARIFIER_VALUES',
            'AEON_NON_PORTABLE_POLICY_DEPTH',
            'AEON_NON_PORTABLE_CONTAINER_NESTING_DEPTH',
            'AEON_NON_PORTABLE_EVENT_BUDGET',
        ]);
        assert.deepStrictEqual(result.warnings.map((warning) => warning.portableFloor), [8, 8, 8, 64, 100_000]);
    });

    it('should inspect file preamble without parsing the full document', () => {
        const result = inspectFilePreamble('#!/usr/bin/env aeon\n//! format:aeon.test.v1\nvalue = {');

        assert.strictEqual(result.shebang, '#!/usr/bin/env aeon');
        assert.strictEqual(result.hostDirective?.raw, '//! format:aeon.test.v1');
        assert.strictEqual(result.hostDirective?.kind, 'format');
        assert.strictEqual(result.format, 'aeon.test.v1');
    });

    it('should keep late //! comments out of preamble inspection', () => {
        const result = inspectFilePreamble('value = 1\n//! format:aeon.test.v1');

        assert.strictEqual(result.shebang, null);
        assert.strictEqual(result.hostDirective, null);
        assert.strictEqual(result.format, null);
    });

    it('should ignore a leading BOM during preamble inspection', () => {
        const result = inspectFilePreamble('\uFEFF#!/usr/bin/env aeon\n//! format:aeon.test.v1\nvalue = {');

        assert.strictEqual(result.shebang, '#!/usr/bin/env aeon');
        assert.strictEqual(result.format, 'aeon.test.v1');
    });
});

describe('Core - compile()', () => {
    // ============================================
    // BASIC COMPILATION
    // ============================================

    describe('basic compilation', () => {
        it('should compile simple document to events', () => {
            const result = compile('a = 1\nb = 2');

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.events.length, 2);
            assert.strictEqual(formatPath(result.events[0]!.path), '$.a');
            assert.strictEqual(formatPath(result.events[1]!.path), '$.b');
        });

        it('should compile nested objects', () => {
            const result = compile('config = { db = { host = "localhost" } }');

            assert.strictEqual(result.errors.length, 0);
            const paths = result.events.map(e => formatPath(e.path));
            assert.ok(paths.includes('$.config'));
            assert.ok(paths.includes('$.config.db'));
            assert.ok(paths.includes('$.config.db.host'));
        });

        it('should compile tuple syntax', () => {
            const result = compile('pair = (1, 2)');

            assert.strictEqual(result.errors.length, 0);
            const paths = result.events.map((e) => formatPath(e.path));
            assert.ok(paths.includes('$.pair'));
            assert.ok(paths.includes('$.pair[0]'));
            assert.ok(paths.includes('$.pair[1]'));
        });

        it('should compile tuple and indexed list paths', () => {
            const result = compile('pair = (1, 2)\nitems = [10, 20]');

            assert.strictEqual(result.errors.length, 0);
            const paths = result.events.map((e) => formatPath(e.path));
            assert.ok(paths.includes('$.pair'));
            assert.ok(paths.includes('$.pair[0]'));
            assert.ok(paths.includes('$.pair[1]'));
            assert.ok(paths.includes('$.items[0]'));
            assert.ok(paths.includes('$.items[1]'));
        });

        it('should compile time literals', () => {
            const result = compile('opens = 09:30:00+02:40');

            assert.strictEqual(result.errors.length, 0);
            const paths = result.events.map((e) => formatPath(e.path));
            assert.ok(paths.includes('$.opens'));
        });

        it('should compile SANSA address literals to assignment events', () => {
            const result = compile('test:sansa = $.inventory.items[2].sku');

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.events.length, 1);
            assert.strictEqual(result.events[0]!.value.type, 'SansaAddressLiteral');
            if (result.events[0]!.value.type !== 'SansaAddressLiteral') assert.fail('Expected SansaAddressLiteral');
            assert.strictEqual(result.events[0]!.value.canonical, '$.inventory.items[2].sku');
        });

        it('should compile contextual SANSA address literals to assignment events', () => {
            const result = compile('a:sansa = ?.name');

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.events.length, 1);
            assert.strictEqual(result.events[0]!.value.type, 'SansaAddressLiteral');
            if (result.events[0]!.value.type !== 'SansaAddressLiteral') assert.fail('Expected SansaAddressLiteral');
            assert.strictEqual(result.events[0]!.value.canonical, '?.name');
        });

        it('should compile rich SANSA selector literals to assignment events', () => {
            const result = compile('a:sansa = $.items.*#text%stringLiteral.("item?*")');

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.events.length, 1);
            assert.strictEqual(result.events[0]!.value.type, 'SansaAddressLiteral');
            if (result.events[0]!.value.type !== 'SansaAddressLiteral') assert.fail('Expected SansaAddressLiteral');
            assert.strictEqual(result.events[0]!.value.canonical, '$.items.*#text%stringLiteral.("item?*")');
        });

        it('should compile escaped SANSA name-pattern wildcard literals', () => {
            const result = compile('a:sansa = $.items.("item\\\\?")');

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.events.length, 1);
            assert.strictEqual(result.events[0]!.value.type, 'SansaAddressLiteral');
            if (result.events[0]!.value.type !== 'SansaAddressLiteral') assert.fail('Expected SansaAddressLiteral');
            assert.strictEqual(result.events[0]!.value.canonical, '$.items.("item\\\\?")');
        });

        it('should compile SANSA parent and position range selector literals', () => {
            const result = compile(
                [
                    'parent:sansa = $.items[1].^.sku',
                    'bounded:sansa = $.items[0..1]',
                    'openEnd:sansa = $.items[1..]',
                    'openStart:sansa = $.items[..1]',
                    'max:sansa = $.items[999999]',
                ].join('\n')
            );

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(
                result.events.map((event) => event.value.type),
                ['SansaAddressLiteral', 'SansaAddressLiteral', 'SansaAddressLiteral', 'SansaAddressLiteral', 'SansaAddressLiteral']
            );
        });

        it('should reject SANSA position indexes above the local configured limit', () => {
            const result = compile('tooHigh:sansa = $.items[1000000]');

            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.match(result.errors[0]!.message, /less than or equal to 999999/);
        });

        it('should fail closed when maxInputBytes is exceeded', () => {
            const result = compile('a = 12345', { maxInputBytes: 4 });

            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some((e) => (e as { code?: string }).code === 'INPUT_SIZE_EXCEEDED'));
        });

        it('should compile trimticks to trimmed string literal values', () => {
            const result = compile([
                'class = {',
                '  text = >`',
                '           This policy applies when a request is retried.',
                '        The consumer must validate the signature again.',
                '           The cached response may be reused if it is still valid.',
                '         Otherwise, fetch a fresh copy.',
                '',
                '  `',
                '}',
            ].join('\n'), { target: 'legacy' });

            assert.strictEqual(result.errors.length, 0);
            const textEvent = result.events.find((event) => formatPath(event.path) === '$.class.text');
            assert.ok(textEvent);
            assert.strictEqual(textEvent!.value.type, 'StringLiteral');
            if (textEvent!.value.type !== 'StringLiteral') assert.fail('Expected StringLiteral');
            assert.strictEqual(textEvent!.value.value, [
                '   This policy applies when a request is retried.',
                'The consumer must validate the signature again.',
                '   The cached response may be reused if it is still valid.',
                ' Otherwise, fetch a fresh copy.',
            ].join('\n'));
        });

        it('should accept prose as a reserved trimtick alias in strict mode', () => {
            const result = compile([
                'aeon:mode = "strict"',
                'body:prose = >`',
                '  # Heading',
                '',
                '  Markdown-ish content.',
                '`',
            ].join('\n'), { target: 'legacy' });

            assert.strictEqual(result.errors.length, 0);
            const body = result.events.find((event) => formatPath(event.path) === '$.body');
            assert.ok(body);
            assert.strictEqual(body.datatype, 'prose');
            assert.strictEqual(body.value.type, 'StringLiteral');
        });

        it('should compile escaped backticks inside backtick strings', () => {
            const result = compile('string006:string = `\\``');

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.events.length, 1);
            assert.strictEqual(result.events[0]!.value.type, 'StringLiteral');
            if (result.events[0]!.value.type !== 'StringLiteral') assert.fail('Expected StringLiteral');
            assert.strictEqual(result.events[0]!.value.value, '`');
        });

        it('should reject invalid non-introducer node syntax', () => {
            const result = compile('view = panel < ("hello")');
            assert.ok(result.errors.some((e) => e.code === 'SYNTAX_ERROR'));
        });

        it('should compile introducer node syntax', () => {
            const result = compile('<panel("hello", { x = 1 })>');
            assert.strictEqual(result.errors.length, 0);
            const paths = result.events.map((e) => formatPath(e.path));
            assert.ok(paths.includes('$.panel'));
            assert.ok(paths.includes('$.panel[1].x'));
        });

        it('should compile empty node shorthand', () => {
            const result = compile('<panel>');
            assert.strictEqual(result.errors.length, 0);
            const paths = result.events.map((e) => formatPath(e.path));
            assert.ok(paths.includes('$.panel'));
        });

        it('should emit annotation stream by default', () => {
            const result = compile('//# doc\na = 1 //? required');

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.annotations?.length, 2);
            assert.strictEqual(result.annotations?.[0]?.kind, 'doc');
            assert.strictEqual(result.annotations?.[1]?.kind, 'hint');
            assert.deepStrictEqual(result.annotations?.[1]?.target, { kind: 'path', path: '$.a' });
        });

        it('assigns inline node comments to the node, attribute and child occurrences', () => {
            const result = compile('<tag /#node#/ @{b:n=3 /#attr#/}:node("hello" /#first#/, "world" /#second#/) >');
            assert.deepEqual(result.errors, []);
            assert.deepEqual(result.annotations?.map(annotation => [annotation.raw, annotation.target]), [
                ['/#node#/', { kind: 'path', path: '$.tag' }],
                ['/#attr#/', { kind: 'path', path: '$.tag.@.b' }],
                ['/#first#/', { kind: 'path', path: '$.tag[0]' }],
                ['/#second#/', { kind: 'path', path: '$.tag[1]' }],
            ]);
        });

        it('uses structural paths for comments on inline attribute nodes and their children', () => {
            const result = compile('host@{<tag /# node #/ (1, "value" /# child #/)>} = 0');
            assert.deepEqual(result.errors, []);
            assert.deepEqual(result.annotations?.map(({ target }) => target), [
                { kind: 'path', path: '$.host.@.tag' },
                { kind: 'path', path: '$.host.@.tag[1]' },
            ]);
        });

        it('binds a comment to the following attribute after a trimtick value', () => {
            const result = compile('host@{a = >`text`, b /# note #/ = 2} = 0');
            assert.deepEqual(result.errors, []);
            assert.deepEqual(result.annotations?.map(({ target }) => target), [
                { kind: 'path', path: '$.host.@.b' },
            ]);
        });

        it('targets attribute entries inside typed children of attribute nodes', () => {
            const result = compile('host@{<tag(@{a=1 /# attr #/}:number = 2)>} = 0');
            assert.deepEqual(result.errors, []);
            assert.deepEqual(result.annotations?.map(({ target }) => target), [
                { kind: 'path', path: '$.host.@.tag[0].@.a' },
            ]);
        });

        it('keeps comments between a nested attribute block and its owner value on the owner', () => {
            const result = compile('host@{<outer@{q@{leaf /# inner #/ = 1} /# head #/ :n=2 /@ tail(selected=true) @/}>}=0', { maxAttributeDepth: 3 });
            assert.deepEqual(result.errors, []);
            assert.deepEqual(result.annotations?.map(({ target }) => target), [
                { kind: 'path', path: '$.host.@.outer.@.q.@.leaf' },
                { kind: 'path', path: '$.host.@.outer.@.q' },
                { kind: 'path', path: '$.host.@.outer.@.q' },
            ]);
        });

        it('keeps a tagged attribute in its own comment scope', () => {
            const member = 'q@{<leaf /# inner #/>} /# head #/ :n=2 /@ tail(selected=true) @/';
            const cases = [
                [`host@{<outer@{${member}}>}=0`, '$.host.@.outer.@.q'],
                [`host@{${member}}=0`, '$.host.@.q'],
                [`<outer@{${member}}>`, '$.outer.@.q'],
            ];
            for (const [source, path] of cases) {
                const result = compile(source!, { maxAttributeDepth: 4 });
                assert.deepEqual(result.errors, []);
                assert.deepEqual(result.annotations?.map(({ target }) => target), [
                    { kind: 'path', path: `${path}.@.leaf` },
                    { kind: 'path', path },
                    { kind: 'path', path },
                ]);
            }
        });

        it('keeps consumer vocabulary out of Core validation and AES', () => {
            const source = '/( mode = strict )/\n//[ profile = unknown\n//{ group = test\n//@ required = true\na = 1';
            // Equal widths keep all source coordinates comparable.
            const opaque = source.slice(0, source.indexOf('\na = 1')).replace(/[a-z]/g, 'x') + '\na = 1';
            const familiar = compile(source);
            const unfamiliar = compile(opaque);
            const disabled = compile(source, { emitAnnotations: false });
            for (const result of [familiar, unfamiliar, disabled]) {
                assert.deepStrictEqual(result.errors, []);
                assert.deepStrictEqual(result.events, familiar.events);
            }
            const expected = ['instructions', 'profile', 'structure', 'annotation'];
            for (const result of [familiar, unfamiliar]) {
                assert.deepStrictEqual(result.annotations?.map(record => record.kind), expected);
                for (const record of result.annotations ?? []) {
                    assert.deepStrictEqual(record.target, { kind: 'path', path: '$.a' });
                    assert.ok(!Object.hasOwn(record, 'subtype'));
                }
            }
            assert.strictEqual(disabled.annotations, undefined);
        });

        it('should allow disabling annotation stream emission', () => {
            const result = compile('//# doc\na = 1', { emitAnnotations: false });
            assert.strictEqual(result.annotations, undefined);
        });

        it('should accept a leading shebang and second-line host directive', () => {
            const result = compile('#!/usr/bin/env aeon\n//! format:aeon.test.v1\nvalue:number = 1');

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(result.events.map((event) => formatPath(event.path)), ['$.value']);
            assert.deepStrictEqual(result.annotations, []);
        });

        it('should reject shebang syntax outside the first line', () => {
            const result = compile('value:number = 1\n#!/usr/bin/env aeon');

            assert.ok(result.errors.some((error) => error.code === 'SYNTAX_ERROR'));
            assert.strictEqual(result.events.length, 0);
        });

        it('should accept a leading BOM before normal source text', () => {
            const result = compile('\uFEFFvalue:number = 1');

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(result.events.map((event) => formatPath(event.path)), ['$.value']);
            assert.strictEqual(result.events[0]?.span.start.offset, 1);
        });

        it('should accept a leading BOM before shebang and host directive', () => {
            const result = compile('\uFEFF#!/usr/bin/env aeon\n//! format:aeon.test.v1\nvalue:number = 1');

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(result.events.map((event) => formatPath(event.path)), ['$.value']);
        });

        it('should still reject a non-leading BOM', () => {
            const result = compile('value = "\uFEFFx"\nnext = \uFEFF1');

            assert.ok(result.errors.some((error) => error.code === 'SYNTAX_ERROR'));
            assert.strictEqual(result.events.length, 0);
        });
    });

    // ============================================
    // FAIL-CLOSED BEHAVIOR (Red Team Required)
    // ============================================

    describe('fail-closed behavior', () => {
        it('should return zero events on duplicate top-level key', () => {
            // Duplicate keys must fail closed before event emission.
            const result = compile('a = { b = 1 }\na = { b = 2 }');

            // MUST return 0 events
            assert.strictEqual(result.events.length, 0);
            // MUST include error
            assert.ok(result.errors.length > 0);
            assert.ok(result.errors.some(e => e.code === 'DUPLICATE_KEY'));
        });

        it('should propagate errors through emit surface', () => {
            // This is Red Team test #2: emit must surface resolution errors
            const result = compile('a = 1\na = 2');

            // MUST return 0 events
            assert.strictEqual(result.events.length, 0);
            // MUST include error in result
            assert.ok(result.errors.length > 0);
        });

        it('should return zero events on lexer error', () => {
            const result = compile('a = "unterminated');

            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.length > 0);
        });

        it('should return zero events on parser error', () => {
            const result = compile('a = { b = }');

            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.length > 0);
        });
    });

    describe('named structural resource limits', () => {
        const code = (source: string, options: CompileOptions): string | undefined =>
            compile(source, options).errors[0]?.code;

        it('enforces decoded strings, keys, collection lengths, and numeric lexemes independently', () => {
            assert.strictEqual(code('a = "xy"', { maxStringCodepoints: 1 }), 'MAX_STRING_CODEPOINTS_EXCEEDED');
            assert.strictEqual(code('a = |xy|', { maxStringCodepoints: 1 }), 'MAX_STRING_CODEPOINTS_EXCEEDED');
            assert.strictEqual(code('ab = 1', { maxKeySegmentCodepoints: 1 }), 'MAX_KEY_SEGMENT_CODEPOINTS_EXCEEDED');
            assert.strictEqual(code('a = [1,2]', { maxListItems: 1 }), 'MAX_LIST_ITEMS_EXCEEDED');
            assert.strictEqual(code('a = (1,2)', { maxTupleItems: 1 }), 'MAX_TUPLE_ITEMS_EXCEEDED');
            assert.strictEqual(code('a = 1234', { maxNumericLiteralCharacters: 3 }), 'MAX_NUMERIC_LITERAL_CHARACTERS_EXCEEDED');
        });

        it('enforces canonical path depth and structured-comment payload length', () => {
            assert.strictEqual(code('a = { b = 1 }', { maxPathDepth: 1 }), 'MAX_PATH_DEPTH_EXCEEDED');
            assert.strictEqual(code('//@abc\na = 1', { maxStructuredCommentCharacters: 2 }), 'MAX_STRUCTURED_COMMENT_CHARACTERS_EXCEEDED');
            assert.strictEqual(code('//!abc\na = 1', { maxStructuredCommentCharacters: 2 }), 'MAX_STRUCTURED_COMMENT_CHARACTERS_EXCEEDED');
        });
    });

    // ============================================
    // RECOVERY MODE
    // ============================================

    describe('recovery mode', () => {
        it('should emit partial events when recovery is enabled', () => {
            const result = compile('a = 1\na = 2', { target: 'legacy', recovery: true });

            // With recovery, first occurrence should be emitted
            assert.ok(result.events.length > 0);
            // But errors should still be present
            assert.ok(result.errors.length > 0);
        });

        it('should still collect all errors in recovery mode', () => {
            const result = compile('a = { b = 1 }\na = { b = 2 }', { target: 'legacy', recovery: true });

            // Errors are collected
            assert.ok(result.errors.some(e => e.code === 'DUPLICATE_KEY'));
        });
    });

    // ============================================
    // PHASE 6 — REFERENCE VALIDATION (Red Team Required)
    // ============================================

    describe('reference validation', () => {
        it('should report missing target', () => {
            const result = compile('a = ~b');

            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some(e => (e as { code?: string }).code === 'MISSING_REFERENCE_TARGET'));
        });

        it('should report forward reference', () => {
            const result = compile('a = ~b\nb = 1');

            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some(e => (e as { code?: string }).code === 'FORWARD_REFERENCE'));
        });

        it('should allow valid backward reference', () => {
            const result = compile('b = 1\na = ~b');

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.events.length, 2);
            assert.deepStrictEqual(result.events.map(e => formatPath(e.path)), ['$.b', '$.a']);
        });

        it('should allow quoted member traversal without an explicit root marker', () => {
            const result = compile('"a.b":string = "x"\nb:string = ~["a.b"]');

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.some((event) => formatPath(event.path) === '$.b'));
        });

        it('should allow typed clone references when the referenced value matches', () => {
            const result = compile([
                'aeon:mode = "strict"',
                'ref_source_num:number = 99',
                'clone001:number = ~ref_source_num',
            ].join('\n'));

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.some((event) => formatPath(event.path) === '$.clone001'));
        });

        it('should report self reference', () => {
            const result = compile('a = ~a');

            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some(e => (e as { code?: string }).code === 'SELF_REFERENCE'));
        });

        it('should report self reference for list elements that point at their owning binding', () => {
            const result = compile('a:list = [~a]');

            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some(e => (e as { code?: string }).code === 'SELF_REFERENCE'));
        });

        it('should allow backward references to earlier list items', () => {
            const result = compile('c:list = [1, 1, ~c[0]]');

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.some((event) => formatPath(event.path) === '$.c[2]'));
        });

        it('should allow backward references to earlier tuple items', () => {
            const result = compile('c:tuple = (1, 1, ~c[0])');

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.some((event) => formatPath(event.path) === '$.c[2]'));
        });

        it('should validate pointer references with same rules', () => {
            const result = compile('a = ~>b');

            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some(e => (e as { code?: string }).code === 'MISSING_REFERENCE_TARGET'));
        });

        it('should enforce max_attribute_depth policy', () => {
            const result = compile('a = 1\nv = ~a.@.x.@.y');
            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some((e) => (e as { code?: string }).code === 'ATTRIBUTE_DEPTH_EXCEEDED'));
        });

        it('should allow deeper attribute refs when max_attribute_depth is raised', () => {
            const result = compile('a = 1\nv = ~a.@.x.@.y', { maxAttributeDepth: 8 });
            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some((e) => (e as { code?: string }).code === 'MISSING_REFERENCE_TARGET'));
        });
    });

    describe('clarifier value policy', () => {
        it('should enforce max_clarifier_values by default', () => {
            const result = compile('a:grid["|", "x"] = ^1|2x3');
            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some((e) => (e as { code?: string }).code === 'CLARIFIER_VALUES_EXCEEDED'));
        });

        it('should allow clarifier lists when max_clarifier_values is raised', () => {
            const result = compile('a:grid["|", "x"] = ^1|2x3', { maxClarifierValues: 8 });
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.events.length, 1);
        });

        it('should accept raw separator payloads that stay within the whitelist', () => {
            const result = compile('a:sep["|"] = ^0|0|0;0|0', { maxSeparatorDepth: 8 });
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.events.length, 1);
        });

        it('should accept quoted separator segments with spaces and punctuation', () => {
            const result = compile('a:sep["|"] = ^"hello world"|"this, [is] fine"', { maxSeparatorDepth: 8 });
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.events.length, 1);
        });

        it('should reject unterminated quoted sections inside separator literal payload', () => {
            const result = compile('a:sep["|"] = ^"0;0', { maxSeparatorDepth: 8 });
            assert.ok(result.errors.some((e) => e.code === 'UNTERMINATED_STRING'));
        });

        it('should terminate raw separator payloads before comment syntax resumes', () => {
            const result = compile('a:sep["|"] = ^aaa // d', { maxSeparatorDepth: 8 });
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.events.length, 1);
        });

        it('should reject raw spaces inside separator payloads', () => {
            const result = compile('r = <a(^aaa bbb)>', { maxSeparatorDepth: 8, recovery: true });
            assert.ok(result.errors.some((e) => e.code === 'SYNTAX_ERROR'));
        });

        it('should reject raw slash characters inside separator payloads', () => {
            const result = compile('n = <b(^root/main)>', { maxSeparatorDepth: 8, recovery: true });
            assert.ok(result.errors.some((e) => e.code === 'SYNTAX_ERROR'));
        });
    });

    describe('generic depth policy', () => {
        it('should enforce max_generic_depth by default', () => {
            const result = compile('t:tuple<tuple<tuple<n, n>, n>, n> = (((1,2),3),4)');
            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some((e) => (e as { code?: string }).code === 'GENERIC_DEPTH_EXCEEDED'));
        });

        it('should allow nested generic annotations at max_generic_depth', () => {
            const result = compile('t:tuple<tuple<n, n>, tuple<n, n>> = ((1,2),(1,2))', { maxGenericDepth: 2 });
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.some((event) => formatPath(event.path) === '$.t'));
            assert.ok(result.events.some((event) => formatPath(event.path) === '$.t[0]'));
            assert.ok(result.events.some((event) => formatPath(event.path) === '$.t[1]'));
        });
    });

    describe('nesting depth policy', () => {
        it('should allow deep valid nesting when max_nesting_depth is raised to the conformance floor', () => {
            const result = compile(`v = ${'['.repeat(64)}0${']'.repeat(64)}`, { maxNestingDepth: 64 });
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.some((event) => formatPath(event.path) === '$.v'));
        });

        it('should fail closed when valid nesting exceeds the configured max_nesting_depth', () => {
            const result = compile(`v = ${'['.repeat(64)}0${']'.repeat(64)}`, { maxNestingDepth: 63 });
            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some((e) => (e as { code?: string }).code === 'NESTING_DEPTH_EXCEEDED'));
        });
    });

    // ============================================
    // ERROR PLUMBING
    // ============================================

    describe('error plumbing', () => {
        it('should collect errors from all phases', () => {
            // Multiple error sources
            const result = compile('a = 1\na = 2');

            // All errors accessible through single result.errors
            assert.ok(result.errors.length > 0);
            // No need to check resolved.errors separately
        });
    });

    describe('diagnostic contracts', () => {
        it('should report invalid radix literal details consistently', () => {
            const result = compile('a = 3e-3\nb = %3e-3');

            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_NUMBER');
            assert.strictEqual(result.errors[0]!.message, "Invalid number literal: '%3e-3'");
            assert.deepStrictEqual(result.errors[0]!.span, {
                start: { line: 2, column: 5, offset: 13 },
                end: { line: 2, column: 10, offset: 18 },
            });
        });

        it('should keep leading-zero reserved radix base brackets in the invalid-number bucket', () => {
            const result = compile('mask:radix[03] = %19');

            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_NUMBER');
        });

        it('should accept leading-dot radix literals', () => {
            const result = compile('a:radix = %-.3\nb:radix = %+.1\nc:radix = %.1');

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.events.length, 3);
        });

        it('should normalize invalid typed hex literals to syntax errors', () => {
            const result = compile('a:hex = #F__F');

            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should normalize invalid untyped encoding literals to syntax errors', () => {
            const result = compile('e = &QmF.zZTY0IQ==');

            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should reject standard base64 alphabet characters in encoding literals', () => {
            const result = compile('payload:base64 = &abc+/==');

            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should accept padded and unpadded valid base64url literals', () => {
            for (const source of ['payload:base64 = &YWJjLQ==', 'payload:base64 = &YWJjLQ']) {
                const result = compile(source);
                assert.deepStrictEqual(result.errors, []);
                assert.strictEqual(result.events.length, 1);
            }
        });

        it('should reject invalid base64url lengths and non-zero tail bits', () => {
            for (const source of ['payload:base64 = &abcde', 'payload:base64 = &Zh==', 'payload:base64 = &Zm9=']) {
                const result = compile(source);
                assert.strictEqual(result.events.length, 0);
                assert.strictEqual(result.errors.length, 1);
                assert.strictEqual(result.errors[0]!.code, 'DATATYPE_LITERAL_MISMATCH');
            }
        });

        it('should leave opaque encoding aliases independent of base64 validation', () => {
            for (const datatype of ['encoding', 'inline', 'embed']) {
                const result = compile(`payload:${datatype} = &abcde`);
                assert.deepStrictEqual(result.errors, []);
                assert.strictEqual(result.events.length, 1);
            }
        });

        it('should report unterminated string spans on the correct line and column', () => {
            const result = compile('a = 1\nb = "unterminated');

            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'UNTERMINATED_STRING');
            assert.strictEqual(result.errors[0]!.message, 'Unterminated string literal (started with ")');
            assert.deepStrictEqual(result.errors[0]!.span, {
                start: { line: 2, column: 5, offset: 10 },
                end: { line: 2, column: 18, offset: 23 },
            });
        });

        it('should report missing reference targets with path and span details', () => {
            const result = compile('a = ~missing');

            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'MISSING_REFERENCE_TARGET');
            assert.strictEqual(result.errors[0]!.message, "Missing reference target: '$.missing'");
            assert.strictEqual((result.errors[0] as { sourcePath?: string }).sourcePath, '$.a');
            assert.strictEqual((result.errors[0] as { targetPath?: string }).targetPath, '$.missing');
            assert.deepStrictEqual(result.errors[0]!.span, {
                start: { line: 1, column: 5, offset: 4 },
                end: { line: 1, column: 13, offset: 12 },
            });
        });

        it('should report duplicate top-level keys with duplicate-site span details', () => {
            const result = compile('a = 1\na = 2');

            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'DUPLICATE_KEY');
            assert.strictEqual(result.errors[0]!.message, "Duplicate key: 'a'");
            assert.deepStrictEqual(result.errors[0]!.span, {
                start: { line: 2, column: 1, offset: 6 },
                end: { line: 2, column: 2, offset: 7 },
            });
        });

        it('should report duplicate quoted top-level keys with canonical path details', () => {
            const result = compile('"a.b" = 1\n"a.b" = 2');

            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'DUPLICATE_KEY');
            assert.strictEqual(result.errors[0]!.message, "Duplicate key: 'a.b'");
            assert.strictEqual((result.errors[0] as { path?: string }).path, '$.["a.b"]');
        });

        it('should report temporal literal diagnostics with aligned messages and spans', () => {
            const cases = [
                {
                    source: 'a:date = 2024-13-13\n',
                    code: 'INVALID_DATE',
                    message: "Invalid date literal: '2024-13-13'",
                },
                {
                    source: 'a:time = 24:00\n',
                    code: 'INVALID_TIME',
                    message: "Invalid time literal: '24:00'",
                },
                {
                    source: 'aeon:mode = "transport"\na = 9:00\n',
                    code: 'INVALID_TIME',
                    message: "Invalid time literal: '9:00'",
                },
                {
                    source: 'a:datetime = 2024-13-13T09:30:00Z\n',
                    code: 'INVALID_DATETIME',
                    message: "Invalid datetime literal: '2024-13-13T09:30:00Z'",
                },
            ] as const;

            for (const testCase of cases) {
                const result = compile(testCase.source);

                assert.strictEqual(result.events.length, 0);
                assert.strictEqual(result.errors.length, 1);
                assert.strictEqual(result.errors[0]!.code, testCase.code);
                assert.strictEqual(result.errors[0]!.message, testCase.message);
                assert.ok(result.errors[0]!.span);
            }
        });

        it('should report malformed transport hyphen-number tails as INVALID_NUMBER', () => {
            const result = compile('aeon:mode = "transport"\na = 1-1\n');

            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_NUMBER');
            assert.strictEqual(result.errors[0]!.message, "Invalid number literal: '1-1'");
        });
    });

    // ============================================
    // PHASE 7 — MODE ENFORCEMENT (end-to-end contract)
    // ============================================

    const compileHistorical = (input: string, options?: CompileOptions) => compile(input, { ...options, target: 'legacy' });
    describe('legacy mode enforcement (end-to-end)', () => {
        const compile = compileHistorical;
        it('should fail-closed with HEADER_CONFLICT and structured header span details', () => {
            const result = compile('aeon:header = { profile = "core" }\naeon:mode = "strict"\na:int32 = 1');

            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'HEADER_CONFLICT');
            assert.strictEqual(
                result.errors[0]!.message,
                'Header conflict: cannot use both structured header (aeon:header) and shorthand header fields'
            );
            assert.strictEqual((result.errors[0] as { path?: string }).path, '$');
            assert.deepStrictEqual(result.errors[0]!.span, {
                start: { line: 1, column: 1, offset: 0 },
                end: { line: 2, column: 21, offset: 55 },
            });
        });

        it('should fail-closed with UNTYPED_TOGGLE_LITERAL in strict mode', () => {
            const result = compile('aeon:mode = "strict"\ndebug = yes');

            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'UNTYPED_TOGGLE_LITERAL');
            assert.strictEqual(
                result.errors[0]!.message,
                "Untyped toggle literal in typed mode: '$.debug' requires ':toggle' type annotation"
            );
            assert.strictEqual((result.errors[0] as { path?: string }).path, '$.debug');
            assert.ok(result.errors[0]!.span);
        });

        it('should accept typed tuple literal in strict mode', () => {
            const result = compile('aeon:mode = "strict"\npair:tuple<int32, int32> = (1, 2)');
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.length > 0);
        });

        it('should treat structured header metadata as control-plane in strict mode', () => {
            const result = compile([
                'aeon:header = {',
                '  mode = "strict"',
                '  version = "1"',
                '  profile = "aeon.gp.profile.v1"',
                '  schema = "altopelago.example.schema.v1"',
                '}',
                'name:string = "AEON"',
            ].join('\n'));

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.length > 0);
        });

        it('should let consumer-selected transport mode override declared strict mode', () => {
            const result = compile('aeon:mode = "strict"\nname = "AEON"', { mode: 'transport' });

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.length > 0);
        });

        it('should accept typed list object items in strict mode', () => {
            const result = compile('aeon:mode = "strict"\ncontacts:list = [{ email:string = "ava@example.com" }]');
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.length > 0);
        });

        it('should accept typed time literals in strict mode', () => {
            const result = compile('aeon:mode = "strict"\nopens:time = 09:30:00Z');
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.length > 0);
        });

        it('should accept typed SANSA address literals in strict mode', () => {
            const result = compile('aeon:mode = "strict"\nlink:sansa = ?.name');
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.length > 0);
        });

        it('should fail-closed with DATATYPE_LITERAL_MISMATCH for reserved datatype mismatch', () => {
            const result = compile('aeon:mode = "strict"\nstroke:number = #ff00ff');
            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'DATATYPE_LITERAL_MISMATCH');
            assert.strictEqual(
                result.errors[0]!.message,
                "Datatype/literal mismatch at '$.stroke': datatype ':number' expects NumberLiteral, got HexLiteral"
            );
            assert.strictEqual((result.errors[0] as { path?: string }).path, '$.stroke');
            assert.ok(result.errors[0]!.span);
        });

        it('should fail-closed with DATATYPE_LITERAL_MISMATCH for attribute datatype mismatch', () => {
            const result = compile('b@{n:string=3}:n = 3');
            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some(e => (e as { code?: string }).code === 'DATATYPE_LITERAL_MISMATCH'));
        });

        it('should check typed attributes against the terminal kind of reference chains', () => {
            const result = compile([
                'aeon:mode = "transport"',
                'target:list = [1]',
                'alias:list = ~>target',
                'item@{first:list = ~>alias, second:list = ~item.@.first, third:list = ~>item.@.second}:number = 1',
            ].join('\n'));
            assert.deepStrictEqual(result.errors.map(error => error.message), []);
            const attributes = result.events.find(event => formatPath(event.path) === '$.item')?.annotations;
            assert.strictEqual(attributes?.get('first')?.value.type, 'PointerReference');
            assert.strictEqual(attributes?.get('second')?.value.type, 'CloneReference');
            assert.strictEqual(attributes?.get('third')?.value.type, 'PointerReference');
        });

        it('should report the terminal kind of a mismatched attribute reference chain', () => {
            const result = compile([
                'aeon:mode = "transport"',
                'target:list = [1]',
                'alias:list = ~>target',
                'item@{value:number = ~>alias}:number = 1',
            ].join('\n'));
            assert.strictEqual(result.events.length, 0);
            assert.deepStrictEqual(result.errors.map(error => error.code), ['DATATYPE_LITERAL_MISMATCH']);
            assert.strictEqual(result.errors[0]?.message,
                "Datatype/literal mismatch at '$.item.@.value': datatype ':number' expects NumberLiteral, got ListNode");
        });

        it('should accept singleton tuple literals', () => {
            const result = compile('aa:tuple<string> = (3)');
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.length > 0);
        });

        it('should accept singleton tuple literals with a trailing comma', () => {
            const result = compile('aa:tuple<string> = (3,)');
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.length > 0);
        });

        it('should reject empty separator literals', () => {
            const result = compile('blue:sep = ^');
            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.length > 0);
        });

        it('should allow unparameterized reserved separator datatypes with caret literals', () => {
            const result = compile('blue:sep = ^200');
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.events.length, 1);
        });

        it('should allow unparameterized reserved kadot datatypes with caret literals', () => {
            const result = compile('semver:kadot = ^3.14.15');
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.events.length, 1);
        });

        it('should leave kadot payload shape enforcement outside Core', () => {
            const result = compile('dimensions:kadot = ^300x250');
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.events.length, 1);
        });

        it('should treat set as a custom datatype in strict mode', () => {
            const result = compile('aeon:mode = "strict"\nblue:set = ^200');
            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some(e => (e as { code?: string }).code === 'CUSTOM_DATATYPE_NOT_ALLOWED'));
        });

        it('should allow set as a custom datatype when custom datatypes are enabled', () => {
            const result = compile('aeon:mode = "strict"\nblue:set = ^200', { datatypePolicy: 'allow_custom' });
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.some((event) => event.key === 'blue' && event.datatype === 'set'));
        });

        it('should reject separator literals whose payload is split onto the next line', () => {
            const result = compile('a =\n^\n0.0');
            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some(e => (e as { code?: string }).code === 'SYNTAX_ERROR'));
        });

        it('should reject hex literals with trailing underscores', () => {
            const result = compile('blue = #FF_FF_FF_');
            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.length > 0);
        });

        it('should fail-closed with CUSTOM_DATATYPE_NOT_ALLOWED by default in strict mode', () => {
            const result = compile('aeon:mode = "strict"\nstroke:myColor = #ff00ff');
            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'CUSTOM_DATATYPE_NOT_ALLOWED');
            assert.strictEqual(
                result.errors[0]!.message,
                "Custom datatype not allowed under reserved_only at '$.stroke': ':myColor' requires --datatype-policy allow_custom"
            );
            assert.strictEqual((result.errors[0] as { path?: string }).path, '$.stroke');
            assert.ok(result.errors[0]!.span);
        });

        it('should allow custom datatypes in strict mode when datatypePolicy is allow_custom', () => {
            const result = compile('aeon:mode = "strict"\nstroke:myColor = #ff00ff', {
                datatypePolicy: 'allow_custom',
            });
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.length > 0);
        });

        it('should reject custom toggle aliases in strict mode even when datatypePolicy is allow_custom', () => {
            const result = compile('aeon:mode = "strict"\ns:myToggle = on', {
                datatypePolicy: 'allow_custom',
            });
            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some(e => (e as { code?: string }).code === 'CUSTOM_TOGGLE_ALIAS_NOT_ALLOWED'));
        });

        it('should treat uppercase reserved-looking names as custom datatypes in strict mode', () => {
            const result = compile('aeon:mode = "strict"\na:N = 3\nb:Radix[10] = %1A', {
                datatypePolicy: 'allow_custom',
            });
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.length > 0);
        });

        it('should allow custom datatypes in transport mode by default', () => {
            const result = compile('aeon:mode = "transport"\nstroke:myColor = #ff00ff');
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.length > 0);
        });

        it('should preserve parameterized void-container claims', () => {
            const result = compile([
                'aeon:mode = "transport"',
                'missing:null<number> = !none',
                'bad:nan<number> = NaN',
                'fast:infinity<speedofmass> = Infinity',
            ].join('\n'));
            const missing = result.events.find(item => item.key === 'missing');
            const bad = result.events.find(item => item.key === 'bad');
            const fast = result.events.find(item => item.key === 'fast');
            assert.strictEqual(result.errors.length, 0);
            assert.ok(missing);
            assert.strictEqual(missing.datatype, 'null<number>');
            assert.strictEqual(missing.value.type, 'NullLiteral');
            assert.ok(bad);
            assert.strictEqual(bad.datatype, 'nan<number>');
            assert.strictEqual(bad.value.type, 'NaNLiteral');
            assert.ok(fast);
            assert.strictEqual(fast.datatype, 'infinity<speedofmass>');
            assert.strictEqual(fast.value.type, 'InfinityLiteral');
        });

        it('should require typed values in custom mode', () => {
            const result = compile('aeon:mode = "custom"\nstroke = #ff00ff');
            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some(e => (e as { code?: string }).code === 'UNTYPED_VALUE_IN_STRICT_MODE'));
        });

        it('should allow custom datatypes in custom mode by default', () => {
            const result = compile('aeon:mode = "custom"\nstroke:myColor = #ff00ff');
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.length > 0);
        });

        it('should allow custom toggle aliases in custom mode', () => {
            const result = compile('aeon:mode = "custom"\ns:myToggle = on');
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.length > 0);
        });

        it('should allow scalar values for generic custom datatypes in custom mode', () => {
            const result = compile('aeon:mode = "custom"\na:custom<custom> = 0');
            assert.deepEqual(result.errors, []);
        });

        it('should allow list and tuple values for generic custom datatypes in custom mode', () => {
            const listResult = compile('aeon:mode = "custom"\nb:custom<custom> = [2]');
            assert.strictEqual(listResult.errors.length, 0);
            assert.ok(listResult.events.length > 0);

            const tupleResult = compile('aeon:mode = "custom"\nc:custom<custom> = (2)');
            assert.strictEqual(tupleResult.errors.length, 0);
            assert.ok(tupleResult.events.length > 0);
        });

        it('should allow custom clarifiers without imposing literal family in custom mode', () => {
            const radixLikeResult = compile('aeon:mode = "custom"\nd:custom[3] = 3');
            assert.strictEqual(radixLikeResult.errors.length, 0);

            const separatorLikeResult = compile('aeon:mode = "custom"\ne:custom["."] = 3');
            assert.strictEqual(separatorLikeResult.errors.length, 0);
        });

        it('should preserve clarifiers on reserved datatypes without imposing profile meaning', () => {
            const result = compile('aeon:mode = "strict"\na:n[10] = 22');
            const event = result.events.find((candidate) => candidate.normalizedPath === '$.a');

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(event?.datatype, 'n[10]');
        });

        it('should preserve custom clarifier bindings in custom mode', () => {
            const radixResult = compile('aeon:mode = "custom"\nf:custom[2] = %10101');
            assert.strictEqual(radixResult.errors.length, 0);
            assert.ok(radixResult.events.length > 0);

            const separatorResult = compile('aeon:mode = "custom"\ng:custom["."] = ^1.1.1');
            assert.strictEqual(separatorResult.errors.length, 0);
            assert.ok(separatorResult.events.length > 0);

            const ambiguousResult = compile('aeon:mode = "custom"\nh:custom[1] = ^1.1.1');
            assert.strictEqual(ambiguousResult.errors.length, 0);
            assert.ok(ambiguousResult.events.length > 0);
        });

        it('should allow numeric custom clarifiers for both separator and radix literals', () => {
            const separatorResult = compile('aeon:mode = "strict"\na:custom[2] = ^a2a', {
                datatypePolicy: 'allow_custom',
            });
            assert.strictEqual(separatorResult.errors.length, 0);
            assert.ok(separatorResult.events.length > 0);

            const radixResult = compile('aeon:mode = "strict"\nb:custom[2] = %0101', {
                datatypePolicy: 'allow_custom',
            });
            assert.strictEqual(radixResult.errors.length, 0);
            assert.ok(radixResult.events.length > 0);
        });

        it('should allow multi-digit custom clarifiers for separator and radix literals', () => {
            const separatorResult = compile('aeon:mode = "strict"\na:test[22] = ^300x200', {
                datatypePolicy: 'allow_custom',
            });
            assert.strictEqual(separatorResult.errors.length, 0);
            assert.ok(separatorResult.events.length > 0);

            const radixResult = compile('aeon:mode = "strict"\nb:test[22] = %0101', {
                datatypePolicy: 'allow_custom',
            });
            assert.strictEqual(radixResult.errors.length, 0);
            assert.ok(radixResult.events.length > 0);
        });

        it('should allow string custom clarifiers for separator and radix literals', () => {
            const separatorResult = compile('aeon:mode = "strict"\na:custom["."] = ^300x200', {
                datatypePolicy: 'allow_custom',
            });
            assert.strictEqual(separatorResult.errors.length, 0);
            assert.ok(separatorResult.events.length > 0);

            const radixResult = compile('aeon:mode = "strict"\nb:custom["."] = %0101', {
                datatypePolicy: 'allow_custom',
            });
            assert.strictEqual(radixResult.errors.length, 0);
            assert.ok(radixResult.events.length > 0);
        });

        it('should allow custom clarifier values outside core datatype meaning', () => {
            const result = compile('aeon:mode = "strict"\na:custom[222] = %222', {
                datatypePolicy: 'allow_custom',
            });
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.events.length > 0);
        });

        it('should treat removed reserved aliases as custom datatypes in strict mode', () => {
            const result = compile('aeon:mode = "strict"\nvalue:duration = "P1D"');
            assert.strictEqual(result.events.length, 0);
            assert.ok(result.errors.some(e => (e as { code?: string }).code === 'CUSTOM_DATATYPE_NOT_ALLOWED'));
        });

        it('validates built-in datatypes on unprojected nested node attributes', () => {
            const result = compile('<outer@{nest:object = {<inner@{a:number = "bad"}>}}>', { mode: 'strict' });
            assert.deepEqual(result.errors.map(error => [error.code, (error as { path?: string }).path]), [
                ['DATATYPE_LITERAL_MISMATCH', '$.outer.@.nest.inner.@.a'],
            ]);
        });

        it('validates node metadata and child claims when only the owning scalar is projected', () => {
            const cases = [
                ['outer:list=[@{<inner@{a:number="bad"}>}:number=1]', '$.outer[0].@.inner.@.a'],
                ['<outer@{<inner(:number="bad")>}>', '$.outer.@.inner[0]'],
                ['<outer@{<inner({k:number="bad"})>}>', '$.outer.@.inner[0].k'],
            ];
            for (const [source, expectedPath] of cases) {
                const result = compile(source!, { mode: 'strict', maxAttributeDepth: 2 });
                assert.deepEqual(result.errors.map(error => [error.code, (error as { path?: string }).path]), [
                    ['DATATYPE_LITERAL_MISMATCH', expectedPath],
                ]);
            }
        });

        it('validates transitive clone and pointer kinds inside metadata-only nodes', () => {
            for (const reference of ['~alias', '~>alias']) {
                const source = `leaf:n=1\nalias:n=~leaf\n<root@{<inside({cell:n=${reference}})>}>`;
                assert.deepEqual(compile(source, { mode: 'strict' }).errors, []);
                const mismatch = compile(source.replace('cell:n=', 'cell:string='), { mode: 'strict' });
                assert.deepEqual(mismatch.errors.map(error => error.code), ['DATATYPE_LITERAL_MISMATCH']);
            }
        });

        it('reports typed descendant errors once for quoted node paths', () => {
            const result = compile('<outer({<"inner key"(:number = "bad")>})>', { mode: 'strict' });
            assert.equal(result.errors.filter(error => error.code === 'DATATYPE_LITERAL_MISMATCH').length, 1);
        });

        it('should fail-closed with INVALID_NODE_DATATYPE and aligned messaging', () => {
            const result = compile('aeon:mode = "strict"\n<tag:contact("x")>');

            assert.strictEqual(result.events.length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_NODE_DATATYPE');
            assert.strictEqual(
                result.errors[0]!.message,
                "Invalid node datatype in strict mode at '$.tag': expected ':node', got ':contact'"
            );
            assert.strictEqual((result.errors[0] as { path?: string }).path, '$.tag');
            assert.ok(result.errors[0]!.span);
        });
    });
});
