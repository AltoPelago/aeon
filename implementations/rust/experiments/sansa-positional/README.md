# Experimental AEON host for SANSA positional Resolve

This unpublished Rust crate runs local ranks over an existing immutable
`AeonSansaNamespace`. It accepts source or a prepared `PositionalAddress` and
returns the original `AeonSansaBinding` handles in parent-group order. Each
group follows the document’s structural child order.

```rust
use aeon_sansa_positional::{
    ResolveOptions, resolve_positional_address,
    sansa_document::{
        AeonNumericMaterialization, AeonSansaNamespace, AeonSansaScope, CompileOptions,
    },
};

let namespace = AeonSansaNamespace::compile(
    "items = [1, 2, 3]",
    CompileOptions::default(),
    AeonSansaScope::Payload,
    AeonNumericMaterialization::Lossless,
).expect("document");
let result = resolve_positional_address("$.items.*&last", &namespace, &ResolveOptions::default());
assert!(result.is_ok());
assert_eq!(result.bindings[0].address(), "$.items[2]");
```

The adapter borrows the graph's stored child order, reads at most one child
handle per cursor advance, and looks up an ordinary index directly in the
stored slice. Named navigation and ranges use SANSA's charged scan. Name, key, and tag
comparisons borrow graph text. The
contextual root must belong to the same snapshot, selected scope, and
materialization mode. Intrinsic node tags and incoming keys use the existing
SDK property data. The operation preserves the runtime's independent budgets
and cooperative cancellation.

This workspace pins the SANSA source revision that supplies bounded traversal
and checked metadata comparisons, using a separate `Cargo.lock`. The release workspace continues to select its registry
dependencies. The experiment exposes standalone read-only Resolve. Ordinary
AEON Resolve, Query, Mutate and stored addresses keep their existing grammar.

To use the adapter from another Rust workspace, add the experiment as a path
dependency and copy the `[patch.crates-io]` section from this crate's
[Cargo.toml](Cargo.toml) into the consuming workspace root. Cargo applies
dependency patches only at the workspace root. This makes the adapter and SDK
share the same SANSA runtime types.

From `implementations/rust`, run

```sh
cargo test --locked --manifest-path experiments/sansa-positional/Cargo.toml
```

The workspace also contains a separate
[CPython extension experiment](native-python/README.md) that calls this adapter.
Its local build and tests use the same source pin.

The [WASM experiment](wasm/README.md) uses the same host from a generated web
module with a standalone JavaScript API.
