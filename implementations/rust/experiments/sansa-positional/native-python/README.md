# Experimental CPython positional Resolve

This unpublished extension calls the experimental Rust positional host from
CPython through the `_aeon_sansa_positional` module. Build it from the checkout
using the parent experiment's SANSA source pin and lockfile.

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

`Document(source)` takes a built-in `str` and compiles AEON source into an
immutable payload snapshot. The optional `scope` accepts the built-in strings
`"payload"` and `"header"`, with `None` selecting the payload. Invalid argument
types raise `TypeError`. Unsupported scope names and compilation errors raise
`ValueError`. Snapshot construction is separate from the Resolve allowances.

`parse_positional_address` takes a built-in `str`. `Document.resolve` also
accepts a `PreparedAddress` from the parser. These entry points reject source
subclasses with an invalid-address diagnostic. Prepared addresses are immutable
and can be reused with different documents. Pass `max_position_index` as a
nonnegative built-in `int` within the safe integer range to choose a different
index ceiling for a prepared address. An invalid ceiling raises `ValueError`. The parser returns portability
warnings separately. Parse offsets count UTF-8 bytes. Direct text Resolve uses
the portable index ceiling.

A successful Resolve returns `ok`, `bindings` and `diagnostics`. A Resolve
failure returns an empty `bindings` list and `errors`. The returned objects
hold original Rust binding handles. Python equality compares the underlying
document occurrence, so separate Python wrappers of the same handle compare
equal. The optional `contextual_root` accepts a native `Binding` or `None`. Other
types raise `TypeError`. A contextual `?` address requires a binding from the same
document and plane. Absolute addresses always use the document root.

Pass an optional built-in `dict` as `limits` to override
`maxPositionCandidates`, `maxPositionGroups`, or `maxPositionBufferedBindings`.
Their defaults are 10,000, 1,000, and 8,192. `maxBindings`,
`maxPropertyInspections`, and `maxIdentityInspections` retain their independent
meanings. Limit names and values use built-in `str` and `int` types. Invalid
dictionary shapes or names raise `TypeError`. Invalid allowances return Resolve
diagnostics. `should_cancel` accepts a synchronous callback or `None`. Invalid
arguments produce a Resolve diagnostic. Keep the callback bounded and avoid
re-entering Resolve. The callback must return a `bool`. Other return types raise
`TypeError`. Python exceptions propagate after the Rust call stops.

The experimental module exposes standalone read-only Resolve and builds
independently of the public Python package.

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
case "$(uname -s)" in
  Darwin) aeon_positional_suffix=dylib ;;
  Linux) aeon_positional_suffix=so ;;
esac
export AEON_POSITIONAL_EXTENSION="$PWD/experiments/sansa-positional/target/debug/lib_aeon_sansa_positional.$aeon_positional_suffix"
python3 experiments/sansa-positional/native-python/test_native.py
```
