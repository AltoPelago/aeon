import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = dirname(fileURLToPath(import.meta.url));
const manifest = resolve(source, '../Cargo.toml');
const rustRoot = resolve(source, '../../..');
const target = resolve(source, '../target');
const output = join(target, 'wasm-positional-web');
const artifact = 'aeon_sansa_positional_wasm';
const version = 'wasm-bindgen 0.2.130';

function run(command, args) {
  const result = spawnSync(command, args, { cwd: rustRoot, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const detected = spawnSync('wasm-bindgen', ['--version'], { encoding: 'utf8' });
if (detected.status !== 0 || detected.stdout.trim() !== version) {
  throw new Error(`Install ${version} using cargo install --locked wasm-bindgen-cli --version 0.2.130`);
}

run('cargo', [
  'build', '--locked', '--release', '--target', 'wasm32-unknown-unknown',
  '--manifest-path', manifest, '--target-dir', target, '-p', 'aeon-sansa-positional-wasm',
]);

mkdirSync(output, { recursive: true });
run('wasm-bindgen', [
  '--target', 'web', '--no-typescript', '--out-dir', output,
  join(target, 'wasm32-unknown-unknown', 'release', `${artifact}.wasm`),
]);

copyFileSync(join(source, 'index.mjs'), join(output, 'index.mjs'));
writeFileSync(join(output, 'package.json'), '{"private":true,"type":"module","exports":"./index.mjs"}\n');
console.log(output);
