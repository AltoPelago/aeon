import assert from 'node:assert/strict';
import test from 'node:test';
import { compile, createDefaultRegistry, createProfile, loadProfileContract } from './index.js';

const contract = `
profile_id = "test.generic.profile.v1"
profile_version = "1.1.0"
core_id = "aeon.core.v1"
description = "Test contract"
mode_default = "transport"
datatype_policy_default = "allow_custom"
collections = { list = { ordered = false, heterogeneous = true, unique = false, fixed_length = false } }
containers = {
  object = { ordered = false, heterogeneous = true, unique_keys = true }
  node = { ordered = true, heterogeneous = true, unique_attributes = true, mixed_content = true }
}
datatype_semantics = {
  separator = { literal_family = "SeparatorLiteral", clarifiers = "separator_chars", alias_of = "sep" }
  symbol = { literal_family = "SymbolicLiteral", clarifiers = "none" }
  encoding = { literal_family = "EncodingLiteral", clarifiers = "encoding_name" }
  decimal = { literal_family = "RadixLiteral", clarifiers = "none", equivalent_to = "radix[10]" }
}
generic_admission = {
  reserved_datatypes = ["symbol", "list", "node"]
  custom_labels = true
  custom_value_kinds = ["ListNode", "TupleLiteral"]
  node_head_datatypes = ["node"]
  binding_node_reserved_arguments = ["node"]
}
capabilities = { references = true, clones = true }
`;

test('loads contract metadata and immutable rules into a reusable executable profile', () => {
    const policy = loadProfileContract(contract);
    assert.equal(policy.coreId, 'aeon.core.v1');
    assert.equal(policy.modeDefault, 'loose');
    assert.equal(policy.datatypePolicyDefault, 'allow_custom');
    assert.equal(policy.collections?.list?.fixedLength, false);
    assert.deepEqual(policy.containers?.node, {
        ordered: true, heterogeneous: true, mixedContent: true,
    });
    assert.equal(policy.datatypeSemantics.decimal?.equivalentTo, 'radix[10]');
    assert.ok(Object.isFrozen(policy));
    assert.ok(Object.isFrozen(policy.genericAdmission.reservedDatatypes));
    assert.ok(Object.isFrozen(policy.datatypeSemantics.symbol));
    assert.ok(Object.isFrozen(policy.collections?.list));
    const profile = createProfile(policy);
    const registry = createDefaultRegistry().register(profile);

    const allowed = compile('duration:symbol<time> = |1min|', { profile: profile.id, registry });
    assert.equal(allowed.meta?.version, '1.1.0');
    assert.equal(allowed.aes[0]?.datatype, 'symbol<time>');
    assert.deepEqual(allowed.meta?.errors ?? [], []);
    const rejected = compile('duration:symbol<time>["minutes"] = |1min|', { profile });
    assert.equal(rejected.meta?.errors?.[0]?.code, 'PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED');
    assert.equal(compile('duration:symbol<time> = |1min|', { profile }).aes.length, 1);
});

test('container uniqueness is a Core guarantee for profiles with or without legacy fields', () => {
    const current = contract.replace(', unique_keys = true', '').replace('unique_attributes = true, ', '');
    const policy = loadProfileContract(current);
    const historical = contract.replace('unique_keys = true', 'unique_keys = false')
        .replace('unique_attributes = true', 'unique_attributes = false');
    assert.deepEqual(loadProfileContract(contract).containers, policy.containers);
    assert.deepEqual(loadProfileContract(historical).containers, policy.containers);
    assert.deepEqual(policy.containers, {
        object: { ordered: false, heterogeneous: true },
        node: { ordered: true, heterogeneous: true, mixedContent: true },
    });
    for (const source of [current, historical]) {
        const options = { profile: createProfile(loadProfileContract(source)) };
        for (const sample of ['o = { k = 1, k = 2 }', '<tag@{k = 1, k = 2}>']) {
            assert.ok(compile(sample, options).meta?.errors?.some(error => error.code === 'DUPLICATE_KEY'), sample);
        }
    }
    assert.throws(() => loadProfileContract(contract.replace('unique_keys = true', 'unique_keys = "false"')), /unique_keys: expected a boolean/);
});

