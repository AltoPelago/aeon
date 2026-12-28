/**
 * @altopelago/aeos-core - Validate Tests
 *
 * Phase 0/1 tests: envelope shape and basic contract.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { validate } from './validate.js';
import type { AES } from './types/aes.js';
import type { SchemaV1 } from './types/schema.js';
import { ErrorCodes } from './diag/codes.js';

describe('validate()', () => {
    describe('Phase 0: Guardrails', () => {
        it('returns a valid envelope shape', () => {
            const aes: AES = [];
            const schema: SchemaV1 = { rules: [] };

            const result = validate(aes, schema);

            // Envelope must have all required keys
            assert.strictEqual(typeof result.ok, 'boolean');
            assert.ok(Array.isArray(result.errors));
            assert.ok(Array.isArray(result.warnings));
            assert.strictEqual(typeof result.guarantees, 'object');
            assert.ok(result.guarantees !== null);
        });

        it('does NOT include aes in output', () => {
            const aes: AES = [];
            const schema: SchemaV1 = { rules: [] };

            const result = validate(aes, schema);

            // Result must NOT contain 'aes' key (forbidden leakage)
            assert.strictEqual('aes' in result, false);
        });

        it('does not mutate input AES', () => {
            const aes: AES = [];
            const schema: SchemaV1 = { rules: [] };

            // Freeze to detect mutation attempts
            Object.freeze(aes);
            Object.freeze(schema);
            Object.freeze(schema.rules);

            // Should not throw
            const result = validate(aes, schema);
            assert.strictEqual(result.ok, true);
        });
    });

    describe('Phase 1: Envelope', () => {
        it('returns ok=true with empty AES and empty schema', () => {
            const aes: AES = [];
            const schema: SchemaV1 = { rules: [] };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.warnings.length, 0);
            assert.deepStrictEqual(result.guarantees, {});
        });

        it('returns empty arrays for errors/warnings when passing', () => {
            const aes: AES = [];
            const schema: SchemaV1 = { rules: [] };

            const result = validate(aes, schema);

            assert.deepStrictEqual(result.errors, []);
            assert.deepStrictEqual(result.warnings, []);
        });

        it('detects duplicate bindings (Phase 2)', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'a' }] },
                    key: 'a',
                    value: { type: 'StringLiteral', value: 'x', raw: '"x"', delimiter: '"', span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'a' }] },
                    key: 'a',
                    value: { type: 'StringLiteral', value: 'y', raw: '"y"', delimiter: '"', span: [3, 4] },
                    span: [3, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = { rules: [] };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.length >= 1);
            assert.ok(result.errors.some(e => e.code === ErrorCodes.DUPLICATE_BINDING));
        });

        it('does not enforce forward-reference legality (Core-owned)', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'a' }] },
                    key: 'a',
                    value: { type: 'ObjectNode', bindings: [
                        { key: 'ref', structuralId: null, value: { type: 'CloneReference', path: ['b'], span: [1,2] }, attributes: [], span: [1,2], type: 'Binding' }
                    ], attributes: [], span: [1,2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'b' }] },
                    key: 'b',
                    value: { type: 'StringLiteral', value: 'later', raw: '"later"', delimiter: '"', span: [3, 4] },
                    span: [3, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = { rules: [] };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('reports both Phase 2 and Phase 3 errors together', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'x' }] },
                    key: 'x',
                    value: { type: 'StringLiteral', value: 'one', raw: '"one"', delimiter: '"', span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'x' }] },
                    key: 'x',
                    value: { type: 'StringLiteral', value: 'two', raw: '"two"', delimiter: '"', span: [3, 4] },
                    span: [3, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { path: '$.a', constraints: { kind: 'StringLiteral' } },
                    { path: '$.a', constraints: { kind: 'StringLiteral' } },
                ],
            };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some(e => e.code === ErrorCodes.DUPLICATE_BINDING));
            assert.ok(result.errors.some(e => e.code === ErrorCodes.DUPLICATE_RULE_PATH));
        });

        it('does not enforce missing-reference target legality (Core-owned)', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'a' }] },
                    key: 'a',
                    value: { type: 'CloneReference', path: ['nope'], span: [5, 6] },
                    span: [1, 2],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = { rules: [] };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('escapes quoted canonical-path segments in diagnostics', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'bad\\key"' }] },
                    key: 'bad\\key"',
                    value: { type: 'StringLiteral', value: 'x', raw: '"x"', delimiter: '"', span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'bad\\key"' }] },
                    key: 'bad\\key"',
                    value: { type: 'StringLiteral', value: 'y', raw: '"y"', delimiter: '"', span: [3, 4] },
                    span: [3, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = { rules: [] };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, false);
            assert.equal(result.errors[0]?.path, '$.["bad\\\\key\\""]');
        });

        it('accepts clone references to existing attribute targets', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'a' }] },
                    key: 'a',
                    value: {
                        type: 'ObjectNode',
                        bindings: [],
                        attributes: [
                            {
                                type: 'Attribute',
                                entries: [
                                    ['ns', {
                                        value: { type: 'StringLiteral', value: 'alto.v1', raw: '"alto.v1"', delimiter: '"', span: [2, 3] },
                                        datatype: null,
                                    }],
                                ],
                                span: [2, 3],
                            },
                        ],
                        span: [1, 3],
                    },
                    span: [1, 3],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'v' }] },
                    key: 'v',
                    value: { type: 'CloneReference', path: ['a', { type: 'attr', key: 'ns' }], span: [4, 8] },
                    span: [4, 8],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = { rules: [] };
            const result = validate(aes, schema);

            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('accepts pointer references to existing attribute targets', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'a' }] },
                    key: 'a',
                    value: {
                        type: 'ObjectNode',
                        bindings: [],
                        attributes: [
                            {
                                type: 'Attribute',
                                entries: [
                                    ['ns', {
                                        value: { type: 'StringLiteral', value: 'alto.v1', raw: '"alto.v1"', delimiter: '"', span: [2, 3] },
                                        datatype: null,
                                    }],
                                ],
                                span: [2, 3],
                            },
                        ],
                        span: [1, 3],
                    },
                    span: [1, 3],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'v' }] },
                    key: 'v',
                    value: { type: 'PointerReference', path: ['a', { type: 'attr', key: 'ns' }], span: [4, 8] },
                    span: [4, 8],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = { rules: [] };
            const result = validate(aes, schema);

            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('can require a binding to be any reference', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'ref' }] },
                    key: 'ref',
                    value: { type: 'CloneReference', path: ['source'], span: [1, 4] },
                    span: [1, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { path: '$.ref', constraints: { reference: 'require' } },
                ],
            };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('can require a pointer reference specifically', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'ref' }] },
                    key: 'ref',
                    value: { type: 'PointerReference', path: ['source'], span: [1, 4] },
                    span: [1, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { path: '$.ref', constraints: { reference: 'require', reference_kind: 'pointer' } },
                ],
            };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('rejects non-reference values when a reference is required', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'ref' }] },
                    key: 'ref',
                    value: { type: 'StringLiteral', value: 'nope', raw: '"nope"', delimiter: '"', span: [1, 4] },
                    span: [1, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { path: '$.ref', constraints: { reference: 'require' } },
                ],
            };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.REFERENCE_REQUIRED));
        });

        it('rejects the wrong reference kind when pointer is required', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'ref' }] },
                    key: 'ref',
                    value: { type: 'CloneReference', path: ['source'], span: [1, 4] },
                    span: [1, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { path: '$.ref', constraints: { reference: 'require', reference_kind: 'pointer' } },
                ],
            };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.REFERENCE_KIND_MISMATCH));
        });

        it('can forbid references for a specific binding', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'ref' }] },
                    key: 'ref',
                    value: { type: 'CloneReference', path: ['source'], span: [1, 4] },
                    span: [1, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { path: '$.ref', constraints: { reference: 'forbid' } },
                ],
            };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.REFERENCE_FORBIDDEN));
        });

        it('can forbid references schema-wide', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'ref' }] },
                    key: 'ref',
                    value: { type: 'PointerReference', path: ['source'], span: [1, 4] },
                    span: [1, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                reference_policy: 'forbid',
                rules: [],
            };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.REFERENCE_FORBIDDEN));
        });

        it('keeps open-world validation as the default', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'a' }] },
                    key: 'a',
                    value: { type: 'StringLiteral', value: 'hello', raw: '"hello"', delimiter: '"', span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'b' }] },
                    key: 'b',
                    value: { type: 'StringLiteral', value: 'extra', raw: '"extra"', delimiter: '"', span: [3, 4] },
                    span: [3, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [{ path: '$.a', constraints: { required: true, kind: 'StringLiteral' } }],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('accepts temporal literal kind constraints', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'date' }] },
                    key: 'date',
                    value: { type: 'DateLiteral', value: '2026-05-25', raw: '@2026-05-25', span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'time' }] },
                    key: 'time',
                    value: { type: 'TimeLiteral', value: '12:34:56', raw: '@12:34:56', span: [3, 4] },
                    span: [3, 4],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'datetime' }] },
                    key: 'datetime',
                    value: { type: 'DateTimeLiteral', value: '2026-05-25T12:34:56Z', raw: '@2026-05-25T12:34:56Z', span: [5, 6] },
                    span: [5, 6],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'wtc' }] },
                    key: 'wtc',
                    value: { type: 'WTCDateTimeLiteral', value: '2026-05-25T12:34:56&local', raw: '@2026-05-25T12:34:56&local', span: [7, 8] },
                    span: [7, 8],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { path: '$.date', constraints: { kind: 'DateLiteral' } },
                    { path: '$.time', constraints: { kind: 'TimeLiteral' } },
                    { path: '$.datetime', constraints: { kind: 'DateTimeLiteral' } },
                    { path: '$.wtc', constraints: { kind: 'WTCDateTimeLiteral' } },
                ],
            };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('enforces temporal field constraints without zero-filling omitted fields', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'allowed' }] },
                    key: 'allowed',
                    value: { type: 'DateTimeLiteral', value: '2026-05-25T12:34:59.3400Z', raw: '@2026-05-25T12:34:59.3400Z', span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'leap' }] },
                    key: 'leap',
                    value: { type: 'DateTimeLiteral', value: '2016-12-31T23:59:60Z', raw: '@2016-12-31T23:59:60Z', span: [3, 4] },
                    span: [3, 4],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'reduced' }] },
                    key: 'reduced',
                    value: { type: 'DateTimeLiteral', value: '2026-05-25T12:34Z', raw: '@2026-05-25T12:34Z', span: [5, 6] },
                    span: [5, 6],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { path: '$.allowed', constraints: { temporal_max_second: 59, temporal_min_year: 1, temporal_max_year: 9999 } },
                    { path: '$.leap', constraints: { temporal_max_second: 59, temporal_min_year: 1, temporal_max_year: 9999 } },
                    { path: '$.reduced', constraints: { temporal_max_second: 59, temporal_min_year: 1, temporal_max_year: 9999 } },
                ],
            };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, false);
            assert.deepStrictEqual(
                result.errors.map((error) => [error.path, error.code]),
                [['$.leap', ErrorCodes.TEMPORAL_FIELD_CONSTRAINT_MISMATCH]]
            );
        });

        it('enforces schema-wide temporal precision on untyped literals selected by source kind', () => {
            const values = [
                '23:55:59.999999999',
                '23:55:59.1234567890',
                '23:55:60.5',
                '23:55',
            ];
            const aes = values.map((value, index) => ({
                path: { segments: [{ type: 'root' }, { type: 'member', key: `value${index}` }] },
                key: `value${index}`,
                value: { type: 'TimeLiteral', value, raw: value, span: [index, index + 1] },
                span: [index, index + 1],
            })) as unknown as AES;
            const schema: SchemaV1 = {
                rules: [{
                    selector: '$.**%timeLiteral',
                    constraints: {
                        temporal_max_second: 59,
                        temporal_max_fraction_digits: 9,
                    },
                }],
            };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, false);
            assert.deepStrictEqual(
                result.errors.map((error) => [error.path, error.code]),
                [
                    ['$.value1', ErrorCodes.TEMPORAL_FIELD_CONSTRAINT_MISMATCH],
                    ['$.value2', ErrorCodes.TEMPORAL_FIELD_CONSTRAINT_MISMATCH],
                ],
            );
        });

        it('reports temporal constraints used on incompatible literal kinds', () => {
            const aes: AES = [{
                path: { segments: [{ type: 'root' }, { type: 'member', key: 'text' }] },
                key: 'text',
                value: { type: 'StringLiteral', value: '2016-12-31T23:59:60Z', raw: '"2016-12-31T23:59:60Z"', delimiter: '"', span: [1, 2] },
                span: [1, 2],
            }] as unknown as AES;
            const schema: SchemaV1 = {
                rules: [{ path: '$.text', constraints: { temporal_max_second: 59 } }],
            };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((error) => error.code === ErrorCodes.CONSTRAINT_INAPPLICABLE));
        });

        it('rejects UTC-relative anchors combined with non-UTC timescales under GP policy', () => {
            const values = [
                '2026-01-01T09:10:10Z&TAI',
                '2026-01-01T09:10:10+01:00&GPS',
                '2026-01-01T09:10:10-00:00&TAI',
                '2026-01-01T09:10:10&TAI',
                '2026-01-01T09:10:10Z&UTC',
            ];
            const aes = values.map((value, index) => ({
                path: { segments: [{ type: 'root' }, { type: 'member', key: `value${index}` }] },
                key: `value${index}`,
                value: { type: 'WTCDateTimeLiteral', value, raw: `@${value}`, span: [index, index + 1] },
                span: [index, index + 1],
            })) as unknown as AES;
            const schema: SchemaV1 = {
                rules: values.map((_, index) => ({
                    path: `$.value${index}`,
                    constraints: { temporal_context_policy: 'aeon.gp.temporal.v1' },
                })),
            };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, false);
            assert.deepStrictEqual(
                result.errors.map((error) => [error.path, error.code]),
                [
                    ['$.value0', ErrorCodes.TEMPORAL_CONTEXT_CONFLICT],
                    ['$.value1', ErrorCodes.TEMPORAL_CONTEXT_CONFLICT],
                ],
            );
        });

        it('applies WTC datatype rules to parser-shaped DateTimeLiteral events', () => {
            const values = [
                '2026-01-01T09:10:10&TAI',
                '2026-01-01T09:10:10Z&TAI',
                '2026-01-01T09:10:10-00:00&TAI',
            ];
            const aes = values.map((value, index) => ({
                path: { segments: [{ type: 'root' }, { type: 'member', key: `value${index}` }] },
                key: `value${index}`,
                datatype: 'wtc',
                value: { type: 'DateTimeLiteral', value, raw: value, span: [index, index + 1] },
                span: [index, index + 1],
            })) as unknown as AES;
            const schema: SchemaV1 = {
                datatype_rules: {
                    wtc: {
                        kind: 'WTCDateTimeLiteral',
                        temporal_max_second: 59,
                        temporal_min_year: 1,
                        temporal_max_year: 9999,
                        temporal_context_policy: 'aeon.gp.temporal.v1',
                    },
                },
                rules: [],
            };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, false);
            assert.deepStrictEqual(
                result.errors.map((error) => [error.path, error.code]),
                [['$.value1', ErrorCodes.TEMPORAL_CONTEXT_CONFLICT]],
            );
        });

        it('rejects unexpected top-level bindings in closed-world mode', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'a' }] },
                    key: 'a',
                    value: { type: 'StringLiteral', value: 'hello', raw: '"hello"', delimiter: '"', span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'b' }] },
                    key: 'b',
                    value: { type: 'StringLiteral', value: 'extra', raw: '"extra"', delimiter: '"', span: [3, 4] },
                    span: [3, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                world: 'closed',
                rules: [{ path: '$.a', constraints: { required: true, kind: 'StringLiteral' } }],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.UNEXPECTED_BINDING));
        });

        it('does not exempt aeon-prefixed body events from closed-world rules', () => {
            const aes: AES = [{
                path: { segments: [{ type: 'root' }, { type: 'member', key: 'aeon:payload' }] },
                key: 'aeon:payload',
                sourcePlane: 'body',
                value: { type: 'NumberLiteral', value: '1', raw: '1', span: [1, 2] },
                span: [1, 2],
            }] as unknown as AES;

            const result = validate(aes, { world: 'closed', rules: [] });
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((error) => error.code === ErrorCodes.UNEXPECTED_BINDING));
        });

        it('rejects unexpected nested bindings in closed-world mode', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'config' }] },
                    key: 'config',
                    value: { type: 'ObjectNode', bindings: [], attributes: [], span: [1, 10] },
                    span: [1, 10],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'config' }, { type: 'member', key: 'host' }] },
                    key: 'host',
                    value: { type: 'StringLiteral', value: 'localhost', raw: '"localhost"', delimiter: '"', span: [11, 12] },
                    span: [11, 12],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'config' }, { type: 'member', key: 'port' }] },
                    key: 'port',
                    value: { type: 'NumberLiteral', value: '5432', raw: '5432', span: [13, 14] },
                    span: [13, 14],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                world: 'closed',
                rules: [
                    { path: '$.config', constraints: { kind: 'ObjectNode' } },
                    { path: '$.config.host', constraints: { kind: 'StringLiteral' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.UNEXPECTED_BINDING && e.path === '$.config.port'));
        });

        it('allows indexed list descendants matched by SANSA selector rules in closed-world mode', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'message' }] },
                    key: 'message',
                    value: { type: 'ObjectNode', bindings: [], attributes: [], span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'message' }, { type: 'member', key: 'points' }] },
                    key: 'points',
                    value: {
                        type: 'ListNode',
                        elements: [
                            { type: 'ObjectNode', bindings: [], attributes: [], span: [3, 4] },
                            { type: 'ObjectNode', bindings: [], attributes: [], span: [5, 6] },
                        ],
                        span: [3, 6],
                    },
                    span: [3, 6],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'message' }, { type: 'member', key: 'points' }, { type: 'index', index: 0 }] },
                    key: '0',
                    value: { type: 'ObjectNode', bindings: [], attributes: [], span: [7, 8] },
                    span: [7, 8],
                },
                {
                    path: {
                        segments: [
                            { type: 'root' },
                            { type: 'member', key: 'message' },
                            { type: 'member', key: 'points' },
                            { type: 'index', index: 0 },
                            { type: 'member', key: 'x' },
                        ],
                    },
                    key: 'x',
                    value: { type: 'NumberLiteral', value: '10', raw: '10', span: [9, 10] },
                    span: [9, 10],
                },
                {
                    path: {
                        segments: [
                            { type: 'root' },
                            { type: 'member', key: 'message' },
                            { type: 'member', key: 'points' },
                            { type: 'index', index: 0 },
                            { type: 'member', key: 'y' },
                        ],
                    },
                    key: 'y',
                    value: { type: 'NumberLiteral', value: '20', raw: '20', span: [11, 12] },
                    span: [11, 12],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'message' }, { type: 'member', key: 'points' }, { type: 'index', index: 1 }] },
                    key: '1',
                    value: { type: 'ObjectNode', bindings: [], attributes: [], span: [13, 14] },
                    span: [13, 14],
                },
                {
                    path: {
                        segments: [
                            { type: 'root' },
                            { type: 'member', key: 'message' },
                            { type: 'member', key: 'points' },
                            { type: 'index', index: 1 },
                            { type: 'member', key: 'x' },
                        ],
                    },
                    key: 'x',
                    value: { type: 'NumberLiteral', value: '30', raw: '30', span: [15, 16] },
                    span: [15, 16],
                },
                {
                    path: {
                        segments: [
                            { type: 'root' },
                            { type: 'member', key: 'message' },
                            { type: 'member', key: 'points' },
                            { type: 'index', index: 1 },
                            { type: 'member', key: 'y' },
                        ],
                    },
                    key: 'y',
                    value: { type: 'NumberLiteral', value: '40', raw: '40', span: [17, 18] },
                    span: [17, 18],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                world: 'closed',
                rules: [
                    { path: '$.message', constraints: { kind: 'ObjectNode' } },
                    { path: '$.message.points', constraints: { kind: 'ListNode' } },
                    { selector: '$.message.points.*', constraints: { kind: 'ObjectNode' } },
                    { selector: '$.message.points.*.x', constraints: { kind: 'NumberLiteral' } },
                    { selector: '$.message.points.*.y', constraints: { kind: 'NumberLiteral' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('applies SANSA direct-expansion item rules without requiring a placeholder path', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'contact' }] },
                    key: 'contact',
                    value: { type: 'ObjectNode', bindings: [], attributes: [], span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'contact' }, { type: 'member', key: 'measurements' }] },
                    key: 'measurements',
                    value: { type: 'ListNode', elements: [], attributes: [], span: [3, 8] },
                    span: [3, 8],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'contact' }, { type: 'member', key: 'measurements' }, { type: 'index', index: 0 }] },
                    key: '0',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [4, 5] },
                    span: [4, 5],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { selector: '$.contact.measurements.*', constraints: { find_at_least: 1, kind: 'NumberLiteral' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('checks SANSA direct-expansion item rules against each matching indexed path', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'contact' }, { type: 'member', key: 'measurements' }] },
                    key: 'measurements',
                    value: { type: 'ListNode', elements: [], attributes: [], span: [1, 4] },
                    span: [1, 4],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'contact' }, { type: 'member', key: 'measurements' }, { type: 'index', index: 0 }] },
                    key: '0',
                    value: { type: 'StringLiteral', value: 'bad', raw: '"bad"', delimiter: '"', span: [2, 3] },
                    span: [2, 3],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { selector: '$.contact.measurements.*', constraints: { find_at_least: 1, kind: 'NumberLiteral' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((error) => error.code === ErrorCodes.KIND_MISMATCH && error.path === '$.contact.measurements[0]'));
            assert.ok(!result.errors.some((error) => error.code === ErrorCodes.MISSING_REQUIRED_FIELD && error.path === '$.contact.measurements.*'));
        });

        it('enforces node<T> child intent with indexed child rules', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'title' }] },
                    key: 'title',
                    datatype: 'node',
                    value: {
                        type: 'NodeLiteral',
                        tag: 'title',
                        datatype: 'node<string>',
                        children: [],
                        attributes: [],
                        span: [1, 4],
                    },
                    span: [1, 4],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'title' }, { type: 'index', index: 0 }] },
                    key: '0',
                    value: { type: 'NodeLiteral', tag: 'span', children: [], attributes: [], span: [2, 3] },
                    span: [2, 3],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { selector: '$.title.*', constraints: { kind: 'StringLiteral' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((error) => error.code === ErrorCodes.KIND_MISMATCH && error.path === '$.title[0]'));
        });

        it('allows SANSA selector paths to accept any matching constraint branch', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'page' }, { type: 'index', index: 0 }] },
                    key: '0',
                    value: { type: 'StringLiteral', value: 'Intro', raw: '"Intro"', delimiter: '"', span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'page' }, { type: 'index', index: 1 }] },
                    key: '1',
                    value: { type: 'NodeLiteral', tag: 'section', children: [], attributes: [], span: [3, 4] },
                    span: [3, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    {
                        selector: '$.page.*',
                        constraints: {
                            find_at_least: 1,
                            any_of: [
                                { kind: 'StringLiteral' },
                                { kind: 'NodeLiteral' },
                            ],
                        },
                    },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('applies selector rules at an exact wildcard member depth', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'app' }, { type: 'member', key: 'contact' }] },
                    key: 'contact',
                    value: { type: 'ObjectNode', bindings: [], attributes: [], span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'contact' }] },
                    key: 'contact',
                    value: { type: 'StringLiteral', value: 'root', raw: '"root"', delimiter: '"', span: [3, 4] },
                    span: [3, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { selector: '$.*.contact', constraints: { find_at_least: 1, kind: 'ObjectNode' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('enforces object<T> member intent with selector rules', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'scores' }] },
                    key: 'scores',
                    datatype: 'object<number>',
                    value: { type: 'ObjectNode', bindings: [], attributes: [], span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'scores' }, { type: 'member', key: 'alice' }] },
                    key: 'alice',
                    datatype: 'number',
                    value: { type: 'NumberLiteral', value: '10', raw: '10', span: [3, 4] },
                    span: [3, 4],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'scores' }, { type: 'member', key: 'bob' }] },
                    key: 'bob',
                    datatype: 'string',
                    value: { type: 'StringLiteral', value: 'twelve', raw: '"twelve"', delimiter: '"', span: [5, 6] },
                    span: [5, 6],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { path: '$.scores', constraints: { kind: 'ObjectNode', datatype: 'object<number>' } },
                    { selector: '$.scores.*', constraints: { kind: 'NumberLiteral' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((error) => error.code === ErrorCodes.KIND_MISMATCH && error.path === '$.scores.bob'));
        });

        it('expresses generic container content claims for list, tuple, object, and node', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'numbers' }] },
                    key: 'numbers',
                    datatype: 'list<number>',
                    value: { type: 'ListNode', elements: [], attributes: [], span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'numbers' }, { type: 'index', index: 0 }] },
                    key: '0',
                    datatype: 'string',
                    value: { type: 'StringLiteral', value: 'bad', raw: '"bad"', delimiter: '"', span: [2, 3] },
                    span: [2, 3],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'point' }] },
                    key: 'point',
                    datatype: 'tuple<number>',
                    value: { type: 'TupleLiteral', elements: [], attributes: [], span: [4, 5] },
                    span: [4, 5],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'point' }, { type: 'index', index: 1 }] },
                    key: '1',
                    datatype: 'string',
                    value: { type: 'StringLiteral', value: 'bad', raw: '"bad"', delimiter: '"', span: [5, 6] },
                    span: [5, 6],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'scores' }] },
                    key: 'scores',
                    datatype: 'object<number>',
                    value: { type: 'ObjectNode', bindings: [], attributes: [], span: [7, 8] },
                    span: [7, 8],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'scores' }, { type: 'member', key: 'bob' }] },
                    key: 'bob',
                    datatype: 'string',
                    value: { type: 'StringLiteral', value: 'bad', raw: '"bad"', delimiter: '"', span: [8, 9] },
                    span: [8, 9],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'group' }] },
                    key: 'group',
                    datatype: 'node',
                    value: { type: 'NodeLiteral', tag: 'group', datatype: 'node<node>', children: [], attributes: [], span: [10, 11] },
                    span: [10, 11],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'group' }, { type: 'index', index: 1 }] },
                    key: '1',
                    value: { type: 'StringLiteral', value: 'bad', raw: '"bad"', delimiter: '"', span: [11, 12] },
                    span: [11, 12],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { path: '$.numbers', constraints: { kind: 'ListNode', datatype: 'list<number>' } },
                    { selector: '$.numbers.*', constraints: { kind: 'NumberLiteral' } },
                    { path: '$.point', constraints: { kind: 'TupleLiteral', datatype: 'tuple<number>' } },
                    { selector: '$.point.*', constraints: { kind: 'NumberLiteral' } },
                    { path: '$.scores', constraints: { kind: 'ObjectNode', datatype: 'object<number>' } },
                    { selector: '$.scores.*', constraints: { kind: 'NumberLiteral' } },
                    { path: '$.group', constraints: { kind: 'NodeLiteral' } },
                    { selector: '$.group.*', constraints: { kind: 'NodeLiteral' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            const expected = new Map<string, readonly string[]>([
                ['$.numbers[0]', [ErrorCodes.KIND_MISMATCH]],
                ['$.point[1]', [ErrorCodes.KIND_MISMATCH, ErrorCodes.TUPLE_ELEMENT_KIND_MISMATCH]],
                ['$.scores.bob', [ErrorCodes.KIND_MISMATCH]],
                ['$.group[1]', [ErrorCodes.KIND_MISMATCH]],
            ]);
            for (const [path, codes] of expected) {
                assert.ok(result.errors.some((error) => codes.includes(error.code) && error.path === path), `missing mismatch for ${path}`);
            }
        });

        it('applies recursive selector rules at any descendant depth', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'profile' }, { type: 'member', key: 'billing' }, { type: 'member', key: 'contact' }] },
                    key: 'contact',
                    value: { type: 'StringLiteral', value: 'Tom', raw: '"Tom"', delimiter: '"', span: [1, 2] },
                    span: [1, 2],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { selector: '$.**.contact', constraints: { find_at_least: 1, kind: 'StringLiteral' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('expands SANSA selectors with semantic datatype filters', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'inventory' }, { type: 'member', key: 'items' }, { type: 'index', index: 0 }, { type: 'member', key: 'sku' }] },
                    key: 'sku',
                    datatype: 'string',
                    value: { type: 'StringLiteral', value: 'A1', raw: '"A1"', delimiter: '"', span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'inventory' }, { type: 'member', key: 'items' }, { type: 'index', index: 0 }, { type: 'member', key: 'qty' }] },
                    key: 'qty',
                    datatype: 'number',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [3, 4] },
                    span: [3, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { selector: '$.inventory.**#number', constraints: { kind: 'NumberLiteral' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('expands SANSA selectors with representation kind filters', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'inventory' }, { type: 'member', key: 'items' }, { type: 'index', index: 0 }, { type: 'member', key: 'sku' }] },
                    key: 'sku',
                    datatype: 'string',
                    value: { type: 'StringLiteral', value: 'A1', raw: '"A1"', delimiter: '"', span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'inventory' }, { type: 'member', key: 'items' }, { type: 'index', index: 0 }, { type: 'member', key: 'qty' }] },
                    key: 'qty',
                    datatype: 'number',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [3, 4] },
                    span: [3, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { selector: '$.inventory.items.*.*%stringLiteral', constraints: { kind: 'StringLiteral' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('expands SANSA name-pattern selectors with question-mark wildcards', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'inventory' }, { type: 'member', key: 'item_a' }] },
                    key: 'item_a',
                    value: { type: 'StringLiteral', value: 'A', raw: '"A"', delimiter: '"', span: [1, 2] },
                    span: [1, 2],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'inventory' }, { type: 'member', key: 'item_backup' }] },
                    key: 'item_backup',
                    value: { type: 'StringLiteral', value: 'old', raw: '"old"', delimiter: '"', span: [3, 4] },
                    span: [3, 4],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'inventory' }, { type: 'member', key: 'status' }] },
                    key: 'status',
                    value: { type: 'NumberLiteral', value: '1', raw: '1', span: [5, 6] },
                    span: [5, 6],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { selector: '$.inventory.("item?*")', constraints: { kind: 'StringLiteral' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('reports an unmet match minimum when no path matches', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'profile' }] },
                    key: 'profile',
                    value: { type: 'ObjectNode', bindings: [], attributes: [], span: [1, 2] },
                    span: [1, 2],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { selector: '$.*.contact', constraints: { find_at_least: 1, kind: 'ObjectNode' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((error) => error.code === ErrorCodes.SELECTOR_CARDINALITY_MISMATCH && error.path === '$.*.contact'));
        });

        it('reports unsupported SANSA local-space selectors as schema policy errors', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'profile' }] },
                    key: 'profile',
                    value: { type: 'ObjectNode', bindings: [], attributes: [], span: [1, 2] },
                    span: [1, 2],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { selector: '$.profile.<"external">', constraints: { find_at_least: 1, kind: 'ObjectNode' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((error) =>
                error.code === ErrorCodes.INVALID_SCHEMA_POLICY
                && error.path === '$.profile.<"external">'
                && error.message.includes('local address space')
            ));
            assert.ok(!result.errors.some((error) => error.code === ErrorCodes.MISSING_REQUIRED_FIELD));
        });

        it('uses selector rules for closed-world allowance', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'app' }, { type: 'member', key: 'contact' }] },
                    key: 'contact',
                    value: { type: 'ObjectNode', bindings: [], attributes: [], span: [1, 2] },
                    span: [1, 2],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                world: 'closed',
                rules: [
                    { selector: '$.*.contact', constraints: { kind: 'ObjectNode' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('uses SANSA selector filters for closed-world allowance', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'inventory' }, { type: 'member', key: 'count' }] },
                    key: 'count',
                    datatype: 'number',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [1, 2] },
                    span: [1, 2],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                world: 'closed',
                rules: [
                    { selector: '$.inventory.**#number', constraints: { kind: 'NumberLiteral' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('accepts indexed node-child paths in explicit rules', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'page' }] },
                    key: 'page',
                    value: { type: 'NodeLiteral', tag: 'page', children: [{ type: 'NumberLiteral', value: '3', raw: '3', span: [2, 3] }], attributes: [], span: [1, 3] },
                    span: [1, 3],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'page' }, { type: 'index', index: 0 }] },
                    key: '0',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [2, 3] },
                    span: [2, 3],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { path: '$.page', constraints: { kind: 'NodeLiteral' } },
                    { path: '$.page[0]', constraints: { kind: 'NumberLiteral' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('rejects indexed node-child kind mismatches', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'page' }] },
                    key: 'page',
                    value: { type: 'NodeLiteral', tag: 'page', children: [{ type: 'NumberLiteral', value: '3', raw: '3', span: [2, 3] }], attributes: [], span: [1, 3] },
                    span: [1, 3],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'page' }, { type: 'index', index: 0 }] },
                    key: '0',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [2, 3] },
                    span: [2, 3],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { path: '$.page[0]', constraints: { kind: 'StringLiteral' } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.KIND_MISMATCH && e.path === '$.page[0]'));
        });

        it('does not enforce forward attribute-reference legality (Core-owned)', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'v' }] },
                    key: 'v',
                    value: { type: 'CloneReference', path: ['a', { type: 'attr', key: 'ns' }], span: [1, 4] },
                    span: [1, 4],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'a' }] },
                    key: 'a',
                    value: {
                        type: 'ObjectNode',
                        bindings: [],
                        attributes: [
                            {
                                type: 'Attribute',
                                entries: [
                                    ['ns', {
                                        value: { type: 'StringLiteral', value: 'alto.v1', raw: '"alto.v1"', delimiter: '"', span: [6, 7] },
                                        datatype: null,
                                    }],
                                ],
                                span: [6, 7],
                            },
                        ],
                        span: [5, 7],
                    },
                    span: [5, 7],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = { rules: [] };
            const result = validate(aes, schema);

            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
        });

        it('validates direct SANSA attribute-space paths', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'value' }] },
                    key: 'value',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [1, 4] },
                    annotations: new Map([
                        ['unit', {
                            value: { type: 'StringLiteral', value: 'cm', raw: '"cm"', delimiter: '"', span: [2, 3] },
                            datatype: 'string',
                        }],
                    ]),
                    span: [1, 4],
                },
            ] as unknown as AES;

            const result = validate(aes, {
                rules: [
                    { path: '$.value.@.unit', constraints: { kind: 'NumberLiteral', required: true } },
                ],
            });

            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.KIND_MISMATCH && e.path === '$.value.@.unit'));
        });

        it('expands SANSA selectors through attribute-space segments', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'value' }] },
                    key: 'value',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [1, 4] },
                    annotations: new Map([
                        ['unit', {
                            value: { type: 'StringLiteral', value: 'cm', raw: '"cm"', delimiter: '"', span: [2, 3] },
                            datatype: 'string',
                        }],
                    ]),
                    span: [1, 4],
                },
            ] as unknown as AES;

            const result = validate(aes, {
                rules: [
                    { selector: '$.*.@.unit', constraints: { kind: 'NumberLiteral', required: true } },
                ],
            });

            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.KIND_MISMATCH && e.path === '$.value.@.unit'));
        });

        it('requires attribute entries when declared in schema', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'value' }] },
                    key: 'value',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [1, 2] },
                    span: [1, 2],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    {
                        path: '$.value',
                        constraints: {
                            kind: 'NumberLiteral',
                            attributes: {
                                unit: { required: true, kind: 'StringLiteral', datatype: 'string' },
                            },
                        },
                    },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.MISSING_REQUIRED_FIELD && e.path === '$.value.@.unit'));
        });

        it('checks attribute entry kind and datatype', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'value' }] },
                    key: 'value',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [1, 4] },
                    annotations: new Map([
                        ['unit', {
                            value: { type: 'StringLiteral', value: 'cm', raw: '"cm"', delimiter: '"', span: [2, 3] },
                            datatype: 'symbol',
                        }],
                    ]),
                    span: [1, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    {
                        path: '$.value',
                        constraints: {
                            attributes: {
                                unit: { kind: 'NumberLiteral', datatype: 'string' },
                            },
                        },
                    },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.KIND_MISMATCH && e.path === '$.value.@.unit'));
        });

        it('rejects unexpected attribute entries when closed_attributes is true', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'value' }] },
                    key: 'value',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [1, 4] },
                    annotations: new Map([
                        ['unit', {
                            value: { type: 'StringLiteral', value: 'cm', raw: '"cm"', delimiter: '"', span: [2, 3] },
                            datatype: 'string',
                        }],
                        ['extra', {
                            value: { type: 'StringLiteral', value: 'x', raw: '"x"', delimiter: '"', span: [3, 4] },
                            datatype: 'string',
                        }],
                    ]),
                    span: [1, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    {
                        path: '$.value',
                        constraints: {
                            attributes: {
                                unit: { kind: 'StringLiteral' },
                            },
                            closed_attributes: true,
                        },
                    },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.UNEXPECTED_ATTRIBUTE_ENTRY && e.path === '$.value.@.extra'));
        });

        it('lets attributes inherit closed-world schema rules', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'value' }] },
                    key: 'value',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [1, 4] },
                    annotations: new Map([
                        ['unit', {
                            value: { type: 'StringLiteral', value: 'cm', raw: '"cm"', delimiter: '"', span: [2, 3] },
                            datatype: 'string',
                        }],
                        ['extra', {
                            value: { type: 'StringLiteral', value: 'x', raw: '"x"', delimiter: '"', span: [3, 4] },
                            datatype: 'string',
                        }],
                    ]),
                    span: [1, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                world: 'closed',
                attribute_policy: 'inherit_world',
                rules: [
                    {
                        path: '$.value',
                        constraints: {
                            kind: 'NumberLiteral',
                            attributes: {
                                unit: { kind: 'StringLiteral' },
                            },
                        },
                    },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(!result.errors.some((e) => e.code === ErrorCodes.UNEXPECTED_ATTRIBUTE_ENTRY && e.path === '$.value.@.unit'));
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.UNEXPECTED_ATTRIBUTE_ENTRY && e.path === '$.value.@.extra'));
        });

        it('uses inherit_world as the default attribute policy in closed-world schemas', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'value' }] },
                    key: 'value',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [1, 4] },
                    annotations: new Map([
                        ['extra', {
                            value: { type: 'StringLiteral', value: 'x', raw: '"x"', delimiter: '"', span: [3, 4] },
                            datatype: 'string',
                        }],
                    ]),
                    span: [1, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                world: 'closed',
                rules: [
                    {
                        path: '$.value',
                        constraints: {
                            kind: 'NumberLiteral',
                        },
                    },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.UNEXPECTED_ATTRIBUTE_ENTRY && e.path === '$.value.@.extra'));
        });

        it('forbids all attributes when schema attribute_policy is forbid', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'value' }] },
                    key: 'value',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [1, 4] },
                    annotations: new Map([
                        ['unit', {
                            value: { type: 'StringLiteral', value: 'cm', raw: '"cm"', delimiter: '"', span: [2, 3] },
                            datatype: 'string',
                        }],
                    ]),
                    span: [1, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                attribute_policy: 'forbid',
                rules: [
                    {
                        path: '$.value',
                        constraints: {
                            kind: 'NumberLiteral',
                            attributes: {
                                unit: { kind: 'StringLiteral' },
                            },
                        },
                    },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.UNEXPECTED_ATTRIBUTE_ENTRY && e.path === '$.value.@.unit'));
        });

        it('recurses into nested attribute entries', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'value' }] },
                    key: 'value',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [1, 5] },
                    annotations: new Map([
                        ['meta', {
                            value: { type: 'ObjectNode', bindings: [], attributes: [], span: [2, 4] },
                            annotations: new Map([
                                ['label', {
                                    value: { type: 'NumberLiteral', value: '7', raw: '7', span: [3, 4] },
                                    datatype: 'n',
                                }],
                            ]),
                        }],
                    ]),
                    span: [1, 5],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    {
                        path: '$.value',
                        constraints: {
                            attributes: {
                                meta: {
                                    attributes: {
                                        label: { kind: 'StringLiteral' },
                                    },
                                },
                            },
                        },
                    },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.KIND_MISMATCH && e.path === '$.value.@.meta.@.label'));
        });

        it('applies datatype_rules to attribute entries automatically', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'value' }] },
                    key: 'value',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [1, 4] },
                    annotations: new Map([
                        ['unit', {
                            value: { type: 'NumberLiteral', value: '-7', raw: '-7', span: [2, 3] },
                            datatype: 'uint',
                        }],
                    ]),
                    span: [1, 4],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    {
                        path: '$.value',
                        constraints: {
                            attributes: {
                                unit: {},
                            },
                        },
                    },
                ],
                datatype_rules: {
                    uint: { kind: 'NumberLiteral', sign: 'unsigned' },
                },
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.NUMERIC_FORM_VIOLATION && e.path === '$.value.@.unit'));
        });

        it('enforces numeric bounds on attribute entries', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'value' }] },
                    key: 'value',
                    value: { type: 'NumberLiteral', value: '3', raw: '3', span: [1, 4] },
                    annotations: new Map([
                        ['amount', {
                            value: { type: 'NumberLiteral', value: '9', raw: '9', span: [2, 3] },
                        }],
                    ]),
                    span: [1, 4],
                },
            ] as unknown as AES;
            const schema: SchemaV1 = {
                rules: [{
                    path: '$.value',
                    constraints: { attributes: { amount: { min_value: '10' } } },
                }],
            };

            const result = validate(aes, schema);

            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((error) =>
                error.code === ErrorCodes.NUMERIC_FORM_VIOLATION
                && error.path === '$.value.@.amount'
            ));
        });

        it('rejects malformed datatype-rule bounds before evaluation', () => {
            const schema = {
                rules: [],
                datatype_rules: { number: { min_value: 1 } },
            } as unknown as SchemaV1;

            const result = validate([], schema);

            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((error) =>
                error.code === ErrorCodes.UNKNOWN_CONSTRAINT_KEY
                && error.path === 'datatype_rules.number'
            ));
        });
    });

    describe('Phase 5: representation kind', () => {
        it('enforces exact datatypes on ordinary bindings', () => {
            const schema: SchemaV1 = {
                rules: [
                    { path: '$.note', constraints: { kind: 'StringLiteral', datatype: 'string' } },
                ],
            };
            const event = (datatype: string): AES => [{
                path: { segments: [{ type: 'root' }, { type: 'member', key: 'note' }] },
                key: 'note',
                datatype,
                value: { type: 'StringLiteral', value: '$.random', raw: '$.random', span: [1, 9] },
                span: [1, 9],
            }] as unknown as AES;

            assert.strictEqual(validate(event('string'), schema).ok, true);

            const mismatched = validate(event('sansa'), schema);
            assert.strictEqual(mismatched.ok, false);
            assert.ok(mismatched.errors.some((error) =>
                error.code === ErrorCodes.DATATYPE_MISMATCH
                && error.path === '$.note'
                && error.message.includes('expected string, got sansa')
            ));
        });
    });

    describe('symbolic literal form constraints', () => {
        it('validates min and max digits for hex and radix literals while treating separators as string-like', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'hex' }] },
                    key: 'hex',
                    datatype: null,
                    value: { type: 'HexLiteral', value: 'FF', raw: '#FF', span: [1, 4] },
                    span: [1, 4],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'radix' }] },
                    key: 'radix',
                    datatype: null,
                    value: { type: 'RadixLiteral', value: 'ABC', raw: '%ABC', span: [5, 9] },
                    span: [5, 9],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'sep' }] },
                    key: 'sep',
                    datatype: 'sep["|"]',
                    value: { type: 'SeparatorLiteral', value: '0|0|0', raw: '^0|0|0', span: [10, 16] },
                    span: [10, 16],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    { path: '$.hex', constraints: { kind: 'HexLiteral', min_digits: 2, max_digits: 2 } },
                    { path: '$.radix', constraints: { kind: 'RadixLiteral', min_digits: 4 } },
                    { path: '$.sep', constraints: { kind: 'SeparatorLiteral', max_digits: 2, max_length: 4 } },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.NUMERIC_FORM_VIOLATION && e.path === '$.radix'));
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.STRING_LENGTH_VIOLATION && e.path === '$.sep'));
            assert.ok(!result.errors.some((e) => e.code === ErrorCodes.NUMERIC_FORM_VIOLATION && e.path === '$.sep'));
            assert.ok(!result.errors.some((e) => e.path === '$.hex'));
        });

        it('applies datatype rule patterns to separator literals', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'ip' }] },
                    key: 'ip',
                    datatype: 'kadot',
                    value: { type: 'SeparatorLiteral', value: '198.0.126.255', raw: '^198.0.126.255', span: [1, 15] },
                    span: [1, 15],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'dimensions' }] },
                    key: 'dimensions',
                    datatype: 'kadot',
                    value: { type: 'SeparatorLiteral', value: '300x250', raw: '^300x250', span: [16, 24] },
                    span: [16, 24],
                },
            ] as unknown as AES;

            const result = validate(aes, {
                rules: [
                    { path: '$.ip', constraints: {} },
                    { path: '$.dimensions', constraints: {} },
                ],
                datatype_rules: {
                    kadot: {
                        kind: 'SeparatorLiteral',
                        pattern: '^[0-9.]+$',
                    },
                },
            });

            assert.strictEqual(result.ok, false);
            assert.ok(!result.errors.some((e) => e.path === '$.ip'));
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.PATTERN_MISMATCH && e.path === '$.dimensions'));
        });

        it('validates unsigned form for radix literals', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'radix' }] },
                    key: 'radix',
                    datatype: null,
                    value: { type: 'RadixLiteral', value: '-ABC', raw: '%-ABC', span: [1, 6] },
                    span: [1, 6],
                },
            ] as unknown as AES;

            const result = validate(aes, {
                rules: [{ path: '$.radix', constraints: { kind: 'RadixLiteral', sign: 'unsigned' } }],
            });
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.NUMERIC_FORM_VIOLATION && e.path === '$.radix'));
        });

        it('validates exact radix for radix literals', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'binary' }] },
                    key: 'binary',
                    datatype: 'radix[2]',
                    value: { type: 'RadixLiteral', value: '1010', raw: '%1010', span: [1, 6] },
                    span: [1, 6],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'badBinary' }] },
                    key: 'badBinary',
                    datatype: 'radix[2]',
                    value: { type: 'RadixLiteral', value: '1050', raw: '%1050', span: [7, 12] },
                    span: [7, 12],
                },
            ] as unknown as AES;

            const result = validate(aes, {
                rules: [
                    { path: '$.binary', constraints: { kind: 'RadixLiteral', radix: 2 } },
                    { path: '$.badBinary', constraints: { kind: 'RadixLiteral', radix: 2 } },
                ],
            });
            assert.strictEqual(result.ok, false);
            assert.ok(!result.errors.some((e) => e.path === '$.binary'));
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.NUMERIC_FORM_VIOLATION && e.path === '$.badBinary'));
        });

        it('uses the case-sensitive Core digit alphabet through base 64', () => {
            const entries = [
                { key: 'upper', datatype: 'radix[36]', raw: '%Z', value: 'Z' },
                { key: 'lowerTooHigh', datatype: 'radix[36]', raw: '%a', value: 'a' },
                { key: 'ampersand', datatype: 'radix[63]', raw: '%&', value: '&' },
                { key: 'bangTooHigh', datatype: 'radix[63]', raw: '%!', value: '!' },
            ];
            const aes = entries.map((entry, index) => ({
                path: { segments: [{ type: 'root' }, { type: 'member', key: entry.key }] },
                key: entry.key,
                datatype: entry.datatype,
                value: { type: 'RadixLiteral', value: entry.value, raw: entry.raw, span: [index, index + 1] },
                span: [index, index + 1],
            })) as unknown as AES;

            const result = validate(aes, {
                rules: entries.map((entry) => ({
                    path: `$.${entry.key}`,
                    constraints: { kind: 'RadixLiteral' as const, radix: Number(entry.datatype.slice(6, -1)) },
                })),
            });

            assert.strictEqual(result.ok, false);
            assert.ok(!result.errors.some((error) => error.path === '$.upper'));
            assert.ok(result.errors.some((error) => error.code === ErrorCodes.NUMERIC_FORM_VIOLATION && error.path === '$.lowerTooHigh'));
            assert.ok(!result.errors.some((error) => error.path === '$.ampersand'));
            assert.ok(result.errors.some((error) => error.code === ErrorCodes.NUMERIC_FORM_VIOLATION && error.path === '$.bangTooHigh'));
        });

        it('requires radix literals to declare the constrained radix unless relaxed', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'unspecified' }] },
                    key: 'unspecified',
                    value: { type: 'RadixLiteral', value: '1010', raw: '%1010', span: [1, 6] },
                    span: [1, 6],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'mismatch' }] },
                    key: 'mismatch',
                    datatype: 'radix[4]',
                    value: { type: 'RadixLiteral', value: '1010', raw: '%1010', span: [7, 12] },
                    span: [7, 12],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'alias' }] },
                    key: 'alias',
                    datatype: 'radix2',
                    value: { type: 'RadixLiteral', value: '1010', raw: '%1010', span: [13, 18] },
                    span: [13, 18],
                },
            ] as unknown as AES;

            const result = validate(aes, {
                rules: [
                    { path: '$.unspecified', constraints: { kind: 'RadixLiteral', radix: 2 } },
                    { path: '$.mismatch', constraints: { kind: 'RadixLiteral', radix: 2 } },
                    { path: '$.alias', constraints: { kind: 'RadixLiteral', radix: 2 } },
                ],
            });
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.NUMERIC_FORM_VIOLATION && e.path === '$.unspecified'));
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.NUMERIC_FORM_VIOLATION && e.path === '$.mismatch'));
            assert.ok(!result.errors.some((e) => e.path === '$.alias'));

            const relaxed = validate([aes[0]!] as unknown as AES, {
                rules: [{ path: '$.unspecified', constraints: { kind: 'RadixLiteral', radix: 2, allow_unspecified_radix: true } }],
            });
            assert.strictEqual(relaxed.ok, true);
        });

        it('does not treat unsupported radix suffixes as declared radix aliases', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'custom' }] },
                    key: 'custom',
                    datatype: 'radix10',
                    value: { type: 'RadixLiteral', value: '9', raw: '%9', span: [1, 3] },
                    span: [1, 3],
                },
            ] as unknown as AES;

            const result = validate(aes, {
                rules: [{ path: '$.custom', constraints: { kind: 'RadixLiteral', radix: 10 } }],
            });

            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.NUMERIC_FORM_VIOLATION && e.path === '$.custom'));
        });
    });

    describe('optional trailing separator delimiter policy', () => {
        const schema: SchemaV1 = { rules: [] };
        const aesWithTrailingDelimiter: AES = [
            {
                path: { segments: [{ type: 'root' }, { type: 'member', key: 'line' }] },
                key: 'line',
                datatype: 'sep["|"]',
                value: { type: 'SeparatorLiteral', value: '0|0|0|', raw: '^0|0|0|', span: [1, 8] },
                span: [1, 8],
            },
        ] as unknown as AES;

        it('is off by default (no warning/error)', () => {
            const result = validate(aesWithTrailingDelimiter, schema);
            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.warnings.length, 0);
        });

        it('emits warning when policy is warn', () => {
            const result = validate(aesWithTrailingDelimiter, schema, { trailingSeparatorDelimiterPolicy: 'warn' });
            assert.strictEqual(result.ok, true);
            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.warnings.some((w) => w.code === ErrorCodes.TRAILING_SEPARATOR_DELIMITER));
        });

        it('emits error when policy is error', () => {
            const result = validate(aesWithTrailingDelimiter, schema, { trailingSeparatorDelimiterPolicy: 'error' });
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.TRAILING_SEPARATOR_DELIMITER));
        });
    });

    describe('reference target and resolved-form constraints', () => {
        it('matches canonicalized reference_target_pattern for quoted and attribute segments', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'postcode' }] },
                    key: 'postcode',
                    value: { type: 'CloneReference', path: ['safe keys', { type: 'attr', key: 'ns' }], span: [0, 12] },
                    span: [0, 12],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    {
                        path: '$.postcode',
                        constraints: {
                            reference_target_pattern: '^\\$\\.\\["safe keys"\\]\\.@\\.ns$',
                        },
                    },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, true);
        });

        it('fails when reference target path falls outside the allowed domain', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'postcode' }] },
                    key: 'postcode',
                    value: { type: 'CloneReference', path: ['ages', 3], span: [0, 18] },
                    span: [0, 18],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    {
                        path: '$.postcode',
                        constraints: {
                            reference: 'require',
                            reference_kind: 'clone',
                            reference_target_pattern: '^\\$\\.postcodes\\[\\d+\\]$',
                        },
                    },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.REFERENCE_TARGET_MISMATCH && e.path === '$.postcode'));
        });

        it('resolves transitive reference chains for kind and pattern checks when enabled', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'a' }] },
                    key: 'a',
                    value: { type: 'StringLiteral', value: 'ok', raw: '"ok"' },
                    span: [0, 4],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'b' }] },
                    key: 'b',
                    value: { type: 'CloneReference', path: ['a'], span: [5, 9] },
                    span: [5, 9],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'c' }] },
                    key: 'c',
                    value: { type: 'CloneReference', path: ['b'], span: [10, 14] },
                    span: [10, 14],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    {
                        path: '$.c',
                        constraints: {
                            kind: 'StringLiteral',
                            pattern: 'ok',
                            resolve_reference_form: true,
                        },
                    },
                ],
            };

            const result = validate(aes, schema);
            assert.strictEqual(result.ok, true);
        });

        it('returns a schema diagnostic instead of throwing for invalid any_of pattern regex', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'name' }] },
                    key: 'name',
                    value: { type: 'StringLiteral', value: 'Alice', raw: '"Alice"' },
                    span: [0, 14],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    {
                        path: '$.name',
                        constraints: {
                            any_of: [
                                { kind: 'StringLiteral', pattern: '[' },
                            ],
                        },
                    },
                ],
            };

            assert.doesNotThrow(() => validate(aes, schema));
            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.UNKNOWN_CONSTRAINT_KEY));
        });

        it('returns a schema diagnostic instead of throwing for invalid attribute pattern regex', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'name' }] },
                    key: 'name',
                    value: { type: 'StringLiteral', value: 'Alice', raw: '"Alice"' },
                    annotations: new Map([
                        ['label', {
                            value: { type: 'StringLiteral', value: 'friend', raw: '"friend"', span: [5, 13] },
                            datatype: 'string',
                        }],
                    ]),
                    span: [0, 14],
                },
            ] as unknown as AES;

            const schema: SchemaV1 = {
                rules: [
                    {
                        path: '$.name',
                        constraints: {
                            attributes: {
                                label: { kind: 'StringLiteral', pattern: '[' },
                            },
                        },
                    },
                ],
            };

            assert.doesNotThrow(() => validate(aes, schema));
            const result = validate(aes, schema);
            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some((e) => e.code === ErrorCodes.UNKNOWN_CONSTRAINT_KEY));
        });

        it('keeps missing targets and cycles Core-owned when resolve_reference_form is enabled', () => {
            const missingTargetAes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'postcode' }] },
                    key: 'postcode',
                    value: { type: 'CloneReference', path: ['missing'], span: [0, 9] },
                    span: [0, 9],
                },
            ] as unknown as AES;

            const cyclicAes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'a' }] },
                    key: 'a',
                    value: { type: 'CloneReference', path: ['b'], span: [0, 4] },
                    span: [0, 4],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'b' }] },
                    key: 'b',
                    value: { type: 'CloneReference', path: ['a'], span: [5, 9] },
                    span: [5, 9],
                },
            ] as unknown as AES;

            const missingSchema: SchemaV1 = {
                rules: [
                    {
                        path: '$.postcode',
                        constraints: {
                            kind: 'NumberLiteral', integral: true,
                            min_value: '1000',
                            max_value: '9999',
                            resolve_reference_form: true,
                        },
                    },
                ],
            };
            const cycleSchema: SchemaV1 = {
                rules: [
                    {
                        path: '$.a',
                        constraints: {
                            kind: 'NumberLiteral', integral: true,
                            min_value: '1000',
                            max_value: '9999',
                            resolve_reference_form: true,
                        },
                    },
                ],
            };

            assert.strictEqual(validate(missingTargetAes, missingSchema).ok, true);
            assert.strictEqual(validate(cyclicAes, cycleSchema).ok, true);
        });

        it('allows nullable typed fields and constrains null sentinel values', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'name' }] },
                    key: 'name',
                    value: { type: 'NullLiteral', value: 'none', raw: '!none', span: [1, 6] },
                    span: [1, 6],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'reason' }] },
                    key: 'reason',
                    value: { type: 'NullLiteral', value: 'notApplicable', raw: '!notApplicable', span: [8, 22] },
                    span: [8, 22],
                },
            ] as unknown as AES;

            const passing = validate(aes, {
                rules: [
                    { path: '$.name', constraints: { kind: 'StringLiteral', nullable: true, null_value: 'none' } },
                    { path: '$.reason', constraints: { kind: 'StringLiteral', nullable: true, null_value: 'notApplicable' } },
                ],
            });
            assert.strictEqual(passing.ok, true);

            const failing = validate(aes, {
                rules: [
                    { path: '$.name', constraints: { kind: 'StringLiteral', nullable: true, null_value: 'notApplicable' } },
                ],
            });
            assert.strictEqual(failing.ok, false);
            assert.ok(failing.errors.some(e => e.code === ErrorCodes.NULL_VALUE_MISMATCH));
        });

        it('allows multiple accepted null sentinel values', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'reason' }] },
                    key: 'reason',
                    value: { type: 'NullLiteral', value: 'notApplicable', raw: '!notApplicable', span: [1, 15] },
                    span: [1, 15],
                },
            ] as unknown as AES;

            const passing = validate(aes, {
                rules: [
                    { path: '$.reason', constraints: { kind: 'StringLiteral', nullable: true, null_values: ['none', 'notApplicable'] } },
                ],
            });
            assert.strictEqual(passing.ok, true);

            const failing = validate(aes, {
                rules: [
                    { path: '$.reason', constraints: { kind: 'StringLiteral', nullable: true, null_values: ['none', 'tombstone'] } },
                ],
            });
            assert.strictEqual(failing.ok, false);
            assert.ok(failing.errors.some(e => e.code === ErrorCodes.NULL_VALUE_MISMATCH));
        });

        it('allows infinity and NaN as explicit numeric widenings', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'max' }] },
                    key: 'max',
                    value: { type: 'InfinityLiteral', value: 'Infinity', raw: 'Infinity', span: [1, 9] },
                    span: [1, 9],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'sample' }] },
                    key: 'sample',
                    value: { type: 'NaNLiteral', value: 'NaN', raw: 'NaN', span: [11, 14] },
                    span: [11, 14],
                },
            ] as unknown as AES;

            const passing = validate(aes, {
                rules: [
                    { path: '$.max', constraints: { kind: 'NumberLiteral', allow_infinity: true } },
                    { path: '$.sample', constraints: { kind: 'NumberLiteral', allow_nan: true } },
                ],
            });
            assert.strictEqual(passing.ok, true);

            const failing = validate(aes, {
                rules: [
                    { path: '$.max', constraints: { kind: 'NumberLiteral' } },
                    { path: '$.sample', constraints: { kind: 'NumberLiteral' } },
                ],
            });
            assert.strictEqual(failing.ok, false);
            assert.ok(failing.errors.every(e => e.code === ErrorCodes.KIND_MISMATCH));
        });

        it('validates toggle lexical pair constraints', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'enabled' }] },
                    key: 'enabled',
                    value: { type: 'ToggleLiteral', value: 'yes', raw: 'yes', span: [1, 4] },
                    span: [1, 4],
                },
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'visible' }] },
                    key: 'visible',
                    value: { type: 'ToggleLiteral', value: 'on', raw: 'on', span: [6, 8] },
                    span: [6, 8],
                },
            ] as unknown as AES;

            const result = validate(aes, {
                rules: [
                    { path: '$.enabled', constraints: { kind: 'ToggleLiteral', toggle_pair: 'yes_no' } },
                    { path: '$.visible', constraints: { kind: 'ToggleLiteral', toggle_pair: 'yes_no' } },
                ],
            });

            assert.strictEqual(result.ok, false);
            assert.deepStrictEqual(result.errors.map(error => error.code), [ErrorCodes.TOGGLE_PAIR_MISMATCH]);
        });

        it('validates min and max children on containers', () => {
            const aes: AES = [
                {
                    path: { segments: [{ type: 'root' }, { type: 'member', key: 'app' }] },
                    key: 'app',
                    value: {
                        type: 'ObjectNode',
                        bindings: [
                            { type: 'Binding', key: 'a', structuralId: null, value: { type: 'StringLiteral', value: 'a', raw: '"a"', span: [1, 2] }, attributes: [], span: [1, 2] },
                            { type: 'Binding', key: 'b', structuralId: null, value: { type: 'StringLiteral', value: 'b', raw: '"b"', span: [3, 4] }, attributes: [], span: [3, 4] },
                        ],
                        attributes: [],
                        span: [0, 5],
                    },
                    span: [0, 5],
                },
            ] as unknown as AES;

            assert.strictEqual(validate(aes, {
                rules: [{ path: '$.app', constraints: { kind: 'ObjectNode', min_children: 1, max_children: 2 } }],
            }).ok, true);

            const result = validate(aes, {
                rules: [{ path: '$.app', constraints: { kind: 'ObjectNode', max_children: 1 } }],
            });

            assert.strictEqual(result.ok, false);
            assert.ok(result.errors.some(error => error.code === ErrorCodes.CONTAINER_CARDINALITY_MISMATCH));
        });
    });
});
