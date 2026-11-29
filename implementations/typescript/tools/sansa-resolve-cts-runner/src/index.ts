#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAddress, type SansaResolveBinding, type SansaResolveNamespace } from '@altopelago/sansa';

const frozenFilename = 'sansa-node-model-revision-cts.v1.snapshot-0.2.json';
const frozenSnapshotId = 'sansa-node-model-revision-cts-v1-snapshot-0.2';
const frozenSuiteDigest = '58508516fdddd4d83c74933b16e1c7661b30260244c1f28398c47ee0bc786231';

interface CtsManifest {
    readonly meta?: {
        readonly snapshot_id?: string;
        readonly status?: string;
        readonly specification_revision?: string;
        readonly expected_test_count?: number;
    };
    readonly suites?: readonly SuiteRef[];
}

interface SuiteRef {
    readonly id?: string;
    readonly file?: string;
    readonly content_sha256?: string;
    readonly exclude_tests?: readonly string[];
}

interface ResolveSuite {
    readonly id?: string;
    readonly title?: string;
    readonly fixtures?: {
        readonly namespaces?: readonly NamespaceFixture[];
    };
    readonly tests?: readonly ResolveTest[];
}

interface NamespaceFixture {
    readonly id: string;
    readonly supportsParentTraversal?: boolean;
    readonly supportsLocalSpaces?: boolean;
    readonly root: ResolveBinding;
}

interface ResolveBinding extends SansaResolveBinding {
    readonly children?: readonly ResolveBinding[];
    readonly attributeSpace?: ResolveBinding;
    readonly attributes?: ResolveBinding;
    readonly localSpaces?: Readonly<Record<string, ResolveBinding>>;
}

interface ResolveTest {
    readonly id: string;
    readonly input?: {
        readonly namespace?: string;
        readonly contextualRoot?: string;
        readonly parentTraversal?: 'allow' | 'forbid';
        readonly failOnParentFromEffectiveRoot?: boolean;
        readonly maxBindings?: number;
        readonly source?: string;
    };
    readonly expected?: {
        readonly ok?: boolean;
        readonly addresses?: readonly string[];
        readonly error?: string;
        readonly selectorIndex?: number;
        readonly limit?: number;
        readonly observed?: number;
    };
}

interface BuiltNamespace {
    readonly namespace: SansaResolveNamespace<ResolveBinding>;
    readonly byAddress: ReadonlyMap<string, ResolveBinding>;
}

interface ResolveDiagnosticDetails {
    readonly limit?: number;
    readonly observed?: number;
}

let pass = 0;
let fail = 0;

async function main(): Promise<void> {
    const manifestPath = resolveCtsPath(readArg('--cts'));
    const manifest = readJson<CtsManifest>(manifestPath);
    const frozen = basename(manifestPath) === frozenFilename || manifest.meta?.snapshot_id === frozenSnapshotId;
    if (frozen) {
        assert.equal(basename(manifestPath), frozenFilename);
        assert.equal(manifest.meta?.snapshot_id, frozenSnapshotId);
        assert.equal(manifest.meta?.status, 'experimental');
        assert.equal(manifest.meta?.specification_revision, '7fd63f608aaa5925af21a49e5285ddc29f6910e6');
        assert.equal(manifest.meta?.expected_test_count, 5);
        assert.equal(manifest.suites?.length, 1);
        const suiteRef = manifest.suites?.[0];
        assert.equal(suiteRef?.id, 'sansa-node-model-revision');
        assert.equal(suiteRef?.file, 'snapshots/0.2/node-model-revision.json');
        assert.deepEqual(suiteRef?.exclude_tests ?? [], []);
        assert.equal(suiteRef?.content_sha256, frozenSuiteDigest,
            'SANSA manifest digest differs from the frozen authority');
    }

    console.log('Running SANSA Resolve CTS against TypeScript @altopelago/sansa');

    for (const suiteRef of manifest.suites ?? []) {
        if (!suiteRef.file) {
            fail += 1;
            console.error(`FAIL ${suiteRef.id ?? '<unknown suite>'}: missing suite file`);
            continue;
        }

        const suitePath = resolve(dirname(manifestPath), suiteRef.file);
        const bytes = readFileSync(suitePath);
        if (frozen) {
            assert.equal(createHash('sha256').update(bytes).digest('hex'), frozenSuiteDigest,
                'SANSA suite digest differs from the frozen authority');
        }
        const suite: ResolveSuite = JSON.parse(bytes.toString('utf8'));
        if (frozen) {
            assert.equal(suite.id, suiteRef.id);
            assert.equal(suite.tests?.length, 5);
        }
        const namespaces = buildNamespaces(suite.fixtures?.namespaces ?? []);

        console.log(`\n--- Suite: ${suite.title ?? suiteRef.id ?? suiteRef.file} ---`);

        for (const test of suite.tests ?? []) {
            const failures = runTest(test, namespaces);
            if (failures.length > 0) {
                fail += 1;
                console.error(`FAIL ${test.id}`);
                for (const failure of failures) console.error(`  - ${failure}`);
            } else {
                pass += 1;
                console.log(`PASS ${test.id}`);
            }
        }
    }

    console.log(`\nSummary: pass=${pass} fail=${fail}`);
    process.exit(fail > 0 ? 1 : 0);
}

