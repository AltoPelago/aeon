import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../scripts/cts-source-lane-runner.mjs', import.meta.url));

function runFixtures(t, lane, fixtures, flags = [], expectedStatus = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'aeon-source-lane-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const suite = join(dir, 'suite.json');
  const manifest = join(dir, 'manifest.json');
  const sut = join(dir, 'sut.mjs');
  const tests = fixtures.map(({ id, options, expected }) => ({ id, input: { source: id, options }, expected }));
  writeFileSync(suite, JSON.stringify({ title: 'Source lane controls', tests }));
  writeFileSync(manifest, JSON.stringify({
    meta: { sut_protocol: 'cts.protocol.v1', lane },
    suites: [{ file: 'suite.json' }],
  }));
  const responses = Object.fromEntries(fixtures.map(({ id, actual }) => [id, actual]));
  writeFileSync(sut, `
    import { readFileSync } from 'node:fs';
    const responses = ${JSON.stringify(responses)};
    const response = responses[readFileSync(process.argv[3], 'utf8')];
    if (process.argv[2] === 'finalize') {
      const index = process.argv.indexOf('--target');
      const target = index === -1 ? 'default' : process.argv[index + 1];
      console.log(JSON.stringify({ document: { target }, meta: { errors: [], warnings: [] } }));
    } else if (process.argv[2] === 'fmt') {
      if (process.argv[4] !== '--max-value-nesting-depth' || process.argv[5] !== '0') {
        process.exit(2);
      }
      process.stdout.write(response.stdout);
      process.exitCode = response.code;
    } else {
      console.log(JSON.stringify(response));
    }
  `);

  const result = spawnSync(process.execPath, [runner, '--sut', sut, '--cts', manifest, '--lane', lane, ...flags], {
    encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, expectedStatus, result.stdout + result.stderr);
  return result.stdout;
}

test('Finalize only selects the historical grammar for explicit legacy lanes', (t) => {
  for (const target of ['default', 'legacy']) {
    const expected = { ok: true, result: { document: { target } } };
    const flags = target === 'legacy' ? ['--legacy-source'] : [];
    const output = runFixtures(t, 'finalize-json', [{ id: 'source-target', expected }], flags, 0);
    assert.match(output, /source-target: PASS/u);
  }
});

test('AES runner fails a rejection that returned an assignment event', (t) => {
  const errors = [{ code: 'MISSING_REFERENCE_TARGET', path: '$' }];
  const expected = { ok: false, errors, result: { events: [] } };
  const leaked = { path: '$.a', kind: 'NumberLiteral', value: '1' };
  const output = runFixtures(t, 'aes', [
    { id: 'clean-rejection', expected, actual: { errors, events: [] } },
    { id: 'leaking-rejection', expected, actual: { errors, events: [leaked] } },
    {
      id: 'leaking-without-event-expectation',
      expected: { ok: false, errors },
      actual: { errors, events: [leaked] },
    },
  ]);
  assert.match(output, /clean-rejection: PASS/u);
  assert.match(output, /leaking-rejection: FAIL\n   - expected no AES events on rejection, got 1/u);
  assert.match(output, /leaking-without-event-expectation: FAIL\n   - expected no AES events on rejection, got 1/u);
});

test('Canonical runner forwards depth zero and checks partial output on rejection', (t) => {
  const options = { max_value_nesting_depth: 0 };
  const expected = { ok: false, errors: [{ code: 'NESTING_DEPTH_EXCEEDED' }], result: { canonical_text: '' } };
  const diagnostic = '[NESTING_DEPTH_EXCEEDED] Value exceeds the nesting limit\n';
  const output = runFixtures(t, 'canonical', [
    { id: 'clean-rejection', options, expected, actual: { stdout: diagnostic, code: 1 } },
    { id: 'partial-rejection', options, expected, actual: { stdout: 'x = 123\n' + diagnostic, code: 1 } },
  ]);
  assert.match(output, /clean-rejection: PASS/u);
  assert.match(output, /partial-rejection: FAIL\n   - canonical_text mismatch: expected "", got "x = 123"/u);
});

test('Core runner preserves whitespace after escaped quotes inside datatype clarifiers', (t) => {
  const datatype = String.raw`grid["a\" b",'c\' d',"e\\",'f  g']`;
  const expected = { ok: true, result: { bindings: [{ path: '$.a', datatype, kind: 'binding' }] } };
  const actual = (signature) => ({ errors: [], events: [{ path: '$.a', datatype: signature }] });
  const output = runFixtures(t, 'core', [
    {
      id: 'outside-spacing',
      expected,
      actual: actual(String.raw` grid [ "a\" b" , 'c\' d' , "e\\" , 'f  g' ] `),
    },
    { id: 'double-quoted-spacing', expected, actual: actual(datatype.replace(' b', 'b')) },
    { id: 'single-quoted-spacing', expected, actual: actual(datatype.replace(' d', 'd')) },
    { id: 'repeated-spacing', expected, actual: actual(datatype.replace('  g', ' g')) },
  ]);
  assert.match(output, /outside-spacing: PASS/u);
  assert.match(output, /double-quoted-spacing: FAIL\n   - bindings\[0\]\.datatype mismatch/u);
  assert.match(output, /single-quoted-spacing: FAIL\n   - bindings\[0\]\.datatype mismatch/u);
  assert.match(output, /repeated-spacing: FAIL\n   - bindings\[0\]\.datatype mismatch/u);
});

test('Core runner separates backtick clarifier payload from surrounding layout', (t) => {
  const fixture = (id, datatype, actualDatatype) => ({
    id,
    expected: { ok: true, result: { bindings: [{ path: '$.a', datatype, kind: 'binding' }] } },
    actual: { errors: [], events: [{ path: '$.a', datatype: actualDatatype }] },
  });
  const output = runFixtures(t, 'core', [
    fixture('raw-embedded-quote', 'custom[`a"b` ]', 'custom[`a"b`]'),
    fixture('raw-escaped-backtick', 'custom[`a\\` b` ]', 'custom[`a\\` b`]'),
    fixture('raw-multiline-spacing', 'custom[`a  b\nc`]', 'custom[`a b\nc`]'),
    fixture('raw-escaped-backtick-spacing', 'custom[`a\\` b`]', 'custom[`a\\`b`]'),
  ]);
  assert.match(output, /raw-embedded-quote: PASS/u);
  assert.match(output, /raw-escaped-backtick: PASS/u);
  assert.match(output, /raw-multiline-spacing: FAIL\n   - bindings\[0\]\.datatype mismatch/u);
  assert.match(output, /raw-escaped-backtick-spacing: FAIL\n   - bindings\[0\]\.datatype mismatch/u);
});

test('frozen node-model source lane rejects changed and rehashed suites before running the SUT', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aeon-frozen-source-lane-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifestPath = join(dir, 'core-node-model-revision-cts.v1.snapshot-0.2.json');
  const suiteFile = 'snapshots/0.2/node-model-revision.json';
  const suite = JSON.stringify({ id: 'core-node-model-revision', tests: [] });
  mkdirSync(join(dir, 'snapshots', '0.2'), { recursive: true });
  writeFileSync(join(dir, suiteFile), suite);
  const manifest = {
    meta: {
      sut_protocol: 'cts.protocol.v1',
      status: 'experimental',
      snapshot_id: 'core-node-model-revision-cts-v1-snapshot-0.2',
      specification_revision: '7fd63f608aaa5925af21a49e5285ddc29f6910e6',
      expected_test_count: 12,
    },
    suites: [{ id: 'core-node-model-revision', file: suiteFile, content_sha256: '01236e0592bc9fb7a0a7b9917a4f3653e7f06b5954f5004beb1e74f08b61dcaa' }],
  };
  const run = () => {
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const result = spawnSync(process.execPath, [runner, '--sut', join(dir, 'missing.mjs'),
      '--cts', manifestPath, '--lane', 'core'], { encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 3, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /Running CORE CTS/);
    return result.stderr;
  };
  assert.match(run(), /suite digest differs/);
  manifest.suites[0].content_sha256 = createHash('sha256').update(suite).digest('hex');
  assert.match(run(), /manifest digest differs from the frozen authority/);
});

test('header/prose uses only the configured v2 runner and propagates its exit status', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aeon-source-v2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'cts');
  mkdirSync(join(root, 'canonical', 'v1'), { recursive: true });
  mkdirSync(join(dir, 'runners'));
  const target = join(root, 'canonical', 'v1', 'canonical-header-prose-cts.v1.next.json');
  const stub = join(dir, 'runners', 'run_header_prose.py');
  writeFileSync(stub, 'import sys,json\nprint(json.dumps(sys.argv[1:]))\nsys.exit(1)\n');
  const run = (sut, lane = 'canonical') => spawnSync(process.execPath,
    [runner, '--cts', target, '--lane', lane, '--sut', sut], {
      encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, AEONITE_CTS_ROOT: root, AEONITE_SPECS_ROOT: dir, AEON_CTS_PYTHON: 'python3' },
    });
  writeFileSync(target, JSON.stringify({ meta: { sut_protocol: 'cts.protocol.v2' } }));
  for (const command of [[process.execPath, 'probe.mjs'], ['python3', 'probe.py'], ['./probe']]) {
    const result = run(command.at(-1));
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), ['--lane', 'canonical', '--specs-root', dir, '--sut', ...command]);
  }
  assert.equal(run('./probe', 'aes').status, 3);
  writeFileSync(target, JSON.stringify({ meta: { sut_protocol: 'cts.protocol.v1' }, suites: [] }));
  assert.equal(run('./probe').status, 3);
});

