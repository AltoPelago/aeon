import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadAeonicLimits } from '@altopelago/aeon-core';
import { finalizePortableJson } from '@altopelago/aeon-finalize';
import { canonicalize } from '@altopelago/aeon-canonical';
import {
  aeonToTelex, canonicalizeHeaderProse, gpCoveredBytes, decodeTelex2, encodeFilm2, decodeFilm2,
  indexEventsByPath,
  readAeon,
  readAeonChecked,
  readAeonStrictCustom,
  readFilm,
  readFilmDocument,
  readTelex,
  readTelexChecked,
  readTelexDocument,
  readTelexDocumentChecked,
  writeAeon,
  writeTelex,
} from './index.js';

const FILM_SCALAR = Uint8Array.from(
  '4f5f5fff010012000109242e6d6573736167650568656c6c6f'.match(/../gu) ?? [],
  (pair) => Number.parseInt(pair, 16),
);
const FILM_EXTENSION = Uint8Array.from(
  '4f5f5fff01002f000103242e6101780f782e6578616d706c652e616c70686101310e782e6578616d706c652e6e6f746505636166c3a9'.match(/../gu) ?? [],
  (pair) => Number.parseInt(pair, 16),
);

test('reads and materializes Film through the reader-only SDK boundary', () => {
  const decoded = readFilm(FILM_SCALAR);
  assert.deepEqual(decoded.records, [
    { path: '$.message', kind: 'StringLiteral', value: 'hello' },
  ]);

  const materialized = readFilmDocument(FILM_SCALAR);
  assert.deepEqual(materialized.finalized.document, { message: 'hello' });
  assert.equal(materialized.finalized.meta?.errors?.length ?? 0, 0);
});

test('materializes intrinsic tags and their direct children through the Film SDK', () => {
  const bytes = Uint8Array.from(
    '4f5f5fff010013041905242e746167067461672d6964037461671800010c242e7461672e402e6e6f7465086d6574616461746110001908242e7461675b305d04f09f8c8a1400010b242e7461675b305d5b305d056368696c6412001606242e636f707908242e7461675b305d'.match(/../gu) ?? [],
    (pair) => Number.parseInt(pair, 16),
  );
  const result = readFilmDocument(bytes);
  assert.deepEqual(result.finalized.meta?.errors ?? [], []);
  const indexed = new Map(result.records.map(record => [record.path, record]));
  assert.equal(indexed.get('$.tag')?.tag, 'tag');
  assert.equal(indexed.get('$.tag[0]')?.tag, '🌊');
  assert.equal(indexed.get('$.tag[0][0]')?.value, 'child');
  assert.deepEqual(result.finalized.document, {
    tag: { $node: 'tag', '@': { note: 'metadata' }, $children: [
      { $node: '🌊', $children: ['child'] },
    ] },
    copy: { $node: '🌊', $children: ['child'] },
  });
});

test('preserves empty quoted node tags through canonical source and Telex', () => {
  const source = `<''("root")>
object = { <""()> }
host@{<""("attribute")>} = 1
items = [<"">, <"">, <" ">]
clone = ~$.[""][0]
pointer = ~>host.@.[""][0]`;
  const canonical = canonicalize(source);
  assert.deepEqual(canonical.errors, []);
  assert.match(canonical.text, /<""\(\s*"root"\s*\)>/u);
  assert.match(canonical.text, /object = \{\s*<"">\s*\}/u);
  assert.equal(canonicalize(canonical.text).text, canonical.text);

  const sourceDocument = readAeonChecked(canonical.text, { finalize: { mode: 'loose' } }).finalized.document;
  const { telex, compile } = aeonToTelex(canonical.text, { compile: { target: 'legacy' } });
  assert.deepEqual(compile.errors, []);
  assert.ok(telex);
  assert.match(telex, /kind=NodeLiteral\ntag=\n/u);

  const { records, finalized } = readTelexDocumentChecked(telex, { finalize: { mode: 'loose' } });
  const tagPaths = new Map(records.filter(record => record.kind === 'NodeLiteral')
    .map(record => [record.path, record.tag]));
  assert.deepEqual(tagPaths, new Map([
    ['$.[""]', ''], ['$.object.[""]', ''], ['$.host.@.[""]', ''],
    ['$.items[0]', ''], ['$.items[1]', ''], ['$.items[2]', ' '],
  ]));
  assert.equal(records.find(record => record.path === '$.clone')?.value, '$.[""][0]');
  assert.equal(records.find(record => record.path === '$.pointer')?.value, '$.host.@.[""][0]');
  assert.deepEqual(finalized.document, sourceDocument);
  assert.deepEqual(finalized.document[''], { $node: '', $children: ['root'] });
  assert.deepEqual(finalized.document.items, [
    { $node: '', $children: [] }, { $node: '', $children: [] }, { $node: ' ', $children: [] },
  ]);
});

