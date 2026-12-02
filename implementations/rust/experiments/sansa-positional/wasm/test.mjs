import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const output = process.env.AEON_POSITIONAL_WASM
  ? pathToFileURL(resolve(process.env.AEON_POSITIONAL_WASM, 'index.mjs'))
  : new URL('../target/wasm-positional-web/index.mjs', import.meta.url);
const { Binding, Document, PreparedAddress, init, parsePositionalAddress, renderPositionalAddress } = await import(output);
const wasm = await readFile(new URL('./aeon_sansa_positional_wasm_bg.wasm', output));
assert.equal(await init(wasm), undefined);

const source = `
aeon:title = "header"
catalog = [
    <category(<product("a")>, <note("skip")>, <product("b")>)>,
    <category(<product("c")>, <product("d")>)>,
    <category(<note("missing rank")>)>,
]
group = { "" = 5, message:string = "value", "🦀" = 7 }
tagged = { <""> }
`;
const catalog = '$.catalog.*&tag("category").*&tag("product")';

function selected(document, address, options) {
  const result = document.resolve(address, options);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.diagnostics, []);
  return result.bindings;
}

function paths(selectedBindings) {
  return selectedBindings.map(binding => binding.address);
}

function parseFails(result, code, details = {}) {
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].code, code);
  for (const [key, value] of Object.entries(details)) assert.equal(result.errors[0][key], value);
}

function fails(result, code, details) {
  parseFails(result, code, details);
  assert.deepEqual(result.bindings, []);
}

test('generated WASM uses stable source locations for both build roots', async () => {
  const workspace = fileURLToPath(new URL('../../../', import.meta.url));
  const cargoHome = resolve(workspace, process.env.CARGO_HOME ?? join(homedir(), '.cargo'));
  for (const root of [workspace, cargoHome]) {
    const physical = await realpath(root).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return root;
    });
    for (const prefix of new Set([resolve(root), physical])) {
      assert.equal(wasm.includes(prefix + '/'), false);
    }
  }
  for (const prefix of ['/aeon-source/', '/cargo-source/']) {
    assert.equal(wasm.includes(prefix), true);
  }
});

test('generated WASM ranks matching children per parent in text and prepared forms', () => {
  const document = new Document(source);
  for (const [rank, canonical, ranks, expected] of [
    ['&fromLast(1)', '&last', [['last', 1]], ['$.catalog[0][2]', '$.catalog[1][1]']],
    ['&fromFirst(2)', '&fromFirst(2)', [['first', 2]], ['$.catalog[0][2]', '$.catalog[1][1]']],
    ['&fromLast(2)', '&fromLast(2)', [['last', 2]], ['$.catalog[0][0]', '$.catalog[1][0]']],
    ['&fromFirst(1000000)', '&fromFirst(1000000)', [['first', 1000000]], []],
  ]) {
    const text = catalog + rank;
    const parsed = parsePositionalAddress(text);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.warnings, []);
    const prepared = parsed.address;
    assert.equal(prepared instanceof PreparedAddress, true);
    assert.equal(prepared.canonical, catalog + canonical);
    assert.equal(renderPositionalAddress(prepared), catalog + canonical);
    assert.equal(prepared.isExact, false);
    assert.deepEqual(prepared.ranks, ranks);
    const fromText = selected(document, text);
    const fromPrepared = selected(document, prepared);
    assert.deepEqual(paths(fromText), expected);
    assert.deepEqual(paths(fromPrepared), expected);
    for (const [index, binding] of fromPrepared.entries()) {
      assert.equal(binding instanceof Binding, true);
      assert.equal(binding.sameOccurrence(fromText[index]), true);
      assert.equal(binding.nodeTag, 'product');
      assert.equal(binding.representationKind, 'NodeLiteral');
    }
  }
});

