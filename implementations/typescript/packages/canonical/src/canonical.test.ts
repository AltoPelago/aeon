import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize as canonicalizeSource, canonicalizeTelex, emitFromObject } from './index.js';
import { tokenize } from '@altopelago/aeon-lexer';
import { parse } from '@altopelago/aeon-parser';

// These fixtures pin historical canonical bytes, including the implicit header.
const canonicalize: typeof canonicalizeSource = (source, options) =>
    canonicalizeSource(source, { ...options, target: 'legacy' });

test('canonicalizes Telex independently of AEON source canonicalization', () => {
    const result = canonicalizeTelex('telex.aes=1\r\n\r\nvalue=\\u{000041}\r\nkind=StringLiteral\r\npath=$.answer\r\n');

    assert.equal(result, 'telex.aes=1\n\npath=$.answer\nkind=StringLiteral\nvalue=A\n');
});

test('reports opt-in newlines from decoded string values while preserving canonical bytes', () => {
    const cases = [
        [String.raw`"a\nb"`, 'a\nb', false],
        [String.raw`"a\r\nb"`, 'a\r\nb', true],
        [String.raw`"a\rb"`, 'a\rb', true],
        [String.raw`"a\nb\r\nc\rd"`, 'a\nb\r\nc\rd', true],
        [String.raw`"a\\r\\nb"`, String.raw`a\r\nb`, false],
        ['`a\r\nb`', 'a\r\nb', true],
        ['>`\n    a\n    b\n`', 'a\nb', false],
        ['>`\r\n    a\r\n    b\r\n`', '\r\n    a\r\n    b\r', true],
        ['>`\r    a\r    b\r`', '\r    a\r    b\r', true],
    ] as const;

    for (const ordering of ['reference-safe-v1', 'lexical-v1'] as const) {
        for (const [literal, decoded, warns] of cases) {
            const source = `z = 1\r\npayload = ${literal}\r\n`;
            const disabled = canonicalize(source, { ordering });
            const enabled = canonicalize(source, { ordering, warnNewlines: true });
            const { warnings, ...output } = enabled;

            assert.deepEqual(disabled.errors, [], source);
            assert.deepEqual(output, disabled, source);
            assert.equal(warnings?.length ?? 0, Number(warns), source);
            if (warns) {
                const warning = warnings?.[0];
                assert.ok(warning);
                assert.equal(warning.code, 'CANONICAL_NON_LF_NEWLINE', source);
                assert.equal(warning.severity, 'warning');
                assert.equal(source.slice(warning.span.start.offset, warning.span.end.offset), literal);
            }

            const replay = canonicalize(output.text, { ordering, warnNewlines: true });
            assert.equal(replay.text, output.text, source);
            const binding = parse(tokenize(output.text).tokens).document?.bindings.find(item => item.key === 'payload');
            assert.ok(binding?.value.type === 'StringLiteral', source);
            assert.equal(binding.value.value, decoded, source);
        }
    }
});

test('reports decoded strings in simple and nested datatype clarifiers without changing canonical output', () => {
    const cases = [
        [String.raw`field:sep["a\r\nb"] = ^a.b`, String.raw`"a\r\nb"`],
        [String.raw`field:list<sep["a\rb"]> = [^a.b]`, String.raw`"a\rb"`],
        [String.raw`field@{note:sep["a\r\nb"] = ^a.b} = 1`, String.raw`"a\r\nb"`],
    ] as const;
    for (const [source, literal] of cases) {
        const disabled = canonicalize(source);
        const { warnings, ...enabled } = canonicalize(source, { warnNewlines: true });
        assert.deepEqual(disabled.errors, [], source);
        assert.deepEqual(enabled, disabled);
        const warning = warnings?.[0];
        assert.ok(warning, source);
        assert.equal(source.slice(warning.span.start.offset, warning.span.end.offset), literal);
    }
});

test('reports one source-located advisory and ignores non-value keys and invalid input', () => {
    const nested = '\uFEFF' + String.raw`a@{note = "nested\r\nvalue"} = [<tag("child\rvalue")>]`;
    const result = canonicalize(nested, { warnNewlines: true });
    assert.deepEqual(result.errors, []);
    assert.equal(result.warnings?.length, 1);
    const warning = result.warnings?.[0];
    assert.ok(warning);
    assert.equal(nested.slice(warning.span.start.offset, warning.span.end.offset), String.raw`"nested\r\nvalue"`);

    const key = String.raw`"empty\rkey" = "value"`;
    assert.deepEqual(canonicalize(key, { warnNewlines: true }), canonicalize(key));

    for (const source of ['payload = "a\r\nb"', String.raw`payload = "a\rb"` + '\nmissing = ~unknown']) {
        const disabled = canonicalize(source);
        assert.ok(disabled.errors.length > 0, source);
        assert.deepEqual(canonicalize(source, { warnNewlines: true }), disabled, source);
    }
});

