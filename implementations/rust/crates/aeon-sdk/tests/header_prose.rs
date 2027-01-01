use altopelago_aeon::{BehaviorMode, CompileOptions, header_prose::Reader};

#[test]
fn external_mode_preserves_the_header_claim() {
    let mut reader = Reader::new(CompileOptions {
        mode: Some(BehaviorMode::Transport),
        ..Default::default()
    });
    reader.push(b":mode=|strict|\r\nsummary=>`  First\r");
    reader.push(b"\n    Second`");
    let doc = reader.finish_frame();
    assert!(doc.error.is_none());
    assert_eq!(doc.declared_mode, Some(BehaviorMode::Strict));
    assert_eq!(doc.claim, "failed");
    assert!(doc.aeos_gate().is_err());
    let body = doc.project_body().expect("valid under external transport");
    assert_eq!(body[0].kind, "ProseLiteral");
    assert_eq!(body[0].value.as_deref(), Some("First\n  Second"));
}

#[test]
fn load_and_finalize_retain_header_fields_and_intrinsic_prose() {
    use altopelago_aeon::{FinalizeOptions, FinalizeScope, LoadOptions, load_str};
    use serde_json::{Value, json};
    let source = ":aeon={title@{lang=\"en\"}=\"Note\",version=^2.0}\np=>`\n  A  \n    B\n`";
    let expected = json!({"header":{"title":"Note","version":"2.0","@":{"title":{"lang":"en"}}}, "payload":{"p":"A  \n  B"}});
    let options = FinalizeOptions {
        scope: FinalizeScope::Full,
        ..Default::default()
    };
    let loaded = load_str::<Value>(
        source,
        LoadOptions {
            finalize: options.clone(),
            ..Default::default()
        },
    )
    .expect("load");
    assert_eq!(loaded.document, expected);
    assert_eq!(loaded.compiled.warnings[0].code, "UNSUPPORTED_VERSION");
    let direct = aeon_finalize::from_aeon_str::<Value>(source, Default::default(), options)
        .expect("finalize");
    assert_eq!(direct, expected);
    let body = load_str::<Value>(source, Default::default()).expect("body");
    assert_eq!(body.document, expected["payload"]);
}

#[test]
fn external_transport_cannot_authorize_an_invalid_authored_claim() {
    use altopelago_aeon::{AeonLoadError, LoadOptions, load_str};
    let options = LoadOptions {
        compile: CompileOptions {
            mode: Some(BehaviorMode::Transport),
            ..Default::default()
        },
        ..Default::default()
    };
    let err = load_str::<serde_json::Value>(":mode=|strict|\np=>`a`", options).expect_err("claim");
    assert!(
        matches!(err, AeonLoadError::Compile(errors) if errors[0].code=="UNTYPED_VALUE_IN_STRICT_MODE")
    );
}

#[test]
fn scopes_preserve_absence_and_schema_admission_checks_the_claim_first() {
    use altopelago_aeon::{AeonLoadError, FinalizeScope, LoadOptions, load_str};
    use serde_json::{Value, json};
    let mut options = LoadOptions::default();
    options.finalize.scope = FinalizeScope::Header;
    let header = load_str::<Value>(":profile=\"example\"\nx=1", options.clone()).expect("header");
    assert_eq!(header.document, json!({"profile":"example"}));
    let absent = load_str::<Value>("x=1", options.clone()).expect("no header");
    assert_eq!(absent.document, json!({}));
    assert!(absent.compiled.header.is_none());
    options.finalize.scope = FinalizeScope::Full;
    assert_eq!(
        load_str::<Value>("x=1", options.clone())
            .expect("body only")
            .document,
        json!({"header":{}, "payload":{"x":1}})
    );
    assert!(
        matches!(load_str::<Value>(":aeon={}\nx=1", options.clone()), Err(AeonLoadError::Compile(errors)) if errors[0].code=="SYNTAX_ERROR")
    );

    options.compile.mode = Some(BehaviorMode::Transport);
    options.schema = Some(
        serde_json::from_value(
            json!({"rules":[{"path":"$.x","constraints":{"kind":"NumberLiteral"}}]}),
        )
        .expect("schema"),
    );
    for (source, claim) in [(":mode=|strict|\nx=\"bad\"", true), ("x=\"bad\"", false)] {
        let err = load_str::<Value>(source, options.clone()).expect_err("rejected load");
        if claim {
            assert!(
                matches!(err, AeonLoadError::Compile(errors) if errors[0].code=="UNTYPED_VALUE_IN_STRICT_MODE")
            );
        } else {
            assert!(matches!(err, AeonLoadError::Schema(_)));
        }
    }
}

