import test from 'node:test';
import assert from 'node:assert/strict';
import { generateTypes } from './index.js';
import type { SchemaV1 } from '@altopelago/aeos-core';

test('generates nested interface with required and optional fields', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: '$.name', constraints: { kind: 'StringLiteral', required: true } },
            { path: '$.age', constraints: { kind: 'NumberLiteral' } },
            { path: '$.config', constraints: { kind: 'ObjectNode', required: true } },
            { path: '$.config.port', constraints: { kind: 'NumberLiteral', required: true } },
            { path: '$.config.host', constraints: { kind: 'StringLiteral' } },
        ],
    };

    const result = generateTypes(schema, { rootName: 'ConfigDoc' });

    assert.equal(result.diagnostics.length, 0);
    assert.equal(
        result.code,
        [
            'export interface ConfigDoc {',
            '  age?: number;',
            '  config: {',
            '    host?: string;',
            '    port: number;',
            '  };',
            '  name: string;',
            '}',
            '',
        ].join('\n')
    );
});

test('supports bracket segments and datatype mapping', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: '$["api-key"]', constraints: { datatype: 'uuid' } },
        ],
    };

    const result = generateTypes(schema, {
        datatypeMap: {
            uuid: 'string & { readonly __brand: "uuid" }',
        },
    });

    assert.equal(result.diagnostics.length, 0);
    assert.match(result.code, /"api-key"\?: string & \{ readonly __brand: "uuid" \};/);
});

test('maps infinity literals to the finalized string union', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: '$.limit', constraints: { kind: 'InfinityLiteral', required: true } },
        ],
    };

    const result = generateTypes(schema, { rootName: 'LimitsDoc' });

    assert.equal(result.diagnostics.length, 0);
    assert.equal(
        result.code,
        [
            'export interface LimitsDoc {',
            "  limit: 'Infinity' | '-Infinity';",
            '}',
            '',
        ].join('\n')
    );
});

test('maps nan literals to the finalized string union', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: '$.value', constraints: { kind: 'NaNLiteral', required: true } },
        ],
    };

    const result = generateTypes(schema, { rootName: 'NaNDoc' });

    assert.equal(result.diagnostics.length, 0);
    assert.equal(
        result.code,
        [
            'export interface NaNDoc {',
            "  value: 'NaN' | '-NaN';",
            '}',
            '',
        ].join('\n')
    );
});

test('maps null literals to the finalized null-or-string union', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: '$.value', constraints: { kind: 'NullLiteral', required: true } },
        ],
    };

    const result = generateTypes(schema, { rootName: 'NullDoc' });

    assert.equal(result.diagnostics.length, 0);
    assert.equal(
        result.code,
        [
            'export interface NullDoc {',
            '  value: null | string;',
            '}',
            '',
        ].join('\n')
    );
});

test('reports invalid schema paths', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: 'name', constraints: { kind: 'StringLiteral' } },
        ],
    };

    const result = generateTypes(schema);

    assert.equal(result.diagnostics.length, 1);
    assert.equal(result.diagnostics[0]?.code, 'INVALID_SCHEMA_PATH');
    assert.equal(result.code, 'export interface AeonDocument {\n}\n');
});

test('reports pathless schema rules without concrete type output', () => {
    const schema: SchemaV1 = {
        rules: [
            { selector: '$.items.*', constraints: { kind: 'StringLiteral' } },
            { constraints: { kind: 'NumberLiteral' } },
        ],
    };

    const result = generateTypes(schema);

    assert.equal(result.diagnostics.length, 2);
    assert.equal(result.diagnostics[0]?.code, 'UNSUPPORTED_SCHEMA_SELECTOR');
    assert.equal(result.diagnostics[1]?.code, 'INVALID_SCHEMA_PATH');
    assert.equal(result.code, 'export interface AeonDocument {\n}\n');
});

