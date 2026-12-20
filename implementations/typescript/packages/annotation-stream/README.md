# @altopelago/aeon-annotation-stream

Annotation and comment attachment stream generation for AEON.

## Installation

```bash
pnpm add @altopelago/aeon-annotation-stream @altopelago/aeon-core
```

## Usage

```ts
import { compile } from '@altopelago/aeon-core';
import { buildAnnotationStreamFromSource } from '@altopelago/aeon-annotation-stream';

const source = '/( build )/\nanswer = 42';
const result = compile(source, { emitAnnotations: false });

if (result.errors.length === 0) {
  const records = buildAnnotationStreamFromSource(source, result.events);
  console.log(records[0]?.kind); // instructions
}
```

## Reading annotation kinds

Line and block forms use the same six kinds. Read `record.kind` for the
channel and `record.form` for the form. The consuming format defines the
meaning of the text inside the delimiters.

| Line | Block | Kind |
| --- | --- | --- |
| `//#` | `/# … #/` | `doc` |
| `//@` | `/@ … @/` | `annotation` |
| `//?` | `/? … ?/` | `hint` |
| `//{` | `/{ … }/` | `structure` |
| `//[` | `/[ … ]/` | `profile` |
| `//(` | `/( … )/` | `instructions` |

When migrating archived records with `kind: "reserved"`, move the recognized
`structure`, `profile` or `instructions` subtype into `kind` and omit
`subtype`. Keep raw text, spans, placement, targets and source order intact.
Some older Python records used `future` for instructions. Reclassify those
from the opening delimiter or reparse the source. Never infer a channel from
the payload. Lexer users should likewise read `comment.channel` directly.

## What This Package Does

- binds AEON comments and source annotations to nearby structural targets
- emits annotation stream records without mutating canonical data semantics
- preserves source-oriented metadata for editors, documentation tools, and
  semantic processors

## API

- `buildAnnotationStream({ tokens, events, spans })`
- `buildAnnotationStreamFromSource(source, events)`
- `buildAnnotationStreamFromSourceAndSpans(source, events, spans)`
- annotation record and placement metadata types

## When To Use It

Use this package when you need comment and annotation binding behavior directly.
For the stable compile entry point, prefer `@altopelago/aeon-core` and enable annotation emission there when appropriate.

## Notes

- Annotation streams are separate from canonical data output.
- Semantic comments can guide tools without changing finalized JSON.
- Attribute values remain part of the structural AEON data model; comment
  annotations remain soft metadata.
