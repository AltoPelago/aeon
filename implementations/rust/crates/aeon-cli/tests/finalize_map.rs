use serde_json::{Value, json};
use std::{fs, process::Command};

#[test]
fn map_selects_independent_attributes_and_rejects_invalid_unselected_source() {
    let file = std::env::temp_dir().join(format!("aeon-map-{}.aeon", std::process::id()));
    let run = |source: &str, expected_status: i32| {
        fs::write(&file, source).expect("write source");
        let output = Command::new(env!("CARGO_BIN_EXE_aeon-rust"))
            .arg("finalize")
            .arg(&file)
            .args(["--map", "--include-path", "$.a.@.meta"])
            .output()
            .expect("run map finalization");
        assert_eq!(output.status.code(), Some(expected_status), "{output:?}");
        serde_json::from_slice::<Value>(&output.stdout).expect("map JSON")
    };
    let valid = r#"a@{meta\META\={k=1},x=2}=3"#;
    let doc = run(valid, 0);
    let entries = doc["document"]["entries"].as_array().expect("map entries");
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0]["path"], "$.a.@.meta");
    assert_eq!(entries[0]["structuralId"], "META");
    assert_eq!(entries[0]["value"], json!({"type":"ObjectNode"}));
    assert_eq!(entries[1]["path"], "$.a.@.meta.k");
    let invalid = run(&format!("{valid}\nbad = {{"), 1);
    assert_eq!(invalid.get("document"), Some(&Value::Null));
    assert_eq!(invalid["meta"]["errors"][0]["code"], "SYNTAX_ERROR");
    fs::remove_file(&file).expect("remove test input");
}
