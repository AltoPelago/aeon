import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compile } from '@altopelago/aeon-core';
import {
    addAlternative, inferSchemaFromAeon, normalizeSchemaObject, parseSchemaSource, projectSchemaToAeon, schemaToAeon,
    validate, validateTelexRecords, type ConstraintsV1, type SchemaV1,
} from './index.js';

function schema(constraints: ConstraintsV1): SchemaV1 {
    return { rules: [{ path: '$.n', constraints }] };
}

function check(source: string, constraints: ConstraintsV1) {
    const compiled = compile('n = ' + source);
    assert.deepEqual(compiled.errors, []);
    return validate(compiled.events, schema(constraints));
}

test('finite number form and exact integrality agree on native and canonical AES', () => {
    for (const [source, canonical, number_form, integral] of [
        ['42', '42', 'integer', true],
        ['42.0', '42.0', 'decimal', true],
        ['4.2e1', '4.2e1', 'exponent', true],
        ['42e0', '42e0', 'exponent', true],
        ['1.0E+03', '1e3', 'exponent', true],
        ['1_2.3_0e+0_1', '12.3e1', 'exponent', true],
        ['1200e-2', '1200e-2', 'exponent', true],
        ['1200e-3', '1200e-3', 'exponent', false],
        ['-0.00E-42', '-0e0', 'exponent', true],
        ['.5', '0.5', 'decimal', false],
        ['9007199254740993.1', '9007199254740993.1', 'decimal', false],
        ['1e-99999999999999999999', '1e-99999999999999999999', 'exponent', false],
        ['1e99999999999999999999', '1e99999999999999999999', 'exponent', true],
    ] as const) {
        const constraints = { kind: 'NumberLiteral', number_form, integral };
        const portable = validateTelexRecords([{ path: '$.n', kind: 'NumberLiteral', value: canonical }], schema(constraints));
        for (const result of [check(source, constraints), portable]) {
            assert.deepEqual(result.errors, [], source);
            assert.equal(result.guarantees['$.n']?.includes('integer-representable'), integral, source);
            assert.equal(result.guarantees['$.n']?.includes('float-representable'), true, source);
        }
        assert.deepEqual(check(source, { integral: !integral }).errors.map(e => e.code), ['numeric_form_violation']);
    }
});

test('numeric diagnostics are independent and ordered', () => {
    const result = check('-1.5', { number_form: 'integer', integral: true, sign: 'unsigned' });
    assert.deepEqual(result.errors.map(e => e.code), Array(3).fill('numeric_form_violation'));
    assert.match(result.errors[0]!.message, /number_form/);
    assert.match(result.errors[1]!.message, /integral/);
    assert.deepEqual(check('"42"', { number_form: 'integer', integral: true }).errors.map(e => e.code),
        ['constraint_inapplicable']);
    assert.deepEqual(check('"42"', { kind: 'NumberLiteral', datatype: 'int', integral: true }).errors.map(e => e.code),
        ['datatype_mismatch', 'kind_mismatch']);
    assert.deepEqual(check('Infinity', { kind: 'NumberLiteral', allow_infinity: true, integral: false }).errors.map(e => e.code),
        ['constraint_inapplicable']);
});

test('legacy constraints and malformed numeric policies fail recursively', () => {
    for (const [constraints, code] of [
        [{ type: 'NumberLiteral' }, 'unknown_constraint_key'],
        [{ type_is: 'tuple' }, 'unknown_constraint_key'],
        [{ any_of: [{ kind: 'FloatLiteral' }] }, 'invalid_schema_policy'],
        [{ attributes: { score: { kind: 'IntegerLiteral' } } }, 'invalid_schema_policy'],
        [{ kind: '' }, 'invalid_schema_policy'],
        [{ kind: false }, 'invalid_schema_policy'],
        [{ container_kind: 'object' }, 'invalid_schema_policy'],
        [{ number_form: 'float' }, 'invalid_schema_policy'],
        [{ integral: 'false' }, 'invalid_schema_policy'],
        [{ integral: 1 }, 'invalid_schema_policy'],
    ] as const) {
        const invalid = schema(constraints as ConstraintsV1);
        assert.deepEqual(validate([], invalid).errors.map(e => e.code), [code]);
        assert.throws(() => normalizeSchemaObject(invalid), { code });
    }
});

