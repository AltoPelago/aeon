# AEON Python Implementation

For revised AEON 1.0, see [writing a revised document](../../docs/implementations/header-prose-consumers.md#writing-a-revised-document).
Historical `aeon:header` bindings can parse as ordinary payload. Check
`result.inspection.header_present` and the expected fields during migration.

Dependency-free Python implementation of the AEON Core v1 parser surface.

Current package line: `0.21.0`.
This is the implementation/package version, not the AEON language version.
See [`VERSIONING.md`](../../VERSIONING.md).

Authority surfaces:

- this workspace is the Python implementation surface
- normative AEON specification authority lives in [`aeonite-org/aeonite-specs`](https://github.com/aeonite-org/aeonite-specs)
- cross-implementation conformance authority lives in [`aeonite-org/aeonite-cts`](https://github.com/aeonite-org/aeonite-cts)

## Scope

Current implementation target:

- AEON Core parsing
- canonical path projection
- reference legality checks
- transport, strict, and custom mode enforcement
- JSON finalization from assignment events
- portable AES projection and Telex 1 and 2 encoding, decoding and validation
- direct portable AES materialization and AEOS validation without reparsing AEON
- CTS-compatible `inspect --json` CLI surface
- annotation stream extraction
- AEOS validator CTS adapter via `--cts-validate`

Current CLI scope is intentionally narrower than the TypeScript and Rust workspaces.
Python is still the conformance-first implementation, but its supported command surface is now pinned with direct tests for:

- `inspect`
- `fmt`
- `finalize` with JSON or Map output
- `telex decode`, `telex canonicalize`, and `telex materialize`
- `--cts-validate`

Current CI exercises the revised node-model lanes and tagged AES/Telex
carrier cases. It also runs the historical fixture suite from the frozen
pre-revision Python checkout.

Implementation note:

- AEOS reference-form behavior is part of shared conformance.
- `adapt_python_assignment_events_to_portable_aes` exposes the named
  `aeon.python.assignment-events.v0-to-aes.events.v1` compatibility result and
  returns strict portable events plus its conversion report. Pass the separate
  compile-result `header` when selecting `include_headers=True`. Native source
  locations use Unicode code-point offsets; optional exact `source_bytes`
  derive the portable `sha256:` origin and convert retained ranges to UTF-8
  byte spans.
- Source-to-Telex export and source-backed SANSA namespaces use revised v1
  header addresses. `:mode=|transport|` and `:aeon={mode=|transport|}` both expose
  `$.mode` in header scope. A quoted header member `"aeon:mode"` keeps its
  literal address `$.["aeon:mode"]`, separate from the same quoted body key.
  The named compatibility adapter retains its legacy mapping. Use
  `project_aes(result)` for revised documents and `aeon_to_telex(source)`
  for source-backed Telex 2 export.
- Native assignment events carry `sourcePlane` as `header` or `body`, inherited
  by expanded inline descendants. Portable adapters, AEOS, and finalizers use
  it before the legacy key-prefix fallback, so a quoted body key may safely
  have the same spelling and textual address as a header occurrence.
- `max_materialized_weight` and `--max-materialized-weight` are processor controls, not AEON Core or AEOS conformance requirements.
- `max_reference_depth` and `--max-reference-depth` are processor controls, not AEON Core or AEOS conformance requirements.

Current mode semantics:

- `transport`: untyped values allowed, custom datatypes allowed by default
- `strict`: typed values required, reserved datatypes only by default
- `custom`: typed values required, custom datatypes allowed by default

## Header and prose reader

Core, the SDK, and CLI `inspect`, `fmt` and `finalize` default to the
`header-prose` grammar for AEON 1.0. The selected grammar applies to the
whole input without fallback. For historical replay select `--target legacy`,
`CompileOptions(target="legacy")` or `CanonicalizeOptions(target="legacy")`.
Recovery and the historical `lexical-v1` ordering require the legacy target.

```python
import aeon

reader = aeon.ByteReader()
reader.feed(b':profile="core"\r\n:summary=>`  First\r')
reader.feed(b'\n    Second`\r\nn=^1')
result = reader.finish()
if result.errors:
    raise result.errors[0]
assert result.inspection.header_present
assert aeon.project_aes(result)[1] == {
    "header": "$.summary", "kind": "ProseLiteral", "value": "First\n  Second"
}
assert aeon.project_aes(result, include_headers=False)[0]["path"] == "$.n"
aeon.validate_aes(aeon.project_aes(result))
```

- `compile_source`, `compile_bytes` and `compile_utf16` accept the same options.
  Each `ByteReader.finish()` ends a UTF-8 frame and resets the decoder, offsets
  and document state. The development target supports value depths through 256.
  It rejects a larger configured depth before recursion.
- `result.inspection` retains the original scalar source, discovery identifier,
  declared and effective mode, version status and claim outcome. Its
  `diagnostic(error)` reports original UTF-8 byte ranges for source errors
  and the offending carrier offsets for invalid input. Version support is
  limited to `1.0`. A different well-formed version emits a capability warning.
  A profile declaration is advisory. Set `CompileOptions(profile=...)` to
  activate a supported profile.
- `native_aes(result, with_spans=True)` gives the native paths and byte spans.
  `inspect_annotations(result)` includes wrapper targets. The CLI emits
  native records by default. Use `--portable-aes` for the body or add
  `--include-headers` for complete document records.
- `construct_prose(text, path="$.p")` normalises decoded text. `convert_prose`
  converts an untyped string event explicitly. `validate_aes` checks established
  values without repair. Pass `partial=True` for a partial body and complete
  header ancestry. Generic AES validation leaves AEON field policy to Core.
- `load_bytes`, `load_file` and `load_text` use the same source reader.
  Use `LoadOptions(compile=...)` for an external mode or explicit target.
  A permissive mode can expose the payload for inspection while an authored
  strict claim fails. Check `loaded.ok` or call `loaded.require_ok()` to enforce
  that claim. A schema request checks `result.conformance_errors()` before
  loading the schema.
- `canonical_bytes(source_or_result)` checks claims before emitting UTF-8.
  `gp_covered_bytes(source_or_result)` also checks the designated envelope and
  excludes it from the output. When passed a compile result, both functions
  recompile the retained source under the original options and reject changes
  to the result before rendering. Both raise `OutputError` on failure.
  `reconstruct_bytes(events)` requires complete, losslessly representable
  portable AES. It checks the reconstructed records before returning bytes.
  Pass `gp=True` to check envelope placement in the original record order
  and exclude the envelope before sorting.
- `validate_events`, `import_aes` and `export_aes` accept the portable stream
  context as keyword arguments. Omitted context means a complete body.
  Use `projection="aeon.document.v1"` to carry the header as well.
  `aes_integrity_bytes` validates both planes before applying the selected
  scope, provenance and ordering policies.
- `aeon_to_telex(source)` selects Telex 2 by default. Pass
  `include_headers=True` for document scope. Use `version=2` with
  `encode_telex`, `parse_telex`, `canonicalize_telex`, `write_telex_file`
  or `TelexLoadOptions` to select the same format explicitly. The default
  remains format 1. The codecs default to tagged nodes. Select
  `nodes="indexed"` for indexed node heads in portable streams.
  `TelexReader(version=2)` accepts arbitrary UTF-8 byte chunks in `feed`
  and validates the buffered frame at `finish` before returning records.

```sh
./bin/aeon-python fmt document.aeon
./bin/aeon-python fmt --gp-covered document.aeon
./bin/aeon-python finalize --scope full --loose document.aeon
./bin/aeon-python finalize --map --scope full document.aeon
./bin/aeon-python inspect --telex --include-headers document.aeon
./bin/aeon-python telex decode --target header-prose stream.telex.aes
```

The single-exchange adapter `python3 tools/cts_header_prose.py` supports the
Core, annotations, AES, canonical, Events, Telex and integrity development lanes
of `cts.protocol.v2`.

## Usage

For CLI spot checks, prefer the repo wrapper [./bin/aeon-python](./bin/aeon-python) rather than a direct `python -m aeon.cli ...` invocation. The wrapper pins the repo-local source path and is the same entrypoint used by the shared stress/parity scripts.

```bash
cd implementations/python
./bin/aeon-python inspect --target legacy ../../stress-tests/full/full-feature-stress.aeon --json
```

Use `./bin/aeon-python fmt --warn-newlines [file]` to report one source-located
advisory on stderr when a successfully formatted decoded string or string
clarifier contains CRLF or bare CR. The default reader preserves original bytes.
Only `--target legacy` translates file newlines. For
in-memory input, call `aeon.canonical.canonicalize` with
`CanonicalizeOptions(warn_newlines=True)` and read `result.warnings`. The opt-in
setting leaves canonical bytes, stdout and exit status unchanged.

`finalize` selects the payload by default. Use `--scope header` or
`--scope full` to include metadata. JSON and Map reject source and claim
errors before projection and report them in `meta.errors`. For revised
input, `--projected` alone selects nothing. Repeat `--include-path` to
select specific subtrees. Unsupported versions appear in `meta.warnings`. Symbolic values such as a declared
mode require `--loose` for JSON string conversion without a profile error.

Finalize compiled events to a JSON-like document:

```bash
cd implementations/python
python3 - <<'PY'
from aeon import load_text

loaded = load_text('greeting:string = "Hello"')
loaded.require_ok()
print(loaded.document)
PY
```

Finalize Map selects complete subtrees in source order. Entries have their own
canonical addresses, including original list indices and independent attributes.
Selecting a nested field omits its ancestors. References stay symbolic.

```python
from aeon import FinalizeOptions, compile_source, finalize_map

compiled = compile_source('contact = { name = "Ada", address = { city = "Ghent" } }')
output = finalize_map(compiled, FinalizeOptions(
    materialization="projected", include_paths=["$.contact.address"],
))
entries = output["document"]["entries"]
assert entries.get("$.contact") is None
assert entries.get("$.contact.address.city")["value"]["value"] == "Ghent"
assert [e["path"] for e in entries.subtree("$.contact.address")] == [
    "$.contact.address", "$.contact.address.city",
]
```

Pass the compile result to check the entire source before selection. A failed
check returns `document=None` and diagnostics in `meta["errors"]`. The event-list
form assumes the caller already validated its source. Exact and subtree lookups
scan the returned entries only. They preserve the JSON array representation.

Cap clone expansion during materialization:

```bash
cd implementations/python
python3 - <<'PY'
from aeon import load_text, LoadOptions
from aeon.finalize import FinalizeOptions

loaded = load_text(
    'big = { a = 1, b = 2, c = 3 }\ncopy1 = ~big\ncopy2 = ~big',
    LoadOptions(finalize=FinalizeOptions(max_materialized_weight=4)),
)
print(loaded.document)
print(loaded.finalized["meta"]["errors"][0]["code"])
PY
```

Cap transitive clone resolution depth during materialization:

```bash
cd implementations/python
python3 - <<'PY'
from aeon import load_text, LoadOptions
from aeon.finalize import FinalizeOptions

loaded = load_text(
    'base = { a = 1, b = 2 }\ncopy1 = ~base\ncopy2 = ~copy1',
    LoadOptions(finalize=FinalizeOptions(max_reference_depth=1)),
)
print(loaded.document)
print(loaded.finalized["meta"]["errors"][0]["code"])
PY
```

Load from disk and access a finalized value directly:

```bash
cd implementations/python
python3 - <<'PY'
from pathlib import Path
from aeon import load_file

loaded = load_file(Path("document.aeon"))
loaded.require_ok()
print(loaded.get('$.numbers[1]'))
PY
```

Export AEON as Telex, then consume it directly through the portable AES path:

```bash
cd implementations/python
python3.12 - <<'PY'
from aeon import aeon_to_telex, load_telex_text, TelexLoadOptions

wire = aeon_to_telex('answer:number = 42')
loaded = load_telex_text(wire, TelexLoadOptions(version=2)).require_ok()
print(wire, end='')
print(loaded.document)
PY
```

`origin` and `span` are optional. To include exact source-backed provenance,
pass the original, unnormalized UTF-8 artifact alongside the source string:

```python
from pathlib import Path

source_bytes = Path("document.aeon").read_bytes()
source = source_bytes.decode("utf-8")
wire = aeon_to_telex(source, source_bytes=source_bytes)
```

In the historical Telex 1 assignment adapter `export_telex()`, `source_bytes` is an assertion
that the supplied bytes are the exact artifact from which the native events
were compiled. Invalid UTF-8 and native ranges outside that artifact are
rejected rather than emitted as portable provenance.

Headers remain opt-in and use the `aeon.document.v1` projection:

```bash
./bin/aeon-python inspect document.aeon --telex --include-headers
```

The default `inspect --telex` output requires `telex decode --target header-prose`.
The following unflagged reader commands apply to Telex 1. The header
field already selects its namespace. `header=$.version` and
`header=$.["aeon:version"]` are distinct keys. The CLI preserves both,
keeps body paths separate, and rejects invalid documents before writing
canonical Telex. Regenerate older inputs from source.

```bash
./bin/aeon-python telex decode stream.telex.aes
./bin/aeon-python telex canonicalize stream.telex.aes
./bin/aeon-python telex materialize stream.telex.aes --scope full
```

Load an AEOS schema document directly from `.aeos` and validate through the convenience API:

```bash
cd implementations/python
python3 - <<'PY'
from aeon import load_schema_file, load_text, LoadOptions

schema = load_schema_file('../../staging/aeon-examples-private-main/shared/reference-safe-schema/schema.aeos')
loaded = load_text('person = { age = 42 }', LoadOptions(schema=schema))
print(schema["rules"][0]["path"])
print(loaded.validation["ok"])
PY
```

AEOS checks the representation `kind` and declared `datatype` independently.
Use `container_kind` to require a list or tuple.
For a finite `NumberLiteral`, `number_form` checks the spelling family (`integer`, `decimal`, or `exponent`).
The separate boolean `integral` checks whether the exact value is an integer.
For example, `4.2e1` satisfies both `number_form="exponent"` and `integral=true`.

On selector rules, `required: true` requires the field on every eligible selected parent.
The candidate `find_at_least` and `find_at_most` constraints count existing matches and accept inclusive bounds from 0 through 2,147,483,647.
Use `find_at_least: 1` to require at least one match.

Inspect only the file preamble:

```bash
cd implementations/python
python3 - <<'PY'
from aeon import inspect_file_preamble

info = inspect_file_preamble('#!/usr/bin/env aeon\n//! format:aeon.test.v1\nvalue = {')
print(info.format)
PY
```

Annotation-only JSON:

```bash
cd implementations/python
./bin/aeon-python inspect --target legacy ../../stress-tests/full/full-feature-stress.aeon --json --annotations-only
```

AEOS CTS adapter mode:

```bash
cd implementations/python
printf '{"aes": [], "schema": {"rules": []}}' | ./bin/aeon-python --cts-validate
```

## Tests

```bash
cd implementations/python
python3 -m unittest discover -s tests -p 'test_*.py'
```

## CTS

Both spellings of a header field have the native address `$.<"aeon">.field`.
Source clones and pointers are confined to the body. In 0.21.0 the document
projection uses `header=$.field`. A literal prefix in a key is preserved.
See the [migration guide](../../docs/migration-0.21.0.md).

```bash
node ../../scripts/cts-source-lane-runner.mjs --sut ./bin/aeon-python --cts "$AEONITE_CTS_ROOT/core/v1/core-cts.v1.next.json" --lane core
node ../../scripts/cts-source-lane-runner.mjs --sut ./bin/aeon-python --cts "$AEONITE_CTS_ROOT/aes/v1/aes-cts.v1.next.json" --lane aes
python3.12 tools/run_sansa_resolve_cts.py --cts "$AEONITE_CTS_ROOT/sansa/v1/sansa-resolve-cts.v1.json"
node ../typescript/tools/annotation-cts-runner/dist/index.js --sut ./bin/aeon-python --cts "$AEONITE_CTS_ROOT/annotations/v1/annotation-stream-cts.v1.next.json"
node ../typescript/tools/cts-runner/dist/index.js --sut ./bin/aeon-python --cts "$AEONITE_CTS_ROOT/aeos/v1/aeos-validator-cts.0.19.next.json"
```

The sibling roots can be overridden with:

- `AEONITE_CTS_ROOT`
- `AEON_TOOLING_ROOT`

Backward-compatible alias:

- `AEON_TOOLING_PRIVATE_ROOT`

Run the revised node-model Core, portable AES, canonical, and SANSA Resolve lanes:

```bash
cd implementations/python
python3 tools/run_cts.py
```

Run a subset:

```bash
cd implementations/python
python3 tools/run_cts.py node-model-aes node-model-sansa
```

Historical lane names remain available for qualifying the corresponding runtime
revision. The `core` and `aes` lanes select Core 0.6 and AES projection 0.6.
The `canonical` lane selects Canonical 0.5. The pre-revision checkout runs
the frozen node fixtures in CI.
Authority adoption is tracked in the [release input record](../../docs/releases/cts-0.17.0-rc.2.json).

## Cross-Implementation Diff

Compare Python and TypeScript `inspect --json` output across the example and stress fixture corpus:

```bash
cd implementations/python
python3 tools/compare_with_typescript.py
```

Compare a subset of fixtures:

```bash
cd implementations/python
python3 tools/compare_with_typescript.py ../../stress-tests/full/full-feature-stress.aeon ../../stress-tests/canonical/node-introducer-singleline.aeon
```

Run the repo-level canonical parity harness, which executes the full TypeScript and Python suites first and then compares `fmt` output across the shared fixture corpus:

```bash
cd ../..
python3 ./scripts/compare-canonical-implementations.py
```

The Rust CLI also supports a future-facing sibling examples override via `AEON_EXAMPLES_ROOT`.

## Structural reference path pilot

This checkout shares SANSA-owned path-step grammar and raw index validation with
clone/pointer references through native tokens. Reference indexes use unsigned
ASCII decimal spelling `0..999999`; signs, separators, fractions, exponents and
leading zeroes are rejected. Quoted numeric member names and ordinary numeric
values retain their existing meaning. Structural identity metadata remains
supported; identity reference steps and recursive selectors are deferred.

The implementation retains existing structural AST/event shapes and native
errors/spans. These internal cursors add no parser session, source reparse or
external package dependency. See the local
[pilot evidence](../../experiments/reference-parser-sharing/python-pilot/README.md)
for passed local native gates and outstanding hosted/release/boundary review. This is
not a published Python version change.

## Local child identity candidate

Explicit candidate fixture runners (excluded from the default lane set):

```bash
python3.12 tools/run_cts.py sansa-child-identity-parser sansa-child-identity-resolve
```

These tools exercise the direct Python API against the mutable experimental
manifests; they do not add a JSON request protocol or a released conformance
claim. The 20 parser/38 Resolve cases include selected-identity context on
unsupported/ambiguous diagnostics and inspection-limit context. Mutable fixtures
also assert six parser diagnostic code/index pairs. Cross-runtime performance,
artifact and release qualification is tracked separately; source fixture success
is not a release certificate. The standalone parser runner also
supports the stable parser manifest with no candidate flag.

The unpublished standalone `aeon.sansa` parser, renderer and read-only resolver
accept direct-child identity expressions such as `$.items.\item1\`. These
expressions have `isExact=False`; resolved bindings retain their structural
addresses and object identity. Identity chains traverse one child relationship
per segment and do not match the effective scope root itself.

A namespace opts in by supplying an `identity(binding)` callable returning the
binding's declared structural identity, or `None` when absent. The resolver does
not infer this capability from an opaque `identity` field, key or address. It
scans the namespace's direct `children`, rejects duplicate matches under one
parent, and shares a default budget of 10,000 logical identity inspections across
the operation. `maxIdentityInspections` accepts a non-negative safe integer;
iterator cleanup runs on early failure. Adapter allocation and I/O are outside
this logical budget. Caller-owned identity ASTs are bounded and normalized before
resolution; their supplied `canonical` and `isExact` fields are not trusted.

This pure Python candidate also admits identity expressions in AEOS `selector`
rules, using a private namespace and a shared per-validation inspection budget.
AEOS `path` fields, clone/pointer references and event paths remain structural.
Query, activation and mutation are outside this standalone candidate. Scoped
document projection is described below; the AEOS contract and consumer boundaries
are documented in [AEOS child identity selectors](../../docs/aeos-child-identity-selectors.md).
Bridge artifacts and combined release checks remain separate work. This checkout
prepares source metadata `0.17.0-rc.2`; it does not establish publication or final
installed/platform acceptance. The native `altopelago-aeon` distribution has a
separate release pipeline; aligned pure-Python metadata does not publish a new
PyPI distribution.

### Explicit document namespaces

The experimental `aeon.sansa_document` module provides
`namespace_from_assignment_events(events, header=..., scope="payload")` and
`namespace_from_portable_records(records, scope="payload", projection=...)`.
They snapshot one plane of a complete validated portable AES document. Check
compile errors before passing native assignment events. Header records require
the existing AEON document projection declaration; `scope="header"` selects
that plane. A combined `full` scope is not exposed.

```python
from aeon.core import compile_source
from aeon.sansa import resolve_address
from aeon.sansa_document import namespace_from_assignment_events

compiled = compile_source('items=[\\item1\\=2]')
assert not compiled.errors
namespace = namespace_from_assignment_events(compiled.events, header=compiled.header)
result = resolve_address('$.items.\\item1\\', namespace)
assert result['bindings'][0]['path'] == '$.items[0]'
```

The projection preserves decoded Unicode keys, intrinsic node tags, and direct
child paths. Synthetic
roots and attribute spaces are objects with no inherited identity. Numeric
children are ordered by position; object members retain first represented order.
References remain reference occurrences and are not followed or materialized.
Input record changes do not retarget the constructed namespace. Returned binding
dictionaries belong to this local projection; no mutation/continuity API is
implied. A namespace-local `identityScope` check rejects foreign contextual roots
before identity inspection, including after an otherwise missing prefix.

Portable validation keeps document-wide uniqueness and resource limits. SANSA
still validates an inspected identity's selectable spelling; broader transport
metadata is retained and produces an explicit resolver error when inspected.
Positions beyond the portable SANSA bound fail construction with
`SANSA_RESOLVE_UNSUPPORTED_NAMESPACE_PATH`, rather than disappearing from the
projection. `SansaNamespaceError` exposes the validation code and diagnostics.
Construction/validation work is separate from Resolve's logical inspection
budget. AEOS validation builds its own private identity namespace and shares the
default 10,000 logical identity inspections across selector rules in one call.
Schema resource policies and consumer options can set `max_identity_inspections`;
this budget is separate from projection construction and other validation limits.

## Property Addressing and standalone Resolve

`aeon.sansa` parses and renders literal `&key("...")` and `&tag("...")`
suffixes. The [provider/host matrix](../../docs/property-selector-support.md)
distinguishes this pure-Python resolver from native Pytonic Query, inert
Core/WASM literal APIs and explicit portable AEOS validation.
`namespace_from_assignment_events` and `namespace_from_portable_records` supply
an explicit `properties` facet backed by validated snapshot topology and authored
metadata, plus parent navigation from that same graph. Empty member names remain
keys. Tag selection reads the selected node's intrinsic tag and returns its
original handle. Indexed nodes expose their position and tag. A scoped root
exposes its tag and hides its incoming key.

```python
from aeon import compile_source
from aeon.sansa import resolve_address
from aeon.sansa_document import namespace_from_assignment_events

compiled = compile_source('<widget("hello")>')
namespace = namespace_from_assignment_events(compiled.events)
result = resolve_address('$.widget&tag("widget")[0]', namespace,
                         {'maxPropertyInspections': 1000})
# result['bindings'][0]['path'] == '$.widget[0]'
# ~widget[0] and ~>widget[0] address the same child in AEON source.
```

Other namespaces remain unsupported unless they explicitly provide `properties`.
The facet uses `scope`, `key` for key support, and `nodeKind` and `nodeTag` for
tag support. Callbacks receive an immutable mapping containing `scopeRoot` and
`evaluationRoot`. `SansaPropertyAccessError` in `aeon.sansa` carries checked
`invalidMetadata`, `scopeViolation` or `adapterFailure` kinds. Resolve sanitizes
arbitrary callback failures.

`maxPropertyInspections` defaults to 10000, maximum 1000000. Integral finite floats
(including negative zero) normalize to integers; bool, fractional and other values
are rejected before root access, including property-free calls. Each inspected
occurrence consumes one charge, including misses and repeats. Logical work
excludes navigation, snapshot construction and ancestry depth.

Property-bearing caller ASTs use plain data dictionaries/lists; derived canonical
and exactness flags are recomputed. Cycles, descriptors/subclass accessors, unknown
selectors, invalid Unicode and the fixed 256-selector / 4096-payload-scalar /
65536-canonical-scalar bounds fail before namespace access. A deliberate standalone
`options['parse']['maxPositionIndex']` remains effective during AST normalization.
Qualifier parsing/rendering is iterative for these addresses. References keep the
structural-only cursor. Legacy native-event AEOS rules explicitly deny properties
even on empty input. The separately selected portable AES/Telex validation profile
admits properties through `validate_telex_records` / `validate_telex`; see
[the consumer profile](../../docs/aeos-property-selectors.md). Pure Python has no
Query evaluator; the separate native distribution's existing Pytonic
`Document.query()` does admit property Query through the Rust SDK. This is not
a fallback between distributions. Native/WASM compilation uses
its own Rust Core port, not this Python resolver. Publication requires independent
release QA and the final artifact/platform gates. Deployment remains separately
held, and this preparation does not promote experimental profile claims.

Default inspection emits canonical property addresses. Legacy compiled-AST JSON (`--target legacy` with `inspect --json`) remains closed for property
address literals. The qualifier AST's shared `parameters` convenience aliases
would otherwise expand repeatedly in JSON. The CLI returns an explicit error
before producing JSON; `--json --portable-aes`, `--telex` and annotation-only
output remain available. Direct parser/Resolve APIs retain their plain-data AST;
use canonical addresses or portable records for interchange rather than blindly
JSON-serializing deep convenience graphs.

## Experimental standalone local positional Resolve

The source-only Python experiment `aeon.sansa_positional` provides
`parse_positional_address`, `render_positional_address` and
`resolve_positional_address`. The resolver accepts source or the parser's
`SansaPositionalAddress` AST. It ranks the filtered children of each parent
independently, in their structural order. Run it with `src` on the Python
import path from this checkout. Release packages exclude the experiment. Use `&first`, `&last`,
`&fromFirst(n)` or `&fromLast(n)` with one-based ranks.

```python
from aeon.core import compile_source
from aeon.sansa_positional.document import namespace_from_assignment_events
from aeon.sansa_positional import resolve_positional_address

compiled = compile_source("catalog=[{a=1,b=2},{a=3,b=4}]")
assert not compiled.errors
namespace = namespace_from_assignment_events(compiled.events)
result = resolve_positional_address("$.catalog.*.*&last", namespace)
assert [binding["path"] for binding in result["bindings"]] == [
    "$.catalog[0].b", "$.catalog[1].b",
]
```

The experimental document module also exposes `namespace_from_portable_records`. A custom ranked namespace needs a `positionTraversal` facet with
`ordered=True` and an incremental `children(binding)` iterable for scanned
navigation. Optional `member` and `position` hooks provide bounded single
lookups. Each iterator advance yields an opaque binding handle. Keep
dependent metadata in the subsequent callbacks and release resources at natural
exhaustion or on `close()` after an early exit. Node tags and keys use the
ordinary authoritative `properties` facet. Type and representation filters can
use snapshot accessors in the ordered facet.

Ranked calls accept `maxPositionCandidates`, `maxPositionGroups` and
`maxPositionBufferedBindings` (defaults 10,000, 1,000 and 8,192), plus a
synchronous `shouldCancel` callback. The three positional allowances are
integers from 0 to 1,000,000. Snapshot construction is outside these
allowances. Standalone positional Resolve is the only Python API that accepts
the new syntax. See the [local positional Resolve proposal](https://github.com/aeonite-org/aeonite-specs/blob/a0e12c05bc50629cd67225a4df81cd4984ca4d21/sources/sansa/v1/local-positional-resolve-v1.aeon).
