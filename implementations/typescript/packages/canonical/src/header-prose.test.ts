import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalizeHeaderProse, gpCoveredBytes, gpCoveredStream, reconstructHeaderProse, type DocumentOutput } from './index.js';

function check(out: DocumentOutput, expected: string) {
    assert.ok(out.ok, JSON.stringify(out));
    assert.equal(out.text, expected);
    assert.deepEqual(out.bytes, new TextEncoder().encode(expected));
    assert.deepEqual(canonicalizeHeaderProse(out.bytes), out);
}

test('revised canonical output retains authored omissions, intrinsic heads and structural whitespace', () => {
    check(canonicalizeHeaderProse(''), '');
    check(canonicalizeHeaderProse(':profile="core"\nx=>`  A \n\n  B`'),
        ':aeon = {\n  profile:string = "core"\n}\n\nx = >`\n  A \n  \n  B\n`\n');
    check(canonicalizeHeaderProse(':aeon={profile="core"}'), ':aeon = {\n  profile = "core"\n}\n');
    check(canonicalizeHeaderProse('z@{a=>`A\\nB`}=1,a=~z'), 'z@{a = >`A\\nB`} = 1\na = ~z\n');
    check(canonicalizeHeaderProse('x=[:prose=>`a\\nb`,2]'), 'x = [\n  :prose = >`\n    a\n    b\n  `,\n  2\n]\n');
});

test('prose reconstruction keeps nested heads and refuses to repair non-fixed payloads', () => {
    check(reconstructHeaderProse([
        { header: '$.x', kind: 'NodeLiteral', tag: 'x' },
        { header: '$.x.@.p', kind: 'ProseLiteral', value: 'Hello\nworld' },
        { header: '$.x[0]', kind: 'StringLiteral', value: 'Hello' },
    ]), ':aeon = {\n  <x@{p = >`Hello\\nworld`}("Hello")>\n}\n');
    for (const out of [
        reconstructHeaderProse([{ path: '$.x', kind: 'ProseLiteral', value: ' hello' }]),
        reconstructHeaderProse([{ header: '$.profile', kind: 'ProseLiteral', value: 'core' }]),
        canonicalizeHeaderProse(':mode=|strict|,x=1', { mode: 'transport' }),
        canonicalizeHeaderProse('z=1,a=~z', { maxOrderingEdges: 0 }),
        canonicalizeHeaderProse(Uint8Array.of(0xff)),
    ]) {
        assert.equal(out.ok, false);
        assert.equal('bytes' in out || 'text' in out, false);
    }
});

test('GP excludes only the validated final envelope and never hashes a failed claim', () => {
    const envelope = '"aeon:envelope":securityEnvelope={}';
    check(gpCoveredBytes(envelope), '');
    check(gpCoveredBytes('"aeon:envelope":securityEnvelope<string>={}'), '');
    check(gpCoveredBytes(':version=^1.0\n' + envelope + ' // final'), ':aeon = {\n  version:kadot = ^1.0\n}\n');
    check(gpCoveredBytes('x={"aeon:envelope"=2}'), 'x = {\n  "aeon:envelope" = 2\n}\n');
    for (const source of [envelope + ',', envelope + ' // comment\n,', envelope + ',x=2',
        '"aeon:envelope":securityEnvelope=1', ':mode=|strict|,x=1']) {
        const out = gpCoveredBytes(source, { mode: 'transport' });
        assert.equal(out.ok, false, source);
        assert.equal('bytes' in out, false);
    }
});

test('GP checks the original order and complete document context of a portable stream', () => {
    const context = { projection: 'aeon.document.v1' };
    const z = { path: '$.z', kind: 'NumberLiteral', value: '1' };
    const envelope = { path: '$.["aeon:envelope"]', kind: 'ObjectNode',
        datatype: 'securityEnvelope', generics: [], clarifiers: [] };
    const events = [z, envelope];
    check(gpCoveredStream({ context, events }), 'z = 1\n');
    for (const stream of [
        { context, events: [envelope, z] },
        { context: {}, events },
        { context: { ...context, profile: 'aes.partial.v1' }, events },
        { context, events, unexpected: true },
    ]) assert.equal(gpCoveredStream(stream).ok, false);
});

test('reconstruction preserves reserved nulls and distinct quoted reasons beside prose', () => {
    check(reconstructHeaderProse([
        { header: '$.summary', kind: 'ProseLiteral', value: 'Hello' },
        { path: '$.x', kind: 'NullLiteral', value: 'none' },
        { path: '$.y', kind: 'NullLiteral', value: 'missing' },
    ]), ':aeon = {\n  summary = >`Hello`\n}\n\nx = !none\ny = !"missing"\n');
});

test('canonical and GP replay permit layout expansion past the source byte budget', () => {
    const source = 'x=>`😀`';
    const bytes = new TextEncoder().encode(source);
    for (const emit of [canonicalizeHeaderProse, gpCoveredBytes]) {
        for (const input of [source, bytes]) {
            const rejected = emit(input, { maxInputBytes: bytes.length - 1 });
            assert.ok(!rejected.ok);
            assert.equal(rejected.error.code, 'INPUT_SIZE_EXCEEDED');
            check(emit(input, { maxInputBytes: bytes.length }), 'x = >`😀`\n');
        }
    }
});

test('wide prose renders in headers and nested collections beyond JS call argument limits', () => {
    const count = 130_001;
    const prose = '>`a' + '\na'.repeat(count - 1) + '`';
    const source = ':summary=' + prose + '\nx=[{y=' + prose + '}]';
    const result = canonicalizeHeaderProse(source);
    assert.ok(result.ok);
    assert.equal(result.text, ':aeon = {\n  summary = >`\n' + '    a\n'.repeat(count)
        + '  `\n}\n\nx = [\n  {\n    y = >`\n' + '      a\n'.repeat(count) + '    `\n  }\n]\n');
});
