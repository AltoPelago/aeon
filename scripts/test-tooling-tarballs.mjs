import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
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
const runRoot = realpathSync(mkdtempSync(join(tmpdir(), 'aeon-tooling-tarballs-')));
const artifacts = join(runRoot, 'tarballs');
const tooling = join(runRoot, 'aeon-tooling');
const tarballs = new Map();

function recordTarball(name, version, file, expectedIntegrity) {
  const integrity = 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64');
  if (expectedIntegrity !== undefined) {
    assert.equal(integrity, expectedIntegrity, `${name}@${version} differs from the Tooling lockfile`);
  }
  assert.ok(!tarballs.has(name), `Duplicate package ${name}`);
  tarballs.set(name, { spec: `file:${relative(runRoot, file)}`, version, integrity });
}

try {
  mkdirSync(artifacts);
  for (const sibling of ['aeon-tooling', 'sansa', 'aes', 'aeonite-cts']) {
    cpSync(join(inputs, sibling), join(runRoot, sibling), {
      recursive: true,
      filter: path => !['.git', 'node_modules'].includes(basename(path)),
    });
  }

  for (const directory of packageDirectories) {
    const path = join(sourcePackages, directory);
    const { name, version } = readJson(join(path, 'package.json'));
    execFileSync('pnpm', ['--dir', path, 'pack', '--pack-destination', artifacts], {
      cwd: provider, env: cleanEnv, stdio: 'inherit',
    });
    const filename = `${name.slice(1).replace('/', '-')}-${version}.tgz`;
    recordTarball(name, version, join(artifacts, filename));
  }

  const registryInputs = {
    '@altopelago/sansa': 'scripts/ci/aeon-compatibility/package-lock.json',
    yaml: 'converters/format-adapters/yaml-core/package-lock.json',
  };
  for (const [name, lockPath] of Object.entries(registryInputs)) {
    const { version, integrity } = readJson(join(tooling, lockPath)).packages[`node_modules/${name}`];
    assert.ok(integrity, `Missing Tooling lockfile integrity for ${name}`);
    const [packed] = JSON.parse(execFileSync('npm', [
      'pack', `${name}@${version}`, '--json', '--ignore-scripts', '--pack-destination', artifacts,
      '--registry=https://registry.npmjs.org/',
    ], { cwd: runRoot, env: cleanEnv, encoding: 'utf8' }));
    assert.equal(packed.name, name);
    assert.equal(packed.version, version);
    recordTarball(name, version, join(artifacts, packed.filename), integrity);
  }

  writeFileSync(join(runRoot, 'package.json'), JSON.stringify({
    name: 'aeon-tooling-tarball-consumer',
    private: true,
    dependencies: Object.fromEntries([...tarballs].map(([name, artifact]) => [name, artifact.spec])),
  }, null, 2) + '\n');
  execFileSync('npm', [
    'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    '--cache', join(runRoot, 'offline-cache'),
  ], { cwd: runRoot, env: cleanEnv, stdio: 'inherit' });

  const { packages } = readJson(join(runRoot, 'package-lock.json'));
  const expectedPaths = [...tarballs.keys()].map(name => `node_modules/${name}`);
  assert.deepEqual(Object.keys(packages).filter(Boolean).sort(), expectedPaths.sort(), 'Unexpected install graph');
  for (const [name, artifact] of tarballs) {
    const location = `node_modules/${name}`;
    const entry = packages[location];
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
