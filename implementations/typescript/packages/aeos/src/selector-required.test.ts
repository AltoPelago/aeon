import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeTelex, formatPath, PARTIAL_AES_PROFILE, type TelexRecord } from '@altopelago/aeon-aes';
import { compile, compileToTelex } from '@altopelago/aeon-core';
import { parseSchemaSource, schemaToAeon } from './schema-codec.js';
import { validateTelex, validateTelexRecords } from './telex.js';
import type { ConstraintsV1, SchemaRule } from './types/schema.js';
import { validate } from './validate.js';

const selector = '$.contacts.*.email';
const required: ConstraintsV1 = { required: true };
const source = 'contacts = [{name = "Alice", email = "alice@example.com"}, {name = "Bob"}]';

test('selector presence reports Bob’s missing email in source AES and Telex', () => {
    const schema = parseSchemaSource(schemaToAeon({
        rules: [{ selector: '$.contacts.*.["email"]', constraints: required }],
    }));
    const compiled = compile(source);
    assert.deepEqual(compiled.errors, []);
    for (const result of [
        validate(compiled.events, schema),
        validateTelex(compileToTelex(source, { compile: { target: 'legacy' } }).telex!, schema),
    ]) {
        assert.equal(result.ok, false);
        assert.deepEqual(result.errors.map(({ code, path, span }) => [code, path, span]), [
            ['missing_required_field', '$.contacts[1].email', null],
        ]);
    }
    assert.equal(validate(compiled.events, {
        rules: [{ selector, constraints: { find_at_least: 1 } }],
    }).ok, true);
});

test('match bounds count existing fields independently of kind and presence', () => {
    const compiled = compile(source.replace('"alice@example.com"', '123'));
    assert.deepEqual(compiled.errors, []);
    const result = validate(compiled.events, {
        rules: [{ selector, constraints: { ...required, find_at_least: 2, kind: 'StringLiteral' } }],
    });
    assert.deepEqual(result.errors.map(({ code }) => code).sort(), [
        'kind_mismatch', 'missing_required_field', 'selector_cardinality_mismatch',
    ]);
    const noContacts = compile('contacts = []');
    assert.equal(validate(noContacts.events, {
        rules: [{ selector, constraints: { ...required, find_at_most: 0 } }],
    }).ok, true);
});

test('required selectors enforce their value constraints alongside exact and ordinary rules', () => {
    const input = 'contacts = [{email = 123}]';
    const events = compile(input).events;
    const wire = compileToTelex(input, { compile: { target: 'legacy' } }).telex!;
    const records: TelexRecord[] = [
        { path: '$.contacts', kind: 'ListNode' },
        { path: '$.contacts[0]', kind: 'ObjectNode' },
        { path: '$.contacts[0].email', kind: 'NumberLiteral', value: '123' },
    ];
    const requireString: SchemaRule = { selector, constraints: { ...required, kind: 'StringLiteral' } };
    const requireNumber: SchemaRule = { selector, constraints: { ...required, kind: 'NumberLiteral' } };
    const exactNumber: SchemaRule = { path: '$.contacts[0].email', constraints: { kind: 'NumberLiteral' } };
    const ordinaryNumber: SchemaRule = { selector, constraints: { kind: 'NumberLiteral' } };
    const ordinaryString: SchemaRule = { selector, constraints: { kind: 'StringLiteral' } };

    for (const [first, second] of [
        [exactNumber, requireString],
        [ordinaryNumber, requireString],
        [ordinaryString, requireNumber],
        [requireNumber, requireString],
    ] as const) {
        for (const rules of [[first, second], [second, first]]) {
            const schema = { rules };
            for (const result of [validate(events, schema), validateTelex(wire, schema), validateTelexRecords(records, schema)]) {
                assert.deepEqual(result.errors.map(({ code, path }) => [code, path]), [
                    ['kind_mismatch', '$.contacts[0].email'],
                ]);
            }
        }
    }
    assert.equal(validate(events, { rules: [exactNumber, requireNumber] }).ok, true);
    assert.equal(validate(events, { rules: [ordinaryNumber, ordinaryString] }).ok, true);
});

