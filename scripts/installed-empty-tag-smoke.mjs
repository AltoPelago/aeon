// Evaluated as an ES module from each isolated npm consumer.
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canonicalizeTelex, decodeFilm, encodeTelex, IncrementalFilmDecoder,
  parseTelex, projectPortableEvents, validateTelex,
} from '@altopelago/aeon-aes';
import { canonicalize } from '@altopelago/aeon-canonical';
import { compile } from '@altopelago/aeon-core';
import { loadAeonWasm } from '@altopelago/aeon-wasm';

const [mode, version] = process.argv.slice(1);
assert.ok(mode === 'candidate' || mode === 'baseline', mode);
const baseline = mode === 'baseline';
// This gate compares canonical bytes with the historical WASM and npm baseline.
const options = baseline ? {} : { target: 'legacy' };
const installed = join(realpathSync(process.cwd()), 'node_modules');
for (const name of ['aes', 'canonical', 'core', 'wasm']) {
  const specifier = '@altopelago/aeon-' + name;
  const packagePath = join(installed, specifier);
  const entry = realpathSync(fileURLToPath(import.meta.resolve(specifier)));
  assert.ok(entry.startsWith(packagePath + sep), entry);
  assert.equal(JSON.parse(readFileSync(join(packagePath, 'package.json'), 'utf8')).version, version, specifier);
}
const wasm = await loadAeonWasm(readFileSync(join(installed, '@altopelago/aeon-wasm/pkg/aeon_wasm_bg.wasm')));
const processSource = source => wasm.processAeon(source, { validationMode: 'declared' });
const codes = errors => errors.map(({ code }) => code);

const node = tag => ({ $node: tag, $children: [] });
const nodeRecord = (path, tag) => ({ path, kind: 'NodeLiteral', tag });
const listRecords = tag => [{ path: '$.items', kind: 'ListNode' }, nodeRecord('$.items[0]', tag)];
// Fixed Film frames in the tagged-node v1 layout. 0x19 is NodeLiteral;
// the tag string has length zero in the first two cases.
const cases = [
  ['named empty tag', '<""()>', true, [nodeRecord('$.[""]', '')], { '': node('') },
    '4f5f5fff01000a001906242e5b22225d00'],
  ['indexed empty tag', 'items=[<"">]', true, listRecords(''), { items: [node('')] },
    '4f5f5fff01000a001207242e6974656d730e00190a242e6974656d735b305d00'],
  ['named space tag', '<" ">', false, [nodeRecord('$.[" "]', ' ')], { ' ': node(' ') },
    '4f5f5fff01000c001907242e5b2220225d0120'],
  ['indexed space tag', 'items=[<" ">]', false, listRecords(' '), { items: [node(' ')] },
    '4f5f5fff01000a001207242e6974656d730f00190a242e6974656d735b305d0120'],
  ['empty property key', '""=1', false, [{ path: '$.[""]', kind: 'NumberLiteral', value: '1' }], { '': 1 },
    '4f5f5fff01000b000206242e5b22225d0131'],
];
const candidate = baseline ? JSON.parse(readFileSync(0, 'utf8')) : [];
const filmInvalidTag = error =>
  error.code === 'FILM_AES_INVALID' && error.diagnostics?.[0]?.code === 'AES_INVALID_TAG';
const filmTruncated = error => error.code === 'FILM_TRUNCATED';

function checkTelexValidation(input, expectedCodes, label) {
  for (const [reader, validate] of [['TypeScript', validateTelex], ['WASM', wasm.validateTelex]]) {
    const result = validate(input);
    assert.equal(result.valid, expectedCodes.length === 0, `${label} (${reader})`);
    assert.deepEqual(codes(result.diagnostics), expectedCodes, `${label} (${reader})`);
  }
}

function checkSource(source, records, document, label) {
  const compiled = compile(source, options);
  assert.deepEqual(compiled.errors, [], label);
  assert.deepEqual(projectPortableEvents(compiled.events), records, label);
  const processed = processSource(source);
  assert.deepEqual(processed.errors, [], label);
  assert.deepEqual(processed.finalized.document, document, label);
  return processed.canonical.text;
}

for (const [index, [label, source, empty, records, document, filmHex]] of cases.entries()) {
  const film = Buffer.from(filmHex, 'hex');
  assert.throws(() => decodeFilm(film.subarray(0, -1)), filmTruncated, label);
  if (baseline && empty) {
    const { canonical, telex } = candidate[index];
    for (const input of [source, canonical]) {
      assert.deepEqual(codes(compile(input).errors), ['SYNTAX_ERROR'], label);
      assert.deepEqual(codes(processSource(input).errors), ['SYNTAX_ERROR'], label);
    }
    checkTelexValidation(telex, ['AES_INVALID_TAG'], label);
    assert.throws(() => decodeFilm(film), filmInvalidTag, label);
    const incremental = new IncrementalFilmDecoder();
    assert.notEqual(incremental.push(film.subarray(0, -1)).status, 'complete', label);
    assert.throws(() => incremental.push(film.subarray(-1), { final: true }), filmInvalidTag, label);
    continue;
  }

  const formatted = canonicalize(source, options);
  assert.deepEqual(formatted.errors, [], label);
  const canonical = formatted.text;
  assert.equal(checkSource(source, records, document, label), canonical, label);
  assert.equal(checkSource(canonical, records, document, label), canonical, label);
  if (label === 'named empty tag') assert.ok(canonical.endsWith('<"">\n'), label);
  const telex = encodeTelex(records);
  assert.deepEqual(parseTelex(telex).records, records, label);
  checkTelexValidation(telex, [], label);
  assert.equal(canonicalizeTelex(telex), telex, label);
  assert.equal(wasm.canonicalizeTelex(telex), telex, label);
  assert.deepEqual(wasm.materializeTelex(telex).document, document, label);
  if (empty) {
    assert.match(telex, /\ntag=\n/u, label);
    const missingTag = telex.replace('tag=\n', '');
    checkTelexValidation(missingTag, ['AES_INVALID_TAG'], label);
  }
  assert.deepEqual(decodeFilm(film).records, records, label);
  const incremental = new IncrementalFilmDecoder();
  assert.notEqual(incremental.push(film.subarray(0, -1)).status, 'complete', label);
  const end = incremental.push(film.subarray(-1), { final: true });
  assert.equal(end.status, 'complete', label);
  assert.deepEqual(end.stream.records, records, label);

  if (baseline) assert.deepEqual({ canonical, telex }, candidate[index], label);
  else candidate.push({ canonical, telex });
}

assert.deepEqual(codes(compile('<>').errors), ['SYNTAX_ERROR']);
assert.deepEqual(codes(processSource('<>').errors), ['SYNTAX_ERROR']);
console.log(JSON.stringify(baseline ? { version, status: 'pass', cases: cases.length } : candidate));
