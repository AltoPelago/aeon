# Stress Tests

See the [header and prose stress and CLI inputs](header-prose/) for the opt-in migration.

Manual AEON stress fixtures and tooling for smoke validation.
Last verified: 2026-03-10.

## Public Surface Role

This tree is kept in the implementation repo as hardening and parity material,
not as the canonical conformance authority.

Public-readiness classification:

- `canonical/`
  - implementation hardening copies of canonicalization-sensitive fixtures
  - some reduced cases are already promoted into `aeonite-cts`
- `canonical-corpus/`
  - real-world documents checked for byte-identical canonical output across
    TypeScript, Python, and Rust
- `edge/`
  - implementation hardening negatives and boundary cases
  - reduced deterministic cases may later be promoted into `aeonite-cts`
- `domain/`
  - feature-family hardening corpora used to prevent implementation drift
- `full/`
  - broad kitchen-sink implementation stress documents
- `snippets/`
  - editable parity corpora for positive/negative/canonical smoke work
- `tools/`
  - implementation-owned stress harnesses, not normative conformance tooling

Rule of thumb:

- if a fixture is normative and should gate public conformance, promote or
  reduce it into `aeonite-cts`
- if a fixture is primarily implementation hardening, keep it here

## Classification Model

The stress tree keeps its current shape-oriented directories, but fixtures can
also be classified by the surface they stress.

Primary classes:

- `parse`
  - source acceptance and rejection, lexical rules, escapes, addressing,
    canonical-path legality, and fail-closed source behavior
- `aes`
  - AES event emission, path rendering, value-surface preservation, and
    pre-materialization legality
- `canonical`
  - canonical formatting and canonicalization determinism
- `finalize`
  - finalized JSON or map output, projection, materialization, and output-shape
    constraints
- `profile`
  - mode or profile-sensitive behavior where the same source is handled
    differently under an explicit policy surface
- `diagnostic`
  - diagnostic contract behavior such as codes, phases, paths, spans, and
    multi-error recovery

Secondary facets:

- `positive`
- `negative`
- `mixed`
- `stress-only`
- `cts-ready`
- `promotion-candidate`
- `diagnostic`
- `resource-limit`
- `conformance-floor`
- `runtime-budget`

Notes:

- classes identify the primary stressed surface
- facets provide secondary intent and triage hints
- a fixture may still live under `edge/`, `domain/`, or `canonical/` even when
  its class is something else
- most current curated fixtures are still `parse`; the classification model is
  there so later AES, finalize, profile, and diagnostic-heavy corpora do not
  get flattened into one generic bucket

Current examples:

- `edge/unicode-invalid-escape.aeon`
  - class: `parse`
  - facets: `negative`, `diagnostic`, `promotion-candidate`
- `domain/addressing/escaped-decoded-identity-rooted.aeon`
  - class: `parse`
  - facets: `positive`, `promotion-candidate`
- `canonical/node-introducer-singleline.aeon`
  - class: `canonical`
  - facets: `positive`, `promotion-candidate`

The shared fixture harness exposes this metadata through filters:

```bash
python3 ./scripts/stress-fixtures.py --class parse
python3 ./scripts/stress-fixtures.py --facet diagnostic
python3 ./scripts/stress-fixtures.py --facet resource-limit
python3 ./scripts/stress-fixtures.py --class finalize --facet runtime-budget
python3 ./scripts/stress-fixtures.py --facet conformance-floor
python3 ./scripts/stress-fixtures.py --facet promotion-candidate --cts-lane core
python3 ./scripts/stress-fixtures.py --class canonical --impl typescript
python3 ./scripts/stress-fixtures.py --cts-ready
```

## Current Baseline

