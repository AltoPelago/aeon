# Experimental TypeScript AES header source projection

`projectHeaderCutoverSource` projects AEON source into complete logical AES
records under explicit Core and output mapping revisions. The caller supplies
both revisions from trusted context. The projector checks them before parsing,
then validates the projected records under the selected mapping. Its return
value keeps `header` and `path` separate even when their address text matches.

```ts
import {
    projectHeaderCutoverSource,
    REVISED_HEADER_MAPPING_REVISION,
} from '@altopelago/aeon-aes';

const result = projectHeaderCutoverSource(
    'aeon:poem = {}\n"aeon:poem" = {}',
    {
        coreRevision: REVISED_HEADER_MAPPING_REVISION,
        outputMappingRevision: REVISED_HEADER_MAPPING_REVISION,
    },
);
console.log(result.records);
// [{ header: '$.poem', kind: 'ObjectNode' },
//  { path: '$.["aeon:poem"]', kind: 'ObjectNode' }]
```

The existing projection helpers continue using their published mapping. This
entry point supports `aes.complete.v1` and `aeon.document.v1`. It rejects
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
    inputMappingRevision: REVISED_HEADER_MAPPING_REVISION,
    routeMappingRevision: REVISED_HEADER_MAPPING_REVISION,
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

The [experimental CTS 0.1 authority][cts] has eight `project-source` cases.
This step checks all eight cases and their 15 selected mapping runs against
exact expected records, native addresses, canonical Telex and Film bytes. It
decodes each result under the matching reader pins. The copied vector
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
`830e188a6b5bdfd418bdf149ecf1cd6c97be127f`. The checker requires suite
SHA-256 `193fe9a5edbb4465daa23a154b30b8bf9c91a9c3b3a7ad9f6ec9447fcc7806a9`.
The CTS runner's complete `project-source` operation additionally requires the
CTS request/response adapter. This step qualifies Film output for the source
subset but makes no full CTS runner or durable Film writer claim. Source
provenance, named root header node syntax, reprojection, migration evidence,
and staged output are later
qualification steps. POEM v1 retains its frozen mapping, and ADTP stays on hold.

[cts]: https://github.com/aeonite-org/aeonite-cts/tree/830e188a6b5bdfd418bdf149ecf1cd6c97be127f