#[test]
fn telex2_export_preserves_both_planes_and_omitted_descriptors() {
    use aeon_core::{SourcePlane, Value, compile_to_telex};
    use altopelago_aeon::{CompileToTelexOptions, aeon_to_telex};
    let source = ":x=>`  H`\nx=>`  hello`";
    for export in [aeon_to_telex, compile_to_telex] {
        for include_headers in [false, true] {
            let mut options = CompileToTelexOptions::default();
            options.telex.include_headers = include_headers;
            let result = export(source, options);
            assert!(result.compile.errors.is_empty());
            let header = result.compile.header.expect("authored header");
            assert_eq!(header.order, ["x"]);
            assert_eq!(header.fields["x"], Value::prose("H"));
            let events = result.compile.events;
            assert_eq!(events.len(), 2);
            assert_eq!(events[0].source_plane, SourcePlane::Header);
            assert_eq!(events[0].value, Value::prose("H"));
            assert_eq!(events[1].source_plane, SourcePlane::Body);
            assert_eq!(events[1].value, Value::prose("hello"));
            let wire = result.telex.expect("tagged Telex 2");
            assert!(wire.starts_with("telex.aes=2\n"));
            assert_eq!(result.records.len(), if include_headers { 2 } else { 1 });
            assert!(result.records.iter().all(|r| r.datatype().is_none()));
            let mut load = altopelago_aeon::TelexLoadOptions::default();
            load.finalize.scope = altopelago_aeon::FinalizeScope::Full;
            let loaded =
                altopelago_aeon::load_telex_str::<serde_json::Value>(&wire, load).expect("decode");
            assert_eq!(loaded.parsed.projection.is_some(), include_headers);
            assert_eq!(loaded.document["payload"]["x"], "hello");
            assert_eq!(
                loaded.document["header"]["x"].as_str(),
                include_headers.then_some("H")
            );
            let graph =
                altopelago_aeon::load_telex_graph_str(&wire, &Default::default()).expect("graph");
            assert_eq!(graph.telex().expect("wire sidecar"), &loaded.parsed);
        }
    }
}

#[test]
fn document_projection_visits_header_attributes_before_children_and_siblings() {
    use altopelago_aeon::{CompileToTelexOptions, aeon_to_telex};
    for source in [
        ":field@{lang=\"en\"}={n=1}\n:next=42\nx=1",
        ":aeon={field@{lang=\"en\"}={n=1},next=42}\nx=1",
    ] {
        let mut options = CompileToTelexOptions::default();
        options.telex.include_headers = true;
        let result = aeon_to_telex(source, options);
        assert!(result.encode_error.is_none());
        let keys: Vec<_> = result
            .records
            .iter()
            .map(|event| {
                event
                    .get("header")
                    .or_else(|| event.get("path"))
                    .expect("event address")
            })
            .collect();
        assert_eq!(
            keys,
            ["$.field", "$.field.@.lang", "$.field.n", "$.next", "$.x"]
        );
    }
}

#[test]
fn editions_require_matched_peers_and_retain_explicit_tags() {
    use altopelago_aeon::{
        CompileToTelexOptions, TelexEdition, TelexLimits, TelexLoadOptions, aeon_to_telex,
        load_telex_graph_str, load_telex_graph_str_legacy, load_telex_str, write_telex,
        write_telex_legacy,
    };
    use serde_json::Value;
    let limits = TelexLimits::default();
    let old = CompileToTelexOptions {
        compile: CompileOptions::legacy(),
        ..Default::default()
    };
    let legacy = aeon_to_telex("n=1", old);
    let v1 = legacy.telex.expect("historical writer");
    assert!(v1.starts_with("telex.aes=1\n"));
    assert_eq!(
        write_telex_legacy(&legacy.records, None, None, &limits).expect("rewrite"),
        v1
    );
    let revised = aeon_to_telex(
        "<''>\ntext=>`  prose`\ns=`  prose`\np:prose=>`  prose`",
        Default::default(),
    );
    let v2 = revised.telex.expect("revised writer");
    assert_eq!(
        write_telex(&revised.records, None, None, &limits).expect("rewrite"),
        v2
    );
    assert!(write_telex_legacy(&revised.records, None, None, &limits).is_err());
    let historical = TelexLoadOptions {
        edition: TelexEdition::Legacy,
        ..Default::default()
    };
    assert!(load_telex_str::<Value>(&v1, Default::default()).is_err());
    assert!(load_telex_str::<Value>(&v2, historical.clone()).is_err());
    assert!(load_telex_graph_str(&v1, &limits).is_err());
    assert!(load_telex_graph_str_legacy(&v2, &limits).is_err());
    assert!(load_telex_graph_str_legacy(&v1, &limits).is_ok());
    assert_eq!(
        load_telex_str::<Value>(&v1, historical)
            .expect("historical")
            .document["n"],
        1
    );
    let loaded = load_telex_str::<Value>(&v2, Default::default()).expect("revised");
    assert_eq!(loaded.document[""]["$node"], "");
    assert_eq!(loaded.document["s"], "  prose");
    assert_eq!(loaded.document["text"], "prose");
    assert!(loaded.parsed.records[1].datatype().is_none());
    assert_eq!(
        loaded.parsed.records[3].datatype().expect("typed").datatype,
        "prose"
    );
    for invalid in [
        v2.replace("tag=\n", ""),
        v2.replace("tag=\n", "tag=wrong\n"),
    ] {
        assert!(load_telex_str::<Value>(&invalid, Default::default()).is_err());
    }
}

