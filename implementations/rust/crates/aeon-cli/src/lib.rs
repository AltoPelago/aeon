//! JSON rendering for the opt-in header/prose inspection interface.
use aeon_core::{
    BehaviorMode, Diagnostic, SourcePlane, Span,
    header_prose::{Failure, Inspection, Record},
};
use aes_telex::{ClarifierKind, DatatypeDescriptor, GenericArgument};
use serde_json::{Value, json};

fn span(s: Span) -> [usize; 2] {
    [s.start.offset, s.end.offset]
}

pub fn diagnostic(stage: &str, d: &Diagnostic) -> Value {
    json!({"code":d.code,"stage":stage,"path":d.path,"span":d.span.map(span)})
}

pub fn failure(f: &Failure) -> Value {
    diagnostic(f.stage, &f.diagnostic)
}

fn mode(m: BehaviorMode) -> &'static str {
    match m {
        BehaviorMode::Transport => "transport",
        BehaviorMode::Custom => "custom",
        BehaviorMode::Strict => "strict",
    }
}
pub fn generic_argument_json(argument: &GenericArgument) -> Value {
    match argument {
        GenericArgument::Datatype(datatype) => datatype_descriptor_json(datatype),
        GenericArgument::NumberLiteral(value) => {
            json!({"kind": "NumberLiteral", "value": value})
        }
    }
}

pub fn datatype_descriptor_json(datatype: &DatatypeDescriptor) -> Value {
    json!({
        "datatype": datatype.datatype,
        "generics": datatype.generics.iter().map(generic_argument_json).collect::<Vec<_>>(),
        "clarifiers": datatype.clarifiers.iter().map(|clarifier| json!({
            "kind": match clarifier.kind {
                ClarifierKind::StringLiteral => "StringLiteral",
                ClarifierKind::NumberLiteral => "NumberLiteral",
            },
            "value": clarifier.value,
        })).collect::<Vec<_>>(),
    })
}

fn descriptor(row: &mut Value, descriptor: &DatatypeDescriptor) {
    if let (Some(object), Value::Object(fields)) =
        (row.as_object_mut(), datatype_descriptor_json(descriptor))
    {
        object.extend(fields);
    }
}

pub fn record(event: &Record) -> Value {
    let mut row = json!({"kind":event.kind});
    row[if event.plane == SourcePlane::Header {
        "header"
    } else {
        "path"
    }] = json!(event.address);
    if let Some(value) = &event.value {
        row["value"] = json!(value);
    }
    if let Some(tag) = &event.tag {
        row["tag"] = json!(tag);
    }
    if let Some(identity) = &event.identity {
        row["identity"] = json!(identity);
    }
    if let Some(d) = &event.descriptor {
        descriptor(&mut row, d);
    }
    row
}

fn bindings(doc: &Inspection, only_spans: bool) -> Vec<Value> {
    doc.native_events()
        .into_iter()
        .filter_map(|event| {
            let location = doc.locations.get(&event.path)?;
            let mut row = json!({
                "path": event.path,
                "binding_span": span(location.binding),
                "literal_span": span(location.literal)
            });
            if !only_spans {
                row["kind"] = json!(event.kind);
                row["value"] = json!(event.value?);
                if let Some(datatype) = event.datatype {
                    let d = DatatypeDescriptor {
                        datatype,
                        generics: event.generics,
                        clarifiers: event.clarifiers,
                    };
                    descriptor(&mut row, &d);
                }
                if let Some(id) = event.identity {
                    row["identity"] = json!(id);
                }
            }
            Some(row)
        })
        .collect()
}

pub fn inspect(doc: &Inspection) -> Value {
    json!({"parse_ok":doc.error.is_none(),"format_id":doc.format_id,"header_present":doc.header_present,
        "declared_mode":doc.declared_mode.map(mode),"effective_mode":doc.effective_mode.map(mode),
        "mode_source":doc.mode_source,"version":doc.version,"version_support":doc.version_support,
        "claim":doc.claim,"claim_error":doc.claim_error.as_ref().map(failure),"bindings":bindings(doc,false)})
}
pub fn spans(doc: &Inspection) -> Value {
    json!({"wrapper_span":doc.wrapper_span.map(span),"bindings":bindings(doc,true)})
}
pub fn annotations(doc: &Inspection) -> Value {
    use aeon_annotations::AnnotationTarget;
    let records = aeon_annotations::extract_header_prose(doc)
        .into_iter()
        .map(|r| {
            let target = match r.target {
                AnnotationTarget::Path { path } => json!({"kind":"path","path":path}),
                AnnotationTarget::Unbound { reason } => json!({"kind":"unbound","reason":reason}),
            };
            json!({"kind":r.kind,"form":r.form,"raw":r.raw,"span":span(r.span),"target":target})
        })
        .collect::<Vec<_>>();
    json!(records)
}
pub fn projection(doc: &Inspection, headers: bool) -> Result<Value, &Failure> {
    if headers {
        Ok(json!(
            doc.project_document()?
                .iter()
                .map(record)
                .collect::<Vec<_>>()
        ))
    } else {
        Ok(json!(
            doc.project_body()?
                .into_iter()
                .map(|e| record(&Record::from_projection(SourcePlane::Body, e)))
                .collect::<Vec<_>>()
        ))
    }
}

