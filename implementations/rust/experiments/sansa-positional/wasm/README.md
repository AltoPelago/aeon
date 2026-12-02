# Experimental WASM positional Resolve

This source-only WASM module calls the Rust positional Resolve host over a
compiled AEON document. The browser-compatible JavaScript entry point is
`index.mjs` in the generated experiment directory.

```js
import { Document, init, parsePositionalAddress, renderPositionalAddress } from './wasm-positional-web/index.mjs';

await init();
const document = new Document('catalog = [[1, 2], [3, 4]]');
const parsed = parsePositionalAddress('$.catalog.*.*&fromLast(1)');
if (!parsed.ok) throw new Error(parsed.errors[0].message);

console.log(renderPositionalAddress(parsed.address)); // $.catalog.*.*&last
const result = document.resolve(parsed.address);
if (!result.ok) throw new Error(result.errors[0].message);
console.log(result.bindings.map(binding => binding.address));
// ['$.catalog[0][1]', '$.catalog[1][1]']
```

Serve the generated directory with the WASM file beside `index.mjs`. In Node,
pass the bytes of `aeon_sansa_positional_wasm_bg.wasm` to `init`.

`new Document(source, { scope })` accepts an AEON string. The default scope is
`payload`. Select `header` for the header plane. Invalid source types raise
`TypeError`, invalid scope names raise `RangeError`, and compilation errors
raise `Error`. Constructing the snapshot is separate from Resolve.

`parsePositionalAddress` accepts a string and an optional
`{ maxPositionIndex }` with an unsigned 32-bit ceiling. Successful parses
return an immutable `PreparedAddress` and any portability warnings.
`renderPositionalAddress` returns its canonical text. Rust parser offsets
count UTF-8 bytes. `Document.resolve` accepts a prepared address or text with
the portable index ceiling. Prepared addresses can be reused across documents.

Resolve results preserve per-parent order and the snapshot's original binding
handles. Use `binding.sameOccurrence(other)` to compare two JavaScript wrappers.
Their native handles are held for the lifetime of the JavaScript wrappers.
`contextualRoot` accepts a native `Binding`, `null`, or `undefined`. Contextual
`?` resolves require the binding to belong to the same snapshot and plane.
Absolute addresses use the document root.

Pass an options object with own data properties. Resolve's three positional
allowances are `maxPositionCandidates`, `maxPositionGroups`, and
`maxPositionBufferedBindings`. They accept integers from zero to 1,000,000
and default to 10,000, 1,000, and 8,192. `maxPropertyInspections` uses the same
range and defaults to 10,000. `maxBindings` and `maxIdentityInspections`
accept unsigned 32-bit integers. Other option fields are ignored. Resolve
failure results carry `ok: false`, an empty `bindings` list, and `errors`.

An optional `shouldCancel` callback runs synchronously before Resolve acquires
its root. Ranked Resolve checks it again during traversal. Rank-free
expressions delegate to ordinary Resolve after the initial check. The
callback must return a boolean. Keep it bounded and avoid re-entering Resolve.
A non-callable option returns a Resolve diagnostic. A callback exception
propagates after the Rust call stops. A non-boolean result raises `TypeError`.

## Build and test

From `implementations/rust` on Linux or macOS with Rust 1.93.1 and Node 20 or later:

```sh
rustup target add wasm32-unknown-unknown
cargo install --locked wasm-bindgen-cli --version 0.2.130
node experiments/sansa-positional/wasm/build.mjs
node --test experiments/sansa-positional/wasm/test.mjs
```

The build uses the parent workspace's locked SANSA revision and emits the
experiment to `experiments/sansa-positional/target/wasm-positional-web`.
The target directory contains the generated glue, the WASM file, and the
JavaScript entry point. Rust source locations use fixed prefixes for the
checkout and Cargo cache, including symlinked paths. Cargo's target-specific
Rust flags continue to apply.