test('an overlapping required rule preserves the exact rule’s datatype override', () => {
    const events = compile('contacts = [{email:address = "alice@example.com"}]').events;
    const schema = {
        datatype_rules: { address: { min_length: 100 } },
        rules: [
            { path: '$.contacts[0].email', constraints: { min_length: 1 } },
            { selector, constraints: { ...required, kind: 'StringLiteral' } },
        ],
    };
    assert.equal(validate(events, schema).ok, true);
});

test('counted selectors enforce value constraints alongside overlapping rules', () => {
    const text = 'contacts = [{email = 1}]';
    const events = compile(text).events;
    const wire = compileToTelex(text, { compile: { target: 'legacy' } }).telex!;
    const records: TelexRecord[] = [
        {path: '$.contacts', kind: 'ListNode'},
        {path: '$.contacts[0]', kind: 'ObjectNode'},
        {path: '$.contacts[0].email', kind: 'NumberLiteral', value: '1'},
    ];
    const counted: SchemaRule = {selector, constraints: {find_at_least: 1, kind: 'StringLiteral'}};
    const exact: SchemaRule = {path: '$.contacts[0].email', constraints: {kind: 'NumberLiteral'}};
    const ordinary: SchemaRule = {selector, constraints: {kind: 'NumberLiteral'}};
    const countedNumber: SchemaRule = {selector, constraints: {find_at_most: 1, kind: 'NumberLiteral'}};
    for (const other of [exact, ordinary, countedNumber]) {
        for (const rules of [[other, counted], [counted, other]]) {
            const schema = {rules};
            for (const result of [validate(events, schema), validateTelex(wire, schema), validateTelexRecords(records, schema)]) {
                assert.deepEqual(result.errors.map(({code, path}) => [code, path]), [
                    ['kind_mismatch', '$.contacts[0].email'],
                ]);
            }
        }
    }
});

