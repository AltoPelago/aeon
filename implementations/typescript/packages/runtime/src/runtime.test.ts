import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { compileToTelex, loadAeonicLimits } from '@altopelago/aeon-core';
import { createProfile, loadProfileContract } from '@altopelago/aeon-profiles';
import { createTypedRuntimeBinder, runFilmRuntime, runRuntime, runTelexRuntime, runTypedRuntime } from './index.js';
import type { SchemaV1 } from '@altopelago/aeos-core';

const FILM_SCALAR = Uint8Array.from(
    '4f5f5fff010012000109242e6d6573736167650568656c6c6f'.match(/../gu) ?? [],
    (pair) => Number.parseInt(pair, 16),
);

test('runs Film -> portable AES -> schema -> JSON materialization', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: '$.message', constraints: { kind: 'StringLiteral', required: true } },
        ],
    };
    const result = runFilmRuntime(FILM_SCALAR, { schema });

    assert.equal(result.meta.errors.length, 0);
    assert.equal(result.meta.film?.valid, true);
    assert.deepEqual(result.aes, [
        { path: '$.message', kind: 'StringLiteral', value: 'hello' },
    ]);
    assert.deepEqual(result.document, { message: 'hello' });
});

test('Film runtime fails before schema and finalization on invalid Film', () => {
    const result = runFilmRuntime(Uint8Array.from([0x00]));

    assert.equal(result.document, undefined);
    assert.equal(result.aes.length, 0);
    assert.ok(result.meta.errors.some((diagnostic) => (
        diagnostic.phase === 5 && diagnostic.code === 'FILM_TRUNCATED'
    )));
});

test('keeps Film byte policy separate from shared AES limits', () => {
    const policySource = fs.readFileSync(
        new URL('../../../../../test-fixtures/altopelago.aeonic-limits.v1.aeon', import.meta.url),
        'utf8',
    ).replace('max_input_bytes = 67108864', 'max_input_bytes = 1');
    const loaded = loadAeonicLimits(policySource);
    assert.ok(loaded.limits);

    const accepted = runFilmRuntime(FILM_SCALAR, { aeonicLimits: loaded.limits });
    assert.equal(accepted.meta.errors.length, 0);
    assert.equal(accepted.meta.effectiveAesLimits?.aes.maxEvents, 100_000);
    assert.equal('maxInputBytes' in (accepted.meta.effectiveAesLimits?.aes ?? {}), false);

    const rejected = runFilmRuntime(FILM_SCALAR, {
        aeonicLimits: loaded.limits,
        filmLimits: { maxInputBytes: FILM_SCALAR.byteLength - 1 },
    });
    assert.ok(rejected.meta.errors.some(({ code }) => code === 'FILM_LIMIT_EXCEEDED'));
});

test('runs compile -> schema -> resolve -> finalize in strict mode', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: '$.copy', constraints: { kind: 'CloneReference' } },
        ],
    };

    const result = runRuntime('name = "AEON"\ncopy = ~name', {
        schema,
        mode: 'strict',
        output: 'json',
    });

    assert.equal(result.meta.errors.length, 0);
    assert.equal((result.document as Record<string, unknown>).name, 'AEON');
    assert.equal((result.document as Record<string, unknown>).copy, 'AEON');
});

