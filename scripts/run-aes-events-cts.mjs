#!/usr/bin/env node

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { aesLimitNames, readCtsSuite } from './cts-carrier-inputs.mjs';

const frozenTaggedId = 'aes-events-tagged-node-carrier-cts-v1-snapshot-0.2';
const frozenTaggedFilename = 'aes-events-tagged-node-carrier-cts.v1.snapshot-0.2.json';

function option(name) {
    const index = process.argv.indexOf(name);
    if (index === -1 || !process.argv[index + 1]) throw new Error(`${name} requires a path`);
    return path.resolve(process.argv[index + 1]);
}

async function main() {
    const manifestPath = option('--cts');
    const modulePath = option('--module');
    const aes = await import(pathToFileURL(modulePath).href);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(manifest.meta.lane, 'aes-events');
    assert.equal(manifest.meta.event_contract, 'aes.events.v1');

    const filename = path.basename(manifestPath);
    const frozen = manifest.meta.snapshot_id === frozenTaggedId || filename === frozenTaggedFilename;
    if (frozen) {
        assert.equal(manifest.meta.status, 'experimental');
        assert.equal(manifest.meta.snapshot_id, frozenTaggedId);
        assert.equal(filename, frozenTaggedFilename);
        assert.equal(manifest.meta.expected_test_count, 9);
    }

    let passed = 0;
    for (const suiteRef of manifest.suites) {
        const suite = await readCtsSuite(manifestPath, suiteRef, frozen);
        assert.equal(suite.id, suiteRef.id);
        const excluded = new Set(suiteRef.exclude_tests ?? []);
        for (const vector of suite.tests.filter((test) => !excluded.has(test.id))) {
            try {
                assert.equal(vector.operation, 'validate');
                const limits = Object.fromEntries(Object.entries(vector.input.limits ?? {}).map(([name, value]) => {
                    if (!Object.hasOwn(aesLimitNames, name)) throw new Error(`Unknown AES Events CTS limit: ${name}`);
                    return [aesLimitNames[name], value];
                }));
                const result = aes.validateTelexRecords(vector.input.records, {
                    ...(vector.input.profile === undefined ? {} : { profile: vector.input.profile }),
                    ...(vector.input.projection === undefined ? {} : { projection: vector.input.projection }),
                    limits,
                    registeredFields: vector.input.registered_fields ?? [],
                });
                assert.deepEqual({
                    valid: result.valid,
                    profile: result.profile,
                    diagnostic_codes: result.diagnostics.map(({ code }) => code).sort(),
                }, {
                    ...vector.expected,
                    diagnostic_codes: [...vector.expected.diagnostic_codes].sort(),
                });
                passed += 1;
            } catch (error) {
                throw new Error(`${vector.id}: ${error.message}`, { cause: error });
            }
        }
    }
    if (frozen || manifest.meta.expected_test_count !== undefined) {
        assert.equal(passed, manifest.meta.expected_test_count);
    }
    process.stdout.write(`AES Events CTS passed: ${passed} vector(s)\n`);
}

main().catch((error) => {
    process.stderr.write(`${error.stack ?? error.message}\n`);
    process.exitCode = 1;
});
