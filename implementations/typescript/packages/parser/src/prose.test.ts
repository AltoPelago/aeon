import assert from 'node:assert/strict';
import { it } from 'node:test';
import { isValidProse, normalizeProse } from './prose.js';

it('checks established prose against the normaliser across blank lines and mixed indentation', () => {
    const lines = ['', ' ', '\t', 'text ', ' text', '\ttext', ' \ttext', '\t text', '😀', '\u00a0', '\r'];
    for (const first of lines) {
        for (const middle of lines) {
            for (const last of lines) {
                const value = [first, middle, last].join('\n');
                assert.equal(isValidProse(value), normalizeProse(value) === value, JSON.stringify(value));
            }
        }
    }
    assert.equal(isValidProse(''), true);
    assert.equal(isValidProse('a\n'.repeat(512) + 'z'), true);
    assert.equal(isValidProse('a\uD800z'), false);
    assert.equal(isValidProse('a\uDC00z'), false);
    assert.equal(isValidProse(null), false);
});
