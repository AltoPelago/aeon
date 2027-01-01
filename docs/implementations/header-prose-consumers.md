# Header and prose consumers

These APIs select the revised AEON 1.0 grammar. Match all implementation packages from the same candidate build. A published package with the same development version does not establish this capability.

## Writing a revised document

Core compilation, SDK source reads, canonical source output and CLI
`inspect`, `fmt` and `finalize` use `header-prose` by default across all three
runtimes. TypeScript and Rust `check` use the same grammar. The reader never
retries a failed parse with another grammar. Use `--target legacy` only for
historical replay.

Move metadata to the start of the document.
The outer `:aeon` namespace has no datatype. In a full header, declare the fields
required by the document's mode. Here the version belongs to AEON and the
payload is an ordinary string.

```aeon
:aeon = {
  mode:symbol = |strict|
  version:kadot = ^1.0
}

greeting:string = "Hello"
```

For a small transport header, standard shorthand can supply a declaration.
This example expands to `profile:string = "core"` inside `:aeon`.

```aeon
:profile = "core"
```

In a full header the following field has no declared datatype. The profile
constraint still applies. Canonical output preserves the omission.

```aeon
:aeon = {
  profile = "core"
}
```

Use prose for text whose common indentation should be removed. Use ordinary
backticks for exact whitespace. Here `summary` has the prose value
`"First\n  Second"` in the header, while `exact` has the string value
`"  First\n    Second"` in the body. Both declarations are omitted.

```aeon
:summary = >`  First
    Second`

exact = `  First
    Second`
```

The [TypeScript transport helper](../../implementations/typescript/packages/transport/README.md)
reads the revised header directly. Check inspection errors and `headerPresent`
before using declared fields. Host discovery uses the exact `formatId` separately.

A successful parse alone cannot verify a migration. For example, the old
`aeon:header = { … }` spelling can become a body binding with datatype `header`.
Check the header plane, values, declarations and claim outcome before using
the result. A quoted key such as `"aeon:mode"` keeps its entire name.

## Reading and finalizing source

| Runtime | Default Core call | Default SDK call | Historical compile option |
| --- | --- | --- | --- |
| TypeScript | `compile(source)` | `readAeon(source)` | `{ target: 'legacy' }` |
| Rust | `compile(source, CompileOptions::default())` | `load_str::<serde_json::Value>(source, LoadOptions::default())` | `CompileOptions::legacy()` |
| Python | `compile_source(source)` | `load_text(source)` | `CompileOptions(target="legacy")` |

For example, this input has two independent bindings named `title`.

```aeon
:title = "Header"
title = >`  Hello`
```

Default Finalize JSON gives `{"title":"Hello"}`. Use `--scope full` to obtain
`{"header":{"title":"Header"},"payload":{"title":"Hello"}}`. Finalize Map
retains `ProseLiteral` at `$.payload.title` in full scope. An explicitly
projected empty selection gives an empty object or an empty set of Map entries.
The entire source and its claim must pass before CLI projection. Use the
inspection APIs to examine failed claims. The JSON profile still applies to
selected header values, including symbols. Use `--loose` to allow a symbol
with a warning. Selecting `--transport` alone keeps the strict JSON profile.

Use matching carrier versions separately. TypeScript, Rust and pure Python
source-to-Telex helpers emit Telex 2 for revised input. The Rust SDK reads
Telex 2 by default. For Telex 1 use `TelexLoadOptions` with
`edition: TelexEdition::Legacy` or the explicit legacy graph reader.
The Rust CLI uses `--target legacy` for historical source. Standalone carrier
readers, private bindings and deployed applications require separate qualification.

The Python API names above refer to the pure Python distribution. The
[Rust-backed CPython wheel](../../implementations/rust/crates/aeon-python/README.md)
has its own `target="header-prose"` default for compilation, loading and
canonicalization. Its Telex 2 writer includes the header plane. Use
`target="legacy"` for Sofia and Telex 1. The private adapters and Pytonic
remain historical. Neither Python distribution offers a Film 2 endpoint.

## Validation boundaries

| Input | TypeScript | Rust (aeon_aeos) | Python (aeon) |
| --- | --- | --- | --- |
| Source document | `validateDocument` | `validate_document` | `validate_aeos_document` |
| Established AES | `validateSchemaStream` | `validate_schema_stream` | `validate_aeos_stream` |
| Add a constraint alternative | `addAlternative` | `add_alternative` | `add_aeos_alternative` |