test('preserves structural identities on attribute-entry and node heads', () => {
    const result = canonicalize(String.raw`<tag\NODE\@{source\META\:string = "user"}>`);

    assert.deepEqual(result.errors, []);
    assert.match(result.text, /source\\META\\:string = "user"/);
    assert.match(result.text, /<tag\\NODE\\@/);
});

test('keeps time scalars inline in lists and tuples', () => {
    for (const time of ['11:', '11:11', '11:11:60.100', '11:11Z', '11:11-00:00']) {
        const input = `aeon:mode = "strict"\na:list<time> = [${time}]\nb:tuple<time> = (${time},)`;
        const result = canonicalize(input);
        assert.deepEqual(result.errors, []);
        assert.ok(result.text.includes(`a:list<time> = [${time}]\n`), result.text);
        assert.ok(result.text.includes(`b:tuple<time> = (${time})\n`), result.text);
        assert.equal(canonicalize(result.text).text, result.text);
    }
});

test('canonicalizes default header', () => {
    const result = canonicalize('a = 1');
    assert.equal(result.errors.length, 0);
    const lines = result.text.split('\n');
    assert.equal(lines[0], 'aeon:header = {');
    assert.ok(lines.includes('  encoding = "utf-8"'));
    assert.ok(lines.includes('  mode = "transport"'));
    assert.ok(lines.includes('  profile = "core"'));
    assert.ok(lines.includes('  version = "1.0"'));
});

test('preserves canonical fixed points at the header-field and body value nesting limit', () => {
    for (const [input, maxValueNestingDepth] of [
        ['', 0],
        ['x = 0', 0],
        ['aeon:mode = "strict"\nx:number = 1', 0],
        ['aeon:header = { mode = "transport" }\nx = 0', 0],
        ['aeon:meta = [1]\nx = [2]', 1],
        ['aeon:meta = { list = [1] }\nx = [[2]]', 2],
    ] as const) {
        const options = { maxValueNestingDepth };
        const result = canonicalize(input, options);
        assert.deepEqual(result, canonicalize(input), input);
        assert.deepEqual(result.errors, [], input);
        assert.deepEqual(canonicalize(result.text, options), result, input);
    }
    for (const input of ['x = [0]', 'aeon:meta = [1]\nx = 0', 'aeon:header = { meta = [1] }\nx = 0']) {
        const result = canonicalize(input, { maxValueNestingDepth: 0 });
        assert.equal(result.errors[0]?.code, 'NESTING_DEPTH_EXCEEDED', input);
        assert.equal(result.text, '');
    }
});

test('sorts top-level keys and object keys', () => {
    const input = [
        'b = 1',
        'a = {',
        '  y = 2',
        '  x = 1',
        '}',
    ].join('\n');
    const result = canonicalize(input);
    assert.equal(result.errors.length, 0);
    const lines = result.text.split('\n');
    const idxA = lines.findIndex((l) => l.startsWith('a = {'));
    const idxB = lines.findIndex((l) => l.startsWith('b = '));
    assert.ok(idxA > -1 && idxB > -1);
    assert.ok(idxA < idxB);
    const xLine = lines.findIndex((l) => l.trim().startsWith('x = '));
    const yLine = lines.findIndex((l) => l.trim().startsWith('y = '));
    assert.ok(xLine < yLine);
});

test('normalizes numbers while preserving quoted string literals', () => {
    const input = 'value = 1.2300\ntext = "Line\\nBreak"';
    const result = canonicalize(input);
    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('value = 1.23'));
    assert.ok(result.text.includes('text = "Line\\nBreak"'));
});

test('canonicalizes leading-dot decimals with an explicit zero', () => {
    const input = 'half = .5\nnegative = -.5';
    const result = canonicalize(input);
    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('half = 0.5'));
    assert.ok(result.text.includes('negative = -0.5'));
});