fn read_descriptor(row: &Value) -> Option<DatatypeDescriptor> {
    let datatype = row.get("datatype")?.as_str()?.to_owned();
    let generics = row
        .get("generics")?
        .as_array()?
        .iter()
        .map(|child| {
            if child.as_object()?.len() != 3 {
                return None;
            }
            read_descriptor(child).map(GenericArgument::Datatype)
        })
        .collect::<Option<_>>()?;
    let clarifiers = row
        .get("clarifiers")?
        .as_array()?
        .iter()
        .map(|entry| {
            if entry.as_object()?.len() != 2 {
                return None;
            }
            Some(aes_telex::DatatypeClarifier {
                kind: match entry.get("kind")?.as_str()? {
                    "StringLiteral" => ClarifierKind::StringLiteral,
                    "NumberLiteral" => ClarifierKind::NumberLiteral,
                    _ => return None,
                },
                value: entry.get("value")?.as_str()?.into(),
            })
        })
        .collect::<Option<_>>()?;
    Some(DatatypeDescriptor {
        datatype,
        generics,
        clarifiers,
    })
}

/// Preserve absence and reject non-string payloads before crossing the
/// strongly typed portable record boundary.
#[allow(clippy::result_large_err)]
pub fn read_record(row: &Value) -> Result<Record, Diagnostic> {
    let (plane, address) = match (row.get("header"), row.get("path")) {
        (Some(_), Some(_)) => {
            return Err(Diagnostic::new(
                "AES_MULTIPLE_ADDRESSES",
                "Event has two addresses",
            ));
        }
        (None, None) => {
            return Err(Diagnostic::new(
                "AES_MISSING_ADDRESS",
                "Missing event address",
            ));
        }
        (Some(header), None) => (
            SourcePlane::Header,
            header.as_str().ok_or_else(|| {
                Diagnostic::new("AES_INVALID_HEADER_PATH", "Malformed header address")
            })?,
        ),
        (None, Some(path)) => (
            SourcePlane::Body,
            path.as_str()
                .ok_or_else(|| Diagnostic::new("AES_INVALID_PATH", "Malformed body address"))?,
        ),
    };
    let invalid = |code| Diagnostic::new(code, "Malformed event field").at_path(address);
    let optional_text = |key: &str| {
        row.get(key)
            .map(|value| {
                value
                    .as_str()
                    .map(String::from)
                    .ok_or_else(|| invalid("AES_INVALID_PAYLOAD"))
            })
            .transpose()
    };
    // This development adapter only receives provenance-free records. Never
    // claim a successful validation after silently discarding input fields.
    if row.as_object().is_some_and(|fields| {
        fields.keys().any(|key| {
            !matches!(
                key.as_str(),
                "path"
                    | "header"
                    | "kind"
                    | "value"
                    | "tag"
                    | "identity"
                    | "datatype"
                    | "generics"
                    | "clarifiers"
            )
        })
    }) {
        return Err(invalid("AES_INVALID_PAYLOAD"));
    }
    let components = ["datatype", "generics", "clarifiers"]
        .iter()
        .filter(|key| row.get(**key).is_some())
        .count();
    let descriptor = match components {
        0 => None,
        3 => Some(read_descriptor(row).ok_or_else(|| invalid("AES_INVALID_DATATYPE"))?),
        _ => return Err(invalid("AES_DATATYPE_COMPONENTS")),
    };
    Ok(Record {
        plane,
        address: address.into(),
        kind: row["kind"]
            .as_str()
            .ok_or_else(|| invalid("AES_MISSING_FIELD"))?
            .into(),
        tag: optional_text("tag").map_err(|_| {
            invalid(if row["kind"] == "NodeLiteral" {
                "AES_INVALID_TAG"
            } else {
                "AES_UNEXPECTED_TAG"
            })
        })?,
        identity: optional_text("identity")?,
        value: optional_text("value")?,
        descriptor,
    })
}