| Lane | Command | Current expectation |
|---|---|---|
| Smoke fixtures | `bash ./scripts/stress-smoke.sh` | portable repo-level smoke run across available TypeScript/Python/Rust CLIs |
| Full fixture matrix | `python3 ./scripts/stress-fixtures.py --impl rust` | broader shared fixture run with per-fixture options and known-red reporting |
| Fuzz artifact triage | `python3 ./scripts/stress-fuzz-artifacts.py --only-interesting` | run Rust fuzz artifacts through the tri-implementation inspect surface and flag disagreement before promotion |
| Positive snippets | `python3 ./scripts/stress-positive-snippets.py` | editable corpus of mini fixtures that must pass |
| Negative snippets | `python3 ./scripts/stress-negative-snippets.py` | editable corpus of mini fixtures that must fail |
| Combination corpora | `python3 ./scripts/stress-combinations.py --run both` | expands mode-aware combination matrices into generated positive/negative snippet corpora and can immediately run them |
| Canonical snippet parity | `python3 ./scripts/stress-canonical-snippets.py` | positive structural snippets must canonicalize identically across implementations |
| Canonical corpus parity | `python3 ./scripts/stress-canonical-corpus.py` | every real-world corpus document must canonicalize successfully and identically across TypeScript, Python, and Rust; `--php` additionally requires byte-identical TypeScript/PHP canonical Telex |
| Diagnostic snippet parity | `python3 ./scripts/stress-diagnostic-snippets.py` | curated syntax diagnostics must match across implementations |
| Whitespace mutation parity | `python3 ./scripts/stress-whitespace-mutations.py` | generated whitespace/newline variants around structural tokens must not drift across implementations |
| Comment injection parity | `python3 ./scripts/stress-comment-injection.py` | compact grammar-rich source with structured comments at every marked legal trivia slot must keep canonical and annotation output aligned |
| Canonical CTS lane | `bash ./scripts/canonical-cts.sh` | canonical package tests, the external canonical CTS manifest on all three implementations, and cross-implementation corpus/snippet parity |
| Stress CLI | `npm run stress` | `21/21` pass |
| Stress CLI advanced | `npm run stress-advanced` | `15/15` pass |
| Stress CLI phase timing | `npm run phase-timing` | `8/8` pass |
| 52-Cards summary | `npm run cards-summary` | `4367/4367` pass |

Notes:
- `aeon-stress-cli` asserts targeted runtime and policy behavior.
- `aeon-52-cards` reports normative coverage separately from implementation-only cases.
- phase timing also writes CSV output to `stress-tests/tools/aeon-stress-cli/results/phase-timing.csv`.

## Layout

- `full/`
  - Broad, kitchen-sink stress files.
- `edge/`
  - Targeted negative/edge fixtures.
- `domain/`
  - Domain-focused fixtures by feature area (for example `comments`, `addressing`).
- `domain/literals/`
  - Literal-family fixtures and inline-boundary coverage.
- `canonical/`
  - Canonicalization-focused fixtures (node introducer, separator variants, legacy rejection).
- `tools/aeon-stress-cli/`
  - Node CLI harness for strict-mode stress and phase timing.
- `tools/aeon-52-cards/`
  - Combinatorial interaction testing harness (52-Cards problem).

## Fixture Index

- `full/full-feature-stress.aeon`
  - Full-feature stress document.

- `full/comment-stress-pass.aeon`
  - Comment-heavy pass fixture.

- `domain/comments/comment-stress-slash-channels.aeon`
  - Slash-channel stress fixture (`/# #/`, `/@ @/`, `/? ?/`, `/{ }/`, `/[ ]/`, `/( )/`).

- `edge/comment-stress-unterminated.aeon`
  - Negative fixture expecting `UNTERMINATED_BLOCK_COMMENT`.

- `edge/limits/input-bytes-overflow.aeon`
  - Resource-limit fixture for `INPUT_SIZE_EXCEEDED` and raised-limit pass behavior.

- `edge/limits/attribute-depth-overflow.aeon`
  - Resource-limit fixture for default attribute-depth rejection and raised-limit acceptance.