#[test]
fn revised_telex_applies_independent_wire_limits_and_projection_selection() {
    use altopelago_aeon::{
        CompileToTelexOptions, TelexLimits, TelexLoadOptions, aeon_to_telex, load_telex_str,
    };
    let source = ":title=>` H`\ntext=>` hello`";
    let wire = aeon_to_telex(source, Default::default())
        .telex
        .expect("body");
    let mut options = CompileToTelexOptions::default();
    options.telex.limits.max_events = 0;
    let failed = aeon_to_telex(source, options.clone());
    assert!(failed.telex.is_none());
    let error = failed.encode_error.expect("wire limit");
    assert_eq!(
        (error.counter, error.observed, error.limit),
        (Some("max_events"), Some(1), Some(0))
    );
    let load = TelexLoadOptions {
        telex_limits: Some(TelexLimits {
            max_string_codepoints: 4,
            ..Default::default()
        }),
        ..Default::default()
    };
    assert!(load_telex_str::<serde_json::Value>(&wire, load).is_err());
    options.telex.limits = TelexLimits::default();
    options.telex.projection = Some("aeon.document.v1".into());
    assert!(aeon_to_telex(source, options).telex.is_none());
}

#[test]
fn telex_schema_distinguishes_identically_named_header_and_payload() {
    use altopelago_aeon::{
        AeonLoadError, CompileToTelexOptions, TelexLoadOptions, aeon_to_telex, load_telex_str,
    };
    use serde_json::{Value, json};
    let mut export = CompileToTelexOptions::default();
    export.telex.include_headers = true;
    let wire = aeon_to_telex(":x=>`  Header`\nx=\"Body\"", export)
        .telex
        .expect("document");
    let load = |kind| {
        let schema = serde_json::from_value(json!({"rules":[
            {"path":"$.<\"aeon\">.x","constraints":{"kind":kind, "required":true}},
            {"path":"$.x","constraints":{"kind":"StringLiteral", "required":true}}
        ]}))
        .expect("schema");
        load_telex_str::<Value>(
            &wire,
            TelexLoadOptions {
                schema: Some(schema),
                ..Default::default()
            },
        )
    };
    load("ProseLiteral").expect("both planes");
    assert!(
        matches!(load("StringLiteral"), Err(AeonLoadError::Schema(s)) if s.errors[0].path.as_deref() == Some("$.<\"aeon\">.x"))
    );
}

#[test]
fn wire_and_source_generic_depth_count_the_same_outer_application() {
    use altopelago_aeon::{CompileToTelexOptions, aeon_to_telex};
    let mut options = CompileToTelexOptions::default();
    options.compile.max_generic_depth = 3;
    options.telex.limits.max_generic_depth = 3;
    options.telex.include_headers = true;
    let source = ":h:a<b<c<d>>>=1\nx:a<b<c<d>>>=2";
    let result = aeon_to_telex(source, options.clone());
    assert!(
        result.telex.is_some(),
        "{:?} {:?}",
        result.compile.errors,
        result.encode_error
    );
    assert!(
        result
            .records
            .iter()
            .all(|r| r.datatype().expect("typed").generics.len() == 1)
    );
    options.telex.limits.max_generic_depth = 2;
    let result = aeon_to_telex(source, options);
    assert!(result.telex.is_none());
    let error = result.encode_error.expect("wire depth");
    assert_eq!(error.code, "AES_DATATYPE_DEPTH");
    assert!(error.detail.contains("max_generic_depth"));
}

#[test]
fn telex_honors_shallow_event_values_without_losing_descendants() {
    use altopelago_aeon::{CompileToTelexOptions, aeon_to_telex};
    for include_headers in [false, true] {
        let mut options = CompileToTelexOptions::default();
        options.telex.include_headers = include_headers;
        let source = ":header=[1,2]\nx=[[1,2], [3]]";
        let full = aeon_to_telex(source, options.clone());
        options.compile.shallow_event_values = true;
        options.compile.emit_binding_projections = false;
        let shallow = aeon_to_telex(source, options);
        assert!(full.telex.is_some(), "{:?}", full.compile.errors);
        assert_eq!(shallow.telex, full.telex);
        assert!(
            shallow.compile.events.iter().any(
                |e| matches!(&e.value, aeon_core::Value::ListNode {items} if items.is_empty())
            )
        );
    }
}
