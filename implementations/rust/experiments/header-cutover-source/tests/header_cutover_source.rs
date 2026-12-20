use aeon_header_cutover_source::{HeaderCutoverSourceContext, project_header_cutover_source};
use aes_cutover::{
    AEON_DOCUMENT_PROJECTION, COMPLETE_AES_PROFILE, TelexLimits,
    film::{FilmLimits, FilmStream},
    header_cutover::{
        self, Context, LEGACY_FILM_LAYOUT_REVISION, LEGACY_HEADER_MAPPING_REVISION,
        REVISED_HEADER_MAPPING_REVISION, TAGGED_FILM_LAYOUT_REVISION,
    },
};
use serde_json::{Value, json};

fn context<'a>(mapping: &'a str) -> HeaderCutoverSourceContext<'a> {
    HeaderCutoverSourceContext {
        core_revision: Some(REVISED_HEADER_MAPPING_REVISION),
        output_mapping_revision: Some(mapping),
        profile: Some(COMPLETE_AES_PROFILE),
        projection: Some(AEON_DOCUMENT_PROJECTION),
    }
}

fn record_json(record: &aes_cutover::TelexRecord) -> Value {
    Value::Object(
        record
            .fields()
            .iter()
            .map(|(key, value)| (key.clone(), json!(value)))
            .collect(),
    )
}

#[test]
fn pinned_source_vectors_match_records_native_addresses_and_both_carriers() {
    let vectors: Value = serde_json::from_str(include_str!(
        "../../../../../test-fixtures/header-cutover-source-0.1.json"
    ))
    .expect("pinned source vectors");
    assert_eq!(
        vectors["authority_revision"],
        "bafd696b09c1b18b0b67e7ceca4fe2263be0e4b1"
    );
    assert_eq!(
        vectors["suite_sha256"],
        "72b6d45807a6a7332bc226455e86f53766bb79efe7fade8e9896743695340a7e"
    );
    let mut runs = 0;
    let mut rejections = 0;
    for vector in vectors["cases"].as_array().expect("cases") {
        let source = vector["source"].as_str().expect("source");
        for mapping in vector["mappings"].as_array().expect("mappings") {
            let mapping = mapping.as_str().expect("mapping");
            let pin = if mapping == "legacy" {
                LEGACY_HEADER_MAPPING_REVISION
            } else {
                REVISED_HEADER_MAPPING_REVISION
            };
            let expected = &vector[mapping];
            if vector.get("native_addresses").is_none() {
                assert_eq!(
                    expected["ok"], false,
                    "{} {mapping} expected rejection",
                    vector["id"]
                );
                let error =
                    project_header_cutover_source(source, &context(pin), &TelexLimits::default())
                        .expect_err("duplicate source must reject");
                assert_eq!(
                    error.code, expected["diagnostic_code"],
                    "{} {mapping} code",
                    vector["id"]
                );
                assert_eq!(
                    error.stage, expected["stage"],
                    "{} {mapping} stage",
                    vector["id"]
                );
                rejections += 1;
                continue;
            }
            let projected =
                project_header_cutover_source(source, &context(pin), &TelexLimits::default())
                    .unwrap_or_else(|error| panic!("{} {mapping}: {error}", vector["id"]));
            assert_eq!(
                projected
                    .records
                    .iter()
                    .map(record_json)
                    .collect::<Vec<_>>(),
                expected["records"]
                    .as_array()
                    .expect("expected records")
                    .clone(),
                "{} {mapping} records",
                vector["id"]
            );
            assert_eq!(
                json!(projected.native_addresses),
                vector["native_addresses"],
                "{} {mapping} native",
                vector["id"]
            );
            let pins = Context {
                input_mapping_revision: Some(pin),
                route_mapping_revision: Some(pin),
                require_document_projection: true,
            };
            let telex = header_cutover::write_telex(
                &projected.records,
                &pins,
                Some(COMPLETE_AES_PROFILE),
                Some(AEON_DOCUMENT_PROJECTION),
                &[],
                &TelexLimits::default(),
            )
            .expect("Telex output");
            assert_eq!(telex, expected["telex"], "{} {mapping} Telex", vector["id"]);
            let decoded_telex =
                header_cutover::read_telex(&telex, &pins, &[], &TelexLimits::default())
                    .expect("Telex input");
            assert_eq!(decoded_telex.stream.records, projected.records);
            assert_eq!(decoded_telex.native_addresses, projected.native_addresses);
            let film_layout = match vector["film_layout"].as_str() {
                Some("legacy") => LEGACY_FILM_LAYOUT_REVISION,
                Some("tagged") => TAGGED_FILM_LAYOUT_REVISION,
                other => panic!("unsupported Film layout: {other:?}"),
            };
            let film = header_cutover::write_film(
                &FilmStream {
                    profile: COMPLETE_AES_PROFILE.to_owned(),
                    profile_explicit: true,
                    projection: Some(AEON_DOCUMENT_PROJECTION.to_owned()),
                    projection_explicit: true,
                    records: projected.records.clone(),
                },
                &pins,
                Some(film_layout),
                &[],
                &FilmLimits::default(),
                &TelexLimits::default(),
            )
            .expect("Film output");
            let film_hex = film
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>();
            assert_eq!(
                film_hex, expected["film_hex"],
                "{} {mapping} Film",
                vector["id"]
            );
            let decoded_film = header_cutover::read_film(
                &film,
                &pins,
                Some(film_layout),
                &[],
                &FilmLimits::default(),
                &TelexLimits::default(),
            )
            .expect("Film input");
            assert_eq!(decoded_film.stream.records, projected.records);
            assert_eq!(decoded_film.native_addresses, projected.native_addresses);
            runs += 1;
        }
    }
    assert_eq!(runs, 21);
    assert_eq!(rejections, 2);
}