- `edge/limits/separator-depth-overflow.aeon`
  - Resource-limit fixture for default clarifier-count rejection and raised-limit acceptance.
    Core 0.8 cases 016 and 017 use `CLARIFIER_VALUES_EXCEEDED` and
    `max_clarifier_values`. The historical `SEPARATOR_DEPTH_EXCEEDED`
    expectation belongs to the original runner and CLIs at the M1 pin.

- `edge/limits/generic-depth-overflow.aeon`
  - Resource-limit fixture for default generic-depth rejection and raised-limit acceptance.

- `edge/limits/attribute-depth-floor-8.aeon`
  - Conformance-floor fixture proving `max_attribute_depth` capability at `8`.

- `edge/limits/separator-depth-floor-8.aeon`
  - Conformance-floor fixture proving `max_clarifier_values` capability at `8`.

- `edge/limits/generic-depth-floor-8.aeon`
  - Conformance-floor fixture proving `max_generic_depth` capability at `8`.

- `edge/limits/nesting-depth-floor-64.aeon`
  - Conformance-floor fixture proving container nesting support at `64`.

- `edge/finalize/transitive-clone-chain.aeon`
  - Finalize runtime-budget fixture proving `max_reference_depth` rejection, raised-limit success, and zero-lock behavior.

- `edge/finalize/repeated-clone-fanout.aeon`
  - Finalize runtime-budget fixture proving `max_materialized_weight` rejection, raised-limit success, and zero-lock behavior.

- `edge/inline-array-separator-boundaries.aeon`
  - Negative fixture documenting separator-literal greediness and separator-char collisions.

- `edge/string-literal-newline.aeon`
  - Negative fixture expecting quoted strings to fail closed when a literal newline appears before the closing delimiter.

- `edge/unicode-braced-incomplete.aeon`
  - Negative fixture expecting `INVALID_ESCAPE` for an incomplete braced Unicode escape introducer.

- `edge/unicode-braced-missing-close.aeon`
  - Negative fixture expecting `INVALID_ESCAPE` for a braced Unicode escape missing its closing `}`.

- `edge/unicode-braced-nonhex.aeon`
  - Negative fixture proving a braced Unicode escape with non-hex digits fails closed.

- `edge/escaped-decoded-identity-duplicate.aeon`
  - Negative fixture proving escaped and literal equivalent keys collide at one canonical path.

- `edge/unicode-invalid-escape.aeon`
  - Negative fixture expecting `INVALID_ESCAPE` for malformed quoted escapes.

- `edge/unicode-out-of-range-escape.aeon`
  - Negative fixture expecting `INVALID_ESCAPE` for out-of-range braced Unicode escapes.

- `edge/unicode-word-joiner-structural.aeon`
  - Negative fixture expecting `UNEXPECTED_CHARACTER` for a disallowed structural word joiner.

- `edge/unicode-line-separator-structural.aeon`
  - Negative fixture expecting `UNEXPECTED_CHARACTER` for a disallowed structural line separator.

- `edge/trailing-garbage-after-number.aeon`
  - Negative fixture proving a valid numeric binding plus stray trailing text fails closed.

- `edge/trailing-garbage-after-string.aeon`
  - Negative fixture proving a valid string binding plus stray trailing text fails closed.

- `edge/trailing-garbage-after-node.aeon`
  - Negative fixture proving a valid node binding plus stray trailing text fails closed.

- `edge/trailing-garbage-after-object.aeon`
  - Negative fixture proving a valid object binding plus stray trailing text fails closed.

- `edge/trailing-garbage-after-list.aeon`
  - Negative fixture proving a valid list binding plus stray trailing text fails closed.

- `edge/trailing-garbage-after-reference.aeon`
  - Negative fixture proving a valid reference binding plus stray trailing text fails closed.