test('prepared address and binding provenance never uses caller pointer fields', () => {
  const document = new Document(source);
  const matching = new Document(source);
  const address = parsePositionalAddress('$.catalog[0]').address;
  assert.equal(address.isExact, true);
  assert.deepEqual(address.ranks, []);
  assert.equal(Object.isFrozen(address), true);
  assert.throws(() => new PreparedAddress(), TypeError);
  assert.throws(() => new Binding(), TypeError);

  let reads = 0;
  const fakeAddress = Object.create(PreparedAddress.prototype, {
    __wbg_ptr: { get() { reads++; throw new Error('lookalike pointer'); } },
  });
  const fakeBinding = Object.create(Binding.prototype, {
    __wbg_ptr: { get() { reads++; throw new Error('lookalike pointer'); } },
  });
  assert.equal(fakeAddress instanceof PreparedAddress, true);
  fails(document.resolve(fakeAddress, { shouldCancel() { reads++; } }), 'SANSA_RESOLVE_INVALID_ADDRESS', { phase: 'parse' });
  assert.throws(() => renderPositionalAddress(fakeAddress), TypeError);
  assert.throws(() => document.resolve('?&first', { contextualRoot: fakeBinding }), TypeError);
  assert.equal(document.root.sameOccurrence(fakeBinding), false);
  assert.equal(reads, 0);
  assert.equal(selected(document, address)[0].sameOccurrence(selected(matching, address)[0]), false);
});

test('document scope and contextual roots select original header or payload bindings', () => {
  const document = new Document(source);
  const header = new Document(source, { scope: 'header' });
  assert.deepEqual(paths(selected(header, '$.*&first')), ['$.["aeon:title"]']);
  const foreign = new Document(source).root;
  for (const contextualRoot of [foreign, header.root]) {
    fails(document.resolve('?&first', { contextualRoot }), 'SANSA_RESOLVE_UNSUPPORTED_CONTEXTUAL_ROOT');
    assert.deepEqual(paths(selected(document, '$&first', { contextualRoot })), ['$']);
  }

  const category = selected(document, '$.catalog[0]')[0];
  assert.equal(selected(document, '?&tag("category")&first', { contextualRoot: category })[0].sameOccurrence(category), true);
  assert.deepEqual(selected(document, '?&key("category")&first', { contextualRoot: category }), []);
  assert.deepEqual(paths(selected(document, '?.*&tag("product")&last', { contextualRoot: category })), ['$.catalog[0][2]']);
  fails(document.resolve('?&last', { contextualRoot: null }), 'SANSA_RESOLVE_UNSUPPORTED_CONTEXTUAL_ROOT');
  assert.throws(() => new Document(source, { scope: 'full' }), RangeError);
  assert.throws(() => new Document('bad ='), /compilation failed/i);
});

test('ordinary selectors, empty tags and Unicode remain document properties', () => {
  const document = new Document(source);
  const empty = selected(document, '$.tagged.*&tag("")&first')[0];
  assert.equal(empty.address, '$.tagged.[""]');
  assert.equal(empty.nodeTag, '');
  const key = selected(document, '$.group.*&key("")&first')[0];
  assert.equal(key.name, '');
  assert.deepEqual(paths(selected(document, '$.group.*&key("🦀")&last')), ['$.group.["🦀"]']);
  assert.deepEqual(paths(selected(document, '$.group.*#string%stringLiteral&first')), ['$.group.message']);
  assert.deepEqual(paths(selected(document, '$.group.message', { maxPositionGroups: 0 })), ['$.group.message']);
  const deep = '$:' + 'T<'.repeat(1100) + 'T' + '>'.repeat(1100);
  assert.deepEqual(paths(selected(document, deep)), ['$']);
});

test('source and rank limits are checked before UTF-8 conversion and traversal', () => {
  const document = new Document(source);
  for (const [text, code] of [
    ['$&fromFirst(0)', 'SANSA_POSITION_INVALID_RANK'],
    ['$&fromLast( 1)', 'SANSA_POSITION_INVALID_RANK'],
    ['$&fromLast(1000001)', 'SANSA_POSITION_RANK_LIMIT_EXCEEDED'],
    ['$.**&first', 'SANSA_POSITION_INVALID_COMBINATION'],
    ['$&first#Text', 'SANSA_POSITION_INVALID_COMBINATION'],
  ]) {
    parseFails(parsePositionalAddress(text), code);
    fails(document.resolve(text), code, { phase: 'parse' });
  }
  parseFails(parsePositionalAddress('$&fromFirst(10)', { maxPositionIndex: 8 }), 'SANSA_POSITION_RANK_LIMIT_EXCEEDED');
  const valid = parsePositionalAddress('$&fromFirst(9)', { maxPositionIndex: 8 }).address;
  assert.deepEqual(selected(document, valid), []);
  const ordinary = parsePositionalAddress('$[1000000]', { maxPositionIndex: 1000000 });
  assert.equal(ordinary.warnings.length, 1);
  assert.deepEqual(selected(document, ordinary.address), []);
  assert.throws(() => parsePositionalAddress('$', { maxPositionIndex: 0x1_0000_0000 }), RangeError);

  for (const text of ['$.' + 'a'.repeat(131071), '$&key("' + '🦀'.repeat(65536) + '")&first']) {
    fails(document.resolve(text), 'SANSA_PROPERTY_LIMIT_EXCEEDED',
      { phase: 'parse', limitKind: 'addressCodeUnits', limit: 131072, observed: 131073 });
  }
  fails(document.resolve('$&key("\uD800")&first'), 'SANSA_RESOLVE_INVALID_ADDRESS', { phase: 'parse' });
  assert.throws(() => new Document('item = "\uD800"'), TypeError);
});