test('drops redundant leading plus signs in canonical numbers', () => {
    const input = 'positive = +5\nfraction = +.5\nscientific = +1_000.25e+03';
    const result = canonicalize(input);
    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('positive = 5'));
    assert.ok(result.text.includes('fraction = 0.5'));
    assert.ok(result.text.includes('scientific = 1000.25e3'));
});

test('canonicalizes number families without collapsing exponent or decimal intent', () => {
    const input = 'plain:number = +10\nfraction:number = 10.00\nhalf:number = +.5\nscientific:number = 1.0E+03';
    const result = canonicalize(input);
    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('plain:number = 10'));
    assert.ok(result.text.includes('fraction:number = 10.0'));
    assert.ok(result.text.includes('half:number = 0.5'));
    assert.ok(result.text.includes('scientific:number = 1e3'));
});

test('preserves radix representation while canonicalizing number zero families', () => {
    const input = 'a:number = +0\nb:number = -.0\nc:number = 0.0e+0\nd:number = -0.0E-0\ne:number = 0e+01\nf:number = 0e-01\ng:number = -0e+01\nh:number = -0e-01\nmask:radix[10] = %10.00\nwidth:radix[10] = %0010.00';
    const result = canonicalize(input);
    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('a:number = 0'));
    assert.ok(result.text.includes('b:number = -0.0'));
    assert.ok(result.text.includes('c:number = 0e0'));
    assert.ok(result.text.includes('d:number = -0e0'));
    assert.ok(result.text.includes('e:number = 0e0'));
    assert.ok(result.text.includes('f:number = 0e0'));
    assert.ok(result.text.includes('g:number = -0e0'));
    assert.ok(result.text.includes('h:number = -0e0'));
    assert.ok(result.text.includes('mask:radix[10] = %10.00'));
    assert.ok(result.text.includes('width:radix[10] = %0010.00'));
});

test('canonicalizes nan literals exactly', () => {
    const input = 'top:nan = NaN\nbottom:nan = -NaN';
    const result = canonicalize(input);
    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('top:nan = NaN'));
    assert.ok(result.text.includes('bottom:nan = -NaN'));
});

test('canonicalizes null literals without collapsing reserved and reason forms', () => {
    const input = "top:null = !none\nbottom:null = !'postponed'";
    const result = canonicalize(input);
    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('top:null = !none'));
    assert.ok(result.text.includes('bottom:null = !"postponed"'));
});

test('canonicalizes SANSA address literals', () => {
    const input = [
        'address:sansa = $.inventory.["items.with.dots"][2]:tuple<x><y>',
        'field:sansa = $.field:sep["."]',
        'csv:sansa = $.inventory:csv[","]',
        'external:sansa = $.value:type<type>["arg"]',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('address:sansa = $.inventory.["items.with.dots"][2]:tuple<x><y>'));
    assert.ok(result.text.includes('field:sansa = $.field:sep["."]'));
    assert.ok(result.text.includes('csv:sansa = $.inventory:csv[","]'));
    assert.ok(result.text.includes('external:sansa = $.value:type<type>["arg"]'));
});

test('canonicalizes multiline trimticks without losing payload indentation', () => {
    const input = [
        'class = {',
        '  text = >`',
        '           This policy applies when a request is retried.',
        '        The consumer must validate the signature again.',
        '           The cached response may be reused if it is still valid.',
        '         Otherwise, fetch a fresh copy.',
        '',
        '  `',
        '}',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.equal(result.text, [
        'aeon:header = {',
        '  encoding = "utf-8"',
        '  mode = "transport"',
        '  profile = "core"',
        '  version = "1.0"',
        '}',
        'class = {',
        '  text = >`',
        '       This policy applies when a request is retried.',
        '    The consumer must validate the signature again.',
        '       The cached response may be reused if it is still valid.',
        '     Otherwise, fetch a fresh copy.',
        '  `',
        '}',
    ].join('\n') + '\n');
    const repeated = canonicalize(result.text);
    assert.deepEqual(repeated.errors, []);
    assert.equal(repeated.text, result.text);
});

test('escapes delimiters, backslashes, and controls without changing string literal family', () => {
    const result = canonicalize('value = "line1\\ntick:\\` slash:\\\\ tab:\\t backspace:\\b"');

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('value = "line1\\ntick:` slash:\\\\ tab:\\t backspace:\\u0008"'));
    const repeated = canonicalize(result.text);
    assert.equal(repeated.errors.length, 0);
    assert.equal(repeated.text, result.text);
});

