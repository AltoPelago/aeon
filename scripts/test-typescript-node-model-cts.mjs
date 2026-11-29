import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { readFrozenNodeModelSuite } from './cts-carrier-inputs.mjs';
import { fileURLToPath } from 'node:url';
import { resolveCTSPath } from './repo-paths.mjs';

const script = pathname => fileURLToPath(new URL(pathname, import.meta.url));
const cli = script('../implementations/typescript/packages/cli/dist/main.js');
for (const [area, lane] of [['core', 'core'], ['aes', 'inspect-json'], ['canonical', 'canonical']]) {
    const cts = resolveCTSPath(`cts/${area}/v1/${area}-node-model-revision-cts.v1.snapshot-0.2.json`);
    execFileSync(process.execPath, [script('./cts-source-lane-runner.mjs'), '--sut', cli, '--cts', cts, '--lane', lane], { stdio: 'inherit' });
}
const sansaCts = resolveCTSPath('cts/sansa/v1/sansa-node-model-revision-cts.v1.snapshot-0.2.json');
await readFrozenNodeModelSuite(sansaCts, JSON.parse(await readFile(sansaCts, 'utf8')), 'sansa', 5);
execFileSync(process.execPath, [
    script('../implementations/typescript/tools/sansa-resolve-cts-runner/dist/index.js'),
    '--cts', sansaCts,
], { stdio: 'inherit' });

execFileSync(process.execPath, [
    script('./run-telex-cts.mjs'),
    '--module', script('../implementations/typescript/packages/aes/dist/index.js'),
    '--cts', resolveCTSPath('cts/telex/v1/telex-tagged-node-carrier-cts.v1.snapshot-0.2.json'),
], { stdio: 'inherit' });