test('shares the empty node binding key with ordinary bindings in named scopes', () => {
  for (const source of ['<"">\n"" = 1', 'object = { "" = 1, <""> }', 'host@{<"">, <"">} = 1']) {
    assert.deepEqual(readAeon(source).compile.errors.map(error => error.code), ['DUPLICATE_KEY']);
  }
  for (const source of ['<>', '<``>']) {
    assert.deepEqual(readAeon(source).compile.errors.map(error => error.code), ['SYNTAX_ERROR']);
  }
});

test('projects decoded Telex 2 prose while Telex 1 still rejects it', () => {
  const { telex } = aeonToTelex(':x=>`  Header`\nx=>`  hello`\nraw=`  hello`', { includeHeaders: true });
  assert.ok(telex);
  const { events, context } = decodeTelex2(Buffer.from(telex), { nodes: 'tagged' });
  assert.deepEqual(finalizePortableJson(events, { ...context, scope: 'full' }), {
    document: { header: { x: 'Header' }, payload: { x: 'hello', raw: '  hello' } },
  });

  const legacy = readTelexDocument('telex.aes=1\n\npath=$.x\nkind=ProseLiteral\nvalue=hello\n');
  assert.equal(legacy.validation.diagnostics[0]?.code, 'AES_UNKNOWN_KIND');
  assert.equal(legacy.finalized.meta?.errors?.[0]?.code, 'AES_UNKNOWN_KIND');
  assert.deepEqual(legacy.finalized.document, {});
});

test('requires a present node tag in Telex and enforces named key agreement', () => {
  for (const [record, code] of [
    ['path=$.[""]\nkind=NodeLiteral', 'AES_INVALID_TAG'],
    ['path=$.named\nkind=NodeLiteral\ntag=', 'AES_INVALID_TAG'],
    ['path=$.[""]\nkind=NodeLiteral\ntag=named', 'AES_INVALID_TAG'],
    ['path=$.[""]\nkind=StringLiteral\ntag=\nvalue=x', 'AES_UNEXPECTED_TAG'],
  ]) {
    for (const profile of ['', 'profile=aes.partial.v1\n']) {
      const result = readTelex(`telex.aes=1\n${profile}\n${record}\n`);
      assert.deepEqual(result.validation.diagnostics.map(diagnostic => diagnostic.code), [code]);
    }
  }
});

test('applies the common structural limits document to Film reads', () => {
  const policySource = fs.readFileSync(
    new URL('../../../../../test-fixtures/altopelago.aeonic-limits.v1.aeon', import.meta.url),
    'utf8',
  );
  const loaded = loadAeonicLimits(policySource);
  assert.ok(loaded.limits);

  assert.throws(
    () => readFilm(FILM_SCALAR, {
      aeonicLimits: loaded.limits,
      maxStringCodepoints: 4,
    }),
    (error: unknown) => (
      typeof error === 'object'
      && error !== null
      && 'code' in error
      && error.code === 'FILM_AES_INVALID'
    ),
  );

  const decoded = readFilm(FILM_SCALAR, {
    aeonicLimits: loaded.limits,
    maxStringCodepoints: 5,
  });
  assert.equal(decoded.effectiveLimits?.limitsId, 'altopelago.aeonic-limits.v1');
  assert.equal(decoded.effectiveLimits?.aes.maxStringCodepoints, 5);
  assert.equal(decoded.effectiveLimits?.overridesApplied, true);

  const zeroEventPolicy = loadAeonicLimits(policySource.replace(
    'max_events = 100000',
    'max_events = 0',
  ));
  assert.ok(zeroEventPolicy.limits);
  assert.throws(
    () => readFilm(FILM_SCALAR, {
      aeonicLimits: zeroEventPolicy.limits,
      limits: { maxStringCodepoints: 5 },
    }),
    (error: unknown) => (
      typeof error === 'object'
      && error !== null
      && 'diagnostics' in error
      && Array.isArray(error.diagnostics)
      && error.diagnostics.some((diagnostic: { counter?: string }) => diagnostic.counter === 'max_events')
    ),
  );
});

