# Finalize API

Informative status: implementation documentation for `@altopelago/aeon-finalize`.

## Package

- Module: `@altopelago/aeon-finalize`
- Entry point: [`implementations/typescript/packages/finalize/src/index.ts`](../../../../implementations/typescript/packages/finalize/src/index.ts)

## Primary entry points

- `finalizeJson(aes, options?)`
- `finalizeLinkedJson(aes, options?)`
- `finalizeMap(aes, options?)`
- `mapSubtree(document, path)`
- `finalizeNode(aes, options?)`

These functions transform AES into deterministic downstream document shapes.

## Options

```ts
interface FinalizeOptions {
  readonly mode?: 'strict' | 'loose';
  readonly materialization?: 'all' | 'projected';
  readonly includePaths?: readonly string[];
  readonly scope?: 'payload' | 'header' | 'full';
  readonly header?: {
    readonly fields: ReadonlyMap<string, AssignmentEvent['value']>;
  };
}
```

## Behavior

- `mode`
  Controls strict vs loose finalization behavior.
- `materialization`
  `all` materializes the full document. `projected` restricts output to included paths.
- `includePaths`
  Canonical paths used when `materialization` is `projected`.
- `scope`
  Selects whether finalization returns payload only, header only, or `{ header, payload }`.
- `header`
  Optional parsed header metadata used by `header` and `full` scopes.

## Projected Map

A [Map selection](../../implementation-guideline.md#finalize-map-selection)
includes the requested paths and their descendants in source order.
Use `document.entries.get(path)` for a single occurrence or iterate
`mapSubtree(document, path)` for all retained entries at or below that path.
For example, `document.entries.get("$.title.@.lang")` retrieves one attribute.

## Projected JSON

For `finalizeJson` and `finalizeLinkedJson`, each selected source path includes
its subtree. Ancestors contain only what the selection needs. Lists, tuples
and node children compact in source order, regardless of request order or
duplicate selectors. Indexed attributes use `@items` at the emitted index.
When only attributes are selected for an omitted item, `@sourceItems`
retains that source index. See the [mixed selection example](../../implementation-guideline.md#finalized-metadata-projection).

Linked JSON resolves pointers against the original source and translates
targets to their output positions. An omitted target produces
`POINTER_TARGET_NOT_MATERIALIZED`.

## Output shapes

- `finalizeJson()`
  Produces a JSON-compatible object graph.
- `finalizeLinkedJson()`
  Produces a JSON-compatible object graph with live `~>` pointer aliases linked as getters/setters.
- `finalizeMap()`
  Produces a canonical path keyed map representation.
- `finalizeNode()`
  Produces a typed finalized node tree.

Each result may include `meta.errors` and `meta.warnings`.

## Notes

- `@altopelago/aeon-finalize` consumes AES. It is downstream of parsing and emission.
- Finalization options are implementation controls, not AEON document syntax.

## Example

```ts
import { compile } from '@altopelago/aeon-core';
import { finalizeJson } from '@altopelago/aeon-finalize';

const compiled = compile('app = { name = "aeon" }');
const finalized = finalizeJson(compiled.events, {
  mode: 'strict',
  scope: 'payload',
  ...(compiled.header ? { header: compiled.header } : {}),
});
```
