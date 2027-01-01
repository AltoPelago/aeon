# AltoPelago AEON for Python

Native CPython bindings for the Rust AEON implementation. The package covers
compilation, canonical formatting, JSON-profile materialisation, AEOS
validation, and Telex transport operations.

```python
import altopelago.aeon as aeon

result = aeon.compile('name:string = "Sofia"')
result.require_ok()
print(result.events)

encoded = aeon.compile_to_telex('name:string = "Sofia"')

loaded = aeon.load_text('name:string = "Sofia"')
loaded.require_ok()
print(loaded.document)

canonical = aeon.canonicalize('name:string="Sofia"')
decoded = aeon.load_telex_text(encoded).require_ok()
```

## Header and prose defaults

The public compilation, canonicalization and load functions default to
`target="header-prose"`. The source writer preserves an absent header and
omitted datatypes. `compile_to_telex` emits tagged Telex 2 with complete
`aeon.document.v1` projection, including header fields. The corresponding
Telex readers and canonicalizer reject a different edition.

```python
source = ':title = "Cover"\ntitle = >`  Hello`'
result = aeon.compile(source).require_ok()
assert result.header_present
wire = aeon.compile_to_telex(source)
assert aeon.load_telex_text(wire, scope="full").require_ok().document == {
    "header": {"title": "Cover"}, "payload": {"title": "Hello"}
}
```

Inspect `header_present` and `event.source_plane` before migrating data.
For example, `aeon:header = { ... }` can become ordinary payload. On failed
compilation and historical calls `header_present` is `None`. For historical
replay use `target="legacy"` on each call, including Telex 1 reads and
body-only writes. There is no automatic retry or Film endpoint.
The separate `pytonic` facade and its SANSA operations still use only
historical source syntax. Keep revised documents on the top-level API.

## Materialization and validation

`load_text()` and `load_file()` return a `LoadedDocument` containing the
materialised value together with compile, finalisation, and optional AEOS
validation reports. Pass a JSON or AEON schema contract through `schema=` to
validate during the same native operation, or its path through `schema_file=`.
`load_telex_text()` and
`load_telex_file()` provide the equivalent Telex path, while
`canonicalize_telex()` normalises a stream without materialising it.

The development AEOS property-selector profile is available through
`load_telex_text(..., schema=...)` and `load_telex_file(..., schema=...)`.
Inspect the returned `.validation` separately from finalisation, especially for
node values outside the strict JSON profile. Native-source `load_text` and
`load_file` retain their property-selector denial. The portable profile uses
intrinsic node tags, direct child paths, and a private validation-wide
inspection allowance;
see the [profile and target boundaries](../../../../docs/aeos-property-selectors.md).
The loader's existing schema-contract format retains its resource-policy
restriction, so this API uses the default allowance.
This loader does not introduce a Query API. The existing native Pytonic
`Document.query()` separately admits properties, as described below; pure Python
has no Query evaluator and WASM gains no Query API. See the
[provider/host matrix](../../../../docs/property-selector-support.md).

Materialisation deliberately uses AEON's JSON output profile. Values that are
not losslessly representable in JSON (including symbols) fail in `mode="strict"`
and become strings with retained warnings in `mode="loose"`. The package does
not currently replace those values with Python-specific scalar wrappers.

The public API is the `altopelago.aeon` Python facade. The
`altopelago.aeon._native` extension is private and may change between releases.

The package supports non-free-threaded CPython 3.12 through 3.14. It
does not run the WebAssembly build and it does not silently fall back to the
repository's pure-Python reference implementation.

For historical source only, the opt-in `pytonic` facade exposes
immutable views over the shared Rust document graph without passing through
JSON materialisation:

```python
from altopelago.aeon import pytonic

document = pytonic.loads('''
status = |approved|
orders = [{ id = "A-100", status = |approved| }]
''')
status = document["status"]
print(status.address)        # $.status
print(status.value.kind)     # SymbolicLiteral
print(status.value.decoded)  # approved

result = document.query("""
from $.orders.*
where .status == |approved|
select { id = .id status = .status }
""", max_result_records=100)
if result.ok:
    for record in result.results:
        print(record.candidate.address, record.value["id"][0].value.decoded)
```

Bindings retain datatype, identity, source plane, attributes, provenance,
lineage, and exact canonical scalar payload where supplied. `pytonic` also
evaluates stable SANSA Query through the shared Rust runtime. Selected
document values remain `Binding` views; derived scalar and object values use
immutable `QueryScalar` and `QueryObject` wrappers. Structural values returned
by functions such as `fallback(...)` use `QueryContainer`, whose recursive
payload remains accessible without JSON materialisation. Query failures are
returned as structured `SansaDiagnostic` values, including policy and budget
context.

Dynamic `path(...)` activation is disabled by default. Callers may opt into
the Rust runtime's constrained policy with `activation_roots`, an explicit
`activation_selectors` allow-list, and optional activation depth and binding
ceilings. The unrestricted trusted-activation mode is intentionally not
exposed to Python. Child identity activation requires the explicit
`child_identity` selector feature and a permitted canonical structural parent
root before scanning; an allowed child alone cannot authorise a sibling scan.
Ordinary and activated identity reads share the existing default 10,000 Query
inspection budget. This first slice rejects parent traversal and qualifiers in
identity activation and keeps mutation/precondition admission separate.

Experimental mutation planning uses structured dictionaries:

```python
result = document.plan_mutation({
    "op": "replace", "target": "$.status",
    "value": pytonic.scalar("symbol", "held"),
})
if result.ok:
    plan = result.plan
    operation = plan.operations[0]
    print(operation.target.canonical_address, operation.value.family)
    aeon_target = plan.validate_target("aeon")
    json_target = plan.validate_target("json-compatible")
```

The surface supports exact `create`, `replace`, `remove`, ordered `insert`
and same-container `move`. Create uses `parent` and `name`; replace/remove use
`target`; insert/move use `container`; move also uses `source`. Ordered placement
is `"first"`, `"last"`, or `{"kind": "before"/"after", "anchor": "$.items[0]"}`.
For a batch, pass `{"operations": [...], "preconditions": [{"expression":
". == 1", "target": "$.count"}], "provenance": {...}}`. Operation provenance
is also supported and remains inert data.

Plans and all their views are frozen. Targets expose original and canonical
addresses, representation kind and a `binding` that retains the source snapshot.
Operations retain value intent, anchors and provenance. Preconditions, warnings
and diagnostics remain inspectable tuples. Plan views remain valid after the
original `Document` variable is dropped; plans cannot be constructed or pickled
as replayable artifacts. Planning does not change the document.

Values cross directly into Rust as `None`, bool, exact int, float, str,
ordered dict, list or tuple. Ordinary strings are never parsed as AEON or SANSA.
Existing scalar `binding.value` and `QueryScalar` descriptors preserve their
native families. `pytonic.scalar(family, canonical, *, semantic_type=None)`
constructs a `QueryScalar` explicitly. Families are `string`, `finite_number`,
`boolean` (`"true"`/`"false"`), `toggle`, `hex`, `radix`, `encoding`, `separator`,
`symbol`, `sansa_address`, `date`, `time`, `datetime`, `wtc`, `clone_reference`,
`pointer_reference`, and `explicit_null`. Only radix accepts `semantic_type`,
for metadata such as `"radix[16]"`. Exact decimals use `finite_number` text;
Python floats already have Python's native precision. Derived values are
inspected through `QueryScalar`, `QueryObject` and tuples; no JSON conversion
occurs. Structural `Value`/`QueryContainer` descriptors are not accepted as
mutation scalars: supply explicit nested dictionaries/lists/tuples instead.

