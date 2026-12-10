use std::collections::HashSet;

use aeon_core::{CompileOptions, CompileResult, compile, format_path};
use serde_json::Value;

type CompileSource = fn(&str, CompileOptions) -> CompileResult;

#[test]
fn shared_header_address_space_contract() {
    let fixtures: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../../test-fixtures/header-address-space.json"
    ))
    .expect("shared header fixtures");
    for fixture in fixtures {
        let id = fixture["id"].as_str().expect("fixture ID");
        let source = fixture["source"].as_str().expect("fixture source");
        let expected: Vec<_> = fixture["errors"]
            .as_array()
            .expect("fixture errors")
            .iter()
            .map(|code| code.as_str().expect("diagnostic code"))
            .collect();
        let implementations: &[(&str, CompileSource)] = &[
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
                    let header = result.header.expect("compiled document header");
                    for key in header.fields.keys() {
                        let path = header
                            .field_path(key)
                            .expect("normalized header field path");
                        assert!(paths.insert(format_path(&path)));
                    }
                    for address in addresses {
                        let address = address.as_str().expect("fixture address");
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
            .expect("integrity digest for projected AES records")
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

#[test]
fn structured_header_head_cannot_reference_body() {
    let source = "aeon:header@{copy=~body,pointer=~>body}={version=2}\nbody=4";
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
        assert_eq!(
            result
                .errors
                .iter()
                .map(|error| error.code.as_str())
                .collect::<Vec<_>>(),
            ["MISSING_REFERENCE_TARGET", "MISSING_REFERENCE_TARGET"]
        );
    }
}

#[test]
fn conversion_report_maps_native_header_descendants_to_wire_paths() {
    use aeon_core::{
        PortableAesCompatibilityOptions, adapt_rust_assignment_events_to_portable_aes,
    };
    let compiled = compile(
        "aeon:header={x={leaf=1}}\nbody=4",
        CompileOptions::default(),
    );
    let projected = adapt_rust_assignment_events_to_portable_aes(
        &compiled.events,
        &PortableAesCompatibilityOptions {
            include_headers: true,
            header: compiled.header,
            ..PortableAesCompatibilityOptions::default()
        },
    )
    .expect("portable projection with document headers");
    let change = projected
        .report
        .changes
        .iter()
        .find(|change| change.code == "AES_COMPAT_HEADER_PROJECTED")
        .expect("header descendant conversion");
    assert_eq!(change.source_path.as_deref(), Some(r#"$.<"aeon">.x.leaf"#));
    assert_eq!(change.target_path.as_deref(), Some(r#"$.["aeon:x"].leaf"#));
    assert!(
        projected
            .events
            .iter()
            .any(|event| event.header == change.target_path)
    );
}

#[cfg(feature = "sofia")]
#[test]
fn progressive_header_claims_are_admitted_after_source_limits() {
    use aeon_core::{SofiaStreamCompiler, SofiaStreamTerminal};
    use std::num::NonZeroUsize;
    let one = NonZeroUsize::MIN;
    let source = "aeon:header = { data = [~body, 1] }\nbody = 4\n";
    for (allowance, claims, expected) in [
        (1, 0, "MAX_LIST_ITEMS_EXCEEDED"),
        (2, 1, "MISSING_REFERENCE_TARGET"),
    ] {
        let options = CompileOptions {
            max_list_items: allowance,
            shallow_event_values: true,
            emit_binding_projections: false,
            include_header: false,
            include_event_annotations: false,
            ..CompileOptions::default()
        };
        let mut stream = SofiaStreamCompiler::new(options, one, one);
        stream.push_str(source).expect("push source");
        assert_eq!(stream.retention().validation_reference_claim_count, claims);
        while stream
            .pull_batch()
            .expect("pull provisional batch")
            .is_some()
        {}
        stream.finish().expect("finish input");
        while stream.pull_batch().expect("pull final batch").is_some() {}
        let SofiaStreamTerminal::Invalidated { errors, .. } =
            stream.take_terminal().expect("final stream outcome")
        else {
            panic!("reference must invalidate the stream");
        };
        assert_eq!(errors[0].code, expected);
    }
}
