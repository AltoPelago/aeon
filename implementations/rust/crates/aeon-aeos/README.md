# AltoPelago AEON AEOS

`altopelago-aeon-aeos` validates AEON and portable AES event streams against
AEOS schemas.

`validate_document` checks revised source and its authored claim.
`validate_telex` checks tagged Telex 2 and applies the schema to the
supplied planes. Use `validate_telex_records` for established records
after carrier validation. Each plane has its own attribute owners.
`validate_telex_legacy` and `validate_telex_records_legacy` preserve the
historical Telex 1 body-only schema check.

Most applications should depend on the `altopelago-aeon` facade instead.
