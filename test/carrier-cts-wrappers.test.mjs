import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

function fixture(t, lane, tests) {
    const root = mkdtempSync(join(tmpdir(), 'carrier-cts-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const stem = `${lane}-tagged-node-carrier-cts.v1`;
    const manifestPath = join(root, `${stem}.snapshot-0.2.json`);
    const modulePath = join(root, 'codec.mjs');
    const suitePath = join(root, 'suite.json');
    const suite = JSON.stringify({ id: 'tagged-node-carriers', tests });
    writeFileSync(suitePath, suite);
    writeFileSync(modulePath, `
        import assert from 'node:assert/strict';
        export function validateTelexRecords(_records, { limits }) {
            assert.deepEqual(limits, { maxKeySegmentCodepoints: 1 });
            return { valid: false, profile: 'test', diagnostics: [{code: 'LIMIT'}] };
        }
    `);
    const manifest = {
        meta: {
            status: 'experimental',
            snapshot_id: `${lane}-tagged-node-carrier-cts-v1-snapshot-0.2`,
            expected_test_count: lane === 'film' ? 11 : 9,
            format: 'film.aes',
            format_version: '1',
            lane,
            event_contract: 'aes.events.v1',
        },
        suites: [{ id: 'tagged-node-carriers', file: 'suite.json',
            content_sha256: createHash('sha256').update(suite).digest('hex') }],
    };
    return { manifest, suitePath, run() {
        writeFileSync(manifestPath, JSON.stringify(manifest));
        return spawnSync(process.execPath, [
            fileURLToPath(new URL(`../scripts/run-${lane}-cts.mjs`, import.meta.url)),
            '--cts', manifestPath, '--module', modulePath,
        ], { encoding: 'utf8' });
    } };
}

test('frozen AES-events forwards logical limits and rejects changed suite bytes', (t) => {
    const tests = Array.from({ length: 9 }, (_, index) => ({
        id: `limit-${index}`,
        operation: 'validate',
        input: { records: [], limits: { max_key_segment_codepoints: 1 } },
        expected: { valid: false, profile: 'test', diagnostic_codes: ['LIMIT'] },
    }));
    const data = fixture(t, 'aes-events', tests);
    const passing = data.run();
    assert.equal(passing.status, 0, passing.stderr);
    assert.match(passing.stdout, /passed: 9 vector/);

    writeFileSync(data.suitePath, '{}');
    const rejected = data.run();
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /suite digest differs/);
});

test('frozen Film reaches suite verification and requires its digest', (t) => {
    const data = fixture(t, 'film', []);
    delete data.manifest.suites[0].content_sha256;
    const rejected = data.run();
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /suite digest differs/);
});
