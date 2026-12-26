//! One cts.protocol.v2 exchange. All reader, validation, attachment and
//! projection operations are supplied by the same libraries as the CLI.
use aeon_core::{
    BehaviorMode, CompileOptions,
    header_prose::{self, Inspection, Reader, Record},
};

use serde_json::{Value, json};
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
fn run(op: &str, f: &Value) -> Value {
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
        "construct-prose" | "convert-prose" | "validate-aes" | "validate-partial"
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
