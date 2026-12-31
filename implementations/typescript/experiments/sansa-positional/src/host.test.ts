import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateQuery, parseAddress, resolveAddress } from '@altopelago/sansa';
import { readAeonNamespace } from '../../../packages/sdk/dist/sansa.js';
import {
  createAeonPositionalHost,
  parsePositionalAddress,
  readAeonPositionalHost,
  type AeonPositionalBinding,
  type AeonPositionalResult,
} from './index.js';

const source = `
:title = "heading"
catalog = [
  <category(<product("a")>, <note("middle")>, <product("b")>)>,
  <category(<product("c")>, <product("d")>)>,
  <category(<note("empty")>)>,
]
group = { "" = 7, message:string = "text", labels:list<string> = ["text"] }
tagged = { <""> }
`;

function paths(result: AeonPositionalResult) {
  if (!result.ok) assert.fail(JSON.stringify(result.errors));
  return result.bindings.map((binding) => binding.address);
}

function failure(result: AeonPositionalResult, code: string) {
  assert.equal(result.ok, false);
  if (result.ok) throw new Error('Expected failed Resolve');
  assert.deepEqual(result.bindings, []);
  assert.equal(result.errors[0]?.code, code);
  return result.errors[0]!;
}

test('source and prepared forms preserve handles, groups, and authored filter order', () => {
  const sdk = readAeonNamespace(source);
  const host = createAeonPositionalHost(sdk.compile.events);
  const expression = '$.catalog.*&tag("category").*&tag("product")&fromLast(1)';
  const result = host.resolve(expression);
  assert.deepEqual(paths(result), ['$.catalog[0][2]', '$.catalog[1][1]']);
  const parsed = parsePositionalAddress(expression);
  assert.ok(parsed.ok);
  const prepared = host.resolve(parsed.address);
  assert.deepEqual(paths(prepared), paths(result));
  const catalog = host.root.children.find((binding) => binding.name === 'catalog')!;
  assert.equal(prepared.bindings[0], catalog.children[0]!.children[2]);
  assert.equal(prepared.bindings[1], catalog.children[1]!.children[1]);
  assert.deepEqual(paths(host.resolve('$.catalog.*&tag("category").*&tag("product")&fromFirst(3)')), []);
});

test('regrouping preserves parent order instead of globally sorting bindings', () => {
  const host = readAeonPositionalHost('outer = { inner = { fruit = 1 }, tail = 2 }\nafter = 3');
  assert.deepEqual(paths(host.resolve('$.**.*&last')), ['$.outer.tail', '$.outer.inner.fruit']);
});

test('contextual roots require original handles from the selected snapshot', () => {
  const payload = readAeonPositionalHost(source);
  const second = readAeonPositionalHost(source);
  const full = readAeonPositionalHost(source, { namespace: { scope: 'full' } });
  const header = readAeonPositionalHost(source, { namespace: { scope: 'header' } });
  const native = readAeonPositionalHost(source, { namespace: { numericMaterialization: 'native' } });
  const catalog = payload.root.children.find((binding) => binding.name === 'catalog')!;
  const category = catalog.children[0]!;
  assert.equal(payload.resolve('?&first', { contextualRoot: category }).bindings[0], category);
  assert.deepEqual(paths(payload.resolve('?.*&tag("product")&last', { contextualRoot: category })), [
    '$.catalog[0][2]',
  ]);
  assert.deepEqual(paths(payload.resolve('?&key("catalog")&first', { contextualRoot: catalog })), []);
  assert.deepEqual(paths(full.resolve('$.*&first')), ['$.catalog']);
  assert.deepEqual(paths(full.resolve('$.*&last')), ['$.tagged']);
  assert.deepEqual(paths(full.resolve('$.<"aeon">.title')), ['$.<"aeon">.title']);
  assert.deepEqual(paths(full.resolve('$[1]&first', { maxPositionCandidates: 0 })), []);
  assert.deepEqual(paths(header.resolve('$.*&first')), ['$.title']);
  const forged = { ...category };
  for (const contextualRoot of [second.root, full.root, header.root, native.root, forged]) {
    failure(payload.resolve('?&first', { contextualRoot }), 'SANSA_RESOLVE_UNSUPPORTED_CONTEXTUAL_ROOT');
    failure(payload.resolve('?', { contextualRoot }), 'SANSA_RESOLVE_UNSUPPORTED_CONTEXTUAL_ROOT');
    assert.equal(payload.resolve('$&first', { contextualRoot }).bindings[0], payload.root);
  }
});