test('a selector presence or count error leaves an independent property rule active', () => {
    const contacts = source + '\npeople = {alice = {email = 123}}';
    const wire = compileToTelex(contacts, { compile: { target: 'legacy' } }).telex!;
    const records: TelexRecord[] = [
        { path: '$.contacts', kind: 'ListNode' },
        { path: '$.contacts[0]', kind: 'ObjectNode' },
        { path: '$.contacts[0].name', kind: 'StringLiteral', value: 'Alice' },
        { path: '$.contacts[0].email', kind: 'StringLiteral', value: 'alice@example.com' },
        { path: '$.contacts[1]', kind: 'ObjectNode' },
        { path: '$.contacts[1].name', kind: 'StringLiteral', value: 'Bob' },
        { path: '$.people', kind: 'ObjectNode' },
        { path: '$.people.alice', kind: 'ObjectNode' },
        { path: '$.people.alice.email', kind: 'NumberLiteral', value: '123' },
    ];
    const exactRules = [
        '$.contacts', '$.contacts[0]', '$.contacts[0].name', '$.contacts[1]', '$.contacts[1].name',
        '$.people', '$.people.alice',
    ].map(path => ({ path, constraints: {} }));
    const property: SchemaRule = {
        selector: '$.people.*&key("alice").email',
        constraints: { ...required, kind: 'StringLiteral' },
    };
    for (const [constraints, diagnostic] of [
        [required, ['missing_required_field', '$.contacts[1].email']],
        [{ find_at_least: 2 }, ['selector_cardinality_mismatch', selector]],
    ] as const) {
        const contactRule = { selector, constraints };
        for (const world of ['open', 'closed'] as const) {
            for (const rules of [[contactRule, property], [property, contactRule]]) {
                const schema = { world, rules: [...exactRules, ...rules], resource_policy: { max_property_inspections: 1 } };
                for (const result of [validateTelex(wire, schema), validateTelexRecords(records, schema)]) {
                    assert.deepEqual(result.errors.map(({ code, path }) => [code, path]).sort(), [
                        ['kind_mismatch', '$.people.alice.email'],
                        diagnostic,
                    ]);
                }
            }
        }
    }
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

test('schema-source clones retain the exact lexeme of match bounds', () => {
    const cloned = (bound: string) => `
defaults = {find_at_least:number = ${bound}}
aeos:schema = {
  rules:list<object> = [{
    selector:sansa = $.contacts.*
    constraints = ~defaults
  }]
}
`;
    assert.throws(() => parseSchemaSource(cloned('1e-400')), /find_at_least must be an integer/);
    assert.throws(() => parseSchemaSource(cloned('1.00000000000000000001')), /find_at_least must be an integer/);
    assert.equal(parseSchemaSource(cloned('1.0')).rules[0]?.constraints.find_at_least, 1);
});

test('closed-world coverage reuses marked selector matches at the exact property budget', () => {
    const propertySelector = '$.people.*&key("alice").email';
    const source = 'people = {alice = {email = "a@example.com"}}';
    const schema = {
        world: 'closed' as const,
        resource_policy: { max_property_inspections: 1 },
        rules: [
            { path: '$.people', constraints: {} },
            { path: '$.people.alice', constraints: {} },
            { selector: propertySelector, constraints: required },
        ],
    };
    assert.equal(validateTelex(compileToTelex(source, { compile: { target: 'legacy' } }).telex!, schema).ok, true);
    assert.deepEqual(validate(compile(source).events, { ...schema, world: 'open' }).errors.map(({ code, path }) => [code, path]), [
        ['invalid_schema_policy', propertySelector],
    ]);
});

test('mixed contracts share a property selector while applying each rule', () => {
    const selector = '$.people.*&key("alice").email';
    const source = 'people = {alice = {email = "a@example.com"}}';
    const perParent = { selector, constraints: required };
    const legacy = { selector, constraints: { kind: 'StringLiteral', required: true } };
    const telex = compileToTelex(source, { compile: { target: 'legacy' } }).telex!;
    for (const world of ['open', 'closed'] as const) {
        for (const rules of [[perParent, legacy], [legacy, perParent]]) {
            assert.equal(validateTelex(telex, {
                world,
                resource_policy: { max_property_inspections: 1 },
                rules: [{ path: '$.people', constraints: {} }, { path: '$.people.alice', constraints: {} }, ...rules],
            }).ok, true);
        }
    }
});

test('an incomplete presence selection does not reject otherwise allowed bindings', () => {
    const source = 'contacts = [{email = "alice@example.com"}, {email = "bob@example.com"}]';
    const result = validate(compile(source).events, {
        world: 'closed',
        resource_policy: { max_selector_expansions: 1 },
        rules: [
            { selector, constraints: required },
            { path: '$.contacts', constraints: {} },
            { path: '$.contacts[0]', constraints: {} },
            { path: '$.contacts[1]', constraints: {} },
        ],
    });
    assert.deepEqual(result.errors.map(({ code, path }) => [code, path]), [['invalid_schema_policy', selector]]);
});

test('invalid count literals under an unused schema root do not affect the selected root', () => {
    const source = `
aeos:schema = {
  rules:list<object> = [{selector:sansa = $.contacts.*, constraints = {find_at_least = 1}}]
}
schema = {
  rules = [{selector = "$.contacts.*", constraints = {find_at_least = 1e-400}}]
}
`;
    const constraints = parseSchemaSource(source).rules[0]?.constraints;
    assert.equal(constraints?.find_at_least, 1);
});

test('count-only selectors and required rules still find sparse AES fields', () => {
    const source = compile('contacts = [{email = "Alice"}]');
    const leaves = source.events.filter(event => formatPath(event.path) === '$.contacts[0].email');
    assert.equal(leaves.length, 1);
    const marked = { selector, constraints: required };
    const legacy = { selector, constraints: { find_at_least: 1 } };
    for (const rules of [[marked, legacy], [legacy, marked]]) {
        assert.equal(validate(leaves, { rules }).ok, true);
    }
});

test('mixed portable property rules retain matches through sparse scaffold parents', () => {
    const selector = '$.items.*&key("parent").email';
    const records: TelexRecord[] = [
        { path: '$.items', kind: 'ObjectNode' },
        { path: '$.items.parent.email', kind: 'NumberLiteral', value: '1' },
    ];
    const wire = encodeTelex(records, { profile: PARTIAL_AES_PROFILE });
    const marked = { selector, constraints: required };
    const legacy = { selector, constraints: { kind: 'StringLiteral', find_at_least: 1 } };
    for (const rules of [[marked, legacy], [legacy, marked]]) {
        const options = { resource_policy: { max_property_inspections: 1 }, rules };
        for (const result of [validateTelexRecords(records, options), validateTelex(wire, options)]) {
            assert.deepEqual(result.errors.map(({ code, path }) => [code, path]), [
                ['kind_mismatch', '$.items.parent.email'],
            ]);
        }
    }
});

test('the preview selector contract key is rejected', () => {
    const schema = parseSchemaSource(`
aeos:schema = {
  rules:list<object> = [{
    selector:sansa = $.contacts.*.email
    constraints = {required = true, selector_contract = "aeos.selector-required.v1"}
  }]
}
`);
    const result = validate(compile(source).events, schema);
    assert.equal(result.errors[0]?.code, 'unknown_constraint_key');
});

test('named siblings charge expansions in resolver order', () => {
    const { events } = compile('profile = {}\na = {}');
    const result = validate(events, {
        rules: [{ selector: '$.*.contact', constraints: { required: true } }],
        resource_policy: { max_selector_expansions: 1 },
    });
    assert.deepEqual(result.errors.map(({ code, path }) => [code, path]), [
        ['missing_required_field', '$.profile.contact'],
        ['invalid_schema_policy', '$.*.contact'],
    ]);
});

test('overlapping rules finish kind checks before string and world checks', () => {
    const { events } = compile('a = "x"\nb = "y"');
    const result = validate(events, {
        world: 'closed',
        rules: [
            { path: '$.a', constraints: { min_length: 3 } },
            { selector: '$.a', constraints: { find_at_least: 1, kind: 'NumberLiteral' } },
        ],
    });
    assert.deepEqual(result.errors.map(({ code }) => code), [
        'kind_mismatch', 'string_length_violation', 'unexpected_binding',
    ]);
});

test('each family follows declaration order and keeps overlapping matches together', () => {
    const { events } = compile('area = "y"\nzone = "x"');
    const result = validate(events, {rules: [
        {path: '$.zone', constraints: {pattern: '^[A-Z]+$', min_length: 3}},
        {path: '$.area', constraints: {min_length: 3, pattern: '^[A-Z]+$'}},
        {selector: '$.*', constraints: {find_at_least: 1, kind: 'NumberLiteral'}},
    ]});
    assert.deepEqual(result.errors.map(({code, path}) => [code, path]), [
        ['kind_mismatch', '$.area'], ['kind_mismatch', '$.zone'],
        ['string_length_violation', '$.zone'], ['string_length_violation', '$.area'],
        ['pattern_mismatch', '$.zone'], ['pattern_mismatch', '$.area'],
    ]);
});

test('a partial overlap does not defer the first wildcard target', () => {
    const { events } = compile('area = "y"\nzone = "x"');
    const result = validate(events, {rules: [
        {path: '$.area', constraints: {min_length: 3}},
        {selector: '$.*', constraints: {find_at_least: 1, kind: 'NumberLiteral'}},
    ]});
    assert.deepEqual(result.errors.map(({path}) => path), ['$.area', '$.zone', '$.area']);
});
