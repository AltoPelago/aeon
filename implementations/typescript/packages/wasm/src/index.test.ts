import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import referenceOrderFixturesBaseline from '../../../../../test-fixtures/reference-authored-order.json' with { type: 'json' };
import referenceOrderFixturesRevised from '../../../../../test-fixtures/reference-authored-order-tagged-nodes.json' with { type: 'json' };
import renderingFixturesBaseline from '../../../../../test-fixtures/canonical-rendering-boundaries.json' with { type: 'json' };
import renderingFixturesRevised from '../../../../../test-fixtures/canonical-rendering-boundaries-tagged-nodes.json' with { type: 'json' };
import numericClarifiers from '../../../../../test-fixtures/numeric-clarifiers.json' with { type: 'json' };
import genericArguments from '../../../../../test-fixtures/datatype-generic-arguments.json' with { type: 'json' };
import nodeBindingGenerics from '../../../../../test-fixtures/node-binding-generics-tagged-nodes.json' with { type: 'json' };
import transportGenerics from '../../../../../test-fixtures/transport-generic-arguments.json' with { type: 'json' };
import radixBases from '../../../../../test-fixtures/radix-bases.json' with { type: 'json' };
import datatypeNames from '../../../../../test-fixtures/radix-datatype-names.json' with { type: 'json' };
import gpRadixContexts from '../../../../../test-fixtures/gp-radix-contexts-tagged-nodes.json' with { type: 'json' };
import gpAttributeFixturesBaseline from '../../../../../test-fixtures/gp-attribute-clarifiers.json' with { type: 'json' };
import gpAttributeFixturesRevised from '../../../../../test-fixtures/gp-attribute-clarifiers-tagged-nodes.json' with { type: 'json' };
import gpTagHeadFixtures from '../../../../../test-fixtures/gp-tag-head-clarifiers-tagged-nodes.json' with { type: 'json' };
import gpDatatypeGenericsBaseline from '../../../../../test-fixtures/gp-datatype-generics.json' with { type: 'json' };
import gpDatatypeGenericsRevised from '../../../../../test-fixtures/gp-datatype-generics-tagged-nodes.json' with { type: 'json' };
import propertyLiterals from '../../../../../test-fixtures/property-address-literals.json' with { type: 'json' };

import {
  loadAeonWasm,
  canonicalize,
  type CanonicalizeOptions,
  TelexWasmError,
  type AeonStreamBatch,
  type EventSummary,
} from './index.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function overlayFixtures<T extends { id: string }>(baseline: readonly T[], revised: readonly T[]): T[] {
  const revisedById = new Map(revised.map(fixture => [fixture.id, fixture]));
  return baseline.map(fixture => revisedById.get(fixture.id) ?? fixture);
}

const referenceOrderFixtures = overlayFixtures<{
  id: string;
  source: string;
  errors: string[];
  maxAttributeDepth?: number;
}>(referenceOrderFixturesBaseline, referenceOrderFixturesRevised);
const renderingFixtures = overlayFixtures(renderingFixturesBaseline, renderingFixturesRevised);
const gpAttributeFixtures = overlayFixtures(gpAttributeFixturesBaseline, gpAttributeFixturesRevised);
const gpDatatypeGenerics = overlayFixtures(gpDatatypeGenericsBaseline, gpDatatypeGenericsRevised);

const retiredPropertyAddresses = new Set([
  '$.*&headTag("book")',
  String.raw`?&headTag("\u{1F600}")`,
]);
const currentPropertyAddresses = propertyLiterals.addresses
  .map((address, index) => ({ address, canonical: propertyLiterals.canonical[index]! }))
  .filter(({ address }) => !retiredPropertyAddresses.has(address));


test('structured-comment stream limits preserve exact bounds and rejection precedence', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const channels = [['/#', '#/'], ['/@', '@/'], ['/?', '?/'], ['/{', '}/'], ['/[', ']/'], ['/(', ')/']];
  for (const [open, close] of channels) {
    for (const payload of ['', '\n', '\n'.repeat(8), '\n' + close![0], 'é\r\n']) {
      const source = `a=1${payload ? ' ' : '\n'}${open}${payload}${close}b=2`;
      const options = {validationMode: 'loose' as const, maxStructuredCommentCharacters: [...payload].length};
      const expected = runtime.processAeon(source, {...options, finalize: false});
      assert.deepEqual(expected.errors, [], source);
      const bytes = new TextEncoder().encode(source);
      for (let split = 0; split <= bytes.length; split++) {
        const stream = runtime.createAeonStream(options);
        assert.equal(stream.push(bytes.slice(0, split)).accepted, true);
        assert.equal(stream.push(bytes.slice(split)).accepted, true);
        assert.equal(stream.finish().accepted, true);
        const events: EventSummary[] = [];
        while (true) {
          const batch = stream.pullBatch();
          if (batch === null) break;
          events.push(...batch.events);
        }
        const terminal = stream.takeTerminal();
        assert.equal(terminal.status, 'accepted', `${source} split=${split}`);
        assert.deepEqual(terminal.errors, []);
        assert.deepEqual(events, expected.events);
      }
    }
    for (const width of [4096, 8192]) {
      for (const closed of [false, true]) {
        const stream = runtime.createAeonStream({validationMode: 'loose', maxInputBytes: 32768,
          maxStructuredCommentCharacters: 8, maxEvents: 1, maxBatchEvents: 1, maxPendingBatches: 1});
        assert.equal(stream.push(new TextEncoder().encode(open)).accepted, true);
        for (let offset = 0; offset < width; offset += 16) {
          assert.equal(stream.push(new TextEncoder().encode('\n'.repeat(16))).accepted, true);
        }
        if (closed) assert.equal(stream.push(new TextEncoder().encode(close)).accepted, true);
        assert.equal(stream.finish().accepted, true);
        const terminal = stream.takeTerminal();
        assert.equal(terminal.status, 'invalidated');
        assert.equal(terminal.errors[0]?.code, closed
          ? 'MAX_STRUCTURED_COMMENT_CHARACTERS_EXCEEDED' : 'UNTERMINATED_BLOCK_COMMENT');
        assert.equal(terminal.exposedEventCount, 0);
      }
    }
  }
});