test('full scope owns and freezes the separate header tree for source and event hosts', () => {
  const options = { scope: 'full' } as const;
  const events = readAeonNamespace(source).compile.events;
  const hosts = [
    readAeonPositionalHost(source, { namespace: options }),
    createAeonPositionalHost(events, options),
  ];
  for (const host of hosts) {
    const header = host.resolve('$.<"aeon">').bindings[0]!;
    const title = host.resolve('$.<"aeon">.title').bindings[0]!;
    assert.ok(Object.isFrozen(header) && Object.isFrozen(header.children));
    assert.ok(Object.isFrozen(title) && Object.isFrozen(title.children));
    assert.equal(Reflect.set(title, 'name', 'renamed'), false);
    assert.equal(host.resolve('$.<"aeon">.*&key("title")').bindings[0], title);
    assert.equal(host.resolve('?.*&first', { contextualRoot: header }).bindings[0], title);
    assert.equal(host.resolve('?&first', { contextualRoot: title }).bindings[0], title);
    assert.equal(host.root.children.includes(header), false);
    failure(host.resolve('$.<"aeon">.*&first'), 'SANSA_RESOLVE_UNSUPPORTED_POSITION');
  }
  const foreign = hosts[0]!.resolve('$.<"aeon">').bindings[0]!;
  failure(hosts[1]!.resolve('?&first', { contextualRoot: foreign }), 'SANSA_RESOLVE_UNSUPPORTED_CONTEXTUAL_ROOT');
});

test('explicit legacy full scope retains the historical plane roots', () => {
  const full = readAeonPositionalHost('aeon:title = "heading"\ncatalog = []', {
    target: 'legacy', namespace: { scope: 'full' },
  });
  assert.deepEqual(paths(full.resolve('$.*&first')), ['$.header']);
  assert.deepEqual(paths(full.resolve('$.*&last')), ['$.body']);
});

test('snapshot field and child order edits cannot change property authority', () => {
  const host = readAeonPositionalHost(source);
  const binding = host.resolve('$.catalog[0][0]&first').bindings[0]!;
  assert.ok(Object.isFrozen(host.root));
  assert.ok(Object.isFrozen(host.root.children));
  assert.ok(Object.isFrozen(binding));
  assert.equal(Reflect.set(binding, 'address', '$.wrong'), false);
  assert.equal(Reflect.set(binding, 'nodeTag', 'replaced'), false);
  assert.equal(Reflect.set(host.root.children, '0', binding), false);
  assert.equal(host.resolve('$.catalog[0].*&tag("product")&first').bindings[0], binding);
  assert.deepEqual(paths(host.resolve('$.catalog[0].*&tag("replaced")&first')), []);
  assert.deepEqual(paths(host.resolve('$.group.*&key("")&first')), ['$.group.[""]']);
  assert.deepEqual(paths(host.resolve('$.tagged.*&tag("")&first')), ['$.tagged.[""]']);
  assert.deepEqual(paths(host.resolve('$.group.*#list&first')), ['$.group.labels']);
  assert.deepEqual(paths(host.resolve('$.group.*#lis&first')), []);
  assert.deepEqual(paths(host.resolve('$.group.*%stringLiteral&last')), ['$.group.message']);
});