test('runs loaded profile defaults, caller overrides, and alias checks through runtime entry points', () => {
    const contract = `
profile_id = "test.runtime.loaded.v1"
profile_version = "1.0.0"
core_id = "aeon.core.v1"
mode_default = "strict"
datatype_policy_default = "allow_custom"
datatype_semantics = {
    separator = { literal_family = "SeparatorLiteral", clarifiers = "separator_chars", alias_of = "sep" }
}
generic_admission = {
    reserved_datatypes = ["list"]
    custom_labels = true
    custom_value_kinds = ["ListNode", "TupleLiteral"]
    node_head_datatypes = ["node"]
    binding_node_reserved_arguments = ["node"]
}
collections = {}
containers = {}
capabilities = { references = true, clones = true }
`;
    const profile = createProfile(loadProfileContract(contract));
    const reservedOnly = createProfile(loadProfileContract(contract.replace('allow_custom', 'reserved_only')));
    const untyped = ':mode = |transport|\na = 3';
    const invalid = runRuntime(untyped, { profile });
    assert.deepEqual(invalid.meta.errors.map(({ code, phase }) => ({ code, phase })),
        [{ code: 'UNTYPED_VALUE_IN_STRICT_MODE', phase: 5 }]);
    assert.equal(invalid.document, undefined);

    const allowed = runTypedRuntime(untyped, {
        profile, effectiveMode: 'transport', includeAnnotations: true, schema: { rules: [] },
    });
    assert.deepEqual(allowed.meta.errors, []);
    assert.deepEqual(allowed.document, { a: 3 });

    const custom = 'a:Box<n> = [1]';
    assert.deepEqual(runRuntime(custom, { profile, includeAnnotations: true }).document, { a: [1] });
    assert.equal(runRuntime(custom, { profile: reservedOnly }).meta.errors[0]?.code, 'CUSTOM_DATATYPE_NOT_ALLOWED');
    assert.deepEqual(runRuntime(custom, { profile: reservedOnly, preset: 'rich' }).document, { a: [1] });
    const inferred = createProfile(loadProfileContract(contract.replace('datatype_policy_default = "allow_custom"\n', '')));
    assert.deepEqual(runRuntime(custom, { profile: inferred, effectiveMode: 'custom' }).document, { a: [1] });
    assert.equal(runRuntime(custom, { profile: inferred }).meta.errors[0]?.code, 'CUSTOM_DATATYPE_NOT_ALLOWED');

    const wrongLiteral = runRuntime('a:separator["."] = "a.b"', { profile, output: 'map' });
    assert.deepEqual(wrongLiteral.meta.errors.map(({ code, phase }) => ({ code, phase })),
        [{ code: 'DATATYPE_LITERAL_MISMATCH', phase: 5 }]);
    assert.equal(wrongLiteral.document, undefined);
    const correctLiteral = runRuntime('a:separator["."] = ^a.b', { profile, output: 'map' });
    assert.deepEqual(correctLiteral.meta.errors, []);
    assert.equal(correctLiteral.aes[0]?.value.type, 'SeparatorLiteral');

    const pairProfile = createProfile(loadProfileContract(contract.replace('clarifiers = "separator_chars"', 'clarifiers = "pair"')
        + 'clarifier_rules = { pair = { value_kind = "string", min_count = 2, max_count = 2 } }\n'));
    const pair = 'a:separator[".", ":"] = ^a.b:c';
    const withAnnotations = { profile: pairProfile, output: 'map', includeAnnotations: true } as const;
    assert.deepEqual(runRuntime(pair, withAnnotations).meta.errors, []);
    assert.equal(runRuntime(pair, { ...withAnnotations, maxClarifierValues: 1 }).meta.errors[0]?.code, 'CLARIFIER_VALUES_EXCEEDED');
});

for (const mode of ['strict', 'loose'] as const) {
    for (const [source, expected] of [
        ['x@{y=0}=1\nz=~x.@.y', 0],
        ['x@{y={leaf=2}}=1\nz=~x.@.y.leaf', 2],
        ['x@{y=[3,4]}=1\nz=~x.@.y[1]', 4],
        ['x@{a=5,b=~x.@.a}=1\nz=~x.@.b', 5],
        ['x@{y@{leaf=6}=0}=1\nz=~x.@.y.@.leaf', 6],
    ] as const) {
        test(`runtime resolves attribute target without spurious diagnostics (${mode}: ${source})`, () => {
            const result = runRuntime(source, { mode, output: 'json', maxAttributeDepth: 2 });
            assert.deepEqual(result.meta.errors, []);
            assert.deepEqual(result.meta.warnings, []);
            assert.equal((result.document as Record<string, unknown>).z, expected);
            const value = result.aes.find(event => event.key === 'z')?.value;
            assert.equal(value?.type, 'NumberLiteral');
        });
    }

    test(`runtime still rejects genuinely missing attribute targets (${mode})`, () => {
        const result = runRuntime('x=1\nz=~x.@.missing', { mode, output: 'json' });
        assert.ok([...result.meta.errors, ...result.meta.warnings].some(diagnostic =>
            diagnostic.code === 'MISSING_REFERENCE_TARGET' || diagnostic.code === 'RESOLVE_MISSING_TARGET'));
        if (mode === 'strict') assert.equal(result.document, undefined);
    });
}