test('cancelling the v2 launcher stops the delegated runner before another case', {
  skip: process.platform === 'win32', timeout: 10_000,
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aeon-source-cancel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'cts');
  mkdirSync(join(root, 'canonical', 'v1'), { recursive: true });
  mkdirSync(join(dir, 'runners'));
  const target = join(root, 'canonical', 'v1', 'canonical-header-prose-cts.v1.next.json');
  writeFileSync(target, JSON.stringify({ meta: { sut_protocol: 'cts.protocol.v2' } }));
  writeFileSync(join(dir, 'runners', 'run_header_prose.py'), `
import signal, sys, time
def stop(signum, frame):
    print("stopped", flush=True)
    sys.exit(128 + signum)
signal.signal(signal.SIGTERM, stop)
print("started", flush=True)
time.sleep(2)
print("next case", flush=True)
`);
  const child = spawn(process.execPath,
    [runner, '--cts', target, '--lane', 'canonical', '--sut', './probe'], {
      env: { ...process.env, AEONITE_CTS_ROOT: root, AEON_CTS_PYTHON: 'python3' },
    });
  const closed = once(child, 'close');
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    output += chunk;
    if (output.includes('started') && !child.killed) child.kill('SIGTERM');
  });
  const [status] = await closed;
  assert.equal(output, 'started\nstopped\n');
  assert.equal(status, 143);
});
