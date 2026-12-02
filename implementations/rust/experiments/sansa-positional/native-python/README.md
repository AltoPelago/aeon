# Experimental CPython positional Resolve

This unpublished extension calls the experimental Rust positional host from
CPython. Build it from the checkout. It has its own module name,
`_aeon_sansa_positional`, and uses the parent experiment's SANSA source pin and
lockfile. The native AEON wheel and its public imports keep their release
dependencies and API.

```python
from _aeon_sansa_positional import Document, parse_positional_address

document = Document("catalog = [[1, 2], [3, 4]]")
parsed = parse_positional_address("$.catalog.*.*&fromLast(1)")
assert parsed["ok"], parsed
address = parsed["address"]
assert address.canonical == "$.catalog.*.*&last"
assert address.ranks == [("last", 1)]

result = document.resolve(address)
assert result["ok"], result
assert [binding.address for binding in result["bindings"]] == [
    "$.catalog[0][1]", "$.catalog[1][1]",
]
```

`Document(source, scope="payload")` compiles AEON source into an immutable
snapshot. Use `scope="header"` for the header plane. Compilation errors raise
`ValueError`. Snapshot construction is separate from the Resolve allowances.

`Document.resolve` accepts a string or a `PreparedAddress` returned by
`parse_positional_address`. Prepared addresses are immutable and can be reused
with different documents. Pass `max_position_index` to the parser to choose a
different index ceiling for a prepared address. The parser returns portability
warnings separately. Parse offsets count UTF-8 bytes. Direct text Resolve uses
the portable index ceiling.

A successful Resolve returns `ok`, `bindings` and `diagnostics`. A Resolve
failure returns an empty `bindings` list and `errors`. The returned objects
hold original Rust binding handles. Python equality compares the underlying
document occurrence, so separate Python wrappers of the same handle compare
equal. A `contextual_root` must come from the same document and selected plane.

Pass an optional `limits` dictionary to override `maxPositionCandidates`,
`maxPositionGroups`, or `maxPositionBufferedBindings`. Their defaults are
10,000, 1,000, and 8,192. `maxBindings`, `maxPropertyInspections`, and
`maxIdentityInspections` retain their independent meanings. A
`should_cancel` callback runs synchronously and must return a Boolean. It
should be bounded and avoid re-entering Resolve. Python exceptions from the
callback propagate after the Rust call stops.

This module exposes standalone read-only Resolve. It is built independently of
the public Python package and has no Query, Mutate, AEOS, or WASM entry points.

## Build and test

From `implementations/rust` with Rust 1.93.1 and CPython 3.12 or later:

```sh
PYO3_PYTHON="$(command -v python3)" PYO3_BUILD_EXTENSION_MODULE=1 \
  cargo build --locked --manifest-path experiments/sansa-positional/Cargo.toml \
  -p aeon-sansa-positional-python
```

On Linux use the generated `lib_aeon_sansa_positional.so`. On macOS use the
generated `lib_aeon_sansa_positional.dylib`. Copy that artifact under the
import filename `_aeon_sansa_positional.so` into a directory on Python's import
path to run the example. The tests load the original artifact by path:

```sh
AEON_POSITIONAL_EXTENSION="$PWD/experiments/sansa-positional/target/debug/lib_aeon_sansa_positional.so" \
  python3 experiments/sansa-positional/native-python/test_native.py
```
