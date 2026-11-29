import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readFrozenNodeModelSuite } from './cts-carrier-inputs.mjs';
import { resolveCTSPath } from './repo-paths.mjs';

const coreManifest = resolveCTSPath('cts/core/v1/core-node-model-revision-cts.v1.snapshot-0.2.json');
execFileSync(process.execPath, [
  fileURLToPath(new URL('./run-wasm-core-cts.mjs', import.meta.url)), '--cts', coreManifest,
], { stdio: 'inherit' });

const manifestPath = resolveCTSPath('cts/canonical/v1/canonical-node-model-revision-cts.v1.snapshot-0.2.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
assert.equal(manifest.meta.lane, 'canonical');
assert.equal(manifest.meta.sut_protocol, 'cts.protocol.v1');
const suite = await readFrozenNodeModelSuite(manifestPath, manifest, 'canonical', 3);

const packageUrl = new URL('../implementations/typescript/packages/wasm/', import.meta.url);
const { loadAeonWasm } = await import(new URL('dist/index.js', packageUrl));
const runtime = await loadAeonWasm(readFileSync(new URL('pkg/aeon_wasm_bg.wasm', packageUrl)));
let passed = 0;
for (const vector of suite.tests) {
  const { source, options = {} } = vector.input;
  const runtimeOptions = {
    ordering: options.ordering,
    maxAttributeDepth: options.max_attribute_depth,
    maxOrderingEdges: options.max_ordering_edges,
  };
  const result = runtime.canonicalize(source, runtimeOptions);
  const { ok, errors, warnings, result: expected } = vector.expected;
  assert.equal(result.errors.length === 0, ok, vector.id);
  assert.deepEqual(warnings, [], vector.id);
  assert.equal(result.errors.length, errors.length, vector.id);
  for (const [index, error] of errors.entries()) {
    for (const [field, value] of Object.entries(error)) {
      assert.deepEqual(result.errors[index]?.[field], value, vector.id + ' ' + field);
    }
  }
  assert.equal(result.text, expected.canonical_text ?? '', vector.id);
  if (ok) {
    assert.deepEqual(runtime.canonicalize(result.text, runtimeOptions), result, vector.id + ' fixed point');
  }
  passed++;
  console.log('PASS ' + vector.id);
}
assert.equal(passed, 3);
console.log('Generated WASM canonical CTS passed ' + passed + ' vectors');
