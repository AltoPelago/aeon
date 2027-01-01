# @altopelago/aeon-wasm

Browser-facing wrapper for the Rust AEON implementation.

The 0.22.0 candidate builds this package for local checks only. Sofia parsing,
streaming and Telex 1 readers remain historical. Use the explicit
`canonicalizeHeaderProse` and `gpCoveredBytes` operations for revised source.

The TypeScript package is intentionally thin. It loads the generated `wasm-pack`
output from `pkg/` and exposes a typed async API for parity playgrounds and
browser-based conformance checks.

```ts
import { processAeon } from '@altopelago/aeon-wasm';

const result = await processAeon('name:string = "AEON"\n', {
  validationMode: 'strict',
  finalizeScope: 'payload',
});

console.log(result.finalized.document);
```

The same runtime exposes bulk Rust/WASM operations for Telex without creating
an intermediate JavaScript event graph:

```ts
import {
  canonicalizeTelex,
  checkTelexCompleteness,
  materializeTelex,
  validateTelex,
} from '@altopelago/aeon-wasm';

const validation = await validateTelex(telex);
const canonical = await canonicalizeTelex(telex);
const completeness = await checkTelexCompleteness(telex);
const materialized = await materializeTelex(telex);
```

These operations accept the Telex resource limits as camel-case options. They
perform parsing and validation internally and return only the result needed by
the caller across the JavaScript/WASM boundary. `materializeTelex` consumes the
flat AES records directly; it does not reconstruct an AEON parser AST.

`processAeon` returns the normalized engine contract used by browser parity
tools:

- `engine`: currently `rust-wasm`
- `ok`: true when there are no errors
- `canonical.text`: canonical AEON text
- `finalized.document`: materialized JSON-compatible output, or `null`
- `events`: normalized event summaries
- `annotations`: annotation stream records
- `diagnostics.errors` and `diagnostics.warnings`

For compatibility, `errors` and `warnings` are also exposed as top-level aliases
of `diagnostics.errors` and `diagnostics.warnings`.

Node event summaries expose the intrinsic `tag` at the binding's path. For
example, `<tag("Hello")>` emits the node at `$.tag` and its direct child at
`$.tag[0]`. An indexed node retains its tag in the summary while its path uses
the index. In one-shot results, `finalizeScope` selects the source planes in
the event summary. The default `payload` includes body events. Use `header`
for header events or `full` for both planes. Header summaries have paths rooted
at `$.<"aeon">`, carry `sourcePlane: 'header'`, and retain declared datatypes.

For Core conformance or event-processing workloads that do not need a JSON
document, pass `finalize: false`. This compiles Sofia directly and returns Core
events and diagnostics with `canonical.text` empty and
`finalized.document: null`, avoiding canonicalization and materialization work.
`finalizeScope` still selects which events are returned. The one-shot API also accepts the Core resource limits as camel-case options,
plus `datatypePolicy: 'reserved_only' | 'allow_custom'`. Use
`validationMode: 'declared'` to honor a document's declared mode without a host
override.

## Reference-safe canonical ordering

Use the dedicated canonical-only API when no profile validation or JSON
materialization is wanted:

```ts
import { canonicalize, loadAeonWasm } from '@altopelago/aeon-wasm';

const options = { ordering: 'reference-safe-v1' as const,
                  maxOrderingEdges: 1_000_000, maxAttributeDepth: 1 };
const result = await canonicalize('d=3\nc=2\nb=~c\na=1', options);
// result.text has body order a, c, b, d; result.errors is empty.

// Reuse a loaded runtime for synchronous calls (also in module workers):
const runtime = await loadAeonWasm();
const same = runtime.canonicalize('d=3\nc=2\nb=~c\na=1', options);
```

The default contract calls the Rust canonical API directly. It validates
authored Core references, emits the smallest eligible decoded key, preserves
indexed positions and metadata ownership, then validates the output. It does
not evaluate references or enforce GP/profile/schema rules. Source or ordering
failures return empty `text` with structured `errors`; no partial/fallback text
is returned. Diagnostics retain Rust paths, spans and nullable phase labels.

`maxOrderingEdges` counts distinct projected dependencies (default 1,000,000);
`maxAttributeDepth` bounds authored/output metadata (default 1). WASM32 requires
both to be integers from 0 through 4,294,967,295; booleans, fractions and
out-of-range values are rejected, never rounded or truncated. Invalid option
shapes/unknown fields throw `TypeError`; invalid ordering/limits throw
`RangeError`. The raw generated `canonicalize_aeon(source, optionsJson)` export
independently rejects invalid configuration. Omitted limits use the defaults.

Omitting `ordering` selects `reference-safe-v1`. Explicit `lexical-v1` orders
named bindings lexically and skips authored-reference validation. Both options
use the tagged-node grammar. The reference-safe contract applies the ordering
and metadata limits. `processAeon` uses reference-safe ordering before profile
validation and materialization.

Pass `{ warnNewlines: true }` to the standalone `canonicalize` API to report the
first decoded string or string clarifier containing CRLF or bare CR. When present,
the source-located advisory appears in `result.warnings`, with the same
canonical text and errors as the default call.