test('preserves one-line trimticks in lists', () => {
    const input = [
        'notes:list<trimtick> = [',
        '  > `',
        '    one',
        '  `,',
        '  > `',
        '    two',
        '  `',
        ']',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('notes:list<trimtick> = [>`one`, >`two`]'));
    const repeated = canonicalize(result.text);
    assert.deepEqual(repeated.errors, []);
    assert.equal(repeated.text, result.text);
});

test('preserves multiline trimticks inside inline attribute objects', () => {
    const input = [
        '<box@{ nested:object = { note:trimtick = > `',
        '    hello',
        '',
        '    world',
        '  ` } }:node>',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('<box@{nested:object = { note:trimtick = >` hello\\n\\n world` }}:node>'));
    const repeated = canonicalize(result.text);
    assert.deepEqual(repeated.errors, []);
    assert.equal(repeated.text, result.text);
});

test('compact multiline trimticks preserve payload indentation after tab-gutter trimming', () => {
    const input = 'a@{note:trimtick = >`\n\t first\n\t  second\n`}:number = 1';
    const result = canonicalize(input);

    assert.deepEqual(result.errors, []);
    assert.ok(result.text.includes('note:trimtick = >`\\t first\\n\\t  second`'));
    const lexed = tokenize(result.text);
    assert.deepEqual(lexed.errors, []);
    const parsed = parse(lexed.tokens);
    assert.deepEqual(parsed.errors, []);
    const note = parsed.document?.bindings[0]?.attributes[0]?.entries.get('note')?.value;
    assert.equal(note?.type, 'StringLiteral');
    assert.ok(note?.type === 'StringLiteral' && note.trimticks);
    assert.equal(note?.type === 'StringLiteral' ? note.value : undefined, ' first\n  second');

    const repeated = canonicalize(result.text);
    assert.deepEqual(repeated.errors, []);
    assert.equal(repeated.text, result.text);
});

test('compact trimticks preserve semantic leading blank lines', () => {
    const inputs = [
        'value:trimtick = >`\n\n\t alpha\n\tbeta\n`',
        'value:trimtick = >`\n\n\n\t alpha\n\tbeta\n`',
        'value@{note:trimtick = >`\n\n  alpha\n  beta\n`}:number = 1',
    ];

    for (const input of inputs) {
        const result = canonicalize(input);
        assert.deepEqual(result.errors, []);
        const repeated = canonicalize(result.text);
        assert.deepEqual(repeated.errors, []);
        assert.equal(repeated.text, result.text, input);
    }
});

test('block trimticks use canonical space indentation when payload begins with a space', () => {
    const result = canonicalize('c=>`\n  hello\n world\n hello\n`');

    assert.deepEqual(result.errors, []);
    assert.ok(result.text.includes('c = >`\n   hello\n  world\n  hello\n`'));
    assert.ok(!result.text.includes('\\t'));
    const repeated = canonicalize(result.text);
    assert.deepEqual(repeated.errors, []);
    assert.equal(repeated.text, result.text);
});

test('ordinary multiline backticks do not canonicalize as trimticks', () => {
    const result = canonicalize('value = `\nhello\n`');

    assert.deepEqual(result.errors, []);
    assert.ok(result.text.includes('value = "\\nhello\\n"'));
    assert.ok(!result.text.includes('value = >`'));
    const repeated = canonicalize(result.text);
    assert.deepEqual(repeated.errors, []);
    assert.equal(repeated.text, result.text);
});

test('preserves strict string and prose literal families across canonical round trips', () => {
    const input = [
        'aeon:mode = "strict"',
        'description:prose = >`approved`',
        'message:string = "first\\nsecond"',
    ].join('\n');
    const result = canonicalize(input);

    assert.deepEqual(result.errors, []);
    assert.ok(result.text.includes('description:prose = >`approved`'));
    assert.ok(result.text.includes('message:string = "first\\nsecond"'));

    const lexed = tokenize(result.text);
    assert.deepEqual(lexed.errors, []);
    const parsed = parse(lexed.tokens);
    assert.deepEqual(parsed.errors, []);
    const description = parsed.document?.bindings.find((binding) => binding.key === 'description');
    const message = parsed.document?.bindings.find((binding) => binding.key === 'message');
    assert.equal(description?.value.type, 'StringLiteral');
    assert.ok(description?.value.type === 'StringLiteral' && description.value.trimticks);
    assert.equal(message?.value.type, 'StringLiteral');
    assert.ok(message?.value.type === 'StringLiteral' && !message.value.trimticks);

    const repeated = canonicalize(result.text);
    assert.deepEqual(repeated.errors, []);
    assert.equal(repeated.text, result.text);
});

