# Experimental TypeScript AES header cutover reader

This reader implements the header interpretation in the [canonical AES header
cutover candidate][spec]. Ordinary Telex and Film reads now use the canonical
mapping. The active POEM v1 binding requires `header=$.poem`. The frozen
POEM CTS 0.1 mapping remains historical. When reading archives, select
the appropriate pinned reader before interpreting addresses.

Supply both AES revisions from trusted configuration or envelope context.
Film also takes an independent layout revision. A revision internal to the
carrier, its preamble or the spelling of an address cannot choose a mapping.
The reader rejects missing, unknown and mismatched commitments before it
interprets any record.

```ts
import {
    readHeaderCutoverTelex,
    CANONICAL_HEADER_MAPPING_REVISION,
} from '@altopelago/aeon-aes';

const result = readHeaderCutoverTelex(
    'telex.aes=1\nprojection=aeon.document.v1\n\nheader=$.poem\nkind=ObjectNode\n',
    {
        inputMappingRevision: CANONICAL_HEADER_MAPPING_REVISION,
        routeMappingRevision: CANONICAL_HEADER_MAPPING_REVISION,
        requireDocumentProjection: true,
    },
);

console.log(result.nativeAddresses); // ['$.<"aeon">.poem']
```

Use `readHeaderCutoverFilm(bytes, context)` for Film and set
`context.filmLayoutRevision` to the explicitly selected layout revision. Both
readers retain ordered records and their header/body discriminators. Native
header addresses add the header namespace and retain decoded member identity.
For example, revised `header=$.["aeon:mode"]` is the literal header member
`aeon:mode`, while the same wire bytes under the legacy pin represent `mode`.

The reader applies the current logical AES record rules, including tagged
`NodeLiteral` and complete header ancestry under a partial body profile.
`validateHeaderCutoverRecords` applies those rules to already decoded records.
`inspectHeaderCutoverFilmLayout` selects binary framing and may return archived
tagless node forms or physical descriptor forms that lack current logical AES
acceptance. Use the historical reader for semantic admission of those archived
node streams. Complete Telex and Film reads throw on syntax or AES errors and
give consumers records only after validation. Film logical validation failures
retain `FILM_AES_INVALID` and the underlying AES diagnostics. Use the existing
limits options for Telex/AES and Film byte and structural bounds.

## Reproduce the reader checks

Build the TypeScript AES package and its dependencies from the AEON checkout.

```sh
cd implementations/typescript
corepack pnpm install --frozen-lockfile
corepack pnpm --filter '@altopelago/aeon-aes...' build
corepack pnpm --filter @altopelago/aeon-aes test
```

From an [aeonite-cts checkout at the merged runner revision][cts], set
`AEON_CHECKOUT` to the absolute AEON checkout path and run this subset.

```sh
python3 runners/run_aes_header_cutover.py \
  --sut "node '$AEON_CHECKOUT/scripts/aes-header-cutover-reader-cts.mjs'" \
  --case overlap-revised-literal-mode \
  --case missing-input-mapping --case missing-route-mapping --case unknown-input-mapping \
  --case legacy-input-revised-route-overlap --case revised-input-legacy-route-overlap \
  --case legacy-rejects-revised-bare-address --case partial-body-complete-header \
  --case partial-body-orphan-header-with-body-parent --case partial-body-allows-missing-body-parent \
  --case duplicate-header --case late-header --case header-without-document-projection \
  --case stale-tag-under-revised-address \
  --case legacy-node-on-matching-layout --case legacy-node-on-other-layout \
  --case tagged-node-on-matching-layout --case tagged-node-on-other-layout
```

This runs 18 cases and 24 adapter calls for reading, logical validation and
Film layout selection. The legacy overlap case in CTS additionally requires
canonical Film re-encoding; the adapter now supports it. The separate
[source-carrier qualification](aes-header-cutover-source.md) runs the twelve
source cases and spelling comparison through the same adapter. The
[reprojection subset](aes-header-cutover-reprojection.md) covers the three
record conversion cases. The [migration evidence gate](aes-header-cutover-migration.md)
covers the cross-cutover integrity rejection. The [staged output subset](aes-header-cutover-staged.md)
covers terminal validation before release. The TypeScript adapter passes the
full 37-case experimental candidate suite. The Rust experiment also passes all
37 cases through its one-shot adapter; see its
[qualification guide](../../implementations/rust/experiments/header-cutover-source/README.md).
Canonical carrier adoption remains separate work.

[spec]: https://github.com/aeonite-org/aeonite-specs/blob/f73c90fc57d4df726e149bee82d5fcc03317c966/sources/aes/v1/aes-header-projection-cutover-v1.aeon
[cts]: https://github.com/aeonite-org/aeonite-cts/tree/bafd696b09c1b18b0b67e7ceca4fe2263be0e4b1
