# CTS Source Lanes

Primary script:

- `scripts/cts-source-lane-runner.mjs`

## Purpose

Run CTS source lanes against a CLI SUT (`inspect --json` envelope) with normalization so comparisons remain stable across implementations.

## Command contract

```bash
node ./scripts/cts-source-lane-runner.mjs \
  --sut <path-to-cli-or-js-entrypoint> \
  --cts <path-to-cts-manifest> \
  --lane <core|aes|canonical|finalize-json|finalize-map|inspect-json>
```

Required flags:

- `--sut`: executable binary or JS entrypoint.
- `--cts`: CTS manifest path.
- `--lane`: lane selector.

Use `--legacy-source` for historical protocol v1 source fixtures. It passes
`--target legacy` to `inspect`, `fmt` and `finalize`. Without it, the current
CLI reads the header and prose grammar. Protocol v2 adapters select their own
contract independently.

## Lane intent

- `core`: AEON Core structural/source checks.
- `aes`: AEON Semantic (AES) source-event checks.
- `canonical`: canonical formatting/source behavior checks.
- `inspect-json`: JSON envelope validation for `inspect`.
- `finalize-json`: finalize JSON projection checks.
- `finalize-map`: finalize map projection checks.

## Normalization behavior

The runner normalizes path and diagnostic representations so lane expectations are comparable:

- identifier path shorthand normalization (for example quoted-vs-bare segments)
- numeric index normalization
- diagnostic shape normalization (`code`, `path`, `phase`, `span`)

This is an implementation-conformance aid, not language authority.

## Failure semantics

- exit `0`: all cases passed
- non-zero: one or more lane failures, malformed SUT output, or bad invocation
- detailed mismatch lines are printed per failing case

## Recommended usage

Use through the repo-path wrapper when possible:

```bash
node ./scripts/run-with-repo-paths.mjs \
  node ./scripts/cts-source-lane-runner.mjs \
  --sut ./implementations/typescript/packages/cli/dist/main.js \
  --cts ./cts/core/v1/core-cts.v1.snapshot-0.5.json \
  --lane core
```

## Header and prose development targets

The v1 normalization above stays confined to historical targets. For the
four explicit header/prose manifests the shared runner delegates to
`runners/run_header_prose.py` in the configured CTS checkout. Its
`docs/protocol/v2/runner-contract.md` defines the exact adapter contract.
Use CTS revision
`5f76945c5929a312e8d2ee7d4a071c674c9d9132` for this development target.
Set `AEONITE_CTS_ROOT` to that checkout's `cts` directory and
`AEONITE_SPECS_ROOT` to the specs checkout at
`6ff3df3916ccb33beb8ad2a57982e69283674c77`. Use `AEON_CTS_PYTHON` to
override `python3` if needed.

### Core, annotations and AES

Select the development manifest explicitly. The I1 adapters call the runtime
with the header and prose target and keep the original input bytes intact.
Each adapter handles all three lanes of snapshot 0.2. The historical v1
commands and published claims continue to use their own targets.

| Runtime | Adapter | Preparation from the repository root |
| --- | --- | --- |
| TypeScript | `implementations/typescript/tools/header-prose-cts.mjs` | `pnpm --dir implementations/typescript build` after installing locked dependencies |
| Rust | `implementations/rust/target/debug/examples/cts_header_prose` | `cargo build --locked --manifest-path implementations/rust/Cargo.toml -p aeon-cli --example cts_header_prose` |
| Python | `implementations/python/tools/cts_header_prose.py` | Python 3.12+ |

For example, select the Python adapter and run all 974 cases. For another
runtime set `adapter` to its path in the table. Use the same CTS and specs
environment variables for every invocation.

```sh
adapter=implementations/python/tools/cts_header_prose.py
for lane in core annotations aes
do
  node scripts/cts-source-lane-runner.mjs \
    --cts "cts/$lane/v1/$lane-header-prose-cts.v1.next.json" \
    --lane "$lane" --sut "$adapter" || exit 1
done
```

The additional stress check submits bytewise input and all 55,987 strings
of length zero through six over SPACE, TAB, CR, LF, `x` and NBSP. It projects
batches of header and payload fields, then validates independently generated
records against the same CTS authoring model. It runs outside the snapshot.
Use the full adapter command after `--sut`.

```sh
python3 -B scripts/stress-header-prose.py --sut python3 implementations/python/tools/cts_header_prose.py
python3 -B scripts/stress-header-prose.py --sut node implementations/typescript/tools/header-prose-cts.mjs
python3 -B scripts/stress-header-prose.py --sut implementations/rust/target/debug/examples/cts_header_prose
```

### Canonical byte probes

The separate canonical adapters still exercise the initial byte probes.
For example, run the Python probe from the repository root.

```sh
node scripts/cts-source-lane-runner.mjs \
  --cts cts/canonical/v1/canonical-header-prose-cts.v1.next.json \
  --lane canonical --sut implementations/python/tools/cts_canonical.py
```

The three initial probes expose unmodified successful canonical API bytes
for scalar source input. They intentionally fail closed on unsupported
operations, overrides or diagnostics. They cannot qualify this target on
their own. They never run by default or update claims.

| Implementation | Adapter path | Preparation |
| --- | --- | --- |
| Python | `implementations/python/tools/cts_canonical.py` | Python 3.12+ |
| TypeScript | `implementations/typescript/tools/cts-canonical.mjs` | Build the canonical package and its dependencies |
| Rust | `implementations/rust/target/debug/examples/cts_canonical` | `cargo build --manifest-path implementations/rust/Cargo.toml --locked -p aeon-cli --example cts_canonical` |

An empty input must produce zero canonical bytes. The v2 comparison must
flag an injected header from a historical build. Do not trim them or manufacture a success result
from CLI stdout. Rejections require structured diagnostics and no output.
