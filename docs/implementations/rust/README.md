# Rust Implementation

This section documents the Rust implementation as an implementation, not as the AEON language standard.

The pages here are informative. They describe the current Rust workspace structure, public crate entry points, CLI scope, and implementation-specific operational notes.

Related design note:

- [`api/sdk-proposal.md`](./api/sdk-proposal.md)

## Workspace

Rust workspace root:

- [`implementations/rust`](../../../implementations/rust)

Current workspace members:

- `aeon-sdk`
- `aeon-core`
- `aeon-annotations`
- `aeon-aeos`
- `aeon-canonical`
- `aeon-finalize`
- `aeon-cli`

Workspace/toolchain notes:

- MSRV: Rust `1.88`
- edition: Rust `2024`
- binary entrypoint: `aeon-rust`

Supply-chain notes:

- Rust dependencies are locked via `Cargo.lock`
- CI now runs both a RustSec advisory scan (`cargo audit`) and policy checks (`cargo deny`) in addition to build/test checks
- this workspace currently does not depend on a general-purpose HTTP client stack, which reduces exposure to the class of incident that drove the recent TypeScript hardening pass

## Public Library Surfaces

Core compile pipeline:

- crate: `aeon-core`
- primary entry point: `compile(input: &str, options: CompileOptions) -> CompileResult`
- related public types include `CompileOptions`, `CompileResult`, `AssignmentEvent`, `Binding`, `Value`, `CanonicalPath`, `Diagnostic`, and `DatatypePolicy`
- limits entry points: `load_aeonic_limits` and `aeon_compile_limits`
- limits types include `AeonicLimitsV1`, `LimitSetting`, and
  `AeonCompileLimits`

The limits loader validates the closed `altopelago.aeonic-limits.v1` format
under its fixed bootstrap policy. `inspect --limits-file <path>` applies its
normalized AEON compiler counters, with explicit CLI values taking precedence.
`max_clarifier_values` and `max_value_nesting_depth` are the canonical option
names; the former separator and nesting names remain compatibility aliases.

Canonical formatting:

- crate: `aeon-canonical`
- primary entry point: `canonicalize(source: &str) -> CanonicalResult`

This and the `fmt` CLI default to reference-safe ordering (canonical CTS 0.4).
The library's `canonicalize_with_options` retains explicit
`CanonicalOrdering::LexicalV1` for historical source bytes. The CLI exposes no
legacy-ordering flag; integrity event hashing/receipt verification is separate
and unchanged. See the [ordering guide](../../../implementations/rust/README.md#reference-safe-canonical-ordering).

Annotation extraction:

- crate: `aeon-annotations`
- primary entry points:
  - `extract_annotations(source: &str) -> Vec<AnnotationRecord>`
  - `sort_annotations(records) -> Vec<AnnotationRecord>`

AEOS validation:

- crate: `aeon-aeos`
- primary entry points:
  - `validate(envelope: &ValidationEnvelope) -> ResultEnvelope`
  - `validate_cts_payload(payload: &str) -> Result<String, String>`

Finalization/materialization:

- crate: `aeon-finalize`
- primary entry points:
  - `finalize_json(events, options) -> FinalizeJsonResult`
  - `finalize_map(events, options) -> FinalizeMapResult` supports [exact lookup and subtree iteration](../implementation-guideline.md#finalize-map-selection) on the returned map.
  - `from_aeon_str<T>(source, options) -> Result<T, MaterializeError>`
  - `finalize_into<T>(events, options) -> Result<T, MaterializeError>`

Application convenience layer:

- crate: `aeon-sdk`
- primary entry points:
  - `load_str::<T>(source, options) -> Result<LoadedDocument<T>, AeonLoadError>`
  - `load_file::<T>(path, options) -> Result<LoadedDocument<T>, AeonLoadError>`

CLI:

- crate: `aeon-cli`
- binary: `aeon-rust`

## CLI Scope

The Rust CLI is broader than the current Python CLI and is used as one of the repository’s independent implementation surfaces.

Documented current commands and capabilities include:

- `check`
- `inspect`
- `fmt`
- `finalize --json`
- `finalize --map`
- `bind`
- `doctor`
- `integrity validate`
- `integrity verify`
- `integrity sign`
- `--cts-validate`

For the most current supported flags and behavior details, use the workspace README and the command help from the binary itself:

```bash
cd implementations/rust
cargo run -p aeon-cli --bin aeon-rust -- help
```

## Build And Test

Run the Rust test suite:

```bash
cd implementations/rust
cargo test
```

Build the CLI:

```bash
cd implementations/rust
cargo build -p aeon-cli --bin aeon-rust
```

Build an optimized release binary:

```bash
cd implementations/rust
cargo build --release -p aeon-cli --bin aeon-rust
```

## CTS And Conformance

The Rust workspace is an active independent implementation and is currently used against shared CTS lanes.

Repository-level canonical parity harness:

```bash
bash ./scripts/canonical-cts.sh
```

Rust workspace README with current status and CTS notes:

- [`implementations/rust/README.md`](../../../implementations/rust/README.md)

Cross-language implementation guidance:

- [`docs/implementations/implementation-guideline.md`](../implementation-guideline.md)

## Operational Notes

The Rust workspace README also tracks a macOS-specific release-binary note for local ad-hoc re-signing when a release binary is emitted in a linker-signed state that hangs before `main()`.

Relevant helper:


## Boundary Note

- `specs/` defines AEON language and conformance requirements.
- `docs/` describes how the Rust implementation packages and exposes those rules.
