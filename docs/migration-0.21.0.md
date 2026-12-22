# AEON 0.21.0 document header migration

The TypeScript workspace moves from
0.20.0 and the Rust and Python implementations move from 0.19.0. AEON, Telex
and Film keep their v1 identifiers. The identifiers alone cannot distinguish
the two header mappings.

## Read and write document streams

The native header namespace from [0.19.0](migration-0.19.0.md) stays the same.
The 0.21.0 default document mapping removes the synthetic prefix from the
portable address. The field name selects the namespace.

| AEON source | Native address | Portable field | Full JSON |
| --- | --- | --- | --- |
| `aeon:version = "1"` | `$.<"aeon">.version` | `header=$.version` | `header.version` |
| `aeon:header = { "aeon:version" = "2" }` | `$.<"aeon">.["aeon:version"]` | `header=$.["aeon:version"]` | `header["aeon:version"]` |
| `version = "body"` | `$.version` | `path=$.version` | `payload.version` |

Use the structured form to put both header keys in one document. Save the
following as `example.aeon`.

```aeon
aeon:header = { version = "1", "aeon:version" = "2" }
version = "body"
```

With the TypeScript CLI, Rust CLI or pure Python CLI, substitute the
corresponding executable for `aeon`.

```sh
aeon inspect example.aeon --telex --include-headers > example.telex
aeon telex materialize example.telex --scope full
```

The resulting `document` contains both header members and a separate payload.
Compare the stream with the [shared fixture](../test-fixtures/cli-header-planes.telex).
The CLI assumes the current mapping without revision flags. The CLI rejects
invalid Telex documents before emitting canonical bytes.

## Upgrade consumers

On shared or durable routes, keep new writers disabled while you deploy
readers. Verify that every required consumer can read the selected mapping,
test replay and restore, and observe a healthy reader canary. Then fence
older writers before enabling the new writers for that group. Keep compatible
readers available after the first write, even during rollback. Follow the
[AES deployment sequence](https://aeonite.org/specs/aes-compatibility-v1.html#6-reader-first-deployment-barrier).

1. Regenerate document streams from the original AEON source. An older stream
   may still parse with a different meaning. Never strip a literal `aeon:`
   from an input key. Rebuild byte-dependent lengths, hashes and signatures
   through the normal producer pipeline.
2. Use the document exporter when headers matter. TypeScript Core
   `compileToTelex(source, { includeHeaders: true })` and header-inclusive
   `exportTelex` now use the canonical mapping. The named compatibility
   adapter and explicitly pinned migration APIs have separate contracts.
   Body-only exports, including the native Python `compile_to_telex(source)`
   helper, omit headers.
3. Test the header and payload scopes separately. For tagged Film, select
   the agreed layout separately from the header mapping. The TypeScript
   CLI reads tagged Film v1 with the same header addresses as Telex.
4. Upgrade POEM transport peers together. The root is `header=$.poem`.
   Neither the literal member `header=$.["aeon:poem"]` nor the body field
   `path=$.poem` supplies POEM metadata.

Keep frozen fixtures with the readers that produced their evidence. The
[CLI output contract](../implementations/typescript/packages/cli/OUTPUT_CONTRACT.md#document-input-contract)
records the mapping and layout revisions used by the current CLI.