test('reads generic admission and clarifier decisions from the artifact', () => {
    const original = createProfile(loadProfileContract(contract));
    const revised = createProfile(loadProfileContract(contract
        .replace('["symbol", "list", "node"]', '["number", "list", "node"]')
        .replace('["ListNode", "TupleLiteral"]', '["SymbolicLiteral"]')
        .replace('node_head_datatypes = ["node"]', 'node_head_datatypes = ["list"]')
        .replace('binding_node_reserved_arguments = ["node"]', 'binding_node_reserved_arguments = ["number"]')
        .replace('clarifiers = "encoding_name"', 'clarifiers = "none"')));
    const error = (source: string, profile: typeof original) => compile(source, { profile }).meta?.errors?.[0]?.code;
    const genericNotAllowed = 'PROFILE_DATATYPE_GENERIC_NOT_ALLOWED';

    assert.equal(error('a:number<time> = 1', original), genericNotAllowed);
    assert.equal(error('a:number<time> = 1', revised), undefined);
    assert.equal(error('a:symbol<time> = |1min|', revised), genericNotAllowed);
    assert.equal(error('<tag>\na:node<number> = ~tag', original), genericNotAllowed);
    assert.equal(error('<tag>\na:node<number> = ~tag', revised), undefined);
    assert.equal(error('<tag:node<number>>', original), undefined);
    assert.equal(error('<tag:node<number>>', revised), genericNotAllowed);
    assert.equal(error('<tag:list<number>>', revised), 'DATATYPE_LITERAL_MISMATCH');

    const customSource = ':mode = |custom|\nv:rational<number> = |1/3|';
    assert.equal(error(customSource, original), 'DATATYPE_LITERAL_MISMATCH');
    assert.equal(error(customSource, revised), undefined);
    const noCustom = createProfile(loadProfileContract(contract.replace('custom_labels = true', 'custom_labels = false')));
    assert.equal(error(customSource, noCustom), genericNotAllowed);

    const encoding = 'a:encoding["base58"] = &FFF';
    assert.equal(error(encoding, original), undefined);
    assert.equal(error(encoding, revised), 'PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED');
    assert.equal(error('a:radix16[2] = %F', original), 'PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED');
});

test('applies loaded defaults and honors trusted overrides', () => {
    const profile = createProfile(loadProfileContract(contract
        .replace('mode_default = "transport"', 'mode_default = "strict"')));
    const reservedOnly = createProfile(loadProfileContract(contract
        .replace('mode_default = "transport"', 'mode_default = "strict"')
        .replace('datatype_policy_default = "allow_custom"', 'datatype_policy_default = "reserved_only"')));
    const errors = (result: ReturnType<typeof compile>) => result.meta?.errors?.map(({ code }) => code) ?? [];

    assert.deepEqual(errors(compile('a = 3', { profile })), ['UNTYPED_VALUE_IN_STRICT_MODE']);
    const authoredTransport = ':mode = |transport|\na = 3';
    assert.deepEqual(errors(compile(authoredTransport, { profile })), ['UNTYPED_VALUE_IN_STRICT_MODE']);
    const registry = createDefaultRegistry().register(profile);
    assert.deepEqual(errors(compile(authoredTransport, { profile: profile.id, registry, effectiveMode: 'transport' })), []);
    assert.deepEqual(errors(compile(authoredTransport, {})), []);

    const custom = 'a:Box<n> = [1]';
    assert.deepEqual(errors(compile(custom, { profile })), []);
    assert.deepEqual(errors(compile(custom, { profile: reservedOnly })), ['CUSTOM_DATATYPE_NOT_ALLOWED']);
    assert.deepEqual(errors(compile(custom, { profile: reservedOnly, datatypePolicy: 'allow_custom' })), []);
    assert.deepEqual(errors(compile(custom, { profile, datatypePolicy: 'reserved_only' })), ['CUSTOM_DATATYPE_NOT_ALLOWED']);

    const permissive = createProfile(loadProfileContract(contract));
    // A trusted override cannot satisfy the document's independent claim.
    assert.deepEqual(errors(compile(':mode = |strict|\na = 3', { profile: permissive })), ['UNTYPED_VALUE_IN_STRICT_MODE']);
    assert.deepEqual(errors(compile('aeon:mode = "strict"\na = 3', { target: 'legacy', profile: permissive })), []);
    const unspecified = createProfile(loadProfileContract(contract.replace('mode_default = "transport"\n', '')));
    assert.deepEqual(errors(compile(':mode = |strict|\na = 3', { profile: unspecified })), ['UNTYPED_VALUE_IN_STRICT_MODE']);
});

