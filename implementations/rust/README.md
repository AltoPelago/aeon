# AEON Rust Implementation

For revised AEON 1.0, see [writing a revised document](../../docs/implementations/header-prose-consumers.md#writing-a-revised-document).
Examples using `aeon:` directives describe the historical reader.

Rust workspace for the AEON implementation effort.

Current crate/workspace line: `0.22.0-rc.2`.
This is the implementation/package version, not the AEON language version.
See [`VERSIONING.md`](../../VERSIONING.md).

Authority surfaces:

- this workspace is the Rust implementation surface
- normative AEON specification authority lives in [`aeonite-org/aeonite-specs`](https://github.com/aeonite-org/aeonite-specs)
- cross-implementation conformance authority lives in [`aeonite-org/aeonite-cts`](https://github.com/aeonite-org/aeonite-cts)

## Goal

The Rust implementation is intended to validate that the current AEON v1 specs and CTS are strong enough to support a third independent implementation without copying TypeScript-specific structure.

Its first job is conformance, not feature breadth.

The current Rust work also makes one boundary explicit:

- `spec + CTS` are enough for the semantic core
- TypeScript CLI contract tests are still important for full user-facing CLI parity

## Header and prose reader and output

The local Rust Core, SDK, Finalize, canonical writer and CLI `check`, `inspect`,
`finalize` and `fmt` use the revised AEON 1.0 header and prose grammar by
default. Selection applies to the whole document. Use `--target legacy`,
`CompileOptions::legacy()`, `aeon_core::legacy` or `aeon_canonical::legacy` for
historical replay. Recovery requires the historical grammar. The CLI commands
`bind`, `integrity` and `inspect-cases`, the limits bootstrap and the Sofia
WASM adapters retain their historical contracts. See the [native Python
guide](crates/aeon-python/README.md) for its own target selection.

`aeon_core::compile` and the SDK loaders require both the effective policy and
any authored mode claim to succeed. For an inspection with separate outcomes,
use `aeon_core::header_prose` or its SDK re-export
`altopelago_aeon::header_prose`. A missing header remains absent.
`aeon:header = { ... }` can parse as a body binding in the revised grammar.
Check header presence and values when migrating input.

Core, the SDK and the CLI use the same staged `altopelago-aes-telex`
`0.6.0-rc.1` codec. The default wire format is tagged Telex 2. CLI
`inspect --telex` exports the body by default. Add `--include-headers` for
the complete document. Use `--target legacy` on both the historical source
export and the matching `telex` command for Telex 1. The [SDK
guide](crates/aeon-sdk/README.md) lists the Rust replay controls.

```rust
use altopelago_aeon::{BehaviorMode, CompileOptions, header_prose::Reader};

let mut reader = Reader::new(CompileOptions {
    mode: Some(BehaviorMode::Transport),
    ..Default::default()
});
reader.push(b":mode=|strict|\r\nsummary=>`  First\r");
reader.push(b"\n    Second`");
let doc = reader.finish_frame();
assert!(doc.error.is_none());
assert_eq!(doc.declared_mode, Some(BehaviorMode::Strict));
assert_eq!(doc.claim, "failed");
assert!(doc.aeos_gate().is_err());
let body = doc.project_body().expect("valid under external transport");
assert_eq!(body[0].kind, "ProseLiteral");
assert_eq!(body[0].value.as_deref(), Some("First\n  Second"));
```

Use `inspect`, `inspect_bytes` or `inspect_utf16` for one document. The framed
reader validates UTF-8 incrementally, retains the source and parses at frame
end. Leave `CompileOptions.mode` unset to honor the authored declaration.
Inspection reports discovery, version support, effective validation and the
independent claim check. `native_events()` includes attributes and indexed
children. Look up each native path in `locations` for the original byte spans.
`project_document()` preserves both planes and datatype omission.
`Record::prose` and `Record::convert_prose` construct from decoded text.
`validate_records` checks established records without repairing them.

```sh
cargo run -p aeon-cli --bin aeon-rust -- check file.aeon
cargo run -p aeon-cli --bin aeon-rust -- finalize file.aeon --map --scope full
cargo run -p aeon-cli --bin aeon-rust -- inspect file.aeon --json --annotations --portable-aes --include-headers
cargo run -p aeon-cli --bin aeon-rust -- fmt file.aeon
cargo run -p aeon-cli --bin aeon-rust -- fmt --gp-covered file.aeon
cargo build --locked -p aeon-cli --example cts_header_prose
```

The workspace crate `aeon_canonical::header_prose` exposes `canonical_bytes(&doc)`
and `gp_covered_bytes(&doc)`. Both require a successful inspection and a verified
or absent mode claim. A successful empty document returns zero bytes.
GP output excludes a validated final body envelope before ordering and layout.
It provides the hash input only. The CLI rejects `--gp-covered` with `--write`.

Use `reconstruct_document(&records)` for a complete, losslessly representable
projection in input order, or `reconstruct_bytes(&records)` for canonical output.
Reconstruction checks that the result projects back to exactly the same records.
The compiled Rust WASM and CPython modules expose `canonical_header_prose`
and `gp_covered_bytes` with a UTF-8 byte buffer and optional `mode` and
`max_value_nesting_depth` arguments. Both return bytes or raise an error.

Use `target/debug/examples/cts_header_prose` with the protocol v2 Core,
annotations, AES and canonical development lanes. It also handles the GP
operation of the downstream integrity lane. For tagged Telex 2 and Film 2, call
`doc.tagged_stream(true)` for the supplied document or `false` for its body.
Use the staged AES provider's `v2::write_telex` or `v2::write_film` with
`Nodes::Tagged`. After decoding, `header_prose::tagged_document(&stream)`
checks the complete document context before reconstruction. Version 1 writers
cannot export prose. See the [cross-runtime commands](../../conformance/README.md)
for provider selection and exact coverage.

## Document header mapping

The Rust Telex exporter and source document graph use the revised header
mapping. Both `:poem = 1` and
`:aeon = { poem = 1 }` project to `header=$.poem`. The quoted body key
`"aeon:poem"` remains `path=$.["aeon:poem"]`. The named legacy compatibility
adapter and explicit migration projector retain their older mapping for callers
that select them. Film 2 uses the same header addresses as Telex 2.
The address plane is carried in the Film record control bit. Portable JSON
inspection with `--include-headers` preserves the same literal member names.

## Experimental header cutover source proof

The [Rust source projection experiment](experiments/header-cutover-source/README.md)
checks the pinned AEON header address change against experimental AES CTS 0.1.
It stays outside the publishable crates and exercises explicitly pinned
legacy/revised migration paths.

## Toolchain

- MSRV: Rust `1.93.1`
- Edition: Rust `2024`

## Phase 1 Target

Initial Rust deliverables:

- Core compile pipeline
- CTS adapter support for `core`, `aes`, `annotations`, and `aeos`
- canonical formatting
- practical Rust CLI with `inspect`, `fmt`, and `finalize`

## Guidance

Start with these documents:

- [`docs/implementations/implementation-guideline.md`](../../docs/implementations/implementation-guideline.md)
- [`specs/02-implementation/rust/rust-implementation-checklist.md`](../../specs/02-implementation/rust/rust-implementation-checklist.md)
- [`specs/02-implementation/rust/rust-restart-note.md`](../../specs/02-implementation/rust/rust-restart-note.md)
- [`cts/README.md`](../../cts/README.md)

## Status

This workspace is now an active implementation rather than a placeholder scaffold.

The current crates include:

- `aeon-sdk`
- `aeon-document`
- `aeon-core`
- `aeon-annotations`
- `aeon-aeos`
- `aeon-canonical`
- `aeon-finalize`
- `aeon-cli`
- `aeon-python`
- `aeon-wasm`

The release workspace pins the tagged-node AES Telex and SANSA runtime
registry versions in `Cargo.toml` and `Cargo.lock`.
The `altopelago-aeon` facade's optional `sansa` feature adapts the immutable document graph to
stable SANSA Address, Resolve, and Query, plus experimental immutable mutation
planning and AEON/JSON target validation. Local spaces remain under host
control. See the facade and native Python READMEs for plan inspection and
the distinction between planning, representability and apply.

`experiments/sansa-positional` is a separate unpublished Cargo workspace for
[standalone positional Resolve](experiments/sansa-positional/README.md). It
uses a pinned SANSA source revision and its own lockfile.

The native address of `<extra>` in `:aeon = { <extra> }` is
`$.<"aeon">.extra`. The AES v1 document projection emits that node with
`header=$.extra` and `tag=extra`. Nested and body nodes keep
their decoded tag. A quoted node name `<"aeon:extra">` is a distinct literal
header member: its native address is `$.<"aeon">.["aeon:extra"]`, and the
current AES projection writes `header=$.["aeon:extra"]` with
`tag=aeon:extra`.

Current verified status:

- `core` CTS: green
- `aes` CTS: green
- `annotations` CTS: green
- `aeos` CTS: green
- `canonical` CTS: green
- promoted fail-closed Core semantics (`DUPLICATE_CANONICAL_PATH`, `HEADER_CONFLICT`, strict untyped toggle rejection) now live in shared CTS too
- exact Rust-side CLI contract tests cover `check`, `fmt`, `inspect`, `finalize`, `bind`, `doctor`, and `integrity`
- a first Rust stress-smoke pass against the repository stress corpus exposed follow-up parser hardening work in:
  - slash-channel and unterminated structured comment handling
  - namespace and escaped quoted-key stress fixtures
  - multiline node-introducer parsing
  - trimticks mixed-whitespace parsing
- a follow-up hardening pass cleared those parser gaps
- the repository full-feature stress fixture now runs cleanly under the current shared three-mode contract
- production compile now uses the token parser directly
- the legacy raw parser and its comparison tooling have been removed
- post-removal verification remains green:
  - Rust stress smoke
  - strict `scenarios.aeon` check

Current CLI status:

- markdown and JSON `inspect`
- annotation variants for `inspect`
- `fmt`
- `finalize --json`
- `finalize --map`
- `finalize --max-materialized-weight <n>` for clone-expansion budgets
- `finalize --max-reference-depth <n>` for clone-resolution depth budgets
- minimal `bind --schema <schema.json|schema.aeos>`
- direct schema JSON validation for canonical metadata keys and required fields
- `bind --annotations` and `--sort-annotations`
- `bind --trailing-separator-delimiter-policy <off|warn|error>`
- `bind --datatype-policy allow_custom` and `--rich`
- explicit `bind --profile <id>` warning when profile processors are acknowledged but not executed
- `bind --contract-registry <registry.json>` for trusted schema/profile resolution from header IDs
- contract artifact existence and SHA-256 verification
- `integrity validate <file>` with plain and JSON output
- `integrity verify <file>` with canonical hash verification and JSON metadata
- `integrity verify <file> --public-key <path>` for Ed25519 signature verification
- `integrity sign <file> --private-key <path>` with JSON and `--write` output
- `integrity sign ... --replace`
- `integrity sign ... --include-bytes`
- `integrity sign ... --include-checksum`
- GP security convention insertion/merge on `integrity sign --write`
- `doctor [--json] [--contract-registry <registry.json>]`
- projected and loose-mode `bind` behavior
- `bind --max-materialized-weight <n>` for clone-expansion budgets
- `bind --max-reference-depth <n>` for clone-resolution depth budgets
- AEOS CTS adapter via `--cts-validate`
- `inspect --telex [--include-headers]` for AEON-to-Telex export
- `telex decode`, `telex canonicalize`, and `telex materialize` use tagged
  Telex 2 by default and accept Telex 1 with `--target legacy`. The header field selects the
  namespace, so `header=$.version` and `header=$.["aeon:version"]` remain
  distinct. Invalid documents produce no canonical output.

The AEOS candidate supports per-parent selector presence with
`required: true` on every eligible selected parent and inclusive selector match bounds from 0 through 2,147,483,647.
Use `find_at_least: 1` to require at least one match. The Rust SDK and native Python extension use this validator.

Implementation note:

- AEOS reference-form behavior is part of shared conformance.
- `--max-materialized-weight` is an implementation/runtime control, not a Core or AEOS language guarantee.
- `--max-reference-depth` is an implementation/runtime control, not a Core or AEOS language guarantee.
- the Rust SDK can now load AEOS schema documents directly from `.aeos` and project them into the internal `Schema` model before validation.
- Core exposes additive `compile_to_telex` and `export_telex` APIs while retaining the native event workflow.
- Core exposes `adapt_rust_assignment_events_to_portable_aes` for the named
  `aeon.rust.assignment-events.v0-to-aes.events.v1` compatibility result; it
  returns strict portable events plus semantic, record, and provenance fidelity
  evidence. The compatibility options carry the separate compile-result header
  when the document projection is selected. Native offsets are UTF-8 bytes and
  columns count Unicode scalars. Optional exact `source_bytes` derive a
  portable lowercase `sha256:` origin and retain independently proven byte
  spans; invalid UTF-8 or ranges fail closed. Anonymous sequence occurrences
  in the v0 assignment-event contract retain origin-only evidence because their
  inherited owner spans are not occurrence-exact.
- Native assignment events carry a `SourcePlane::Header` or
  `SourcePlane::Body` occurrence marker. It is inherited by expanded inline
  descendants and lets adapters, AEOS, and finalizers distinguish a quoted
  body key such as `"aeon:mode"` from an actual header without making the key
  spelling part of plane identity.
- the Rust SDK exposes `load_telex_str`, `load_telex_file`, and `write_telex`; complete streams are validated and materialized directly from flat AES records.
- AEOS accepts Telex records without treating structural identities as path segments, including attribute-space selection and flat-container cardinality.
- the Rust/WASM bridge exposes Telex validation, completeness, canonicalization, and direct materialization.

Run the starter test suite with:

```bash
cd implementations/rust
cargo test
```

The native Python package lives in `crates/aeon-python`. It is a mixed
PyO3/maturin project whose public import is `altopelago.aeon`; the generated
`altopelago.aeon._native` module is private. Its behavioral suite runs through
an installed wheel rather than an embedded-Python Cargo test harness. See the
crate README for local build and ownership details.

## Reference-safe canonical ordering

The internal `aeon-canonical` crate defaults to the same `reference-safe-v1`
ordering as TypeScript and Python.

```rust
use aeon_canonical::{CanonicalOrdering, CanonicalizeOptions, canonicalize_with_options};

let result = canonicalize_with_options("d=3\nc=2\nb=~c\na=1", &CanonicalizeOptions {
    ordering: CanonicalOrdering::ReferenceSafeV1,
    ..CanonicalizeOptions::default()
});
assert!(result.errors.is_empty());
// Canonical body order: a, c, b, d.
```

This validates references in authored order, then emits the smallest eligible
decoded key at every sortable scope. Header fields, root and object bindings,
and metadata entries are sorted. List, tuple, and node-child positions remain
unchanged. Core validates the source and its declared mode before rendering.
References keep their authored targets. Schema validation remains separate.

`limits` supplies Core source limits. `max_ordering_edges` caps distinct
projected edges and defaults to 1,000,000. Failures return diagnostics and empty
text. Use `aeon_canonical::legacy` for `CanonicalOrdering::LexicalV1` or
replays of the historical canonical CTS 0.4 grammar. The existing native Python
and WASM adapters retain their own pinned source contract.
Integrity event hashing and SDK Telex canonicalization use their own contracts.

Numeric datatype clarifiers now retain exact value-number semantics in all
independent writers; the parity corpus covers large integers, decimals and
exponents, including nested datatype descriptors. Authority/default promotion
remains a separate review gate.

For an opt-in newline advisory, call `canonicalize_with_newline_warnings` for
the usual result and an optional warning with the source span of the first
decoded string or string clarifier containing CRLF or bare CR. The Rust
formatter enables this with `aeon-rust fmt --warn-newlines` and writes the
advisory to stderr. Canonical bytes and exit status are independent of the flag.

## CTS

Run the revised node model candidate lanes for Core, portable AES, canonical
source, and SDK SANSA Address Resolve:

```bash
cd implementations/rust
python3 tools/run_cts.py
```

Run selected lanes:

```bash
cd implementations/rust
python3 tools/run_cts.py node-model-core node-model-sansa
```

Run historical published lanes from the implementation revision they qualify.
The `core` and `aes` lane names select immutable Core 0.7 and AES projection
0.7, and `canonical` selects immutable canonical 0.5. For the previous Core
and AES targets, see the [0.17.0 release input record](../../docs/releases/cts-0.17.0-rc.2.json).

The wrapper resolves manifests from the sibling `aeonite-org/aeonite-cts`
checkout via `AEONITE_CTS_ROOT` and builds the locked Rust CLI before running
the selected CLI lanes. The SANSA lane runs the Rust SDK test directly.

For parser hardening work, a local `cargo-fuzz` workspace now lives under:

- `implementations/rust/fuzz`

See [`fuzz/README.md`](./fuzz/README.md) for the current fuzz targets and run instructions.

Run Sofia's opt-in native-stack independence stress gate from the repository
root with:

```bash
npm run test:sofia:deep-stack
```

The gate drives Sofia alone through 16,384 nested value-container,
attribute-object, node, and datatype frames. It is intentionally excluded from
the ordinary debug test suite and runs in an optimized, single-threaded test
process.

For direct CLI benchmarking, prefer the built release binary over `cargo run`.
The repository benchmark helper is:

```bash
python3 scripts/bench-cli.py \
  --cwd implementations/rust \
  --timeout 15 \
  -- ./target/release/aeon-rust check /tmp/example.aeon
```

## macOS Release Binary Note

On this machine, the Rust release binary can be emitted in a `linker-signed`
state that hangs before `main()` runs, even though the debug binary works.

If `./target/release/aeon-rust help` hangs but `./target/debug/aeon-rust help`
works, re-sign the release binary ad hoc:

```bash
```

This produces a plain ad-hoc signature and has been sufficient to restore
normal startup on macOS in local testing.