The document entry points check the current source under both effective policy and the authored claim before running any schema rules. A prior successful check cannot qualify different bytes. The stream entry points validate established events without inferring a document claim. Rust accepts a slice of Core header/prose records plus a partial-body flag. Python accepts the profile and projection by keyword. The TypeScript carrier entry point `validateCarrier(bytes, 'telex2' | 'film2', schema)` uses only the selected decoder and returns the original stream on success. Codec failures throw. Specify the node model for indexed carriers. Source validation requires the source itself.

```ts
import { validateDocument, addAlternative } from '@altopelago/aeos-core';

const rule = addAlternative({
    path: '$.contact.occupation',
    constraints: { required: true, kind: 'StringLiteral', datatype: 'string' },
}, { kind: 'ProseLiteral' });
const result = validateDocument(source, { rules: [rule] }, { mode: 'transport' });
if (!result.schemaChecked) throw new Error(result.diagnostic.code);
if (!result.validation.ok) throw new Error(result.validation.errors[0]?.message);
```

Starting a union moves the value restrictions into its first case. Presence, selection counts and attribute requirements stay on the enclosing rule. Extending an existing union retains its authored outer requirements. Prose is an exact kind. String-form checks consume the established text with AEOS length in UTF-16 units. A missing datatype remains missing.

## TypeScript consumers

- The profile compiler, profile contract loader, runtime, typed binder and SDK default to `header-prose`. Use `target: 'legacy'` to replay historical input. CLI `bind` retains the historical grammar. The profile/runtime `mode` selects error handling. `effectiveMode` sets external processing policy. The document keeps its claim.
- For schema parsing and inference, pass `{ compileOptions: { target: 'header-prose' } }`. A generated TypeScript string property represents the materialized value. Retain the returned AES to distinguish prose, regular strings and optional declarations.
- On `readAeonNamespace`, select `namespace: { scope: 'full' }` to address the header at `$.<"aeon">` and the body at `$`. The header is a local space. It does not shadow a body member named `aeon`.
- Pass the target to `highlightAeon` or as the language server's `initializationOptions.target`. The server advertises `capabilities.experimental.aeonTarget`. The revised mode supports diagnostics and GP Document namespace label completions. Legacy rewriting, general completion and hover remain disabled.

## Reproduce

Use absolute repository roots for `CTS_ROOT`, `AEONITE_SPECS_ROOT` and `SANSA_ROOT`. Build the locked TypeScript workspace first. The smoke uses an isolated npm installation, Python with pip and setuptools, the actual contract registry, a generated TypeScript binder and files reopened from disk. It does not publish packages or change release pins.

```sh
(cd implementations/typescript && pnpm install --frozen-lockfile && pnpm build && AEON_PROFILES_INTEGRATION=1 pnpm test)
(cd implementations/rust && cargo build --locked -p aeon-cli --example cts_consumers)
python3 -B scripts/test-installed-consumers.py
for lane in aeos finalize finalize-map inspect profile limits value-semantics
do
    run_lane() {
        python3 -B "$CTS_ROOT/runners/run_downstream.py" --specs-root "$AEONITE_SPECS_ROOT" --lane "$lane" --sut "$@"
    }
    run_lane node implementations/typescript/tools/header-prose-consumers.mjs
    run_lane python3 -B implementations/python/tools/cts_consumers.py
    run_lane implementations/rust/target/debug/examples/cts_consumers
done
```

The profile fixtures exercise the GP binding restrictions. The installed TypeScript check also loads the GP contract and four AEOS schemas. The three temporal probe profiles are test documents and only undergo digest and syntax checks here. No new production profile loader is claimed for Rust or Python.

### Staged CLI defaults

Run this check **only against candidates with the revised grammar enabled by
default**. Historical builds should fail it. It passes no target flag,
does no in-place writes and checks exact formatter bytes, header presence,
strict claims, rejection diagnostics and Finalize JSON and Map projections. The Python executable should use its
own installed environment.

```sh
python3 -B scripts/check-header-defaults.py \
  --typescript "$STAGE/node_modules/@altopelago/aeon-cli/dist/main.js" \
  --rust "$STAGE/bin/aeon-rust" --python "$STAGE/bin/aeon-python"
```

Also run the full CLI suites. In particular, verify Telex output, resource
limits, advisory flags and writes separately. Revised TypeScript inspection
rejects `--recovery` because the target cannot emit partial results.

Use `--boundaries` for additional output and policy checks, including an
explicit historical Markdown control. The 108 default checks above always
run without a target flag.

Historical source and annotation CTS commands pass `--legacy-source` to
their runners. This forwards `--target legacy` to `inspect`, `fmt` and `finalize` for
the older contracts, including the frozen node-model 0.2 snapshot. Omit
the switch for adapters with their own grammar selection. The protocol v2
header and prose runner selects its own target independently.
