# @altopelago/aeon-cli

Command-line tools for parsing, checking, formatting, finalizing, and inspecting
AEON documents.

In this checkout, Telex and Film document reads use canonical header addresses.
The Core address `$.<"aeon">.version` becomes `header=$.version`. A header at
`$.["aeon:version"]` keeps its literal name, and `path=$.version` stays in
the body. Migrate archived files using their [known mapping](../../../../docs/implementations/aes-header-cutover-reader.md)
before using these defaults. Use the CLI with files known to use AES mapping
`08397dcbd5a77ab3357906befac4757b9c07496e` and, for Film, tagged layout
`7fd63f608aaa5925af21a49e5285ddc29f6910e6`. A successful decode cannot
establish which mapping the producer used.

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
aeon telex decode ./stream.telex.aes
aeon telex canonicalize ./stream.telex.aes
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
- `aeon telex decode|canonicalize <file>` - import or canonicalize Telex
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
