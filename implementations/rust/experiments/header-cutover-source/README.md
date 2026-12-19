# Rust AEON source projection for the header cutover

This unpublished experiment joins the existing AEON Rust parser to the pinned AES
v1 header cutover reader. It projects complete AEON source into either the legacy
or revised portable header mapping while preserving a quoted body key as body
data. The ordinary AEON Rust exporters and publishable crates keep their released
AES provider and mapping.

In a structured header, `<extra>` and `<"aeon:extra">` are distinct decoded
members. The revised mapping projects them to `header=$.extra` and
`header=$.["aeon:extra"]` respectively; the latter retains its literal
`aeon:` prefix and tag. A body key `"aeon:extra"` remains a separate `path`
record. This distinction is covered locally; the shared candidate CTS has no
named-header-source vector yet.

The source call is `project_header_cutover_source(source, context, limits)`. Set
`core_revision` to `197989f5f30a7181dd57f794f4ffdb96ea02a127` and
`output_mapping_revision` to either that revision or the legacy AES revision
`7a38fe417835c107e5a0539062120fdccb379bff`. Set `profile` to
`aes.complete.v1` and `projection` to `aeon.document.v1`. Both pins are checked
before source parsing. The result contains validated logical records and native
addresses. It omits source provenance and does not change the default exporter.
The bridge admits at most 32,768 source bytes and applies the caller's smaller
AES byte and event limits. It counts body events, their attributes, and the
retained header tree against the event allowance before materializing projected
records. The published AEON projection
layer may apply its own additional limits before final AES validation.

The experiment uses the released AES 0.4.1 crate for AEON's existing adapter and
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

From the pinned [experimental CTS checkout](https://github.com/aeonite-org/aeonite-cts/tree/830e188a6b5bdfd418bdf149ecf1cd6c97be127f), set `AEON_CHECKOUT` to the AEON checkout and run:

```sh
python3 runners/run_aes_header_cutover.py \
  --sut "$AEON_CHECKOUT/implementations/rust/target/debug/examples/header_cutover_source_cts" \
  --case structured-literal-prefix --case quoted-body-key \
  --case unquoted-shorthand --case structured-shorthand-equivalent \
  --case quoted-body-header --case literal-header-and-body \
  --case shorthand-and-body --case empty-header-member \
  --case equivalent-header-spellings
```

The `project-source` cases exercise 15 mapping
runs, each through source projection, canonical Telex and Film encoding, and
carrier decoding; `equivalent-header-spellings` compares output bytes. The local
source fixture is `test-fixtures/header-cutover-source-0.1.json` and pins the CTS
suite SHA-256 `193fe9a5edbb4465daa23a154b30b8bf9c91a9c3b3a7ad9f6ec9447fcc7806a9`.
This is an experimental subset result, not stable conformance or permission to
switch production writers. POEM v1 and ADTP remain on hold.