test('limits generic arguments to the named custom datatypes without restricting bare names', () => {
    const restricted = contract.replace('custom_labels = true', 'custom_labels = true\n  custom_datatypes = ["Box"]');
    const policy = loadProfileContract(restricted);
    assert.deepEqual(policy.genericAdmission.customDatatypes, ['Box']);
    assert.ok(Object.isFrozen(policy.genericAdmission.customDatatypes));
    const profile = createProfile(policy);
    const errors = (sample: string, selected = profile) => compile(sample, { profile: selected }).meta?.errors ?? [];
    for (const sample of ['a:Box<number> = [1]', 'a:Other = [1]', 'a:list<number> = [1]', 'a:list<Other> = [1]', 'a:list<Box<number>> = []']) {
        assert.deepEqual(errors(sample), [], sample);
    }
    for (const sample of ['a:Other<number> = [1]', 'a:Other<number> = "value"', 'a:box<number> = [1]', 'a:list<Other<number>> = []']) {
        assert.deepEqual(errors(sample).map(error => error.code), ['PROFILE_DATATYPE_GENERIC_NOT_ALLOWED'], sample);
    }
    assert.equal(errors('a:Box<number> = "value"')[0]?.code, 'DATATYPE_LITERAL_MISMATCH');
    assert.deepEqual(errors('a:Other<number> = [1]', createProfile(loadProfileContract(contract))), []);
    for (const source of [restricted.replace('["Box"]', '[]'), restricted.replace('custom_labels = true', 'custom_labels = false')]) {
        assert.equal(errors('a:Box<number> = [1]', createProfile(loadProfileContract(source)))[0]?.code, 'PROFILE_DATATYPE_GENERIC_NOT_ALLOWED');
    }
    for (const list of ['["list"]', '["Box", "Box"]', '["Box<number>"]']) {
        assert.throws(() => loadProfileContract(restricted.replace('["Box"]', list)), /generic_admission\.custom_datatypes/);
    }
});

