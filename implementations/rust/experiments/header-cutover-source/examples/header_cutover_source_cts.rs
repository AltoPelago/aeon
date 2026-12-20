//! One-shot adapter for the experimental AES header cutover CTS candidate.
//! Carrier operation structure follows the pinned AES provider example at 33c176e.

use std::{
    error::Error,
    io::{self, Read as _, Write as _},
};

use aeon_header_cutover_source::{
    HeaderCutoverSourceContext, HeaderCutoverSourceError, project_header_cutover_source,
};
use aes_cutover::film::{FilmLimits, FilmStream};
use aes_cutover::header_cutover::{
    self, CANONICAL_HEADER_MAPPING_REVISION, Context, LEGACY_FILM_LAYOUT_REVISION,
    LEGACY_HEADER_MAPPING_REVISION, MigrationEvidence, REVISED_HEADER_MAPPING_REVISION, ReadError,
    ReprojectionContext, TAGGED_FILM_LAYOUT_REVISION, VerifiedMappingBinding,
};
use aes_cutover::{
    COMPLETE_AES_PROFILE, ClarifierKind, DatatypeDescriptor, GenericArgument, TelexLimits,
    TelexRecord,
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

const ENVELOPE_LIMIT: u64 = 32_768;

fn optional_str<'a>(fixture: &'a Value, key: &str) -> Result<Option<&'a str>, Box<dyn Error>> {
    match fixture.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        _ => Err(format!("{key} must be a string or null").into()),
    }
}

fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str, Box<dyn Error>> {
    optional_str(value, key)?.ok_or_else(|| format!("Missing {key}").into())
}

// The pinned provider validates these same commitments before inspecting a carrier.
// Check them here too because the adapter must decode Film hex and construct a
// migration claim before it can call the provider.
fn preflight_mapping(context: &Context<'_>) -> Result<(), ReadError> {
    let (Some(input), Some(route)) = (
        context.input_mapping_revision,
        context.route_mapping_revision,
    ) else {
        return Err(ReadError::Context {
            code: "AES_COMPAT_CONTEXT_REQUIRED",
            detail: "Both input and route mapping revisions are required",
        });
    };
    let supported = |pin| {
        matches!(
            pin,
            LEGACY_HEADER_MAPPING_REVISION
                | REVISED_HEADER_MAPPING_REVISION
                | CANONICAL_HEADER_MAPPING_REVISION
        )
    };
    if !supported(input) || !supported(route) {
        return Err(ReadError::Context {
            code: "AES_COMPAT_UNSUPPORTED_CONTRACT",
            detail: "The input or route names an unsupported mapping revision",
        });
    }
    if input != route {
        return Err(ReadError::Context {
            code: "AES_COMPAT_MAPPING_MISMATCH",
            detail: "The input and route commit to different mapping revisions",
        });
    }
    Ok(())
}

fn preflight_reprojection(context: &ReprojectionContext<'_>) -> Result<(), ReadError> {
    for pin in [
        context.source_mapping_revision,
        context.target_mapping_revision,
    ] {
        preflight_mapping(&Context {
            input_mapping_revision: pin,
            route_mapping_revision: pin,
            require_document_projection: false,
        })?;
    }
    Ok(())
}

