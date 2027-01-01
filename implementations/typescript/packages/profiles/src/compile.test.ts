import test from 'node:test';
import assert from 'node:assert/strict';
import { compile } from './compile.js';
import { createDefaultRegistry } from './default-registry.js';
import { createRegistry } from './registry.js';
import { formatPath } from '@altopelago/aeon-aes';
import type { Profile } from './types.js';

const sourceOk = 'ok';
const sourceError = 'error';

const dummyProfile: Profile = {
    id: 'test.profile',
    version: '1',
    compile(input, ctx) {
        if (input === sourceError) {
            ctx.error({ message: 'synthetic error', code: 'TEST_ERROR' });
            return [{ path: {} as any, key: 'x', value: {} as any, span: {} as any }];
        }
        return [{ path: {} as any, key: 'x', value: {} as any, span: {} as any }];
    },
};

function createTestRegistry() {
    return createRegistry().register(dummyProfile);
}

test('compile returns AES for registered profile', () => {
    const result = compile(sourceOk, {
        profile: 'test.profile',
        registry: createTestRegistry(),
        mode: 'strict',
    });

    assert.equal(result.aes.length > 0, true);
    assert.equal(result.meta?.errors, undefined);
    assert.equal(result.meta?.profileId, 'test.profile');
});

test('compile defaults to core when profile is omitted', () => {
    const result = compile('<panel:node("hello")>', {
        registry: createDefaultRegistry(),
        mode: 'strict',
    });

    assert.equal(result.meta?.errors?.length ?? 0, 0);
    assert.equal(result.meta?.profileId, 'core');
    assert.equal(result.aes.length, 2);
    assert.equal(formatPath(result.aes[0]!.path), '$.panel');
});

test('compile forwards core portability warnings through profile metadata', () => {
    const result = compile('a = 1', {
        registry: createDefaultRegistry(),
        mode: 'strict',
        maxAttributeDepth: 9,
        maxSeparatorDepth: 9,
        maxGenericDepth: 9,
    });

    assert.deepEqual(result.meta?.warnings?.map((warning) => warning.code), [
        'AEON_NON_PORTABLE_POLICY_DEPTH',
        'AEON_NON_PORTABLE_CLARIFIER_VALUES',
        'AEON_NON_PORTABLE_POLICY_DEPTH',
    ]);
});

test('compile fails with unknown profile', () => {
    const result = compile(sourceOk, {
        profile: 'unknown.profile',
        registry: createTestRegistry(),
        mode: 'strict',
    });

    assert.equal(result.aes.length, 0);
    assert.equal(result.meta?.errors?.length ? result.meta.errors.length > 0 : false, true);
});

test('compile in strict mode fails closed on errors', () => {
    const result = compile(sourceError, {
        profile: 'test.profile',
        registry: createTestRegistry(),
        mode: 'strict',
    });

    assert.equal(result.aes.length, 0);
    assert.equal(result.meta?.errors?.length ? result.meta.errors.length > 0 : false, true);
});

test('compile in loose mode returns events even with errors', () => {
    const result = compile(sourceError, {
        profile: 'test.profile',
        registry: createTestRegistry(),
        mode: 'loose',
    });

    assert.equal(result.aes.length, 1);
    assert.equal(result.meta?.errors?.length ? result.meta.errors.length > 0 : false, true);
});

test('compile rejects string input that exceeds maxInputBytes', () => {
    const result = compile('012345', {
        profile: 'test.profile',
        registry: createTestRegistry(),
        mode: 'strict',
        maxInputBytes: 4,
    });

    assert.equal(result.aes.length, 0);
    assert.ok(result.meta?.errors?.some((diag) => diag.code === 'INPUT_SIZE_EXCEEDED'));
});

test('processors run in deterministic order', () => {
    const profile: Profile = {
        id: 'ordered.profile',
        compile() {
            return [{ path: {} as any, key: 'a', value: {} as any, span: {} as any }];
        },
        processors: [
            {
                id: 'b',
                order: 1,
                apply(aes) {
                    return [...aes, { path: {} as any, key: 'b', value: {} as any, span: {} as any }];
                },
            },
            {
                id: 'a',
                order: 1,
                apply(aes) {
                    return [...aes, { path: {} as any, key: 'c', value: {} as any, span: {} as any }];
                },
            },
            {
                id: 'z',
                order: 0,
                apply(aes) {
                    return [...aes, { path: {} as any, key: 'd', value: {} as any, span: {} as any }];
                },
            },
        ],
    };

    const result = compile('ok', {
        profile,
        registry: createRegistry().register(profile),
        mode: 'strict',
    });

    const keys = result.aes.map((e) => e.key);
    assert.deepEqual(keys, ['a', 'd', 'c', 'b']);
});

test('processor errors fail closed in strict mode', () => {
    const profile: Profile = {
        id: 'error.profile',
        compile() {
            return [{ path: {} as any, key: 'a', value: {} as any, span: {} as any }];
        },
        processors: [
            {
                id: 'err',
                apply(aes, ctx) {
                    ctx.error({ message: 'processor error', code: 'PROC_ERROR' });
                    return aes;
                },
            },
        ],
    };

    const result = compile('ok', {
        profile,
        registry: createRegistry().register(profile),
        mode: 'strict',
    });

    assert.equal(result.aes.length, 0);
    assert.equal(result.meta?.errors?.length ? result.meta.errors.length > 0 : false, true);
});