test('warns on scalar/object conflict and prefers object shape', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: '$.a', constraints: { kind: 'StringLiteral' } },
            { path: '$.a.b', constraints: { kind: 'NumberLiteral' } },
        ],
    };

    const result = generateTypes(schema);

    assert.ok(result.diagnostics.some((d) => d.code === 'PATH_TYPE_CONFLICT'));
    assert.match(result.code, /a\?: \{/);
    assert.match(result.code, /b\?: number;/);
});

test('emits runtime binder helper when requested', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: '$.name', constraints: { kind: 'StringLiteral', required: true } },
        ],
    };

    const result = generateTypes(schema, {
        rootName: 'AppConfig',
        emitRuntimeBinder: true,
    });

    assert.equal(result.diagnostics.length, 0);
    assert.match(result.code, /import \{ createTypedRuntimeBinder, type TypedBinderOptions, type TypedRuntimeResult \} from "@altopelago\/aeon-runtime";/);
    assert.match(result.code, /export const AppConfigSchema: SchemaV1 = \{/);
    assert.match(result.code, /export function bindAppConfig\(options: TypedBinderOptions<AppConfig> = \{\}\): \(input: string\) => TypedRuntimeResult<AppConfig> \{/);
});

test('escapes runtime binder module specifiers', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: '$.name', constraints: { kind: 'StringLiteral' } },
        ],
    };

    const result = generateTypes(schema, {
        emitRuntimeBinder: true,
        runtimeModule: "@safe/runtime'; console.log('oops'); //",
        schemaModule: "@safe/schema'; console.log('oops'); //",
    });

    assert.equal(result.diagnostics.length, 0);
    assert.match(result.code, /from "@safe\/runtime'; console\.log\('oops'\); \/\//);
    assert.match(result.code, /from "@safe\/schema'; console\.log\('oops'\); \/\//);
    assert.doesNotMatch(result.code, /from '@safe\/runtime'; console\.log/);
});

test('falls back invalid binder identifiers with diagnostics', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: '$.name', constraints: { kind: 'StringLiteral' } },
        ],
    };

    const result = generateTypes(schema, {
        rootName: 'ConfigDoc',
        emitRuntimeBinder: true,
        schemaConstName: 'schema-name',
        binderName: 'bind-config',
    });

    assert.ok(result.diagnostics.some((d) => d.code === 'INVALID_SCHEMA_CONST_NAME'));
    assert.ok(result.diagnostics.some((d) => d.code === 'INVALID_BINDER_NAME'));
    assert.match(result.code, /export const ConfigDocSchema: SchemaV1 = \{/);
    assert.match(result.code, /export function bindConfigDoc\(/);
});

test('shared alternative trees are evaluated once and oversized unions fail before binder rendering', () => {
    let constraints: SchemaV1['rules'][number]['constraints'] = { kind: 'ProseLiteral' };
    for (let level = 0; level < 12; level++) constraints = { any_of: [constraints, constraints] };
    const schema = () => ({ rules: [{ path: '$.text', constraints }] });
    assert.match(generateTypes(schema()).code, /text\?: string/);
    for (let level = 0; level < 6; level++) constraints = { any_of: [constraints, constraints] };
    const result = generateTypes(schema(), { emitRuntimeBinder: true });
    assert.equal(result.code, '');
    assert.equal(result.diagnostics[0]?.code, 'TYPEGEN_ALTERNATIVE_LIMIT');
});

test('maps independent numeric and container predicates without requiring kind', () => {
    const result = generateTypes({ rules: [
        { path: '$.n', constraints: { integral: false } },
        { path: '$.m', constraints: { any_of: [{ number_form: 'decimal' }, { kind: 'StringLiteral' }] } },
        { path: '$.xs', constraints: { container_kind: 'list' } },
    ] });
    assert.deepEqual(result.diagnostics, []);
    assert.ok(result.code.includes('n?: number;'));
    assert.ok(result.code.includes('m?: number | string;'));
    assert.ok(result.code.includes('xs?: unknown[];'));
});
