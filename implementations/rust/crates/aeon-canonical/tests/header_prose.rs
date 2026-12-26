use aeon_canonical::header_prose::{
    Output, canonical_bytes, gp_covered_bytes, reconstruct_bytes, reconstruct_document,
};
use aeon_core::header_prose::{Record, inspect};

#[test]
fn canonical_bytes_replay_without_defaults_or_prose_sentinels() {
    for (source, expected) in [
        ("\u{feff}// no fields", ""),
        ("aeon:mode = 'strict'", "aeon:mode = \"strict\"\n"),
        (
            ":profile='core'",
            ":aeon = {\n  profile:string = \"core\"\n}\n",
        ),
        (
            ":aeon={profile='core'}\nx=1",
            ":aeon = {\n  profile = \"core\"\n}\n\nx = 1\n",
        ),
        (
            ":\"aeon:mode\"=>` a`",
            ":aeon = {\n  \"aeon:mode\" = >`a`\n}\n",
        ),
        ("<x(>` a`,`b`)>", "<x(>`a`, \"b\")>\n"),
        (
            "x=[<x(1)>,(2,3)]",
            "x = [\n  <x(\n    1\n  )>,\n  (\n    2,\n    3\n  )\n]\n",
        ),
        (
            "x@{a=>`  A\\n    B`}=>`  A \\n\\n    B`",
            "x@{a = >`A\\n  B`} = >`\n  A \n  \n    B\n`\n",
        ),
    ] {
        let doc = inspect(source, Default::default());
        let bytes = canonical_bytes(&doc).expect("valid source");
        assert_eq!(bytes, expected.as_bytes(), "{source}");
        assert_eq!(
            Output::Canonical
                .render(&bytes, None, None)
                .expect("replay"),
            bytes
        );
    }
}

#[test]
fn gp_excludes_the_validated_final_body_subtree_before_layout() {
    let envelope = r#""aeon:envelope"@{note=>` data`}:securityEnvelope={}"#;
    for source in [
        "",
        ":version=^1.0",
        ":aeon={\"aeon:envelope\":securityEnvelope={}}",
        "x={\"aeon:envelope\":securityEnvelope={}}",
        "\"aeon:envelope\":envelope={}",
        "z=1\na=~z",
    ] {
        let doc = inspect(source, Default::default());
        let expected = canonical_bytes(&doc).expect("valid source");
        assert_eq!(gp_covered_bytes(&doc).expect("covered"), expected);
        if !source.starts_with('"') {
            let wrapped = format!("{source}\n{envelope}\n// trailing comma in a comment,");
            let doc = inspect(&wrapped, Default::default());
            assert_eq!(gp_covered_bytes(&doc).expect("excluded"), expected);
        }
    }
    for (source, stage) in [
        (format!("{envelope}, a=1"), "envelope"),
        (format!("{envelope}, // trailing comma"), "envelope"),
        (
            r#""aeon:envelope":securityEnvelope=1"#.to_owned(),
            "envelope",
        ),
        (
            r#""aeon:envelope":securityEnvelope={a=~missing}"#.to_owned(),
            "reference",
        ),
    ] {
        let doc = inspect(&source, Default::default());
        assert_eq!(gp_covered_bytes(&doc).expect_err("invalid").stage, stage);
    }
}

#[test]
fn claim_and_input_failures_never_return_bytes() {
    for source in ["x={", ":mode=|strict|, x=1"] {
        let mut doc = inspect(
            source,
            aeon_core::CompileOptions {
                mode: Some(aeon_core::BehaviorMode::Transport),
                ..Default::default()
            },
        );
        let original = doc
            .error
            .take()
            .or_else(|| doc.claim_error.take())
            .expect("rejected");
        assert_eq!(canonical_bytes(&doc).expect_err("still invalid"), original);
        assert_eq!(gp_covered_bytes(&doc).expect_err("still invalid"), original);
    }
    for output in [Output::Canonical, Output::GpCovered] {
        assert_eq!(
            output
                .render(b":mode=|strict|, x=1", Some("transport"), None)
                .expect_err("authored claim")
                .stage,
            "claim"
        );
        assert!(output.render(b"x=1\xff", None, None).is_err());
        assert!(output.render(b"x=1", Some("unknown"), None).is_err());
        assert!(output.render(b"", None, None).expect("empty").is_empty());
    }
}

#[test]
fn records_reconstruct_before_sorting_and_preserve_the_two_planes() {
    let doc = inspect(
        r#":aeon = {z = >`X`, a = "X"}
z\id\@{note = >`Y`} = [>`Z`, !"reason", #ab, !none]
a = ~z[0]
b = ~>z[1]"#,
        Default::default(),
    );
    let rows = doc.project_document().expect("projected");
    let replay = reconstruct_document(&rows).expect("lossless");
    assert_eq!(replay.bindings()[0].key, "z");
    assert_eq!(replay.project_document().expect("re-projected"), rows);
    assert_eq!(reconstruct_bytes(&rows), canonical_bytes(&doc));

    let mut invalid = Record::prose("$.p", "text");
    invalid.value = Some("  text".into());
    let original = invalid.clone();
    let error = reconstruct_bytes(std::slice::from_ref(&invalid)).expect_err("unestablished");
    assert_eq!(error.diagnostic.code, "AES_INVALID_VALUE");
    assert_eq!(invalid, original);
    let mut sparse = rows;
    sparse
        .iter_mut()
        .find(|r| r.address == "$.z[3]")
        .expect("last item")
        .address = "$.z[4]".into();
    assert_eq!(
        reconstruct_bytes(&sparse)
            .expect_err("sparse")
            .diagnostic
            .code,
        "LOSSY_RECONSTRUCTION"
    );
}

#[test]
fn tagged_carrier_preserves_planes_and_distinctions() {
    use aeon_core::header_prose::tagged_document;
    let doc = inspect(
        ":profile=\"core\"\n:x=>`Hello`\nx:string=\"Hello\"\n<n(>`line`)>",
        Default::default(),
    );
    let body = doc.tagged_stream(false).expect("body");
    assert!(tagged_document(&body).is_err());
    assert!(body.records.iter().all(|r| r.contains("path")));
    let frame = doc.tagged_stream(true).expect("document");
    let rows = tagged_document(&frame).expect("lossless");
    assert_eq!(doc.project_document().expect("original"), rows);
    assert_eq!(canonical_bytes(&doc), reconstruct_bytes(&rows));
}

#[test]
fn descriptor_controls_round_trip_through_projected_records() {
    for ch in 0..32 {
        let doc = inspect(
            &format!("x:custom[\"A\\u{ch:04x}B\"]=1"),
            Default::default(),
        );
        let rows = doc.project_document().expect("valid descriptor");
        assert_eq!(
            rows[0]
                .descriptor
                .as_ref()
                .expect("projected descriptor")
                .datatype,
            "custom"
        );
        assert_eq!(
            reconstruct_bytes(&rows).expect("exact reconstruction"),
            canonical_bytes(&doc).expect("valid source")
        );
    }
}