test('committed WASM retains physical block-comment newlines across APIs and byte splits', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const control = runtime.canonicalize('a=1\nb=2');
  assert.deepEqual(control.errors, []);
  for (const [open, close] of [['/*', '*/'], ['/#', '#/'], ['/@', '@/'], ['/?', '?/'], ['/{', '}/'], ['/[', ']/'], ['/(', ')/']]) {
    for (const newline of ['\n', '\r\n']) {
      const source = `a=1 ${open}é${newline}${close}b=2`;
      const expected = runtime.processAeon(source, {validationMode: 'loose', finalize: false});
      assert.deepEqual(expected.errors, [], source);
      assert.deepEqual(runtime.canonicalize(source), control, source);
      const bytes = new TextEncoder().encode(source);
      for (let split = 0; split <= bytes.length; split++) {
        const stream = runtime.createAeonStream({validationMode: 'loose'});
        assert.equal(stream.push(bytes.slice(0, split)).accepted, true);
        assert.equal(stream.push(bytes.slice(split)).accepted, true);
        assert.equal(stream.finish().accepted, true);
        const events: EventSummary[] = [];
        while (true) {
          const batch = stream.pullBatch();
          if (batch === null) break;
          events.push(...batch.events);
        }
        const terminal = stream.takeTerminal();
        assert.equal(terminal.status, 'accepted', `${source} split=${split}`);
        assert.deepEqual(terminal.errors, []);
        assert.deepEqual(events, expected.events);
      }
    }
    for (const payload of ['', '\r', String.raw`\n`, '\u2028', '\u2029']) {
      const source = `a=1 ${open}${payload}${close}b=2`;
      assert.ok(runtime.processAeon(source, {validationMode: 'loose'}).errors.length > 0, source);
      assert.ok(runtime.canonicalize(source).errors.length > 0, source);
    }
  }
});

test('generated WASM preserves inert property address payloads through process, canonical and Telex APIs', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  for (const { address, canonical: expected } of currentPropertyAddresses) {
    const source = `p:sansa=${address}// outside\nx=1`;
    const result = runtime.processAeon(source, {validationMode: 'loose'});
    assert.deepEqual(result.errors, [], address);
    assert.equal(result.events[0]?.valueType, 'SansaAddressLiteral');
    assert.equal((result.finalized.document as {p: string}).p, expected);
    const canonical = runtime.canonicalize(source);
    assert.deepEqual(canonical.errors, []);
    assert.deepEqual(runtime.canonicalize(canonical.text), canonical);
    assert.equal((runtime.processAeon(canonical.text, {validationMode: 'loose'}).finalized.document as {p: string}).p, expected);
    const payload = Array.from(expected, scalar => `\\u{${scalar.codePointAt(0)!.toString(16).padStart(6, '0')}}`).join('');
    const telex = `telex.aes=1\n\npath=$.p\nkind=SansaAddressLiteral\nvalue=${payload}\n`;
    assert.equal(runtime.validateTelex(telex).valid, true);
    const normalized = runtime.canonicalizeTelex(telex);
    assert.equal(runtime.canonicalizeTelex(normalized), normalized);
    assert.equal((runtime.materializeTelex(normalized).document as {p: string}).p, expected);
  }
});

test('generated WASM streams property quoted payloads at every UTF-8 byte boundary', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  for (const { address } of currentPropertyAddresses) {
    const source = `p:sansa=${address}/* outside */\nx=1`;
    const expected = runtime.processAeon(source, {validationMode: 'loose', finalize: false});
    assert.deepEqual(expected.errors, []);
    const bytes = new TextEncoder().encode(source);
    for (let split = 0; split <= bytes.length; split++) {
      const stream = runtime.createAeonStream({validationMode: 'loose'});
      assert.equal(stream.push(bytes.slice(0, split)).accepted, true);
      assert.equal(stream.push(bytes.slice(split)).accepted, true);
      assert.equal(stream.finish().accepted, true);
      const events: EventSummary[] = [];
      while (true) {
        const batch = stream.pullBatch();
        if (batch === null) break;
        events.push(...batch.events);
      }
      const terminal = stream.takeTerminal();
      assert.equal(terminal.status, 'accepted', `${address} split=${split}`);
      assert.deepEqual(terminal.errors, []);
      assert.deepEqual(events, expected.events);
    }
  }
});

test('generated WASM rejects malformed properties and keeps references structural', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  for (const source of [
    ...[...propertyLiterals.invalid, ...retiredPropertyAddresses].map(address => `p:sansa=${address}`),
    ...propertyLiterals.addresses.flatMap(address => ['~', '~>'].map(marker => `copy=${marker}${address}`)),
  ]) {
    const result = runtime.processAeon(source, {validationMode: 'none'});
    assert.ok(result.errors.length > 0, source);
    assert.deepEqual(result.events, []);
    const canonical = runtime.canonicalize(source);
    assert.ok(canonical.errors.length > 0);
    assert.equal(canonical.text, '');
  }
});

test('WASM header summaries preserve declared IDs in the selected plane', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const source = 'aeon:header={value\\head\\=1}\n"aeon:value"\\body\\=2';
  for (const [scope, identities] of [
    ['header', ['head']], ['payload', ['body']], ['full', ['head', 'body']],
  ] as const) {
    const result = runtime.processAeon(source, { validationMode: 'loose', finalizeScope: scope });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.events.map(event => event.structuralId), identities);
  }
});

test('committed WASM standalone and process defaults are reference-safe with explicit legacy', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const source = 'z=1\na=~z';
  const resultDefault = runtime.canonicalize(source);
  const legacy = runtime.canonicalize(source, { ordering: 'lexical-v1' });
  assert.deepEqual(legacy.errors, []);
  assert.ok(legacy.text.endsWith('a = ~z\nz = 1\n'));
  assert.deepEqual(runtime.canonicalize(source, { ordering: 'lexical-v1' }), legacy);
  assert.deepEqual(resultDefault, runtime.canonicalize(source, { ordering: 'reference-safe-v1' }));
  assert.ok(resultDefault.text.endsWith('z = 1\na = ~z\n'));
  assert.equal(runtime.processAeon(source, { validationMode: 'none' }).canonical.text, resultDefault.text);
  assert.equal(runtime.processAeon(source, { validationMode: 'loose', finalize: false }).canonical.text, '');
  const options = { ordering: 'reference-safe-v1' as const };
  const result = runtime.canonicalize('d=3\nc=2\nb=~c\na=1', options);
  assert.deepEqual(result.errors, []);
  assert.ok(result.text.endsWith('a = 1\nc = 2\nb = ~c\nd = 3\n'));
  assert.deepEqual(await canonicalize('d=3\nc=2\nb=~c\na=1', options), result);
});

test('committed WASM reports one opt-in newline advisory without changing canonical results', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const literal = '"é\\r\\nvalue"';
  const source = '\uFEFF' + 'field:list<sep[' + literal + ']> = [^a.b]\r\npayload = "other\\rvalue"';
  const options = { warnNewlines: true };
  const { warnings, ...result } = runtime.canonicalize(source, options);
  assert.deepEqual(result, runtime.canonicalize(source));
  assert.deepEqual(result.errors, []);
  assert.equal(warnings?.length, 1);
  const warning = warnings?.[0];
  assert.ok(warning);
  assert.equal(warning.code, 'CANONICAL_NON_LF_NEWLINE');
  assert.equal(warning.severity, 'warning');
  const bytes = Buffer.from(source);
  assert.equal(bytes.subarray(warning.span.start.offset, warning.span.end.offset).toString(), literal);
  assert.deepEqual(await canonicalize(source, options), { ...result, warnings });
  assert.equal(runtime.canonicalize(result.text, options).text, result.text);
  for (const control of ['payload="a\\nb"\r\n', 'payload="a\\rb"\nmissing=~unknown']) {
    assert.deepEqual(runtime.canonicalize(control, options), runtime.canonicalize(control));
  }
  assert.throws(() => runtime.canonicalize(source, { warnNewlines: 1 } as unknown as CanonicalizeOptions), TypeError);
});

