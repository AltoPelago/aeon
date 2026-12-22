# Experimental TypeScript AES header reprojection

`reprojectHeaderCutoverRecords` converts validated logical AES records between
the pinned legacy and revised header mappings. Supply both revisions from
trusted context. The function checks them before reading records, validates the
entire source stream, converts the first decoded header member, and validates
the resulting stream under the target mapping. Body records keep their `path`
and values.

```ts
import {
    LEGACY_HEADER_MAPPING_REVISION,
    REVISED_HEADER_MAPPING_REVISION,
    reprojectHeaderCutoverRecords,
} from '@altopelago/aeon-aes';

const result = reprojectHeaderCutoverRecords(
    [{ header: '$.["aeon:poem"]', kind: 'ObjectNode' }],
    {
        sourceMappingRevision: LEGACY_HEADER_MAPPING_REVISION,
        targetMappingRevision: REVISED_HEADER_MAPPING_REVISION,
    },
    { profile: 'aes.complete.v1', projection: 'aeon.document.v1' },
);
console.log(result.records); // [{ header: '$.poem', kind: 'ObjectNode' }]
```

For a tagged `NodeLiteral` directly under the header root, the function changes
its tag with the projected first member. Indexed and descendant node tags,
body tags, and scalar SANSA address values stay unchanged. A literal empty
first header member cannot be converted to the legacy mapping and reports
`AES_COMPAT_UNREPRESENTABLE` at the `reprojection` stage. A source validation
failure reports the `aes` stage; a target validation failure reports the
`reprojection` stage. Records with `origin` and `span` retain them because the
mapping change preserves the same native occurrence in the same source
artifact. The caller must keep that artifact identity when using the result as
source evidence.

## Qualification

The [experimental CTS 0.1 authority][cts] selects three `reproject-records`
cases: the empty-member rejection and tagged-node conversion in both
directions. Build the TypeScript AES package, then run the pinned CTS runner
from its checkout with `AEON_CHECKOUT` set to this checkout's absolute path:

```sh
cd implementations/typescript
corepack pnpm --filter '@altopelago/aeon-aes...' build
cd /absolute/path/to/aeonite-cts
python3 runners/run_aes_header_cutover.py \
  --sut "node '$AEON_CHECKOUT/scripts/aes-header-cutover-reader-cts.mjs'" \
  --case empty-header-unrepresentable-in-legacy \
  --case reproject-tagged-nodes-forward \
  --case reproject-tagged-nodes-reverse
```

Use `aeonite-cts` revision
`830e188a6b5bdfd418bdf149ecf1cd6c97be127f` and suite SHA-256
`193fe9a5edbb4465daa23a154b30b8bf9c91a9c3b3a7ad9f6ec9447fcc7806a9`.
This is an experimental subset, not a full CTS or stable conformance claim.
Together with the documented reader, source-carrier and
[migration evidence gate](aes-header-cutover-migration.md) subsets, the
current adapter passes the full 33-case candidate suite in 107 calls. The
[staged output subset](aes-header-cutover-staged.md) covers the final case.
This remains experimental. This test does not qualify a POEM or ADTP binding.

[cts]: https://github.com/aeonite-org/aeonite-cts/tree/830e188a6b5bdfd418bdf149ecf1cd6c97be127f
