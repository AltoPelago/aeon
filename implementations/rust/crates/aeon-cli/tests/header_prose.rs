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
