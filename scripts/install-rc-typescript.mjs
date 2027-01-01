// CI only. Serve the reviewed SANSA tarball under its exact lockfile URL
// until the registry carries it. pnpm still verifies the frozen integrity.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const folder = mkdtempSync(join(tmpdir(), 'aeon-sansa-'));
const [packed] = JSON.parse(execFileSync('npm', [
  'pack', '--json', '--offline', '--ignore-scripts', '--pack-destination', folder,
], { cwd: resolve(process.argv[2]), encoding: 'utf8' }));
const bytes = readFileSync(join(folder, packed.filename));
if (createHash('sha256').update(bytes).digest('hex') !==
    '5eecb20e783b8e7a004c35fc29021e0701530e9ca4d7b260215f77faed8a6c43') {
  throw new Error('Unexpected SANSA release candidate');
}
const registry = createServer((request, response) => {
  if (request.url === '/@altopelago/sansa/-/sansa-0.18.0-rc.1.tgz') {
    response.end(bytes);
  } else if (request.url === '/@altopelago/sansa/-/sansa-0.17.0.tgz') {
    // The private Resolve runner keeps its historical dependency.
    response.writeHead(302, { Location: 'https://registry.npmjs.org' + request.url }).end();
  } else {
    response.writeHead(404).end();
  }
});
registry.listen(0, '127.0.0.1');
await once(registry, 'listening');
try {
  const child = spawn('pnpm', [
    'install', '--frozen-lockfile', '--ignore-scripts',
    '--config.@altopelago:registry=http://127.0.0.1:' + registry.address().port + '/',
  ], { stdio: 'inherit' });
  const [status] = await once(child, 'exit');
  process.exitCode = status ?? 1;
} finally {
  registry.close();
}