test('renders attributes in sorted order', () => {
    const input = 'title@{b="2", a="1"} = "Hello"';
    const result = canonicalize(input);
    assert.equal(result.errors.length, 0);
    const line = result.text.split('\n').find((l) => l.includes('title@{'));
    assert.equal(line, 'title@{a = "1", b = "2"} = "Hello"');
});

test('preserves structural identities before attributes and datatypes', () => {
    const input = [
        'items:list = [',
        '  \\B2\\@{source = "user"}:string = "green",',
        '  \\A1\\ = "red"',
        ']',
        'person = {',
        '  name\\N1\\@{source = "user"}:string = "Alice"',
        '}',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('items:list = [\\B2\\@{source = "user"}:string = "green", \\A1\\ = "red"]'));
    assert.ok(result.text.includes('name\\N1\\@{source = "user"}:string = "Alice"'));
});

test('canonicalizes nested node attribute values without truncation', () => {
    const input = [
        'd@{',
        '  <a(<a(<a()>)>)>',
        '}:string = "hello"',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('d@{<a(<a(<a>)>)>}:string = "hello"'));
});

test('canonicalizes structured header bindings with normal binding rules', () => {
    const input = [
        'aeon:header = {',
        '  \':\' = "hello"',
        '  mode:number = "strict"',
        '  a = { c:n = 0 }',
        '  b@{a:n = 2} = 2',
        '  n:list = [<a(<a(<a@{g:string = "h"}()>)>)>]',
        '}',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('  ":" = "hello"'));
    assert.ok(result.text.includes('  mode:number = "strict"'));
    assert.ok(result.text.includes('  a = {'));
    assert.ok(result.text.includes('    c:n = 0'));
    assert.ok(result.text.includes('  b@{a:n = 2} = 2'));
    assert.ok(result.text.includes('  n:list = ['));
    assert.ok(result.text.includes('<a@{g:string = "h"}>'));
});

test('rejects structured headers that appear after body bindings', () => {
    const input = [
        'app:object = {',
        '  name:string = "playground"',
        '}',
        'aeon:header = {',
        '  mode:string = "strict"',
        '}',
    ].join('\n');
    const result = canonicalize(input);

    assert.ok(result.errors.length > 0);
    assert.equal(result.errors[0]?.code, 'SYNTAX_ERROR');
});

test('does not leak shebang or host preamble directives into canonical output', () => {
    const input = '#!/usr/bin/env aeon\n//! format:aeon.test.v1\nvalue:number = 1';
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(!result.text.includes('#!/usr/bin/env aeon'));
    assert.ok(!result.text.includes('//! format:aeon.test.v1'));
    assert.ok(result.text.includes('value:number = 1'));
});

test('accepts a leading BOM in canonicalization and keeps it out of output', () => {
    const result = canonicalize('\uFEFF#!/usr/bin/env aeon\n//! format:aeon.test.v1\nvalue:number = 1');

    assert.equal(result.errors.length, 0);
    assert.ok(!result.text.includes('\uFEFF'));
    assert.ok(!result.text.includes('#!/usr/bin/env aeon'));
    assert.ok(!result.text.includes('//! format:aeon.test.v1'));
    assert.ok(result.text.includes('value:number = 1'));
});

test('indents multiline list items consistently', () => {
    const input = [
        'a = [',
        '  1,',
        '  { b = 2 },',
        '  [3, 4]',
        ']',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.equal(result.text.split('\n').slice(6).join('\n'), [
        'a = [',
        '  1,',
        '  {',
        '    b = 2',
        '  },',
        '  [',
        '    3,',
        '    4',
        '  ]',
        ']',
        '',
    ].join('\n'));
});

test('preserves padded base64url encoding literals in canonical output', () => {
    const result = canonicalize('aeon:mode = "transport"\npayload:base64 = &YWJjLQ==');

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('payload:base64 = &YWJjLQ=='));
});

test('quotes non-identifier attribute keys in canonical output and preserves round-trip parseability', () => {
    const input = 'a@{"x.y" = 1} = 2\nb = ~a.@.["x.y"]';
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('a@{"x.y" = 1} = 2'));
    assert.ok(result.text.includes('b = ~a.@.["x.y"]'));

    const relex = tokenize(result.text);
    assert.equal(relex.errors.length, 0);

    const reparsed = parse(relex.tokens);
    assert.equal(reparsed.errors.length, 0);
});