test('checks the declared literal family of an admitted alias', () => {
    const profile = createProfile(loadProfileContract(contract.replace('custom_labels = true', 'custom_labels = false')));
    for (const [source, effectiveMode, datatypePolicy, path] of [
        ['a:separator["."] = "a.b"', 'strict', 'allow_custom', '$.a'],
        ['a:separator = "a.b"', 'transport', 'allow_custom', '$.a'],
        ['b:string = "a.b"\na:separator["."] = ~b', 'strict', 'allow_custom', '$.a'],
        ['a@{part:separator["."] = "a.b"}:n = 1', 'transport', 'allow_custom', '$.a.@.part'],
        ['a:list = [:separator["."] = "a.b"]', 'transport', 'allow_custom', '$.a[0]'],
        ['a:sep["."] = "a.b"', 'strict', 'allow_custom', '$.a'],
        ['a@{<tag:node("wrong")>}:n=1\nb@{p:separator["."] = ~a.@.tag[0]}:n=2',
            'strict', 'allow_custom', '$.b.@.p'],
    ] as const) {
        const result = compile(source, { profile, effectiveMode, datatypePolicy });
        assert.deepEqual(result.meta?.errors?.map(({ code, path }) => ({ code, path })),
            [{ code: 'DATATYPE_LITERAL_MISMATCH', path }], source);
        assert.deepEqual(result.aes, []);
    }
    const result = compile('b@{<tag:node(^a.b)>}:n=1\na:separator["."] = ~b.@.tag[0]', {
        profile, effectiveMode: 'strict', datatypePolicy: 'allow_custom',
    });
    assert.deepEqual(result.meta?.errors ?? [], []);
    assert.equal(result.aes.at(-1)?.datatype, 'separator["."]');
    assert.equal(result.aes.at(-1)?.value.type, 'CloneReference');
});

test('honors the closed custom generic kinds in the published GP contract', () => {
    const profile = createProfile(loadProfileContract(contract.replace('test.generic.profile.v1', 'aeon.gp.profile.v1')));
    for (const sample of [
        'a:separator<string>["."] = ^x.y',
        'base:separator["."] = ^x.y\na:separator<string>["."] = ~base',
    ]) {
        assert.equal(compile(sample, { profile }).meta?.errors?.[0]?.code, 'DATATYPE_LITERAL_MISMATCH', sample);
    }
    for (const sample of ['a:separator["."] = ^x.y', 'a:Box<string> = ["x"]']) {
        assert.deepEqual(compile(sample, { profile }).meta?.errors ?? [], [], sample);
    }
});

test('uses a declared literal family for custom generics before the fallback list', () => {
    const source = contract.replace('mode_default = "transport"', 'mode_default = "strict"')
        .replace('datatype_semantics = {', 'datatype_semantics = {\n  blog = { literal_family = "StringLiteral", clarifiers = "none" }')
        .replace('custom_labels = true', 'custom_labels = true\n  custom_datatypes = ["blog", "Box"]');
    const noFallback = createProfile(loadProfileContract(source.replace('["ListNode", "TupleLiteral"]', '[]')));
    for (const sample of ['a:blog<string> = "a"', 'base:string = "a"\na:blog<string> = ~base']) {
        assert.deepEqual(compile(sample, { profile: noFallback }).meta?.errors ?? [], [], sample);
    }
    const wrongValue = compile('a:blog<string> = [1]', { profile: noFallback }).meta?.errors?.[0];
    assert.equal(wrongValue?.code, 'DATATYPE_LITERAL_MISMATCH');
    assert.match(wrongValue?.message ?? '', /expects StringLiteral, got ListNode/);
    const missingFallback = compile('a:Box<number> = [1]', { profile: noFallback }).meta?.errors?.[0];
    assert.equal(missingFallback?.code, 'DATATYPE_LITERAL_MISMATCH');
    assert.match(missingFallback?.message ?? '', /admits no value kinds/);

    const profile = createProfile(loadProfileContract(source));
    assert.deepEqual(compile('a:Box<number> = [1]', { profile }).meta?.errors ?? [], []);
    const blocked = createProfile(loadProfileContract(source.replace('["blog", "Box"]', '["Box"]')));
    assert.equal(compile('a:blog<string> = "a"', { profile: blocked }).meta?.errors?.[0]?.code, 'PROFILE_DATATYPE_GENERIC_NOT_ALLOWED');
});