test('runs Telex -> portable AES -> schema -> JSON materialization', () => {
    const wire = compileToTelex('name = "AEON"\nvalues = [2, 3]\ncopy = ~values', { compile: { target: 'legacy' } }).telex;
    assert.ok(wire);
    const schema: SchemaV1 = {
        rules: [
            { path: '$.name', constraints: { kind: 'StringLiteral', required: true } },
            { path: '$.values', constraints: { kind: 'ListNode', required: true } },
        ],
    };

    const result = runTelexRuntime(wire, { schema });

    assert.equal(result.meta.errors.length, 0);
    assert.equal(result.meta.telex?.valid, true);
    assert.deepEqual(result.document, {
        name: 'AEON',
        values: [2, 3],
        copy: [2, 3],
    });
});

test('selects the common limits document for the Telex runtime path', () => {
    const policy = fs.readFileSync(
        new URL('../../../../../test-fixtures/altopelago.aeonic-limits.v1.aeon', import.meta.url),
        'utf8',
    );
    const loaded = loadAeonicLimits(policy);
    assert.ok(loaded.limits);
    const result = runTelexRuntime(
        'telex.aes=1\n\npath=$.answer\nkind=StringLiteral\nvalue=x\n',
        { aeonicLimits: loaded.limits, maxStringCodepoints: 2 },
    );

    assert.equal(result.meta.errors.length, 0);
    assert.equal(result.meta.effectiveLimits?.limitsId, 'altopelago.aeonic-limits.v1');
    assert.equal(result.meta.effectiveLimits?.telex.maxStringCodepoints, 2);
    assert.equal(result.meta.effectiveLimits?.overridesApplied, true);
});

test('Telex runtime fails before schema and finalization when AES is incomplete', () => {
    const result = runTelexRuntime('telex.aes=1\n\npath=$.nested.answer\nkind=NumberLiteral\nvalue=42\n');

    assert.equal(result.document, undefined);
    assert.ok(result.meta.errors.some((diagnostic) => diagnostic.phase === 5 && diagnostic.code === 'AES_MISSING_PARENT'));
});

test('strict mode stops after schema errors', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: '$.missing', constraints: { required: true } },
        ],
    };

    const result = runRuntime('name = "AEON"', {
        schema,
        mode: 'strict',
    });

    assert.ok(result.aes.length > 0);
    assert.equal(result.document, undefined);
    assert.ok(result.meta.errors.some((diag) => diag.phase === 6));
});

test('runtime rejects inputs that exceed maxInputBytes', () => {
    const result = runRuntime('name = "AEON"', {
        mode: 'strict',
        maxInputBytes: 4,
    });

    assert.equal(result.aes.length, 0);
    assert.equal(result.document, undefined);
    assert.ok(result.meta.errors.some((diag) => diag.code === 'INPUT_SIZE_EXCEEDED' && diag.phase === 5));
});

test('runtime forwards clone reference depth limits to resolution', () => {
    const result = runRuntime('a = "AEON"\nb = ~a\nc = ~b', {
        mode: 'strict',
        output: 'json',
        maxReferenceDepth: 0,
    });

    assert.ok(result.meta.errors.some((diag) => diag.code === 'RESOLVE_REFERENCE_DEPTH_EXCEEDED' && diag.phase === 7));
    assert.equal(result.document, undefined);
});