test('datatype default, attribute and alternative rules apply the same tests', () => {
    const compiled = compile('n:amount = 4.2e0');
    assert.deepEqual(compiled.errors, []);
    const defaults = { amount: { kind: 'NumberLiteral', integral: true } };
    assert.deepEqual(validate(compiled.events, { rules: [], datatype_rules: defaults }).errors.map(e => e.code),
        ['numeric_form_violation']);
    assert.ok(validate(compiled.events, { ...schema({ integral: false }), datatype_rules: defaults }).ok);
    const rule = addAlternative({ path: '$.n', constraints: { kind: 'NumberLiteral', integral: true } }, { kind: 'StringLiteral' });
    assert.equal(validate(compiled.events, { rules: [rule] }).ok, false);
    assert.ok(check('"x"', rule.constraints).ok);
    const events = compile('n@{count = 1.5} = 42').events;
    const result = validate(events, schema({ attributes: { count: { any_of: [{ integral: true }, { number_form: 'exponent' }] } } }));
    assert.deepEqual(result.errors.map(e => [e.path, e.code]), [['$.n.@.count', 'kind_mismatch']]);
});

test('a nested attribute default is enforced once in both native and portable AES', () => {
    const input = compile('n@{count:amount = 1.5} = 0');
    assert.deepEqual(input.errors, []);
    const rule = {
        ...schema({ attributes: { count: { required: true } } }),
        datatype_rules: { amount: { kind: 'NumberLiteral', integral: true } },
    };
    const portable = validateTelexRecords([
        { path: '$.n', kind: 'NumberLiteral', value: '0' },
        { path: '$.n.@.count', kind: 'NumberLiteral', value: '1.5', datatype: 'amount' },
    ], rule);
    for (const result of [validate(input.events, rule), portable]) {
        assert.deepEqual(result.errors.map(e => [e.path, e.code]), [['$.n.@.count', 'numeric_form_violation']]);
    }
});

test('authored schemas preserve exact constraints and inference copies only declared information', () => {
    const input = schema({ kind: 'NumberLiteral', number_form: 'exponent', integral: false });
    assert.deepEqual(parseSchemaSource(schemaToAeon(input)), input);
    const sample = schema({ number_form: 'exponent', integral: false });
    const projection = projectSchemaToAeon(sample);
    assert.equal(projection.source, 'n:number = 0.5e0\n');
    assert.ok(validate(compile(projection.source).events, sample).ok);
    assert.throws(() => parseSchemaSource('rules = [{ path:sansa = $.n, constraints = { integral = on } }]'),
        { code: 'invalid_schema_policy' });
    assert.throws(() => parseSchemaSource('datatype_rules = { int = { any_of = [{ integral = off }] } }'),
        { code: 'invalid_schema_policy' });
    assert.deepEqual(inferSchemaFromAeon('n = 42.0').schema.rules[0]?.constraints, { required: true, kind: 'NumberLiteral' });
});

