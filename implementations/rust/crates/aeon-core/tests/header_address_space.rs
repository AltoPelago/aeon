use std::collections::HashSet;

use aeon_core::{CompileOptions, CompileResult, compile, format_path};
use serde_json::Value;

#[test]
fn shared_header_address_space_contract() {
    let fixtures: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../../test-fixtures/header-address-space.json"
    ))
    .expect("shared header fixtures");
    for fixture in fixtures {
        let id = fixture["id"].as_str().unwrap();
        let source = fixture["source"].as_str().unwrap();
        let expected: Vec<_> = fixture["errors"]
            .as_array()
            .unwrap()
            .iter()
            .map(|code| code.as_str().unwrap())
            .collect();
        let implementations: &[(&str, fn(&str, CompileOptions) -> CompileResult)] = &[
            ("default", compile),
            #[cfg(feature = "sofia")]
            ("sofia", aeon_core::compile_sofia),
        ];
        for (implementation, compile) in implementations {
            for validation_only in [false, true] {
                let result = compile(
                    source,
                    CompileOptions {
                        shallow_event_values: validation_only,
                        emit_binding_projections: !validation_only,
                        include_header: !validation_only,
                        include_event_annotations: !validation_only,
                        ..CompileOptions::default()
                    },
                );
                let codes: Vec<_> = result
                    .errors
                    .iter()
                    .map(|error| error.code.as_str())
                    .collect();
                assert_eq!(
                    codes, expected,
                    "{id}, {implementation:?}, validation_only={validation_only}"
                );
                if !validation_only && let Some(addresses) = fixture["addresses"].as_array() {
                    let mut paths: HashSet<_> = result
                        .events
                        .iter()
                        .map(|event| format_path(&event.path))
                        .collect();
                    assert_eq!(paths.len(), result.events.len());
                    let header = result.header.unwrap();
                    for key in header.fields.keys() {
                        assert!(paths.insert(format_path(&header.field_path(key).unwrap())));
                    }
                    for address in addresses {
                        let address = address.as_str().unwrap();
                        assert!(
                            paths.contains(address),
                            "{id}: missing {address} in {paths:?}"
                        );
                    }
                }
            }
        }
    }
}

#[test]
fn document_projection_preserves_wire_addresses_and_integrity_scopes() {
    use aeon_core::{CompileToTelexOptions, ExportTelexOptions, compile_to_telex};
    use aes_telex::{
        AEON_DOCUMENT_PROJECTION, AES_BODY_SCOPE, AES_CANONICAL_SEMANTIC_ORDER, AES_DOCUMENT_SCOPE,
        AES_PROVENANCE_EXCLUDED, AesIntegrityOptions, compute_aes_integrity_digest,
    };
    let project = |field: i32, include_headers| {
        let source =
            format!("aeon:header={{poem={field}}}\n\"aeon:poem\"=4\ncopy=~[\"aeon:poem\"]");
        let result = compile_to_telex(
            &source,
            CompileToTelexOptions {
                telex: ExportTelexOptions {
                    include_headers,
                    ..ExportTelexOptions::default()
                },
                ..CompileToTelexOptions::default()
            },
        );
        assert!(result.compile.errors.is_empty());
        assert!(result.telex.is_some(), "{:?}", result.encode_error);
        result
    };
    let body = project(2, false);
    assert_eq!(body.telex, project(3, false).telex);
    let original = project(2, true);
    let edited = project(3, true);
    assert_ne!(original.telex, edited.telex);
    assert_eq!(original.records[0].get("header"), Some("$.[\"aeon:poem\"]"));
    assert_eq!(original.records[1..], body.records);
    let digest = |records: &[aes_telex::TelexRecord], scope| {
        let mut options =
            AesIntegrityOptions::new(AES_CANONICAL_SEMANTIC_ORDER, scope, AES_PROVENANCE_EXCLUDED);
        options.projection = Some(AEON_DOCUMENT_PROJECTION.to_owned());
        compute_aes_integrity_digest(records, &options)
            .unwrap()
            .digest
    };
    assert_eq!(
        digest(&original.records, AES_BODY_SCOPE),
        digest(&edited.records, AES_BODY_SCOPE)
    );
    assert_ne!(
        digest(&original.records, AES_DOCUMENT_SCOPE),
        digest(&edited.records, AES_DOCUMENT_SCOPE)
    );
}
