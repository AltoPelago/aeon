import assert from 'node:assert/strict';
import test from 'node:test';
import { emitEvents, formatPath, resolvePaths } from '@altopelago/aeon-aes';
import { tokenize } from '@altopelago/aeon-lexer';
import { parse } from '@altopelago/aeon-parser';
import renderingFixtures from '../../../../../test-fixtures/canonical-rendering-boundaries.json' with { type: 'json' };
import taggedFixtures from '../../../../../test-fixtures/canonical-rendering-boundaries-tagged-nodes.json' with { type: 'json' };
import { canonicalize as canonicalizeSource, canonicalizeAes as canonicalizeEvents, type CanonicalAesInput } from './index.js';

// These fixtures pin historical canonical bytes, including the implicit header.
const canonicalize: typeof canonicalizeSource = (source, options) =>
    canonicalizeSource(source, { ...options, target: 'legacy' });
const canonicalizeAes: typeof canonicalizeEvents = (input, options) =>
    canonicalizeEvents(input, { ...options, target: 'legacy' });

const options = { maxAttributeDepth: 2, maxClarifierValues: 3 };

function assignments(source: string): CanonicalAesInput {
    const lexed = tokenize(source);
    assert.deepEqual(lexed.errors, [], source);
    const parsed = parse(lexed.tokens, options);
    assert.deepEqual(parsed.errors, [], source);
    assert.ok(parsed.document);
    const emitted = emitEvents(resolvePaths(parsed.document, { indexedPaths: true }));
    assert.deepEqual(emitted.errors, [], source);
    const { header } = parsed.document;
    return { events: emitted.events, ...(header ? { header } : {}) };
}

test('native AES matches source canonicalization byte for byte', () => {
    const additional = [
        '',
        'aeon:header = {}',
        'aeon:header = { mode = "transport", meta = ["v", 2] }\n"aeon:meta" = ["body"]',
        'aeon:mode = "transport"\na = 1',
        'z = 9007199254740993\na = ~z\np = ~>z',
        'z@{unit="cm"}=1\na=~z.@.unit',
        'x = (:custom[9007199254740993] = 1.00, >`a`)\ny:list<custom["x"]> = []',
        'x:custom["9007199254740993", 9007199254740993, 1.00] = 0',
        '<""(23:55:60.123456789012)>',
        'items = [{}, [], (), <"">]',
        '<tag(\n  \\item\\@{label:type="name"}:thing = "before"\n)>',
    ];
    const taggedById = new Map(taggedFixtures.map(fixture => [fixture.id, fixture.source]));
    const fixtures = renderingFixtures.map(fixture => taggedById.get(fixture.id) ?? fixture.source);
    const sources = [...fixtures, ...additional];
    for (const source of sources) {
        const input = assignments(source);
        const expected = canonicalize(source, options);
        assert.deepEqual(expected.errors, [], source);
        assert.deepEqual(canonicalizeAes(input, options), expected, source);
    }
});

test('nested assignment edits override stale object, list, tuple, and node payloads', () => {
    const source = 'record = {\n items = [{count = 1}, 2]\n pair = ("old", 3)\n <label("before")>\n}';
    const edited = 'record = {\n items = [{count = 9007199254740993}, 2]\n pair = ("new", 3)\n <label("after")>\n}';
    const original = assignments(source);
    const originalSnapshot = structuredClone(original);
    const changed = assignments(edited);
    const edits = new Set(['$.record.items[0].count', '$.record.pair[0]', '$.record.label[0]']);
    const editedChildren = new Map(changed.events.filter(event => edits.has(formatPath(event.path)))
        .map(event => [formatPath(event.path), event]));
    assert.equal(editedChildren.size, edits.size);
    const input = { ...original, events: original.events.map(event => editedChildren.get(formatPath(event.path)) ?? event) };
    assert.equal(input.events[0], original.events[0]);
    assert.deepEqual(canonicalizeAes(input), canonicalize(edited));
    assert.deepEqual(original, originalSnapshot);
});

test('header and body edits stay in their own planes', () => {
    const source = 'aeon:header = {meta = {value = 1}}\n"aeon:meta" = {value = 2}';
    const edited = 'aeon:header = {meta = {value = 3}}\n"aeon:meta" = {value = 2}';
    const original = assignments(source);
    const replacement = assignments(edited).events.find(event => event.sourcePlane === 'header' && event.key === 'value');
    assert.ok(replacement);
    const events = original.events.map(event => event.sourcePlane === 'header' && event.key === 'value' ? replacement : event);
    assert.deepEqual(canonicalizeAes({ ...original, events }), canonicalize(edited));
});

