import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = dirname(fileURLToPath(import.meta.url));
const manifest = resolve(source, '../Cargo.toml');
const rustRoot = resolve(source, '../../..');
const target = resolve(source, '../target');
const compilerTarget = join(target, 'wasm-positional-rust');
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
const selectedRustc = process.env.RUSTC ?? process.env.CARGO_BUILD_RUSTC;
const compiler = selectedRustc ?? (() => {
  const result = spawnSync('rustup', ['which', 'rustc'], { cwd: rustRoot, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || 'Rust compiler unavailable');
  return result.stdout.trim();
})();

// The compiler launcher adds location remaps without setting a rustflags
// environment variable, which would replace Cargo's target configuration.
const cargoEnv = {
  ...process.env,
  RUSTC: join(source, 'rustc-remap.sh'),
  AEON_POSITIONAL_RUSTC: selectedRustc?.includes('/') ? resolve(rustRoot, compiler) : compiler,
  AEON_POSITIONAL_SOURCE_REMAP: remap(rustRoot, '/aeon-source'),
  AEON_POSITIONAL_PHYSICAL_SOURCE_REMAP: remap(realpathSync(rustRoot), '/aeon-source'),
  AEON_POSITIONAL_CACHE_REMAP: remap(cargoHome, '/cargo-source'),
  AEON_POSITIONAL_PHYSICAL_CACHE_REMAP: remap(physicalCargoHome, '/cargo-source'),
};

run('cargo', [
  'build', '--locked', '--release', '--target', 'wasm32-unknown-unknown',
  '--manifest-path', manifest, '--target-dir', compilerTarget, '-p', 'aeon-sansa-positional-wasm',
], cargoEnv);

mkdirSync(output, { recursive: true });
run('wasm-bindgen', [
  '--target', 'web', '--no-typescript', '--out-dir', output,
  join(compilerTarget, 'wasm32-unknown-unknown', 'release', `${artifact}.wasm`),
]);

copyFileSync(join(source, 'index.mjs'), join(output, 'index.mjs'));
writeFileSync(join(output, 'package.json'), '{"private":true,"type":"module","exports":"./index.mjs"}\n');
console.log(output);