test('preserves registered Film extensions through portable finalization', () => {
  const result = readFilmDocument(FILM_EXTENSION, {
    film: { registeredFields: ['x.example.alpha', 'x.example.note'] },
  });

  assert.deepEqual(result.records, [{
    path: '$.a',
    kind: 'StringLiteral',
    value: 'x',
    'x.example.alpha': '1',
    'x.example.note': 'café',
  }]);
  assert.deepEqual(result.finalized.document, { a: 'x' });
  assert.equal(result.finalized.meta?.errors?.length ?? 0, 0);
});

test('reads and writes Telex as a portable boundary format', () => {
  const encoded = writeTelex([{ path: '$.answer', kind: 'NumberLiteral', value: '42' }]);
  const decoded = readTelex(encoded);

  assert.equal(decoded.parsed.profile, 'aes.complete.v1');
  assert.equal(decoded.validation.valid, true);
  assert.deepEqual(decoded.records, [{ path: '$.answer', kind: 'NumberLiteral', value: '42' }]);
});

test('selects one common limits document across SDK Telex boundaries', () => {
  const policySource = fs.readFileSync(
    new URL('../../../../../test-fixtures/altopelago.aeonic-limits.v1.aeon', import.meta.url),
    'utf8',
  );
  const loaded = loadAeonicLimits(policySource);
  assert.ok(loaded.limits);

  const encoded = writeTelex([{ path: '$.answer', kind: 'StringLiteral', value: 'x' }]);
  const decoded = readTelex(encoded, {
    aeonicLimits: loaded.limits,
    maxStringCodepoints: 2,
  });
  assert.equal(decoded.effectiveLimits?.limitsId, 'altopelago.aeonic-limits.v1');
  assert.deepEqual(decoded.effectiveLimits?.profileClaims, [
    'aeon.gp.profile.v1',
    'aes.complete.v1',
    'aes.partial.v1',
  ]);
  assert.equal(decoded.effectiveLimits?.telex.maxStringCodepoints, 2);
  assert.equal(decoded.effectiveLimits?.overridesApplied, true);

  const exported = aeonToTelex('answer = "x"', { aeonicLimits: loaded.limits });
  assert.equal(exported.compile.errors.length, 0);
  assert.equal(exported.effectiveLimits?.finalization.maxReferenceDepth, 64);
  assert.equal(exported.effectiveLimits?.overridesApplied, false);
});

test('checked Telex reads enforce completeness by default', () => {
  assert.throws(
    () => readTelexChecked('telex.aes=1\n\npath=$.nested.answer\nkind=NumberLiteral\nvalue=42\n'),
    /AES_MISSING_PARENT/u,
  );
});

test('Telex and Film keep literal header names and body names distinct', () => {
  const exported = aeonToTelex(
    'aeon:header = { version = "1", "aeon:version" = "2" }\nversion = "body"',
    { compile: { target: 'legacy' }, includeHeaders: true },
  );
  assert.ok(exported.telex);
  // Film v1 document, StringLiteral records with control bits 1, 1, 0.
  const film = Buffer.from(
    '4f5f5fff01021061656f6e2e646f63756d656e742e7631'
    + '0e010109242e76657273696f6e0131'
    + '17010112242e5b2261656f6e3a76657273696f6e225d0132'
    + '11000109242e76657273696f6e04626f6479', 'hex');
  const header = { version: '1', 'aeon:version': '2' };
  const payload = { version: 'body' };
  for (const scope of ['header', 'full', 'payload'] as const) {
    const options = { finalize: { scope } };
    const text = readTelexDocumentChecked(exported.telex, options);
    const binary = readFilmDocument(film, options);
    assert.deepEqual(binary.records, text.records);
    const expected = scope === 'full' ? { header, payload } : scope === 'header' ? header : payload;
    assert.deepEqual(text.finalized.document, expected);
    assert.deepEqual(binary.finalized.document, expected);
  }
});