test('runtime enforces transitive depth even after resolving earlier events', () => {
    const source = 'a=1\nb=~a\nc=~b\nd=~c';
    const failed = runRuntime(source, { output: 'json', maxReferenceDepth: 2 });
    assert.equal(failed.document, undefined);
    assert.ok(failed.meta.errors.some(diag => diag.phase === 7 && diag.code === 'RESOLVE_REFERENCE_DEPTH_EXCEEDED'));
    const accepted = runRuntime(source, { output: 'json', maxReferenceDepth: 3 });
    assert.deepEqual(accepted.meta.errors, []);
    assert.equal(accepted.aes.at(-1)?.value.type, 'NumberLiteral');
});

test('a projected map requires a valid source even in loose mode', () => {
    const result = runRuntime('a={b=1}\nbad:number="invalid"', {
        output: 'map', mode: 'loose', materialization: 'projected', includePaths: ['$.a.b'],
    });
    assert.equal(result.meta.errors[0]?.code, 'DATATYPE_LITERAL_MISMATCH');
    assert.equal(result.document, undefined);
});

test('maps preserve symbolic references to omitted targets without reserving clone weight', () => {
    const source = 'base={n=1}\ncopy=~base\npointer=~>base';
    const result = runRuntime(source, {
        output: 'map', materialization: 'projected',
        includePaths: ['$.copy', '$.pointer'], maxMaterializedWeight: 0,
    });
    assert.deepEqual(result.meta.errors, []);
    assert.ok(result.document && 'entries' in result.document);
    const { entries } = result.document;
    assert.ok(entries instanceof Map);
    assert.deepEqual([...entries.keys()], ['$.copy', '$.pointer']);
    assert.equal(entries.get('$.copy').value.type, 'CloneReference');
    assert.equal(entries.get('$.pointer').value.type, 'PointerReference');
});

test('runtime reserves JSON clone weight at the receiving path before expansion', () => {
    for (const output of ['json', 'linked-json'] as const) {
        const source = 'a=1\nb=[~a,~a]\nc=[~b,~b]';
        const failed = runRuntime(source, { output, maxMaterializedWeight: 7 });
        assert.deepEqual(failed.meta.errors.map(e => [e.phase, e.code, e.path]), [
            [8, 'FINALIZE_REFERENCE_BUDGET_EXCEEDED', '$.c[1]'],
        ]);
        assert.deepEqual(failed.document, { a: 1, b: [1, 1], c: [[1, 1], '~b'] });
        assert.deepEqual(runRuntime(source, { output, maxMaterializedWeight: 8 }).meta.errors, []);
        const projected = runRuntime(source, { output, maxMaterializedWeight: 2,
            materialization: 'projected', includePaths: ['$.c[1][0]'] });
        assert.deepEqual(projected.meta.errors, []);
        assert.deepEqual(projected.document, { c: [[1]] });
    }
});

test('loose mode continues after schema errors', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: '$.missing', constraints: { required: true } },
        ],
    };

    const result = runRuntime('name = "AEON"', {
        schema,
        mode: 'loose',
        output: 'json',
    });

    assert.ok(result.meta.errors.some((diag) => diag.phase === 6));
    assert.ok(result.document);
    assert.equal((result.document as Record<string, unknown>).name, 'AEON');
});

test('runtime supports linked-json pointer aliases as live getters and setters', () => {
    const result = runRuntime('a = 2\nb = ~>a', {
        mode: 'strict',
        output: 'linked-json',
    });

    assert.equal(result.meta.errors.length, 0);
    const document = result.document as Record<string, unknown>;
    assert.equal(document.a, 2);
    assert.equal(document.b, 2);

    document.a = 5;
    assert.equal(document.b, 5);

    document.b = 9;
    assert.equal(document.a, 9);
});

