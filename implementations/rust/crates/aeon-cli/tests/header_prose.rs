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