PR CI checks the current committed binary against the tagged-node Core and
Canonical CTS. The frozen pre-revision checkout runs the historical canonical
CTS 0.4 and TypeScript parity corpus. The browser smoke page exercises the
standalone API on the main thread and in a module worker, including Unicode
symbols, fixed-point bytes and fail-closed reference and budget errors.

## Progressive streams

`createAeonStream` is the bounded-throughput API. It accepts `Uint8Array`
chunks, so a chunk may end in the middle of a UTF-8 scalar. Completed events
are returned in caller-pulled batches rather than through one JavaScript call
per event.

```ts
import { createAeonStream } from '@altopelago/aeon-wasm';

const stream = await createAeonStream({
  validationMode: 'strict',
  maxBatchEvents: 256,
  maxPendingBatches: 2,
});

function pullAvailable() {
  for (let batch = stream.pullBatch(); batch; batch = stream.pullBatch()) {
    // These events are provisional until takeTerminal() reports acceptance.
    consume(batch.streamId, batch.sequence, batch.events);
  }
}

for await (const chunk of response.body!) {
  let progress = stream.push(chunk);
  while (!progress.accepted) {
    pullAvailable();
    progress = stream.push(chunk); // retry the same refused chunk
  }
  pullAvailable();
}

let progress = stream.finish();
while (!progress.accepted) {
  pullAvailable();
  progress = stream.finish();
}
pullAvailable();

const terminal = stream.takeTerminal();
if (terminal.status === 'invalidated') {
  discardProvisionalEvents(terminal.streamId, terminal.reason);
}
```

Each batch carries a stream-local opaque ID, a contiguous batch sequence, and
the first event index. Backpressure refuses an operation without consuming it;
pull at least one batch and retry the same chunk or `finish` call. Cancellation
also produces an `invalidated` terminal result, because already exposed events
must be discarded.

The API is suitable for a Web Worker because the input and output units are
bounded. A worker can transfer fetched byte chunks into WASM and post each
batch back to the main thread:

```ts
// aeon.worker.ts
import { createAeonStream } from '@altopelago/aeon-wasm';

const stream = await createAeonStream({ maxBatchEvents: 256 });

self.onmessage = ({ data }: MessageEvent<Uint8Array | 'finish' | 'cancel'>) => {
  if (data === 'cancel') {
    stream.cancel();
    self.postMessage({ type: 'terminal', value: stream.takeTerminal() });
    return;
  }

  let progress = data === 'finish' ? stream.finish() : stream.push(data);
  while (true) {
    const batch = stream.pullBatch();
    if (batch === null) break;
    self.postMessage({ type: 'batch', value: batch });
  }
  self.postMessage({ type: 'progress', value: progress });

  if (stream.state() === 'terminal-ready') {
    self.postMessage({ type: 'terminal', value: stream.takeTerminal() });
  }
};
```

If a worker receives `accepted: false`, its owner must resend the same message
after the reported batches have been pulled. The worker should not apply
provisional effects irreversibly before the accepted terminal result.

## Browser smoke test

From the repository root, start the deterministic same-origin fixture:

```sh
npm run test:sofia:wasm:browser:serve
```

Open the printed localhost URL in a browser. The page reports `PASS` only after
the committed generated WASM succeeds on the main thread and in a module Web
Worker. The worker case transfers byte chunks, uses one-event bounded batches,
checks contiguous sequencing, and requires an accepted terminal result. The
server sends cross-origin isolation headers so this fixture also matches the
deployment prerequisites for future threaded-WASM experiments.

## Build

Build the TypeScript wrapper:

```sh
pnpm --filter @altopelago/aeon-wasm build
```

Build the Rust WASM artifact:

```sh
pnpm --filter @altopelago/aeon-wasm build:wasm
```

`build:wasm` requires exactly `wasm-pack 0.14.0` and reads the Rust crate from
`implementations/rust/crates/aeon-wasm`. The Rust compiler is pinned separately
by `implementations/rust/rust-toolchain.toml`. After generation, the build
script synchronizes `pkg/package.json` to the TypeScript wrapper version; the
wrapper and Rust crate can therefore remain separate release units. A Rust
toolchain or generator-version change is a reviewed build-input change and must
regenerate the committed `pkg/` artifacts. After building the wrapper, run
`node scripts/test-wasm-node-model-cts.mjs` from the repository root to qualify
the committed binary against the pinned tagged-node Core and Canonical suites
used by CI.

## Property address literals

The generated Rust Core binary accepts inert SANSA `&key("...")` / `&tag("...")`
values through existing process, canonicalization and Telex operations. Quoted
arguments reuse SANSA's decoder and emitter; comments, spaces and punctuation in
them do not terminate the value. The existing SansaAddressLiteral value shape and
canonical address representation are retained. References remain structural.

This does not add a WASM standalone Resolve/Query API or property callback bridge.
Use the separately capable TypeScript SDK for standalone Resolve. New profile or
platform support, browser/playground workflows and affected resource/performance
qualification remain separate. Package publication follows normal reviewed
source/artifact gates; deployment remains held. This API guide does not establish
live registry availability, new profile/CTS claims or exact binary reproducibility.
