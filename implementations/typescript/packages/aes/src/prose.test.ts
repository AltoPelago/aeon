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

it('requires canonical numbers and nonempty symbols on both planes without rewriting records', () => {
    for (const address of [{ path: '$.x' }, { header: '$.x' }]) {
        for (const options of [{}, { profile: PARTIAL_AES_PROFILE }]) {
            const check = (kind: string, value: string) => validateAesEvents([Object.freeze({ ...address, kind, value })], options);
            for (const value of ['abc', '', '1.0E+03', '1e01', '1e', '1.00', '00', '-00.0', '001', '00e1', '1_0', '+2', '.5', '0e1']) {
                assert.equal(check('NumberLiteral', value).diagnostics[0]?.code, 'AES_INVALID_VALUE', value);
            }
            for (const value of ['3', '-0', '1.0', '-1.2e-3', '9007199254740993']) {
                assert.equal(check('NumberLiteral', value).valid, true, value);
            }
            assert.equal(check('SymbolicLiteral', '').diagnostics[0]?.code, 'AES_INVALID_VALUE');
            assert.equal(check('SymbolicLiteral', '🌊').valid, true);
            assert.equal(check('BooleanLiteral', '0').diagnostics[0]?.code, 'AES_INVALID_VALUE');
        }
    }
});

it('rejects over-budget sparse arrays before reading individual positions', () => {
    const events = new Array(64);
    Object.defineProperty(events, 0, { get() { throw new Error('record should not be read'); } });
    const result = validateAesEvents(events, { limits: { maxEvents: 1 } });
    assert.deepEqual(result.diagnostics.map(error => error.code), ['AES_LIMIT_EXCEEDED']);
});
