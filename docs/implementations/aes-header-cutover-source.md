# Experimental TypeScript AES header source projection

`projectHeaderCutoverSource` projects AEON source into complete logical AES
records under explicit Core and output mapping revisions. The caller supplies
both revisions from trusted context. The projector checks them before parsing,
then validates the projected records under the selected mapping. Its return
value keeps `header` and `path` separate even when their address text matches.

```ts
import {
    projectHeaderCutoverSource,
    CANONICAL_HEADER_MAPPING_REVISION,
    REVISED_HEADER_MAPPING_REVISION,
} from '@altopelago/aeon-aes';

const result = projectHeaderCutoverSource(
    'aeon:poem = {}\n"aeon:poem" = {}',
    {
        coreRevision: REVISED_HEADER_MAPPING_REVISION,
        outputMappingRevision: CANONICAL_HEADER_MAPPING_REVISION,
    },
);
console.log(result.records);
// [{ header: '$.poem', kind: 'ObjectNode' },
//  { path: '$.["aeon:poem"]', kind: 'ObjectNode' }]
```

Core document export uses canonical headers. The pinned projector supports
`aes.complete.v1` and `aeon.document.v1`. It rejects
unsupported pins, invalid source and references, and over-limit source or AES
records as projection proceeds. An empty first header member has no legacy
representation and reports `AES_COMPAT_UNREPRESENTABLE` under the legacy pin.
Source provenance is omitted. Generic
`encodeTelex(result.records, { profile: 'aes.complete.v1', projection:
'aeon.document.v1' })` can serialize the validated records. Decode that output
with `readHeaderCutoverTelex` and the matching trusted revision pins.
`encodeHeaderCutoverFilm` can encode the same validated records under an
additional trusted Film layout revision. Read them with `readHeaderCutoverFilm`
and the same mapping and layout pins. The encoder requires an explicit `FilmStream`
context and checks Film field, record, buffering, and total byte limits as it
builds the canonical bytes. It does not change the general Film reader-first API.
The legacy Film layout cannot carry a `NodeLiteral` tag, so the encoder rejects
that combination; use the tagged Film layout for tagged nodes.

```ts
import { encodeHeaderCutoverFilm, TAGGED_FILM_LAYOUT_REVISION } from '@altopelago/aeon-aes';

const pins = {
    inputMappingRevision: CANONICAL_HEADER_MAPPING_REVISION,
    routeMappingRevision: CANONICAL_HEADER_MAPPING_REVISION,
    filmLayoutRevision: TAGGED_FILM_LAYOUT_REVISION,
    requireDocumentProjection: true,
};
const film = encodeHeaderCutoverFilm({
    profile: 'aes.complete.v1', profileExplicit: true,
    projection: 'aeon.document.v1', projectionExplicit: true,
    records: result.records,
}, pins);
```

## Qualification

The [experimental CTS 0.1 authority][cts] has twelve `project-source` cases:
eleven successful projections and one duplicate-header rejection. This step
checks 21 successful mapping runs against exact records, native addresses,
canonical Telex and Film bytes, then checks the rejection under both mappings.
It decodes each successful result under the matching reader pins. The copied vector
subset records the owning suite SHA-256, and the checker compares it against
the pinned CTS checkout before running the cases.

```sh
cd implementations/typescript
corepack pnpm --filter '@altopelago/aeon-aes...' build
cd ../..
AEONITE_CTS_ROOT=/absolute/path/to/aeonite-cts/cts \
  node scripts/check-aes-header-cutover-source.mjs
```

Use `aeonite-cts` revision
`bafd696b09c1b18b0b67e7ceca4fe2263be0e4b1`. The checker requires suite
SHA-256 `72b6d45807a6a7332bc226455e86f53766bb79efe7fade8e9896743695340a7e`.
The [experimental CTS runner][runner] also exercises the source and both carriers
through the one-shot adapter. Run it from the pinned `aeonite-cts` checkout with
`AEON_CHECKOUT` set to this checkout's absolute path:

```sh
python3 runners/run_aes_header_cutover.py \
  --sut "node '$AEON_CHECKOUT/scripts/aes-header-cutover-reader-cts.mjs'" \
  --case structured-literal-prefix --case quoted-body-key \
  --case unquoted-shorthand --case structured-shorthand-equivalent \
  --case quoted-body-header --case literal-header-and-body \
  --case shorthand-and-body --case empty-header-member \
  --case named-header-ordinary-node --case named-header-literal-prefix-node \
  --case named-header-distinct-with-body --case named-header-duplicate-decoded-member \
  --case equivalent-header-spellings
```

At the pinned CTS revision this runs twelve `project-source` cases and their
spelling comparison, with 107 adapter calls. For successful projections the
runner checks ordered records and native addresses, exact canonical Telex text
and Film bytes, and the full decoded stream after each encoding. The duplicate
case checks `DUPLICATE_KEY` at the AES stage without carrier output. The adapter
accepts only the candidate's `provenance=omit` source mode. This is an
experimental subset result, not a full CTS or durable Film writer claim. The separate
[reprojection subset](aes-header-cutover-reprojection.md) covers record
conversion. The [migration evidence gate](aes-header-cutover-migration.md)
covers the cross-cutover integrity rejection. Local TypeScript checks now
project named root header nodes under both mappings and round-trip them through
Telex and tagged Film, including a literal `aeon:` name and a body binding with
the same address text. Source provenance remains a later step. The separate
[staged output subset](aes-header-cutover-staged.md) covers terminal release
validation. The active POEM v1 binding uses `header=$.poem`. CTS 0.1 retains the historical mapping.

The [Rust experiment](../../implementations/rust/experiments/header-cutover-source/README.md)
now runs the full 37-case candidate using the same pinned suite. Its source
projector remains an experimental entry point with provenance omitted.

[cts]: https://github.com/aeonite-org/aeonite-cts/tree/bafd696b09c1b18b0b67e7ceca4fe2263be0e4b1
[runner]: https://github.com/aeonite-org/aeonite-cts/blob/bafd696b09c1b18b0b67e7ceca4fe2263be0e4b1/runners/run_aes_header_cutover.py
