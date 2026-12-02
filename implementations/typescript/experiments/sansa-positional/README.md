# Experimental TypeScript host for SANSA positional Resolve

This source-only experiment runs standalone positional Resolve over a fresh
AEON SDK namespace. It takes source or a prepared positional address. Results
retain the snapshot's original bindings and structural addresses in
parent-group order, with the existing child order within each group.

```ts
import { parsePositionalAddress, readAeonPositionalHost } from './dist/index.js';

const host = readAeonPositionalHost('items = [1, 2, 3]');
const result = host.resolve('$.items.*&last');
if (result.ok) console.log(result.bindings[0]?.address); // $.items[2]

const parsed = parsePositionalAddress('$.items.*&first');
if (parsed.ok) host.resolve(parsed.address);
```

Use `createAeonPositionalHost` for compiled assignment events. The snapshot
freezes binding fields and child arrays during construction, builds ancestry
intervals for property scope, and indexes positions that are not dense.
Exact index lookups use explicit indexes, as in the TypeScript SDK.
Contextual roots must be original handles from this snapshot. Resolution
borrows ordered children and metadata and uses the SANSA candidate, group,
buffer, binding and property allowances.

The experiment pins SANSA source through its own npm lock. It imports the
SDK built in this checkout. The release workspace and SDK keep their
existing dependencies and grammar.

From `implementations/typescript`, run:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
npm --prefix experiments/sansa-positional ci --ignore-scripts
npm --prefix experiments/sansa-positional test
```