test('skips in-profile processors to preserve phase ordering', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: '$.copy', constraints: { kind: 'CloneReference' } },
        ],
    };

    const result = runRuntime('name = "AEON"\ncopy = ~name', {
        profile: 'json',
        schema,
        mode: 'strict',
        output: 'json',
    });

    assert.equal(result.meta.errors.length, 0);
    assert.ok(result.meta.warnings.some((diag) => diag.code === 'PROFILE_PROCESSORS_SKIPPED'));
    assert.equal((result.document as Record<string, unknown>).copy, 'AEON');
});

test('typed runtime returns typed document', () => {
    interface AppConfig {
        name: string;
        port: number;
    }

    const schema: SchemaV1 = {
        rules: [
            { path: '$.name', constraints: { kind: 'StringLiteral', required: true } },
            { path: '$.port', constraints: { kind: 'NumberLiteral', required: true } },
        ],
    };

    const result = runTypedRuntime<AppConfig>('name = "AEON"\nport = 8080', { schema });

    assert.equal(result.meta.errors.length, 0);
    assert.equal(result.document?.name, 'AEON');
    assert.equal(result.document?.port, 8080);
});

test('typed runtime guard fails closed in strict mode', () => {
    interface EnabledDoc {
        enabled: true;
    }

    const schema: SchemaV1 = {
        rules: [
            { path: '$.enabled', constraints: { kind: 'BooleanLiteral', required: true } },
        ],
    };

    const result = runTypedRuntime<EnabledDoc>('enabled = false', {
        schema,
        mode: 'strict',
        guard(value: unknown): value is EnabledDoc {
            if (!value || typeof value !== 'object') return false;
            return (value as { enabled?: unknown }).enabled === true;
        },
    });

    assert.equal(result.document, undefined);
    assert.ok(result.meta.errors.some((d) => d.code === 'TYPE_GUARD_FAILED' && d.phase === 8));
});

test('typed runtime guard warns in loose mode and keeps output', () => {
    interface EnabledDoc {
        enabled: true;
    }

    const schema: SchemaV1 = {
        rules: [
            { path: '$.enabled', constraints: { kind: 'BooleanLiteral', required: true } },
        ],
    };

    const result = runTypedRuntime<EnabledDoc>('enabled = false', {
        schema,
        mode: 'loose',
        guard(value: unknown): value is EnabledDoc {
            if (!value || typeof value !== 'object') return false;
            return (value as { enabled?: unknown }).enabled === true;
        },
    });

    assert.equal((result.document as { enabled: boolean }).enabled, false);
    assert.ok(result.meta.warnings.some((d) => d.code === 'TYPE_GUARD_FAILED' && d.phase === 8));
});

test('typed runtime binder reuses schema', () => {
    interface NameDoc {
        name: string;
    }

    const schema: SchemaV1 = {
        rules: [
            { path: '$.name', constraints: { kind: 'StringLiteral', required: true } },
        ],
    };

    const bind = createTypedRuntimeBinder<NameDoc>(schema);
    const result = bind('name = "AEON"');

    assert.equal(result.meta.errors.length, 0);
    assert.equal(result.document?.name, 'AEON');
});

test('runtime supports projected materialization without rejecting extra fields', () => {
    const schema: SchemaV1 = {
        rules: [
            { path: '$.app.name', constraints: { kind: 'StringLiteral', required: true } },
            { path: '$.app.port', constraints: { kind: 'NumberLiteral', required: true } },
        ],
    };

    const result = runRuntime('app = { name = "AEON", port = 8080, debug = true }', {
        schema,
        mode: 'strict',
        output: 'json',
        materialization: 'projected',
        includePaths: ['$.app.name', '$.app.port'],
    });

    assert.equal(result.meta.errors.length, 0);
    assert.deepEqual(result.document, {
        app: {
            name: 'AEON',
            port: 8080,
        },
    });
});

