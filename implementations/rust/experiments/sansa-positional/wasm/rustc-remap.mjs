#!/usr/bin/env node

import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const target = 'wasm32-unknown-unknown';
const buildingWasm = args.some((arg, index) => arg === `--target=${target}`
  || (arg === '--target' && args[index + 1] === target));
const remaps = buildingWasm ? JSON.parse(process.env.AEON_POSITIONAL_PATH_REMAPS) : [];
const result = spawnSync(process.env.AEON_POSITIONAL_RUSTC, [...args, ...remaps], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
