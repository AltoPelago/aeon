import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { getConfiguredDiagnostics } from './validation.js';

function writeFile(dir: string, name: string, contents: string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, contents, 'utf-8');
    return file;
}

function sha256(file: string): string {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

test('reports unknown schema contract ids from trusted registry', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeon-lsp-validation-'));
    const registryPath = writeFile(dir, 'registry.json', JSON.stringify({ contracts: [] }, null, 2));

    const diagnostics = getConfiguredDiagnostics('app = { name = "demo" }\n', null, {
        contractRegistry: registryPath,
        schema: 'aeon.missing.schema.v1',
    });

    assert.ok(diagnostics.some((diag) => diag.code === 'CONTRACT_UNKNOWN_SCHEMA_ID'));
});

test('reports contract hash mismatches fail-closed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeon-lsp-validation-'));
    const schemaPath = writeFile(dir, 'schema.json', JSON.stringify({
        schema_id: 'aeon.demo.schema.v1',
        schema_version: '1.0.0',
        rules: [],
    }, null, 2));
    const registryPath = writeFile(dir, 'registry.json', JSON.stringify({
        contracts: [{
            id: 'aeon.demo.schema.v1',
            kind: 'schema',
            version: '1.0.0',
            path: './schema.json',
            sha256: '0'.repeat(64),
            status: 'active',
        }],
    }, null, 2));

    const diagnostics = getConfiguredDiagnostics('app = { name = "demo" }\n', null, {
        contractRegistry: registryPath,
        schema: 'aeon.demo.schema.v1',
    });

    assert.ok(fs.existsSync(schemaPath));
    assert.ok(diagnostics.some((diag) => diag.code === 'CONTRACT_ARTIFACT_HASH_MISMATCH'));
});

test('validates against a trusted registry schema and surfaces schema errors', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeon-lsp-validation-'));
    const schemaPath = writeFile(dir, 'schema.json', JSON.stringify({
        schema_id: 'aeon.demo.schema.v1',
        schema_version: '1.0.0',
        rules: [
            { path: '$.app.name', constraints: { kind: 'StringLiteral', required: true } },
            { path: '$.app.port', constraints: { kind: 'NumberLiteral', required: true } },
        ],
    }, null, 2));
    const registryPath = writeFile(dir, 'registry.json', JSON.stringify({
        contracts: [{
            id: 'aeon.demo.schema.v1',
            kind: 'schema',
            version: '1.0.0',
            path: './schema.json',
            sha256: sha256(schemaPath),
            status: 'active',
        }],
    }, null, 2));

    const diagnostics = getConfiguredDiagnostics('app = { name = "demo" }\n', null, {
        contractRegistry: registryPath,
        schema: 'aeon.demo.schema.v1',
    });

    assert.ok(diagnostics.some((diag) => diag.code === 'missing_required_field'));
});

test('validates required fields per parent in trusted native aeos schemas', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeon-lsp-validation-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const schemaPath = writeFile(dir, 'schema.aeos', [
        'aeos:schema = {',
        '  id:string = "aeon.demo.schema.v1"',
        '  version:string = "1"',
        '  rules:list<object> = [',
        '    {',
        '      selector:sansa = $.apps.*.port',
        '      constraints:object = {',
        '        kind:string = "NumberLiteral"',
        '        integral:boolean = true',
        '        attributes = { min_value = { integral = true } }',
        '        max_value:number = 18446744073709551615',
        '        required:boolean = true',
        '      }',
        '    }',
        '  ]',
        '}',
        '',
    ].join('\n'));
    const registryPath = writeFile(dir, 'registry.json', JSON.stringify({
        contracts: [{
            id: 'aeon.demo.schema.v1',
            kind: 'schema',
            version: '1.0.0',
            path: './schema.aeos',
            sha256: sha256(schemaPath),
            status: 'active',
        }],
    }, null, 2));

    const config = {contractRegistry: registryPath, schema: 'aeon.demo.schema.v1'};
    assert.deepEqual(getConfiguredDiagnostics('apps = [{ port = 443 }, { port = 8443 }]\n', null, config), []);

    const diagnostics = getConfiguredDiagnostics('apps = [{ port = 443 }, { name = "demo" }]\n', null, config);
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]!.code, 'missing_required_field');
    assert.equal(diagnostics[0]!.message, 'Missing required field: $.apps[1].port');
    assert.deepEqual(getConfiguredDiagnostics('apps = [{ port@{min_value=0.5} = 443 }]', null, config).map(d => d.code),
        ['numeric_form_violation']);
    assert.deepEqual(getConfiguredDiagnostics('apps = [{ port = 4.43e2 }]', null, config), []);
    assert.deepEqual(getConfiguredDiagnostics('apps = [{ port = 4.43 }]', null, config).map(d => d.code),
        ['numeric_form_violation']);
});

