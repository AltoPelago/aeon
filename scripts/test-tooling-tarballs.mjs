import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
assert.equal(args.length, 2, 'Usage: node scripts/test-tooling-tarballs.mjs <built AEON checkout> <Tooling inputs directory>');
const [provider, inputs] = args.map(path => resolve(path));
const sourcePackages = join(provider, 'implementations/typescript/packages');
const aliases = {
  aes: '@altopelago/aeon-aes',
  canonical: '@altopelago/aeon-canonical',
  core: '@altopelago/aeon-core',
  finalize: '@altopelago/aeon-finalize',
  sdk: '@altopelago/aeon-sdk',
  aeos: '@altopelago/aeos-core',
};
const packageDirectories = [...Object.keys(aliases), 'annotation-stream', 'highlight', 'lexer', 'parser'];
const cleanEnv = { ...process.env, NODE_OPTIONS: '', NODE_PATH: '', npm_config_ignore_scripts: 'true' };
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const hostTemp = realpathSync(tmpdir());
// A pinned Tooling CLI test passes a file URL's pathname to Node.
const urlSafeTemp = process.platform !== 'win32' && pathToFileURL(hostTemp).pathname !== hostTemp
  ? '/tmp' : hostTemp;
const runRoot = realpathSync(mkdtempSync(join(urlSafeTemp, 'aeon-tooling-tarballs-')));
const artifacts = join(runRoot, 'tarballs');
const tooling = join(runRoot, 'aeon-tooling');
const tarballs = new Map();

function recordTarball(name, version, file, expectedIntegrity) {
  const integrity = 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64');
  if (expectedIntegrity !== undefined) {
    assert.equal(integrity, expectedIntegrity, `${name}@${version} differs from the pinned lockfile`);
  }
  assert.ok(!tarballs.has(name), `Duplicate package ${name}`);
  const manifest = JSON.parse(execFileSync('tar', ['-xOf', file, 'package/package.json'], { encoding: 'utf8' }));
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, version);
  tarballs.set(name, { spec: `file:${relative(runRoot, file)}`, version, integrity });
}

