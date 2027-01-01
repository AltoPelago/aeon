use serde_json::{Value, json};
use std::process::Command;
#[test]
fn missing_and_non_string_payloads_remain_distinct() {
    let mut row = json!({"path":"$.p","kind":"ProseLiteral"});
    let record = aeon_cli::read_record(&row).expect("typed input");
    assert_eq!(
        aeon_core::header_prose::validate_records(&[record], false)
            .expect_err("missing")
            .code,
        "AES_MISSING_VALUE"
    );
    for wrong in [json!(3), json!(null), json!([])] {
        row["value"] = wrong;
        assert_eq!(
            aeon_cli::read_record(&row)
                .expect_err("invalid payload")
                .code,
            "AES_INVALID_PAYLOAD"
        );
    }
}

#[test]
fn inspect_exposes_external_policy_without_editing_authored_claim() {
    let source = ":mode=|strict|\nx=>`  hello`";
    let file = std::env::temp_dir().join(format!("aeon-header-prose-{}.aeon", std::process::id()));
    std::fs::write(&file, source).expect("write");
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_aeon-rust"))
            .args(["inspect", "--target", "header-prose", "--json"])
            .args(args)
            .arg(&file)
            .output()
            .expect("inspect")
    };
    let output = run(&["--transport"]);
    assert!(output.status.success(), "{:?}", output.stderr);
    let doc: Value = serde_json::from_slice(&output.stdout).expect("JSON");
    assert_eq!(doc["claim"], "failed");
    assert_eq!(doc["declared_mode"], "strict");
    assert_eq!(doc["effective_mode"], "transport");
    assert_eq!(doc["bindings"][1]["kind"], "ProseLiteral");
    assert!(!run(&["--target", "header-prose"]).status.success());
    assert_eq!(std::fs::read_to_string(&file).expect("source"), source);
    std::fs::remove_file(file).expect("cleanup");
}

#[test]
fn source_spans_include_containers_without_changing_scalar_inspection() {
    let source = ":<tag>\nx=[1]";
    let doc = aeon_core::header_prose::inspect(source, Default::default());
    assert!(doc.error.is_none());
    let spans = aeon_cli::spans(&doc);
    assert_eq!(spans["bindings"][0]["binding_span"], json!([0, 6]));
    assert_eq!(spans["bindings"][1]["literal_span"], json!([9, 12]));
    assert_eq!(spans["bindings"][2]["path"], "$.x[0]");
    let inspected = aeon_cli::inspect(&doc);
    assert_eq!(
        inspected["bindings"]
            .as_array()
            .expect("bindings array")
            .len(),
        1
    );
    assert_eq!(inspected["bindings"][0]["path"], "$.x[0]");
}

#[test]
fn record_admission_preserves_shape_and_decoded_tags() {
    use aeon_core::header_prose::validate_records;
    let mut row = json!({"header":"$.p","kind":"ProseLiteral","value":"ok","x.test.other":"extra"});
    assert_eq!(
        aeon_cli::read_record(&row).expect_err("extra field").code,
        "AES_UNKNOWN_FIELD"
    );
    row["x.test.other"] = json!(42);
    assert_eq!(
        aeon_cli::read_record(&row)
            .expect_err("non-string field")
            .code,
        "AES_INVALID_PAYLOAD"
    );
    row.as_object_mut()
        .expect("event object")
        .remove("x.test.other");
    row["tag"] = json!("p");
    for partial in [false, true] {
        for (input, code) in [
            (row.clone(), "AES_UNEXPECTED_TAG"),
            (
                json!({"path":"$.p","kind":"NodeLiteral"}),
                "AES_INVALID_TAG",
            ),
            (
                json!({"path":"$.p","kind":"NodeLiteral","tag":"q"}),
                "AES_INVALID_TAG",
            ),
        ] {
            let record = aeon_cli::read_record(&input).expect("record shape");
            assert_eq!(
                validate_records(&[record], partial)
                    .expect_err("invalid tag")
                    .code,
                code
            );
        }
        let valid = json!({"header":"$.[\"a:b\"]","kind":"NodeLiteral","tag":"a:b"});
        validate_records(
            &[aeon_cli::read_record(&valid).expect("node record")],
            partial,
        )
        .expect("matching decoded tag");
    }
    let mut nested = json!({"path":"$.p","kind":"ProseLiteral","value":"ok","datatype":"x","generics":[{"datatype":"y","generics":[],"clarifiers":[]}],"clarifiers":[]});
    assert!(aeon_cli::read_record(&nested).is_ok());
    nested["generics"][0]["extra"] = json!(true);
    assert_eq!(
        aeon_cli::read_record(&nested)
            .expect_err("extra descriptor field")
            .code,
        "AES_INVALID_DATATYPE"
    );
}