test('rejects invalid syntax, versions, and unsupported policy rules', () => {
    for (const [source, expected] of [
        [contract + 'unknown = true\n', /\$\.unknown: unsupported field/],
        [contract + 'profile_id = "other"\n', /DUPLICATE_KEY/],
        [contract + 'unfinished =', /SYNTAX_ERROR/],
        [contract.replace('"aeon.core.v1"', '"aeon.core.v2"'), /\$\.core_id: unsupported value/],
        [contract.replace('"1.1.0"', '"1.1"'), /\$\.profile_version: expected a semantic version/],
        [contract.replace('"1.1.0"', '"1.1.0-01"'), /\$\.profile_version: expected a semantic version/],
        [contract.replace('custom_labels = true', 'custom_labels = "true"'), /custom_labels: expected a boolean/],
        [contract.replace('"TupleLiteral"', '"UnknownLiteral"'), /custom_value_kinds\[1\]: unsupported name/],
        [contract.replace('"symbol", "list", "node"', '"symbol", "symbol", "node"'), /reserved_datatypes\[1\]: duplicate name/],
        [contract.replace('clarifiers = "none"', 'clarifiers = "unknown"'), /datatype_semantics\.symbol\.clarifiers: unsupported value/],
        [contract.replace('custom_labels = true', 'custom_labels = true\n  extension = true'), /generic_admission\.extension: unsupported field/],
        [contract.replace('custom_labels = true', 'custom_labels = ~collections.list.heterogeneous'), /custom_labels: expected a boolean/],
        [':mode = |strict|\n' + contract, /profile contracts use body bindings only/],
    ] as const) {
        assert.throws(() => loadProfileContract(source), expected);
    }
});

const namedShapes = contract
    .replace('collections = {', `collections = {
      recipes = { base = "list", ordered = true, unique = true }
      pair = { base = "tuple", length = 2 }\n`)
    .replace('containers = {', `containers = {
      directory = { base = "object", heterogeneous = false }
      menu = { base = "node", child_content = "scalar", unique_children = true }
      tree = { base = "node", child_content = "structural", unique_children = true }\n`);

test('compiles named collection and container rules against values in every authored position', () => {
    const policy = loadProfileContract(namedShapes);
    assert.ok(Object.isFrozen(policy.collections?.recipes));
    const profile = createProfile(policy);
    for (const sample of [
        'dinner:recipes = [{ name = "Soup" }, { name = "Curry" }]',
        'dinner:recipes = [1, "1"]',
        'dinner:recipes = [#Ff_00_Aa, #ff00ab]',
        'two:pair = (1, 2)',
        'labels:directory = { en = "Hello", fr = "Bonjour" }',
        '<lunch:menu("Soup", 42)>',
        '<root:tree(<item>, <other>, [], [])>',
    ]) {
        assert.deepEqual(compile(sample, { profile }).meta?.errors ?? [], [], sample);
    }
    for (const [sample, code, path] of [
        ['dinner:recipes = ["Soup", "Soup"]', 'PROFILE_SHAPE_DUPLICATE', '$.dinner[1]'],
        ['dinner:recipes = [2e1, 20.0]', 'PROFILE_SHAPE_DUPLICATE', '$.dinner[1]'],
        ['dinner:recipes = [#Ff_00_Aa, #ff00aa]', 'PROFILE_SHAPE_DUPLICATE', '$.dinner[1]'],
        ['dinner:recipes = [{ value = #Ff_00_Aa }, { value = #ff00aa }]', 'PROFILE_SHAPE_DUPLICATE', '$.dinner[1]'],
        ['<lunch:menu(#Ff_00_Aa, #ff00aa)>', 'PROFILE_SHAPE_DUPLICATE', '$.lunch[1]'],
        ['dinner:recipes = [{ name = "Soup", hot = true }, { hot = true, name = "Soup" }]', 'PROFILE_SHAPE_DUPLICATE', '$.dinner[1]'],
        ['dinner:recipes = { name = "Soup" }', 'DATATYPE_LITERAL_MISMATCH', '$.dinner'],
        ['two:pair = (1, 2, 3)', 'PROFILE_SHAPE_LENGTH_MISMATCH', '$.two'],
        ['labels:directory = { en = "Hello", count = 3 }', 'PROFILE_SHAPE_MIXED_KINDS', '$.labels.count'],
        ['<lunch:menu(<item>)>', 'PROFILE_SHAPE_CHILD_CONTENT', '$.lunch[0]'],
        ['<lunch:menu("Soup", "Soup")>', 'PROFILE_SHAPE_DUPLICATE', '$.lunch[1]'],
        ['<root:tree("leaf")>', 'PROFILE_SHAPE_CHILD_CONTENT', '$.root[0]'],
        ['<root:tree(<item("Soup")>, <item("Salad")>)>', 'PROFILE_SHAPE_DUPLICATE', '$.root[1]'],
        ['base = [1, 1]\ncopy:recipes = ~base', 'PROFILE_SHAPE_DUPLICATE', '$.copy[1]'],
        ['base = 1\ndinner:recipes = [~base, 1]', 'PROFILE_SHAPE_DUPLICATE', '$.dinner[1]'],
        ['a@{meta:recipes = [1, 1]} = true', 'PROFILE_SHAPE_DUPLICATE', '$.a.@.meta[1]'],
        ['a = [:recipes = [1, 1]]', 'PROFILE_SHAPE_DUPLICATE', '$.a[0][1]'],
    ] as const) {
        const diagnostics = compile(sample, { profile }).meta?.errors ?? [];
        assert.deepEqual(diagnostics.map(error => [error.code, error.path]), [[code, path]], sample);
    }
    const accepted = compile('dinner:recipes = [3, 1, 2]', { profile });
    assert.deepEqual(accepted.aes.slice(1).map(event => event.value.type === 'NumberLiteral' && event.value.value), ['3', '1', '2']);
});

