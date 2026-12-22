# @altopelago/aeon-cli

Command-line tools for parsing, checking, formatting, finalizing, and inspecting
AEON documents.

In this checkout, Telex and Film document reads use canonical header addresses.
The Core address `$.<"aeon">.version` becomes `header=$.version`. A header at
`$.["aeon:version"]` keeps its literal name, and `path=$.version` stays in
the body.

### Input revisions in this checkout

Use a trusted producer contract or a versioned manifest to identify the input.
Supply `--header-mapping-revision` for Telex with a projection or header
record, even for payload-only materialization. Plain body-only Telex needs
no pin. All Film input requires both the header mapping and the independent
`--film-layout-revision`. The CLI accepts only the values shown below.
The flags assert how the producer wrote the file. They cannot establish
its origin. Never infer the mapping from an address or a successful decode.

```bash
mapping=08397dcbd5a77ab3357906befac4757b9c07496e
layout=7fd63f608aaa5925af21a49e5285ddc29f6910e6
aeon telex decode ./document.telex --header-mapping-revision "$mapping"
aeon telex canonicalize ./document.telex --header-mapping-revision "$mapping"
aeon telex materialize ./document.telex --header-mapping-revision "$mapping" --scope full
aeon film decode ./document.film --header-mapping-revision "$mapping" --film-layout-revision "$layout"
aeon film materialize ./document.film --header-mapping-revision "$mapping" --film-layout-revision "$layout" --scope full
```

Missing, historical, unknown or duplicate pins fail with exit code 2 and
no standard output. Migrate historical files separately using their
[known mapping](../../../../docs/implementations/aes-header-cutover-reader.md).
These requirements apply to the source checkout. The 0.20.0 release
predates the revision flags.

## Installation

```bash
pnpm add -D @altopelago/aeon-cli
```

Or run a pinned release directly:

```bash
npx @altopelago/aeon-cli@0.20.0 check ./document.aeon
```

## Quick Start

```bash
aeon check ./document.aeon
aeon inspect ./document.aeon --json
aeon inspect ./document.aeon --telex
aeon inspect ./document.aeon --telex > ./body.telex
aeon telex decode ./body.telex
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
- `aeon telex decode|canonicalize|materialize <file>` - read Telex with the input revisions above
- `aeon film decode|materialize <file>` - import or materialize Film v1
- `aeon finalize <file>` - materialize AEON into JSON, map, header, or full views
- `aeon bind <file>` - run the typed runtime binding pipeline with a schema
- `aeon integrity validate|verify|sign <file>` - work with integrity envelopes

## Common Options

`fmt` uses reference-safe canonical ordering (canonical CTS 0.4). It rejects
authored missing, forward and self references before sorting rather than
repairing them. It does not evaluate references or enforce profile/schema
policy. Use the canonical library's explicit `ordering: 'lexical-v1'` option
only when reproducing historical source bytes; the CLI has no compatibility
ordering flag. Integrity hashing/receipt verification remains unchanged.

- `--json` - emit machine-readable JSON where supported
- `--annotations` - include annotation stream records
- `--annotations-only` - inspect only annotation stream records
- `--sort-annotations` - sort annotations deterministically
- `--scope payload|header|full` - choose finalization scope
- `--projected` and `--include-path <path>` - materialize selected canonical paths
- `--recovery` - emit partial tooling output while still reporting errors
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