test('materializes an AEON document after a Telex round trip', () => {
  const source = String.raw`aeon:header = { mode = "transport", metadata = { owner = "team" } }
config\CONFIG\@{scope\META\ = "test"} = {
  title:string = "Demo"
  values:list<int> = [2, 3, 4]
  <tag\CARD\@{role = "button"}:node(\CHILD\@{lang = "en"}:string = "hello", true)>
  copy = ~config.values
  pointer = ~>config.title
}`;
  const exported = aeonToTelex(source, { compile: { target: 'legacy' }, includeHeaders: true });
  assert.equal(exported.compile.errors.length, 0);
  assert.ok(exported.telex);
  assert.match(exported.telex, /path=\$\.config\.tag\nkind=NodeLiteral\ntag=tag\n/u);

  const imported = readTelexDocumentChecked(exported.telex, {
    finalize: { mode: 'loose', scope: 'full' },
  });

  assert.deepEqual(imported.finalized.document, {
    header: {
      mode: 'transport',
      metadata: { owner: 'team' },
    },
    payload: {
      config: {
        title: 'Demo',
        values: [2, 3, 4],
        tag: {
          $node: 'tag',
          '@': { role: 'button' },
          $children: ['hello', true],
        },
        copy: [2, 3, 4],
        pointer: '~>config.title',
        '@': {
          tag: {
            '@items': {
              '0': { lang: 'en' },
            },
          },
        },
      },
      '@': {
        config: { scope: 'test' },
      },
    },
  });
  assert.equal(imported.validation.valid, true);
  assert.equal(imported.finalized.meta?.errors?.length ?? 0, 0);
  assert.ok(imported.finalized.meta?.warnings?.some((diagnostic) => diagnostic.code === 'FINALIZE_UNRESOLVED_REFERENCE'));
});

test('refuses to materialize partial Telex without external state', () => {
  const input = 'telex.aes=1\nprofile=aes.partial.v1\n\npath=$.nested.answer\nkind=NumberLiteral\nvalue=42\n';
  const result = readTelexDocument(input);

  assert.equal(result.validation.valid, true);
  assert.deepEqual(result.finalized.document, {});
  assert.ok(result.finalized.meta?.errors?.some((diagnostic) => diagnostic.code === 'FINALIZE_PARTIAL_AES_UNSUPPORTED'));
});

test('exports AEON source to Telex while keeping the AEON workflow available', () => {
  const result = aeonToTelex('answer = 42');

  assert.equal(result.compile.errors.length, 0);
  assert.match(result.telex ?? '', /path=\$\.answer\nkind=NumberLiteral\nvalue=42/u);
});

test('writeAeon emits deterministic aeon text from object', () => {
  const result = writeAeon(
    {
      app: 'todo',
      todos: [
        { id: '1', title: 'Buy tea', done: false },
      ],
      version: 1,
    },
    {
      includeHeader: true,
      header: {
        encoding: 'utf-8',
        mode: 'transport',
        profile: 'aeon.gp.profile.v1',
        version: '1.0',
      },
    }
  );

  assert.equal(result.errors.length, 0);
  assert.ok(result.text.includes('app = "todo"'));
  assert.ok(result.text.includes('todos = ['));
});

test('readAeon compiles and finalizes aeon text', () => {
  const source = [
    ':mode = |transport|',
    'app = "todo"',
    'version = 1',
    'todos = [',
    '  { id = "1", title = "Buy tea", done = false, createdAt = "2026-03-05T00:00:00.000Z" }',
    ']',
  ].join('\n');

  const result = readAeon(source, {
    finalize: { mode: 'loose' },
  });

  assert.equal(result.compile.errors.length, 0);
  assert.equal(result.finalized.meta?.errors?.length ?? 0, 0);

  const doc = result.finalized.document as Record<string, unknown>;
  assert.equal(doc.app, 'todo');
  assert.equal(doc.version, 1);
  assert.ok(Array.isArray(doc.todos));
  assert.equal(doc['aeon:mode'], undefined);
});