try {
  mkdirSync(artifacts);
  const sourceArchive = join(runRoot, 'input.tar');
  const parser = readJson(join(sourcePackages, 'parser/package.json'));
  const control = parser.version === '0.19.0';
  const siblings = ['aeon-tooling', 'aes', 'aeonite-cts'];
  if (control) siblings.push('sansa');
  for (const sibling of siblings) {
    const input = realpathSync(join(inputs, sibling));
    const topLevel = execFileSync('git', ['-C', input, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
    assert.equal(realpathSync(topLevel), input, `Expected a Git checkout at ${input}`);
    const destination = join(runRoot, sibling);
    mkdirSync(destination);
    execFileSync('git', ['-C', input, 'archive', '--output', sourceArchive, 'HEAD']);
    execFileSync('tar', ['-xf', sourceArchive, '-C', destination]);
  }
  rmSync(sourceArchive);

  for (const directory of packageDirectories) {
    const path = join(sourcePackages, directory);
    const { name, version } = readJson(join(path, 'package.json'));
    execFileSync('pnpm', ['--dir', path, 'pack', '--pack-destination', artifacts], {
      cwd: provider, env: cleanEnv, stdio: 'inherit',
    });
    const filename = `${name.slice(1).replace('/', '-')}-${version}.tgz`;
    recordTarball(name, version, join(artifacts, filename));
  }

  const sansa = '@altopelago/sansa';
  const yaml = readJson(join(tooling, 'converters/format-adapters/yaml-core/package-lock.json'));
  const registryInputs = { yaml: yaml.packages['node_modules/yaml'] };
  if (control) {
    const lock = readJson(join(tooling, 'scripts/ci/aeon-compatibility/package-lock.json'));
    registryInputs[sansa] = lock.packages[`node_modules/${sansa}`];
  } else {
    const version = parser.dependencies[sansa];
    const lock = readFileSync(join(sourcePackages, '../pnpm-lock.yaml'), 'utf8').replaceAll('\r\n', '\n');
    const entry = lock.split(`  '${sansa}@${version}':\n`)[1];
    const integrity = entry?.match(/^    resolution: \{integrity: (sha512-[^}]+)\}/)?.[1];
    registryInputs[sansa] = { version, integrity };
  }
  for (const [name, { version, integrity }] of Object.entries(registryInputs)) {
    assert.ok(integrity, `Missing lockfile integrity for ${name}@${version}`);
    const [packed] = JSON.parse(execFileSync('npm', [
      'pack', `${name}@${version}`, '--json', '--ignore-scripts', '--pack-destination', artifacts,
      '--registry=https://registry.npmjs.org/',
    ], { cwd: runRoot, env: cleanEnv, encoding: 'utf8' }));
    assert.equal(packed.name, name);
    assert.equal(packed.version, version);
    recordTarball(name, version, join(artifacts, packed.filename), integrity);
  }

  const required = new Set([...Object.values(aliases), '@altopelago/aeon-highlight', '@altopelago/aeon-lexer']);
  for (const directory of ['tools/projected-aeon', 'converters/format-adapters/alog-core', 'converters/format-adapters/yaml-core']) {
    const manifest = readJson(join(tooling, directory, 'package.json'));
    for (const name of Object.keys(manifest.dependencies)) required.add(name);
  }
  const dependencies = {};
  for (const name of required) {
    const artifact = tarballs.get(name);
    assert.ok(artifact, `No local tarball supplied for ${name}`);
    dependencies[name] = artifact.spec;
  }
  const overrides = {};
  for (const [name, artifact] of tarballs) {
    if (!required.has(name)) {
      // Let npm follow the packed manifests. A supplied archive must still
      // satisfy the dependency range that requests it.
      overrides[`${name}@${artifact.version}`] = artifact.spec;
    }
  }

  writeFileSync(join(runRoot, 'package.json'), JSON.stringify({
    name: 'aeon-tooling-tarball-consumer',
    private: true,
    dependencies,
    overrides,
  }, null, 2) + '\n');
  execFileSync('npm', [
    'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    '--cache', join(runRoot, 'offline-cache'),
  ], { cwd: runRoot, env: cleanEnv, stdio: 'inherit' });

  const { packages } = readJson(join(runRoot, 'package-lock.json'));
  for (const name of required) {
    assert.ok(packages[`node_modules/${name}`], `Missing Tooling dependency ${name}`);
  }
  for (const [location, entry] of Object.entries(packages)) {
    if (location === '') continue;
    const name = location.split('node_modules/').at(-1);
    const artifact = tarballs.get(name);
    assert.ok(artifact, `Unexpected package in install graph: ${location}`);
    const installed = join(runRoot, location);
    assert.equal(entry.resolved, artifact.spec, `${name} did not resolve to its supplied tarball`);
    assert.equal(entry.integrity, artifact.integrity, `${name} has an unexpected install digest`);
    assert.equal(realpathSync(installed), installed, `${name} is linked outside the consumer`);
    const manifest = readJson(join(installed, 'package.json'));
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, artifact.version);
    console.log(`Verified local tarball: ${name}@${artifact.version} ${artifact.integrity}`);
  }

  // Tooling's adapter oracles import the same installed packages through sibling paths.
  if (!control) symlinkSync(join(runRoot, 'node_modules', sansa), join(runRoot, 'sansa'));
  const packagesAlias = join(runRoot, 'aeon/implementations/typescript/packages');
  mkdirSync(packagesAlias, { recursive: true });
  for (const [directory, name] of Object.entries(aliases)) {
    symlinkSync(join(runRoot, 'node_modules', name), join(packagesAlias, directory));
  }
  const coreModule = join(packagesAlias, 'core/dist/index.js');
  const reporter = pathToFileURL(join(tooling, 'scripts/ci/aeon-compatibility/strict-tap.mjs')).href;
  const testEnv = {
    ...cleanEnv,
    NODE_OPTIONS: `--test-reporter=${reporter}`,
    AEONITE_CTS_ROOT: join(runRoot, 'aeonite-cts/cts'),
    AEON_CORE_MODULE: coreModule,
    SANSA_AEON_CORE_MODULE: coreModule,
    SANSA_AEON_AES_MODULE: join(packagesAlias, 'aes/dist/index.js'),
  };
  execFileSync(process.execPath, ['--test', 'scripts/ci/aeon-compatibility/strict-tap.test.mjs'], {
    cwd: tooling, env: testEnv, stdio: 'inherit',
  });
  for (const script of ['test:projected-aeon', 'test:adapters']) {
    execFileSync('npm', ['run', script], { cwd: tooling, env: testEnv, stdio: 'inherit' });
  }
} finally {
  rmSync(runRoot, { recursive: true, force: true });
}
