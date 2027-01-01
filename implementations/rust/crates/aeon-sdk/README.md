# AltoPelago AEON for Rust

`altopelago-aeon` is the public Rust facade for compiling, validating, and
loading AEON documents. Its source APIs default to the revised AEON 1.0
header and prose grammar. Choose `CompileOptions::legacy()` for historical
source replay. Source loading never retries another grammar.

```rust
use altopelago_aeon::{FinalizeScope, LoadOptions, load_str};

let mut options = LoadOptions::default();
options.finalize.scope = FinalizeScope::Full;
let source = ":profile=\"example\"\ntext=>`\n  A  \n    B\n`";
let loaded = load_str::<serde_json::Value>(source, options)?;
assert_eq!(loaded.document["header"]["profile"], "example");
assert_eq!(loaded.document["payload"]["text"], "A  \n  B");
# Ok::<(), Box<dyn std::error::Error>>(())
```

The default scope is payload only. `loaded.compiled.header` distinguishes an
absent header from the empty object used by full JSON output. Use
`header_prose::inspect` to examine a failed authored declaration under an
external mode. Compilation and loading reject failed declarations before
schema validation and materialization. To load a symbolic mode field in JSON,
choose loose materialization. Strict JSON rejects lossy symbol conversion.

## Round-trip a document through Telex 2

`aeon_to_telex`, `write_telex`, `load_telex_str`, `load_telex_file` and
`load_telex_graph_str` use tagged Telex 2 by default. The export keeps
ordinary strings separate from normalized prose and preserves omitted
datatypes. Body-only export is the default. Select `include_headers` to
carry the `aeon.document.v1` projection and preserve both planes.

```rust
use altopelago_aeon::{
    CompileToTelexOptions, FinalizeScope, TelexLoadOptions, aeon_to_telex, load_telex_str,
};

let mut export = CompileToTelexOptions::default();
export.telex.include_headers = true;
let result = aeon_to_telex(":title=\"Note\"\ntext=>`  hello`", export);
let wire = result.telex.expect("valid source and wire");
let mut load = TelexLoadOptions::default();
load.finalize.scope = FinalizeScope::Full;
let loaded = load_telex_str::<serde_json::Value>(&wire, load)?;
assert_eq!(loaded.document["header"]["title"], "Note");
assert_eq!(loaded.document["payload"]["text"], "hello");
assert_eq!(loaded.parsed.records[1].get("kind"), Some("ProseLiteral"));
assert!(loaded.parsed.records[1].datatype().is_none());
# Ok::<(), Box<dyn std::error::Error>>(())
```

The loaders require a complete stream. A body projection leaves the header
unknown. Inspect `loaded.parsed.projection` before inferring header absence.
For configured limits use `aeon_to_telex_with_limits` and
`TelexLoadOptions::aeonic_limits`. An explicit `telex_limits` overrides the
codec limits even without a common limits document.

For Telex 1 replay set `export.compile = CompileOptions::legacy()` on source
export and `load.edition = TelexEdition::Legacy` on string or file input.
Use `write_telex_legacy` for historical records and
`load_telex_graph_str_legacy` for the graph. Readers reject other editions
without retrying.

## Load a profile contract

Read a trusted `.aeon` profile artifact and pass its source to
`profiles::load_profile_contract`. The loader validates the artifact as
plain Core v1 data. Use the returned policy for repeated compilation.

```rust
use altopelago_aeon::profiles::load_profile_contract;

let artifact = std::fs::read_to_string("aeon.gp.profile.v1.aeon")?;
let policy = load_profile_contract(&artifact)?;
let result = policy.compile("duration:symbol<time> = |1min|", Default::default());
assert!(result.errors.is_empty());
# Ok::<(), Box<dyn std::error::Error>>(())
```

Use `policy.compile_options(options)` to pass the loaded rules through
`LoadOptions::compile` or to the native compiler. The selected rules take
precedence over profile identifiers in document headers or compile options.
Explicit caller mode and datatype policy options override the corresponding
profile defaults. Profiles that omit `generic_admission`, including GP 1.0.0,
use Core's generic admission and still apply declared datatype semantics.
The loaded GP policy requires a declared rule for each clarifier-bearing
datatype. Collection, container, and capability declarations are available
as metadata.

From `implementations/rust`, test the official artifact against the opt-in
GP profile CTS. The runner verifies the artifact hash and version using the
specs registry.

```sh
cargo run --locked -p altopelago-aeon --example gp_profile_cts -- \
  /path/to/aeonite-specs/resources/contracts/v1 \
  /path/to/aeonite-cts/cts/profile/v1/gp-profile-cts.v1.next.json
```

## Load a complete Telex graph

```rust
use altopelago_aeon::{TelexLimits, load_telex_graph_str};

let wire = "telex.aes=2\n\npath=$.answer\nkind=NumberLiteral\nvalue=42\n";
let document = load_telex_graph_str(wire, &TelexLimits::default())?;
let answer = document.payload().member("answer").expect("answer");
assert_eq!(answer.node().value(), Some("42"));
# Ok::<(), altopelago_aeon::TelexGraphError>(())
```

The graph exposes ordered decoded records, including opaque fields and
portable extensions, through `document.telex()`. Use `document.capabilities()`
to check provenance and semantic fidelity. Use `load_telex_str<T>` when
you need a deserialized Rust value.

## SANSA document projection

