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

#[test]
fn strict_div_layouts_share_one_canonical_representation() {
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../stress-tests/header-prose");
    let expected = r#":aeon = {
  mode:symbol = |strict|
}

<div:node(
  <span@{class:string = "dark", id:string = "text"}:node(
    "hello",
    <br>,
    "world"
  )>
)>
"#;
    for name in [
        "node-introducer-multiline",
        "node-introducer-singleline",
        "node-mixed-separators",
        "node-trailing-separator",
    ] {
        let path = fixtures.join(format!("canonical/{name}.aeon"));
        let source = std::fs::read_to_string(path).expect(name);
        let document = inspect(&source, Default::default());
        assert_eq!(document.claim, "verified", "{name}");
        assert_eq!(
            canonical_bytes(&document).expect(name),
            expected.as_bytes(),
            "{name}"
        );
    }
}

#[test]
fn migrated_negative_fixtures_keep_their_failure_codes() {
    let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../stress-tests/header-prose");
    for (name, code) in [
        ("canonical/node-legacy-reject.aeon", "SYNTAX_ERROR"),
        ("cli/header-conflict.aeon", "HEADER_CONFLICT"),
        (
            "edge/comment-stress-unterminated.aeon",
            "UNTERMINATED_BLOCK_COMMENT",
        ),
    ] {
        let source = std::fs::read_to_string(fixtures.join(name)).expect(name);
        let document = inspect(&source, Default::default());
        let failure = canonical_bytes(&document).expect_err(name);
        assert_eq!(failure.diagnostic.code, code, "{name}");
    }
}

#[test]
fn mixed_list_preserves_custom_dimensions() {
    let source = include_str!(
        "../../../../../stress-tests/header-prose/domain/literals/heterogeneous-inline-nesting.aeon"
    );
    let doc = inspect(source, Default::default());
    assert_eq!(doc.claim, "verified");
    let output = String::from_utf8(canonical_bytes(&doc).expect("canonical custom dimensions"))
        .expect("UTF-8 dimensions");
    assert!(output.contains("mode:symbol = |custom|"));
    assert!(output.contains(r#"b:dim["."] = ^2.2"#));
    assert!(output.contains(r#"c:dim["|"] = ^3|4"#));

    let strict = source.replace("|custom|", "|strict|");
    let failure = canonical_bytes(&inspect(&strict, Default::default()))
        .expect_err("strict mode rejects custom dimensions");
    assert_eq!(failure.diagnostic.code, "CUSTOM_DATATYPE_NOT_ALLOWED");
}

#[test]
fn typed_tag_keeps_both_sansa_address_children() {
    let source = include_str!(
        "../../../../../stress-tests/header-prose/domain/literals/sansa-address-literals.aeon"
    );
    let document = inspect(source, Default::default());
    let canonical =
        String::from_utf8(canonical_bytes(&document).expect("canonical SANSA addresses"))
            .expect("UTF-8 addresses");
    assert!(
        canonical
            .lines()
            .any(|line| line == r#"<tag:node($.name, $.items.*#text%stringLiteral.("item?*"))>"#)
    );
}

#[test]
fn trailing_text_is_rejected_after_a_valid_node() {
    let source = include_str!(
        "../../../../../stress-tests/header-prose/edge/trailing-garbage-after-node.aeon"
    );
    let document = inspect(source, Default::default());
    let error = canonical_bytes(&document)
        .expect_err("trailing text fails canonicalization")
        .diagnostic;
    assert_eq!(error.code, "SYNTAX_ERROR");
    let span = error.span.expect("offending token");
    assert_eq!(&source[span.start.offset..span.end.offset], "tail");
    let prefix = inspect(&source[..span.start.offset], Default::default());
    assert!(canonical_bytes(&prefix).is_ok());
}

#[test]
fn contained_scenarios_keep_all_explicit_node_types() {
    let source = include_str!("../../../../../stress-tests/header-prose/full/scenarios.aeon");
    let document = inspect(source, Default::default());
    assert_eq!(document.claim, "verified");
    let body: Vec<_> = document
        .events
        .iter()
        .filter(|event| event.source_plane == aeon_core::SourcePlane::Body)
        .collect();
    assert_eq!(body.len(), 473);
    let mut count = 0;
    for pair in body.windows(2) {
        let [parent, child] = pair else {
            unreachable!()
        };
        if child.datatype.as_deref() == Some("node") {
            assert_eq!(parent.datatype.as_deref(), Some("object"));
            assert_eq!(child.path, parent.path.member(&child.key));
            count += 1;
        }
    }
    assert_eq!(count, 28);
    let canonical = canonical_bytes(&document).expect("canonical contained nodes");
    let replay = inspect(
        std::str::from_utf8(&canonical).expect("UTF-8 scenarios"),
        Default::default(),
    );
    assert_eq!(
        canonical_bytes(&replay).expect("canonical replay"),
        canonical
    );
}

#[test]
fn inline_separator_boundaries_keep_quoted_commas_in_the_value() {
    let source = include_str!(
        "../../../../../stress-tests/header-prose/domain/literals/inline-array-literals-pass.aeon"
    );
    let document = inspect(source, Default::default());
    let text = String::from_utf8(canonical_bytes(&document).expect("canonical separator lists"))
        .expect("UTF-8 lists");
    let inline: Vec<_> = text
        .lines()
        .filter(|line| line.starts_with("inline"))
        .collect();
    assert_eq!(
        inline,
        [
            "inline1 = [^0, 0, 0, 1]",
            "inline2 = [^0, 0, 0, 1]",
            "inline3 = [^300x250]",
            r#"inline4 = [^"0,0", 0, 1]"#,
        ]
    );
}

#[test]
fn source_api_matches_explicit_canonical_bytes_and_enforces_limits() {
    use aeon_canonical::{CanonicalizeOptions, canonicalize, canonicalize_with_options};
    for source in [
        "",
        "x=1",
        ":mode=|strict|\np:prose=>`\r\n  A  \r\n    B\r\n`",
    ] {
        let result = canonicalize(source);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let doc = aeon_core::header_prose::inspect(source, Default::default());
        let bytes = aeon_canonical::header_prose::canonical_bytes(&doc).expect("canonical");
        assert_eq!(result.text.as_bytes(), bytes);
        assert_eq!(canonicalize(&result.text), result);
    }
    assert_eq!(canonicalize("x=1").text, "x = 1\n");
    assert!(canonicalize(":mode=|strict|\nx=1").text.is_empty());
    let options = CanonicalizeOptions {
        max_ordering_edges: 0,
        ..Default::default()
    };
    let rejected = canonicalize_with_options("z=0\na=~z", &options);
    assert!(rejected.text.is_empty() && !rejected.errors.is_empty());
}
