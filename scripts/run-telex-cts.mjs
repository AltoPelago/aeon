#!/usr/bin/env node

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readCtsSuite } from './cts-carrier-inputs.mjs';

const frozenTaggedId = 'telex-tagged-node-carrier-cts-v1-snapshot-0.2';
const frozenTaggedFilename = 'telex-tagged-node-carrier-cts.v1.snapshot-0.2.json';

function option(name) {
    const index = process.argv.indexOf(name);
    if (index === -1 || !process.argv[index + 1]) {
        throw new Error(`${name} requires a path`);
    }
    return path.resolve(process.argv[index + 1]);
}

function limitOptions(vector) {
    if (vector.input.limits === undefined) return {};
    const names = {
        max_input_bytes: 'maxInputBytes',
        max_line_bytes: 'maxLineBytes',
        max_fields_per_event: 'maxFieldsPerEvent',
        max_events: 'maxEvents',
        max_decoded_payload_bytes: 'maxDecodedPayloadBytes',
        max_path_depth: 'maxPathDepth',
        max_path_characters: 'maxPathCharacters',
        max_generic_depth: 'maxGenericDepth',
        max_generic_arguments: 'maxGenericArguments',
        max_clarifier_values: 'maxClarifierValues',
        max_datatype_components: 'maxDatatypeComponents',
    };
    return {
        limits: Object.fromEntries(Object.entries(vector.input.limits).map(([name, value]) => {
            const target = names[name];
            if (target === undefined) throw new Error(`Unknown Telex CTS limit: ${name}`);
            return [target, value];
        })),
    };
}

function syntaxFailure(error, TelexSyntaxError) {
    assert.ok(error instanceof TelexSyntaxError, `Expected TelexSyntaxError, received ${String(error)}`);
    return { code: error.code, line: error.line ?? null };
}

async function main() {
    const manifestPath = option('--cts');
    const modulePath = option('--module');
    const codec = await import(pathToFileURL(modulePath).href);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(manifest.meta.format, 'telex.aes');
    assert.equal(manifest.meta.format_version, '1');

    const filename = path.basename(manifestPath);
    const frozen = manifest.meta.snapshot_id === frozenTaggedId || filename === frozenTaggedFilename;
    if (frozen) {
        assert.equal(manifest.meta.status, 'experimental');
        assert.equal(manifest.meta.snapshot_id, frozenTaggedId);
        assert.equal(filename, frozenTaggedFilename);
        assert.equal(manifest.meta.expected_test_count, 3);
        assert.equal(manifest.suites.length, 1);
        const [suiteRef] = manifest.suites;
        assert.equal(suiteRef.file, 'snapshots/0.2/tagged-node-carriers.json');
        assert.deepEqual(suiteRef.exclude_tests ?? [], []);
        assert.equal(suiteRef.content_sha256,
            '2017c6c54ffffdd8d4cf8535e76519b0e43063b27de830e3c1b76aafaae51cdd',
            'Telex manifest digest differs from the frozen authority');
    }

    let passed = 0;
    for (const suiteRef of manifest.suites) {
        const suite = await readCtsSuite(manifestPath, suiteRef, frozen);
        assert.equal(suite.id, suiteRef.id);
        const excluded = new Set(suiteRef.exclude_tests ?? []);
        for (const vector of suite.tests.filter((vector) => !excluded.has(vector.id))) {
            try {
                const options = limitOptions(vector);
                if (vector.operation === 'parse') {
                    try {
                        const parsed = codec.parseTelex(vector.input.telex, options);
                        assert.notEqual(vector.expected.ok, false, 'expected parse failure');
                        assert.deepEqual({
                            ok: true,
                            version: parsed.version,
                            profile: parsed.profile,
                            profile_explicit: parsed.profileExplicit,
                            projection: parsed.projection,
                            projection_explicit: parsed.projectionExplicit,
                            canonical: parsed.canonical,
                            records: parsed.records,
                        }, vector.expected);
                    } catch (error) {
                        assert.equal(vector.expected.ok, false, `unexpected parse failure: ${error.message}`);
                        assert.deepEqual(syntaxFailure(error, codec.TelexSyntaxError), vector.expected.error);
                    }
                } else if (vector.operation === 'canonicalize') {
                    try {
                        const telex = codec.canonicalizeTelex(vector.input.telex, options);
                        assert.notEqual(vector.expected.ok, false, 'expected canonicalization failure');
                        assert.deepEqual({ ok: true, telex }, vector.expected);
                    } catch (error) {
                        assert.equal(vector.expected.ok, false, `unexpected canonicalization failure: ${error.message}`);
                        assert.deepEqual(syntaxFailure(error, codec.TelexSyntaxError), vector.expected.error);
                    }
                } else if (vector.operation === 'validate') {
                    const result = codec.validateTelex(vector.input.telex, {
                        ...options,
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
                } else {
                    throw new Error(`Unsupported Telex CTS operation: ${vector.operation}`);
                }
                passed += 1;
            } catch (error) {
                throw new Error(`${vector.id}: ${error.message}`, { cause: error });
            }
        }
    }
    if (frozen) assert.equal(passed, manifest.meta.expected_test_count);
    process.stdout.write(`Telex CTS passed: ${passed} vector(s)\n`);
}

main().catch((error) => {
    process.stderr.write(`${error.stack ?? error.message}\n`);
    process.exitCode = 1;
});
