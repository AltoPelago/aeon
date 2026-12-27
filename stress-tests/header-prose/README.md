# Header and prose stress inputs

Use these twenty-seven stress and CLI inputs with the explicit `header-prose` target. The original stress and CLI fixtures remain in their current locations for the released readers.

- The five [addressing cases](domain/addressing/) exercise the existing keys and references under expanded headers.
- [Escaped identity](domain/addressing/escaped-decoded-identity.aeon) puts `<"a\u0041">` inside the object `n`. The node decodes to `$.n.aA`. The top-level `$.aA` is still an integer and `refTop` still resolves to `1`. The [finalization test](../../implementations/rust/crates/aeon-finalize/tests/escaped_identity.rs) also checks the nested and attribute references.
- Both [slash channels](domain/comments/comment-stress-slash-channels.aeon) and [comment stress](full/comment-stress-pass.aeon) keep `^2.1`. This is a well-formed, unsupported claim. Only use these as version controls where a supported version is required.
- [Full feature stress](full/full-feature-stress.aeon) keeps the shebang, `//! format:custom.test` and its `^1.0` claim.
- [SANSA address literals](domain/literals/sansa-address-literals.aeon) preserves all 18 addresses. The original `node:node = <tag(...)>` becomes `<tag:node(...)>`. The two child addresses now sit under `$.tag`.
- [Trailing text after a node](edge/trailing-garbage-after-node.aeon) uses the same explicit `tag:node` declaration. The node alone parses. With the suffix present the reader and canonical writer must reject `tail` with `SYNTAX_ERROR`.
- [Mixed list nesting](domain/literals/heterogeneous-inline-nesting.aeon) declares custom mode. Both `dim` annotations retain their original separator and value. The clarifiers are quoted as `dim["."]` and `dim["|"]`. The [Rust test](../../implementations/rust/crates/aeon-canonical/tests/header_prose.rs) also checks that switching the same source to strict mode fails.
- [Mixed whitespace](domain/literals/trimticks-mixed-whitespace.aeon) changes the reserved datatype on `$.class.text1` to `prose`. All three text values stay unchanged. The two ordinary strings keep their literal kind.
- [Typed toggle](cli/typed-toggle-strict.aeon) passes strict conformance. [Untyped toggle](cli/untyped-toggle-strict.aeon) fails with `UNTYPED_TOGGLE_LITERAL` at `$.debug`. [Custom datatype](cli/bind-custom-datatype-strict.aeon) fails with `CUSTOM_DATATYPE_NOT_ALLOWED` at `$.app.name`. Canonical output must reject both negative cases.
- [Tagged scenarios](full/scenarios-tagged-nodes.aeon) keeps `//! format:aeon.test.v1`, nested `meta.filetype` and strict mode. Its typed language claim is now `version:kadot = ^1.0`. Six collection elements declare `:toggle` explicitly. All 15 historical trimtick bindings now declare prose. In cases 012 and 013 the single nonblank line loses its complete mixed indentation. The original labels inside the prose are data.

The [original scenarios migration](full/scenarios.aeon) applies the same header, prose and toggle decisions to the [historical fixture](../full/scenarios.aeon). It keeps all 28 named node bindings using typed objects. For example, `node003:object = { <div:node("hello")> }` preserves both the binding name and the tag. Each wrapper adds one body event, bringing the total from 445 to 473. Repeated tags exercise distinct named containers.

## Separator boundaries

Run `python3 -B scripts/stress-fixtures.py --header-prose-separators --impl all` from the repository root. The [combined original](../edge/inline-array-separator-boundaries.aeon) stays on the default runner.

- The [positive lists](domain/literals/inline-array-literals-pass.aeon) end with four cases containing 4, 4, 1 and 3 items. The first two canonicalize to `[^0, 0, 0, 1]`. The quoted comma in `[^"0,0", 0, 1]` stays inside the first item.
- The [clarifier limit](edge/inline-clarifier-limit.aeon) rejects two clarifiers at the default limit of one with `CLARIFIER_VALUES_EXCEEDED`.
- The [raw comma](edge/raw-separator-comma.aeon) uses one valid clarifier. A comma following the unquoted value outside an array yields `SYNTAX_ERROR`.

## Canonical node and rejection fixtures

The [multiline](canonical/node-introducer-multiline.aeon), [single-line](canonical/node-introducer-singleline.aeon), [mixed separator](canonical/node-mixed-separators.aeon) and [trailing separator](canonical/node-trailing-separator.aeon) sources keep their layout differences. All four move the root from `$.content` to `$.div` by declaring `<div:node(...)>`. The single-line and mixed-separator sources add `:string` to the span's `id` and `class` attributes. All four satisfy strict mode and produce identical canonical bytes.

Three further fixtures must still fail after migrating their headers.

- [Legacy node syntax](canonical/node-legacy-reject.aeon) fails with `SYNTAX_ERROR` at the obsolete `div` expression.
- [Unterminated comment](edge/comment-stress-unterminated.aeon) preserves the malformed suffix and reports `UNTERMINATED_BLOCK_COMMENT`.
- [Conflicting header](cli/header-conflict.aeon) combines the expanded and shorthand forms and reports `HEADER_CONFLICT`.

The [Rust canonical tests](../../implementations/rust/crates/aeon-canonical/tests/header_prose.rs) check these outputs and diagnostics.

## Website canonical corpus

The [35 archived website inputs](canonical-corpus/altopelago-website/) correspond to the [original snapshot](../canonical-corpus/altopelago-website/PROVENANCE.md). Thirty files move the existing node declaration from `page:node = <page(` to `<page:node(`. The address stays `$.page`. Five unchanged sources serve as controls. Embedded examples and literal text stay intact. The snapshot has no effect on published website content.

## Generated Sofia inputs

Run `python3 scripts/generate-sofia-corpus.py --header-prose NEW_DIRECTORY --json` from the repository root with an empty output directory. The default generator still reproduces [the baseline corpus](../../benchmarks/sofia/corpus.json). Both modes keep the original empty file empty.

The revised generator replaces the source encoding and string mode with a typed mode symbol. All 22 fixtures are generated. The wide node now starts with `<row:node(` at `$.row`. Its 20,000 children retain the original order, from `$.row[0]` through `$.row[19999]`. The remaining payloads stay byte-identical.

Twenty inputs should canonicalize. The other two are negative controls. `invalid-late-20000.aeon` has a syntax error and `depth-list-257.aeon` exceeds the nesting limit.

Build the Rust CLI and run `python3 scripts/check-sofia-header-prose.py` to check the pinned generator hashes, two clean generations, unchanged payloads and Rust outcomes. The generated files live outside the source tree.
