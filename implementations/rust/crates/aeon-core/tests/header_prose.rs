use aeon_core::{
    BehaviorMode, CompileOptions, DatatypePolicy, SourcePlane, Value, export_telex,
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
    let bytes = "p=\"é\"".as_bytes();
    reader.push(&bytes[..4]); // The budget splits the two bytes of é.
    reader.push(&bytes[4..]);
    for doc in [
        reader.finish_frame(),
        inspect("p=\"é\"", options.clone()),
        inspect_bytes(bytes, options.clone()),
        inspect_utf16(&"p=\"é\"".encode_utf16().collect::<Vec<_>>(), options),
    ] {
        let failure = doc.error.expect("limit");
        assert_eq!(failure.stage, "input");
        assert_eq!(failure.diagnostic.code, "INPUT_SIZE_EXCEEDED");
        assert_eq!(failure.diagnostic.path, None);
        assert_eq!(failure.diagnostic.span, None);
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
    let revised = export_telex(&parsed.events, &Default::default()).expect("tagged Telex 2");
    assert!(revised.starts_with("telex.aes=2\n"));
    assert!(revised.contains("kind=StringLiteral\nvalue=  text\n"));
    assert!(revised.contains("kind=ProseLiteral\nvalue=text\n"));
    assert_eq!(
        aeon_core::export_telex_legacy(&parsed.events, &Default::default())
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

#[test]
fn prose_and_trimtick_rules_are_selected_by_target() {
    let source = "x:prose=\"a\"";
    let legacy = aeon_core::legacy::compile(source, Default::default());
    assert!(
        legacy.errors[0]
            .message
            .contains("expects TrimtickStringLiteral")
    );
    let revised = inspect(source, Default::default());
    assert!(
        revised
            .error
            .expect("ordinary text")
            .diagnostic
            .message
            .contains("expects ProseLiteral")
    );

    let source = "x:trimtick=1";
    assert_eq!(
        aeon_core::legacy::compile(source, Default::default()).errors[0].code,
        "DATATYPE_LITERAL_MISMATCH"
    );
    assert!(inspect(source, Default::default()).error.is_none());
}

#[test]
fn standard_fields_disallow_named_nodes_even_when_presence_is_intrinsic() {
    for field in ["version", "profile"] {
        for mode in [
            BehaviorMode::Transport,
            BehaviorMode::Strict,
            BehaviorMode::Custom,
        ] {
            let options = CompileOptions {
                mode: Some(mode),
                ..Default::default()
            };
            for source in [
                format!(":<{field}>"),
                format!(":aeon={{<\"{field}\">,mode:symbol=|strict|}}"),
            ] {
                let doc = inspect(&source, options.clone());
                let failure = doc.aeos_gate().expect_err(&source);
                assert_eq!(failure.stage, "family");
                assert_eq!(failure.diagnostic.code, "DATATYPE_LITERAL_MISMATCH");
                let span = failure.diagnostic.span.expect("node");
                assert_eq!(source.as_bytes()[span.start.offset], b'<');
                assert!(doc.project_document().is_err());
            }
            assert!(inspect(":aeon={<extra>}", options).error.is_none());
        }
    }
}

#[test]
fn metadata_collection_descriptors_apply_in_both_planes_and_claim_checks() {
    for prefix in ["", ":"] {
        for (payload, suffix) in [
            ("[:prose=\"x\"]", "[0]"),
            ("(:string=>`x`,)", "[0]"),
            ("[{p:prose=\"x\"}]", "[0].p"),
            ("[@{a:prose=\"x\"}:number=1]", "[0].@.a"),
        ] {
            let source = format!("{prefix}x@{{a={payload}}}=0");
            let doc = inspect(&source, Default::default());
            let error = &doc.project_document().expect_err(&source).diagnostic;
            assert_eq!(error.code, "DATATYPE_LITERAL_MISMATCH", "{source}");
            assert!(
                error
                    .path
                    .as_deref()
                    .is_some_and(|path| path.ends_with(&format!(".x.@.a{suffix}")))
            );
            if payload.contains(":prose") {
                assert!(
                    error
                        .message
                        .contains("expects ProseLiteral, got StringLiteral")
                );
            }
        }
        let source = format!(":mode=|strict|,{prefix}x@{{a:list=[:copy=>`x`]}}:number=0");
        let doc = inspect(
            &source,
            CompileOptions {
                mode: Some(BehaviorMode::Transport),
                ..Default::default()
            },
        );
        assert!(doc.error.is_none());
        assert_eq!(doc.claim, "failed");
        assert_eq!(
            doc.aeos_gate().expect_err("policy").diagnostic.code,
            "CUSTOM_DATATYPE_NOT_ALLOWED"
        );
        let valid = inspect(&source.replace(":copy", ":prose"), Default::default());
        assert!(valid.aeos_gate().is_ok());
    }
}

#[test]
fn named_strict_toggles_get_the_specific_presence_error() {
    for (mode, value, code) in [
        ("strict", "yes", "UNTYPED_TOGGLE_LITERAL"),
        ("strict", "no", "UNTYPED_TOGGLE_LITERAL"),
        ("strict", "on", "UNTYPED_TOGGLE_LITERAL"),
        ("strict", "off", "UNTYPED_TOGGLE_LITERAL"),
        ("strict", "1", "UNTYPED_VALUE_IN_STRICT_MODE"),
        ("custom", "yes", "UNTYPED_VALUE_IN_STRICT_MODE"),
    ] {
        let source = format!(":aeon = {{ mode:symbol = |{mode}| }}\ndebug = {value}");
        let failure = inspect(&source, Default::default()).error.expect(&source);
        assert_eq!(failure.stage, "presence");
        assert_eq!(failure.diagnostic.code, code);
        assert_eq!(failure.diagnostic.path.as_deref(), Some("$.debug"));
    }
}

#[test]
fn policy_checks_nested_generic_names_in_source_order() {
    let strict = CompileOptions {
        mode: Some(BehaviorMode::Strict),
        ..Default::default()
    };
    for source in [
        "v:tuple<string,list<page>>=()",
        "<chapter:node<page>>",
        "v@{tags:list<page>=[]}:n=1",
        "v:list=[:list<page>=[]]",
    ] {
        let failure = inspect(source, strict.clone()).error.expect(source);
        assert_eq!(failure.diagnostic.code, "CUSTOM_DATATYPE_NOT_ALLOWED");
        let span = failure.diagnostic.span.expect(source);
        assert_eq!(&source[span.start.offset..span.end.offset], "page");
        let custom = CompileOptions {
            datatype_policy: Some(DatatypePolicy::AllowCustom),
            ..strict.clone()
        };
        assert!(inspect(source, custom).error.is_none(), "{source}");
    }
    let claimed = inspect(
        ":mode=|strict|,v:list<page>=[]",
        CompileOptions {
            mode: Some(BehaviorMode::Transport),
            ..Default::default()
        },
    );
    assert!(claimed.error.is_none());
    assert_eq!(claimed.aeos_gate().expect_err("claim").stage, "claim");
}

#[test]
fn toggle_presence_is_independent_of_custom_label_admission() {
    let strict = CompileOptions {
        mode: Some(BehaviorMode::Strict),
        datatype_policy: Some(DatatypePolicy::AllowCustom),
        ..Default::default()
    };
    for source in [
        "x:trimtick=yes",
        "x@{t:copy=yes}:number=3",
        "x:list=[:trimtick=on]",
        "x:toggle=yes,y:trimtick=~x",
    ] {
        assert!(inspect(source, strict.clone()).error.is_none(), "{source}");
        let reserved = CompileOptions {
            mode: Some(BehaviorMode::Transport),
            datatype_policy: Some(DatatypePolicy::ReservedOnly),
            ..Default::default()
        };
        assert_eq!(
            inspect(source, reserved)
                .error
                .expect(source)
                .diagnostic
                .code,
            "CUSTOM_DATATYPE_NOT_ALLOWED"
        );
        assert!(
            inspect(
                source,
                CompileOptions {
                    mode: Some(BehaviorMode::Custom),
                    ..Default::default()
                }
            )
            .error
            .is_none()
        );
    }
    for source in ["x:list=[yes]", "x@{a:list=[no]}:number=0", "<x(on)>"] {
        assert_eq!(
            inspect(source, strict.clone())
                .error
                .expect(source)
                .diagnostic
                .code,
            "UNTYPED_TOGGLE_LITERAL"
        );
    }
    for source in ["x:trimtick=1", "x:list=[:toggle=yes]", "x:list=[1]"] {
        assert!(inspect(source, strict.clone()).error.is_none());
    }
    let claim = inspect(
        ":mode=|strict|,x:list=[yes]",
        CompileOptions {
            mode: Some(BehaviorMode::Transport),
            ..Default::default()
        },
    );
    assert!(claim.error.is_none());
    assert_eq!(
        claim.aeos_gate().expect_err("toggle claim").diagnostic.code,
        "UNTYPED_TOGGLE_LITERAL"
    );
}

#[test]
fn addresses_are_contiguous_after_the_reference_operator() {
    let head = "a@{lang=\"en\"}=1\nv=";
    for operator in ["~", "~>"] {
        for gap in [" ", "\t", "\n", "\r\n", "/* gap */", "/*\n*/"] {
            let valid = format!("{head}{operator}{gap}$.a.@.lang");
            assert!(
                inspect(&valid, Default::default()).error.is_none(),
                "{valid}"
            );
            let prefix = format!("{head}{operator}a.@");
            let source = format!("{prefix}{gap}.lang");
            let error = inspect(&source, Default::default())
                .error
                .expect("split address");
            assert_eq!(error.diagnostic.code, "SYNTAX_ERROR");
            let span = error.diagnostic.span.expect("layout span");
            assert_eq!(&source[span.start.offset..span.end.offset], gap);
        }
    }
}

#[test]
fn datatype_following_is_limited_to_legal_body_references() {
    for header in [
        ":x:prose=~n",
        ":x@{a:prose=~>n}=1",
        ":x:list=[:prose=~n]",
        ":x@{a:list=[:prose=~n]}=1",
    ] {
        for body in ["", "\nn=1", "\nn=>`x`"] {
            let source = format!("{header}{body}");
            let failure = inspect(&source, Default::default()).error.expect(&source);
            assert_eq!(failure.stage, "reference", "{source}");
            assert_eq!(failure.diagnostic.code, "MISSING_REFERENCE_TARGET");
            assert_eq!(
                failure.diagnostic.span.expect("reference").start.offset,
                source.find('~').expect("tilde")
            );
        }
    }
    for (source, expected) in [
        ("x:prose=~n", "MISSING_REFERENCE_TARGET"),
        ("x:prose=~n,n=1", "FORWARD_REFERENCE"),
        ("x@{p:prose=~>n}=0,n=1", "FORWARD_REFERENCE"),
        ("x:prose=~x", "SELF_REFERENCE"),
    ] {
        let failure = inspect(source, Default::default()).error.expect(source);
        assert_eq!(failure.stage, "reference");
        assert_eq!(failure.diagnostic.code, expected);
    }
    assert!(
        inspect("n=>`x`,x:prose=~>n", Default::default())
            .error
            .is_none()
    );
    let body = inspect("n=1,x:prose=~n", Default::default());
    assert_eq!(
        body.error.expect("number").diagnostic.message,
        "Datatype/literal mismatch at '$.x': datatype ':prose' expects ProseLiteral, got NumberLiteral"
    );
}

#[test]
fn trace_limits_include_metadata_and_stop_before_expanding_descendants() {
    let source = ":x@{a={b=[1]}}=1";
    let path = "$.<\"aeon\">.x.@.a.b[0]";
    let exact = CompileOptions {
        max_path_depth: 5,
        max_path_characters: path.len(),
        max_events: Some(4),
        ..Default::default()
    };
    let doc = inspect(source, exact.clone());
    assert_eq!(doc.native_events().len(), 4);
    assert!(doc.locations.contains_key(path));
    for (input, options, code) in [
        (
            source,
            CompileOptions {
                max_events: Some(3),
                ..exact.clone()
            },
            "EVENT_COUNT_EXCEEDED",
        ),
        (
            source,
            CompileOptions {
                max_path_depth: 4,
                ..exact.clone()
            },
            "MAX_PATH_DEPTH_EXCEEDED",
        ),
        (
            source,
            CompileOptions {
                max_path_characters: path.len() - 1,
                ..exact
            },
            "MAX_PATH_CHARACTERS_EXCEEDED",
        ),
        (
            ":x@{y=>`a`}=1",
            CompileOptions {
                max_path_characters: 12,
                ..Default::default()
            },
            "MAX_PATH_CHARACTERS_EXCEEDED",
        ),
        (
            "long=[1,2,3]",
            CompileOptions {
                max_key_segment_codepoints: 3,
                ..Default::default()
            },
            "MAX_KEY_SEGMENT_CODEPOINTS_EXCEEDED",
        ),
        (
            "x=[1,2,3]",
            CompileOptions {
                max_list_items: 1,
                ..Default::default()
            },
            "MAX_LIST_ITEMS_EXCEEDED",
        ),
        (
            "x=(1,2,3)",
            CompileOptions {
                max_tuple_items: 1,
                ..Default::default()
            },
            "MAX_TUPLE_ITEMS_EXCEEDED",
        ),
    ] {
        let doc = inspect(input, options);
        let failure = doc.error.expect(input);
        assert_eq!(failure.stage, "structure");
        assert_eq!(failure.diagnostic.code, code);
        assert!(doc.locations.is_empty());
        assert!(doc.events.is_empty());
    }
}

#[test]
fn bare_attribute_objects_count_towards_value_nesting() {
    let options = CompileOptions {
        max_value_nesting_depth: Some(1),
        ..Default::default()
    };
    assert!(
        inspect(":aeon={x@{y={a=1}}=1}", options.clone())
            .error
            .is_none()
    );
    for source in [
        ":x@{y={a={b=1}}}=1",
        ":x@{y={a=[1]}}=1",
        "x={a@{y={b=1}}=1}",
    ] {
        assert_eq!(
            inspect(source, options.clone())
                .error
                .expect(source)
                .diagnostic
                .code,
            "NESTING_DEPTH_EXCEEDED"
        );
    }
}

#[test]
fn structured_comment_budget_counts_bare_cr_but_excludes_crlf() {
    for (source, accepted) in [
        ("//#ab\r\n", true),
        ("//#a\rb\n", false),
        ("//#ab\r", false),
        ("//#ab\n", true),
    ] {
        let mut reader = Reader::new(CompileOptions {
            max_structured_comment_characters: 2,
            ..Default::default()
        });
        for byte in source.as_bytes() {
            reader.push(std::slice::from_ref(byte));
        }
        let doc = reader.finish_frame();
        assert_eq!(doc.error.is_none(), accepted, "{source:?}");
        if let Some(error) = doc.error {
            assert_eq!(
                error.diagnostic.code,
                "MAX_STRUCTURED_COMMENT_CHARACTERS_EXCEEDED"
            );
            assert_eq!(error.diagnostic.path, None);
            let span = error.diagnostic.span.expect(source);
            assert_eq!((span.start.offset, span.end.offset), (0, 6));
        }
    }
}

#[test]
fn parsed_hex_preserves_source_spelling_and_leading_zeros() {
    let doc = inspect(
        "a:hex = #00_Ff_0A\nb:hex = #00ff0a\nc:hex = #ff0a",
        Default::default(),
    );
    assert!(doc.error.is_none());
    assert!(
        matches!(&doc.events[0].value, Value::HexLiteral { value, raw }
        if value == "00ff0a" && raw == "#00_Ff_0A")
    );
    for rows in [doc.native_events(), doc.project_body().expect("hex")] {
        let values: Vec<_> = rows.iter().map(|row| row.value.as_deref()).collect();
        assert_eq!(values, [Some("00ff0a"), Some("00ff0a"), Some("ff0a")]);
    }
}

#[test]
fn datatype_budget_failures_are_structural_and_point_to_the_excess_token() {
    let cases = [
        (
            "a:tuple<tuple<int,int>,int>=((1,2),3)",
            CompileOptions {
                max_generic_depth: 1,
                ..Default::default()
            },
            "GENERIC_DEPTH_EXCEEDED",
            (13, 14),
        ),
        (
            "a:tuple<int, int>=(1,2)",
            CompileOptions {
                max_generic_arguments: 1,
                ..Default::default()
            },
            "GENERIC_ARGUMENTS_EXCEEDED",
            (13, 16),
        ),
        (
            "a:tuple<int, int>=(1,2)",
            CompileOptions {
                max_datatype_components: 2,
                ..Default::default()
            },
            "DATATYPE_COMPONENTS_EXCEEDED",
            (13, 16),
        ),
        (
            "a:sep[1, 2]=^1",
            CompileOptions {
                max_clarifier_values: Some(1),
                ..Default::default()
            },
            "CLARIFIER_VALUES_EXCEEDED",
            (9, 10),
        ),
    ];
    for (source, options, code, range) in cases {
        let failure = inspect(source, options).error.expect(source);
        assert_eq!(failure.stage, "structure");
        assert_eq!(failure.diagnostic.code, code);
        assert_eq!(failure.diagnostic.path, None);
        let span = failure.diagnostic.span.expect("excess token");
        assert_eq!((span.start.offset, span.end.offset), range);
    }
}

#[test]
fn attribute_depth_precedes_mode_and_target_legality() {
    let head = inspect("a@{b@{c=3}=2}=1", Default::default())
        .error
        .expect("nested attribute");
    assert_eq!(head.stage, "structure");
    assert_eq!(head.diagnostic.code, "ATTRIBUTE_DEPTH_EXCEEDED");
    assert_eq!(head.diagnostic.path, None);
    let at = head.diagnostic.span.expect("attribute marker");
    assert_eq!((at.start.offset, at.end.offset), (4, 5));
    for op in ["~", "~>"] {
        let source = format!("v={op}a.@.b.@.c");
        let depth = inspect(
            &source,
            CompileOptions {
                mode: Some(BehaviorMode::Strict),
                ..Default::default()
            },
        )
        .error
        .expect("selector depth");
        assert_eq!(depth.stage, "structure");
        assert_eq!(depth.diagnostic.code, "ATTRIBUTE_DEPTH_EXCEEDED");
        assert_eq!(depth.diagnostic.path.as_deref(), Some("$.v"));
        let span = depth.diagnostic.span.expect("reference");
        assert_eq!((span.start.offset, span.end.offset), (2, source.len()));
        let missing = inspect(
            &source,
            CompileOptions {
                max_attribute_depth: 2,
                ..Default::default()
            },
        )
        .error
        .expect("missing target");
        assert_eq!(missing.stage, "reference");
        assert_eq!(missing.diagnostic.code, "MISSING_REFERENCE_TARGET");
    }
}

#[test]
fn first_excess_clarifier_precedes_later_syntax_errors() {
    for value in [r#""|""#, "123"] {
        let source = format!(r#"a:grid["|", {value}, wrong] = ^one.two"#);
        let error = inspect(&source, Default::default())
            .error
            .expect("excess clarifier");
        assert_eq!(error.diagnostic.code, "CLARIFIER_VALUES_EXCEEDED");
        assert_eq!(error.stage, "structure");
        assert_eq!(error.diagnostic.path, None);
        let span = error.diagnostic.span.expect("excess value");
        assert_eq!(&source[span.start.offset..span.end.offset], value);
    }
    let invalid = inspect(r#"a:grid["|", wrong] = ^one.two"#, Default::default())
        .error
        .expect("invalid clarifier");
    assert_eq!(invalid.diagnostic.code, "SYNTAX_ERROR");
}

#[test]
fn source_descriptor_limits_reach_tagged_streams_but_do_not_change_reader_defaults() {
    let datatype = format!(r#"grid<a<b<c>>{}>["|",">"]"#, ",t".repeat(63));
    let source = format!(":h:{datatype}=^1|2>3\nx:{datatype}=^1|2>3\ny@{{z:{datatype}=^1|2>3}}=1");
    let doc = inspect(
        &source,
        CompileOptions {
            max_clarifier_values: Some(2),
            max_generic_arguments: 64,
            max_generic_depth: 3,
            max_datatype_components: 69,
            ..Default::default()
        },
    );
    let rows = doc.project_document().expect("source limits");
    assert_eq!(rows.len(), 4);
    for i in [0, 1, 3] {
        let descriptor = rows[i].descriptor.as_ref().expect("descriptor");
        assert_eq!(descriptor.generics.len(), 64);
        assert_eq!(descriptor.clarifiers.len(), 2);
    }
    assert_eq!(doc.tagged_stream(true).expect("document").records.len(), 4);
    assert_eq!(doc.tagged_stream(false).expect("body").records.len(), 3);
    assert!(validate_records(&rows, false).is_err());
}

#[test]
fn clarifier_contents_and_source_limits_survive_projection() {
    for source in [
        r#"x@{y:list=[:copy["<<<"]=1]}=0"#,
        r#"x:copy["[,]"]=1"#,
        "x:prose['ok']=>`x`",
        "x:prose[`ok`]=>`x`",
    ] {
        let doc = inspect(source, Default::default());
        let rows = doc.project_document().expect("opaque string clarifier");
        let descriptor = rows
            .last()
            .and_then(|row| row.descriptor.as_ref())
            .expect("item type");
        assert_eq!(descriptor.clarifiers.len(), 1);
        assert!(descriptor.generics.is_empty());
        assert!(!descriptor.datatype.contains('['));
    }
    for source in [r#"x:copy["\q"]=1"#, r#"x:copy["\uD800"]=1"#] {
        let error = inspect(source, Default::default())
            .error
            .expect("invalid escape");
        assert_eq!(error.diagnostic.code, "INVALID_ESCAPE");
    }
    let doc = inspect(
        ":x:copy<a<b<c>>>=1\ny:prose['a',`b`]=>`x`",
        CompileOptions {
            max_clarifier_values: Some(2),
            max_generic_depth: 3,
            ..Default::default()
        },
    );
    let rows = doc
        .project_document()
        .expect("source limits admit both descriptors");
    let header = rows[0].descriptor.as_ref().expect("header descriptor");
    assert_eq!(header.datatype, "copy");
    assert_eq!(header.generics.len(), 1);
    assert_eq!(
        rows[1]
            .descriptor
            .as_ref()
            .expect("body descriptor")
            .clarifiers
            .len(),
        2
    );
    assert_eq!(doc.native_events()[1].clarifiers.len(), 2);
}

#[test]
fn taking_a_diagnostic_does_not_admit_an_empty_stream() {
    for text in ["x={", "x=~missing"] {
        let mut doc = inspect(text, Default::default());
        let original = doc.error.take().expect("invalid");
        for complete in [false, true] {
            assert_eq!(
                doc.tagged_stream(complete).expect_err("still invalid"),
                original
            );
        }
    }
    assert!(
        inspect("", Default::default())
            .tagged_stream(true)
            .expect("valid empty document")
            .records
            .is_empty()
    );
    let doc = inspect(
        ":mode=|strict|,x=1",
        CompileOptions {
            mode: Some(BehaviorMode::Transport),
            ..Default::default()
        },
    );
    assert!(doc.aeos_gate().is_err());
    assert!(doc.tagged_stream(true).is_ok());
}

#[test]
fn tagged_scenarios_keep_strict_mode_and_normalize_mixed_prose_prefixes() {
    let source =
        include_str!("../../../../../stress-tests/header-prose/full/scenarios-tagged-nodes.aeon");
    let doc = inspect(source, Default::default());
    assert!(doc.error.is_none(), "{:?}", doc.error);
    assert_eq!(doc.format_id.as_deref(), Some("aeon.test.v1"));
    assert_eq!(doc.declared_mode, Some(BehaviorMode::Strict));
    assert_eq!(doc.claim, "verified");
    assert_eq!(doc.version.as_deref(), Some("1.0"));
    assert_eq!(doc.version_support, "supported");
    let prose: Vec<_> = doc
        .events
        .iter()
        .filter_map(|event| {
            if let Value::ProseLiteral { value } = &event.value {
                assert_eq!(event.datatype.as_deref(), Some("prose"));
                Some((event.key.as_str(), value.as_str()))
            } else {
                None
            }
        })
        .collect();
    assert_eq!(prose.len(), 15);
    for (key, prefix, expected) in [
        (
            "trimtick012",
            "\t    ",
            "spaces before backtick are accepted // 1 tab",
        ),
        (
            "trimtick013",
            "\t    \t",
            "spaces before backtick are accepted // 2 tabs",
        ),
    ] {
        assert!(source.contains(&format!("{key}:prose = >`\n{prefix}{expected}\n")));
        assert!(prose.contains(&(key, expected)));
    }
}

#[test]
fn eof_does_not_consume_an_occurrence() {
    for (source, count) in [
        ("x@{p=1,", 2),
        ("x={p=1,", 2),
        (":aeon={p=1,", 1),
        ("x@{", 1),
        ("<x(1,", 2),
        (":", 1),
    ] {
        let options = CompileOptions {
            max_events: Some(count),
            ..Default::default()
        };
        let failure = inspect(source, options).error.expect("missing delimiter");
        assert_eq!(failure.diagnostic.code, "SYNTAX_ERROR", "{source}");
    }
    // The shorthand colon itself starts an occurrence, even before the key.
    let exhausted = CompileOptions {
        max_events: Some(0),
        ..Default::default()
    };
    let failure = inspect(":", exhausted).error.expect("excess header");
    assert_eq!(failure.diagnostic.code, "EVENT_COUNT_EXCEEDED");
    for (source, code) in [
        ("x@{", "SYNTAX_ERROR"),
        ("x@{a=1}=1", "MAX_PATH_DEPTH_EXCEEDED"),
    ] {
        let options = CompileOptions {
            max_path_depth: 1,
            ..Default::default()
        };
        assert_eq!(
            inspect(source, options)
                .error
                .expect("rejected")
                .diagnostic
                .code,
            code
        );
    }
}

#[test]
fn ordinary_source_entrypoints_use_the_same_revised_document() {
    use aeon_core::{Compiler, compile, parse_document, tokenize};
    let source = ":version=^2.0\n:mode=|strict|\np:prose=>`\r\n  A  \r\n    B\r\n`";
    let doc = inspect(source, Default::default());
    let result = compile(source, Default::default());
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    assert_eq!(result.events, doc.events);
    assert_eq!(result.bindings.len(), 3);
    assert_eq!(result.bindings[2].path, "$.p");
    assert_eq!(result.warnings, vec![doc.warnings[0].diagnostic.clone()]);
    assert_eq!(result.warnings[0].code, "UNSUPPORTED_VERSION");
    assert_eq!(
        result.header.as_ref().expect("authored").order,
        ["version", "mode"]
    );
    assert!(
        matches!(&result.events[2].value, Value::ProseLiteral { value } if value == "A  \n  B")
    );
    assert_eq!(
        parse_document(source, &Default::default()).expect("parse"),
        doc.bindings()
    );
    assert_eq!(
        tokenize(source, Default::default()),
        aeon_core::header_prose::tokenize(source, Default::default())
    );
    assert!(!aeon_core::is_reserved_datatype_name("trimtick"));

    let mut compiler = Compiler::new(Default::default());
    for chunk in source.as_bytes().chunks(3) {
        compiler.push(chunk).expect("accept byte fragments");
    }
    assert_eq!(compiler.finish().expect("finish"), result);
    let compact = compile(
        source,
        CompileOptions {
            emit_binding_projections: false,
            include_header: false,
            ..Default::default()
        },
    );
    assert!(compact.header.is_none());
    assert!(compact.bindings.is_empty());
    assert_eq!(compact.events, doc.events);
}

#[test]
fn no_automatic_legacy_header_or_recovery() {
    use aeon_core::compile;
    let old = "aeon:header={title=\"old\"}\nx=1";
    let result = compile(old, Default::default());
    assert!(result.errors.is_empty());
    assert!(result.header.is_none());
    assert_eq!(result.events[0].key, "aeon");
    assert_eq!(result.events[0].source_plane, SourcePlane::Body);
    let old_result = compile(old, CompileOptions::legacy());
    assert_eq!(old_result.header.expect("legacy header").order, ["title"]);
    assert!(compile("", Default::default()).header.is_none());
    for (source, options, code) in [
        (
            ":mode=|strict|\nx=1",
            CompileOptions {
                mode: Some(BehaviorMode::Transport),
                ..Default::default()
            },
            "UNTYPED_VALUE_IN_STRICT_MODE",
        ),
        (
            "x=1",
            CompileOptions {
                recovery: true,
                ..Default::default()
            },
            "UNSUPPORTED_RECOVERY",
        ),
        (
            ":version=^1.0\nx=1",
            CompileOptions {
                max_events: Some(1),
                ..Default::default()
            },
            "EVENT_COUNT_EXCEEDED",
        ),
        (":aeon={}", Default::default(), "SYNTAX_ERROR"),
    ] {
        let result = compile(source, options);
        assert_eq!(result.errors[0].code, code);
        assert!(result.events.is_empty() && result.header.is_none());
    }
}
