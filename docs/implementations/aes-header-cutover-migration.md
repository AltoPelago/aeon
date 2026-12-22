# Experimental TypeScript AES migration evidence gate

`admitHeaderCutoverMigrationEvidence` is an opt-in policy gate for a claim
carried across the AES header mapping cutover. It requires external source and
target revision pins, an authenticated binding to the **source** revision and
the same protected claim, and a successful content check. It rejects the claim
before accepting any cross-cutover integrity result if those conditions fail.

The application supplies trusted verifiers. `verifyMappingBinding` must
authenticate the evidence and return the mapping revision and claim identity
that the authenticated binding actually covers. `verifyContentClaim` must
check the protected stream or claim. The binding callback must not treat a
matching digest, a free-standing revision label, or a successful trial parse
as authentication. Neither callback may trust fields supplied by the stream
as proof of its own validity.

```ts
import {
    admitHeaderCutoverMigrationEvidence,
    LEGACY_HEADER_MAPPING_REVISION,
    REVISED_HEADER_MAPPING_REVISION,
} from '@altopelago/aeon-aes';

admitHeaderCutoverMigrationEvidence(
    { claimId, mappingBinding: envelope.mappingBinding },
    {
        sourceMappingRevision: LEGACY_HEADER_MAPPING_REVISION,
        targetMappingRevision: REVISED_HEADER_MAPPING_REVISION,
        verifyMappingBinding: binding => trustService.verifyBinding(binding),
        verifyContentClaim: id => trustService.verifyContent(stream, id),
    },
);
```

`claimId` is an opaque identity chosen by the application's integrity
verifier. A verified binding must name exactly that identity and the pinned
source revision. The API provides the policy decision and does not implement
signatures, hashes, a trust store, or an integrity envelope. The target context
receives newly issued claims separately; this gate does not re-sign them. A
missing/unsupported revision or missing verifier fails at `context` before
the callbacks run. Unauthenticated or mismatched binding and content failures
fail at `integrity`. Verifier exceptions also fail closed at `integrity`.

## Candidate CTS subset

The [experimental AES header cutover CTS 0.1][cts] includes
`cross-cutover-integrity-needs-revision-binding`: a matching digest without
authenticated mapping binding must be rejected. The CTS adapter uses the
fixture's `digest_matches` and `mapping_binding_authenticated` fields as
simulated outcomes of external verifiers. It is a test harness, not a
production authentication implementation. Run this case from the pinned CTS
checkout after building the TypeScript AES package:

```sh
python3 runners/run_aes_header_cutover.py \
  --sut "node '$AEON_CHECKOUT/scripts/aes-header-cutover-reader-cts.mjs'" \
  --case cross-cutover-integrity-needs-revision-binding
```

Use `aeonite-cts` revision
`830e188a6b5bdfd418bdf149ecf1cd6c97be127f` and suite SHA-256
`193fe9a5edbb4465daa23a154b30b8bf9c91a9c3b3a7ad9f6ec9447fcc7806a9`.
This subset does not establish cryptographic interoperability or full CTS
qualification. The [staged output subset](aes-header-cutover-staged.md)
covers terminal release validation. This test does not qualify a POEM or ADTP binding.

[cts]: https://github.com/aeonite-org/aeonite-cts/tree/830e188a6b5bdfd418bdf149ecf1cd6c97be127f