test('readAeonChecked throws on compile/finalize errors and indexes events by canonical path', () => {
  const source = [
    ':mode = |strict|',
    'app:string = "todo"',
    'version:number = 1',
  ].join('\n');

  const result = readAeonChecked(source, {
    finalize: { mode: 'strict' },
  });

  assert.equal(result.eventsByPath.get('$.app')?.datatype, 'string');
  assert.equal(result.eventsByPath.get('$.version')?.datatype, 'number');
});

test('native JSON and Telex materialize a reference into an indexed node attribute', () => {
  const source = 'host@{xs=[<child@{a=1}>]} = 1\ncopy = ~host.@.xs[0].@.a';
  const compile = { target: 'legacy' as const, maxAttributeDepth: 2 };
  const native = readAeonChecked(source, { compile, finalize: { mode: 'strict' } });
  const exported = aeonToTelex(source, { compile, telex: { maxAttributeDepth: 2 } });
  assert.ok(exported.telex);
  const portable = readTelexDocumentChecked(exported.telex, {
    telex: { maxAttributeDepth: 2 }, finalize: { mode: 'strict', limits: { maxAttributeDepth: 2 } },
  });
  assert.deepEqual(native.finalized.document, portable.finalized.document);
  assert.equal(portable.finalized.document?.copy, 1);
});

test('portable materialization charges an indexed node attribute clone once', () => {
  const source = 'a = 1\nitems = [<child@{x=~a}>]';
  const exported = aeonToTelex(source, { compile: { target: 'legacy' } });
  assert.ok(exported.telex);
  const materialized = readTelexDocumentChecked(exported.telex, {
    finalize: { mode: 'strict', maxMaterializedWeight: 1 },
  });
  assert.deepEqual(materialized.finalized.document, {
    a: 1,
    items: [{ $node: 'child', '@': { x: 1 }, $children: [] }],
  });
});

test('readAeonChecked preserves structural identities on its public AES surface', () => {
  const source = String.raw`:mode = |transport|
<tag\ROOT\@{source\META\:string = "user"}(\CHILD\:string = "text")>`;
  const result = readAeonChecked(source, {
    finalize: { mode: 'loose' },
  });
  const event = result.eventsByPath.get('$.tag');

  assert.equal(event?.structuralId, 'ROOT');
  assert.equal(event?.annotations?.get('source')?.structuralId, 'META');
  assert.equal(event?.value.type, 'NodeLiteral');
  if (event?.value.type !== 'NodeLiteral') assert.fail('Expected NodeLiteral');
  assert.equal(event.value.structuralId, 'ROOT');
  assert.equal(event.value.children[0]?.type, 'TypedValue');
  if (event.value.children[0]?.type !== 'TypedValue') assert.fail('Expected headed child');
  assert.equal(event.value.children[0].structuralId, 'CHILD');
});

test('indexEventsByPath uses canonical formatted paths', () => {
  const source = [
    ':mode = |transport|',
    'root:object = {',
    '  items = [',
    '    { name = "tea" }',
    '  ]',
    '}',
  ].join('\n');

  const result = readAeon(source, {
    finalize: { mode: 'strict' },
  });

  const index = indexEventsByPath(result.compile.events);
  assert.ok(index.has('$.root.items[0].name'));
});

test('readAeonStrictCustom accepts declared custom mode with custom datatypes', () => {
  const source = [
    ':mode = |custom|',
    'message:msgContainer = {',
    '  bodyText:body = {',
    '    msg:string = "Hello"',
    '  }',
    '  random:salt = 0.123456',
    '}',
  ].join('\n');

  const result = readAeonStrictCustom(source);
  assert.equal(result.eventsByPath.get('$.message')?.datatype, 'msgContainer');
  assert.equal(result.eventsByPath.get('$.message.bodyText')?.datatype, 'body');
  assert.equal(result.eventsByPath.get('$.message.random')?.datatype, 'salt');
});

