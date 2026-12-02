import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = dirname(fileURLToPath(import.meta.url));
const manifest = resolve(source, '../Cargo.toml');
const rustRoot = resolve(source, '../../..');
const target = resolve(source, '../target');
const compilerTarget = join(target, 'wasm-positional-rust');
const compilerLauncher = join(source, 'rustc-remap.sh');
const wasmTarget = 'wasm32-unknown-unknown';
const crate = 'aeon-sansa-positional-wasm';
const output = join(target, 'wasm-positional-web');
const artifact = 'aeon_sansa_positional_wasm';
const version = 'wasm-bindgen 0.2.130';

function run(command, args, env) {
  const result = spawnSync(command, args, { cwd: rustRoot, stdio: 'inherit', env });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const detected = spawnSync('wasm-bindgen', ['--version'], { encoding: 'utf8' });
if (detected.status !== 0 || detected.stdout.trim() !== version) {
  throw new Error(`Install ${version} using cargo install --locked wasm-bindgen-cli --version 0.2.130`);
}

// Rust includes source locations in the module. Replace checkout and Cargo
// cache paths with stable labels before handing the artifact to wasm-bindgen.
const cargoHome = resolve(rustRoot, process.env.CARGO_HOME ?? join(homedir(), '.cargo'));
const physicalCargoHome = existsSync(cargoHome) ? realpathSync(cargoHome) : cargoHome;
const remap = (from, to) => `--remap-path-prefix=${from}=${to}`;
// Ask Cargo which compiler it selected through its normal config hierarchy.
const receiptDir = mkdtempSync(join(tmpdir(), 'aeon-positional-rustc-'));
let compiler;
try {
  const receipt = join(receiptDir, 'selected');
  const probe = spawnSync('cargo', [
    'metadata', '--locked', '--format-version', '1', '--filter-platform', wasmTarget,
    '--manifest-path', manifest,
  ], {
    cwd: rustRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      CARGO_TARGET_DIR: join(receiptDir, 'target'),
      RUSTC_WRAPPER: compilerLauncher,
      AEON_POSITIONAL_RUSTC_RECEIPT: receipt,
    },
  });
  if (probe.error) throw probe.error;
  if (probe.status !== 0) throw new Error(probe.stderr.trim() || 'Cargo could not inspect its compiler');
  compiler = readFileSync(receipt, 'utf8').replace(/\n$/, '');
} finally {
  rmSync(receiptDir, { recursive: true, force: true });
}

// The compiler launcher adds location remaps without setting a rustflags
// environment variable, which would replace Cargo's target configuration.
const cargoEnv = {
  ...process.env,
  RUSTC: compilerLauncher,
  AEON_POSITIONAL_RUSTC_RECEIPT: '',
  AEON_POSITIONAL_RUSTC: compiler.includes('/') ? resolve(rustRoot, compiler) : compiler,
  AEON_POSITIONAL_SOURCE_REMAP: remap(rustRoot, '/aeon-source'),
  AEON_POSITIONAL_PHYSICAL_SOURCE_REMAP: remap(realpathSync(rustRoot), '/aeon-source'),
  AEON_POSITIONAL_CACHE_REMAP: remap(cargoHome, '/cargo-source'),
  AEON_POSITIONAL_PHYSICAL_CACHE_REMAP: remap(physicalCargoHome, '/cargo-source'),
};

run('cargo', [
  'build', '--locked', '--release', '--target', wasmTarget,
  '--manifest-path', manifest, '--target-dir', compilerTarget, '-p', crate,
], cargoEnv);

mkdirSync(output, { recursive: true });
run('wasm-bindgen', [
  '--target', 'web', '--no-typescript', '--out-dir', output,
  join(compilerTarget, wasmTarget, 'release', `${artifact}.wasm`),
]);

copyFileSync(join(source, 'index.mjs'), join(output, 'index.mjs'));
writeFileSync(join(output, 'package.json'), '{"private":true,"type":"module","exports":"./index.mjs"}\n');
console.log(output);