#[test]
fn literal_prefix_named_header_node_keeps_its_decoded_member() {
    let source = "aeon:header = { <extra>, <\"aeon:extra\"> }\n\"aeon:extra\" = 1";
    for (mapping, ordinary, literal) in [
        (
            LEGACY_HEADER_MAPPING_REVISION,
            r#"$.["aeon:extra"]"#,
            r#"$.["aeon:aeon:extra"]"#,
        ),
        (
            REVISED_HEADER_MAPPING_REVISION,
            "$.extra",
            r#"$.["aeon:extra"]"#,
        ),
    ] {
        let projected =
            project_header_cutover_source(source, &context(mapping), &TelexLimits::default())
                .expect("distinct named header members");
        assert_eq!(projected.records.len(), 3);
        assert_eq!(projected.records[0].get("header"), Some(ordinary));
        assert_eq!(
            projected.records[0].get("tag"),
            Some(if mapping == LEGACY_HEADER_MAPPING_REVISION {
                "aeon:extra"
            } else {
                "extra"
            })
        );
        assert_eq!(projected.records[1].get("header"), Some(literal));
        assert_eq!(
            projected.records[1].get("tag"),
            Some(if mapping == LEGACY_HEADER_MAPPING_REVISION {
                "aeon:aeon:extra"
            } else {
                "aeon:extra"
            })
        );
        assert_eq!(
            projected.records[2].get("path"),
            Some(r#"$.["aeon:extra"]"#)
        );
        assert_eq!(
            projected.native_addresses,
            [
                r#"$.<"aeon">.extra"#,
                r#"$.<"aeon">.["aeon:extra"]"#,
                r#"$.["aeon:extra"]"#,
            ]
        );
        let pins = Context {
            input_mapping_revision: Some(mapping),
            route_mapping_revision: Some(mapping),
            require_document_projection: true,
        };
        let telex = header_cutover::write_telex(
            &projected.records,
            &pins,
            Some(COMPLETE_AES_PROFILE),
            Some(AEON_DOCUMENT_PROJECTION),
            &[],
            &TelexLimits::default(),
        )
        .expect("named-node Telex");
        let decoded_telex = header_cutover::read_telex(&telex, &pins, &[], &TelexLimits::default())
            .expect("named-node Telex read");
        assert_eq!(decoded_telex.stream.records, projected.records);
        let film = header_cutover::write_film(
            &FilmStream {
                profile: COMPLETE_AES_PROFILE.to_owned(),
                profile_explicit: true,
                projection: Some(AEON_DOCUMENT_PROJECTION.to_owned()),
                projection_explicit: true,
                records: projected.records.clone(),
            },
            &pins,
            Some(TAGGED_FILM_LAYOUT_REVISION),
            &[],
            &FilmLimits::default(),
            &TelexLimits::default(),
        )
        .expect("named-node tagged Film");
        let decoded_film = header_cutover::read_film(
            &film,
            &pins,
            Some(TAGGED_FILM_LAYOUT_REVISION),
            &[],
            &FilmLimits::default(),
            &TelexLimits::default(),
        )
        .expect("named-node tagged Film read");
        assert_eq!(decoded_film.stream.records, projected.records);
    }
}

#[test]
fn pins_precede_source_parsing_and_empty_root_is_legacy_unrepresentable() {
    let broken = "broken = {";
    for context in [
        HeaderCutoverSourceContext {
            core_revision: None,
            ..context(REVISED_HEADER_MAPPING_REVISION)
        },
        HeaderCutoverSourceContext {
            output_mapping_revision: None,
            ..context(REVISED_HEADER_MAPPING_REVISION)
        },
    ] {
        let error = project_header_cutover_source(broken, &context, &TelexLimits::default())
            .expect_err("missing pin");
        assert_eq!(
            (error.code.as_str(), error.stage),
            ("AES_COMPAT_CONTEXT_REQUIRED", "context")
        );
    }
    let error = project_header_cutover_source(
        "aeon:header = { \"\" = 1 }",
        &context(LEGACY_HEADER_MAPPING_REVISION),
        &TelexLimits::default(),
    )
    .expect_err("legacy empty root");
    assert_eq!(error.code, "AES_COMPAT_UNREPRESENTABLE");
    let limits = TelexLimits {
        max_input_bytes: 4,
        ..TelexLimits::default()
    };
    let error = project_header_cutover_source(
        "aeon:poem = {}",
        &context(REVISED_HEADER_MAPPING_REVISION),
        &limits,
    )
    .expect_err("source byte cap");
    assert_eq!(error.code, "AES_LIMIT_EXCEEDED");
}

#[test]
fn source_admission_rejects_bad_context_syntax_references_and_event_limits() {
    let source = "aeon:poem = {}";
    for bad in [
        HeaderCutoverSourceContext {
            core_revision: Some("unsupported"),
            ..context(REVISED_HEADER_MAPPING_REVISION)
        },
        HeaderCutoverSourceContext {
            output_mapping_revision: Some("unsupported"),
            ..context(REVISED_HEADER_MAPPING_REVISION)
        },
    ] {
        let error = project_header_cutover_source(source, &bad, &TelexLimits::default())
            .expect_err("bad pin");
        assert_eq!(
            (error.code.as_str(), error.stage),
            ("AES_COMPAT_UNSUPPORTED_CONTRACT", "context")
        );
    }
    let error = project_header_cutover_source(
        source,
        &HeaderCutoverSourceContext {
            projection: None,
            ..context(REVISED_HEADER_MAPPING_REVISION)
        },
        &TelexLimits::default(),
    )
    .expect_err("projection required");
    assert_eq!(error.code, "AES_HEADER_REQUIRES_PROJECTION");
    let error = project_header_cutover_source(
        "aeon:poem = {",
        &context(REVISED_HEADER_MAPPING_REVISION),
        &TelexLimits::default(),
    )
    .expect_err("broken syntax");
    assert_eq!(error.stage, "aes");
    let error = project_header_cutover_source(
        "aeon:poem = {}\nref = ~[\"aeon:poem\"]",
        &context(REVISED_HEADER_MAPPING_REVISION),
        &TelexLimits::default(),
    )
    .expect_err("body reference cannot name header");
    assert_eq!(error.code, "MISSING_REFERENCE_TARGET");
    let limits = TelexLimits {
        max_events: 0,
        ..TelexLimits::default()
    };
    let error =
        project_header_cutover_source(source, &context(REVISED_HEADER_MAPPING_REVISION), &limits)
            .expect_err("event cap");
    assert_eq!(
        (error.code.as_str(), error.stage),
        ("AES_LIMIT_EXCEEDED", "aes")
    );
    let huge = " ".repeat(32_769);
    let error = project_header_cutover_source(
        &huge,
        &context(REVISED_HEADER_MAPPING_REVISION),
        &TelexLimits::default(),
    )
    .expect_err("fixed source cap");
    assert_eq!(error.code, "AES_LIMIT_EXCEEDED");
}

#[test]
fn bridge_preserves_typed_datatype_components_across_aes_crate_identities() {
    let projected = project_header_cutover_source(
        "a:list<int> = [2]",
        &context(REVISED_HEADER_MAPPING_REVISION),
        &TelexLimits::default(),
    )
    .expect("typed source");
    let descriptor = projected.records[0]
        .datatype()
        .expect("datatype descriptor");
    assert_eq!(descriptor.datatype, "list");
    assert!(matches!(&descriptor.generics[..],
        [aes_cutover::GenericArgument::Datatype(inner)] if inner.datatype == "int"));
    let pins = Context {
        input_mapping_revision: Some(REVISED_HEADER_MAPPING_REVISION),
        route_mapping_revision: Some(REVISED_HEADER_MAPPING_REVISION),
        require_document_projection: true,
    };
    header_cutover::write_telex(
        &projected.records,
        &pins,
        Some(COMPLETE_AES_PROFILE),
        Some(AEON_DOCUMENT_PROJECTION),
        &[],
        &TelexLimits::default(),
    )
    .expect("typed Telex");
}

#[test]
fn retained_header_budget_counts_nested_records_before_legacy_projection() {
    for source in [
        "aeon:header = { x = 1 }",
        "aeon:header = { x = { leaf = 2 } }",
        "aeon:header = { x = [1, 2, 3] }",
        "aeon:header = { x@{m = [{z = 1}]} = 0 }",
        "aeon:header = { <note> }",
    ] {
        let high = project_header_cutover_source(
            source,
            &context(REVISED_HEADER_MAPPING_REVISION),
            &TelexLimits::default(),
        )
        .unwrap_or_else(|error| panic!("{source}: {error}"));
        let exact = TelexLimits {
            max_events: high.records.len(),
            ..TelexLimits::default()
        };
        let projected = project_header_cutover_source(
            source,
            &context(REVISED_HEADER_MAPPING_REVISION),
            &exact,
        )
        .unwrap_or_else(|error| panic!("{source} exact cap: {error}"));
        assert_eq!(projected.records, high.records, "{source} exact cap");
        let below = TelexLimits {
            max_events: high.records.len() - 1,
            ..TelexLimits::default()
        };
        let error = project_header_cutover_source(
            source,
            &context(REVISED_HEADER_MAPPING_REVISION),
            &below,
        )
        .expect_err("one below projected record count");
        assert_eq!(error.code, "AES_LIMIT_EXCEEDED", "{source} below cap");
    }
    for count in [100, 1_000] {
        let fields = (0..count)
            .map(|index| format!("k{index} = 1"))
            .collect::<Vec<_>>()
            .join(", ");
        let source = format!("aeon:header = {{ {fields} }}");
        let limits = TelexLimits {
            max_events: 1,
            ..TelexLimits::default()
        };
        let error = project_header_cutover_source(
            &source,
            &context(REVISED_HEADER_MAPPING_REVISION),
            &limits,
        )
        .expect_err("wide header must reject before full projection");
        assert_eq!(error.code, "AES_LIMIT_EXCEEDED");
        assert!(error.detail.contains("before projection"));

        let body = (0..count)
            .map(|index| format!("b{index} = 1"))
            .collect::<Vec<_>>()
            .join("\n");
        let mixed = format!("{source}\n{body}");
        let half = TelexLimits {
            max_events: count,
            ..TelexLimits::default()
        };
        let error =
            project_header_cutover_source(&mixed, &context(REVISED_HEADER_MAPPING_REVISION), &half)
                .expect_err("body event count must reserve header allowance");
        assert_eq!(error.code, "AES_LIMIT_EXCEEDED");
        assert!(error.detail.contains("before projection"));
        let exact = TelexLimits {
            max_events: count * 2,
            ..TelexLimits::default()
        };
        assert_eq!(
            project_header_cutover_source(
                &mixed,
                &context(REVISED_HEADER_MAPPING_REVISION),
                &exact
            )
            .expect("combined exact cap")
            .records
            .len(),
            count * 2
        );

        let attrs = (0..count)
            .map(|index| format!("a{index} = 1"))
            .collect::<Vec<_>>()
            .join(", ");
        for source in [format!("x@{{{attrs}}} = 0"), format!("<x@{{{attrs}}}>")] {
            let tiny = TelexLimits {
                max_events: 1,
                ..TelexLimits::default()
            };
            let error = project_header_cutover_source(
                &source,
                &context(REVISED_HEADER_MAPPING_REVISION),
                &tiny,
            )
            .expect_err("body attributes must reject before projection");
            assert_eq!(error.code, "AES_LIMIT_EXCEEDED");
            assert!(error.detail.contains("before projection"));
            let exact = TelexLimits {
                max_events: count + 1,
                ..TelexLimits::default()
            };
            assert_eq!(
                project_header_cutover_source(
                    &source,
                    &context(REVISED_HEADER_MAPPING_REVISION),
                    &exact
                )
                .expect("body attribute exact cap")
                .records
                .len(),
                count + 1
            );
        }
    }
    let node = "aeon:header = { <note> }";
    let legacy = project_header_cutover_source(
        node,
        &context(LEGACY_HEADER_MAPPING_REVISION),
        &TelexLimits::default(),
    )
    .expect("legacy named header node");
    let revised = project_header_cutover_source(
        node,
        &context(REVISED_HEADER_MAPPING_REVISION),
        &TelexLimits::default(),
    )
    .expect("revised named header node");
    assert_eq!(legacy.records[0].get("tag"), Some("aeon:note"));
    assert_eq!(revised.records[0].get("tag"), Some("note"));
    assert_eq!(legacy.native_addresses, revised.native_addresses);
}
