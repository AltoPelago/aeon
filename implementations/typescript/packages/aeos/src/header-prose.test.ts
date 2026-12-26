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
    const schema = { rules: [{ path: '$.<"aeon">.x', constraints: { required: true, type: 'ProseLiteral', max_length: 1 } }] };
    assert.equal(validateSchemaStream(stream, schema).errors[0]?.path, '$.<"aeon">.x');
    assert.throws(() => validateSchemaStream({ context, events: [{ ...events[0], value: '  text' }] }, closed));
});

test('the first case owns all value constraints, existing shared requirements survive', () => {
    const first = { type: 'StringLiteral', datatype: 'string', min_length: 7 };
    const second = { type: 'ProseLiteral' };
    const rule = addAlternative({ path: '$.x', constraints: { required: true, ...first } }, second);
    assert.deepEqual(rule.constraints, { required: true, any_of: [first, second] });
    const events = [{ path: '$.x', kind: 'ProseLiteral', value: 'hi' }];
    assert.ok(validateSchemaStream({ context, events }, { rules: [rule] }).ok);
    const shared = addAlternative({ ...rule, constraints: { ...rule.constraints, datatype: 'string' } }, { type: 'NumberLiteral' });
    assert.equal(validateSchemaStream({ context, events }, { rules: [shared] }).ok, false);
});