fn preflight_film_layout(pin: Option<&str>) -> Result<(), ReadError> {
    match pin {
        Some(LEGACY_FILM_LAYOUT_REVISION | TAGGED_FILM_LAYOUT_REVISION) => Ok(()),
        None => Err(ReadError::Context {
            code: "AES_COMPAT_CONTEXT_REQUIRED",
            detail: "An explicit Film layout revision is required",
        }),
        Some(_) => Err(ReadError::Context {
            code: "AES_COMPAT_UNSUPPORTED_CONTRACT",
            detail: "The route names an unsupported Film layout revision",
        }),
    }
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

fn descriptor_fields(descriptor: &DatatypeDescriptor) -> Map<String, Value> {
    let generics = descriptor
        .generics
        .iter()
        .map(|arg| match arg {
            GenericArgument::Datatype(nested) => Value::Object(descriptor_fields(nested)),
            GenericArgument::NumberLiteral(value) => {
                json!({"kind": "NumberLiteral", "value": value})
            }
        })
        .collect();
    let clarifiers = descriptor
        .clarifiers
        .iter()
        .map(|value| {
            json!({
                "kind": match value.kind {
                    ClarifierKind::StringLiteral => "StringLiteral",
                    ClarifierKind::NumberLiteral => "NumberLiteral",
                },
                "value": value.value,
            })
        })
        .collect();
    Map::from_iter([
        ("datatype".to_owned(), json!(descriptor.datatype)),
        ("generics".to_owned(), Value::Array(generics)),
        ("clarifiers".to_owned(), Value::Array(clarifiers)),
    ])
}

fn record_json(record: &TelexRecord) -> Value {
    let mut fields: Map<String, Value> = record
        .fields()
        .iter()
        .map(|(key, value)| (key.clone(), json!(value)))
        .collect();
    if let Some(descriptor) = record.datatype() {
        fields.extend(descriptor_fields(descriptor));
    }
    Value::Object(fields)
}

fn fixture_records(fixture: &Value) -> Result<Vec<TelexRecord>, Box<dyn Error>> {
    let rows = fixture["records"]
        .as_array()
        .ok_or("Expected records array")?;
    let mut records = Vec::with_capacity(rows.len());
    for row in rows {
        // The logical CTS controls in this subset contain textual fields.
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
        records.push(TelexRecord::new(fields));
    }
    Ok(records)
}

fn fixture_stream(fixture: &Value) -> Result<FilmStream, Box<dyn Error>> {
    let stream = fixture.get("stream").ok_or("Missing stream")?;
    let profile_explicit = stream["profile_explicit"]
        .as_bool()
        .ok_or("profile_explicit must be a boolean")?;
    let projection_explicit = stream["projection_explicit"]
        .as_bool()
        .ok_or("projection_explicit must be a boolean")?;
    let profile = text(stream, "profile")?;
    let projection = optional_str(stream, "projection")?;
    if (!profile_explicit && profile != COMPLETE_AES_PROFILE)
        || (profile_explicit && profile.is_empty())
    {
        return Err("Inconsistent stream profile declaration".into());
    }
    if !matches!(
        (projection_explicit, projection),
        (false, None) | (true, Some(_))
    ) || projection_explicit && projection == Some("")
    {
        return Err("Inconsistent stream projection declaration".into());
    }
    Ok(FilmStream {
        profile: profile.to_owned(),
        profile_explicit,
        projection: projection.map(str::to_owned),
        projection_explicit,
        records: fixture_records(stream)?,
    })
}

fn stream_json(
    records: &[TelexRecord],
    profile: &str,
    profile_explicit: bool,
    projection: Option<&str>,
    projection_explicit: bool,
) -> Value {
    let records: Vec<_> = records.iter().map(record_json).collect();
    json!({
        "profile": profile, "profile_explicit": profile_explicit,
        "projection": projection, "projection_explicit": projection_explicit,
        "records": records,
    })
}

fn report(result: Result<Value, ReadError>) -> Value {
    match result {
        Ok(result) => json!({"ok": true, "errors": [], "warnings": [], "result": result}),
        Err(error) => json!({
            "ok": false, "errors": [{"code": error.code(), "path": null, "span": null, "phase": null}],
            "warnings": [], "result": {"stage": error.stage()},
        }),
    }
}

fn report_source(result: Result<Value, HeaderCutoverSourceError>) -> Value {
    match result {
        Ok(result) => json!({"ok": true, "errors": [], "warnings": [], "result": result}),
        Err(error) => json!({
            "ok": false,
            "errors": [{"code": error.code, "path": null, "span": null, "phase": null}],
            "warnings": [],
            "result": {"stage": error.stage},
        }),
    }
}

fn bounded_response(response: &Value) -> Result<Vec<u8>, serde_json::Error> {
    let encoded = serde_json::to_vec(response)?;
    if encoded.len() <= ENVELOPE_LIMIT as usize {
        return Ok(encoded);
    }
    serde_json::to_vec(&json!({
        "ok": false,
        "errors": [{"code": "CTS_RESPONSE_LIMIT_EXCEEDED", "path": null,
            "span": null, "phase": null}],
        "warnings": [],
        "result": {"stage": "adapter"},
    }))
}

fn report_staged(
    result: Result<header_cutover::StagedTelex, header_cutover::StagedWriteError>,
) -> Value {
    match result {
        Ok(released) => json!({"ok": true, "errors": [], "warnings": [], "result": {
            "released_bytes": released.released_bytes, "discard_staging": false,
        }}),
        Err(error) => json!({
            "ok": false,
            "errors": [{"code": error.code(), "path": null, "span": null, "phase": null}],
            "warnings": [],
            "result": {"stage": error.stage(), "released_bytes": error.released_bytes(),
                "discard_staging": error.discard_staging()},
        }),
    }
}

fn run(request: &Value) -> Result<Value, Box<dyn Error>> {
    if text(request, "lane")? != "aes-header-cutover" {
        return Err("Unsupported CTS lane".into());
    }
    let fixture = request.get("fixture").ok_or("Missing fixture")?;
    let aes_limits = TelexLimits::default();
    let film_limits = FilmLimits::default();
    let operation = text(fixture, "operation")?;
    if operation == "project-source" {
        if text(fixture, "provenance")? != "omit" {
            return Err("Source provenance outside this candidate".into());
        }
        return Ok(report_source(
            project_header_cutover_source(
                text(fixture, "source")?,
                &HeaderCutoverSourceContext {
                    core_revision: optional_str(fixture, "core_revision")?,
                    output_mapping_revision: optional_str(fixture, "mapping_revision")?,
                    profile: optional_str(fixture, "profile")?,
                    projection: optional_str(fixture, "projection")?,
                },
                &aes_limits,
            )
            .map(|projected| {
                json!({
                    "native_addresses": projected.native_addresses,
                    "records": projected.records.iter().map(record_json).collect::<Vec<_>>(),
                })
            }),
        ));
    }
    if operation == "release-staged-transcode" {
        if fixture["terminal_validation"] != true || fixture["provisional_output"] != true {
            return Err("Unsupported staged output fixture mode".into());
        }
        let pin = optional_str(fixture, "mapping_revision")?;
        let context = Context {
            input_mapping_revision: pin,
            route_mapping_revision: pin,
            require_document_projection: false,
        };
        if let Err(error) = preflight_mapping(&context) {
            return Ok(report(Err(error)));
        }
        return Ok(report_staged(header_cutover::write_telex_staged(
            &fixture_records(fixture)?,
            &context,
            Some(text(fixture, "profile")?),
            optional_str(fixture, "projection")?,
            &[],
            &aes_limits,
        )));
    }
    let outcome = match operation {
        "encode-carrier" => {
            let pin = optional_str(fixture, "mapping_revision")?;
            let context = Context {
                input_mapping_revision: pin,
                route_mapping_revision: pin,
                require_document_projection: false,
            };
            if let Err(error) = preflight_mapping(&context) {
                return Ok(report(Err(error)));
            }
            let carrier = text(fixture, "carrier")?;
            let layout = if carrier == "film_hex" {
                optional_str(fixture, "film_layout_revision")?
            } else {
                None
            };
            if carrier == "film_hex"
                && let Err(error) = preflight_film_layout(layout)
            {
                return Ok(report(Err(error)));
            }
            let stream = fixture_stream(fixture)?;
            match carrier {
                "telex" => header_cutover::write_telex(
                    &stream.records,
                    &context,
                    stream.profile_explicit.then_some(stream.profile.as_str()),
                    stream.projection.as_deref(),
                    &[],
                    &aes_limits,
                )
                .map(|wire| json!({"wire": wire})),
                "film_hex" => header_cutover::write_film(
                    &stream,
                    &context,
                    layout,
                    &[],
                    &film_limits,
                    &aes_limits,
                )
                .map(|wire| json!({"wire": wire.iter().map(|byte| format!("{byte:02x}")).collect::<String>()})),
                _ => return Err("Unsupported carrier selector".into()),
            }
        }
        "admit-carriers" | "decode-carrier" => {
            let (input_mapping_revision, route_mapping_revision) = if operation == "admit-carriers"
            {
                (
                    optional_str(fixture, "input_mapping_revision")?,
                    optional_str(fixture, "route_mapping_revision")?,
                )
            } else {
                let pin = optional_str(fixture, "mapping_revision")?;
                (pin, pin)
            };
            let context = Context {
                input_mapping_revision,
                route_mapping_revision,
                require_document_projection: false,
            };
            if let Err(error) = preflight_mapping(&context) {
                return Ok(report(Err(error)));
            }
            let carrier = text(fixture, "carrier")?;
            let layout = if carrier == "film_hex" {
                optional_str(fixture, "film_layout_revision")?
            } else {
                None
            };
            if carrier == "film_hex"
                && let Err(error) = preflight_film_layout(layout)
            {
                return Ok(report(Err(error)));
            }
            let wire = text(fixture, "wire")?;
            match carrier {
                "telex" => header_cutover::read_telex(wire, &context, &[], &aes_limits).map(|read| {
                    let mut result = json!({"stream": stream_json(
                        &read.stream.records, &read.stream.profile, read.stream.profile_explicit,
                        read.stream.projection.as_deref(), read.stream.projection_explicit,
                    )});
                    if operation == "admit-carriers" {
                        result["native_addresses"] = json!(read.native_addresses);
                    }
                    result
                }),
                "film_hex" => header_cutover::read_film(
                    &film_bytes(wire)?, &context, layout, &[], &film_limits, &aes_limits,
                ).map(|read| {
                    let mut result = json!({"stream": stream_json(
                        &read.stream.records, &read.stream.profile, read.stream.profile_explicit,
                        read.stream.projection.as_deref(), read.stream.projection_explicit,
                    )});
                    if operation == "admit-carriers" {
                        result["native_addresses"] = json!(read.native_addresses);
                    }
                    result
                }),
                _ => return Err("Unsupported carrier selector".into()),
            }
        }
        "decode-film-layout" => {
            let layout = optional_str(fixture, "film_layout_revision")?;
            if let Err(error) = preflight_film_layout(layout) {
                return Ok(report(Err(error)));
            }
            let bytes = film_bytes(text(fixture, "wire")?)?;
            header_cutover::inspect_film_layout(&bytes, layout, &film_limits, &aes_limits).map(
                |view| {
                    let records: Vec<_> = view
                        .records
                        .iter()
                        .map(aes_cutover::film::FilmRecordView::to_owned)
                        .collect();
                    json!({"stream": stream_json(&records, view.profile, view.profile_explicit,
                    view.projection, view.projection_explicit)})
                },
            )
        }
        "validate-records" => {
            let pin = optional_str(fixture, "mapping_revision")?;
            let context = Context {
                input_mapping_revision: pin,
                route_mapping_revision: pin,
                require_document_projection: false,
            };
            if let Err(error) = preflight_mapping(&context) {
                return Ok(report(Err(error)));
            }
            if optional_str(fixture, "node_layout_revision")?
                .is_some_and(|pin| pin != TAGGED_FILM_LAYOUT_REVISION)
            {
                return Ok(report(Err(ReadError::Context {
                    code: "AES_COMPAT_UNSUPPORTED_CONTRACT",
                    detail: "Unsupported logical node layout",
                })));
            }
            let records = fixture_records(fixture)?;
            header_cutover::validate_records(
                &records,
                &context,
                text(fixture, "profile")?,
                optional_str(fixture, "projection")?,
                &[],
                &aes_limits,
            )
            .map(|()| json!({}))
        }
        "reproject-records" => {
            let context = ReprojectionContext {
                source_mapping_revision: optional_str(fixture, "source_mapping_revision")?,
                target_mapping_revision: optional_str(fixture, "target_mapping_revision")?,
            };
            if let Err(error) = preflight_reprojection(&context) {
                return Ok(report(Err(error)));
            }
            let layout = optional_str(fixture, "film_layout_revision")?;
            if layout.is_some_and(|pin| pin != TAGGED_FILM_LAYOUT_REVISION) {
                return Ok(report(Err(ReadError::Context {
                    code: "AES_COMPAT_UNSUPPORTED_CONTRACT",
                    detail: "Unsupported logical node layout",
                })));
            }
            let records = fixture_records(fixture)?;
            header_cutover::reproject_records(
                &records,
                &context,
                text(fixture, "profile")?,
                optional_str(fixture, "projection")?,
                &[],
                &aes_limits,
            )
            .map(|records| json!({"records": records.iter().map(record_json).collect::<Vec<_>>() }))
        }
        "verify-migration-evidence" => {
            let source_pin = optional_str(fixture, "source_mapping_revision")?;
            let context = ReprojectionContext {
                source_mapping_revision: source_pin,
                target_mapping_revision: optional_str(fixture, "target_mapping_revision")?,
            };
            if let Err(error) = preflight_reprojection(&context) {
                return Ok(report(Err(error)));
            }
            let carriers = fixture.get("carriers").ok_or("Missing carriers")?;
            let telex = text(carriers, "telex")?;
            let film = film_bytes(text(carriers, "film_hex")?)?;
            let mut hash = Sha256::new();
            hash.update(telex.as_bytes());
            hash.update(&film);
            let claim_id = format!(
                "sha256:{}",
                hash.finalize()
                    .iter()
                    .map(|byte| format!("{byte:02x}"))
                    .collect::<String>()
            );
            let evidence = MigrationEvidence {
                claim_id: &claim_id,
                mapping_binding: Some(carriers),
            };
            header_cutover::admit_migration_evidence(
                &evidence,
                &context,
                |binding| {
                    Ok::<_, ()>(
                        (std::ptr::eq(binding, carriers)
                            && fixture["mapping_binding_authenticated"] == true)
                            .then(|| VerifiedMappingBinding {
                                mapping_revision: source_pin.unwrap_or_default().to_owned(),
                                claim_id: claim_id.clone(),
                            }),
                    )
                },
                |id| Ok::<_, ()>(fixture["digest_matches"] == true && id == claim_id),
            )
            .map(|()| json!({}))
        }
        _ => return Err(format!("Operation outside the reader scope: {operation}").into()),
    };
    Ok(report(outcome))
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
    io::stdout()
        .lock()
        .write_all(&bounded_response(&response)?)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn expect_context_rejection(fixture: Value, code: &str) {
        let response = run(&json!({"lane": "aes-header-cutover", "fixture": fixture}))
            .expect("invalid context must produce a CTS response");
        assert_eq!(response["ok"], false);
        assert_eq!(response["errors"][0]["code"], code);
        assert_eq!(response["result"]["stage"], "context");
    }

    #[test]
    fn invalid_pins_precede_malformed_carrier_or_record_inputs() {
        let revised = REVISED_HEADER_MAPPING_REVISION;
        let legacy = LEGACY_HEADER_MAPPING_REVISION;
        expect_context_rejection(
            json!({"operation": "admit-carriers", "carrier": "film_hex", "wire": "zz",
                "input_mapping_revision": null, "route_mapping_revision": revised,
                "film_layout_revision": TAGGED_FILM_LAYOUT_REVISION}),
            "AES_COMPAT_CONTEXT_REQUIRED",
        );
        expect_context_rejection(
            json!({"operation": "admit-carriers", "carrier": "film_hex", "wire": "zz",
                "input_mapping_revision": legacy, "route_mapping_revision": revised,
                "film_layout_revision": TAGGED_FILM_LAYOUT_REVISION}),
            "AES_COMPAT_MAPPING_MISMATCH",
        );
        expect_context_rejection(
            json!({"operation": "admit-carriers", "carrier": "film_hex", "wire": "zz",
                "input_mapping_revision": null, "route_mapping_revision": revised,
                "film_layout_revision": 42}),
            "AES_COMPAT_CONTEXT_REQUIRED",
        );
        expect_context_rejection(
            json!({"operation": "verify-migration-evidence", "source_mapping_revision": null,
                "target_mapping_revision": revised,
                "carriers": {"telex": "x", "film_hex": "zz"},
                "mapping_binding_authenticated": false, "digest_matches": true}),
            "AES_COMPAT_CONTEXT_REQUIRED",
        );
        expect_context_rejection(
            json!({"operation": "decode-film-layout", "film_layout_revision": null,
                "wire": "zz"}),
            "AES_COMPAT_CONTEXT_REQUIRED",
        );
        expect_context_rejection(
            json!({"operation": "validate-records", "mapping_revision": null,
                "records": [42], "profile": "aes.complete.v1", "projection": null}),
            "AES_COMPAT_CONTEXT_REQUIRED",
        );
        expect_context_rejection(
            json!({"operation": "reproject-records", "source_mapping_revision": null,
                "target_mapping_revision": revised, "records": [42],
                "profile": "aes.complete.v1", "projection": null}),
            "AES_COMPAT_CONTEXT_REQUIRED",
        );
        expect_context_rejection(
            json!({"operation": "release-staged-transcode", "mapping_revision": null,
                "records": [42], "profile": "aes.complete.v1", "projection": null,
                "terminal_validation": true, "provisional_output": true}),
            "AES_COMPAT_CONTEXT_REQUIRED",
        );
    }

    #[test]
    fn large_valid_admission_has_a_bounded_protocol_response() {
        let records = (0..530)
            .map(|index| {
                TelexRecord::new(vec![
                    ("path".to_owned(), format!("$.x{index}")),
                    ("kind".to_owned(), "NumberLiteral".to_owned()),
                    ("value".to_owned(), "1".to_owned()),
                ])
            })
            .collect::<Vec<_>>();
        let context = Context {
            input_mapping_revision: Some(REVISED_HEADER_MAPPING_REVISION),
            route_mapping_revision: Some(REVISED_HEADER_MAPPING_REVISION),
            require_document_projection: false,
        };
        let wire = header_cutover::write_telex(
            &records,
            &context,
            None,
            None,
            &[],
            &TelexLimits::default(),
        )
        .expect("valid control stream");
        let request = json!({"lane": "aes-header-cutover", "fixture": {
            "operation": "admit-carriers", "carrier": "telex", "wire": wire,
            "input_mapping_revision": REVISED_HEADER_MAPPING_REVISION,
            "route_mapping_revision": REVISED_HEADER_MAPPING_REVISION,
        }});
        assert!(serde_json::to_vec(&request).unwrap().len() < ENVELOPE_LIMIT as usize);
        let unbounded = run(&request).expect("valid carrier admission");
        assert!(serde_json::to_vec(&unbounded).unwrap().len() > ENVELOPE_LIMIT as usize);
        let encoded = bounded_response(&unbounded).expect("bounded CTS response");
        assert!(encoded.len() <= ENVELOPE_LIMIT as usize);
        let response: Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(response["ok"], false);
        assert_eq!(response["errors"][0]["code"], "CTS_RESPONSE_LIMIT_EXCEEDED");
        assert_eq!(response["result"]["stage"], "adapter");
    }

    #[test]
    fn encode_carrier_stream_flags_cannot_change_effective_metadata() {
        let mut fixture = json!({"stream": {
            "profile": COMPLETE_AES_PROFILE,
            "profile_explicit": false,
            "projection": null,
            "projection_explicit": false,
            "records": [{"path": "$.x", "kind": "ObjectNode"}],
        }});
        assert!(fixture_stream(&fixture).is_ok());
        fixture["stream"]["profile"] = json!("aes.partial.v1");
        assert!(fixture_stream(&fixture).is_err());
        fixture["stream"]["profile"] = json!(COMPLETE_AES_PROFILE);
        fixture["stream"]["projection"] = json!("aeon.document.v1");
        assert!(fixture_stream(&fixture).is_err());
        fixture["stream"]["projection_explicit"] = json!(true);
        assert!(fixture_stream(&fixture).is_ok());
    }
}
