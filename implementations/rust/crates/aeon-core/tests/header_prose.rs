use aeon_core::{
    BehaviorMode, CompileOptions, SourcePlane, Value, export_telex,
    header_prose::{
        Reader, Record, inspect, inspect_bytes, inspect_utf16, normalize_prose, validate_prose,
        validate_records,
    },
};

#[test]
fn incremental_input_uses_original_bytes_and_resets_between_frames() {
    let source = "\u{feff}#!/bin/aeon\r\n//! format:aeon.test.v1\r\n:mode=|strict|\r\np:prose=>`  🌊\r\n    é`";
    let expected = inspect(source, Default::default());
    assert!(expected.error.is_none(), "{:?}", expected.error);
    assert_eq!(expected.format_id.as_deref(), Some("aeon.test.v1"));
    let location = expected.locations["$.p"];
    assert_eq!(
        &source[location.literal.start.offset..location.literal.end.offset],
        ">`  🌊\r\n    é`"
    );
    assert!(matches!(&expected.events[1].value,Value::ProseLiteral{value} if value=="🌊\n  é"));
    let mut reader = Reader::default();
    for split in 0..=source.len() {
        reader.push(&source.as_bytes()[..split]);
        reader.push(&source.as_bytes()[split..]);
        let result = reader.finish_frame();
        assert_eq!(result.events, expected.events);
        assert_eq!(result.locations, expected.locations);
    }
    for b in [0xed, 0xa0, 0x80] {
        reader.push(&[b]);
    }
    let error = reader.finish_frame().error.expect("surrogate");
    assert_eq!(error.diagnostic.span.expect("bytes").end.offset, 3);
    reader.push(b"x=1");
    let clean = reader.finish_frame();
    assert_eq!(clean.effective_mode, Some(BehaviorMode::Transport));
    assert_eq!(clean.header_present, Some(false));
    assert!(clean.format_id.is_none());
    assert_eq!(clean.locations["$.x"].binding.start.offset, 0);
    assert_eq!(
        inspect_utf16(&[0xD800, 0xDC00, 0xDC00], Default::default())
            .error
            .expect("isolated low surrogate")
            .diagnostic
            .span
            .expect("units")
            .start
            .offset,
        2
    );
}

#[test]
fn input_limits_apply_equally_to_host_and_chunked_input() {
    let options = CompileOptions {
        max_input_bytes: Some(4),
        ..Default::default()
    };
    let mut reader = Reader::new(options.clone());
    reader.push(b"p=");
    reader.push("\"é\"".as_bytes());
    for doc in [
        reader.finish_frame(),
        inspect("p=\"é\"", options.clone()),
        inspect_bytes("p=\"é\"".as_bytes(), options),
    ] {
        assert_eq!(
            doc.error.expect("limit").diagnostic.code,
            "INPUT_SIZE_EXCEEDED"
        );
        assert!(doc.events.is_empty());
    }
}

#[test]
fn wrapper_depth_and_header_mode_do_not_depend_on_spelling() {
    let options = CompileOptions {
        max_value_nesting_depth: Some(12),
        ..Default::default()
    };
    for expanded in [true, false] {
        for depth in [11, 12, 13] {
            let value = format!("{}>`  x`{}", "[".repeat(depth), "]".repeat(depth));
            let source = if expanded {
                format!(":aeon={{x={value}}}")
            } else {
                format!(":x={value}")
            };
            let doc = inspect(&source, options.clone());
            if depth == 13 {
                assert_eq!(
                    doc.error.expect("depth").diagnostic.code,
                    "NESTING_DEPTH_EXCEEDED"
                );
            } else {
                assert!(doc.error.is_none());
                assert_eq!(doc.project_document().expect("events").len(), 1 + depth);
            }
        }
    }
    let doc = inspect(
        ":aeon={version=^1.0,mode:symbol=|strict|}",
        Default::default(),
    );
    assert_eq!(doc.version_support, "undiscovered");
    assert_eq!(doc.claim, "unchecked");
    assert_eq!(doc.error.expect("missing type").stage, "presence");
}

#[test]
fn effective_mode_and_claim_are_independent() {
    let source = ":mode=|strict|\nx@{text=>`  yes`}=3";
    let doc = inspect(
        source,
        CompileOptions {
            mode: Some(BehaviorMode::Transport),
            ..Default::default()
        },
    );
    assert_eq!(doc.source, source);
    assert!(doc.error.is_none());
    assert_eq!(doc.claim, "failed");
    assert_eq!(doc.aeos_gate().expect_err("strict claim").stage, "claim");
    let native = doc.native_events();
    assert_eq!(native[2].path, "$.x.@.text");
    assert_eq!(native[2].kind, "ProseLiteral");
    assert_eq!(native[2].datatype, None);
    let expanded = inspect(":aeon={profile=\"public\"}", Default::default());
    assert!(
        expanded.project_document().expect("header")[0]
            .descriptor
            .is_none()
    );
    assert!(expanded.project_body().expect("body").is_empty());
    let custom = inspect(
        ":profile=\"aeon.gp.profile.v1\"\nr:rational<number>=|1/3|",
        Default::default(),
    );
    assert!(custom.error.is_none());
    assert_eq!(custom.project_body().expect("body")[0].generics.len(), 1);
}

#[test]
fn prose_construction_and_established_validation_are_distinct() {
    for (input, text) in [
        (" \r\n\t  a  \r \n\t b\n", " a  \n\nb"),
        ("\tfoo\n bar", "\tfoo\n bar"),
        (" \t\r\n", ""),
        ("  \u{a0} ", "\u{a0} "),
    ] {
        assert_eq!(normalize_prose(input), text);
        assert!(validate_prose(text).is_ok());
        assert_eq!(validate_prose(input).is_ok(), input == text);
    }
    let mut invalid = Record::prose("$.text", "hello");
    invalid.value = Some(" hello".into());
    let original = invalid.clone();
    for partial in [true, false] {
        assert_eq!(
            validate_records(std::slice::from_ref(&invalid), partial)
                .expect_err("indented")
                .code,
            "AES_INVALID_VALUE"
        );
    }
    assert_eq!(invalid, original);
    let parsed = inspect("s=`  text`\np=>`  text`", Default::default());
    assert_eq!(
        export_telex(&parsed.events, &Default::default())
            .expect_err("historical vocabulary")
            .code,
        "AES_UNKNOWN_KIND"
    );
}

#[test]
fn aes_complete_checks_existence_and_partial_body_is_local() {
    let target = Record::prose("$.target", "ok");
    let mut reference = Record::prose("$.ref", "$.target");
    reference.kind = "PointerReference".into();
    assert!(validate_records(&[reference.clone(), target.clone()], false).is_ok());
    assert!(validate_records(&[reference], false).is_err());
    let mut records = [target, Record::prose("$.target.child", "ok")];
    assert!(validate_records(&records, true).is_ok());
    assert_eq!(
        validate_records(&records, false)
            .expect_err("scalar parent")
            .code,
        "AES_INCOMPATIBLE_PARENT"
    );
    for row in &mut records {
        row.plane = SourcePlane::Header;
    }
    assert!(validate_records(&records, true).is_err());
}

#[test]
fn only_lf_and_comma_separate_roots() {
    for sep in [" ", "\r", "/**/", "/*\r*/", "\r\n", "\n", ",", "/*\n*/"] {
        let doc = inspect(&format!(":n=3{sep}x=4"), Default::default());
        assert_eq!(
            doc.error.is_none(),
            sep.contains('\n') || sep == ",",
            "{sep:?}"
        );
    }
}
