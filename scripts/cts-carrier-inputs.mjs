import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const aesLimitNames = {
    max_events: 'maxEvents',
    max_path_depth: 'maxPathDepth',
    max_path_characters: 'maxPathCharacters',
    max_attribute_depth: 'maxAttributeDepth',
    max_value_nesting_depth: 'maxValueNestingDepth',
    max_string_codepoints: 'maxStringCodepoints',
    max_key_segment_codepoints: 'maxKeySegmentCodepoints',
    max_list_items: 'maxListItems',
    max_tuple_items: 'maxTupleItems',
    max_generic_depth: 'maxGenericDepth',
    max_generic_arguments: 'maxGenericArguments',
    max_clarifier_values: 'maxClarifierValues',
    max_datatype_components: 'maxDatatypeComponents',
};

export async function readCtsSuite(manifestPath, suiteRef, requireDigest) {
    const suitePath = path.resolve(path.dirname(manifestPath), suiteRef.file);
    const bytes = await readFile(suitePath);
    if (requireDigest || suiteRef.content_sha256 !== undefined) {
        assert.equal(createHash('sha256').update(bytes).digest('hex'), suiteRef.content_sha256,
            `${suiteRef.id}: suite digest differs from the selected manifest`);
    }
    return JSON.parse(bytes.toString('utf8'));
}

// These digests are from the frozen CTS authority revision, independent of the local manifest.
const frozenNodeModelDigests = {
    core: '01236e0592bc9fb7a0a7b9917a4f3653e7f06b5954f5004beb1e74f08b61dcaa',
    aes: 'c47cc96aef39d9c7bb9b02a0108766198cca043c2474bf1c1fbf97c9caa37ca0',
    canonical: '01fa5ba1135fec99d7d0b6e7d4a8b3e9362d2f7eecd907284f918bff1e2d8f4b',
    sansa: '58508516fdddd4d83c74933b16e1c7661b30260244c1f28398c47ee0bc786231',
};

export async function readFrozenNodeModelSuite(manifestPath, manifest, area, expectedCount) {
    assert.equal(path.basename(manifestPath), `${area}-node-model-revision-cts.v1.snapshot-0.2.json`);
    assert.equal(manifest.meta.snapshot_id, `${area}-node-model-revision-cts-v1-snapshot-0.2`);
    assert.equal(manifest.meta.status, 'experimental');
    assert.equal(manifest.meta.specification_revision, '7fd63f608aaa5925af21a49e5285ddc29f6910e6');
    assert.equal(manifest.meta.expected_test_count, expectedCount);
    assert.equal(manifest.suites.length, 1);
    const [suiteRef] = manifest.suites;
    assert.equal(suiteRef.id, `${area}-node-model-revision`);
    assert.equal(suiteRef.file, 'snapshots/0.2/node-model-revision.json');
    assert.deepEqual(suiteRef.exclude_tests ?? [], []);
    assert.equal(suiteRef.content_sha256, frozenNodeModelDigests[area],
        `${suiteRef.id}: manifest digest differs from the frozen authority`);
    const suite = await readCtsSuite(manifestPath, suiteRef, true);
    assert.equal(suite.id, suiteRef.id);
    assert.equal(suite.tests.length, expectedCount);
    assert.equal(new Set(suite.tests.map(test => test.id)).size, expectedCount, 'Frozen CTS case IDs must be unique');
    return suite;
}