#[test]
fn fmt_and_gp_return_exact_bytes_without_writing_on_failure() {
    let file = std::env::temp_dir().join(format!("aeon-hp-fmt-{}.aeon", std::process::id()));
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_aeon-rust"))
            .args(["fmt", "--target", "header-prose"])
            .args(args)
            .arg(&file)
            .output()
            .expect("fmt")
    };
    std::fs::write(&file, "p=>`  text`").expect("source");
    let output = run(&[]);
    assert!(output.status.success());
    assert_eq!(output.stdout, b"p = >`text`\n");
    std::fs::write(&file, r#""aeon:envelope":securityEnvelope={}"#).expect("envelope");
    let output = run(&["--gp-covered"]);
    assert!(output.status.success());
    assert!(output.stdout.is_empty());
    assert!(!run(&["--gp-covered", "--write"]).status.success());
    let source = ":mode=|strict|, x=1";
    std::fs::write(&file, source).expect("invalid claim");
    for args in [["--write", "--transport"], ["--gp-covered", "--transport"]] {
        let output = run(&args);
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert_eq!(std::fs::read_to_string(&file).expect("source"), source);
        assert!(!file.with_extension("aeon.bak").exists());
    }
    std::fs::remove_file(file).expect("cleanup");
}

#[test]
fn default_inspect_exports_tagged_telex2_with_original_source_provenance() {
    let file = std::env::temp_dir().join(format!("aeon-default-{}.aeon", std::process::id()));
    let source = ":<extra>\nextra = >`  hello`\n";
    std::fs::write(&file, source).expect("write");
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_aeon-rust"))
            .arg("inspect")
            .arg(&file)
            .args(args)
            .output()
            .expect("inspect")
    };
    let full = run(&["--telex", "--include-headers", "--source-provenance"]);
    assert!(full.status.success(), "{:?}", full.stderr);
    let wire = std::str::from_utf8(&full.stdout).expect("UTF-8");
    let stream = aes_telex::v2::read_telex(wire, aes_telex::v2::Nodes::Tagged, &Default::default())
        .expect("Telex 2");
    assert_eq!(stream.records.len(), 2);
    let head = &stream.records[0];
    let body = &stream.records[1];
    assert_eq!(head.get("header"), Some("$.extra"));
    assert_eq!(head.get("tag"), Some("extra"));
    assert_eq!(head.get("span"), Some("0:8"));
    assert_eq!(body.get("path"), Some("$.extra"));
    assert_eq!(body.get("kind"), Some("ProseLiteral"));
    assert_eq!(body.get("value"), Some("hello"));
    assert_eq!(body.get("span"), Some("9:27"));
    assert!(head.get("origin").expect("origin").starts_with("sha256:"));
    assert_eq!(body.get("origin"), head.get("origin"));
    let portable = run(&[
        "--json",
        "--portable-aes",
        "--include-headers",
        "--source-provenance",
    ]);
    let obj: Value = serde_json::from_slice(&portable.stdout).expect("portable JSON");
    assert_eq!(
        obj["events"][1]["origin"],
        body.get("origin").expect("origin")
    );
    let body_only = run(&["--telex"]);
    assert!(body_only.status.success());
    assert!(!String::from_utf8_lossy(&body_only.stdout).contains("header="));
    std::fs::write(&file, wire).expect("write Telex");
    let read = |action: &str, args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_aeon-rust"))
            .args(["telex", action])
            .arg(&file)
            .args(args)
            .output()
            .expect("telex")
    };
    assert!(read("decode", &[]).status.success());
    assert!(!read("decode", &["--target", "legacy"]).status.success());
    assert_eq!(read("canonicalize", &[]).stdout, full.stdout);
    let loaded = read("materialize", &["--scope", "full"]);
    assert!(loaded.status.success());
    let value: Value = serde_json::from_slice(&loaded.stdout).expect("JSON");
    assert_eq!(value["document"]["header"]["extra"]["$node"], "extra");
    assert_eq!(value["document"]["payload"]["extra"], "hello");
    std::fs::write(&file, ":mode = |strict|\nname = 3").expect("invalid claim");
    let failed = run(&["--telex", "--transport"]);
    assert!(!failed.status.success());
    assert!(failed.stdout.is_empty());
    std::fs::remove_file(file).expect("cleanup");
}

