use serde_json::{Value, json};
use std::{path::Path, process::Command};

#[test]
fn historical_telex_keeps_header_and_body_planes() {
    let wire = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../test-fixtures/cli-header-planes.telex");
    let run = |action: &str, args: &[&str]| {
        let result = Command::new(env!("CARGO_BIN_EXE_aeon-rust"))
            .args(["telex", action])
            .arg(&wire)
            .args(["--target", "legacy"])
            .args(args)
            .output()
            .expect("run aeon-rust");
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        String::from_utf8(result.stdout).expect("UTF-8 output")
    };
    let decoded: Value = serde_json::from_str(&run("decode", &[])).expect("decode JSON");
    assert_eq!(decoded["validation"]["valid"], true);
    assert_eq!(
        run("canonicalize", &[]),
        std::fs::read_to_string(&wire)
            .expect("read fixture")
            .replace("\r\n", "\n")
    );
    let full: Value =
        serde_json::from_str(&run("materialize", &["--scope", "full"])).expect("full JSON");
    assert_eq!(
        full["document"],
        json!({
            "header": {"version": "1", "aeon:version": "2"},
            "payload": {"version": "body"}
        })
    );
}

#[test]
fn no_canonical_output_for_header_without_projection() {
    let invalid = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../test-fixtures/cli-header-without-projection.telex");
    let result = Command::new(env!("CARGO_BIN_EXE_aeon-rust"))
        .args(["telex", "canonicalize"])
        .arg(invalid)
        .args(["--target", "legacy"])
        .output()
        .expect("run aeon-rust");
    assert_eq!(result.status.code(), Some(1));
    assert!(result.stdout.is_empty());
    assert!(String::from_utf8_lossy(&result.stderr).contains("AES_HEADER_REQUIRES_PROJECTION"));
}
