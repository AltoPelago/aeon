# AEON 0.19 header migration

AEON 0.19 changes native header addresses and source reference validation.
Core CTS 0.7 covers the behavior for TypeScript, Rust, and WASM.
[Core candidate](https://github.com/aeonite-org/aeonite-specs/blob/b548e41b490b704332ac87dfc8e2fa47350d7509/sources/aeon/v1/header-address-space-candidate.aeon)

## Native addresses

| Binding | Native address |
| --- | --- |
| Header field `poem` in either source spelling | `$.<"aeon">.poem` |
| Quoted body binding `"aeon:poem"` | `$.["aeon:poem"]` |
| Member `poem` of the body binding `aeon` | `$.aeon.poem` |

Shorthand and structured header forms produce the same address. Descendants use
ordinary member, index and attribute segments. Native event and annotation
consumers should retain the full path. A legacy event's plane marker can
disambiguate the old quoted path if that marker is available.

## Source references

A clone or pointer can occur in the body and target an earlier body occurrence.
For example, `~["aeon:version"]` requires an actual body binding
`"aeon:version"`. Removing that binding produces `MISSING_REFERENCE_TARGET`
even if `aeon:version` appears in the header. A body target authored later
produces `FORWARD_REFERENCE`. A clone or pointer authored in a header field or
its metadata is rejected.

- If a legacy clone took its value from the header, write the value explicitly
  or add a prior body binding and reference it.
- If a legacy pointer took its target from the header, add a prior body binding
  and point to that binding.
- Replace references inside the header with explicit metadata values.
- Check required header fields in the consumer's admission rules. SANSA can
  carry the native header address as a value for that consumer.

## AES and Telex v1

`aeon.document.v1` maps `$.<"aeon">.poem` to
`header=$.["aeon:poem"]`. A quoted body key still uses
`path=$.["aeon:poem"]`. Body-only projection omits header records.
Existing AES v1 and Telex v1 integrity scopes and wire formats still apply.

## Conformance

Core CTS 0.7 includes 29 header cases covering native address collisions, both
reference directions, alternate spellings, and authored order. AES projection
CTS 0.7 checks native and portable header projection and fail-closed output.
The release uses the pinned CTS authority for both targets.
[Core 0.7](https://github.com/aeonite-org/aeonite-cts/blob/9be97779da31eea9d5c7263f25de9f1671d75e95/cts/core/v1/core-cts.v1.snapshot-0.7.json) ·
[AES projection 0.7](https://github.com/aeonite-org/aeonite-cts/blob/9be97779da31eea9d5c7263f25de9f1671d75e95/cts/aes/v1/aes-cts.v1.snapshot-0.7.json)