test('header-prose reads preserve authored mode and literal kind before JSON materialization', () => {
  const source = ':profile="aeon.gp.profile.v1"\n:mode=|strict|\nmsg=>`  Hi`';
  const result = readAeon(source, { compile: { mode: 'transport' } });
  assert.deepEqual(result, readAeon(source, { target: 'header-prose', compile: { mode: 'transport' } }));
  assert.throws(() => readAeonChecked(source, { compile: { mode: 'transport' } }), /claim failed/);
  assert.equal(aeonToTelex(source, { compile: { mode: 'transport' } }).telex, null);
  assert.equal(result.compile.inspection?.declaredMode, 'strict');
  assert.equal(result.compile.inspection?.claim, 'failed');
  assert.equal(indexEventsByPath(result.compile.events).get('$.msg')?.value.type, 'ProseLiteral');
  assert.deepEqual(result.finalized.document, { msg: 'Hi' });
  assert.throws(() => readAeonChecked(source, { target: 'header-prose' }), /UNTYPED_VALUE_IN_STRICT_MODE/);
});

test('development SDK keeps explicit projection, wire version and fail-closed output', () => {
  const source = ':profile="core"\n<x(>`  Hi`)>';
  const result = aeonToTelex(source, { compile: { target: 'header-prose' }, includeHeaders: true });
  assert.match(result.telex!, /^telex.aes=2\nprojection=aeon.document.v1\n/);
  const options = { nodes: 'tagged' } as const;
  const stream = decodeTelex2(new TextEncoder().encode(result.telex!), options);
  assert.deepEqual(stream.events, result.records);
  assert.deepEqual(decodeFilm2(encodeFilm2(stream, options), options), stream);
  assert.throws(() => decodeTelex2(new TextEncoder().encode(result.telex!)));
  assert.throws(() => decodeFilm2(Uint8Array.of(0xff)));
  for (const emit of [canonicalizeHeaderProse, gpCoveredBytes]) {
    const invalid = emit(Uint8Array.of(0xff));
    assert.equal(invalid.ok, false);
    assert.equal('bytes' in invalid, false);
  }
});

test('ordinary SDK reads and exports match the revised grammar and preserve plane identity', () => {
  const source = ':x=>`  H`\nx=>`  hello`\nraw=`  hello`';
  const finalize = { scope: 'full' } as const;
  const result = readAeonChecked(source, { finalize });
  assert.deepEqual(result, readAeonChecked(source, { target: 'header-prose', finalize }));
  assert.deepEqual(result.finalized.document, { header: { x: 'H' }, payload: { x: 'hello', raw: '  hello' } });
  assert.equal(result.eventsByPath.get('$.<"aeon">.x')?.value.type, 'ProseLiteral');
  assert.deepEqual(readAeonChecked(source, {
    finalize: { ...finalize, materialization: 'projected', includePaths: ['$.payload.raw'] },
  }).finalized.document, { header: {}, payload: { raw: '  hello' } });
  const legacy = 'aeon:header={profile="core"}';
  const body = readAeonChecked(legacy);
  assert.equal(body.compile.inspection?.headerPresent, false);
  assert.deepEqual(body.finalized.document, { aeon: { profile: 'core' } });
  assert.equal(readAeon(legacy, { target: 'legacy' }).compile.header?.fields.has('profile'), true);
  assert.throws(() => readAeon(legacy, { target: 'legacy', compile: { target: 'header-prose' } }), /Conflicting/);
  const wire = aeonToTelex(source, { includeHeaders: true });
  assert.equal(wire.telex, aeonToTelex(source, { compile: { target: 'header-prose' }, includeHeaders: true }).telex);
  assert.match(wire.telex!, /^telex\.aes=2\n/);
});

test('object writes retain omission or emit a valid requested header', () => {
  const data = { x: 1 };
  assert.equal(readAeonChecked(writeAeon(data).text).compile.inspection?.headerPresent, false);
  const generated = writeAeon(data, { includeHeader: true });
  assert.deepEqual(writeAeon(data, { includeHeader: true, header: {} }), generated);
  assert.deepEqual(generated.errors, []);
  assert.equal(readAeonChecked(generated.text).compile.inspection?.version, '1.0');
  assert.equal(writeAeon(data, { includeHeader: true, header: { mode: 'strict' } }).text, '');
  assert.match(writeAeon(data, { target: 'legacy', includeHeader: true }).text, /^aeon:header/);
});
