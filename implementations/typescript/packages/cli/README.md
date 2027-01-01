# @altopelago/aeon-cli

Command-line tools for parsing, checking, formatting, finalizing, and inspecting
AEON documents.

## AEON source

`check`, `inspect`, `fmt` and `finalize` default to the revised AEON 1.0 header and prose
grammar. The equivalent explicit selector is `--target header-prose`. Use
`--target legacy` for historical replay. A historical header can parse as
a payload binding under the revised grammar. Binding and integrity commands
retain their historical grammar.

`finalize` checks the complete source and declared mode before applying a
JSON or Map projection. `--projected` alone selects no paths. Supply one
`--include-path` per canonical path to select values. Selecting a symbolic
mode in strict JSON reports `FINALIZE_JSON_PROFILE_SYMBOL`.

`inspect --telex` writes tagged Telex 2. Send these bytes to a Telex 2 reader.
The separate `telex` commands below consume Telex 1.

## Document input

In this checkout, the CLI reads Telex and tagged Film v1 using the current
header mapping. No revision flags are needed. Use files produced under the
same contract. Regenerate older files from source before using them here.

The header and body have separate namespaces. The CLI preserves all three
of these records in a single document.

| Wire field | Full JSON output |
| --- | --- |
| `header=$.version` | `header.version` |
| `header=$.["aeon:version"]` | `header["aeon:version"]` |
| `path=$.version` | `payload.version` |

The CLI never strips a literal `aeon:` prefix or tries another mapping.
An older file may parse with a different meaning. A successful decode
cannot identify the producer's mapping.

## Installation

```bash
pnpm add -D @altopelago/aeon-cli
```

Or run a pinned release directly:

```bash
npx @altopelago/aeon-cli@0.22.0-rc.1 check ./document.aeon
```

## Quick Start

```bash
aeon check ./document.aeon
aeon inspect ./document.aeon --json
aeon inspect ./document.aeon --telex --include-headers > ./output-v2.telex.aes
aeon telex decode ./stream.telex.aes
aeon telex canonicalize ./stream.telex.aes
aeon telex materialize ./stream.telex.aes --scope full
aeon film decode ./stream.film.aes
aeon film materialize ./stream.film.aes
aeon finalize ./document.aeon --json
aeon fmt ./document.aeon --write
```

## Commands

- `aeon version` - show the CLI version
- `aeon check <file>` - validate an AEON document with CI-friendly exit codes
- `aeon doctor` - check environment and contract registry wiring
- `aeon fmt [file]` - format AEON source, writing to stdout unless `--write` is used
- `aeon inspect <file>` - inspect Assignment Events, diagnostics, and optional annotations
- `aeon inspect <file> --telex` - export body events as Telex (`--include-headers` is explicit)
- `aeon telex decode|canonicalize|materialize <file>` - read Telex documents
- `aeon film decode|materialize <file>` - import or materialize Film v1
- `aeon finalize <file>` - materialize AEON into JSON, map, header, or full views
- `aeon bind <file>` - run the typed runtime binding pipeline with a schema
- `aeon integrity validate|verify|sign <file>` - work with integrity envelopes

## Common Options

`fmt` uses reference-safe canonical ordering and preserves an absent header. It rejects
authored missing, forward and self references before sorting rather than
repairing them. It does not evaluate references or enforce profile/schema
policy. Use the canonical library's explicit `{ target: 'legacy', ordering: 'lexical-v1' }` options
only when reproducing historical source bytes; the CLI has no compatibility
ordering flag. Integrity hashing/receipt verification remains unchanged.

- `--json` - emit machine-readable JSON where supported
- `--annotations` - include annotation stream records
- `--annotations-only` - inspect only annotation stream records
- `--sort-annotations` - sort annotations deterministically
- `--scope payload|header|full` - choose finalization scope
- `--projected` and `--include-path <path>` - materialize selected canonical paths
- `--recovery` - permit partial tooling output with legacy inspection or finalization
- `--max-input-bytes <n>` - fail closed on oversized UTF-8 input
- `--datatype-policy reserved_only|allow_custom` - control custom datatype acceptance
- `--rich` - shortcut for `--datatype-policy allow_custom`

Use `aeon fmt --warn-newlines [file]` to opt in to a
`CANONICAL_NON_LF_NEWLINE` advisory. It reports a source location on stderr if
a decoded string literal or datatype string clarifier contains CRLF or bare CR. Canonical stdout, file
output with `--write`, and the exit code stay the same with the flag enabled.

## Exit Codes

- `0` - no errors
- `1` - AEON diagnostics or validation errors were present
- `2` - CLI usage error, missing file, bad option, or unreadable input

## Output Contract

The CLI is designed for stable automation. Its observable command behavior is
tracked in [`OUTPUT_CONTRACT.md`](./OUTPUT_CONTRACT.md).

## Notes

- The default processing path is fail-closed.
- `--recovery` is intended for editors and diagnostics, not production loading.
- The CLI does not execute AEON documents or coerce values into application
  semantics.
- Film support is reader-only. The CLI deliberately exposes no Film encoder or
  canonical writer while the durable-writer gate remains open.
