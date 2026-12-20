import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const record = {
    kind: 'instructions', form: 'block', raw: '/( build )/',
    span: { start: { offset: 0, line: 1, column: 1 }, end: { offset: 11, line: 1, column: 12 } },
    target: { kind: 'unbound', reason: 'no_bindable' },
};

test('compare the emitted shape without silently upgrading grouped records or stripping nulls', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'annotation-runner-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const manifest = join(dir, 'fixture.json');
    const sut = join(dir, 'inspect.mjs');
    function check(expected, actual, status, exitCode = 0) {
        const fixture = { id: 'shape', input: { source: record.raw }, expectedAnnotations: [expected] };
        writeFileSync(manifest, JSON.stringify({ suites: [{ title: 'shape', tests: [fixture] }] }));
        writeFileSync(sut, 'console.log(JSON.stringify(' + JSON.stringify({ annotations: [actual] }) +
            ')); process.exitCode = ' + exitCode + ';');
        const run = spawnSync(process.execPath, [runner, '--cts', manifest, '--sut', sut], { encoding: 'utf8' });
        assert.equal(run.status, status, run.stderr);
        return run.stderr;
    }
    const legacy = { ...record, kind: 'reserved', subtype: 'instructions' };
    check(record, record, 0);
    assert.match(check(record, { ...record, subtype: null }, 1), /subtype/);
    assert.match(check(record, legacy, 1), /kind mismatch/);
    check(legacy, legacy, 0);
    check(record, record, 3, 1);
});
