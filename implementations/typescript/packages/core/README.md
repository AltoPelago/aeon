# @altopelago/aeon-core

For revised AEON 1.0, see [writing a revised document](../../../../docs/implementations/header-prose-consumers.md#writing-a-revised-document).
In this checkout, `compile` defaults to `header-prose`. Omitted headers stay
absent. For historical replay use `compile(input, { target: 'legacy' })`.
An old `aeon:header` binding may be valid payload under the revised grammar.

The canonical, safe entry point for AEON processing.

## Installation

```bash
pnpm add @altopelago/aeon-core
```

Implementation docs:

- [`docs/implementations/typescript/api/core.md`](../../../../docs/implementations/typescript/api/core.md)

## Quick Start

```ts
import { compile } from '@altopelago/aeon-core';

const input = `
config = {
  host = "localhost"
  port:int32 = 8080
}
`;

const result = compile(input);

if (result.errors.length === 0) {
  for (const event of result.events) {
    console.log(event.path, event.value);
  }
} else {
  for (const error of result.errors) {
    console.error(error.message);
  }
}
```

## What You Get

- `events`: Assignment Events emitted from the source document
- `errors`: diagnostics from lexing, parsing, and downstream compile phases

## Common Patterns

### Fail closed by default

`compile()` returns an empty `events` array if any phase reports errors.
That is the production-safe default.

### Recovery mode for tooling

Use recovery mode only when partial output is useful for editors or diagnostics:

```ts
const result = compile(input, { target: 'legacy', recovery: true });

console.log(result.events); // may be partial
console.log(result.errors); // all known issues
```

> Warning: recovery mode is for tooling only.

### Typical next step

Call `checkDocumentConformance(result)` before schema validation. It returns
the first diagnostic or failed authored claim, or `null` on success.
`result.inspection` distinguishes an external mode override from the declared
mode. Unsupported versions produce warnings.

### Interoperate through Telex

The native workflow remains `compile()`. Use `compileToTelex()` when events
must cross a process or implementation boundary, or `exportTelex()` when you
already have Core assignment events:

```ts
import { compile, compileToTelex, exportTelex, decodeTelex2 } from '@altopelago/aeon-core';

const native = compile('answer = 42');
const wire = exportTelex(native.events);
const portable = decodeTelex2(new TextEncoder().encode(wire), { nodes: 'tagged' }).events;

const direct = compileToTelex('answer = 42');
console.log(direct.telex);
```

Both exports default to tagged Telex 2. `compileToTelex` withholds output on
a failed claim. For historical Telex 1 use `compileToTelex(input, { compile:
{ target: 'legacy' } })` or `exportTelex(events, { target: 'legacy' })`.
The standalone `parseTelex` still reads Telex 1.

Headers are excluded by default. Set `includeHeaders: true` to use the explicit
`aeon.document.v1` header plane. Its v1 addresses use the header member itself:
`:poem = "x"` and `:aeon = { poem = "x" }` both produce
`header=$.poem`. The quoted body key `"aeon:poem" = "x"` produces
`path=$.["aeon:poem"]`.

`origin` and `span` remain optional. Pass the exact, unnormalized UTF-8 artifact
as `sourceBytes` to `compileToTelex()` or `exportTelex()` to derive a
`sha256:<digest>` origin and convert Core's native UTF-16 source indexes to
portable UTF-8 byte ranges. The supplied bytes are an assertion that they are
the artifact from which the native events were compiled; do not pass a
normalized or re-encoded substitute.

For a legacy assignment-event boundary that also needs compatibility evidence,
use `adaptTypeScriptAssignmentEventsToPortableAes()`. It returns strict
portable events and a conversion report under the named
`aeon.typescript.assignment-events.v0-to-aes.events.v1` adapter. Local spans
without an immutable origin are omitted and reported. Its optional
`sourceBytes` input enables the same source-backed conversion while preserving
the report.

Film v1 uses the same portable AES records through a binary reader boundary:

```ts
import { decodeFilm } from '@altopelago/aeon-core';

const stream = decodeFilm(filmBytes);
console.log(stream.records);
```

`decodeFilm()` returns only completely validated streams. `decodeFilmSyntax()`
and `IncrementalFilmDecoder` are available for provisional tooling. Film support
is reader-only; Core does not export a Film encoder or AEON-to-Film writer.

### Inspect the file preamble without full parsing

Use `inspectFilePreamble()` to read only the allowed file-header slot for:
- a leading `#!...` shebang
- a `//! format:<id>` host directive on line 1, or line 2 after a shebang

```ts
import { inspectFilePreamble } from '@altopelago/aeon-core';

const info = inspectFilePreamble('#!/usr/bin/env aeon\n//! format:aeon.test.v1\nvalue = {');
console.log(info.format); // "aeon.test.v1"
```

## API

### `compile(input, options?)`

Compiles an AEON document into Assignment Events.

**Parameters:**
- `input: string` — AEON document source text
- `options?: CompileOptions`
  - `target?: 'header-prose' | 'legacy'` — Select one source grammar
  - `recovery?: boolean` — Enable legacy recovery mode (default: `false`)
  - `maxInputBytes?: number` — Maximum accepted UTF-8 input size before fail-closed rejection
  - `maxAttributeDepth?: number`
  - `maxSeparatorDepth?: number`
  - `emitAnnotations?: boolean`
  - `datatypePolicy?: 'reserved_only' | 'allow_custom'`

**Returns:** `CompileResult`
- `events: AssignmentEvent[]` — Assignment events (empty if errors and not in recovery mode)
- `errors: AEONError[]` — All errors from all phases
- `header` — Parsed header metadata for downstream finalization/runtime projection

### `inspectFilePreamble(input)`

Reads only the file-header preamble slot and returns:
- `shebang`
- `hostDirective`
- `format`
- `span`

### Radix metadata helpers

Core re-exports `aeonRadixDigitValue(character)` and
`aeonRadixBaseFromDatatype(datatype)` so adapters and validators can share the
same case-sensitive base-2-through-base-64 definitions.

### Telex boundary APIs

- `compileToTelex(input, options?)`
- `exportTelex(events, options?)`
- `parseTelex`, `encodeTelex`, `canonicalizeTelex`
- `validateTelex`, `validateTelexRecords`

### Film reader APIs

- `decodeFilm(input, options?)`
- `decodeFilmSyntax(input, options?)`
- `IncrementalFilmDecoder`
- `normalizeFilmLimits(options?)`
- `aesStreamLimits(limits)` selects the encoding-neutral structural/event
  subset of an AltoPelago limits document without importing Telex byte limits

## Exported Types

- `CompileResult` — Return type of `compile()`
- `CompileOptions` — Options for `compile()`
- `AssignmentEvent` — Individual binding event
- `CanonicalPath` — Path representation
- `AEONError` — Union of all error types
- `Span`, `Position` — Source location types
- `formatPath()` — Utility to format paths as strings

## Lower-Level Packages

For advanced tooling, lower-level packages are available but considered unstable:

- `@altopelago/aeon-lexer` — Tokenization
- `@altopelago/aeon-parser` — AST construction
- `@altopelago/aeon-aes` — Event emission and validation

These APIs may evolve. Prefer `@altopelago/aeon-core` for stable usage.

For the implementation-defined option surface and security-oriented controls, see:

- [`docs/implementations/typescript/limits-and-policies.md`](../../../../docs/implementations/typescript/limits-and-policies.md)
