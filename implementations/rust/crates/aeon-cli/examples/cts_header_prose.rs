//! One cts.protocol.v2 exchange. All reader, validation, attachment and
//! projection operations are supplied by the same libraries as the CLI.
use aeon_canonical::header_prose::{
    canonical_bytes, gp_covered_bytes, reconstruct_bytes, reconstruct_document_with_mode,
};
use aeon_core::{
    BehaviorMode, CompileOptions,
    header_prose::{self, Inspection, Reader, Record},
};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io;

fn text(value: &Value) -> &str {
    value.as_str().expect("string field")
}
fn bytes(f: &Value) -> Vec<u8> {
    text(&f["bytes_hex"])
        .as_bytes()
        .chunks_exact(2)
        .map(|b| {
            u8::from_str_radix(std::str::from_utf8(b).expect("ASCII hex"), 16).expect("hex pair")
        })
        .collect()
}
fn frame(reader: &mut Reader, fixture: &Value) -> Inspection {
    let data = bytes(fixture);
    let mut start = 0;
    if let Some(ends) = fixture["chunk_ends"].as_array() {
        for offset in ends {
            let end = offset.as_u64().expect("offset") as usize;
            reader.push(&data[start..end]);
            start = end;
        }
    }
    reader.push(&data[start..]);
    reader.finish_frame()
}
fn read(f: &Value) -> Inspection {
    let options = CompileOptions {
        mode: f["mode"].as_str().map(|s| match s {
            "strict" => BehaviorMode::Strict,
            "custom" => BehaviorMode::Custom,
            "transport" => BehaviorMode::Transport,
            _ => panic!("mode"),
        }),
        max_value_nesting_depth: f["max_value_nesting_depth"].as_u64().map(|n| n as usize),
        ..Default::default()
    };
    if let Some(source) = f["source"].as_str() {
        header_prose::inspect(source, options)
    } else if let Some(units) = f["utf16_units"].as_array() {
        let units = units
            .iter()
            .map(|v| v.as_u64().expect("UTF-16 unit") as u16)
            .collect::<Vec<_>>();
        header_prose::inspect_utf16(&units, options)
    } else if f.get("chunk_ends").is_some() {
        frame(&mut Reader::new(options), f)
    } else {
        header_prose::inspect_bytes(&bytes(f), options)
    }
}

fn response(errors: Vec<Value>, warnings: Vec<Value>, result: Value) -> Value {
    json!({"ok":errors.is_empty(),"errors":errors,"warnings":warnings,"result":result})
}
fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn canonical_response(
    output: Result<Vec<u8>, header_prose::Failure>,
    warnings: Vec<Value>,
) -> Value {
    match output {
        Ok(data) => response(vec![], warnings, json!({"canonical_hex":hex(&data)})),
        Err(e) => response(vec![aeon_cli::failure(&e)], warnings, Value::Null),
    }
}

// A GP stream must represent a full document. Reconstruct before any
// canonical ordering so that exclusion checks the original final binding.
fn gp_document(f: &Value) -> Result<Inspection, String> {
    let Some(stream) = f.get("stream") else {
        return Ok(read(f));
    };
    let events = stream["events"].as_array().ok_or("AES_INVALID_EVENT")?;
    let context = stream["context"].as_object().ok_or("INCOMPLETE_DOCUMENT")?;
    if stream.as_object().is_none_or(|fields| fields.len() != 2)
        || context.iter().any(|(key, value)| {
            !matches!(key.as_str(), "projection" | "profile") || !value.is_string()
        })
        || ["source", "events", "bytes_hex", "utf16_units"]
            .iter()
            .any(|key| f.get(*key).is_some())
    {
        return Err("INCOMPLETE_DOCUMENT".into());
    }
    match context.get("profile").and_then(Value::as_str) {
        None | Some("aes.complete.v1") => {}
        Some("aes.partial.v1") => return Err("INCOMPLETE_DOCUMENT".into()),
        _ => return Err("AES_UNSUPPORTED_PROFILE".into()),
    }
    match context.get("projection").and_then(Value::as_str) {
        Some("aeon.document.v1") => {}
        None => return Err("INCOMPLETE_DOCUMENT".into()),
        _ => return Err("AES_UNSUPPORTED_PROJECTION".into()),
    }
    let records = events
        .iter()
        .map(aeon_cli::read_record)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.code)?;
    reconstruct_document_with_mode(&records, Some(BehaviorMode::Transport)).map_err(|error| {
        if error.stage == "aes" {
            error.diagnostic.code
        } else {
            error.stage.into()
        }
    })
}

