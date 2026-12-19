//! One-shot adapter for the source-projection subset of experimental AES cutover CTS 0.1.

use std::{
    error::Error,
    io::{self, Read as _},
};

use aeon_header_cutover_source::{
    HeaderCutoverSourceContext, HeaderCutoverSourceError, project_header_cutover_source,
};
use aes_cutover::{
    TelexLimits, TelexRecord,
    film::{FilmLimits, FilmStream},
    header_cutover::{self, Context, ReadError},
};
use serde_json::{Map, Value, json};

const ENVELOPE_LIMIT: u64 = 32_768;

fn optional_str<'a>(value: &'a Value, key: &str) -> Result<Option<&'a str>, Box<dyn Error>> {
    match value.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        _ => Err(format!("{key} must be a string or null").into()),
    }
}

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, Box<dyn Error>> {
    optional_str(value, key)?.ok_or_else(|| format!("Missing {key}").into())
}

fn film_bytes(value: &str) -> Result<Vec<u8>, Box<dyn Error>> {
    if !value.len().is_multiple_of(2) || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Film wire must be contiguous hexadecimal bytes".into());
    }
    (0..value.len())
        .step_by(2)
        .map(|offset| u8::from_str_radix(&value[offset..offset + 2], 16).map_err(Into::into))
        .collect()
}

fn fixture_records(fixture: &Value) -> Result<Vec<TelexRecord>, Box<dyn Error>> {
    fixture["stream"]["records"]
        .as_array()
        .ok_or("Expected stream.records array")?
        .iter()
        .map(|row| {
            let fields = row
                .as_object()
                .ok_or("Expected record object")?
                .iter()
                .map(|(key, value)| {
                    value
                        .as_str()
                        .map(|value| (key.clone(), value.to_owned()))
                        .ok_or("Expected string record field")
                })
                .collect::<Result<Vec<_>, _>>()?;
            Ok(TelexRecord::new(fields))
        })
        .collect()
}

fn record_json(record: &TelexRecord) -> Value {
    Value::Object(Map::from_iter(
        record
            .fields()
            .iter()
            .map(|(key, value)| (key.clone(), json!(value))),
    ))
}

fn report<T>(result: Result<T, (String, &'static str)>, convert: impl FnOnce(T) -> Value) -> Value {
    match result {
        Ok(value) => json!({"ok": true, "errors": [], "warnings": [], "result": convert(value)}),
        Err((code, stage)) => json!({
            "ok": false, "errors": [{"code": code, "path": null, "span": null, "phase": null}],
            "warnings": [], "result": {"stage": stage},
        }),
    }
}

fn source_error(error: HeaderCutoverSourceError) -> (String, &'static str) {
    (error.code, error.stage)
}

fn read_error(error: ReadError) -> (String, &'static str) {
    (error.code().to_owned(), error.stage())
}

fn run(request: &Value) -> Result<Value, Box<dyn Error>> {
    if text(request, "lane")? != "aes-header-cutover" {
        return Err("Unsupported CTS lane".into());
    }
    let fixture = request.get("fixture").ok_or("Missing fixture")?;
    let limits = TelexLimits::default();
    let operation = text(fixture, "operation")?;
    let result = match operation {
        "project-source" => {
            if text(fixture, "provenance")? != "omit" {
                return Err("Source provenance outside this subset".into());
            }
            report(
                project_header_cutover_source(
                    text(fixture, "source")?,
                    &HeaderCutoverSourceContext {
                        core_revision: optional_str(fixture, "core_revision")?,
                        output_mapping_revision: optional_str(fixture, "mapping_revision")?,
                        profile: optional_str(fixture, "profile")?,
                        projection: optional_str(fixture, "projection")?,
                    },
                    &limits,
                )
                .map_err(source_error),
                |projected| {
                    json!({
                        "native_addresses": projected.native_addresses,
                        "records": projected.records.iter().map(record_json).collect::<Vec<_>>(),
                    })
                },
            )
        }
        "encode-carrier" => {
            let pin = optional_str(fixture, "mapping_revision")?;
            let context = Context {
                input_mapping_revision: pin,
                route_mapping_revision: pin,
                require_document_projection: true,
            };
            let stream = fixture.get("stream").ok_or("Missing stream")?;
            let records = fixture_records(fixture)?;
            match text(fixture, "carrier")? {
                "telex" => report(
                    header_cutover::write_telex(
                        &records,
                        &context,
                        Some(text(stream, "profile")?),
                        optional_str(stream, "projection")?,
                        &[],
                        &limits,
                    )
                    .map_err(read_error),
                    |wire| json!({"wire": wire}),
                ),
                "film_hex" => {
                    let film = FilmStream {
                        profile: text(stream, "profile")?.to_owned(),
                        profile_explicit: stream["profile_explicit"] == true,
                        projection: optional_str(stream, "projection")?.map(str::to_owned),
                        projection_explicit: stream["projection_explicit"] == true,
                        records,
                    };
                    report(
                        header_cutover::write_film(
                            &film,
                            &context,
                            optional_str(fixture, "film_layout_revision")?,
                            &[],
                            &FilmLimits::default(),
                            &limits,
                        )
                        .map_err(read_error),
                        |wire| {
                            json!({
                                "wire": wire.iter().map(|byte| format!("{byte:02x}")).collect::<String>(),
                            })
                        },
                    )
                }
                _ => return Err("Unsupported carrier selector".into()),
            }
        }
        "decode-carrier" => {
            let pin = optional_str(fixture, "mapping_revision")?;
            let context = Context {
                input_mapping_revision: pin,
                route_mapping_revision: pin,
                require_document_projection: true,
            };
            let wire = text(fixture, "wire")?;
            match text(fixture, "carrier")? {
                "telex" => report(
                    header_cutover::read_telex(wire, &context, &[], &limits).map_err(read_error),
                    |read| {
                        json!({"stream": {
                            "profile": read.stream.profile,
                            "profile_explicit": read.stream.profile_explicit,
                            "projection": read.stream.projection,
                            "projection_explicit": read.stream.projection_explicit,
                            "records": read.stream.records.iter().map(record_json).collect::<Vec<_>>(),
                        }})
                    },
                ),
                "film_hex" => report(
                    header_cutover::read_film(
                        &film_bytes(wire)?,
                        &context,
                        optional_str(fixture, "film_layout_revision")?,
                        &[],
                        &FilmLimits::default(),
                        &limits,
                    )
                    .map_err(read_error),
                    |read| {
                        json!({"stream": {
                            "profile": read.stream.profile,
                            "profile_explicit": read.stream.profile_explicit,
                            "projection": read.stream.projection,
                            "projection_explicit": read.stream.projection_explicit,
                            "records": read.stream.records.iter().map(record_json).collect::<Vec<_>>(),
                        }})
                    },
                ),
                _ => return Err("Unsupported carrier selector".into()),
            }
        }
        _ => return Err(format!("Operation outside the source subset: {operation}").into()),
    };
    Ok(result)
}

fn main() -> Result<(), Box<dyn Error>> {
    let mut input = Vec::new();
    io::stdin()
        .lock()
        .take(ENVELOPE_LIMIT + 1)
        .read_to_end(&mut input)?;
    if input.len() as u64 > ENVELOPE_LIMIT {
        return Err("CTS envelope exceeds its byte allowance".into());
    }
    let response = run(&serde_json::from_slice(&input)?)?;
    serde_json::to_writer(io::stdout().lock(), &response)?;
    Ok(())
}
