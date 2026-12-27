# AEON 52-Cards Harness

Systematic combinatorial interaction testing framework for AEON documents.

The harness generates structured AEON documents by combining language features
under controlled constraints, then evaluates parser and processor behavior
against language invariants.

Current status:
- useful stress and regression harness
- aligned to the tracked AEON v1 normative surface in the in-harness coverage ledger
- not a replacement for CTS or a full formal conformance suite

Alignment review:
- `SPEC-ALIGNMENT-REVIEW.md`

## Quick Start

```bash
npm i --cache .npm-cache --no-audit
npm run cards
```

## Scripts

| Script | Description |
|---|---|
| `npm run cards` | Full run — generate, evaluate, report |
| `npm run cards-pairs` | Bounded TypeScript, pure Python and Rust reference-layout pilot |
| `npm run cards-summary` | Summary only — pass/fail counts |
| `npm run cards-verbose` | Verbose — per-document detail |
| `npm run cards-markov` | Full run + Markov exploration |
| `npm run cards-markov-only` | Markov walks only |
| `npm run cards-heatmap` | Display interaction heatmap |

## Options

| Flag | Description |
|---|---|
| `--verbose` | Show per-document evaluation details |
| `--summary-only` | Show only pass/fail summary |
| `--seed <n>` | Deterministic ordering seed |
| `--categories <a,b>` | Filter feature categories |
| `--max-docs <n>` | Cap total generated documents |
| `--markov` | Enable Markov-guided generation alongside pairwise |
| `--markov-only` | Run only Markov-guided generation |
| `--heatmap` | Print the interaction heatmap matrix |
| `--walks <n>` | Number of Markov walks (default: 200) |
| `--walk-depth <n>` | Max features per walk (default: 5) |
| `--show-walks` | Print the generated Markov walk sample table |
| `--show-walk-sources` | Print AEON source for the shown Markov walks |
| `--walk-sample-limit <n>` | Limit the number of shown Markov walks (default: all) |
| `--inversion <0-1>` | Survivorship-bias inversion strength (default: 0.7) |
| `--depth-tree-count <n>` | Number of recursive depth-tree documents to generate (default: 12) |
| `--depth-tree-depth <n>` | Max recursive depth for generated depth trees (default: 4) |
| `--depth-tree-width <n>` | Max child width for generated depth trees (default: 3) |
| `--depth-tree-invalid-rate <0-1>` | Chance to emit invalid forward/self/missing-reference mutations (default: 0.35) |
| `--depth-tree-comment-rate <0-1>` | Chance to inject comment-channel mutations into generated trees (default: 0.35) |
| `--show-depth-trees` | Print the generated depth-tree sample table |
| `--show-depth-tree-sources` | Print AEON source for the shown depth-tree samples |
| `--depth-tree-sample-limit <n>` | Limit the number of shown depth-tree samples (default: all) |
| `--depth-tree-only` | Generate and evaluate only the depth-tree corpus |
| `--preview-only` | Generate documents and show samples without evaluation |
| `--no-depth-tree-layout` | Disable whitespace/layout mutation variants for depth trees |

## Paired canonicalization pilot