test('schema constraints inspect the resolved literal kind at the clone destination', () => {
    for (const literal of ['true', 'false', 'yes', 'no', 'on', 'off']) {
        const prefix = `flag = ${literal}\ndefaults = { integral = ${literal} }\n`;
        for (const rules of [
            '{ "$.n" = ~defaults }',
            '{ "$.n" = { integral = ~flag } }',
            '[{ path = "$.n", constraints = { any_of = [{ integral = ~flag }] } }]',
        ]) {
            const source = prefix + `aeos:schema = { id = "sample", version = "1", rules = ${rules} }`;
            if (literal === 'true' || literal === 'false') {
                const constraints = parseSchemaSource(source).rules[0]!.constraints;
                assert.equal((constraints.any_of?.[0] ?? constraints).integral, literal === 'true');
            } else {
                assert.throws(() => parseSchemaSource(source), { code: 'invalid_schema_policy' });
            }
        }
    }
    const nested = 'schema = {rules = [{path:sansa = $.n, constraints = {attributes = {"a\u2028b" = {integral = on}}}}]}';
    assert.throws(() => parseSchemaSource(nested), { code: 'invalid_schema_policy' });
    const source = 'k = "NumberLiteral"\nform = "decimal"\nschema = { datatype_rules = { n = { kind = ~k, number_form = ~form } } }';
    assert.deepEqual(parseSchemaSource(source).datatype_rules?.n, { kind: 'NumberLiteral', number_form: 'decimal' });
});

test('only attributes visited in the selected branch consume implicit datatype checks', () => {
    const source = compile('n@{count:number=1.5}=0');
    assert.deepEqual(source.errors, []);
    const records = [
        {path: '$.n', kind: 'NumberLiteral', value: '0'},
        {path: '$.n.@.count', kind: 'NumberLiteral', value: '1.5', datatype: 'number'},
    ];
    const override = {attributes: {count: {integral: false}}};
    const rejected = {attributes: {...override.attributes, absent: {required: true}}};
    for (const [any_of, expected] of [
        [[override], []],
        [[rejected, override], []],
        [[rejected, {}], ['numeric_form_violation']],
        [[{}, override], ['numeric_form_violation']],
    ] as const) {
        const policy = {...schema({any_of}), datatype_rules: {number: {integral: true}}};
        for (const result of [validate(source.events, policy), validateTelexRecords(records, policy)]) {
            assert.deepEqual(result.errors.map(error => error.code), expected);
        }
    }
    const implicit = {rules: [], datatype_rules: {int: override, number: {integral: true}}};
    const typed = compile('n@{count:number=1.5}:int=0');
    assert.deepEqual(typed.errors, []);
    assert.deepEqual(validate(typed.events, implicit).errors, []);
    const portable = [{...records[0]!, datatype: 'int'}, records[1]!];
    for (const rows of [portable, [...portable].reverse()]) {
        assert.deepEqual(validateTelexRecords(rows, implicit).errors, []);
    }
});

test('resolved defaults are local to the endpoint and reference attributes keep their own checks', () => {
    const compiled = compile('n:number=1.5\nx=~n');
    assert.deepEqual(compiled.errors, []);
    const datatype_rules = {number: {integral: true}};
    for (const [overrides, expected] of [[{}, ['$.x']], [{integral: false}, []]] as const) {
        const policy = {datatype_rules, rules: [
            {path: '$.n', constraints: {integral: false}},
            {path: '$.x', constraints: {resolve_reference_form: true, ...overrides}},
        ]};
        const records = [
            {path: '$.n', kind: 'NumberLiteral', value: '1.5', datatype: 'number'},
            {path: '$.x', kind: 'CloneReference', value: '$.n'},
        ];
        for (const result of [validate(compiled.events, policy), validateTelexRecords(records, policy)]) {
            assert.deepEqual(result.errors.map(error => error.path), expected);
            assert.ok(result.errors.every(error => error.code === 'numeric_form_violation'));
        }
    }
    const withAttribute = compile('n=0\nx@{count:number=1.5}=~n');
    assert.deepEqual(withAttribute.errors, []);
    const result = validate(withAttribute.events, {datatype_rules, rules: [
        {path: '$.x', constraints: {resolve_reference_form: true, attributes: {count: {}}}},
    ]});
    assert.deepEqual(result.errors.map(error => [error.code, error.path]), [['numeric_form_violation', '$.x.@.count']]);
});