test('keeps each claim’s path when multiple annotations validate a shared shape', () => {
    const profile = createProfile(loadProfileContract(namedShapes));
    const result = compile('base = [1, 1]\nfirst:recipes = ~base\nsecond:recipes = ~base', { profile });
    assert.deepEqual(result.meta?.errors?.map(({ code, path }) => [code, path]), [
        ['PROFILE_SHAPE_DUPLICATE', '$.first[1]'],
        ['PROFILE_SHAPE_DUPLICATE', '$.second[1]'],
    ]);
});

test('validates named shape definitions and rejects conflicting datatype declarations', () => {
    for (const [source, expected] of [
        [namedShapes.replace('recipes = { base = "list"', 'int = { base = "list"'), /expected a custom datatype name/],
        [namedShapes.replace('recipes = { base = "list"', 'recipes = { base = "object"'), /collections\.recipes\.base: unsupported value/],
        [namedShapes.replace('length = 2', 'fixed_length = true'), /collections\.pair\.length/],
        [namedShapes.replace('length = 2', 'length = -2'), /expected a nonnegative safe integer/],
        [namedShapes.replace('menu = { base', 'recipes = { base'), /collections\.recipes: datatype already has another definition/],
        [namedShapes.replace('directory = { base', 'separator = { base'), /containers\.separator: datatype already has another definition/],
        [namedShapes.replace('child_content = "structural"', 'child_content = "mixed"'), /containers\.tree\.child_content/],
    ] as const) assert.throws(() => loadProfileContract(source), expected);
});

const pairRule = 'clarifier_rules = { pair = { value_kind = "integer", min_count = 2, max_count = 2 } }\n';