test('compile forwards depth policy knobs into CompileCtx', () => {
    let observedAttr = -1;
    let observedSep = -1;
    let observedGeneric = -1;
    let observedDatatypePolicy: 'reserved_only' | 'allow_custom' | undefined = 'reserved_only';

    const profile: Profile = {
        id: 'policy.profile',
        compile(_input, ctx) {
            observedAttr = ctx.maxAttributeDepth;
            observedSep = ctx.maxSeparatorDepth;
            observedGeneric = ctx.maxGenericDepth;
            observedDatatypePolicy = ctx.datatypePolicy;
            return [{ path: {} as any, key: 'a', value: {} as any, span: {} as any }];
        },
    };

    const result = compile('ok', {
        profile,
        registry: createRegistry().register(profile),
        mode: 'strict',
        datatypePolicy: 'allow_custom',
        maxAttributeDepth: 8,
        maxSeparatorDepth: 8,
        maxGenericDepth: 8,
    });

    assert.equal(result.aes.length, 1);
    assert.equal(observedAttr, 8);
    assert.equal(observedSep, 8);
    assert.equal(observedGeneric, 8);
    assert.equal(observedDatatypePolicy, 'allow_custom');
});

test('default registry includes aeon.gp.profile.v1 alias', () => {
    const registry = createDefaultRegistry();
    assert.equal(registry.has('aeon.gp.profile.v1'), true);
});

test('aeon.gp.profile.v1 exposes GP collection, container, datatype, and capability metadata', () => {
    const profile = createDefaultRegistry().get('aeon.gp.profile.v1');

    assert.equal(profile?.modeDefault, 'strict');
    assert.equal(profile?.datatypePolicyDefault, 'reserved_only');
    assert.deepEqual(profile?.collections, {
        list: {
            ordered: false,
            heterogeneous: true,
            unique: false,
            fixedLength: false,
        },
        tuple: {
            ordered: true,
            heterogeneous: true,
            unique: false,
            fixedLength: true,
        },
    });
    assert.deepEqual(profile?.containers, {
        object: {
            ordered: false,
            heterogeneous: true,
        },
        node: {
            ordered: true,
            heterogeneous: true,
            mixedContent: true,
        },
    });
    assert.deepEqual(profile?.datatypeSemantics, {
        radix: {
            literalFamily: 'RadixLiteral',
            clarifiers: 'radix_base',
        },
        decimal: {
            literalFamily: 'RadixLiteral',
            clarifiers: 'none',
            equivalentTo: 'radix[10]',
        },
        radix16: {
            literalFamily: 'RadixLiteral',
            clarifiers: 'none',
            equivalentTo: 'radix[16]',
        },
        sep: {
            literalFamily: 'SeparatorLiteral',
            clarifiers: 'separator_chars',
        },
        separator: {
            literalFamily: 'SeparatorLiteral',
            clarifiers: 'separator_chars',
            aliasOf: 'sep',
        },
        kadot: {
            literalFamily: 'SeparatorLiteral',
            clarifiers: 'none',
        },
        symbol: {
            literalFamily: 'SymbolicLiteral',
            clarifiers: 'none',
        },
        encoding: {
            literalFamily: 'EncodingLiteral',
            clarifiers: 'encoding_name',
        },
        inline: {
            literalFamily: 'EncodingLiteral',
            clarifiers: 'encoding_name',
        },
        embed: {
            literalFamily: 'EncodingLiteral',
            clarifiers: 'encoding_name',
        },
    });
    assert.deepEqual(profile?.capabilities, {
        references: true,
        clones: true,
    });
});

test('default core profile parses introducer node syntax', () => {
    const result = compile('<panel:node("hello")>', {
        profile: 'aeon.gp.profile.v1',
        registry: createDefaultRegistry(),
        mode: 'strict',
    });
    assert.equal(result.meta?.errors?.length ?? 0, 0);
    assert.equal(result.aes.length, 2);
    assert.equal(formatPath(result.aes[0]!.path), '$.panel');
    assert.equal(formatPath(result.aes[1]!.path), '$.panel[0]');
});

test('aeon.gp.profile.v1 rejects undeclared datatype clarifiers', () => {
    for (const source of ['a:n[3] = 3', 'a:list<n[3]> = [3]']) {
        const result = compile(source, {
            profile: 'aeon.gp.profile.v1',
            registry: createDefaultRegistry(),
            mode: 'strict',
        });

        assert.equal(result.aes.length, 0, source);
        assert.equal(result.meta?.errors?.[0]?.code, 'PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED', source);
        assert.equal(result.meta?.errors?.[0]?.path, '$.a', source);
    }
});