`plan_mutation` accepts `scope` (`payload`, `header`, `full`), `profile`,
`plan_id`, `max_bindings` (default 100,000), `max_position_index` (999,999), and
a `budget` dictionary with `max_operations` (10,000), `max_preconditions`
(1,000), `max_value_nodes` (100,000), `max_value_depth` (128) and
`max_string_length` (1,048,576). Python conversion has independent safety
ceilings of 128 nested levels, 100,000 value nodes and 16 MiB cumulative UTF-8
payload bytes, plus 100,000 operations/preconditions. Byte accounting is shared
across values (including typed descriptors), object keys, provenance, request
text fields and plan ID, and is checked before copying text or cloning typed
descriptors into the request.
Repeated references count on every occurrence. Raising a planner budget
does not disable these conversion ceilings. Malformed Python envelopes and
conversion failures raise `TypeError`/`ValueError`. SANSA planning failures
return `MutationResult(ok=False, plan=None)` and structured errors.

Target validation runs separately and returns `MutationValidation` with `ok`
and `errors`. It checks representability and does not grant schema approval or
authorization. The shared SANSA target grammar accepts Core's reduced-date
datetime/WTC payloads, such as `2024-T10:&Europe`, and preserves authored
fractional precision and second 60 without imposing GP/schema limits.
Temporal relations involving clock-bearing reduced dates conservatively remain
incomparable; their disjoint calendar completion sets are not yet evaluated.

`document.sansa_capabilities.mutate_plan` and `mutate_target_validation` report
`"experimental"`, while `mutate_apply` reports `"not_exposed"`. Local spaces,
Transform, Instruction, policy filtering and apply are not exposed. Inspect
the capability fields for the individual surfaces.

## Reference-safe canonical ordering

The installed native package defaults to the same reference-safe contract as the
independent TypeScript, Rust, and pure-Python writers:

```python
text = aeon.canonicalize("d=3\nc=2\nb=~c\na=1", ordering="reference-safe-v1",
                         max_ordering_edges=1_000_000, max_attribute_depth=1)
# Body order: a, c, b, d. The output has no header.
```

This calls the Rust canonical API directly, with Python's interpreter lock
released during native work. It validates authored Core references before
sorting, preserves reference intent, metadata ownership and indexed positions,
and revalidates emitted text. It does not evaluate references or approve
profiles/schemas. In particular, this does not impose GP temporal/radix policy.

`max_ordering_edges` caps distinct projected dependency edges;
`max_attribute_depth` bounds authored/output metadata and reference traversal.
Both are keyword-only, non-negative integers up to `2**53 - 1`; booleans are
not accepted. Unknown ordering names and invalid options raise `ValueError`.
Source/ordering failures raise the existing `CompileError` with structured
diagnostics and no partial text. Success returns `str`, as before.

Omitting `ordering` selects `"reference-safe-v1"`. Use `target="legacy"` for
historical reference-safe output, including the synthetic default header.
Only that target accepts `ordering="lexical-v1"`, which skips authored-reference
validation and validates the limit options without applying them. Keep hashes
and signatures tied to their original canonical contract.

Call `aeon.canonicalize_with_newline_warnings(source)` to receive
`(text, warning)`. The optional `CanonicalWarning` includes the code, message and
source span of the first decoded string or string clarifier containing CRLF or
bare CR. It shares the canonical bytes, options and error behavior of
`aeon.canonicalize(source)`.

## Local development

Create and activate a virtual environment, install maturin, and then run:

```bash
maturin develop --release
python -m unittest discover -s tests
```

The wheel includes read-only native API stubs and a `py.typed` marker. To check
the typed mutation example against the installed package (also run by the
Python Wheels verification workflow):

```bash
python -m pip install mypy==1.19.1
python -m mypy --strict tests/typing/mutation.py
```

