# Experimental AEON host for SANSA positional Resolve

This unpublished Rust crate runs local ranks over an existing immutable
`AeonSansaNamespace`. It accepts source or a prepared `PositionalAddress` and
returns the original `AeonSansaBinding` handles in document order.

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
stored slice. Named navigation and ranges use SANSA's charged scan. The
contextual root must belong to the same snapshot, selected scope, and
materialization mode. Intrinsic node tags and incoming keys use the existing
SDK property data. The operation preserves the runtime's independent budgets
and cooperative cancellation.

This workspace patches SANSA to the merge of SANSA #76 and owns its own
`Cargo.lock`. The release workspace continues to select its registry
dependencies. The experiment exposes standalone read-only Resolve. Ordinary
AEON Resolve, Query, Mutate and stored addresses keep their existing grammar.

From `implementations/rust`, run

```sh
cargo test --locked --manifest-path experiments/sansa-positional/Cargo.toml
```
