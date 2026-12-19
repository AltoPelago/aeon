/** Check the copied source subset against the pinned experimental CTS authority. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  encodeTelex,
  LEGACY_HEADER_MAPPING_REVISION,
  projectHeaderCutoverSource,
  readHeaderCutoverTelex,
  REVISED_HEADER_MAPPING_REVISION,
} from '../implementations/typescript/packages/aes/dist/index.js';

const root = process.env.AEONITE_CTS_ROOT;
if (!root) throw new Error('Set AEONITE_CTS_ROOT to the pinned CTS checkout cts/ directory');
const manifest = JSON.parse(readFileSync(join(resolve(root), 'aes/v1/aes-header-cutover-cts.v1.next.json'), 'utf8'));
assert.equal(manifest.meta.snapshot_id, 'aes-header-cutover-cts-v1-snapshot-0.1');
assert.equal(manifest.meta.specification_revision, REVISED_HEADER_MAPPING_REVISION);
assert.equal(manifest.core_contract.specification_revision, REVISED_HEADER_MAPPING_REVISION);
assert.equal(manifest.header_mappings.legacy.specification_revision, LEGACY_HEADER_MAPPING_REVISION);
assert.equal(manifest.header_mappings.revised.specification_revision, REVISED_HEADER_MAPPING_REVISION);
assert.equal(manifest.suites.length, 1);
const suiteBytes = readFileSync(join(resolve(root), 'aes/v1', manifest.suites[0].file));
const digest = createHash('sha256').update(suiteBytes).digest('hex');
assert.equal(digest, manifest.suites[0].content_sha256);
assert.equal(digest, '193fe9a5edbb4465daa23a154b30b8bf9c91a9c3b3a7ad9f6ec9447fcc7806a9');
const suite = JSON.parse(suiteBytes.toString('utf8'));
const copied = JSON.parse(readFileSync(new URL('../test-fixtures/header-cutover-source-0.1.json', import.meta.url), 'utf8'));
assert.equal(copied.authority_revision, '830e188a6b5bdfd418bdf149ecf1cd6c97be127f');
assert.equal(copied.suite_sha256, digest);
const cases = suite.tests.filter(test => test.operation === 'project-source');
assert.equal(cases.length, 8);
const selected = cases.map(test => ({
  id: test.id, source: test.input.source, mappings: test.input.mappings,
  native_addresses: test.expected.native_addresses,
  ...Object.fromEntries(test.input.mappings.map(mapping => [mapping, {
    records: test.expected[mapping].records, telex: test.expected[mapping].telex,
  }])),
}));
assert.deepEqual(copied.cases, selected, 'copied local vectors drifted from the pinned CTS subset');

let mappingRuns = 0;
for (const test of cases) {
  for (const mapping of test.input.mappings) {
    const revision = mapping === 'legacy' ? LEGACY_HEADER_MAPPING_REVISION : REVISED_HEADER_MAPPING_REVISION;
    const projected = projectHeaderCutoverSource(test.input.source, {
      coreRevision: manifest.core_contract.specification_revision,
      outputMappingRevision: revision,
    }, { profile: test.input.profile, projection: test.input.projection });
    assert.deepEqual(projected.nativeAddresses, test.expected.native_addresses, `${test.id} ${mapping} native addresses`);
    assert.deepEqual(projected.records, test.expected[mapping].records, `${test.id} ${mapping} records`);
    const telex = encodeTelex(projected.records, {
      profile: test.input.profile, projection: test.input.projection,
    });
    assert.equal(telex, test.expected[mapping].telex, `${test.id} ${mapping} Telex`);
    const decoded = readHeaderCutoverTelex(telex, {
      inputMappingRevision: revision, routeMappingRevision: revision,
      requireDocumentProjection: true,
    });
    assert.deepEqual(decoded.nativeAddresses, test.expected.native_addresses, `${test.id} ${mapping} round trip`);
    mappingRuns += 1;
  }
}
console.log(JSON.stringify({
  status: 'source-subset-passed', cases: cases.length, mapping_runs: mappingRuns,
  suite_sha256: digest, specification_revision: manifest.meta.specification_revision,
}));