test('renders generic type annotations in core v1', () => {
    const input = 'coords:tuple<int32, int32> = (1, 2)';
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('coords:tuple<int32, int32> = (1, 2)'));
});

test('canonicalizes clarifier lists under the consumer-selected limit', () => {
    const input = 'grid:dim["x", "y"] = ^100x200y300';
    const result = canonicalize(input, { maxClarifierValues: 2 });

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('grid:dim["x", "y"] = ^100x200y300'));

    const relex = tokenize(result.text);
    assert.equal(relex.errors.length, 0);

    const reparsed = parse(relex.tokens, { maxClarifierValues: 2 });
    assert.equal(reparsed.errors.length, 0);
});

test('canonicalize preserves separator payload quoting without trimming raw segments', () => {
    const input = 'parts:sep["|"] = ^"hello world"|tail';
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('parts:sep["|"] = ^"hello world"|tail'));
});

test('canonicalize honors custom maxClarifierValues', () => {
    const input = 'grid:dim["x", "y"] = ^100x200y300';
    const result = canonicalize(input, { maxClarifierValues: 1 });

    assert.ok(result.errors.length > 0);
    assert.equal(result.errors[0]?.code, 'CLARIFIER_VALUES_EXCEEDED');
});

test('canonicalize honors custom maxAttributeDepth for nested attribute heads', () => {
    const input = 'f@{ns@{ns = "aeon"} = "aeon"} = "fractal"';

    const strictResult = canonicalize(input);
    assert.ok(strictResult.errors.length > 0);
    assert.equal(strictResult.errors[0]?.code, 'ATTRIBUTE_DEPTH_EXCEEDED');

    const relaxedResult = canonicalize(input, { maxAttributeDepth: 8 });
    assert.equal(relaxedResult.errors.length, 0);
    assert.ok(relaxedResult.text.includes('f@{ns@{ns = "aeon"} = "aeon"} = "fractal"'));
});

test('accepts generic type annotation syntax in core v1', () => {
    const input = 'coords:tuple<int32, int32> = [1, 2]';
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('coords:tuple<int32, int32> = [1, 2]'));
});

test('renders indexed reference paths in core v1', () => {
    const input = 'items = [10, 20]\nsecond = ~items[1]';
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('second = ~items[1]'));
});

test('renders stable core v1 canonical output for mixed tuple and indexed reference', () => {
    const input = [
        'target = [10, 20]',
        'mixed:tuple<int32, int32> = (1, 2)',
        'use = ~target[1]',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    const expected = [
        'aeon:header = {',
        '  encoding = "utf-8"',
        '  mode = "transport"',
        '  profile = "core"',
        '  version = "1.0"',
        '}',
        'mixed:tuple<int32, int32> = (1, 2)',
        'target = [10, 20]',
        'use = ~target[1]',
    ].join('\n') + '\n';
    assert.equal(result.text, expected);
});

test('renders time literals in canonical output', () => {
    const input = 'at:time = 09:30:00\nutc:time = 09:30:00Z\nlocal:time = 09:30:00+02:40';
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('at:time = 09:30:00'));
    assert.ok(result.text.includes('utc:time = 09:30:00Z'));
    assert.ok(result.text.includes('local:time = 09:30:00+02:40'));
});

test('sorts quoted keys deterministically by codepoint order', () => {
    const input = [
        'ref_source_str = "origin"',
        '"ref.dotted.key" = "dotted"',
        'ref_chain = 1',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    const lines = result.text.split('\n');
    const dotted = lines.findIndex((line) => line.startsWith('"ref.dotted.key" = '));
    const chain = lines.findIndex((line) => line.startsWith('ref_chain = '));
    assert.ok(dotted > -1 && chain > -1);
    assert.ok(dotted < chain);
});

test('canonicalize quotes non-identifier keys', () => {
    const input = [
        '"js#object.v1" = 2',
        '"display name" = "AEON"',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('"display name" = "AEON"'));
    assert.ok(result.text.includes('"js#object.v1" = 2'));
});

test('keeps underscore-prefixed keys bare canonically', () => {
    const input = ['"_" = 0', '"_hello" = 0'].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    const body = (result.text.split('}\n')[1] ?? '')
        .trim()
        .split('\n')
        .filter(Boolean);
    assert.deepEqual(body, ['_ = 0', '_hello = 0']);
});

test('sorts escaped quoted keys by decoded codepoint order', () => {
    const input = ['"e" = 0', '"\\n" = 0', '" " = 1', '"º" = 0'].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    const body = (result.text.split('}\n')[1] ?? '')
        .trim()
        .split('\n')
        .filter(Boolean);
    assert.deepEqual(body, ['"\\n" = 0', '" " = 1', 'e = 0', '"º" = 0']);
});

test('quotes non-identifier node heads canonically', () => {
    const input = ['<"a">', '<"\\n">', '<" ">', '<"º">'].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('<a>'));
    assert.ok(result.text.includes('<"\\n">'));
    assert.ok(result.text.includes('<" ">'));
    assert.ok(result.text.includes('<"º">'));
});

