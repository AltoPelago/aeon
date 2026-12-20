// Adapter for the annotation runner's inspect <file> --json --annotations-only contract.
import { readFileSync } from 'node:fs';
import { loadAeonWasm } from '../implementations/typescript/packages/wasm/dist/index.js';

const binary = new URL('../implementations/typescript/packages/wasm/pkg/aeon_wasm_bg.wasm', import.meta.url);
const runtime = await loadAeonWasm(readFileSync(binary));
const source = readFileSync(process.argv[3], 'utf8');
const { errors, annotations } = runtime.processAeon(source, { validationMode: 'declared', finalize: false });
if (errors.length) {
    console.error(JSON.stringify(errors));
    process.exitCode = 1;
} else {
    console.log(JSON.stringify({ annotations }));
}