test('runtime rejects extra fields when schema world is closed', () => {
    const schema: SchemaV1 = {
        world: 'closed',
        rules: [
            { path: '$.app.name', constraints: { kind: 'StringLiteral', required: true } },
        ],
    };

    const result = runRuntime('app = { name = "AEON", debug = true }', {
        schema,
        mode: 'strict',
        output: 'json',
    });

    assert.ok(result.meta.errors.some((diag) => diag.code === 'unexpected_binding' && diag.phase === 6));
    assert.equal(result.document, undefined);
});

test('runtime optionally includes annotation stream records', () => {
    const result = runRuntime('//# docs\na = 1 //? required', {
        mode: 'strict',
        output: 'json',
        includeAnnotations: true,
    });

    assert.equal(result.meta.errors.length, 0);
    assert.ok(Array.isArray(result.annotations));
    assert.deepEqual(result.annotations?.map((entry) => entry.kind), ['doc', 'hint']);
});

test('runtime maps maxSeparatorDepth to maxClarifierValues and allows override', () => {
    const strictFail = runRuntime('a:grid["|", ">"] = ^1|2>3', {
        mode: 'strict',
        output: 'json',
    });

    assert.ok(strictFail.meta.errors.some((diag) => diag.code === 'CLARIFIER_VALUES_EXCEEDED'));
    assert.equal(strictFail.document, undefined);

    const strictPass = runRuntime('a:grid["|", ">"] = ^1|2>3', {
        mode: 'strict',
        output: 'json',
        maxSeparatorDepth: 8,
    });

    assert.equal(strictPass.meta.errors.length, 0);
    assert.equal((strictPass.document as Record<string, unknown>).a, '1|2>3');
});

test('runtime forwards trailing separator delimiter policy into schema validation', () => {
    const schema: SchemaV1 = { rules: [] };
    const input = 'line:sep["|"] = ^0|0|0|';

    const warned = runRuntime(input, {
        schema,
        mode: 'strict',
        output: 'json',
        maxSeparatorDepth: 8,
        trailingSeparatorDelimiterPolicy: 'warn',
    });
    assert.equal(warned.meta.errors.length, 0);
    assert.ok(warned.meta.warnings.some((diag) => diag.code === 'trailing_separator_delimiter' && diag.phase === 6));
    assert.ok(warned.document);

    const errored = runRuntime(input, {
        schema,
        mode: 'strict',
        output: 'json',
        maxSeparatorDepth: 8,
        trailingSeparatorDelimiterPolicy: 'error',
    });
    assert.ok(errored.meta.errors.some((diag) => diag.code === 'trailing_separator_delimiter' && diag.phase === 6));
    assert.equal(errored.document, undefined);
});

test('legacy runtime supports historical header and full finalization scopes', () => {
    const input = 'aeon:mode = "strict"\naeon:profile = "aeon.gp.profile.v1"\nname:string = "AEON"';

    const headerOnly = runRuntime(input, {
        target: 'legacy',
        mode: 'strict',
        output: 'json',
        scope: 'header',
    });
    assert.deepEqual(headerOnly.document, {
        mode: 'strict',
        profile: 'aeon.gp.profile.v1',
    });

    const full = runRuntime(input, {
        target: 'legacy',
        mode: 'strict',
        output: 'json',
        scope: 'full',
    });
    assert.deepEqual(full.document, {
        header: {
            mode: 'strict',
            profile: 'aeon.gp.profile.v1',
        },
        payload: {
            name: 'AEON',
        },
    });
});

test('runtime enforces datatypePolicy for an externally selected strict mode', () => {
    const input = 'stroke:myColor = #ff00ff';

    const rejected = runRuntime(input, {
        effectiveMode: 'strict',
        mode: 'strict',
        output: 'json',
    });
    assert.ok(rejected.meta.errors.some((diag) => diag.code === 'CUSTOM_DATATYPE_NOT_ALLOWED'));
    assert.equal(rejected.document, undefined);

    const allowed = runRuntime(input, {
        effectiveMode: 'strict',
        mode: 'strict',
        datatypePolicy: 'allow_custom',
        output: 'json',
    });
    assert.equal(allowed.meta.errors.length, 0);
    assert.equal((allowed.document as Record<string, unknown>).stroke, 'ff00ff');
});