test('committed WASM canonical source and ordering failures have no partial text', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  for (const [source, code] of [['a=~z\nz=1', 'FORWARD_REFERENCE'], ['a=~missing', 'MISSING_REFERENCE_TARGET'], ['a=~a', 'SELF_REFERENCE']]) {
    const result = runtime.canonicalize(source!);
    assert.equal(result.text, '');
    assert.equal(result.errors[0]?.code, code);
    assert.equal(result.errors[0]?.path, '$.a');
    const process = runtime.processAeon(source!, { validationMode: 'none' });
    assert.equal(process.canonical.text, '');
    assert.ok(process.errors.some(error => error.code === code));
  }
  const result = runtime.canonicalize('z=1\na=~z', { ordering: 'reference-safe-v1', maxOrderingEdges: 0 });
  assert.equal(result.text, '');
  assert.equal(result.errors[0]?.code, 'CANONICAL_ORDERING_LIMIT_EXCEEDED');
  assert.equal(result.errors[0]?.phase, null);
  assert.deepEqual(runtime.canonicalize('z=1\na={b=~z,c=~>z}', { ordering: 'reference-safe-v1', maxOrderingEdges: 1 }).errors, []);
});

test('WASM process canonicalization honors configured metadata limits', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const source = 'a@{z@{x=1}=1,b=~a.@.z.@.x}=0';
  assert.equal(runtime.processAeon(source, { validationMode: 'none' }).canonical.text, '');
  const result = runtime.processAeon(source, { validationMode: 'none', maxAttributeDepth: 2 });
  assert.deepEqual(result.errors, []);
  assert.equal(result.canonical.text, runtime.canonicalize(source, { maxAttributeDepth: 2 }).text);
});

test('WASM process input budget does not become a canonical output budget', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const result = runtime.processAeon('a=1', { validationMode: 'none', maxInputBytes: 3 });
  assert.deepEqual(result.errors, []);
  assert.ok(result.canonical.text.endsWith('a = 1\n'));
  assert.equal(runtime.processAeon('a=1', { validationMode: 'none', maxInputBytes: 2 }).canonical.text, '');
});

test('committed WASM canonicalization is Core-only and preserves metadata/literal boundaries', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const options = { ordering: 'reference-safe-v1' as const, maxAttributeDepth: 2 };
  const gpSource = 'aeon:profile="aeon.gp.profile.v1"\nx:radix[2.0000000000000001]=%1';
  assert.deepEqual(runtime.canonicalize(gpSource, options).errors, []);
  assert.ok(runtime.processAeon(gpSource, { validationMode: 'loose', finalize: false }).errors.some(error => error.code === 'PROFILE_DATATYPE_CLARIFIER_INVALID'));
  for (const fixture of renderingFixtures) {
    const result = runtime.canonicalize(fixture.source, options);
    assert.deepEqual(result.errors, [], fixture.id);
    assert.ok(result.text.includes(fixture.fragment), fixture.id);
    assert.deepEqual(runtime.canonicalize(result.text, options), result, fixture.id);
  }
  const deep = 'a@{z@{x=1}=1,b=~a.@.z.@.x}=0';
  assert.equal(runtime.canonicalize(deep, { ordering: 'reference-safe-v1' }).text, '');
  assert.deepEqual(runtime.canonicalize(deep, options).errors, []);
});

test('WASM canonical options are checked before JSON conversion and read once', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  for (const key of ['maxOrderingEdges', 'maxAttributeDepth']) {
    for (const value of [-1, 0.5, NaN, Infinity, 2 ** 32, Number.MAX_SAFE_INTEGER, true, false, null, '1']) {
      assert.throws(() => runtime.canonicalize('a=1', { [key]: value } as CanonicalizeOptions), RangeError, `${key}=${String(value)}`);
    }
  }
  assert.throws(() => runtime.canonicalize('a=1', { ordering: 'unknown' } as unknown as CanonicalizeOptions), RangeError);
  assert.throws(() => runtime.canonicalize('a=1', { maxOrderEdges: 1 } as CanonicalizeOptions), TypeError);
  for (const value of [null, [], 1, true, 'reference-safe-v1']) {
    assert.throws(() => runtime.canonicalize('a=1', value as CanonicalizeOptions), TypeError);
  }
  let reads = 0;
  const inherited = Object.create({ get ordering() { reads += 1; return 'reference-safe-v1'; } }) as CanonicalizeOptions;
  assert.ok(runtime.canonicalize('z=1\na=~z', inherited).text.endsWith('z = 1\na = ~z\n'));
  assert.equal(reads, 1);
  assert.deepEqual(runtime.canonicalize('a=1', { ordering: 'reference-safe-v1', maxOrderingEdges: 0xffff_ffff, maxAttributeDepth: 0 }).errors, []);
});

test('generated WASM canonical export rejects invalid raw options independently', async () => {
  const generated = await import('../pkg/aeon_wasm.js');
  await generated.default({ module_or_path: readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')) });
  for (const options of ['{"ordering":"unknown"}', '{"maxOrderingEdges":4294967296}', '{"maxOrderingEdges":true}', '{"maxAttributeDepth":null}', '{"unexpected":1}', 'null', '[]']) {
    assert.throws(() => generated.canonicalize_aeon('a=1', options));
  }
});

test('generated WASM observes each explicit input during overlapping initialization', async () => {
  const rawUrl = new URL('../pkg/aeon_wasm.js', import.meta.url);
  rawUrl.searchParams.set('test', 'overlapping-init');
  const { default: init, initSync, AeonStream } = await import(rawUrl.href) as typeof import('../pkg/aeon_wasm.js');
  const bytes = readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm'));
  const inputError = new Error('Explicit WASM input failed');
  const first = init({ module_or_path: bytes });
  const emptyModule = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
  assert.throws(() => initSync({ module: emptyModule }), TypeError);
  // Export a start function with an unreachable instruction.
  const trappingStartup = Uint8Array.of(
    ...emptyModule, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0,
    7, 20, 1, 16, ...new TextEncoder().encode('__wbindgen_start'), 0, 0,
    10, 5, 1, 3, 0, 0, 11,
  );
  assert.throws(() => initSync({ module: trappingStartup }), { name: 'RuntimeError' });
  const shared = init();
  const rejected = assert.rejects(
    init({ module_or_path: Promise.reject(inputError) }),
    error => error === inputError,
  );
  let supplyBytes!: (value: Uint8Array) => void;
  const later = init({ module_or_path: new Promise<Uint8Array>(resolve => { supplyBytes = resolve; }) });
  let supplyIncompatible!: (value: Uint8Array) => void;
  const incompatible = assert.rejects(init({
    module_or_path: new Promise<Uint8Array>(resolve => { supplyIncompatible = resolve; }),
  }), TypeError);
  const [firstExports, sharedExports] = await Promise.all([first, shared, rejected]);
  assert.equal(firstExports, sharedExports);

  const stream = new AeonStream('{}');
  try {
    assert.equal(JSON.parse(stream.pushString('x:int32 = 1\n')).accepted, true);
    // A valid empty module can instantiate, but cannot initialize these bindings.
    supplyIncompatible(emptyModule);
    await incompatible;
    supplyBytes(bytes);
    assert.equal(await later, firstExports);
    stream.finish();
    assert.equal(JSON.parse(stream.pullBatch()).events[0].path, '$.x');
    assert.equal(JSON.parse(stream.takeTerminal()).status, 'accepted');
  } finally {
    stream.free();
  }
});

test('committed WASM JSON-escapes control keys in Core event and reference paths', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  for (let code = 0; code < 32; code += 1) {
    const key = `z${String.fromCharCode(code)}`;
    const quoted = JSON.stringify(key);
    const source = `${quoted}=1\ncopy=~[${quoted}]`;
    const result = runtime.processAeon(source, { validationMode: 'loose', finalize: false });
    assert.deepEqual(result.errors, [], source);
    assert.equal(result.events[0]?.path, `$.[${quoted}]`, source);
    assert.equal(result.events[1]?.path, '$.copy', source);
    assert.equal(result.events[1]?.valueType, 'CloneReference', source);
  }
});

test('generated WASM rejects literal Telex generics and retains exact recursive clarifiers', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const wire = (datatype: string): string => `telex.aes=1\n\npath=$.a\nkind=NumberLiteral\ndatatype=${datatype}\nvalue=0\n`;
  for (const datatype of transportGenerics.invalid_datatypes) {
    for (const operation of [runtime.validateTelex, runtime.canonicalizeTelex, runtime.materializeTelex]) {
      assert.throws(() => operation(wire(datatype)), (error: unknown) => error instanceof TelexWasmError
        && error.code === 'TELEX_INVALID_DATATYPE' && error.line === 5, datatype);
    }
  }
  const source = wire(transportGenerics.valid_datatype);
  assert.equal(runtime.validateTelex(source).valid, true);
  assert.equal(runtime.canonicalizeTelex(source), source);
  assert.deepEqual(runtime.materializeTelex(source).document, { a: 0 });
});

