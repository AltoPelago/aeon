# @altopelago/aeon-canonical

Canonical AEON emitter.

This package produces a deterministic AEON text representation suitable for
hashing, diffing, and signing. In this checkout `canonicalize` and
`canonicalizeAes` default to the revised `header-prose` grammar. They
preserve an absent header and return empty text on failure.
Use `{ target: 'legacy' }` for historical canonical bytes.

## Quick Start

### Canonicalize existing AEON text

```ts
import { canonicalize } from '@altopelago/aeon-canonical';

const result = canonicalize('b = 1\na = 2', {
  maxSeparatorDepth: 8,
  maxAttributeDepth: 8,
});
if (result.errors.length === 0) {
  console.log(result.text);
}
```

### Canonicalize native AES

Pass the native TypeScript assignment events returned by a successful
`compile()` call to `canonicalizeAes()`. Canonicalization applies its own
limits. Pass the same parser options to both calls when compilation uses
limits above the canonical defaults, such as `maxClarifierValues` or
`maxAttributeDepth`.

```ts
import { compile } from '@altopelago/aeon-core';
import { canonicalizeAes } from '@altopelago/aeon-canonical';

const options = { maxClarifierValues: 2 };
const compiled = compile('value:custom[1, 2] = 0', options);
if (compiled.errors.length === 0) {
  const result = canonicalizeAes(compiled, options);
  if (result.errors.length === 0) console.log(result.text);
}
```

The entry point uses reference-safe ordering. Supply complete native assignment
events in document order, with each parent before its children and contiguous
indexed children. Child events determine container contents. When editing a
literal, supply its updated AST value. Attributes are carried in their owner's
native annotations. Keep the compile result's header metadata when replaying an
explicit empty historical header. References are checked in the supplied event order, and
structural depth limits apply before rendering. Errors return diagnostics with
empty text.

### Advisory newline diagnostics

Pass `{ warnNewlines: true }` to `canonicalize` to report one
`CANONICAL_NON_LF_NEWLINE` advisory when a decoded string literal or datatype string clarifier contains
CRLF or bare CR. Read it from `result.warnings`, which is present when
the advisory applies to successful canonical output. The warning includes
the first affected string's source span. The option defaults to off.

The check uses the decoded value after the string syntax has been applied.
LF-only values, literal backslashes and CRLF used only between source
statements do not trigger it. Canonical text and decoded values stay the
same with either setting.

### Emit AEON from a plain object

```ts
import { emitFromObject } from '@altopelago/aeon-canonical';

const result = emitFromObject(
  {
    name: 'miss-monsoon',
    settings: { targetLufs: -14 },
  },
  { includeHeader: true }
);
```

### Reference-safe canonical ordering

The default contract validates authored Core references,
then emits the smallest eligible decoded key after every step. It preserves
references rather than evaluating them:

```ts
const result = canonicalize('d=3\nc=2\nb=~c\na=1', {
  ordering: 'reference-safe-v1',
  maxOrderingEdges: 1_000_000,
});
// Body order: a, c, b, d. No header is added.
```

The option covers header fields, root bindings, object members, and attribute
entries, including nested metadata. List, tuple, and node-child positions remain
unchanged. Decoded keys are compared by Unicode scalar value. Missing, forward,
and self references in the authored source are rejected before sorting. Profile and schema approval remain separate.

Quoted reference selectors use canonical string escaping, preserving control
characters in decoded keys without introducing raw line breaks into references.

`maxOrderingEdges` caps distinct projected dependency edges; it defaults to
1,000,000 and accepts non-negative safe integers. Ordering failures return
diagnostics and empty text, without an alphabetical fallback.

Omitting `ordering` selects `reference-safe-v1`. For historical source bytes,
explicitly select `{ target: 'legacy', ordering: 'lexical-v1' }`; that compatibility contract does not
validate authored references. Do not mix the two contracts' hashes/signatures.
The same default applies to the [Rust API](../../../rust/README.md#reference-safe-canonical-ordering),
the pure-Python reference API (see the
[Python guide](../../../../docs/implementations/python/README.md)),
the [installed native-Python facade](../../../rust/crates/aeon-python/README.md#reference-safe-canonical-ordering),
the [WASM API](../wasm/README.md#reference-safe-canonical-ordering) and its process
pipeline, and all three `fmt` CLIs. Integrity receipt/event hashing remains its
separate historical projection. Telex canonicalization is unchanged. Existing stored source digests must retain their original contract.

## What This Package Does

- canonicalizes parsed AEON documents into stable text
- emits deterministic AEON from plain TypeScript objects
- defaults to reference-safe ordering, with explicit historical lexical compatibility
- canonicalizes Telex v1 independently from AEON source canonicalization

## Common Patterns

### Include a generated header when emitting

```ts
const result = emitFromObject(
  { name: 'miss-monsoon' },
  { includeHeader: true }
);
```

### Override emitted header fields

```ts
const result = emitFromObject(
  { name: 'miss-monsoon' },
  {
    includeHeader: true,
    header: {
      encoding: 'utf-8',
      mode: 'transport',
      profile: 'aeon.gp.profile.v1',
      version: '1.0',
    },
  }
);
```

## API

- `canonicalize(input, options?)`
- `canonicalizeAes({ events, header? }, options?)`
- `canonicalizeTelex(input, options?)`
- `emitFromObject(object, options?)`

## Notes

- Object output omits headers unless `includeHeader` is true. With no supplied fields, the requested header contains only version `^1.0`.
- Uses reference-safe ordering by default; select `lexical-v1` only for historical compatibility.
- Preserves reference tokens (`~` / `~>`).
- Parses separator-spec depth up to the AEON v1 capability floor (`8`) during canonicalization.
- `emitFromObject` emits deterministic AEON from plain TS objects and fails closed on unsupported values.