test('ordered traversal enforces the same candidate bound at both widths', () => {
  for (const width of [32, 96]) {
    const host = readAeonPositionalHost(`items = [${new Array(width).fill('1').join(',')}]`);
    const root = host.root.children[0]!;
    const direct = host.resolve(`?[${width - 1}]&first`, { contextualRoot: root, maxPositionCandidates: 1 });
    assert.equal(direct.bindings[0], root.children[width - 1]);
    assert.deepEqual(paths(host.resolve('?[900]&first', { contextualRoot: root, maxPositionCandidates: 0 })), []);
    const limited = failure(host.resolve('?.*&first', {
      contextualRoot: root,
      maxPositionCandidates: 8,
    }), 'SANSA_RESOLVE_POSITION_CANDIDATE_LIMIT_EXCEEDED');
    assert.equal(limited.limit, 8);
    assert.equal(limited.observed, 9);
    assert.equal(limited.selectorIndex, 0);
    const grouped = failure(host.resolve('?.*&last', {
      contextualRoot: root,
      maxPositionGroups: 1,
    }), 'SANSA_RESOLVE_POSITION_GROUP_LIMIT_EXCEEDED');
    assert.equal(grouped.observed, 2);
    assert.equal(grouped.selectorIndex, 0);
  }
});

test('parse, option admission, and pre-cancellation precede contextual root access', () => {
  const host = readAeonPositionalHost(source);
  let reads = 0;
  const options = {
    get contextualRoot(): AeonPositionalBinding {
      reads++;
      return host.root;
    },
    maxPositionGroups: 1_000_001,
  };
  failure(host.resolve('?&fromLast(0)', options), 'SANSA_POSITION_INVALID_RANK');
  failure(host.resolve('?&first', options), 'SANSA_RESOLVE_INVALID_POSITION_LIMIT');
  const cancelled = Object.create(options, {
    maxPositionGroups: { value: 10 },
    shouldCancel: { value: () => true },
  });
  failure(host.resolve('?&first', cancelled), 'SANSA_RESOLVE_POSITION_CANCELLED');
  assert.equal(reads, 0);
  assert.deepEqual(paths(host.resolve('?&first', Object.create(options, {
    maxPositionGroups: { value: 10 },
  }))), ['$']);
  assert.equal(reads, 1);
});

test('rank-free delegation and stable grammar keep their original boundaries', () => {
  const sdk = readAeonNamespace(source).namespace;
  const host = readAeonPositionalHost(source);
  const legacy = resolveAddress('$.catalog.*', sdk);
  assert.ok(legacy.ok);
  assert.deepEqual(
    paths(host.resolve('$.catalog.*', { maxPositionCandidates: 0 })),
    legacy.bindings.map((binding) => binding.address),
  );
  assert.equal(parseAddress('$.catalog.*&last').ok, false);
  assert.equal(resolveAddress('$.catalog.*&last', sdk).ok, false);
  assert.equal(evaluateQuery('from $.catalog.*&last\nselect .', sdk).ok, false);
  const unsupported = failure(host.resolve('$.absent.^&first'), 'SANSA_RESOLVE_UNSUPPORTED_POSITION');
  assert.equal(unsupported.selectorIndex, 1);
});

test('direct indexes preserve explicit matches and leave sparse gaps empty', () => {
  const { compile } = readAeonNamespace('items = [10, 20, 30]');
  const events = [compile.events[0]!, compile.events[3]!, compile.events[2]!];
  const host = createAeonPositionalHost(events);
  const items = host.root.children[0]!;
  assert.deepEqual(items.children.map((binding) => binding.address), ['$.items[2]', '$.items[1]']);
  assert.equal(host.resolve('?[2]&first', { contextualRoot: items, maxPositionCandidates: 1 }).bindings[0],
    items.children[0]);
  assert.equal(host.resolve('?[1]&first', { contextualRoot: items, maxPositionCandidates: 1 }).bindings[0],
    items.children[1]);
  assert.deepEqual(paths(host.resolve('?[0]&first', { contextualRoot: items, maxPositionCandidates: 0 })), []);
  assert.deepEqual(paths(host.resolve('?[0..0]&first', { contextualRoot: items })), []);
  assert.deepEqual(paths(host.resolve('?[0]', { contextualRoot: items })), []);
});