test('generated wasm validates GP datatype claims in one-shot and every two-chunk split', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  for (const validationMode of ['loose', 'strict'] as const) {
    const options = { validationMode, datatypePolicy: 'allow_custom', maxAttributeDepth: 2, maxClarifierValues: 2 } as const;
    const fixtures = validationMode === 'strict' ? gpTagHeadFixtures : [...gpAttributeFixtures, ...gpTagHeadFixtures, ...gpDatatypeGenerics];
    for (const fixture of fixtures) {
      assert.deepEqual(runtime.processAeon(fixture.source, { ...options, finalize: false }).errors, [], fixture.id);
      const unrestricted = `aeon:profile="set.to.eleven.v1"\n${fixture.source}`;
      assert.deepEqual(runtime.processAeon(unrestricted, { ...options, finalize: false }).errors, [], fixture.id);
      for (const [source, expected] of [
        [`aeon:profile="aeon.gp.profile.v1"\n${fixture.source}`, fixture.errors],
        [`${fixture.source}\naeon:profile="aeon.gp.profile.v1"`, []],
      ] as const) {
        const result = runtime.processAeon(source, { ...options, finalize: false });
        assert.deepEqual(result.errors.map(({ code, path }) => ({ code, path })), expected, source);
        for (let split = 0; split <= source.length; split += 1) {
          const stream = runtime.createAeonStream(options);
          const drain = () => { while (stream.pullBatch() !== null) { /* drain provisional events */ } };
          assert.equal(stream.push(source.slice(0, split)).accepted, true);
          drain();
          assert.equal(stream.push(source.slice(split)).accepted, true);
          drain();
          assert.equal(stream.finish().accepted, true);
          drain();
          const terminal = stream.takeTerminal();
          assert.equal(terminal.status, expected.length ? 'invalidated' : 'accepted', `${source}, ${validationMode}, split=${split}`);
          assert.deepEqual(terminal.errors.map(({ code, path }) => ({ code, path })), expected, `${source}, ${validationMode}, split=${split}`);
        }
      }
    }
  }
});

test('generated wasm GP checks exact numeric radix values across binding, generic and item contexts', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  for (const { literal, base } of radixBases.filter(f => f.testSource)) {
    for (const { before, after } of gpRadixContexts) {
      const source = `${before}${literal}${after}`;
      const core = runtime.processAeon(source, { validationMode: 'strict', finalize: false });
      assert.deepEqual(core.errors, [], source);
      const result = runtime.processAeon(`aeon:profile="aeon.gp.profile.v1"\n${source}`, { validationMode: 'strict', finalize: false });
      assert.deepEqual(result.errors.map(d => d.code), base === null ? ['PROFILE_DATATYPE_CLARIFIER_INVALID'] : [], source);
    }
  }
  for (const [literal, valid] of [['2.00', true], ['2e0', true], ['2.0000000000000001', false]] as const) {
    const source = `aeon:profile="aeon.gp.profile.v1"\nmask:radix[${literal}]=%1`;
    for (let split = 0; split <= source.length; split += 1) {
      const stream = runtime.createAeonStream({ validationMode: 'strict' });
      assert.equal(stream.push(source.slice(0, split)).accepted, true);
      assert.equal(stream.push(source.slice(split)).accepted, true);
      assert.equal(stream.finish().accepted, true);
      while (stream.pullBatch() !== null) { /* drain provisional events */ }
      const terminal = stream.takeTerminal();
      assert.equal(terminal.status, valid ? 'accepted' : 'invalidated', `${literal}, split=${split}`);
      if (!valid) assert.deepEqual(terminal.errors.map(d => d.code), ['PROFILE_DATATYPE_CLARIFIER_INVALID']);
    }
  }
});

test('generated wasm keeps custom mixed-case radix names unspecified in both finalizers', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  for (const { datatype, base, invalid, gpClarifiersDisallowed } of datatypeNames) {
    if (gpClarifiersDisallowed) {
      const profile = runtime.processAeon('aeon:profile="aeon.gp.profile.v1"\nmask:' + datatype + '=%1',
        { validationMode: 'strict', finalize: false });
      assert.deepEqual(profile.errors.map(d => d.code), ['PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED'], datatype);
    }
    for (const [payload, digit] of [['1', 1], ['A', 10], ['G', 16], ['f', 41]] as const) {
      const source = `mask:${datatype}=%${payload}`;
      assert.deepEqual(runtime.processAeon(source, { validationMode: 'strict', datatypePolicy: 'allow_custom', finalize: false }).errors, [], source);
      const legacy = runtime.processAeon(source, { validationMode: 'strict', datatypePolicy: 'allow_custom' });
      const portable = runtime.materializeTelex(`telex.aes=1\n\npath=$.mask\nkind=RadixLiteral\ndatatype=${datatype}\nvalue=${payload}\n`, { finalizeMode: 'strict' });
      const expected = invalid || (base !== null && digit >= base);
      assert.equal(legacy.errors.some(d => d.code === 'FINALIZE_INVALID_RADIX_BASE'), expected, source);
      assert.equal(portable.meta.errors.some(d => d.code === 'FINALIZE_INVALID_RADIX_BASE'), expected, source);
      assert.deepEqual(portable.document, legacy.finalized.document, source);
    }
  }
});

