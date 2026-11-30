import assert from 'node:assert/strict';
import test from 'node:test';
import { compile, compileToTelex } from '@altopelago/aeon-core';
import { SELECTOR_REQUIRED_CONTRACT } from './rules/selectorRequired.js';
import { parseSchemaSource, schemaToAeon } from './schema-codec.js';
import { validateTelex } from './telex.js';
import type { ConstraintsV1 } from './types/schema.js';
import { validate } from './validate.js';

const selector = '$.contacts.*.email';
const required: ConstraintsV1 = { required: true, selector_contract: SELECTOR_REQUIRED_CONTRACT };
const source = 'contacts = [{name = "Alice", email = "alice@example.com"}, {name = "Bob"}]';

test('selector presence reports Bob’s missing email in source AES and Telex', () => {
    const schema = parseSchemaSource(schemaToAeon({
        rules: [{ selector: '$.contacts.*.["email"]', constraints: required }],
    }));
    const compiled = compile(source);
    assert.deepEqual(compiled.errors, []);
    for (const result of [
        validate(compiled.events, schema),
        validateTelex(compileToTelex(source).telex!, schema),
    ]) {
        assert.equal(result.ok, false);
        assert.deepEqual(result.errors.map(({ code, path, span }) => [code, path, span]), [
            ['missing_required_field', '$.contacts[1].email', null],
        ]);
    }
    assert.equal(validate(compiled.events, {
        rules: [{ selector, constraints: { required: true } }],
    }).ok, true);
});

test('match bounds count existing fields independently of type and presence', () => {
    const compiled = compile(source.replace('"alice@example.com"', '123'));
    assert.deepEqual(compiled.errors, []);
    const result = validate(compiled.events, {
        rules: [{ selector, constraints: { ...required, find_at_least: 2, type: 'StringLiteral' } }],
    });
    assert.deepEqual(result.errors.map(({ code }) => code).sort(), [
        'missing_required_field', 'selector_cardinality_mismatch', 'type_mismatch',
    ]);
    const noContacts = compile('contacts = []');
    assert.equal(validate(noContacts.events, {
        rules: [{ selector, constraints: { ...required, find_at_most: 0 } }],
    }).ok, true);
});

test('schema admission checks selector shape, endpoint ordering and precision', () => {
    const constraints: ConstraintsV1[] = [
        { find_at_least: -1 },
        { find_at_most: 2147483648 },
        { find_at_least: 0.5 },
        { find_at_least: 2, find_at_most: 1 },
    ];
    for (const entry of constraints) {
        const result = validate([], { rules: [{ selector, constraints: entry }] });
        assert.equal(result.errors[0]?.code, 'invalid_schema_policy');
    }
    const wildcardOnly = validate([], { rules: [{ selector: '$.contacts.*', constraints: required }] });
    assert.equal(wildcardOnly.errors[0]?.code, 'invalid_schema_policy');
    const encoded = schemaToAeon({
        rules: [{ selector, constraints: { find_at_least: 1 } }],
    });
    const fractional = encoded.replace(/(find_at_least[^=]*=\s*)1/, (_, prefix) => prefix + '1.00000000000000000001');
    assert.notEqual(fractional, encoded);
    assert.throws(() => parseSchemaSource(fractional));
});

test('one rule checks 5,000 contacts and charges missing fields to the budget', () => {
    const contacts = Array.from({ length: 4999 }, () => '{email = "present"}');
    contacts.push('{name = "Bob"}');
    const compiled = compile(`contacts = [${contacts.join(', ')}]`);
    assert.deepEqual(compiled.errors, []);
    const result = validate(compiled.events, { rules: [{ selector, constraints: required }] });
    assert.deepEqual(result.errors.map(({ path }) => path), ['$.contacts[4999].email']);
    const limited = validate(compiled.events, {
        resource_policy: { max_selector_expansions: 4999 },
        rules: [{ selector, constraints: required }],
    });
    assert.equal(limited.ok, false);
    assert.match(limited.errors[0]!.message, /max_selector_expansions/);
});