The Rust workspace requires an `aes` checkout beside the AEON repository.
Cargo reads `../aes/implementations/rust/Cargo.toml` relative to the AEON
repository root. For a fresh setup, run these commands from that root to
check out the [AES revision pinned by CI](../../../.github/workflows/ci.yml#L27-L31).

```bash
git clone https://github.com/AltoPelago/aes.git ../aes
git -C ../aes checkout --detach 35f347e7cb579e342ad6c322835abe563d0c17c5
```

Follow the [TypeScript workspace setup](../../../implementations/typescript/README.md#workspace-setup)
to build the TypeScript packages. Then run these commands from
`stress-tests/tools/aeon-52-cards` with Python 3.12 or newer.

```bash
(cd ../../../implementations/rust && cargo build --locked -p aeon-canonical --example reference_pairs)
npm run cards-pairs
npm run cards-pairs -- --seed 42 --count 128
npm run cards-pairs -- --seed 42 --case-index 7
npm run cards-pairs -- --check-detector
```

The default seed is 1729 and the default workload is 32 pairs. A run accepts
1–128 pairs, or one zero-based case index. Set `PYTHON` when `python3` selects
an older or different interpreter.

The runner uses Cargo to launch the locked debug example offline, honoring
`CARGO_TARGET_DIR`, `CARGO_BUILD_TARGET`, and the workspace's Cargo configuration.
Set `AEON_52_CARDS_RUST_ADAPTER` to run an explicitly selected binary, such as
one built with a one-off `--target` or a release profile.

Each pair renders the same model with different layout and an ordinary
comment. The model contains a nested indexed target, an attribute target,
clone and pointer references, and an unrelated binding to exercise
reference-safe ordering. All three implementations must accept both sources,
agree on exact canonical bytes, and reach a byte-for-byte fixed point.
In each runtime, both authored and canonicalized sources must match the
model's expected portable AES graph, including exact addresses, kinds,
datatypes and values.

On failure, the runner prints the seed, case index, runtime, original and
reduced sources, expected graphs and mismatch. Reduction preserves both
reference targets and requires the original mismatch or diagnostic to recur.
Byte mismatches retain the full affected binding for context.
When one runtime rejects the authored input, the other two must accept both
variants before a reduction is kept.
`--check-detector` verifies that all three runtimes detect a deliberately wrong
expected reference kind and checks reduction against competing graph mismatches,
authored rejection, and byte mismatches that move between bindings. The bounded
CI run includes these controls.

## Design

The harness operates on three layers:

1. **Feature Model** — describes AEON syntax elements and constraints
2. **Generation Engine** — produces AEON documents by combining features
3. **Evaluation Engine** — validates parser behavior and language invariants

### Feature Categories

Values · Containers · Keys · Attributes · Type Annotations · References ·
Comments · Layout · Nesting

### Invariant Classes

- Core Parse Stability
- SDK Finalize Stability
- Canonical Idempotency
- Annotation Isolation
- Structural Integrity
- Resource Limits

### Generation Strategies

**Pairwise** — Exhaustive pair combinations across all features. ~3,000 documents.

**Cross-category** — High-priority features from different categories.

**Boundary** — Structural limits (deep nesting, long keys, large lists).

**Depth trees** — Recursive typed binding/value trees that mix objects, lists,
tuples, nodes, scalars, and nested attributes under explicit depth and width
budgets. The generator can also emit layout-mutated variants to stress trivia,
separator, and indentation handling without changing structure. It can also
emit controlled invalid reference mutations so the same recursive trees cover
forward, self, and missing-target rejection paths, and optionally inject
comment-channel mutations so comment parsing is exercised alongside the same
deep structural cases.

**Markov walks** — Multi-feature sequences guided by the heatmap risk model
with survivorship-bias inversion. Prioritizes rare, high-risk, structurally
deep combinations over common paths. Configurable walk depth and inversion strength.

### Interaction Heatmap

A 9×9 category risk matrix scoring interaction danger between feature categories.
High-risk intersections (e.g. references × nesting: 0.9) are prioritized by the
Markov walker. View it with `npm run cards-heatmap`.

### Failure Minimization

When a failure is detected, the harness strips features one at a time until
a minimal reproducing document is found.

## Spec Basis

Based on `specs/04-official/v1/`:
- `AEON-spec-v1.md`
- `structure-syntax-v1.md`
- `value-types-v1.md`
- `comments-annotations-v1.md`
- `addressing-references-v1.md`
- `AEON-v1-compliance.md`

Important scope note:
- the harness reports normative coverage separately from implementation-only cases;
- the current ledger covers the tracked v1 areas used by this harness, including official conformance-floor cases;
- SDK/finalize checks are kept distinct from Core parse checks;
- permissive parser behavior such as trailing separators is explicitly labeled `impl-only`.

Current baseline:
- `4367/4367` documents passing
- `21441` invariant checks
- `114` features exercised
- normative ledger items: all covered
- implementation-only ledger items: covered and separated from normative claims

See `SPEC-ALIGNMENT-REVIEW.md` for the current gap list and patch plan.

## Header and prose migration

Pass `{ target: 'header-prose' }` to `buildSingleDocument`, `generateDepthTrees` or `renderReferencePair` to generate inputs for the revised reader. For `buildPairDocument` pass the options after the seed. The default CLI and paired pilot still use the original header and their matching reader.

Named node features and recursive bindings use explicit containment. For example, `nd0:object = { <div:node("hello")> }` gives the node the address `$.nd0.div`. Clones and pointers that select the node include its tag. Anonymous children stay in their original containers. The revised recursive generator isolates each negative mutation and declares anonymous toggles in typed modes.

Run `node --test src/generators/header-prose.test.js` here to check containment, quoted reference paths, mode selection, negative mutations and the paired model.
