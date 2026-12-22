# Experimental TypeScript AES staged output

The opt-in `encodeHeaderCutoverTelexStaged` and
`encodeHeaderCutoverFilmStaged` APIs keep encoded output private until the
complete stream passes validation under the selected header mapping. They
require the existing external mapping pins; Film also requires its binary
layout pin. Each encoder builds a bounded provisional carrier in memory,
validates the caller's logical records and the **exact encoded carrier**, then
returns the carrier. A caller never receives provisional bytes.

```ts
import {
    encodeHeaderCutoverTelexStaged,
    REVISED_HEADER_MAPPING_REVISION,
} from '@altopelago/aeon-aes';

const result = encodeHeaderCutoverTelexStaged(
    [{ header: '$.poem', kind: 'ObjectNode' }],
    {
        inputMappingRevision: REVISED_HEADER_MAPPING_REVISION,
        routeMappingRevision: REVISED_HEADER_MAPPING_REVISION,
    },
    { profile: 'aes.complete.v1', projection: 'aeon.document.v1' },
);
console.log(result.wire); // available only after complete validation
```

For Film, pass a `FilmStream` and a `filmLayoutRevision` to
`encodeHeaderCutoverFilmStaged`; it returns `bytes`. On success both APIs
report `releasedBytes` equal to the returned carrier length and
`discardStaging=false`. A terminal validation failure throws
`HeaderCutoverStagedError` with the diagnostic code and stage,
`stagedBytes` for the provisional carrier, `releasedBytes=0`, and
`discardStaging=true`. Its `cause` preserves the underlying diagnostic. Film
provisional bytes are cleared before the error is thrown. A failure before a
complete provisional carrier exists throws the encoder's original error and
returns no output.

The implementation stages in its own memory rather than writing to an
application sink. It obeys the Telex and Film carrier byte limits and leaves
transport publication to the caller after success. This is an experimental
candidate API; it does not enable a default cutover or approve a durable Film
writer.

## Candidate CTS result

The [experimental AES header cutover CTS 0.1][cts] case
`late-header-discards-staged-output` puts a header record after a body record.
The CTS adapter runs the staged Telex path and reports
`AES_HEADER_ORDER`, zero released bytes, and discarded staging. Native tests
exercise the same failure and a successful release in both Telex and Film.
Build the TypeScript AES package, then run the pinned suite from its checkout:

```sh
python3 runners/run_aes_header_cutover.py \
  --sut "node '$AEON_CHECKOUT/scripts/aes-header-cutover-reader-cts.mjs'"
```

Use `aeonite-cts` revision
`830e188a6b5bdfd418bdf149ecf1cd6c97be127f`, suite SHA-256
`193fe9a5edbb4465daa23a154b30b8bf9c91a9c3b3a7ad9f6ec9447fcc7806a9`,
and candidate spec revision `197989f5f30a7181dd57f794f4ffdb96ea02a127`.
The adapter passes 33/33 candidate cases in 107 calls. The runner reports
`stable_conformance_claim=false`; this does not qualify a production cutover,
cryptographic interoperability, or independent Rust implementation. This test does not qualify a POEM or ADTP binding.

[cts]: https://github.com/aeonite-org/aeonite-cts/tree/830e188a6b5bdfd418bdf149ecf1cd6c97be127f