fn gp(f: &Value) -> Value {
    let failure =
        |code: &str| response(vec![json!({"code":code})], vec![], json!({"inputs_hex":[]}));
    let doc = match gp_document(f) {
        Ok(doc) => doc,
        Err(code) => return failure(&code),
    };
    match gp_covered_bytes(&doc) {
        Err(error) => failure(error.stage),
        Ok(data) => response(
            vec![],
            doc.warnings.iter().map(aeon_cli::failure).collect(),
            json!({"inputs_hex":[hex(&data)],"sha256":hex(&Sha256::digest(&data))}),
        ),
    }
}

fn run(op: &str, f: &Value) -> Value {
    if op == "gp" {
        return gp(f);
    }
    if op == "inspect-frames" {
        let mut reader = Reader::default();
        let results = f["frames"]
            .as_array()
            .expect("frames")
            .iter()
            .map(|fixture| {
                let doc = frame(&mut reader, fixture);
                assert!(doc.error.is_none() && doc.warnings.is_empty());
                aeon_cli::inspect(&doc)
            })
            .collect::<Vec<_>>();
        return response(vec![], vec![], json!({"frames":results}));
    }
    if matches!(
        op,
        "construct-prose" | "convert-prose" | "validate-aes" | "validate-partial" | "reconstruct"
    ) {
        let records = match f["events"]
            .as_array()
            .into_iter()
            .flatten()
            .map(aeon_cli::read_record)
            .collect::<Result<Vec<_>, _>>()
        {
            Ok(records) => records,
            Err(e) => return response(vec![aeon_cli::diagnostic("aes", &e)], vec![], Value::Null),
        };
        if op == "reconstruct" {
            return canonical_response(reconstruct_bytes(&records), vec![]);
        }
        let before = records.clone();
        let output = match op {
            "construct-prose" => Ok(vec![Record::prose("$.p", text(&f["text"]))]),
            "convert-prose" => records[0].convert_prose().map(|e| vec![e]),
            _ => header_prose::validate_records(&records, op == "validate-partial")
                .map(|()| records.clone()),
        };
        assert_eq!(before, records);
        return match output {
            Ok(events) => response(
                vec![],
                vec![],
                json!({"events":events.iter().map(aeon_cli::record).collect::<Vec<_>>()}),
            ),
            Err(e) => response(vec![aeon_cli::diagnostic("aes", &e)], vec![], Value::Null),
        };
    }
    let doc = read(f);
    if op == "canonicalize" {
        return canonical_response(
            canonical_bytes(&doc),
            doc.warnings.iter().map(aeon_cli::failure).collect(),
        );
    }
    let error = if op == "aeos-gate" {
        doc.aeos_gate().err()
    } else {
        doc.error.as_ref()
    };
    let result = match op {
        "inspect" => aeon_cli::inspect(&doc),
        _ if error.is_some() => Value::Null,
        "validate-core" | "aeos-gate" => json!({"valid":true}),
        "source-spans" => aeon_cli::spans(&doc),
        "annotations" => json!({"annotations":aeon_cli::annotations(&doc)}),
        "project-document" | "project-body" => {
            json!({"events":aeon_cli::projection(&doc,op=="project-document").expect("validated")})
        }
        _ => panic!("unsupported operation {op}"),
    };
    response(
        error.into_iter().map(aeon_cli::failure).collect(),
        doc.warnings.iter().map(aeon_cli::failure).collect(),
        result,
    )
}
fn main() {
    let req: Value = serde_json::from_reader(io::stdin()).expect("request");
    assert_eq!(req["protocol"], "cts.protocol.v2");
    let mut result = run(text(&req["operation"]), &req["fixture"]);
    for key in ["protocol", "case_id", "capability"] {
        result[key] = req[key].clone();
    }
    println!("{result}");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gp_stream_validates_context_and_original_order_before_hashing() {
        let doc = header_prose::inspect(
            r#"z=1, "aeon:envelope":securityEnvelope={}"#,
            Default::default(),
        );
        let events = aeon_cli::projection(&doc, true).expect("valid document");
        let stream = json!({"context":{"projection":"aeon.document.v1"}, "events":events});
        let observed = gp(&json!({"stream":stream}));
        assert_eq!(observed["result"]["inputs_hex"], json!([hex(b"z = 1\n")]));
        let mut reversed = stream.clone();
        reversed["events"]
            .as_array_mut()
            .expect("records")
            .reverse();
        let invalid = [
            reversed,
            json!({"context":{}, "events":events}),
            json!({"context":{"projection":"aeon.document.v1","profile":"aes.partial.v1"}, "events":events}),
            json!({"context":{"projection":"aeon.document.v1"}, "events":events, "extra":0}),
        ];
        for stream in invalid {
            let rejected = gp(&json!({"stream":stream}));
            assert_eq!(rejected["ok"], false);
            assert_eq!(rejected["result"], json!({"inputs_hex":[]}));
        }
    }
}