test('generated wasm agrees on exact radix bases in source and portable finalization', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  for (const { literal, base } of radixBases.filter(f => f.testSource)) {
    for (const payload of ['1', '2']) {
      const source = `mask:radix[${literal}]=%${payload}`;
      assert.deepEqual(runtime.processAeon(source, { validationMode: 'strict', finalize: false }).errors, []);
      const legacy = runtime.processAeon(source, { validationMode: 'strict' });
      const portable = runtime.materializeTelex(`telex.aes=1\n\npath=$.mask\nkind=RadixLiteral\ndatatype=radix[${literal}]\nvalue=${payload}\n`, { finalizeMode: 'strict' });
      const expectedInvalid = base === null || Number(payload) >= base;
      assert.equal(legacy.errors.some(d => d.code === 'FINALIZE_INVALID_RADIX_BASE'), expectedInvalid, source);
      assert.equal(portable.meta.errors.some(d => d.code === 'FINALIZE_INVALID_RADIX_BASE'), expectedInvalid, source);
      assert.deepEqual(portable.document, legacy.finalized.document);
    }
  }
});

test('generated wasm enforces type-only generic arguments in one-shot, canonical and streaming paths', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  for (const fixture of [...genericArguments, ...nodeBindingGenerics]) {
    const result = runtime.processAeon(fixture.source, { validationMode: 'loose', finalize: false });
    assert.equal(result.ok, fixture.ok, fixture.source);
    const canonical = runtime.processAeon(fixture.source, { validationMode: 'none', finalize: false });
    assert.equal(canonical.ok, fixture.ok, fixture.source);
    if (fixture.ok) assert.ok(canonical.canonical.text.includes(fixture.fragment), canonical.canonical.text);
    else {
      assert.ok(result.errors.some(error => error.code === 'SYNTAX_ERROR'));
      assert.equal(canonical.canonical.text, '');
    }
    for (let split = 0; split <= fixture.source.length; split += 1) {
      const stream = runtime.createAeonStream({ validationMode: 'loose' });
      assert.equal(stream.push(fixture.source.slice(0, split)).accepted, true);
      assert.equal(stream.push(fixture.source.slice(split)).accepted, true);
      assert.equal(stream.finish().accepted, true);
      while (stream.pullBatch() !== null) { /* drain provisional events */ }
      const terminal = stream.takeTerminal();
      assert.equal(terminal.status, fixture.ok ? 'accepted' : 'invalidated', `${fixture.source}, split=${split}`);
      if (!fixture.ok) assert.ok(terminal.errors.some(error => error.code === 'SYNTAX_ERROR'));
    }
  }
});

test('generated wasm preserves exact numeric clarifiers in canonical and streaming output', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  for (const { raw, normalized } of numericClarifiers) {
    const source = `x:custom[${raw}]=${raw}`;
    const result = runtime.processAeon(source, { validationMode: 'loose', finalize: false });
    assert.deepEqual(result.errors, []);
    assert.equal(result.events[0]?.datatype, `custom[${normalized}]`);
    const canonical = runtime.processAeon(source, { validationMode: 'none', finalize: false });
    assert.deepEqual(canonical.errors, []);
    assert.ok(canonical.canonical.text.includes(`custom[${normalized}]`), canonical.canonical.text);
    for (let split = 0; split <= source.length; split += 1) {
      const stream = runtime.createAeonStream({ validationMode: 'loose' });
      assert.equal(stream.push(source.slice(0, split)).accepted, true);
      assert.equal(stream.push(source.slice(split)).accepted, true);
      assert.equal(stream.finish().accepted, true);
      const events: EventSummary[] = [];
      for (let batch = stream.pullBatch(); batch !== null; batch = stream.pullBatch()) events.push(...batch.events);
      assert.equal(events[0]?.datatype, `custom[${normalized}]`, `${raw}, split=${split}`);
      assert.equal(stream.takeTerminal().status, 'accepted', `${raw}, split=${split}`);
    }
  }
});

test('generated wasm retains quoted datatype whitespace across every chunk split', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  for (const clarifier of ['"in review"', "'a b'", '"a,b"', '"雪 space"']) {
    const source = `v:custom[${clarifier}] = |yes|`;
    const expectedDatatype = `custom[${clarifier}]`;
    const result = runtime.processAeon(source, { validationMode: 'loose', finalize: false });
    assert.deepEqual(result.errors, []);
    assert.equal(result.events[0]?.datatype, expectedDatatype);
    for (let split = 0; split <= source.length; split += 1) {
      const stream = runtime.createAeonStream({ validationMode: 'loose' });
      assert.equal(stream.push(source.slice(0, split)).accepted, true);
      assert.equal(stream.push(source.slice(split)).accepted, true);
      assert.equal(stream.finish().accepted, true);
      const events: EventSummary[] = [];
      for (let batch = stream.pullBatch(); batch !== null; batch = stream.pullBatch()) events.push(...batch.events);
      assert.equal(events[0]?.datatype, expectedDatatype, `${source}, split=${split}`);
      assert.equal(stream.takeTerminal().status, 'accepted', `${source}, split=${split}`);
    }
  }
});

test('generated wasm rejects metadata object duplicates in one-shot and chunked compilation', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const sources = [
    'a@{m = [{z = 1, z = 2}]} = 0',
    'a = {b@{m = [{z = 1, z = 2}]} = 0}',
    'a = [@{m = [{z = 1, z = 2}]} = 0]',
    'a = (@{m = [{z = 1, z = 2}]} = 0,)',
    '<a(@{m = [{z = 1, z = 2}]} = 0)>',
    'a = [@{m = [{z = 1, z = 2}]} = {leaf = 0}]',
    '<a@{m = [{z = 1, z = 2}]}>',
    'a = [<tag@{m = [{z = 1, z = 2}]}>]',
    'a@{m@{n = [{z = 1, z = 2}]} = 0} = 0',
    'a@{m = {n = [{z = 1, z = 2}]}} = 0',
    'a@{m = {n@{p = [{z = 1, z = 2}]} = 0}} = 0',
    'a@{m = ({z = 1, z = 2},)} = 0',
    'a@{<m({z = 1, z = 2})>} = 0',
    'a@{<m@{n = [{z = 1, z = 2}]}>} = 0',
    'aeon:header = {x@{m = [{z = 1, z = 2}]} = 0}',
    'aeon:header = {x = {leaf@{m = [{z = 1, z = 2}]} = 0}}',
    'aeon:header@{m = [{z = 1, z = 2}]} = {x = 0}',
    'aeon:header@{m = {n = [{z = 1, z = 2}]}} = {}',
  ];
  for (const source of sources) {
    const options = { validationMode: 'loose' as const, maxAttributeDepth: 4 };
    const rejected = runtime.processAeon(source, { ...options, finalize: false });
    assert.equal(rejected.ok, false, source);
    // The inspection wrapper retains recovery events; rejection is expressed
    // by ok/errors. The native parse-only API separately forbids partial ASTs.
    assert.deepEqual(rejected.errors.map(error => error.code), ['DUPLICATE_KEY'], source);
    assert.equal(runtime.processAeon(source.replace('z = 2', 'y = 2'), { ...options, finalize: false }).ok, true, source);
    for (let split = 0; split <= source.length; split += 1) {
      const stream = runtime.createAeonStream(options);
      assert.equal(stream.push(source.slice(0, split)).accepted, true);
      assert.equal(stream.push(source.slice(split)).accepted, true);
      assert.equal(stream.finish().accepted, true);
      while (stream.pullBatch() !== null) { /* drain provisional events */ }
      const terminal = stream.takeTerminal();
      assert.equal(terminal.status, 'invalidated', `${source}, split=${split}`);
      assert.deepEqual(terminal.errors.map(error => error.code), ['DUPLICATE_KEY'], `${source}, split=${split}`);
    }
  }
});

