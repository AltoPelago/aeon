import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addAlternative, validateDocument, validateSchemaStream } from './header-prose.js';
import { inferSchemaFromAeon } from './schema-tools.js';

const context = { profile: 'aes.complete.v1', projection: 'aeon.document.v1' };
const source = ':mode=|strict|\nmsg=>`text`';

test('an external mode cannot certify a document or a schema bootstrap', () => {
    const check = validateDocument(source, { rules: [] }, { mode: 'transport' });
    assert.equal(check.schemaChecked, false);
    if (!check.schemaChecked) assert.equal(check.diagnostic.code, 'UNTYPED_VALUE_IN_STRICT_MODE');
    assert.throws(() => inferSchemaFromAeon(source, {
        compileOptions: { target: 'header-prose', mode: 'transport' },
    }), /UNTYPED_VALUE_IN_STRICT_MODE/);
});

test('a closed payload still admits its own header, and explicit header rules see prose', () => {
    const events = [{ header: '$.x', kind: 'ProseLiteral', value: '😀' }];
    const stream = { context, events };
    const closed = { rules: [], world: 'closed' } as const;
    assert.ok(validateSchemaStream(stream, closed).ok);
    const check = validateDocument(':x=>`😀`', closed);
    assert.ok(check.schemaChecked && check.validation.ok);
    const schema = { rules: [{ path: '$.<"aeon">.x', constraints: { required: true, kind: 'ProseLiteral', max_length: 1 } }] };
    assert.equal(validateSchemaStream(stream, schema).errors[0]?.path, '$.<"aeon">.x');
    assert.throws(() => validateSchemaStream({ context, events: [{ ...events[0], value: '  text' }] }, closed));
});

test('the first case owns all value constraints, existing shared requirements survive', () => {
    const first = { kind: 'StringLiteral', datatype: 'string', min_length: 7 };
    const second = { kind: 'ProseLiteral' };
    const rule = addAlternative({ path: '$.x', constraints: { required: true, ...first } }, second);
    assert.deepEqual(rule.constraints, { required: true, any_of: [first, second] });
    const events = [{ path: '$.x', kind: 'ProseLiteral', value: 'hi' }];
    assert.ok(validateSchemaStream({ context, events }, { rules: [rule] }).ok);
    const shared = addAlternative({ ...rule, constraints: { ...rule.constraints, datatype: 'string' } }, { kind: 'NumberLiteral' });
    assert.equal(validateSchemaStream({ context, events }, { rules: [shared] }).ok, false);
});

test('shared attribute presence cannot hide an alternative-specific kind', () => {
    const events = [
        { path: '$.msg', kind: 'ProseLiteral', value: 'txt' },
        { path: '$.msg.@.foo', kind: 'StringLiteral', value: 'bar' },
    ];
    const constraints = {
        attributes: { foo: { required: true } },
        any_of: [{ kind: 'ProseLiteral', attributes: { foo: { kind: 'ProseLiteral' } } }],
    };
    const schema = { rules: [{ path: '$.msg', constraints }] };
    assert.equal(validateSchemaStream({ context, events }, schema).ok, false);
    constraints.any_of.push({ kind: 'ProseLiteral', attributes: { foo: { kind: 'StringLiteral' } } });
    assert.ok(validateSchemaStream({ context, events }, schema).ok);
});

test('a generated sample uses the selected alternative for its datatype and bounds text expansion', async () => {
    const { projectSchemaToAeon } = await import('./schema-tools.js');
    const first = { kind: 'ProseLiteral', datatype: 'prose' };
    const rule = addAlternative({ path: '$.msg', constraints: first }, { kind: 'StringLiteral' });
    const schema = { rules: [rule] };
    const sample = projectSchemaToAeon(schema);
    assert.match(sample.source, /msg:prose = >/);
    const checked = validateDocument(sample.source, schema);
    assert.ok(checked.schemaChecked && checked.validation.ok);
    for (const kind of ['ProseLiteral', 'StringLiteral', 'SymbolicLiteral']) {
        assert.throws(() => projectSchemaToAeon({ rules: [
            { path: '$.x', constraints: { kind, min_length: 4097 } },
        ] }), /4096/);
    }
});
