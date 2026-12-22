# Canonical AES header cutover CTS qualification

The TypeScript and Rust one-shot adapters each passed all 37 cases and 139
adapter calls against the opt-in canonical-pinned CTS 0.2 target. Each also
passed the historical proposal-pinned CTS 0.1 target (37 cases, 139 calls).

| Input | Exact revision |
| --- | --- |
| Canonical AES, Telex and Film contracts | `aeonite-specs@08397dcbd5a77ab3357906befac4757b9c07496e` |
| CTS target and runner | `aeonite-cts@f75737fa1f0ae697ac481c5f0cfa4fb80b51b8be` |
| Rust AES provider | `AltoPelago/aes@f1785beed9ebced5f19dd54bd2f74dfe2d3cebf9` |
| AEON base before this change | `AltoPelago/aeon@75ba43bdeeb5dcdf70147e957ecd9d7112c5a0f3` |

The canonical manifest SHA-256 was
`f4872246def33889badc97425fbe9270452b5094f9cc0e47b7c6f33842b96bb6`.
The suite SHA-256 was
`72b6d45807a6a7332bc226455e86f53766bb79efe7fade8e9896743695340a7e`.
The two separate JSON results were byte-identical (SHA-256
`d2e6a0e6aeefa6bbc72d290fe8d792a027ba824bc39158aca9d16d5217d967de`)
because their case statuses match. Both reported `candidate-passed` with
`stable_conformance_claim=false`.

From clean checkouts at the pins above, with `AEON`, `CTS` and `SPECS` naming
those roots:

```sh
cd "$AEON/implementations/typescript"
corepack pnpm install --frozen-lockfile
corepack pnpm --filter '@altopelago/aeon-aes...' build
corepack pnpm --filter '@altopelago/aeon-aes' test
cd "$AEON"
cargo build --locked --manifest-path implementations/rust/Cargo.toml \
  -p aeon-header-cutover-source-experiment --example header_cutover_source_cts
cargo test --locked --manifest-path implementations/rust/Cargo.toml \
  -p aeon-header-cutover-source-experiment
cd "$CTS"
python3 runners/run_aes_header_cutover_canonical.py --check
python3 runners/run_aes_header_cutover_canonical.py \
  --sut "node $AEON/scripts/aes-header-cutover-reader-cts.mjs"
python3 runners/run_aes_header_cutover_canonical.py \
  --sut "$AEON/implementations/rust/target/debug/examples/header_cutover_source_cts"
```

The run used Darwin arm64, Node 24.22.2, pnpm 10.34.4, Rust/Cargo 1.93.1 and
Python 3.9.6. The harness caps each adapter request and response at 32,768
bytes and each call at five seconds. This qualifies one-shot experimental
adapters, not a deployed reader, authenticated migration or durable writer.
This test does not qualify a POEM or ADTP binding.
