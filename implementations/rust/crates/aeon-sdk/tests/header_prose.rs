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
fn published_telex_v1_export_rejects_prose_without_dropping_typed_source() {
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
            assert_eq!(
                result.encode_error.expect("Telex 1 rejection").code,
                "AES_UNKNOWN_KIND"
            );
            assert!(result.telex.is_none() && result.records.is_empty());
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