- `domain/addressing/nesting-addressing.aeon`
  - Nested list/object addressing with indexed paths.

- `domain/addressing/namespace-quoted-keys.aeon`
  - Namespace recommendation + quoted-key addressing checks.

- `domain/addressing/escaped-quoted-keys.aeon`
  - Escaping behavior for quoted keys/segments.

- `domain/addressing/escaped-decoded-identity.aeon`
  - Escaped Unicode spellings that must resolve to the same decoded key,
    selector, and node-tag identity as their literal equivalents.

- `domain/addressing/escaped-decoded-identity-pointers.aeon`
  - Escaped Unicode spellings that must resolve to the same decoded key and attribute identities for pointer references.

- `domain/addressing/escaped-decoded-identity-rooted.aeon`
  - Escaped Unicode spellings that must resolve to the same decoded identities through rooted and chained clone references.

- `domain/addressing/escaped-normalization-distinct-keys.aeon`
  - Escaped Unicode spellings that decode to NFC- and NFD-distinct keys and must remain separate canonical identities.

- `domain/literals/inline-array-literals-pass.aeon`
  - Inline array pass coverage for literal families that should delimit safely.

- `domain/literals/sansa-address-literals.aeon`
  - SANSA address literal pass coverage for qualifiers, comment boundaries, and container boundaries.

- `domain/literals/heterogeneous-inline-nesting.aeon`
  - Mixed inline list nesting with scalars, object literals, separator literals, and node literals.

- `domain/literals/trimticks-mixed-whitespace.aeon`
  - Mixed whitespace coverage for `trimticks`, ordinary backticks, and canonical multiline equivalence.

- `domain/literals/leading-dot-decimals.aeon`
  - Leading-dot decimal acceptance and normalization coverage.

- `domain/literals/unicode-escape-pair.aeon`
  - Quoted Unicode escape coverage for basic escapes and supplementary-codepoint surrogate pairs.

- `domain/literals/unicode-unpaired-surrogates.aeon`
  - Quoted Unicode escape coverage for lone high and low surrogate escape spellings.

- `canonical/node-introducer-singleline.aeon`
  - Single-line node introducer fixture.

- `canonical/node-introducer-multiline.aeon`
  - Multi-line node introducer fixture.

- `canonical/node-mixed-separators.aeon`
  - Mixed comma/newline node child separators.

- `canonical/node-trailing-separator.aeon`
  - Trailing node-child separator acceptance fixture.

- `canonical/node-legacy-reject.aeon`
  - Invalid non-introducer node fixture expected to fail.

- `domain/comments/r5-comment-notes.md`
  - r5 comment-shape notes for stress coverage.

## Smoke Runner

From repo root:

```bash
bash ./scripts/stress-smoke.sh
python3 ./scripts/stress-fixtures.py --impl rust
```

`stress-smoke.sh` stays intentionally small and fast. `stress-fixtures.py` runs the broader shared fixture
matrix, including domain fixtures and per-fixture options such as `--datatype-policy allow_custom`.
Known-red fixtures are reported separately so they stay visible without masking implementation-specific regressions.
The fixture runner also understands classification metadata through `--class`,
`--facet`, `--cts-lane`, and `--cts-ready`.

Run the editable negative-snippet corpus:

```bash
python3 ./scripts/stress-negative-snippets.py
python3 ./scripts/stress-negative-snippets.py --impl rust
python3 ./scripts/stress-negative-snippets.py --brief
python3 ./scripts/stress-negative-snippets.py --file ./stress-tests/snippets/invalid.aeon-cases
```

Python implementation note:
- the snippet harness invokes [implementations/python/bin/aeon-python](../implementations/python/bin/aeon-python), not a direct module import;
- for ad hoc Python CLI checks, prefer that wrapper from repo root so you match the same runtime/path setup as the stress scripts.