test('runtime preset rich enables allow_custom datatype policy', () => {
    const input = ':mode = |custom|\nstroke:myColor = #ff00ff';

    const result = runRuntime(input, {
        mode: 'strict',
        preset: 'rich',
        output: 'json',
    });

    assert.equal(result.meta.errors.length, 0);
    assert.equal((result.document as Record<string, unknown>).stroke, 'ff00ff');
});

test('linked JSON registers pointers produced by admitted clones at their actual destinations', () => {
    const source = 'a=1,b=~>a,c=~b';
    for (const options of [{ maxMaterializedWeight: 1 }, { materialization: 'projected' as const, includePaths: ['$'] }]) {
        const result = runRuntime(source, { output: 'linked-json', target: 'header-prose', ...options });
        assert.deepEqual(result.meta.errors, []);
        const doc = result.document as Record<string, unknown>;
        doc.c = 77;
        assert.deepEqual(doc, { a: 77, b: 77, c: 77 });
    }
    const omitted = runRuntime(source, { output: 'linked-json', target: 'header-prose',
        materialization: 'projected', includePaths: ['$.c'] });
    assert.deepEqual(omitted.meta.errors.map(e => [e.code, e.path]), [['POINTER_TARGET_NOT_MATERIALIZED', '$.c']]);
});

test('runtime and typed binders default to separate header and payload planes', () => {
    const input = '//# header\n:title = "Header"\n//# body\ntitle = >`  Title`';
    const schema: SchemaV1 = { rules: [{ path: '$.title', constraints: { kind: 'ProseLiteral', required: true } }] };
    const options = { scope: 'full', includeAnnotations: true, schema } as const;
    const result = runRuntime(input, options);
    assert.deepEqual(result, runRuntime(input, { ...options, target: 'header-prose' }));
    assert.deepEqual(result.meta.errors, []);
    assert.deepEqual(result.document, { header: { title: 'Header' }, payload: { title: 'Title' } });
    assert.deepEqual(result.annotations?.map(record => record.target), [
        { kind: 'path', path: '$.<"aeon">.title' },
        { kind: 'path', path: '$.title' },
    ]);
    assert.deepEqual(runTypedRuntime(input, options).document, result.document);
    assert.deepEqual(createTypedRuntimeBinder(schema)(input).document, { title: 'Title' });
});

test('default runtime stops before schema and projection on invalid revised source', () => {
    for (const [source, code] of [
        [':mode = |strict|\nx = 1', 'UNTYPED_VALUE_IN_STRICT_MODE'],
        ['x = >`  oops', 'UNTERMINATED_STRING'],
    ] as const) {
        const options = { mode: 'loose', effectiveMode: 'transport', schema: { rules: [] } } as const;
        const result = runRuntime(source, options);
        assert.deepEqual(result, runRuntime(source, { ...options, target: 'header-prose' }));
        assert.deepEqual(result.meta.errors.map(error => [error.phase, error.code]), [[5, code]]);
        assert.equal(result.meta.schema, undefined);
        assert.equal(result.document, undefined);
        assert.deepEqual(result.aes, []);
    }
});

test('historical metadata needs explicit selection even when revised parsing succeeds', () => {
    const source = 'aeon:mode = "transport"\na = 3';
    assert.deepEqual(runRuntime(source, { scope: 'full' }).document,
        { header: {}, payload: { aeon: 'transport', a: 3 } });
    const bind = createTypedRuntimeBinder({ rules: [] }, { target: 'legacy', scope: 'full' });
    assert.deepEqual(bind(source).document, { header: { mode: 'transport' }, payload: { a: 3 } });
});