Property selectors are delivered through the authoritative document
facet for read-only Resolve/direct Query. The
[provider/host matrix](../../../../docs/property-selector-support.md) distinguishes
this from inert Core/WASM literals, native Pytonic Query, the selected portable
AEOS entrypoints and legacy host denials. Stable capability/CTS claims and
release qualification remain separate.

The `sansa_document` module projects an immutable `AeonDocument` as cheap,
cloneable binding handles. It retains attributes, node-head topology, datatype
metadata, references and lossless numeric lexemes. In the Rust full-document
graph, use `$.body.x` and `$.header.x` for identically named members.
The revised TypeScript namespace instead uses `$.x` and `$.<"aeon">.x`.
Select the payload or header scope to address that plane directly in Rust.

Enable the optional `sansa` feature to connect that graph to the independent
`altopelago-sansa-runtime` crate. The adapter then exposes stable SANSA Address,
Resolve, and Query without converting the document to JSON or reimplementing
Query inside AEON:

```toml
[dependencies]
altopelago-aeon = { version = "=0.22.0-rc.1", features = ["sansa"] }
```

For standalone positional Resolve, call
`altopelago_aeon::sansa_positional::resolve_positional_address` with the same
namespace and `ResolveOptions::default()`. For example,
`$.items.*&fromLast(2)` selects the second-to-last matching item. Each incoming
parent has its own ranked group. Options expose candidate, group, buffer,
binding, and property limits and cooperative cancellation. Query continues
to use the ordinary Address grammar.

```rust
use altopelago_aeon::sansa_document::{
    AeonNumericMaterialization, AeonSansaNamespace, AeonSansaScope, CompileOptions,
    runtime::evaluate::EvaluateOptions,
};

let namespace = AeonSansaNamespace::compile(
    "items = [{ sku = \"A-100\", qty = 2 }]",
    CompileOptions::default(),
    AeonSansaScope::Payload,
    AeonNumericMaterialization::Lossless,
)?;
let result = namespace.evaluate_query(
    "from $.items.*\nwhere .qty >= 2\nselect .sku",
    &EvaluateOptions::default(),
);
assert!(result.is_ok());
# Ok::<(), altopelago_aeon::sansa_document::DocumentError>(())
```

Local spaces remain host-mounted and are not invented by the document adapter.

With the tagged-node SANSA provider, the same feature supplies an
authoritative property facet for standalone `namespace.resolve_address(...)` and
direct read-only `namespace.evaluate_query(...)`:
`$.*&key("widget")&tag("widget")` selects the node declared by
`<widget("hello")>`. Its first value is at `$.widget[0]`, the same address as the
reference `~widget[0]`. In an indexed container, the node keeps its tag and is
addressed by its index. `runtime::resolve::ResolveOptions` provides
`max_property_inspections` (default 10,000, maximum 1,000,000).

Authorization uses the immutable document graph, selected plane, materialization
and per-occurrence scope ancestry. Contextual roots hide incoming keys; intrinsic
root tags remain visible. Tag matching reads the selected node's intrinsic tag.
Scope ancestry
has depth-dependent cost, which the logical inspection allowance does not bound.
No performance improvement or new allocation bound is claimed.

Query `.&key("item")` retains its row's originating scope; explicit `?&key("item")`
starts a boundary at that row. One private inspection allowance covers from, where,
ordering and select. Reentrant/public calls receive fresh allowances; outputs keep
original handles and canonical structural paths.

This does not admit property selectors into activation, mutation, AEOS
rules, exact lookup or references. The legacy Core parser/Resolve and actual
Python/native/WASM lexical/AST surfaces are separate ports. Full provider/profile
and resource qualification, owning review/main verification, release and deployment remain
pending; capability manifests and package versions are unchanged.

The same feature exposes experimental `namespace.plan_mutation(&request,
&options)` using the structured types in `runtime::mutate`. The returned
`AeonMutationPlanResult::Planned(plan)` retains the originating namespace and
document, including for an empty plan. `plan.plan()` provides immutable native
operation, target, anchor, precondition and diagnostic views;
`plan.validate_target("aeon")` or `plan.validate_target("json")` performs the
separate representability check. Contextual root handles must belong to the
same document snapshot and scope. Capability fields `mutate_plan` and
`mutate_target_validation` report `Experimental`, while `mutate_apply` reports
`NotExposed`.

Plans are current-process inspection objects. They do not alter the document
or establish schema or authorization approval. Their native target validator
accepts Core's reduced-date datetime/WTC forms, such as `2024-T10:&Europe`,
without imposing GP/schema limits on second 60 or fractional precision.
Temporal relations involving clock-bearing reduced dates conservatively remain
incomparable; their disjoint calendar completion sets are not yet evaluated.

Rust also omits spans for anonymous sequence occurrences because the current
native event model supplies only their owner's range; named bindings and node
heads retain their exact source spans.

The crate is part of the [AltoPelago AEON project](https://github.com/AltoPelago/aeon).

## File input budgets

`load_file` uses `options.compile.max_input_bytes` (unbounded by default).
`load_telex_file` applies the same codec selection as `load_telex_str`, including
the explicit whole-codec override, common policy and compatibility settings.
The default Telex cap is 67,108,864 bytes. With a cap N the file reader takes
at most N + 1 raw bytes before UTF-8 decoding. Overflow takes precedence over
malformed UTF-8 and reports the first observed excess byte, even on larger files.
The source error is `Compile` with `INPUT_SIZE_EXCEEDED`. Telex returns
`TelexSyntax` with counter `max_input_bytes`. These limits cover document input
only. Schema files, caller-owned strings and downstream allocations are separate.