test('canonicalizes node introducer syntax', () => {
    const input = '<div:html(<span@{class="dark", id="text"}:node("hello", <br()>, "world")>)>';
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('<div:html('));
    assert.ok(result.text.includes('<span@{class = "dark", id = "text"}:node('));
    assert.ok(result.text.includes('<br>'));
});

test('canonicalizes empty nodes to shorthand', () => {
    const input = '<icon:node()>\n<badge@{tone="info"}:node()>';
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('<icon:node>'));
    assert.ok(result.text.includes('<badge@{tone = "info"}:node>'));
});

test('canonicalizes nested node, list, and tuple children inside node introducers', () => {
    const input = [
        '<b(<a(1,2,3)>)>',
        '<c([1,2])>',
        '<d((1,2))>',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('<b('));
    assert.ok(result.text.includes('  <a(1, 2, 3)>'));
    assert.ok(result.text.includes('<c('));
    assert.ok(result.text.includes('  [1, 2]'));
    assert.ok(result.text.includes('<d('));
    assert.ok(result.text.includes('  (1, 2)'));
});

test('canonicalizes anonymous typed values inside value containers', () => {
    const input = [
        '<page:node(',
        '  :string = "hello world"',
        '  <tag>',
        '  :int32 = 3',
        ')>',
        'values:list = [:int32 = 3, :string = "4"]',
        'pair:tuple = (:float64 = 10.5, :float64 = 2.0)',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes(':string = "hello world"'));
    assert.ok(result.text.includes(':int32 = 3'));
    assert.ok(result.text.includes('values:list = [:int32 = 3, :string = "4"]'));
    assert.ok(result.text.includes('pair:tuple = (:float64 = 10.5, :float64 = 2.0)'));
});

test('canonicalizes anonymous attributed values inside value containers', () => {
    const input = 'values:list = [@{unit:string = "cm"} = 3, @{precision:n = 2, unit:string = "cm"}:n = 4]';
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('@{unit:string = "cm"} = 3'));
    assert.ok(result.text.includes('@{precision:n = 2, unit:string = "cm"}:n = 4'));
});

