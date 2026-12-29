//! Protocol v2 adapter for I3 consumer APIs.
use aeon_aeos::{
    ResultEnvelope, Schema, add_alternative, validate_document, validate_schema_stream,
};
use aeon_core::{BehaviorMode, CompileOptions, DatatypePolicy, header_prose::inspect};
use aeon_finalize::{
    FinalizeMode, FinalizeOptions, FinalizeScope, Materialization, finalize_json, finalize_map,
};
use serde_json::{Value, json};

fn response(result: Value, code: Option<String>) -> Value {
    let errors: Vec<_> = code.into_iter().map(|code| json!({"code":code})).collect();
    json!({"ok":errors.is_empty(),"result":result,"errors":errors,"warnings":[]})
}
fn diagnostic(result: ResultEnvelope) -> Option<String> {
    result.errors.into_iter().next().map(|error| error.code)
}
fn options(f: &Value) -> CompileOptions {
    let mut options = CompileOptions {
        mode: f["mode"].as_str().map(|mode| match mode {
            "strict" => BehaviorMode::Strict,
            "transport" => BehaviorMode::Transport,
            "custom" => BehaviorMode::Custom,
            _ => panic!("bad mode"),
        }),
        ..Default::default()
    };
    if let Some(count) = f["max_string_codepoints"].as_u64() {
        options.max_string_codepoints = usize::try_from(count).expect("limit");
    }
    if let Some(count) = f["max_attribute_depth"].as_u64() {
        options.max_attribute_depth = usize::try_from(count).expect("attribute depth");
    }
    options
}
fn schema(rules: &Value) -> Schema {
    serde_json::from_value(json!({"rules":rules})).expect("schema")
}
fn schema_code(stream: &Value, schema: &Schema) -> Option<String> {
    let records = stream["events"]
        .as_array()
        .expect("events")
        .iter()
        .map(aeon_cli::read_record)
        .collect::<Result<Vec<_>, _>>();
    match records.map_err(Box::new).and_then(|rows| {
        validate_schema_stream(
            &rows,
            stream["context"]["profile"] == "aes.partial.v1",
            schema,
            &Default::default(),
        )
    }) {
        Ok(result) => diagnostic(result),
        Err(error) => Some(error.code),
    }
}
fn aeos(op: &str, f: &Value) -> Value {
    match op {
        "constraints" | "guarantees" => {
            let mut input = f.clone();
            input["schema"] = serde_json::from_str(f["schema_json"].as_str().expect("schema JSON"))
                .expect("schema");
            input
                .as_object_mut()
                .expect("schema fixture")
                .remove("schema_json");
            let payload =
                aeon_aeos::validate_cts_payload(&input.to_string()).expect("schema payload");
            let result: ResultEnvelope = serde_json::from_str(&payload).expect("schema validation");
            let output = if op == "guarantees" || !result.ok {
                json!({"guarantees":result.guarantees})
            } else {
                json!({})
            };
            json!({"ok":result.ok,"errors":result.errors,"warnings":result.warnings,"result":output})
        }
        "compose" => {
            let constraints =
                add_alternative(&f["initial"], &f["alternative"]).expect("constraints");
            let rule = json!({"path":f["path"],"constraints":constraints});
            let s = schema(&json!([rule]));
            let accepted: Vec<_> = f["samples"]
                .as_array()
                .expect("samples")
                .iter()
                .map(|stream| schema_code(stream, &s).is_none())
                .collect();
            response(json!({"rule":rule,"accepted":accepted}), None)
        }
        "schema" => response(
            json!({"events":f["stream"]["events"]}),
            schema_code(&f["stream"], &schema(&f["rules"])),
        ),
        "document" => {
            let Some(source) = f["source"].as_str() else {
                return response(json!({"schema_checked":false}), Some("unavailable".into()));
            };
            if let Some(prior) = f["prior"]["source"].as_str() {
                let _ = inspect(prior, options(&f["prior"]));
            }
            match validate_document(
                source,
                &schema(&f["rules"]),
                options(f),
                &Default::default(),
            ) {
                Ok(result) => response(json!({"schema_checked":true}), diagnostic(result)),
                Err(error) => response(
                    json!({"schema_checked":false,"path":error.diagnostic.path}),
                    Some(error.diagnostic.code),
                ),
            }
        }
        _ => panic!("operation"),
    }
}
fn run(lane: &str, op: &str, f: &Value) -> Value {
    if lane == "value-semantics" {
        use aeon_core::header_prose::validate_records;
        if op == "equal" {
            let mut result = f.clone();
            for value in [&f["left"], &f["right"]] {
                let row = aeon_cli::read_record(value).expect("operand");
                validate_records(&[row], false).expect("established");
                if !matches!(
                    value["kind"].as_str(),
                    Some("ProseLiteral" | "StringLiteral")
                ) {
                    return response(result, Some("incompatible".into()));
                }
            }
            result["equal"] = json!(f["left"]["value"] == f["right"]["value"]);
            return response(result, None);
        }
        let kind = if f["value"]["category"] == "prose" {
            "ProseLiteral"
        } else {
            "StringLiteral"
        };
        let row = aeon_cli::read_record(
            &json!({"path":"$.message","kind":kind,"value":f["value"]["value"]}),
        )
        .expect("record");
        if op == "assign-prose" {
            let assigned = if f["construct"] == true {
                row.convert_prose().expect("convert untyped string")
            } else {
                row
            };
            let event = aeon_cli::record(&assigned);
            let ok = event["kind"] == "ProseLiteral";
            let value = if ok {
                event["value"].clone()
            } else {
                Value::Null
            };
            return response(
                json!({"original":f["value"]["value"],"assigned":value}),
                (!ok).then(|| "incompatible".into()),
            );
        }
        assert_eq!(op, "emit-reparse");
        let Ok(output) = aeon_canonical::header_prose::reconstruct_bytes(&[row]) else {
            return response(Value::Null, Some("invalid-value".into()));
        };
        let doc = inspect(
            std::str::from_utf8(&output).expect("canonical UTF-8"),
            CompileOptions::default(),
        );
        return response(
            json!({"event":aeon_cli::projection(&doc,true).expect("valid projection")[0]}),
            None,
        );
    }
    if lane == "aeos" {
        return aeos(op, f);
    }
    let mut settings = options(f);
    if lane == "profile" && op == "admission" {
        // The harness selects this policy independently of any document declaration.
        let policy = aeon_sdk::profiles::load_profile_contract(
            f["profile_contract"].as_str().expect("GP artifact"),
        )
        .unwrap_or_else(|error| {
            eprintln!("Cannot load selected GP profile: {error}");
            std::process::exit(2);
        });
        assert_eq!(policy.id, "aeon.gp.profile.v1");
        settings.profile = Some(policy.id.clone());
        settings.profile_datatype_rules =
            Some(std::sync::Arc::new(policy.datatype_rules().clone()));
    }
    settings.datatype_policy = match f["datatype_policy"].as_str() {
        Some("allow_custom") => Some(DatatypePolicy::AllowCustom),
        Some("reserved_only") => Some(DatatypePolicy::ReservedOnly),
        _ => settings.datatype_policy,
    };
    let doc = inspect(f["source"].as_str().expect("source"), settings);
    if let Err(error) = doc.aeos_gate() {
        if lane == "profile" && op == "admission" {
            return json!({"ok":false, "errors":[{"code":error.diagnostic.code, "path":error.diagnostic.path}],
                "warnings":[], "result":null});
        }
        let code = match error.diagnostic.code.as_str() {
            "MAX_STRING_CODEPOINTS_EXCEEDED" => "max_string_codepoints",
            other => other,
        };
        return response(Value::Null, Some(code.into()));
    }
    let events = || aeon_cli::projection(&doc, true).expect("projection");
    let result = match lane {
        "inspect" if op == "modes" => json!({"events":events(),
            "declared_mode":doc.declared_mode.map(|m|format!("{m:?}").to_lowercase()),
            "effective_mode":doc.effective_mode.map(|m|format!("{m:?}").to_lowercase())}),
        "profile" if op == "admission" => json!({"events":events()}),
        "inspect" => {
            json!({"events":events(),"declared_mode":doc.declared_mode.map(|m|format!("{m:?}").to_lowercase())})
        }
        "limits" => json!({"events":events()}),
        "profile" => {
            let bindings: Vec<_> = events()
                .as_array()
                .expect("rows")
                .iter()
                .filter(|e| e.get("path").is_some())
                .map(|e| json!({"path":e["path"],"datatype":e["datatype"],"kind":"binding"}))
                .collect();
            json!({"bindings":bindings})
        }
        "finalize" | "finalize-map" => {
            let opts = &f["options"];
            assert_eq!(opts["scope"], "payload");
            assert_eq!(opts["materialization"], "projected");
            let options = FinalizeOptions {
                mode: if opts["mode"] == "loose" {
                    FinalizeMode::Loose
                } else {
                    FinalizeMode::Strict
                },
                scope: FinalizeScope::Payload,
                materialization: Materialization::Projected,
                max_materialized_weight: opts["max_materialized_weight"]
                    .as_u64()
                    .map(|n| usize::try_from(n).expect("weight")),
                include_paths: serde_json::from_value(opts["include_paths"].clone())
                    .expect("paths"),
                ..Default::default()
            };
            if lane == "finalize" {
                let output = finalize_json(&doc.events, options);
                if op == "materialize" {
                    let issues = |items: &[aeon_core::Diagnostic]| {
                        items
                            .iter()
                            .map(|e| json!({"code":e.code,"path":e.path}))
                            .collect::<Vec<_>>()
                    };
                    return json!({"ok":output.meta.errors.is_empty(),"errors":issues(&output.meta.errors),
                        "warnings":issues(&output.meta.warnings),"result":{"document":output.document}});
                }
                assert!(output.meta.errors.is_empty());
                json!({"document":output.document})
            } else {
                let output = finalize_map(&doc.events, options);
                assert!(output.meta.errors.is_empty());
                let entries: Vec<_> = output
                    .document
                    .entries
                    .into_iter()
                    .map(|e| json!({"path":e.path}))
                    .collect();
                json!({"entries":entries})
            }
        }
        _ => panic!("lane"),
    };
    response(result, None)
}
fn main() {
    let req: Value = serde_json::from_reader(std::io::stdin()).expect("request");
    assert_eq!(req["protocol"], "cts.protocol.v2");
    let mut result = run(
        req["lane"].as_str().expect("lane"),
        req["operation"].as_str().expect("operation"),
        &req["fixture"],
    );
    for key in ["protocol", "case_id", "capability"] {
        result[key] = req[key].clone();
    }
    println!("{result}");
}