TypeScript implementation note:
- the snippet harness invokes [main.js](../implementations/typescript/packages/cli/dist/main.js);
- for ad hoc TypeScript build/test commands, prefer running them from [implementations/typescript](../implementations/typescript), where the workspace-local `typescript` toolchain is available;
- a reliable pattern is `cd implementations/typescript && pnpm --filter @altopelago/aeon-parser build` rather than invoking filtered TS builds from the repo root.

The corpus file is split on lines containing only `---`. Each snippet is expected
to fail. If any snippet unexpectedly passes for the selected implementation, the
runner prints the snippet and, unless `--brief` is set, the implementation output.

Run the editable positive-snippet corpus:

```bash
python3 ./scripts/stress-positive-snippets.py
python3 ./scripts/stress-positive-snippets.py --impl rust
python3 ./scripts/stress-positive-snippets.py --brief
python3 ./scripts/stress-positive-snippets.py --file ./stress-tests/snippets/valid.aeon-cases
```

This corpus uses the same `---` delimiter format, but every snippet is expected
to pass with empty `errors`.

Generate mode-aware combination corpora and optionally run them through the
existing snippet lanes:

```bash
python3 ./scripts/stress-combinations.py
python3 ./scripts/stress-combinations.py --matrix ./stress-tests/matrices/literal-mode-combinations.toml
python3 ./scripts/stress-combinations.py --run both --impl rust
python3 ./scripts/stress-combinations.py --run both --brief --failures-only
```

The matrix file is TOML. Each `[[stress]]` entry expands as a Cartesian product
across its `value` rows, then resolves mode-aware fields such as `type` and
`outcome` per mode. `type` and `outcome` may be declared as:

- a single string used for all modes
- a mode-keyed inline table such as `{ strict = ":number", custom = ":n", transport = "" }`
- an array whose positions follow top-level `mode_order`

When a mode-keyed inline table omits a mode, the generator skips that mode for
the entry. This lets a case target only the modes it cares about without adding
an explicit `modes = [...]` list. If you do provide `modes = [...]`, every
listed mode must still be defined by the entry's mode-aware fields.

Generated corpora are written under `stress-tests/snippets/generated/` as
`<matrix>.positive-<mode>.aeon-cases` and `<matrix>.negative-<mode>.aeon-cases`,
with a sidecar JSON manifest for traceability.

When `--run` is enabled, `--failures-only` suppresses `PASS` lines in the
underlying snippet harnesses so only `FAIL`, `SKIP`, and the final summary are
printed.

For Rust snippet runs, the harness now batches `.aeon-cases` corpora through
`aeon-rust inspect-cases` when that command is available. That avoids spawning
the Rust CLI once per snippet and makes large combination sweeps noticeably
faster without changing the stress command surface.

The combination runner is intentionally a local/manual tool. It is not wired
into GitHub CI, because the generated Cartesian-product sweeps are too large for
the normal deploy path. CI currently stays on the smaller smoke and advanced
stress lanes.

Run canonical parity across the positive structural snippet corpora:

```bash
python3 ./scripts/stress-canonical-snippets.py
python3 ./scripts/stress-canonical-snippets.py --mode strict
python3 ./scripts/stress-canonical-snippets.py --brief
```

Run the real-document corpus with the sibling PHP implementation included:

```bash
npm run test:canonical:corpus:php -- --brief
```

Run diagnostic parity across the curated syntax corpus:

```bash
python3 ./scripts/stress-diagnostic-snippets.py
python3 ./scripts/stress-diagnostic-snippets.py --brief
```

Run generated whitespace/newline mutation parity from a curated seed corpus:

```bash
python3 ./scripts/stress-whitespace-mutations.py
python3 ./scripts/stress-whitespace-mutations.py --depth 2
python3 ./scripts/stress-whitespace-mutations.py --brief
```

Run compact structured-comment injection parity for canonical output and annotation
placement summaries:

```bash
python3 ./scripts/stress-comment-injection.py
python3 ./scripts/stress-comment-injection.py --brief
```

