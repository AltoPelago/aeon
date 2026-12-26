import assert from 'node:assert/strict';
import { it } from 'node:test';
import { encodeTelex, constructProse, convertProse, validateAesEvents, validateTelexRecords, PARTIAL_AES_PROFILE } from './index.js';

it('constructs fixed-point prose without mutating the source string event', () => {
    const input = Object.freeze({ path: '$.x', kind: 'StringLiteral', value: '\r\n\t A \r  \r\n\t\tB\r\n' });
    const value = constructProse(input.value);
    assert.deepEqual(value, { kind: 'ProseLiteral', value: ' A \n\n\tB' });
    assert.deepEqual(constructProse(value.value), value);
    assert.deepEqual(convertProse(input), { ...value, path: '$.x' });
    assert.throws(() => constructProse('\uDC00'));
    assert.throws(() => convertProse({ ...input, datatype: 'string', generics: [], clarifiers: [] }));
});

it('checks established prose in generic AES without AEON field constraints or repair', () => {
    const valid = Object.freeze({ header: '$.profile', kind: 'ProseLiteral', value: 'ok' });
    assert.equal(validateAesEvents([valid]).valid, true);
    assert.equal(validateAesEvents([{ ...valid, datatype: 'string', generics: [], clarifiers: [] }]).valid, true);
    assert.equal(validateAesEvents([{ ...valid, datatype: 'string' }]).valid, false);
    const invalid = Object.freeze({ ...valid, value: '  ok' });
    assert.equal(validateAesEvents([invalid]).diagnostics[0]?.code, 'AES_INVALID_VALUE');
    assert.equal(invalid.value, '  ok');
    const partial = { profile: PARTIAL_AES_PROFILE };
    assert.equal(validateAesEvents([{ ...valid, header: '$.x.p' }], partial).diagnostics[0]?.code, 'AES_MISSING_PARENT');
    const body = { path: '$.x.p', kind: 'ProseLiteral', value: 'ok' };
    assert.equal(validateAesEvents([body], partial).valid, true);
    assert.equal(validateTelexRecords([body], partial).diagnostics[0]?.code, 'AES_UNKNOWN_KIND');
    assert.throws(() => encodeTelex([body], partial), /ProseLiteral/);
});
