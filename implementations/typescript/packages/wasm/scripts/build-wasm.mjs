#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rustCrate = resolve(packageRoot, '../../../rust/crates/aeon-wasm');
const outDir = resolve(packageRoot, 'pkg');
const wrapperManifestPath = resolve(packageRoot, 'package.json');
const generatedManifestPath = resolve(outDir, 'package.json');
const expectedWasmPackVersion = 'wasm-pack 0.14.0';

if (!existsSync(resolve(rustCrate, 'Cargo.toml'))) {
  console.error(`Rust WASM crate not found: ${rustCrate}`);
  process.exit(1);
}

const wasmPack = spawnSync('wasm-pack', ['--version'], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
});

if (wasmPack.error?.code === 'ENOENT') {
  console.error('wasm-pack is required to build @altopelago/aeon-wasm.');
  console.error("Install it with `cargo install wasm-pack --version '=0.14.0' --locked --force`.");
  process.exit(1);
}

if (wasmPack.status !== 0) {
  process.stderr.write(wasmPack.stderr);
  process.exit(wasmPack.status ?? 1);
}

const actualWasmPackVersion = wasmPack.stdout.trim();
if (actualWasmPackVersion !== expectedWasmPackVersion) {
  console.error(
    `Expected ${expectedWasmPackVersion}; found ${actualWasmPackVersion || 'an unknown version'}.`,
  );
  console.error("Install it with `cargo install wasm-pack --version '=0.14.0' --locked --force`.");
  process.exit(1);
}

const result = spawnSync(
  'wasm-pack',
  [
    'build',
    rustCrate,
    '--target',
    'web',
    '--out-dir',
    outDir,
    '--out-name',
    'aeon_wasm',
    '--release',
    '--',
    '--locked',
  ],
  { stdio: 'inherit' },
);

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

rmSync(resolve(outDir, '.gitignore'), { force: true });

// wasm-bindgen 0.2.130 coalesces pending calls even when a caller supplies an
// explicit input. Preserve that caller's result, including a rejected promise.
const gluePath = resolve(outDir, 'aeon_wasm.js');
const glue = readFileSync(gluePath, 'utf8');
const initStart = 'async function __wbg_init(module_or_path) {\n    if (wasm !== undefined) return wasm;';
const pendingGuard = '    if (__wbg_init_promise === undefined) {';
const explicitInputs = glue.replace(
  `${initStart}\n${pendingGuard}`,
  `${initStart}
    if (__wbg_init_promise !== undefined && module_or_path !== undefined) {
        return __wbg_init_once(module_or_path);
    }
${pendingGuard}`,
);
// Check both async and sync attempts before publishing. Keep the first
// successful instance, and roll back the temporary exports if startup throws.
const finalize = 'function __wbg_finalize_init(instance, module) {';
const start = '    wasm.__wbindgen_start();\n    return wasm;';
writeFileSync(gluePath, explicitInputs.replace(
  finalize,
  `${finalize}
    if (typeof instance.exports.__wbindgen_start !== 'function') {
        throw new TypeError('WASM init input is missing the __wbindgen_start export');
    }
    if (wasm !== undefined) return wasm;`,
).replace(
  start,
  `    try {
        wasm.__wbindgen_start();
        return wasm;
    } catch (error) {
        wasmInstance = wasmModule = wasm = undefined;
        cachedUint8ArrayMemory0 = null;
        throw error;
    }`,
), 'utf8');

const wrapperManifest = JSON.parse(readFileSync(wrapperManifestPath, 'utf8'));
if (typeof wrapperManifest.version !== 'string' || wrapperManifest.version.length === 0) {
  console.error(`WASM wrapper version is missing from ${wrapperManifestPath}.`);
  process.exit(1);
}

const generatedManifest = JSON.parse(readFileSync(generatedManifestPath, 'utf8'));
generatedManifest.version = wrapperManifest.version;
writeFileSync(generatedManifestPath, `${JSON.stringify(generatedManifest, null, 2)}\n`, 'utf8');