test('accepts datatype_rules in schema contracts and enforces gp-style numeric semantics', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeon-lsp-validation-'));
    const schemaPath = writeFile(dir, 'schema.json', JSON.stringify({
        schema_id: 'aeon.demo.schema.v1',
        schema_version: '1.0.0',
        rules: [],
        datatype_rules: {
            uint: { kind: 'NumberLiteral', integral: true, sign: 'unsigned' },
        },
    }, null, 2));
    const registryPath = writeFile(dir, 'registry.json', JSON.stringify({
        contracts: [{
            id: 'aeon.demo.schema.v1',
            kind: 'schema',
            version: '1.0.0',
            path: './schema.json',
            sha256: sha256(schemaPath),
            status: 'active',
        }],
    }, null, 2));

    const diagnostics = getConfiguredDiagnostics('value:uint = -1\n', null, {
        contractRegistry: registryPath,
        schema: 'aeon.demo.schema.v1',
    });

    assert.ok(diagnostics.some((diag) => diag.code === 'numeric_form_violation'));
});

test('accepts closed-world schema contracts and rejects unexpected bindings', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeon-lsp-validation-'));
    const schemaPath = writeFile(dir, 'schema.json', JSON.stringify({
        schema_id: 'aeon.demo.schema.v1',
        schema_version: '1.0.0',
        world: 'closed',
        rules: [
            { path: '$.app', constraints: { kind: 'ObjectNode' } },
            { path: '$.app.name', constraints: { kind: 'StringLiteral', required: true } },
        ],
    }, null, 2));
    const registryPath = writeFile(dir, 'registry.json', JSON.stringify({
        contracts: [{
            id: 'aeon.demo.schema.v1',
            kind: 'schema',
            version: '1.0.0',
            path: './schema.json',
            sha256: sha256(schemaPath),
            status: 'active',
        }],
    }, null, 2));

    const diagnostics = getConfiguredDiagnostics('app = { name = "demo", port = 8080 }\n', null, {
        contractRegistry: registryPath,
        schema: 'aeon.demo.schema.v1',
    });

    assert.ok(diagnostics.some((diag) => diag.code === 'unexpected_binding'));
});

test('warns when configured schema overrides a declared header schema', () => {
    const diagnostics = getConfiguredDiagnostics(
        'aeon:header = {\n  schema = "aeon.declared.schema.v1"\n}\napp = { name = "demo" }\n',
        null,
        {
            schema: 'aeon.applied.schema.v1',
        },
    );

    assert.ok(diagnostics.some((diag) => diag.code === 'DECLARED_SCHEMA_OVERRIDDEN'));
});

test('reads declared schema after structured schema context maps', () => {
    const diagnostics = getConfiguredDiagnostics(
        [
            'aeon:header = {',
            '  schemas = {',
            '    authoring = "aeon.authoring.schema.v1"',
            '  }',
            '  schema = "aeon.declared.schema.v1"',
            '}',
            'app = { name = "demo" }',
        ].join('\n'),
        null,
        {
            schema: 'aeon.applied.schema.v1',
        },
    );

    assert.ok(diagnostics.some((diag) => diag.code === 'DECLARED_SCHEMA_OVERRIDDEN'));
});

test('warns when configured profile overrides a declared header profile', () => {
    const diagnostics = getConfiguredDiagnostics(
        'aeon:header = {\n  profile = "aeon.declared.profile.v1"\n}\napp = { name = "demo" }\n',
        null,
        {
            profile: 'aeon.applied.profile.v1',
        },
    );

    assert.ok(diagnostics.some((diag) => diag.code === 'DECLARED_PROFILE_OVERRIDDEN'));
});

test('trusted schema identity selectors retain source diagnostic targets and path-field rejection', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeon-lsp-identity-schema-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const source = 'items = [ \\item1\\ = { name\\name1\\ = "Widget" } ]\n';
    const selector = '$.items.\\item1\\.\\name1\\';
    const schemaPath = writeFile(dir, 'identity.json', '{}');
    const registryPath = path.join(dir, 'registry.json');
    const check = (field: 'selector' | 'path', kind: string) => {
        const constraints = field === 'selector' ? {kind, find_at_least: 1} : {kind, required: true};
        fs.writeFileSync(schemaPath, JSON.stringify({schema_id: 'identity', schema_version: '1',
            rules: [{[field]: selector, constraints}]}));
        fs.writeFileSync(registryPath, JSON.stringify({contracts: [{id: 'identity', kind: 'schema', version: '1',
            path: './identity.json', sha256: sha256(schemaPath), status: 'active'}]}));
        return getConfiguredDiagnostics(source, null, {contractRegistry: registryPath, schema: 'identity'});
    };
    assert.deepEqual(check('selector', 'StringLiteral'), []);
    const failed = check('selector', 'NumberLiteral');
    assert.equal(failed.length, 1);
    assert.equal(failed[0]!.code, 'kind_mismatch');
    assert.equal(source.slice(failed[0]!.range.start.character, failed[0]!.range.end.character), 'name\\name1\\ = "Widget"');
    assert.equal(failed[0]!.range.start.line, 0);
    assert.ok(failed[0]!.range.start.character > 10);
    assert.ok(check('path', 'StringLiteral').some(diag => /Child identity/.test(String(diag.message))));
});

test('revised headers describe contracts and cannot open files or switch editor policy', () => {
    const source = ':schema="./unconfigured.aeos"\n:profile="unconfigured"\nbody=>`  text`';
    assert.deepEqual(getConfiguredDiagnostics(source, null, { target: 'header-prose' }), []);
    const diagnostics = getConfiguredDiagnostics(source, null, { target: 'header-prose', profile: 'core' });
    assert.deepEqual(diagnostics.map(d => d.code), ['DECLARED_PROFILE_OVERRIDDEN']);
});