test('loads named clarifier rules and validates the count and exact value types', () => {
    const source = contract.replace('clarifiers = "none"', 'clarifiers = "pair"') + pairRule;
    const policy = loadProfileContract(source);
    assert.deepEqual(policy.clarifierRules?.pair, { valueKind: 'integer', minCount: 2, maxCount: 2 });
    assert.ok(Object.isFrozen(policy.clarifierRules) && Object.isFrozen(policy.clarifierRules?.pair));
    const profile = createProfile(policy);
    const sample = (clarifiers: string) => `a:symbol${clarifiers} = |ok|`;
    for (const value of ['[1, -2]', '[3.0, 120e-1]', '[0, 1e400]', '[1e9007199254740993, -0]']) {
        assert.deepEqual(compile(sample(value), { profile }).meta?.errors ?? [], [], value);
    }
    for (const value of ['', '[1]', '[1, "2"]', '[1, 2, 3]', '[1, 1e-400]', '[1, 9007199254740992.00000000000000001]']) {
        const errors = compile(sample(value), { profile }).meta?.errors ?? [];
        assert.deepEqual(errors.map(({ code, path }) => [code, path]), [['PROFILE_DATATYPE_CLARIFIER_INVALID', '$.a']], value);
        assert.match(errors[0]!.message, /pair.*exactly 2 integer/);
    }
    assert.equal(compile(sample('[1, 2]'), { profile, maxClarifierValues: 1 }).meta?.errors?.[0]?.code, 'CLARIFIER_VALUES_EXCEEDED');

    for (const [kind, valid, invalid] of [['string', '["one"]', '[1]'], ['number', '[0.5]', '["one"]']] as const) {
        const optional = createProfile(loadProfileContract(source.replace('"integer", min_count = 2', `"${kind}", min_count = 0`)));
        for (const value of ['', valid]) assert.deepEqual(compile(sample(value), { profile: optional }).meta?.errors ?? [], []);
        assert.equal(compile(sample(invalid), { profile: optional }).meta?.errors?.[0]?.code, 'PROFILE_DATATYPE_CLARIFIER_INVALID');
    }
});

test('rejects malformed named clarifier definitions and dangling rule references', () => {
    for (const [rule, expected] of [
        [pairRule.replace('pair =', 'none ='), /clarifier_rules\.none: cannot redefine/],
        [pairRule.replace('pair =', '"bad-name" ='), /expected a rule name/],
        [pairRule.replace('"integer"', '"boolean"'), /value_kind: unsupported value/],
        [pairRule.replace('min_count = 2', 'min_count = 3'), /min_count: must be less/],
        [pairRule.replace('max_count = 2', 'max_count = 9'), /max_count: expected an integer/],
        [pairRule.replace('min_count = 2', 'min_count = 2.00000000000001'), /min_count: expected an integer/],
        [pairRule.replace('max_count = 2', 'max_count = 2, unknown = true'), /unknown: unsupported field/],
    ] as const) assert.throws(() => loadProfileContract(contract + rule), expected);
    assert.throws(() => loadProfileContract(contract.replace('clarifiers = "none"', 'clarifiers = "pair"')), /unknown clarifier rule/);
});

test('distinguishes general encoding and base64 when classifying a shared reference target', () => {
    const profile = createProfile(loadProfileContract(contract.replace(
        '  separator =',
        '  packet = { literal_family = "EncodingLiteral", clarifiers = "none", alias_of = "encoding" }\n  separator =',
    )));
    for (const claims of ['good:packet = ~base\nbad:base64 = ~base', 'bad:base64 = ~base\ngood:packet = ~base']) {
        const result = compile(`base:encoding = &A\n${claims}`, { profile, mode: 'loose' });
        assert.deepEqual(result.meta?.errors?.map(({ code, path }) => ({ code, path })),
            [{ code: 'DATATYPE_LITERAL_MISMATCH', path: '$.bad' }]);
    }
});

test('contract admission treats trimtick as a custom name only in the revised grammar', () => {
    const source = contract.replace('custom_labels = true', 'custom_labels = true\n  custom_datatypes = ["trimtick"]');
    assert.deepEqual(loadProfileContract(source), loadProfileContract(source, { target: 'header-prose' }));
    assert.deepEqual(loadProfileContract(source).genericAdmission.customDatatypes, ['trimtick']);
    assert.throws(() => loadProfileContract(source, { target: 'legacy' }), /unsupported name "trimtick"/);
});