#[test]
fn finalize_uses_one_source_grammar_for_json_map_and_claim_checks() {
    let file =
        std::env::temp_dir().join(format!("aeon-finalize-default-{}.aeon", std::process::id()));
    let run = |source: &str, args: &[&str], status| {
        std::fs::write(&file, source).expect("write source");
        let output = Command::new(env!("CARGO_BIN_EXE_aeon-rust"))
            .arg("finalize")
            .args(args)
            .arg(&file)
            .output()
            .expect("run");
        assert_eq!(output.status.code(), Some(status), "{output:?}");
        if status == 2 {
            return Value::Null;
        }
        serde_json::from_slice::<Value>(&output.stdout).expect("output")
    };
    let source = ":version=^2.0\np=>`\n  A  \n    B\n`";
    for format in ["--json", "--map"] {
        let out = run(source, &[format, "--scope", "full"], 0);
        assert_eq!(
            out,
            run(
                source,
                &["--target", "header-prose", format, "--scope", "full"],
                0
            )
        );
        assert_eq!(out["meta"]["warnings"][0]["code"], "UNSUPPORTED_VERSION");
        if format == "--map" {
            let entries = &out["document"]["entries"];
            assert_eq!(entries[0]["path"], "$.header.version");
            assert_eq!(entries[1]["path"], "$.payload.p");
            assert_eq!(
                entries[1]["value"],
                json!({"type":"ProseLiteral", "value":"A  \n  B"})
            );
        } else {
            assert_eq!(
                out["document"],
                json!({"header":{"version":"2.0"}, "payload":{"p":"A  \n  B"}})
            );
        }
        let failed = run(":mode=|strict|\nx=1", &[format, "--loose"], 1);
        assert_eq!(
            failed["meta"]["errors"][0]["code"],
            "UNTYPED_VALUE_IN_STRICT_MODE"
        );
        assert_eq!(failed.get("document"), Some(&Value::Null));
        let empty = run("x=1", &[format, "--projected"], 0);
        assert_eq!(
            empty["document"],
            if format == "--map" {
                json!({"entries":[]})
            } else {
                json!({})
            }
        );
        run(
            source,
            &[format, "--projected", "--include-path", "--loose"],
            2,
        );
        for path in ["$.bad[", "$.*", "$.x[0..2]", "$.x.*", "$.<\"aeon\">.x"] {
            run(source, &[format, "--include-path", path], 2);
        }
        run("x:domain=7", &[format, "--custom", "--loose"], 0);
        let strict = run("x:domain=7", &[format, "--strict", "--loose"], 1);
        assert_eq!(
            strict["meta"]["errors"][0]["code"],
            "CUSTOM_DATATYPE_NOT_ALLOWED"
        );
        let limited = run("x=1", &[format, "--max-input-bytes", "2"], 1);
        assert_eq!(limited["meta"]["errors"][0]["code"], "INPUT_SIZE_EXCEEDED");
        std::fs::write(&file, [0xff]).expect("write malformed input");
        let malformed = Command::new(env!("CARGO_BIN_EXE_aeon-rust"))
            .args(["finalize", format])
            .arg(&file)
            .output()
            .expect("run finalize");
        assert_eq!(malformed.status.code(), Some(1));
        let failure =
            serde_json::from_slice::<Value>(&malformed.stdout).expect("decode failure response");
        assert_eq!(failure["meta"]["errors"][0]["code"], "INVALID_UTF8");
        assert_eq!(failure.get("document"), Some(&Value::Null));
        run(source, &[format, "--target", "legacy", "--projected"], 2);
    }
    let selected = run(
        ":x=>`  header`\npayload={x=>`  body`}\nx=~payload.x",
        &["--scope", "full", "--include-path", "$.payload.x"],
        0,
    );
    assert_eq!(
        selected["document"],
        json!({"header":{}, "payload":{"x":"body"}})
    );
    let old = "aeon:header={title=\"old\"}";
    assert_eq!(run(old, &["--scope", "header"], 0)["document"], json!({}));
    assert_eq!(
        run(old, &["--target", "legacy", "--scope", "header"], 0)["document"],
        json!({"title":"old"})
    );
    run(source, &["--recovery"], 2);
    run(source, &["--target", "oops"], 2);
    std::fs::remove_file(file).expect("remove temporary source");
}
