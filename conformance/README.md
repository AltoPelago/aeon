# Conformance Claims

This directory records the CTS snapshots claimed by the maintained AEON
implementations in this repository.

`cts-claims.json` is machine-readable implementation metadata. It identifies the
exact CTS snapshot ids claimed by TypeScript, Rust, and Python, plus the local
command used to run each lane.

Validate the claim file against the sibling CTS checkout with:

```bash
npm run validate:cts-claims
```

The claim file records implementation/package versions, not AEON language
versions. Specification authority remains with `aeonite-org/aeonite-specs`; CTS
authority remains with `aeonite-org/aeonite-cts`.

Portable transport tests select AES Events snapshot 0.2 and Telex snapshot 0.2
for TypeScript and pure-Python, plus Film snapshot 0.3 for TypeScript readers.
These require type-descriptor-only generics while preserving exact numeric
clarifier strings. The Film claim remains decode-only; historical physical
generic tags exposed by syntax inspection are not accepted logical AES.
Historical snapshots remain unchanged. The new transport snapshots do not
promote the separate experimental canonical-ordering contract.

## I2 header and prose development target

The top-level protocol and historical claims above stay at `cts.protocol.v1`.
Each opt-in claim identifies `cts.protocol.v2` and its specification revision.
These are experimental results for AEON 1.0. Select the new contract before
opening a document or frame. A parse failure never selects a legacy decoder.

Use the merged CTS tree at `5f76945c5929a312e8d2ee7d4a071c674c9d9132`
and specs at `6ff3df3916ccb33beb8ad2a57982e69283674c77`. Set
`AEONITE_CTS_ROOT` to the CTS checkout's `cts` directory,
`AEONITE_SPECS_ROOT` to the specs checkout and `AES_ROOT` to the matching
AltoPelago AES I2 checkout. Run from the AEON root.

```sh
(cd implementations/typescript && pnpm install --frozen-lockfile && pnpm build)
cargo build --locked --manifest-path implementations/rust/Cargo.toml -p aeon-cli --example cts_header_prose
cargo build --locked --manifest-path "$AES_ROOT/implementations/rust/Cargo.toml" --example header_prose_cts
npm run validate:cts-claims
python3 -B scripts/header-prose-i2.py rust integrity
python3 -B scripts/header-prose-i2.py typescript canonical
python3 -B scripts/header-prose-i2.py python telex
python3 -B scripts/header-prose-i2.py --matrix --reference
```

Each machine-readable command runs from its implementation workspace.
The Rust integrity command sends GP operations to AEON and structural operations
to the selected AES provider. Source canonicalization and GP coverage support
the CLI, SDK, Rust WASM and CPython byte APIs. Byte APIs return no output on
failure. An empty successful canonical document has length zero.

| Development lane | TypeScript | Rust | Pure Python |
| --- | --- | --- | --- |
| Core, annotations, AES projection, canonical | 1,733 | 1,733 | 1,733 |
| Events import and export | 59 | 59 | 59 |
| Telex 2 read, write and chunked input | 50 | 50 | 50 |
| Film 2 read, write and chunked input | 53 | 53 | Outside the pure Python package |
| GP covered bytes and structural AES integrity | 62 | 62 | 62 |

Carrier counts are per lane. They include malformed inputs and old-version
rejections. Incremental behavior also has implementation-level tests. All
offered carriers handle body and document projections. A partial body never
relaxes header completeness. Reconstructing a document requires complete
records, preserved metadata, literal kinds and recoverable authored order.
No body-only stream proves that its original source lacked a header.

### Writer to reader checks

Each cell counts successful reads of actual writer output for Events / Telex 2 /
Film 2. A dash indicates no Film endpoint. The eight producer fixtures per
carrier cover implicit defaults, explicit context, empty streams, both planes,
mixed literals, partial bodies and descriptor components. Each output is also
checked against the pinned wire or record expectation.

| Writer ↓ / reader → | TypeScript | Rust provider | Pure Python | JavaScript reference |
| --- | --- | --- | --- | --- |
| TypeScript | 8/8/8 | 8/8/8 | 8/8/– | 8/8/8 |
| Rust provider | 8/8/8 | 8/8/8 | 8/8/– | 8/8/8 |
| Pure Python | 8/8/– | 8/8/– | 8/8/– | 8/8/– |
| JavaScript reference | 8/8/8 | 8/8/8 | 8/8/– | 8/8/8 |

Note 2.0 has a separate provider and qualification in the Note checkout under
`implementations/v2`. Its Python native binding includes Note/Film conversion.
