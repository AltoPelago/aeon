/** Check the copied source subset against the pinned experimental CTS authority. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  encodeHeaderCutoverFilm,
  encodeTelex,
  HeaderCutoverError,
  LEGACY_HEADER_MAPPING_REVISION,
  LEGACY_FILM_LAYOUT_REVISION,
  projectHeaderCutoverSource,
  readHeaderCutoverFilm,
  readHeaderCutoverTelex,
  REVISED_HEADER_MAPPING_REVISION,
  TAGGED_FILM_LAYOUT_REVISION,
} from '../implementations/typescript/packages/aes/dist/index.js';

const root = process.env.AEONITE_CTS_ROOT;
if (!root) throw new Error('Set AEONITE_CTS_ROOT to the pinned CTS checkout cts/ directory');
const manifest = JSON.parse(readFileSync(join(resolve(root), 'aes/v1/aes-header-cutover-cts.v1.next.json'), 'utf8'));
assert.equal(manifest.meta.snapshot_id, 'aes-header-cutover-cts-v1-snapshot-0.1');
assert.equal(manifest.meta.specification_revision, 'f73c90fc57d4df726e149bee82d5fcc03317c966');
assert.equal(manifest.meta.specification_source.sha256,
  'a500abf8d2c4845ac86f2a40c4d68c27702ceab7697d8ce11cdedcc169392fb4');
assert.equal(manifest.core_contract.specification_revision, REVISED_HEADER_MAPPING_REVISION);
assert.equal(manifest.header_mappings.legacy.specification_revision, LEGACY_HEADER_MAPPING_REVISION);
assert.equal(manifest.header_mappings.revised.specification_revision, REVISED_HEADER_MAPPING_REVISION);
assert.equal(manifest.film_layouts.legacy.specification_revision, LEGACY_FILM_LAYOUT_REVISION);
assert.equal(manifest.film_layouts.tagged.specification_revision, TAGGED_FILM_LAYOUT_REVISION);
assert.equal(manifest.suites.length, 1);
const suiteBytes = readFileSync(join(resolve(root), 'aes/v1', manifest.suites[0].file));
const digest = createHash('sha256').update(suiteBytes).digest('hex');
assert.equal(digest, manifest.suites[0].content_sha256);
assert.equal(digest, '72b6d45807a6a7332bc226455e86f53766bb79efe7fade8e9896743695340a7e');
const suite = JSON.parse(suiteBytes.toString('utf8'));
const copied = JSON.parse(readFileSync(new URL('../test-fixtures/header-cutover-source-0.1.json', import.meta.url), 'utf8'));
assert.equal(copied.authority_revision, 'bafd696b09c1b18b0b67e7ceca4fe2263be0e4b1');
assert.equal(copied.suite_sha256, digest);
const cases = suite.tests.filter(test => test.operation === 'project-source');
assert.equal(cases.length, 12);
const selected = cases.map(test => ({
  id: test.id, source: test.input.source, mappings: test.input.mappings,
  film_layout: test.input.film_layout,
  ...('native_addresses' in test.expected ? { native_addresses: test.expected.native_addresses } : {}),
  ...Object.fromEntries(test.input.mappings.map(mapping => [mapping, {
    ...('native_addresses' in test.expected
      ? { records: test.expected[mapping].records, telex: test.expected[mapping].telex,
          film_hex: test.expected[mapping].film_hex }
      : { ok: test.expected[mapping].ok, stage: test.expected[mapping].stage,
          diagnostic_code: test.expected[mapping].diagnostic_code }),
  }])),
}));
assert.deepEqual(copied.cases, selected, 'copied local vectors drifted from the pinned CTS subset');

let mappingRuns = 0;
let rejectionRuns = 0;
for (const test of cases) {
  for (const mapping of test.input.mappings) {
    const revision = mapping === 'legacy' ? LEGACY_HEADER_MAPPING_REVISION : REVISED_HEADER_MAPPING_REVISION;
    if (!('native_addresses' in test.expected)) {
      assert.equal(test.expected[mapping].ok, false, `${test.id} ${mapping} expected rejection`);
      assert.throws(() => projectHeaderCutoverSource(test.input.source, {
        coreRevision: manifest.core_contract.specification_revision,
        outputMappingRevision: revision,
      }, { profile: test.input.profile, projection: test.input.projection }),
      error => error instanceof HeaderCutoverError
        && error.code === test.expected[mapping].diagnostic_code
        && error.stage === test.expected[mapping].stage,
      `${test.id} ${mapping} rejection`);
      rejectionRuns += 1;
      continue;
    }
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
    assert.deepEqual(decoded.stream.records, projected.records, `${test.id} ${mapping} Telex records`);
    const filmLayoutRevision = manifest.film_layouts[test.input.film_layout].specification_revision;
    const filmContext = {
      inputMappingRevision: revision, routeMappingRevision: revision,
      filmLayoutRevision, requireDocumentProjection: true,
    };
    const film = encodeHeaderCutoverFilm({
      profile: test.input.profile, profileExplicit: true,
      projection: test.input.projection, projectionExplicit: true,
      records: projected.records,
    }, filmContext);
    assert.equal(Buffer.from(film).toString('hex'), test.expected[mapping].film_hex,
      `${test.id} ${mapping} Film`);
    const filmDecoded = readHeaderCutoverFilm(film, filmContext);
    assert.deepEqual(filmDecoded.stream.records, projected.records, `${test.id} ${mapping} Film records`);
    assert.deepEqual(filmDecoded.nativeAddresses, test.expected.native_addresses,
      `${test.id} ${mapping} Film native addresses`);
    mappingRuns += 1;
  }
}
assert.equal(mappingRuns, 21);
assert.equal(rejectionRuns, 2);
console.log(JSON.stringify({
  status: 'source-carrier-subset-passed', cases: cases.length, mapping_runs: mappingRuns,
  rejection_mapping_runs: rejectionRuns,
  suite_sha256: digest, specification_revision: manifest.meta.specification_revision,
}));