test('generated wasm preserves authored reference availability, including anonymous metadata', async () => {
  const wasm = readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm'));
  const runtime = await loadAeonWasm(wasm);
  for (const fixture of referenceOrderFixtures) {
    const result = runtime.processAeon(fixture.source, {
      validationMode: 'loose',
      maxAttributeDepth: fixture.maxAttributeDepth ?? 1,
      finalize: false,
    });
    assert.deepEqual(result.errors.map(error => error.code), fixture.errors, fixture.id);
    assert.equal(result.ok, fixture.errors.length === 0, fixture.id);
  }
});

test('streamed anonymous metadata availability is independent of chunk boundaries', async () => {
  const wasm = readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm'));
  const runtime = await loadAeonWasm(wasm);
  const fixtures = referenceOrderFixtures.filter(fixture =>
    /^anonymous-(list|tuple|node-child)-(payload-own|head-later)/.test(fixture.id));
  assert.equal(fixtures.length, 12);
  for (const fixture of fixtures) {
    for (let split = 0; split <= fixture.source.length; split += 1) {
      const label = `${fixture.id}, split=${split}`;
      const stream = runtime.createAeonStream({ validationMode: 'loose' });
      assert.equal(stream.push(fixture.source.slice(0, split)).accepted, true, label);
      assert.equal(stream.push(fixture.source.slice(split)).accepted, true, label);
      assert.equal(stream.finish().accepted, true, label);
      // These small fixtures fit in one batch; drain it before taking the terminal.
      while (stream.pullBatch() !== null) { /* discard provisional events */ }
      const terminal = stream.takeTerminal();
      assert.deepEqual(terminal.errors.map(error => error.code), fixture.errors, label);
      assert.equal(terminal.status, fixture.errors.length === 0 ? 'accepted' : 'invalidated', label);
    }
  }
});

test('processes a basic document through the generated wasm artifact', async () => {
  const wasm = readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm'));
  const runtime = await loadAeonWasm(wasm);
  const result = runtime.processAeon('a:string = "ok"\n', {
    validationMode: 'strict',
    maxSeparatorDepth: 8,
    finalizeScope: 'payload',
  });

  assert.equal(result.engine, 'rust-wasm');
  assert.equal(result.ok, true);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(result.diagnostics.errors, []);
  assert.deepEqual(result.finalized.document, { a: 'ok' });
  assert.equal(result.events[0]?.path, '$.a');
});

test('WASM preserves direct node children and intrinsic tags at every UTF-8 split', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const source = '<tag\\id\\@{label="blue"}("Hello", <"ring 🌊">)>\ncopy=~tag[0]';
  const result = runtime.processAeon(source, { validationMode: 'loose' });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.events, [
    { path: '$.tag', key: 'tag', datatype: null, valueType: 'NodeLiteral', tag: 'tag', structuralId: 'id' },
    { path: '$.tag[0]', key: '0', datatype: null, valueType: 'StringLiteral' },
    { path: '$.tag[1]', key: '1', datatype: null, valueType: 'NodeLiteral', tag: 'ring 🌊' },
    { path: '$.copy', key: 'copy', datatype: null, valueType: 'CloneReference' },
  ]);
  assert.deepEqual(result.finalized.document, {
    tag: { $node: 'tag', '@': { label: 'blue' }, $children: ['Hello', { $node: 'ring 🌊', $children: [] }] },
    copy: 'Hello',
  });
  const bytes = new TextEncoder().encode(source);
  for (let split = 0; split <= bytes.length; split++) {
    const stream = runtime.createAeonStream({ validationMode: 'loose' });
    assert.equal(stream.push(bytes.slice(0, split)).accepted, true);
    assert.equal(stream.push(bytes.slice(split)).accepted, true);
    assert.equal(stream.finish().accepted, true);
    const events: EventSummary[] = [];
    for (let batch = stream.pullBatch(); batch !== null; batch = stream.pullBatch()) events.push(...batch.events);
    assert.equal(stream.takeTerminal().status, 'accepted', "split " + split);
    assert.deepEqual(events, result.events, "split " + split);
  }
});

test('WASM retains header node metadata and separates colliding header and payload paths', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const source = 'aeon:header={<"with\\"dot"\\head\\:node("header")>}\n<"aeon:with\\"dot"\\body\\("body")>';
  const path = '$.["aeon:with\\"dot"]';
  const key = 'aeon:with"dot';
  const full = runtime.processAeon(source, { finalizeScope: 'full', validationMode: 'loose' });
  assert.deepEqual(full.errors, []);
  const headerPath = '$.<"aeon">.[' + JSON.stringify('with"dot') + ']';
  const header = [
    { path: headerPath, key: 'with"dot', datatype: 'node', valueType: 'NodeLiteral', tag: key, structuralId: 'head', sourcePlane: 'header' },
    { path: headerPath + '[0]', key: '0', datatype: null, valueType: 'StringLiteral', sourcePlane: 'header' },
  ];
  const payload = [
    { path, key, datatype: null, valueType: 'NodeLiteral', tag: key, structuralId: 'body' },
    { path: path + '[0]', key: '0', datatype: null, valueType: 'StringLiteral' },
  ];
  assert.deepEqual(full.events, [...header, ...payload]);
  assert.deepEqual(runtime.processAeon(source, { finalizeScope: 'header', finalize: false }).events, header);
  assert.deepEqual(runtime.processAeon(source, { finalize: false }).events, payload);
});

test('WASM Core summaries omit ordinary header descendants when selecting payload', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  for (const type of ['', ':object']) {
    const source = `aeon:header={mode="strict", meta${type}={document:string="public"}}\nbody:string="payload"`;
    for (const scopeOptions of [{}, { finalizeScope: 'payload' }] as const) {
      const result = runtime.processAeon(source, { finalize: false, ...scopeOptions });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.events.map(({ path, sourcePlane }) => [path, sourcePlane]), [
        ['$.body', undefined],
      ]);
    }
    assert.deepEqual(runtime.processAeon(source, { finalizeScope: 'payload' }).finalized.document, {
      body: 'payload',
    });
  }
});

