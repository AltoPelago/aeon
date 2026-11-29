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