test('validation uses exact numeric values and own option data after address preparation', () => {
  const document = new Document(source);
  let calls = 0;
  const shouldCancel = () => { calls++; return true; };
  for (const value of [-1, 1.5, Infinity, true, 1_000_001, { valueOf() { calls++; return 1; } }]) {
    fails(document.resolve('$&first', { maxPositionCandidates: value, shouldCancel }),
      'SANSA_RESOLVE_INVALID_POSITION_LIMIT', { budget: 'maxPositionCandidates' });
  }

  const accessor = {
    get maxPositionGroups() { calls++; throw new Error('option getter'); },
    shouldCancel,
  };
  fails(document.resolve('$&fromFirst(0)', accessor), 'SANSA_POSITION_INVALID_RANK');
  assert.throws(() => document.resolve('$&first', accessor), TypeError);
  fails(document.resolve('$&first', { shouldCancel: false }), 'SANSA_RESOLVE_INVALID_POSITION_CANCELLATION');
  assert.equal(calls, 0);

  fails(document.resolve('?&first', { shouldCancel }), 'SANSA_RESOLVE_POSITION_CANCELLED');
  assert.equal(calls, 1);
});

test('running limits keep distinct budget and selector diagnostics', () => {
  const document = new Document(source);
  for (const [name, limit, kind, selectorIndex] of [
    ['maxPositionCandidates', 0, 'POSITION_CANDIDATE', 0],
    ['maxPositionGroups', 1, 'POSITION_GROUP', 0],
    ['maxPositionBufferedBindings', 1, 'POSITION_BUFFER', 0],
    ['maxBindings', 0, 'BINDING', 0],
    ['maxPropertyInspections', 0, 'PROPERTY', 2],
  ]) {
    fails(document.resolve('$.catalog.*&tag("category")&first', { [name]: limit }),
      `SANSA_RESOLVE_${kind}_LIMIT_EXCEEDED`, { limit, observed: limit + 1, selectorIndex });
  }

  for (const width of [32, 96]) {
    const many = new Document('items = [' + '1,'.repeat(width - 1) + '1]');
    fails(many.resolve('$.items.*&last', { maxPositionCandidates: 8 }),
      'SANSA_RESOLVE_POSITION_CANDIDATE_LIMIT_EXCEEDED',
      { limit: 8, observed: 9, selectorIndex: 1, budget: 'maxPositionCandidates' });
  }
});

test('cooperative cancellation and thrown values cross WASM unchanged', () => {
  const document = new Document(source);
  const failure = new Error('stop from JavaScript');
  assert.throws(() => document.resolve('$&first', { shouldCancel() { throw failure; } }),
    error => error === failure);
  assert.throws(() => document.resolve('$&first', {
    shouldCancel() { return { valueOf() { throw new Error('no coercion'); } }; },
  }), TypeError);

  let calls = 0;
  const cancelled = document.resolve(catalog + '&last', { shouldCancel: () => ++calls === 20 });
  fails(cancelled, 'SANSA_RESOLVE_POSITION_CANCELLED');
  assert.equal(typeof cancelled.errors[0].selectorIndex, 'number');
  assert.equal(calls, 20);
  assert.deepEqual(paths(selected(document, catalog + '&last')), ['$.catalog[0][2]', '$.catalog[1][1]']);
});

test('rank-free Resolve checks cancellation before ordinary delegation', () => {
  const document = new Document(source);
  let calls = 0;
  const options = { shouldCancel: () => ++calls === 2 };
  assert.deepEqual(paths(selected(document, '$.catalog.*', options)),
    ['$.catalog[0]', '$.catalog[1]', '$.catalog[2]']);
  assert.equal(calls, 1);
  calls = 0;
  fails(document.resolve('$.catalog.*&last', options), 'SANSA_RESOLVE_POSITION_CANCELLED');
  assert.equal(calls, 2);
});