Run Rust fuzz artifacts across the shared implementation surface before deciding
whether to reduce and promote them into `stress-tests/`:

```bash
python3 ./scripts/stress-fuzz-artifacts.py
python3 ./scripts/stress-fuzz-artifacts.py --only-interesting
python3 ./scripts/stress-fuzz-artifacts.py --artifact implementations/rust/fuzz/artifacts/token_parse/oom-...
```

Stage a reviewed artifact into the promotion inbox:

```bash
python3 ./scripts/stress-promote-artifact.py \
  --artifact implementations/rust/fuzz/artifacts/token_parse/oom-... \
  --slug token-parse-oom-2026-04-15
```

The staging area for these cases lives under:

- `stress-tests/inbox/fuzz-artifacts/`

Run the full canonical conformance lane:

```bash
bash ./scripts/canonical-cts.sh
bash ./scripts/canonical-cts.sh --mode custom
bash ./scripts/canonical-cts.sh --brief
```

This lane intentionally bundles:
- TypeScript canonical package tests from the TypeScript workspace
- Python implementation tests
- Rust canonical package tests from the Rust workspace
- cross-implementation canonical snippet parity via `stress-canonical-snippets.py`
- real-document canonical corpus parity via `stress-canonical-corpus.py`
- cross-implementation diagnostic snippet parity via `stress-diagnostic-snippets.py`

Canonical parity is intentionally limited to positive structural corpora. Negative
strict/custom/transport corpora remain validation parity lanes, because `fmt` is
treated as a parse + core canonicalization tool rather than a full mode-aware validator.

Choose a single implementation explicitly:

```bash
bash ./scripts/stress-smoke.sh --impl typescript
bash ./scripts/stress-smoke.sh --impl python
bash ./scripts/stress-smoke.sh --impl rust
```

From `implementations/typescript`, manual examples:

```bash
node ./packages/cli/dist/main.js inspect ../../stress-tests/full/full-feature-stress.aeon --json --annotations
node ./packages/cli/dist/main.js inspect ../../stress-tests/domain/comments/comment-stress-slash-channels.aeon --json --annotations
node ./packages/cli/dist/main.js inspect ../../stress-tests/domain/addressing/nesting-addressing.aeon --json --annotations
node ./packages/cli/dist/main.js inspect ../../stress-tests/domain/literals/inline-array-literals-pass.aeon --json --annotations
node ./packages/cli/dist/main.js inspect ../../stress-tests/canonical/node-introducer-multiline.aeon --json --annotations
```

## Stress CLI Tool

Run targeted stress harnesses:

```bash
cd stress-tests/tools/aeon-stress-cli
npm i --cache .npm-cache --no-audit
npm run stress
npm run stress-advanced
npm run phase-timing
```

## 52-Cards Harness

Combinatorial interaction testing for AEON language features.

Generates pairwise and cross-category feature interaction documents, then evaluates them against six invariant classes: Core Parse Stability, SDK Finalize Stability, Canonical Idempotency, Annotation Isolation, Structural Integrity, and Resource Limits.

```bash
cd stress-tests/tools/aeon-52-cards
npm i --cache .npm-cache --no-audit
npm run cards            # standard run
npm run cards-summary    # summary-only output
npm run cards-verbose    # per-document details
```

See [`tools/aeon-52-cards/README.md`](tools/aeon-52-cards/README.md) for design details and feature categories.

## Cross-Implementation Canonical Parity

Run the full TypeScript and Python suites, then format the shared fixture corpus with both CLIs and compare the canonical text:

```bash
python3 ./scripts/compare-canonical-implementations.py
```

Compare only a subset of fixtures:

```bash
python3 ./scripts/compare-canonical-implementations.py \
  ./stress-tests/full/full-feature-stress.aeon \
  ./stress-tests/full/scenarios.aeon
```