test('adding and removing member events controls the rendered object', () => {
    const original = assignments('settings = {old = 1}');
    const edited = 'settings = {new = 2}';
    const events = [...original.events.slice(0, 1), ...assignments(edited).events.slice(1)];
    assert.deepEqual(canonicalizeAes({ events }), canonicalize(edited));
});

test('invalid event graphs return diagnostics and empty text', () => {
    const object = assignments('a = {b = 1}').events;
    const list = assignments('a = [1, 2]').events;
    for (const events of [object.slice(1), [...object, object[1]!], [list[0]!, list[2]!]]) {
        const result = canonicalizeAes({ events });
        assert.equal(result.text, '');
        assert.equal(result.errors[0]?.code, 'CANONICAL_INVALID_AES');
    }
    const reference = assignments('z = 1\na = ~z').events;
    const result = canonicalizeAes({ events: reference.slice(1) });
    assert.equal(result.text, '');
    assert.equal(result.errors[0]?.code, 'MISSING_REFERENCE_TARGET');
});

test('reference validation uses the supplied event order across descendants and header planes', () => {
    for (const [source, order] of [
        ['z = {a = 1}\ny = ~z.a', [0, 2, 1]],
        ['z = [1]\ny = ~>z[0]', [0, 2, 1]],
        ['z@{unit = "cm"} = 1\ny = ~z.@.unit', [1, 0]],
        ['aeon:header = {x = 1}\n"aeon:x" = 2\ny = ~"aeon:x"', [0, 2, 1]],
    ] as const) {
        const input = assignments(source);
        assert.deepEqual(canonicalizeAes(input), canonicalize(source));
        const events = order.map(index => input.events[index]!);
        const result = canonicalizeAes({ ...input, events });
        assert.equal(result.text, '', source);
        assert.equal(result.errors[0]?.code, 'FORWARD_REFERENCE', source);
        const sourceIndex = events.findIndex(event => event.key === 'y');
        const error = result.errors[0];
        assert.ok(error && 'sourceIndex' in error, source);
        assert.equal(error.sourceIndex, sourceIndex, source);
    }
});

test('a removed target cannot survive in the parent event’s stale AST', () => {
    const input = assignments('z = {a = 1}\ny = ~z.a');
    const result = canonicalizeAes({ events: [input.events[0]!, input.events[2]!] });
    assert.equal(result.text, '');
    assert.equal(result.errors[0]?.code, 'MISSING_REFERENCE_TARGET');
});

test('native value depth rejects an over-limit container before reading subsequent events', () => {
    const input = assignments('payload = [[1, 2, 3]]');
    let consumed = 0;
    const events = [...input.events];
    Object.defineProperty(events, Symbol.iterator, {
        value: function* () {
            for (const event of input.events) {
                consumed++;
                yield event;
            }
        },
    });

    const result = canonicalizeAes({ events }, { maxValueNestingDepth: 1 });
    assert.equal(result.text, '');
    assert.equal(result.errors[0]?.code, 'NESTING_DEPTH_EXCEEDED');
    assert.equal(consumed, 2);
    assert.deepEqual(canonicalizeAes(input, { maxValueNestingDepth: 2 }),
        canonicalize('payload = [[1, 2, 3]]', { maxValueNestingDepth: 2 }));
});

test('depth limits cover both document planes and values embedded in annotations', () => {
    for (const [source, limits, diagnostic] of [
        ['aeon:header = {meta = [[1]]}', { maxValueNestingDepth: 1 }, 'NESTING_DEPTH_EXCEEDED'],
        ['payload@{meta = [[1]]} = 0', { maxValueNestingDepth: 1 }, 'NESTING_DEPTH_EXCEEDED'],
        ['<payload@{meta = [1]}>', { maxValueNestingDepth: 1 }, 'NESTING_DEPTH_EXCEEDED'],
        ['payload@{<meta(1)>} = 0', { maxValueNestingDepth: 0 }, 'NESTING_DEPTH_EXCEEDED'],
        ['payload@{meta@{label = 1} = 0} = 0', { maxAttributeDepth: 1 }, 'ATTRIBUTE_DEPTH_EXCEEDED'],
        ['payload@{<meta@{label = 1}>} = 0', { maxAttributeDepth: 1 }, 'ATTRIBUTE_DEPTH_EXCEEDED'],
        ['payload@{meta = {child@{inner@{label = 1} = 0} = 0}} = 0',
            { maxAttributeDepth: 1 }, 'ATTRIBUTE_DEPTH_EXCEEDED'],
    ] as const) {
        const input = assignments(source);
        const result = canonicalizeAes(input, limits);
        assert.equal(result.text, '', source);
        assert.equal(result.errors[0]?.code, diagnostic, source);
        assert.equal(canonicalize(source, limits).errors[0]?.code, diagnostic, source);
        assert.deepEqual(canonicalizeAes(input, options), canonicalize(source, options), source);
    }
});
