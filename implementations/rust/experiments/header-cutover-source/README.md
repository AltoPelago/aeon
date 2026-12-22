# Rust AEON source projection for the header cutover

This unpublished experiment joins the existing AEON Rust parser to the pinned AES
v1 header cutover reader. It projects complete AEON source into either the legacy
or revised portable header mapping while preserving a quoted body key as body
data. The ordinary AEON Rust exporter now uses the released AES 0.5.0 provider
and revised header mapping. This experiment retains explicit migration paths.

In a structured header, `<extra>` and `<"aeon:extra">` are distinct decoded
members. The revised mapping projects them to `header=$.extra` and
`header=$.["aeon:extra"]` respectively; the latter retains its literal
`aeon:` prefix and tag. A body key `"aeon:extra"` remains a separate `path`
record. The shared experimental CTS now covers this distinction under both
mappings, including the same-text quoted body binding and duplicate rejection.

The source call is `project_header_cutover_source(source, context, limits)`. Set
`core_revision` to `197989f5f30a7181dd57f794f4ffdb96ea02a127` and
`output_mapping_revision` to that proposal revision, the canonical AES revision
`08397dcbd5a77ab3357906befac4757b9c07496e`, or the legacy AES revision
`7a38fe417835c107e5a0539062120fdccb379bff`. Set `profile` to
`aes.complete.v1` and `projection` to `aeon.document.v1`. Both pins are checked
before source parsing. The result contains validated logical records and native
addresses. It omits source provenance and does not change the default exporter.
The bridge admits at most 32,768 source bytes and applies the caller's smaller
AES byte and event limits. It counts body events, their attributes, and the
retained header tree against the event allowance before materializing projected
records. The published AEON projection
layer may apply its own additional limits before final AES validation.

The experiment uses the released AES 0.5.0 crate for AEON's existing adapter and
pins the cutover AES provider to merge commit
`33c176eaaf63de7293760e0c41f1dd0daa81a349` for cutover validation and
Telex/Film carriers. The two crate identities are converted at a typed record
boundary; neither provider is inferred from source text.

From the AEON repository root:

```sh
cargo test --locked --manifest-path implementations/rust/Cargo.toml \
  -p aeon-header-cutover-source-experiment
cargo build --locked --manifest-path implementations/rust/Cargo.toml \
  -p aeon-header-cutover-source-experiment --example header_cutover_source_cts
```

From the pinned [experimental CTS checkout](https://github.com/aeonite-org/aeonite-cts/tree/bafd696b09c1b18b0b67e7ceca4fe2263be0e4b1), set `AEON_CHECKOUT` to the AEON checkout and run:

```sh
python3 runners/run_aes_header_cutover.py \
  --sut "$AEON_CHECKOUT/implementations/rust/target/debug/examples/header_cutover_source_cts" \
  --case structured-literal-prefix --case quoted-body-key \
  --case unquoted-shorthand --case structured-shorthand-equivalent \
  --case quoted-body-header --case literal-header-and-body \
  --case shorthand-and-body --case empty-header-member \
  --case named-header-ordinary-node --case named-header-literal-prefix-node \
  --case named-header-distinct-with-body --case named-header-duplicate-decoded-member \
  --case equivalent-header-spellings
```

The twelve `project-source` cases exercise 21 successful mapping runs through
source projection, canonical Telex and Film encoding, and carrier decoding.
The duplicate case rejects under both mappings without carrier output;
`equivalent-header-spellings` compares output bytes. The local
source fixture is `test-fixtures/header-cutover-source-0.1.json` and pins the CTS
suite SHA-256 `72b6d45807a6a7332bc226455e86f53766bb79efe7fade8e9896743695340a7e`.
The selected runner invocation makes 107 adapter calls.

## Full experimental candidate

The one-shot example also exercises the remaining candidate operations through
the pinned AES Rust provider: carrier admission under explicit input and route
mapping pins, record validation, record reprojection, Film layout inspection,
migration evidence admission, and staged Telex release. It uses the same bounded
CTS envelope and does not change the ordinary AEON exporter. The migration case
uses the CTS fixture's supplied digest and authentication outcomes; it does not
implement a signing scheme. Requests and responses are capped at 32,768 bytes;
an otherwise valid result that cannot fit is returned as a compact
`CTS_RESPONSE_LIMIT_EXCEEDED` adapter diagnostic.

Build the adapter as above, then run the complete candidate from the pinned CTS
checkout:

```sh
python3 runners/run_aes_header_cutover.py \
  --sut "$AEON_CHECKOUT/implementations/rust/target/debug/examples/header_cutover_source_cts"
```

At `aeonite-cts@bafd696b09c1b18b0b67e7ceca4fe2263be0e4b1`, the Rust adapter
passes all 37 candidate cases with 139 calls. The suite SHA-256 is
`72b6d45807a6a7332bc226455e86f53766bb79efe7fade8e9896743695340a7e`;
the runner SHA-256 is
`fbdc25160dad31558535bad3f3c4b5c68a9258f99b63c8e37744693c5155eab4`.
This is an experimental candidate result, not stable conformance or permission
to switch production writers. Source provenance remains omitted. Canonical
carrier adoption is a separate step. This test does not qualify a POEM or ADTP binding.