test('successful attribute alternatives do not revalidate each descendant', () => {
    function measure(depth: number) {
        const source = 'n' + '@{a'.repeat(depth) + '=1}'.repeat(depth) + '=1';
        const input = compile(source, {target: 'header-prose', maxAttributeDepth: depth});
        assert.deepEqual(input.errors, []);
        let reads = 0;
        let constraints: ConstraintsV1 = {get integral() { reads++; return true; }};
        for (let i = 0; i < depth; i++) constraints = {any_of: [{attributes: {a: constraints}}]};
        const policy = {...schema(constraints), resource_policy: {max_any_of_cases: 1, max_schema_depth: 25}};
        assert.deepEqual(validate(input.events, policy).errors, []);
        return reads;
    }
    const shallow = measure(2);
    assert.ok(shallow > 0);
    assert.equal(measure(10), shallow);
});

test('a supplemental selector resolving a reference respects primary datatype overrides', () => {
    const number = {path: '$.n', constraints: {integral: false}};
    const alias = {path: '$.x', constraints: {resolve_reference_form: true, integral: false}};
    const selector = {selector: '$.*', constraints: {resolve_reference_form: true, find_at_least: 1}};
    for (const [operator, kind] of [['~', 'CloneReference'], ['~>', 'PointerReference']] as const) {
        const compiled = compile('n:number=1.5\nx=' + operator + 'n');
        assert.deepEqual(compiled.errors, []);
        const records = [
            {path: '$.n', kind: 'NumberLiteral', value: '1.5', datatype: 'number'},
            {path: '$.x', kind, value: '$.n'},
        ];
        for (const rules of [[number, alias, selector], [selector, number, alias]]) {
            const policy: SchemaV1 = {datatype_rules: {number: {integral: true}}, rules};
            assert.deepEqual(validate(compiled.events, policy).errors, []);
            assert.deepEqual(validateTelexRecords(records, policy).errors, []);
        }
    }
});

test('recursive datatype alternatives reuse child checks across common maps and failed probes', () => {
    function measure(depth: number, width: number) {
        const source = 'n' + '@{a'.repeat(depth) + ':number=1}'.repeat(depth) + ':number=1';
        const input = compile(source, {target: 'header-prose', maxAttributeDepth: depth});
        assert.deepEqual(input.errors, []);
        let reads = 0;
        const number = {
            get integral() { reads++; return true; },
            ...(width === 1 ? {attributes: {a: {}}} : {}),
            any_of: [
                ...Array.from({length: width - 1}, () => ({attributes: {a: {}, z: {required: true}}})),
                {attributes: {a: {}}},
            ],
        };
        const result = validate(input.events, {
            rules: [], datatype_rules: {number},
            resource_policy: {max_any_of_cases: width, max_schema_depth: 3},
        });
        assert.deepEqual(result.errors, []);
        return reads;
    }
    for (const width of [1, 4]) {
        const shallow = measure(3, width);
        assert.ok(shallow > 0);
        assert.ok(measure(6, width) <= 2 * shallow, `width ${width}`);
    }
});

test('a cached child replays its diagnostics and coverage only when selected', () => {
    const input = compile('n@{a@{b:number=1.5}:int=0}=0', {target: 'header-prose', maxAttributeDepth: 2});
    assert.deepEqual(input.errors, []);
    const datatype_rules = {int: {attributes: {b: {integral: false}}}, number: {integral: true}};
    const a = {};
    const rejected = {attributes: {a, absent: {required: true}}};
    const selected = validate(input.events, {
        ...schema({any_of: [rejected, {attributes: {a}}]}), datatype_rules,
    });
    assert.deepEqual(selected.errors, []);

    const invalid = {attributes: {b: {integral: true}}};
    const attributes = {a: invalid};
    const failed = validate(input.events, {
        ...schema({any_of: [{attributes}, {}], attributes}), datatype_rules,
    });
    assert.deepEqual(failed.errors.map(e => [e.code, e.path]), [['numeric_form_violation', '$.n.@.a.@.b']]);
});
