# Header and prose consumers

These APIs select the revised AEON 1.0 grammar. Match all implementation packages from the same candidate build. A published package with the same development version does not establish this capability.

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
    constraints: { required: true, type: 'StringLiteral', datatype: 'string' },
}, { type: 'ProseLiteral' });
const result = validateDocument(source, { rules: [rule] }, { mode: 'transport' });
if (!result.schemaChecked) throw new Error(result.diagnostic.code);
if (!result.validation.ok) throw new Error(result.validation.errors[0]?.message);
```

Starting a union moves the value restrictions into its first case. Presence, selection counts and attribute requirements stay on the enclosing rule. Extending an existing union retains its authored outer requirements. Prose is an exact kind. String-form checks consume the established text with AEOS length in UTF-16 units. A missing datatype remains missing.

## TypeScript consumers

- Pass `target: 'header-prose'` to the profile compiler, profile contract loader, runtime, generated binder or SDK reader. The profile/runtime `mode` selects error handling. `effectiveMode` sets external processing policy. The document keeps its claim.
- For schema parsing and inference, pass `{ compileOptions: { target: 'header-prose' } }`. A generated TypeScript string property represents the materialized value. Retain the returned AES to distinguish prose, regular strings and optional declarations.
- On `readAeonNamespace`, select `namespace: { scope: 'full' }` to address the header at `$.<"aeon">` and the body at `$`. The header is a local space. It does not shadow a body member named `aeon`.
- Pass the target to `highlightAeon` or as the language server's `initializationOptions.target`. The server advertises `capabilities.experimental.aeonTarget`. The revised mode supports diagnostics. Legacy rewriting, completion and hover are disabled.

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