test('aeon.gp.profile.v1 allows custom datatype clarifiers for separator and radix literals', () => {
    const result = compile('version:ver["."] = ^1.2.0\nseparatorNumeric:custom[2] = ^a2a\nradixNumeric:bits[2] = %10101\nradixString:bits["binary"] = %10101', {
        profile: 'aeon.gp.profile.v1',
        registry: createDefaultRegistry(),
        mode: 'strict',
        datatypePolicy: 'allow_custom',
    });

    assert.equal(result.meta?.errors?.length ?? 0, 0);
    assert.deepEqual(result.aes.map((event) => event.datatype), [
        'ver["."]',
        'custom[2]',
        'bits[2]',
        'bits["binary"]',
    ]);
});

test('aeon.gp.profile.v1 still rejects custom datatype clarifiers for other literal families', () => {
    const result = compile('value:custom["."] = "1.2.0"', {
        profile: 'aeon.gp.profile.v1',
        registry: createDefaultRegistry(),
        mode: 'strict',
        datatypePolicy: 'allow_custom',
    });

    assert.equal(result.aes.length, 0);
    assert.equal(result.meta?.errors?.[0]?.code, 'PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED');
});

test('aeon.gp.profile.v1 assigns no clarifiers to symbol', () => {
    const result = compile('stage:symbol["state"] = |approved|', {
        profile: 'aeon.gp.profile.v1',
        registry: createDefaultRegistry(),
        mode: 'strict',
    });

    assert.equal(result.aes.length, 0);
    assert.equal(result.meta?.errors?.[0]?.code, 'PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED');
    assert.equal(result.meta?.errors?.[0]?.path, '$.stage');

    const custom = compile('stage:status["state"] = |approved|', {
        profile: 'aeon.gp.profile.v1',
        registry: createDefaultRegistry(),
        mode: 'strict',
        datatypePolicy: 'allow_custom',
    });
    assert.equal(custom.aes.length, 0);
    assert.equal(custom.meta?.errors?.[0]?.code, 'PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED');
});

test('aeon.gp.profile.v1 rejects invalid radix clarifier shapes', () => {
    for (const source of [
        'b:radix["hello"] = %01',
        'b:radix[2, 10] = %01',
        'b:radix[2.5] = %01',
        'b:radix[1] = %01',
        'b:radix[65] = %01',
    ]) {
        const result = compile(source, {
            profile: 'aeon.gp.profile.v1',
            registry: createDefaultRegistry(),
            mode: 'strict',
            maxSeparatorDepth: 2,
        });

        assert.equal(result.aes.length, 0, source);
        assert.equal(result.meta?.errors?.[0]?.code, 'PROFILE_DATATYPE_CLARIFIER_INVALID', source);
        assert.equal(result.meta?.errors?.[0]?.path, '$.b', source);
    }
});

test('aeon.gp.profile.v1 rejects invalid encoding clarifier shapes', () => {
    for (const source of [
        'code:encoding[58] = &FFF',
        'code:encoding["base58", "z"] = &FFF',
        'code:inline[58] = &FFF',
        'code:embed["base58", "z"] = &FFF',
    ]) {
        const result = compile(source, {
            profile: 'aeon.gp.profile.v1',
            registry: createDefaultRegistry(),
            mode: 'strict',
            maxSeparatorDepth: 2,
        });

        assert.equal(result.aes.length, 0, source);
        assert.equal(result.meta?.errors?.[0]?.code, 'PROFILE_DATATYPE_CLARIFIER_INVALID', source);
        assert.equal(result.meta?.errors?.[0]?.path, '$.code', source);
    }
});

test('aeon.gp.profile.v1 accepts declared datatype clarifier shapes', () => {
    const result = compile('r:radix[16] = %01\ns:sep[".", ":"] = ^1.2:3\ncode:encoding["base58"] = &FFF\ninline:inline["base58"] = &FFF\nembed:embed["base58"] = &FFF', {
        profile: 'aeon.gp.profile.v1',
        registry: createDefaultRegistry(),
        mode: 'strict',
        maxSeparatorDepth: 2,
    });

    assert.equal(result.meta?.errors?.length ?? 0, 0);
    assert.deepEqual(result.aes.map((event) => event.datatype), [
        'radix[16]',
        'sep[".", ":"]',
        'encoding["base58"]',
        'inline["base58"]',
        'embed["base58"]',
    ]);
});

test('core profile preserves clarifiers that GP profile rejects', () => {
    const result = compile('a:n[3] = 3', {
        profile: 'core',
        registry: createDefaultRegistry(),
        mode: 'strict',
    });

    assert.equal(result.meta?.errors?.length ?? 0, 0);
    assert.equal(result.aes[0]?.datatype, 'n[3]');
});

test('profile source defaults to revised syntax and rejects unsupported targets', () => {
    const source = ':title = "Header"\ntitle = >`  Title`';
    const result = compile(source);
    assert.deepEqual(result, compile(source, { target: 'header-prose' }));
    assert.deepEqual(result.aes.map(event => [formatPath(event.path), event.value.type]), [
        ['$.<"aeon">.title', 'StringLiteral'],
        ['$.title', 'ProseLiteral'],
    ]);
    assert.throws(() => compile(source, { target: 'unsupported' as never }), /Unsupported AEON grammar target/);
});