test('canonicalizes quoted attribute selectors and root-prefixed attribute traversal', () => {
    const input = [
        'aeon:mode = "transport"',
        'a@{ meta = { deep = 1 } } = 3',
        'v = ~$.a.@.["meta"].["deep"]',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.equal(
        result.text,
        [
            'aeon:header = {',
            '  mode = "transport"',
            '}',
            'a@{meta = { deep = 1 }} = 3',
            'v = ~a.@.meta.deep',
        ].join('\n') + '\n'
    );
});

test('canonicalizes node head references inside attributes', () => {
    const input = [
        'aeon:mode = "custom"',
        'target:number = 1',
        '<panel@{ "z.k":lookup = ~$.target, alpha:number = 1 }:node(',
        '  <button@{ action:lookup = ~>$.target }:node>',
        ')>',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('target:number = 1'));
    assert.ok(result.text.includes('~target'));
    assert.ok(result.text.includes('~>target'));
    assert.ok(result.text.includes('<panel@{'));
    assert.ok(result.text.includes('<button@{action:lookup = ~>target}:node>'));
});

test('sorts nested object keys and preserves list item object ordering canonically', () => {
    const input = [
        'aeon:mode = "custom"',
        'config:object = {',
        '  zebra:number = 2,',
        '  alpha:object = { "z.k":number = 9, a:number = 1 },',
        '  items:list<object> = [',
        '    { y:number = 2, "a.b":number = 1 },',
        '    { beta:number = 2, alpha:number = 1 }',
        '  ]',
        '}',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.equal(
        result.text,
        [
            'aeon:header = {',
            '  mode = "custom"',
            '}',
            'config:object = {',
            '  alpha:object = {',
            '    a:number = 1',
            '    "z.k":number = 9',
            '  }',
            '  items:list<object> = [',
            '    {',
            '      "a.b":number = 1',
            '      y:number = 2',
            '    },',
            '    {',
            '      alpha:number = 1',
            '      beta:number = 2',
            '    }',
            '  ]',
            '  zebra:number = 2',
            '}',
        ].join('\n') + '\n'
    );
});

test('strips surrounding comments from multiline node layouts during canonicalization', () => {
    const input = [
        'aeon:mode = "custom"',
        '/* header note */',
        'target:number = 1',
        '<panel@{ meta:object = { deep:number = 1 } }:node(',
        '  <button@{ action:lookup = ~>$.target }:node> // trailing child comment',
        ')> // trailing node comment',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.equal(
        result.text,
        [
            'aeon:header = {',
            '  mode = "custom"',
            '}',
            'target:number = 1',
            '<panel@{meta:object = { deep:number = 1 }}:node(',
            '  <button@{action:lookup = ~>target}:node>',
            ')>',
        ].join('\n') + '\n'
    );
});

test('canonicalizes mixed clone and pointer references inside nested object and list containers', () => {
    const input = [
        'aeon:mode = "custom"',
        'target:number = 1',
        'bundle:object = {',
        '  refs:list<object> = [',
        '    { "z.k":lookup = ~$.target, ptr:lookup = ~>$.target },',
        '    { beta:lookup = ~$.target, "a.b":lookup = ~>$.target }',
        '  ],',
        '  meta:object = { "z.k":lookup = ~$.target, alpha:lookup = ~>$.target }',
        '}',
    ].join('\n');
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.equal(
        result.text,
        [
            'aeon:header = {',
            '  mode = "custom"',
            '}',
            'target:number = 1',
            'bundle:object = {',
            '  meta:object = {',
            '    alpha:lookup = ~>target',
            '    "z.k":lookup = ~target',
            '  }',
            '  refs:list<object> = [',
            '    {',
            '      ptr:lookup = ~>target',
            '      "z.k":lookup = ~target',
            '    },',
            '    {',
            '      "a.b":lookup = ~>target',
            '      beta:lookup = ~target',
            '    }',
            '  ]',
            '}',
        ].join('\n') + '\n'
    );
});

test('canonicalize rejects invalid non-introducer node syntax', () => {
    const input = 'content = div < ("hello")';
    const result = canonicalize(input);

    assert.ok(result.errors.length > 0);
});

test('canonicalizes toggle literals and preserves round-trip parseability', () => {
    const input = 'state:toggle = on';
    const result = canonicalize(input);

    assert.equal(result.errors.length, 0);
    assert.ok(result.text.includes('state:toggle = on'));

    const relex = tokenize(result.text);
    assert.equal(relex.errors.length, 0);

    const reparsed = parse(relex.tokens);
    assert.equal(reparsed.errors.length, 0);
});

test('emits aeon from plain object', () => {
    const emitted = emitFromObject({
        name: 'miss-monsoon',
        version: 1,
        settings: { targetLufs: -14 },
        albums: [
            { id: 'abc', songs: ['track-a', 'track-b'] },
        ],
    }, {
        target: 'legacy', includeHeader: true,
    });

    assert.equal(emitted.errors.length, 0);
    assert.ok(emitted.text.includes('aeon:header = {'));
    assert.ok(emitted.text.includes('name = "miss-monsoon"'));
    assert.ok(emitted.text.includes('settings = {'));
    assert.ok(emitted.text.includes('targetLufs = -14'));
    assert.ok(emitted.text.includes('albums = ['));
});

test('emitter quotes non-identifier keys', () => {
    const emitted = emitFromObject({
        'js#object.v1': 3,
        'display name': 'AEON',
    });

    assert.equal(emitted.errors.length, 0);
    assert.ok(emitted.text.includes('"display name" = "AEON"'));
    assert.ok(emitted.text.includes('"js#object.v1" = 3'));
});

test('emitter fails closed on unsupported values', () => {
    const emitted = emitFromObject({
        valid: 1,
        invalid: null,
    });

    assert.equal(emitted.text, '');
    assert.equal(emitted.errors.length, 1);
    assert.equal(emitted.errors[0]?.code, 'UNSUPPORTED_VALUE');
    assert.equal(emitted.errors[0]?.path, '$.invalid');
});