test('WASM Telex keeps tagged node paths and rejects retired record shapes', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const wire = [
    'telex.aes=1',
    'path=$.tag\nkind=NodeLiteral\ntag=tag',
    'path=$.tag.@.label\nkind=StringLiteral\nvalue=blue',
    'path=$.tag[0]\nkind=StringLiteral\nvalue=Hello',
    'path=$.tag[1]\nkind=NodeLiteral\ntag=🌊',
    'path=$.copy\nkind=CloneReference\nvalue=$.tag[0]',
  ].join('\n\n') + '\n';
  assert.deepEqual(runtime.validateTelex(wire), { valid: true, profile: 'aes.complete.v1', diagnostics: [] });
  assert.equal(runtime.canonicalizeTelex(wire.replace('kind=NodeLiteral\ntag=tag', 'tag=tag\nkind=NodeLiteral')), wire);
  assert.deepEqual(runtime.checkTelexCompleteness(wire), { complete: true, missing: [] });
  assert.deepEqual(runtime.materializeTelex(wire).document, {
    tag: { $node: 'tag', '@': { label: 'blue' }, $children: ['Hello', { $node: '🌊', $children: [] }] },
    copy: 'Hello',
  });
  assert.deepEqual(runtime.validateTelex(wire.replace('tag=tag', 'tag=wrong')).diagnostics.map(({ code }) => code),
    ['AES_INVALID_TAG']);
  assert.deepEqual(runtime.validateTelex(wire.replace('kind=NodeLiteral\ntag=🌊', 'kind=NodeHead\nvalue=🌊'))
    .diagnostics.map(({ code }) => code), ['AES_UNKNOWN_KIND']);
});

test('WASM preserves explicit empty node tags in source and Telex', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const source = '<\'\'("root")>\nitems=[<"">,<" ">]\ncopy=~$.[""][0]';
  const result = runtime.processAeon(source, { finalizeScope: 'payload', validationMode: 'declared' });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.events.filter(event => event.valueType === 'NodeLiteral')
    .map(event => [event.path, event.tag]), [['$.[""]', ''], ['$.items[0]', ''], ['$.items[1]', ' ']]);
  assert.deepEqual(result.finalized.document, {
    '': { $node: '', $children: ['root'] },
    items: [{ $node: '', $children: [] }, { $node: ' ', $children: [] }],
    copy: 'root',
  });
  assert.match(result.canonical.text, /<""\(/u);
  assert.equal(runtime.canonicalize(result.canonical.text).text, result.canonical.text);

  const telex = 'telex.aes=1\n\npath=$.[""]\nkind=NodeLiteral\ntag=\n';
  assert.equal(runtime.canonicalizeTelex(telex), telex);
  assert.deepEqual(runtime.materializeTelex(telex).document, { '': { $node: '', $children: [] } });
  for (const invalid of [telex.replace('tag=\n', ''), telex.replace('$.[""]', '$.node')]) {
    assert.deepEqual(runtime.validateTelex(invalid).diagnostics.map(({ code }) => code), ['AES_INVALID_TAG']);
  }
});

test('exposes Core compilation without JSON finalization through generated wasm', async () => {
  const wasm = readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm'));
  const runtime = await loadAeonWasm(wasm);
  const result = runtime.processAeon('notJson:nan = NaN\n', {
    validationMode: 'strict',
    datatypePolicy: 'allow_custom',
    finalize: false,
  });

  assert.equal(result.ok, true);
  assert.equal(result.canonical.text, '');
  assert.equal(result.finalized.document, null);
  assert.equal(result.events[0]?.path, '$.notJson');
  assert.equal(result.events[0]?.valueType, 'NaNLiteral');
});

test('validates, canonicalizes, and checks Telex inside wasm', async () => {
  const wasm = readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm'));
  const runtime = await loadAeonWasm(wasm);
  const complete = 'telex.aes=1\n\npath=$.answer\nkind=NumberLiteral\nvalue=42\n';
  const nonCanonical = 'telex.aes=1\r\n\r\nvalue=\\u{000041}\r\nkind=StringLiteral\r\npath=$.answer\r\n';
  const partial = 'telex.aes=1\nprofile=aes.partial.v1\n\npath=$.a.b\nkind=NumberLiteral\nvalue=1\n';

  assert.deepEqual(runtime.validateTelex(complete), {
    valid: true,
    profile: 'aes.complete.v1',
    diagnostics: [],
  });
  assert.equal(
    runtime.canonicalizeTelex(nonCanonical),
    'telex.aes=1\n\npath=$.answer\nkind=StringLiteral\nvalue=A\n',
  );
  assert.deepEqual(runtime.checkTelexCompleteness(partial), {
    complete: false,
    missing: [{ path: '$.a', requiredBy: '$.a.b' }],
  });
  assert.deepEqual(runtime.materializeTelex(complete), {
    document: { answer: 42 },
    meta: { errors: [], warnings: [] },
  });
  assert.throws(
    () => runtime.validateTelex('not telex'),
    (error: unknown) => error instanceof TelexWasmError
      && error.code === 'TELEX_INVALID_PREAMBLE'
      && error.line === 1,
  );
});

test('reports toggle literal naming from wasm events', async () => {
  const wasm = readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm'));
  const runtime = await loadAeonWasm(wasm);
  const result = runtime.processAeon('state:toggle = on\n', {
    validationMode: 'strict',
    maxSeparatorDepth: 8,
    finalizeScope: 'payload',
  });

  assert.equal(result.errors.length, 0);
  assert.equal(result.events[0]?.datatype, 'toggle');
  assert.equal(result.events[0]?.valueType, 'ToggleLiteral');
  assert.deepEqual(result.finalized.document, { state: true });
});

test('preserves structural identity in normalized wasm event summaries', async () => {
  const wasm = readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm'));
  const runtime = await loadAeonWasm(wasm);
  const result = runtime.processAeon('age\\A1\\:int32 = 42\n');

  assert.equal(result.errors.length, 0);
  assert.equal(result.events[0]?.structuralId, 'A1');
});

test('emits first-class comment kinds without a subtype field', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const result = runtime.processAeon('//{ group\n/[ local ]/\n/( build )/\na:number = 1');
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.annotations.map(a => a.kind), ['structure', 'profile', 'instructions']);
  assert.ok(result.annotations.every(a => !('subtype' in a)));
});

test('binds block comments between equals and value to the current field', async () => {
  const wasm = readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm'));
  const runtime = await loadAeonWasm(wasm);
  const result = runtime.processAeon(
    'app:object = {\n  name:string = "alignment playground"\n  enabled:boolean = /# h #/ true\n  port:number = 8080\n}\n',
    {
      validationMode: 'strict',
      maxSeparatorDepth: 8,
      finalizeScope: 'payload',
    },
  );

  assert.equal(result.errors.length, 0);
  assert.equal(result.annotations[0]?.target.kind, 'path');
  assert.equal(result.annotations[0]?.target.path, '$.app.enabled');
  assert.deepEqual(result.annotations[0]?.placement, { after: 'equals', before: 'value' });
});

