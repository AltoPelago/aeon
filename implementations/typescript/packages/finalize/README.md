# @altopelago/aeon-finalize

Minimal finalization utilities for AEON.

This package consumes Assignment Events (AES) and produces deterministic
finalized document maps. It does not interpret values or apply runtime
semantics. It only aggregates AES into a canonical, path-indexed structure.

## Quick Start

```ts
import { finalizeMap } from '@altopelago/aeon-finalize';

const { document, meta } = finalizeMap(aes, { mode: 'strict' });
if (!meta?.errors?.length) {
  console.log(document.entries.get('$.config.host'));
}
```

## Common Outputs

### JSON output

```ts
import { finalizeJson } from '@altopelago/aeon-finalize';

const { document, meta } = finalizeJson(aes, { mode: 'strict' });
if (!meta?.errors?.length) {
  console.log(document);
}
```

### Linked JSON output

```ts
import { finalizeLinkedJson } from '@altopelago/aeon-finalize';

const { document, meta } = finalizeLinkedJson(aes, { mode: 'strict' });
if (!meta?.errors?.length) {
  document.alias = 3;
}
```

### Portable AES JSON output

For a complete Telex 2 stream with tagged nodes, pass the decoded events
and their context together.

```ts
import { decodeTelex2 } from '@altopelago/aeon-aes';
import { finalizePortableJson } from '@altopelago/aeon-finalize';

const { events, context } = decodeTelex2(bytes, { nodes: 'tagged' });
const { document, meta } = finalizePortableJson(events, context);
```

This path requires `aes.complete.v1`. A partial stream needs external state
before it can be materialized. The default `header-prose` target projects
normalised `ProseLiteral` values as JSON strings. Header records require an
explicit `aeon.document.v1` projection.

For Telex 1 or Film 1, the SDK readers select the legacy vocabulary
automatically. When using records from `parseTelex` directly, select it
explicitly.

```ts
const result = finalizePortableJson(telex.records, {
  target: 'legacy',
  profile: telex.profile,
  projection: telex.projection,
});
```

### Node output

```ts
import { finalizeNode } from '@altopelago/aeon-finalize';

const { document } = finalizeNode(aes, { mode: 'strict' });
console.log(document.root);
```

## Common Patterns

### Select map entries by subtree

Use the complete indexed event stream from Core. For a document containing
`a = { b = [10, 20], c = 30 }`, the selection below returns `$.a.b`,
`$.a.b[0]` and `$.a.b[1]` in source order.

```ts
import { finalizeMap, mapSubtree } from '@altopelago/aeon-finalize';

const { document } = finalizeMap(aes, {
  materialization: 'projected',
  includePaths: ['$.a.b[1]', '$.a.b'],
});
const exact = document.entries.get('$.a.b[1]');
const branch = [...mapSubtree(document, '$.a.b')];
```

Both lookups operate on the returned map. Overlapping requests include each
occurrence once. A missing path or an empty selection contributes no entries.
Use `$` to select the whole payload. No implicit ancestor entries are added.

Map entries retain their original indices and authored datatype presence.
A container carries its own kind, span and node tag where applicable.
Its children and attributes have separate entries. Selecting just
`$.pill.@.id` returns that attribute alone. References keep their symbolic
targets even when those targets are absent from the selected map.

### Project JSON paths

```ts
const { document } = finalizeJson(aes, {
  mode: 'strict',
  materialization: 'projected',
  includePaths: ['$.app.name'],
});
```

### Transform a finalized node document

```ts
import { transformDocument } from '@altopelago/aeon-finalize';

const next = transformDocument(nodeDocument, {
  leave(node) {
    if (node.type === 'String') {
      return { ...node, value: node.value.toUpperCase() };
    }
  },
});
```

## API

- `finalizeMap(aes, options)`
- `mapSubtree(document, root)`
- `finalizeJson(aes, options)`
- `finalizeLinkedJson(aes, options)`
- `finalizePortableJson(records, options)`
- `finalizeNode(aes, options)`
- `finalizeWithProfile(aes, options)`

Type contract:

```ts
export interface FinalizeOptions {
  readonly mode?: 'strict' | 'loose';
  readonly materialization?: 'all' | 'projected';
  readonly includePaths?: readonly string[];
  readonly scope?: 'payload' | 'header' | 'full';
  readonly header?: { readonly fields: ReadonlyMap<string, Value> };
  readonly maxMaterializedWeight?: number;
  readonly maxReferenceDepth?: number;
}

export interface FinalizeResult {
  readonly document: FinalizedMap;
  readonly meta?: FinalizeMeta;
}

export interface FinalizedMap {
  readonly entries: ReadonlyMap<string, FinalizedEntry>;
}

export interface FinalizedEntry {
  readonly path: string;
  readonly structuralId?: string | null;
  readonly value: MapValue;
  readonly span: Span;
  readonly datatype?: string;
}
```

## Notes

- Strict mode records duplicate paths as errors.
- Loose mode records duplicate paths as warnings and keeps the first entry.
- Map/node finalization preserves structural identities and symbolic references.
- JSON finalization is a semantic materialization: it converts AEON values into JSON-compatible primitives and containers and intentionally omits structural identities. It may materialize clone references, while linked JSON may also materialize pointer aliases. Use map, node, or AES output when occurrence identity must be retained.
- `finalizeJson(...)` materializes clone references into concrete JSON values and can enforce `maxMaterializedWeight` and `maxReferenceDepth` to fail closed on clone-amplification growth.
- `finalizeLinkedJson(...)` is the opt-in live materialization variant for `~>` pointer aliases.
- `maxMaterializedWeight` counts the portable AES occurrences copied into the result, including expanded roots, retained attributes and empty containers. Each destination reserves its full selected subtree once. A failed reservation leaves the clone token and the remaining budget intact.
- A clone copies the target value and its contained bindings. The receiver retains its own attributes. On a cloned node these appear inline under `@` even when only that attribute was requested for a named node.
- `maxReferenceDepth` is an implementation-facing budget control, not a Core or AEOS conformance surface.
- Binding attributes project under reserved `@` objects in JSON output.
- Exact keys `@`, `$`, `$node`, and `$children` are reserved in JSON/node materialization and produce deterministic errors on collision.
- Node values project with reserved `$node`, optional `@`, and `$children` members.
- In projected JSON, each requested path includes its subtree. Implicit ancestors carry only selected data. Selecting `$.pill.@.id` on a node emits its `@` object with `id` and omits `$node` and `$children`.
- In JSON output, lists, tuples and node children compact in source order. Repeated or overlapping paths include each item once. Selectors, diagnostics and pointer resolution use source indices.
- Indexed attributes on emitted items use `@items` with compacted output indices. Attributes selected independently of an omitted item use `@sourceItems` with original indices. These two keys are reserved in attributes.
- Scoped maps use header-plane events when available and fall back to parsed header fields. Full scope separates `$.header` and `$.payload` paths. JSON header and full scopes require parsed header metadata.

## Output Profiles

Built-in output profiles:
- `json` → `finalizeJson`
- `linked-json` → `finalizeLinkedJson`
- `map` → `finalizeMap`
- `node` → `finalizeNode`

Use `finalizeWithProfile(...)` or register your own in a custom registry.