`compile()` copies the input into Rust before releasing Python's interpreter
lock. Its returned frozen, slotted native value objects own their Rust strings
and create Python scalar values on property access; nothing borrows compiler
storage. `compile_to_telex()` follows the same input-copy rule and returns
Python-owned `bytes`; on its successful path it does not materialize an object
for every AES event.

The crate disables Cargo's default library test target because an extension
module is not an embedded-Python executable. The repository's `ci:rust` task
still checks and lints this crate and sets `PYO3_BUILD_EXTENSION_MODULE=1` when
Cargo is explicitly asked to build every test target. Behavioral tests run
against an installed wheel.

## Property address literals (0.17 source line)

The Core port accepts `&key("...")` / `&tag("...")` in inert SANSA values through
the existing native compile, canonicalization and Telex entry points. It reuses
the pinned standalone SANSA Addressing engine. Escapes, quoted whitespace/comment
characters, canonical payloads and SansaAddressLiteral kinds survive the existing
native event/value ABI. Clone/pointer targets remain structural paths.

This literal representation port adds no native Resolve API. The separate direct
Pytonic Query integration is described below; address activation remains closed
to properties. No Python callback facet or public mutable counter/session is
marshalled into Rust. The separate pure Python
`aeon.sansa` resolver supplies its own explicitly capable namespaces. Profile,
platform and affected cost qualification, official release and deployment remain
separate gates. The literal integration does not promote capability/profile or
CTS statuses; package versions/delivery follow the independent release flow.


### Experimental property Query

The existing native `Document.query()` is explicitly admitted to the coordinated
read-only property candidate. It uses the Rust SDK's authoritative document
namespace and shared evaluator: `.&key("name")` retains the current row's
originating scope, while explicit `?` starts a boundary at the row. `&tag`
matches a node's intrinsic tag. Under `<book("yes")>` the first child is at
`$.book[0]` and results retain the original binding views and structural addresses.
The Query evaluator remains part of the native Pytonic API.

`max_property_inspections` accepts finite integer-valued Python ints/floats
(default/None:10,000; range0..1,000,000). Integral1.0 and signed zero normalize
to1 and0. Booleans, non-finite/fractional/negative/out-of-range values, strings
and arbitrary objects raise `ValueError` before execution, without invoking
conversion hooks. The allowance is shared across all clauses;
separate public calls receive fresh state. Checked Query failures return no
partial records. `SansaDiagnostic.property`, selector index, budget, limit and
observed fields retain property failure accounting. Literal activation, mutation,
Instruction/SO and references remain closed to properties. Publication follows
normal QA/source/artifact gates; deployment remains held. No new full-profile,
platform or performance qualification follows from this API guide.

## File input budgets

`load_file` and `load_telex_file` accept a keyword-only `max_input_bytes`
(non-negative integer or None). Source reads are unbounded by default. The
Telex reader always applies the native codec ceiling (67,108,864 bytes by
default), even if a higher allowance is requested. With a limit N the file
reader reads at most N + 1 bytes before UTF-8 decoding or legacy newline
translation. Overflow raises `ValueError` with `INPUT_SIZE_EXCEEDED`, before
constructing a loaded document. This is a raw document file budget. It does
not cover schema files, already buffered text, or subsequent allocations.

## Building a source distribution offline

The sdist includes the workspace lock and a subset of workspace crates.
Use a writable fresh extraction with the locked Cargo dependencies staged
(including prereleases), CPython 3.12–3.14, pip and the build backend from
`pyproject.toml` installed. From the extracted root run

```sh
export CARGO_NET_OFFLINE=true
cargo metadata --offline --format-version 1 > /dev/null
cargo metadata --offline --locked --format-version 1 > /dev/null
python -m pip wheel --no-index --no-deps --no-build-isolation .
```

The first command after export lets Cargo prune unused workspace entries.
Compare retained package names, versions, sources and checksums with the
shipped lock before relying on the build. A locked first invocation on the
unpruned workspace lock is unsupported. Keep the repository lock unchanged.