function runTest(test: ResolveTest, namespaces: ReadonlyMap<string, BuiltNamespace>): string[] {
    const failures: string[] = [];
    const expected = test.expected ?? {};
    const input = test.input ?? {};
    const fixture = typeof input.namespace === 'string' ? namespaces.get(input.namespace) : undefined;

    if (!fixture) {
        failures.push(`unknown namespace fixture: ${input.namespace ?? null}`);
        return failures;
    }

    if (typeof input.source !== 'string') {
        failures.push('missing input.source');
        return failures;
    }

    const options: {
        contextualRoot?: ResolveBinding;
        parentTraversal?: 'allow' | 'forbid';
        failOnParentFromEffectiveRoot?: boolean;
        maxBindings?: number;
    } = {};
    if (typeof input.contextualRoot === 'string') {
        const contextualRoot = fixture.byAddress.get(input.contextualRoot);
        if (!contextualRoot) {
            failures.push(`unknown contextualRoot binding: ${input.contextualRoot}`);
            return failures;
        }
        options.contextualRoot = contextualRoot;
    }
    if (input.parentTraversal === 'forbid') options.parentTraversal = 'forbid';
    if (input.failOnParentFromEffectiveRoot === true) options.failOnParentFromEffectiveRoot = true;
    if (typeof input.maxBindings === 'number' && Number.isSafeInteger(input.maxBindings)) {
        options.maxBindings = input.maxBindings;
    }

    const result = resolveAddress(input.source, fixture.namespace, options);
    const expectedOk = expected.ok === true;

    if (result.ok !== expectedOk) {
        failures.push(`ok mismatch: expected ${expectedOk}, got ${result.ok}`);
    }

    if (!result.ok) {
        if (typeof expected.error === 'string') {
            const actualCode = result.errors[0]?.code ?? null;
            if (actualCode !== expected.error) {
                failures.push(`error mismatch: expected ${expected.error}, got ${actualCode}`);
            }
        }
        if (Number.isInteger(expected.selectorIndex)) {
            const actualSelectorIndex = result.errors[0]?.selectorIndex;
            if (actualSelectorIndex !== expected.selectorIndex) {
                failures.push(`selectorIndex mismatch: expected ${expected.selectorIndex}, got ${actualSelectorIndex ?? null}`);
            }
        }
        const details = result.errors[0] as ResolveDiagnosticDetails | undefined;
        if (Number.isSafeInteger(expected.limit) && details?.limit !== expected.limit) {
            failures.push(`limit mismatch: expected ${expected.limit}, got ${details?.limit ?? null}`);
        }
        if (Number.isSafeInteger(expected.observed) && details?.observed !== expected.observed) {
            failures.push(`observed mismatch: expected ${expected.observed}, got ${details?.observed ?? null}`);
        }
        return failures;
    }

    if (Array.isArray(expected.addresses)) {
        compareArray(expected.addresses, result.bindings.map((binding) => binding.address ?? null), 'addresses', failures);
    }

    return failures;
}

function buildNamespaces(entries: readonly NamespaceFixture[]): ReadonlyMap<string, BuiltNamespace> {
    const output = new Map<string, BuiltNamespace>();

    for (const entry of entries) {
        const byAddress = new Map<string, ResolveBinding>();
        const parentByAddress = new Map<string, string>();
        indexBindingTree(entry.root, byAddress, parentByAddress);
        output.set(entry.id, {
            byAddress,
            namespace: {
                root: entry.root,
                children: (binding) => binding.children ?? [],
                attributeSpace: (binding) => binding.attributeSpace,
                ...(entry.supportsParentTraversal === true
                    ? {
                        parent: (binding: ResolveBinding) => {
                            const address = binding.address;
                            const parentAddress = typeof address === 'string' ? parentByAddress.get(address) : undefined;
                            return parentAddress ? byAddress.get(parentAddress) : undefined;
                        },
                    }
                    : {}),
                ...(entry.supportsLocalSpaces === true
                    ? { localSpace: (binding: ResolveBinding, name: string) => binding.localSpaces?.[name] }
                    : {}),
            },
        });
    }

    return output;
}

function indexBindingTree(
    binding: ResolveBinding,
    output: Map<string, ResolveBinding>,
    parentByAddress: Map<string, string>,
    parentAddress?: string,
): void {
    if (typeof binding.address === 'string') {
        output.set(binding.address, binding);
        if (parentAddress) parentByAddress.set(binding.address, parentAddress);
    }
    const nextParent = typeof binding.address === 'string' ? binding.address : parentAddress;
    for (const child of binding.children ?? []) indexBindingTree(child, output, parentByAddress, nextParent);
    if (binding.attributeSpace) indexBindingTree(binding.attributeSpace, output, parentByAddress, nextParent);
    if (binding.attributes) indexBindingTree(binding.attributes, output, parentByAddress, nextParent);
    for (const localSpace of Object.values(binding.localSpaces ?? {})) {
        indexBindingTree(localSpace, output, parentByAddress, nextParent);
    }
}

function compareArray(
    expected: readonly string[],
    actual: readonly (string | null)[],
    label: string,
    failures: string[],
): void {
    if (expected.length !== actual.length) {
        failures.push(`${label} length mismatch: expected ${expected.length}, got ${actual.length}`);
        return;
    }
    for (let index = 0; index < expected.length; index += 1) {
        if (expected[index] !== actual[index]) {
            failures.push(`${label}[${index}] mismatch: expected ${JSON.stringify(expected[index])}, got ${JSON.stringify(actual[index])}`);
        }
    }
}

function resolveCtsPath(candidate: string | undefined): string {
    if (candidate) return resolve(process.cwd(), candidate);

    const here = dirname(fileURLToPath(import.meta.url));
    return resolve(here, '..', '..', '..', '..', '..', '..', '..', 'aeonite-org', 'aeonite-cts', 'cts', 'sansa', 'v1', 'sansa-resolve-cts.v1.json');
}

function readArg(name: string): string | undefined {
    const index = process.argv.indexOf(name);
    if (index < 0) return undefined;
    return process.argv[index + 1];
}

function readJson<T>(file: string): T {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
}

main().catch((error: unknown) => {
    console.error('Fatal error:', error);
    process.exit(3);
});
