// CTS v2 byte probe for the canonical API, without the CLI's layout policy.
import { readFileSync } from 'node:fs';
import { canonicalize } from '../packages/canonical/dist/index.js';

const { protocol, case_id, lane, operation, capability, fixture } = JSON.parse(readFileSync(0, 'utf8'));
if (protocol !== 'cts.protocol.v2' || lane !== 'canonical' || operation !== 'canonicalize'
    || capability !== 'canonicalize.source' || typeof fixture?.source !== 'string'
    || Object.keys(fixture).length !== 1) {
  console.error('Unsupported request or mode override');
  process.exit(2);
}
const { text, errors, warnings } = canonicalize(fixture.source);
if (errors.length || warnings?.length || typeof text !== 'string' || !text.isWellFormed()) {
  console.error('No v2 diagnostic mapping or invalid canonical result', errors, warnings);
  process.exit(2);
}
console.log(JSON.stringify({
  protocol, case_id, capability, ok: true, errors: [], warnings: [],
  result: { canonical_hex: Buffer.from(text, 'utf8').toString('hex') },
}));
