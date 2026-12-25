//! CTS v2 canonical byte probe. No CLI layout or diagnostic parsing.
use std::fmt::Write;
use std::io;
use std::process::ExitCode;

use aeon_canonical::canonicalize;
use serde_json::{Value, json};

fn main() -> ExitCode {
    let Ok(request) = serde_json::from_reader::<_, Value>(io::stdin().lock()) else {
        return ExitCode::from(2);
    };
    let fixture = &request["fixture"];
    let Some(source) = fixture["source"].as_str() else {
        eprintln!("Unsupported canonical input");
        return ExitCode::from(2);
    };
    if request["protocol"] != "cts.protocol.v2"
        || request["lane"] != "canonical"
        || request["operation"] != "canonicalize"
        || request["capability"] != "canonicalize.source"
        || fixture.as_object().is_none_or(|obj| obj.len() != 1)
    {
        eprintln!("Unsupported request or mode override");
        return ExitCode::from(2);
    }
    let result = canonicalize(source);
    if !result.errors.is_empty() {
        eprintln!("No v2 diagnostic mapping: {:?}", result.errors);
        return ExitCode::from(2);
    }
    let mut hex = String::new();
    for byte in result.text.bytes() {
        if write!(hex, "{byte:02x}").is_err() {
            return ExitCode::from(2);
        }
    }
    let response = json!({
        "protocol": request["protocol"], "case_id": request["case_id"],
        "capability": request["capability"], "ok": true, "errors": [], "warnings": [],
        "result": { "canonical_hex": hex }
    });
    println!("{response}");
    ExitCode::SUCCESS
}