test('binds comments to intrinsic node tags and direct children', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const result = runtime.processAeon(
    '<page/# root #/(<section(<kicker/# nested #/("Design Board")>, <title("Keep it visible."/# child #/)>)>)>',
    { validationMode: 'strict' },
  );

  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.annotations.map(({ target, placement }) => ({ path: target.path, placement })), [
    { path: '$.page', placement: { after: 'node-tag', before: 'node-children-open' } },
    { path: '$.page[0][0]', placement: { after: 'node-tag', before: 'node-children-open' } },
    { path: '$.page[0][1][0]', placement: { after: 'value' } },
  ]);
});

test('streams byte chunks through bounded batches with one-shot event parity', async () => {
  const wasm = readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm'));
  const runtime = await loadAeonWasm(wasm);
  const source = 'alpha:int32 = 1\nbeta:string = "Sofía 🌊"\ngamma:boolean = true\n';
  const expected = runtime.processAeon(source, { validationMode: 'strict' }).events;
  const stream = runtime.createAeonStream({
    validationMode: 'strict',
    maxBatchEvents: 1,
    maxPendingBatches: 1,
  });
  const events: EventSummary[] = [];
  const batches: AeonStreamBatch[] = [];
  const encoded = new TextEncoder().encode(source);

  for (const byte of encoded) {
    while (true) {
      const progress = stream.push(Uint8Array.of(byte));
      if (progress.accepted) break;
      const batch = stream.pullBatch();
      assert.ok(batch);
      batches.push(batch);
      events.push(...batch.events);
    }
    while (true) {
      const batch = stream.pullBatch();
      if (batch === null) break;
      batches.push(batch);
      events.push(...batch.events);
    }
  }

  while (true) {
    const progress = stream.finish();
    if (progress.accepted) break;
    const batch = stream.pullBatch();
    assert.ok(batch);
    batches.push(batch);
    events.push(...batch.events);
  }
  while (true) {
    const batch = stream.pullBatch();
    if (batch === null) break;
    batches.push(batch);
    events.push(...batch.events);
  }

  assert.deepEqual(events, expected);
  assert.deepEqual(batches.map((batch) => batch.sequence), [0, 1, 2]);
  assert.deepEqual(batches.map((batch) => batch.firstEventIndex), [0, 1, 2]);
  assert.ok(batches.every((batch) => batch.streamId === stream.id));
  assert.equal(stream.state(), 'terminal-ready');
  assert.deepEqual(stream.takeTerminal(), {
    streamId: stream.id,
    status: 'accepted',
    reason: null,
    eventCount: 3,
    exposedEventCount: 3,
    diagnostics: { errors: [], warnings: [] },
    errors: [],
    warnings: [],
  });
  assert.equal(stream.state(), 'complete');
  assert.throws(() => stream.finish());
});

test('refuses backpressured chunks until their predecessor batch is pulled', async () => {
  const wasm = readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm'));
  const runtime = await loadAeonWasm(wasm);
  const stream = runtime.createAeonStream({ maxBatchEvents: 1, maxPendingBatches: 1 });

  const first = stream.push('alpha:int32 = 1\nbeta:int32 = 2\n');
  assert.equal(first.accepted, true);
  assert.equal(first.backpressured, true);
  const refused = stream.push('gamma:int32 = 3\n');
  assert.equal(refused.accepted, false);
  assert.equal(refused.backpressured, true);
  assert.equal(stream.pullBatch()?.events[0]?.path, '$.alpha');
  const retried = stream.push('gamma:int32 = 3\n');
  assert.equal(retried.accepted, true);
  assert.equal(stream.pullBatch()?.events[0]?.path, '$.beta');
  stream.finish();
  assert.equal(stream.pullBatch()?.events[0]?.path, '$.gamma');
  assert.equal(stream.takeTerminal().status, 'accepted');
});

test('cancellation invalidates exposed batches and releases the stream lifecycle', async () => {
  const wasm = readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm'));
  const runtime = await loadAeonWasm(wasm);
  const stream = runtime.createAeonStream({ maxBatchEvents: 1, maxPendingBatches: 1 });

  stream.push('alpha:int32 = 1\nbeta:int32 = 2\n');
  assert.equal(stream.pullBatch()?.events[0]?.path, '$.alpha');
  assert.equal(stream.cancel().state, 'terminal-ready');
  const terminal = stream.takeTerminal();
  assert.equal(terminal.status, 'invalidated');
  assert.equal(terminal.reason, 'cancelled');
  assert.equal(terminal.exposedEventCount, 1);
  assert.throws(() => stream.push('gamma:int32 = 3\n'));
});

test('late syntax failure explicitly invalidates already exposed batches', async () => {
  const wasm = readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm'));
  const runtime = await loadAeonWasm(wasm);
  const stream = runtime.createAeonStream({ maxBatchEvents: 1, maxPendingBatches: 1 });

  stream.push('good:int32 = 1\nbad = [\n');
  assert.equal(stream.pullBatch()?.events[0]?.path, '$.good');
  assert.equal(stream.finish().state, 'terminal-ready');
  const terminal = stream.takeTerminal();
  assert.equal(terminal.status, 'invalidated');
  assert.equal(terminal.reason, 'diagnostics');
  assert.equal(terminal.exposedEventCount, 1);
  assert.ok(terminal.errors.length > 0);
});

test('incomplete UTF-8 becomes an explicit terminal invalidation', async () => {
  const wasm = readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm'));
  const runtime = await loadAeonWasm(wasm);
  const stream = runtime.createAeonStream();

  assert.equal(stream.push(Uint8Array.of(0xf0, 0x9f)).accepted, true);
  assert.equal(stream.finish().state, 'terminal-ready');
  const terminal = stream.takeTerminal();
  assert.equal(terminal.status, 'invalidated');
  assert.equal(terminal.reason, 'diagnostics');
  assert.equal(terminal.errors[0]?.code, 'INVALID_UTF8');
});

test('streaming rejects non-validating and unknown validation modes', async () => {
  const wasm = readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm'));
  const runtime = await loadAeonWasm(wasm);

  assert.throws(() => runtime.createAeonStream({ validationMode: 'none' as never }));
  assert.throws(() => runtime.createAeonStream({ validationMode: 'mystery' as never }));
});

test('WASM output uses original bytes and distinguishes empty success from invalid input', async () => {
  const runtime = await loadAeonWasm(readFileSync(resolve(packageRoot, 'pkg/aeon_wasm_bg.wasm')));
  const encode = (text: string) => new TextEncoder().encode(text);
  assert.deepEqual(runtime.canonicalizeHeaderProse(encode(':profile="core"\nx=>`  hello`')),
    encode(':aeon = {\n  profile:string = "core"\n}\n\nx = >`hello`\n'));
  assert.deepEqual(runtime.gpCoveredBytes(encode('"aeon:envelope":securityEnvelope={}')), encode(''));
  assert.throws(() => runtime.canonicalizeHeaderProse(Uint8Array.of(255)));
  assert.throws(() => runtime.gpCoveredBytes(encode(':mode=|strict|,x=1'), { mode: 'transport' }));
  assert.throws(() => runtime.canonicalizeHeaderProse(encode('x=1'), { maxValueNestingDepth: -1 }));
});
