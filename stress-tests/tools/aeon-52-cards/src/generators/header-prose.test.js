import assert from 'node:assert/strict';
import test from 'node:test';
import { ALL_FEATURES } from '../model/features.js';
import { buildPairDocument, buildSingleDocument } from './document-builder.js';
import { buildReferencePairModel, generateDepthTrees, renderReferencePair } from './depth-tree.js';

const revised = { target: 'header-prose' };
const feature = id => ALL_FEATURES.find(item => item.id === id);

test('named node features keep the generated key, tag and nesting', () => {
    for (const [id, tag] of [
        ['node-simple', 'div'], ['node-nested', 'div'], ['node-with-attrs', 'span'],
        ['layout-node-mixed-separators', 'div'], ['nesting-node-in-node', 'ul'],
    ]) {
        const { source } = buildSingleDocument(feature(id), revised);
        assert.match(source, /^:aeon = \{\n  mode:symbol = \|strict\|\n\}\n\w+0:object = \{ </);
        assert.ok(source.includes('<' + tag));
        assert.match(source, /:node\([\s\S]*\)> \}\n$/);
        if (tag === 'span') assert.ok(source.includes('@{id:string = "text", class:string = "dark"}'));
    }
    const pair = buildPairDocument(feature('node-simple'), feature('type-custom'), 0, revised);
    assert.ok(pair.source.includes('mode:symbol = |custom|'));
    assert.ok(pair.source.includes('tp1:myCustom = true'));
});

test('recursive clones and pointers address the contained node, including quoted keys', () => {
    const options = { ...revised, count: 16, includeLayoutMutations: false, invalidMutationRate: 0 };
    const trees = generateDepthTrees({ ...options, seed: 1729 });
    assert.ok(trees[0].source.includes('~>$.root0_0.section'));
    assert.ok(trees[1].source.includes('~$.root0_0.obj4_0_1.title'));
    assert.ok(trees[15].source.includes('~root0_0.cell'));
    assert.ok(trees[15].source.includes('~>root0_0.cell'));
    assert.ok(trees[5].source.includes(':toggle = yes'));
    assert.ok(trees[6].source.includes('mode:symbol = |custom|'));
    const quoted = generateDepthTrees({ ...options, seed: 0 });
    assert.ok(quoted[10].source.includes('~$.root0_0.["obj4_0-quoted-1"].div'));
});

test('each negative tree exercises exactly one mutation', () => {
    const docs = generateDepthTrees({ ...revised, seed: 42, count: 32, invalidMutationRate: 1 });
    const negatives = docs.filter(d => !d.expectPass);
    assert.equal(negatives.length, 32);
    const kinds = new Set();
    for (const doc of negatives) {
        const errors = doc.features.filter(f => f.endsWith('-invalid'));
        assert.equal(errors.length, 1);
        kinds.add(errors[0]);
        assert.equal(doc.source.includes('/* unterminated block'), errors[0] === 'comment-unterminated-block-invalid');
    }
    assert.equal(kinds.size, 4);
});

test('the paired graph changes only the header and keeps both seeded body layouts', () => {
    const model = buildReferencePairModel(1729, 0);
    const old = renderReferencePair(model);
    const current = renderReferencePair(model, revised);
    assert.deepEqual(current.expectedGraph.filter(e => e.path), old.expectedGraph.filter(e => e.path));
    assert.deepEqual(current.expectedGraph.filter(e => e.header), [{
        header: '$.mode', kind: 'SymbolicLiteral', value: 'transport',
        datatype: 'symbol', generics: [], clarifiers: [],
    }]);
    for (const [i, source] of current.sources.entries()) {
        assert.ok(source.startsWith(':aeon = {'));
        assert.equal(source.slice(source.indexOf('}')), old.sources[i].slice(old.sources[i].indexOf('}')));
    }
});
