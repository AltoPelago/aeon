//! Opt-in AEON source projection under the pinned AES v1 header cutover.
//! The existing source exporters keep their historical mapping.

use std::{collections::BTreeMap, error::Error, fmt};

use aes_cutover::{
    AEON_DOCUMENT_PROJECTION, AesCanonicalPath, COMPLETE_AES_PROFILE, ClarifierKind,
    DatatypeClarifier, DatatypeDescriptor, GenericArgument, TelexLimits, TelexRecord,
    header_cutover::{
        self, CANONICAL_HEADER_MAPPING_REVISION, Context, LEGACY_HEADER_MAPPING_REVISION,
        REVISED_HEADER_MAPPING_REVISION, ReadError,
    },
};

use aeon_core::{
    AssignmentEvent, AttributeValue, CompileOptions, ExportTelexOptions, HeaderFields, SourcePlane,
    Value, legacy::compile, project_telex_records_legacy,
};
use aes_telex as legacy_aes;

/// Maximum source size admitted by this experimental bridge, independent of
/// the caller's AES limit. The CTS adapter has the same envelope allowance.
pub const MAX_SOURCE_BYTES: usize = 32_768;

fn lift_descriptor(value: &legacy_aes::DatatypeDescriptor) -> DatatypeDescriptor {
    DatatypeDescriptor {
        datatype: value.datatype.clone(),
        generics: value
            .generics
            .iter()
            .map(|argument| match argument {
                legacy_aes::GenericArgument::Datatype(nested) => {
                    GenericArgument::Datatype(lift_descriptor(nested))
                }
                legacy_aes::GenericArgument::NumberLiteral(number) => {
                    GenericArgument::NumberLiteral(number.clone())
                }
            })
            .collect(),
        clarifiers: value
            .clarifiers
            .iter()
            .map(|clarifier| DatatypeClarifier {
                kind: match clarifier.kind {
                    legacy_aes::ClarifierKind::StringLiteral => ClarifierKind::StringLiteral,
                    legacy_aes::ClarifierKind::NumberLiteral => ClarifierKind::NumberLiteral,
                },
                value: clarifier.value.clone(),
            })
            .collect(),
    }
}

fn lift_record(record: &legacy_aes::TelexRecord) -> TelexRecord {
    let fields = record.fields().to_vec();
    match record.datatype() {
        Some(datatype) => TelexRecord::with_datatype(fields, lift_descriptor(datatype)),
        None => TelexRecord::new(fields),
    }
}

/// Count the records the released adapter would contribute beyond Core's body
/// event count, stopping as soon as the caller's allowance is exceeded. Core's
/// compile count omits the retained header tree and nested attribute records.
fn projection_exceeds_event_limit(
    events: &[AssignmentEvent],
    header: Option<&HeaderFields>,
    limit: usize,
) -> bool {
    enum Pending<'a> {
        Value(&'a Value, Option<&'a BTreeMap<String, AttributeValue>>),
        Anonymous(&'a Value),
        Children(&'a Value),
        Attribute(&'a AttributeValue),
    }

    fn unwrapped(mut value: &Value) -> &Value {
        while let Value::TypedValue { value: inner, .. } = value {
            value = inner;
        }
        value
    }

    let body_count = events
        .iter()
        .filter(|event| event.source_plane == SourcePlane::Body)
        .count();
    if body_count > limit {
        return true;
    }
    let remaining = limit - body_count;
    let immediate = events
        .iter()
        .filter(|event| event.source_plane == SourcePlane::Body)
        .fold(
            header.map_or(0, |header| header.fields.len()),
            |count, event| {
                let node_attributes = match unwrapped(&event.value) {
                    Value::NodeLiteral { attributes, .. } => {
                        attributes.iter().map(BTreeMap::len).sum::<usize>()
                    }
                    _ => 0,
                };
                count
                    .saturating_add(event.annotations.len())
                    .saturating_add(node_attributes)
            },
        );
    if immediate > remaining {
        return true;
    }
    let mut pending = Vec::with_capacity(immediate);
    if let Some(header) = header {
        pending.extend(
            header
                .fields
                .values()
                .map(|value| Pending::Value(value, None)),
        );
    }
    for event in events
        .iter()
        .filter(|event| event.source_plane == SourcePlane::Body)
    {
        pending.extend(event.annotations.values().map(Pending::Attribute));
        if let Value::NodeLiteral { attributes, .. } = unwrapped(&event.value) {
            for block in attributes {
                pending.extend(block.values().map(Pending::Attribute));
            }
        }
    }
    let mut count = body_count;
    while let Some(next) = pending.pop() {
        match next {
            Pending::Value(raw, attributes) => {
                count += 1;
                if count > limit {
                    return true;
                }
                pending.push(Pending::Children(unwrapped(raw)));
                if let Some(attributes) = attributes {
                    if attributes.len() > limit - count {
                        return true;
                    }
                    pending.extend(attributes.values().map(Pending::Attribute));
                }
            }
            Pending::Anonymous(raw) => match raw {
                Value::TypedValue {
                    value, attributes, ..
                } => {
                    pending.push(Pending::Value(value, Some(attributes)));
                }
                _ => pending.push(Pending::Value(raw, None)),
            },
            Pending::Children(value) => {
                match value {
                    Value::ObjectNode { bindings } => {
                        if bindings.len() > limit - count {
                            return true;
                        }
                        pending.extend(bindings.iter().map(|binding| {
                            Pending::Value(&binding.value, Some(&binding.attributes))
                        }));
                    }
                    Value::ListNode { items } | Value::TupleLiteral { items } => {
                        if items.len() > limit - count {
                            return true;
                        }
                        pending.extend(items.iter().map(Pending::Anonymous));
                    }
                    Value::NodeLiteral {
                        attributes,
                        children,
                        ..
                    } => {
                        let minimum = attributes
                            .iter()
                            .map(BTreeMap::len)
                            .sum::<usize>()
                            .saturating_add(children.len());
                        if minimum > limit - count {
                            return true;
                        }
                        for block in attributes {
                            pending.extend(block.values().map(Pending::Attribute));
                        }
                        pending.extend(children.iter().map(Pending::Anonymous));
                    }
                    _ => {}
                }
            }
            Pending::Attribute(entry) => {
                count += 1;
                if count > limit {
                    return true;
                }
                if entry.nested_attrs.len() > limit - count {
                    return true;
                }
                pending.extend(entry.nested_attrs.values().map(Pending::Attribute));
                if let Some(value) = &entry.value {
                    pending.push(Pending::Children(unwrapped(value)));
                } else {
                    if entry.object_members.len() > limit - count {
                        return true;
                    }
                    pending.extend(entry.object_members.values().map(Pending::Attribute));
                }
            }
        }
    }
    false
}

/// Trusted native Core and output AES revisions, plus the required projection context.
#[derive(Debug, Clone, Copy)]
pub struct HeaderCutoverSourceContext<'a> {
    pub core_revision: Option<&'a str>,
    pub output_mapping_revision: Option<&'a str>,
    pub profile: Option<&'a str>,
    pub projection: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeaderCutoverSourceResult {
    pub records: Vec<TelexRecord>,
    pub native_addresses: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeaderCutoverSourceError {
    pub code: String,
    pub stage: &'static str,
    pub detail: String,
}

impl HeaderCutoverSourceError {
    fn new(code: impl Into<String>, stage: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            stage,
            detail: detail.into(),
        }
    }
}

impl fmt::Display for HeaderCutoverSourceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.detail)
    }
}

impl Error for HeaderCutoverSourceError {}

impl From<ReadError> for HeaderCutoverSourceError {
    fn from(error: ReadError) -> Self {
        Self::new(error.code(), error.stage(), error.to_string())
    }
}

fn select_mapping<'a>(
    context: &HeaderCutoverSourceContext<'a>,
) -> Result<&'a str, HeaderCutoverSourceError> {
    let (Some(core), Some(output)) = (context.core_revision, context.output_mapping_revision)
    else {
        return Err(HeaderCutoverSourceError::new(
            "AES_COMPAT_CONTEXT_REQUIRED",
            "context",
            "Core and output mapping revisions are required",
        ));
    };
    if core != REVISED_HEADER_MAPPING_REVISION
        || !matches!(
            output,
            LEGACY_HEADER_MAPPING_REVISION
                | REVISED_HEADER_MAPPING_REVISION
                | CANONICAL_HEADER_MAPPING_REVISION
        )
    {
        return Err(HeaderCutoverSourceError::new(
            "AES_COMPAT_UNSUPPORTED_CONTRACT",
            "context",
            "Unsupported Core or output mapping revision",
        ));
    }
    Ok(output)
}

/// Decode the first synthetic member emitted by the legacy source projector.
/// The source projector is trusted to produce a canonical quoted first member;
/// validate that shape again before using it as a conversion boundary.
fn legacy_header_parts(header: &str) -> Result<(String, &str), HeaderCutoverSourceError> {
    let rest = header.strip_prefix("$.[").ok_or_else(|| {
        HeaderCutoverSourceError::new(
            "AES_COMPAT_HEADER_PATH_MISSING",
            "aes",
            "Legacy header has no synthetic first member",
        )
    })?;
    let mut decoded = serde_json::Deserializer::from_str(rest).into_iter::<String>();
    let member = decoded
        .next()
        .transpose()
        .map_err(|_| {
            HeaderCutoverSourceError::new(
                "AES_COMPAT_HEADER_PATH_MISSING",
                "aes",
                "Invalid quoted synthetic header member",
            )
        })?
        .ok_or_else(|| {
            HeaderCutoverSourceError::new(
                "AES_COMPAT_HEADER_PATH_MISSING",
                "aes",
                "Missing quoted synthetic header member",
            )
        })?;
    let suffix = rest
        .get(decoded.byte_offset()..)
        .and_then(|tail| tail.strip_prefix(']'))
        .ok_or_else(|| {
            HeaderCutoverSourceError::new(
                "AES_COMPAT_HEADER_PATH_MISSING",
                "aes",
                "Invalid synthetic header member boundary",
            )
        })?;
    let member = member.strip_prefix("aeon:").ok_or_else(|| {
        HeaderCutoverSourceError::new(
            "AES_COMPAT_HEADER_PATH_MISSING",
            "aes",
            "Legacy header lacks synthetic aeon: prefix",
        )
    })?;
    Ok((member.to_owned(), suffix))
}

fn revised_header(member: &str, suffix: &str) -> Result<String, HeaderCutoverSourceError> {
    let mut path = AesCanonicalPath::root();
    path.push_member(member).map_err(|detail| {
        HeaderCutoverSourceError::new("AES_INVALID_HEADER_PATH", "aes", detail)
    })?;
    let rendered = format!("{}{suffix}", path.as_str());
    AesCanonicalPath::parse(rendered.clone()).map_err(|detail| {
        HeaderCutoverSourceError::new("AES_INVALID_HEADER_PATH", "aes", detail)
    })?;
    Ok(rendered)
}

/// Compile one AEON source and project complete records under explicit pins.
/// Provenance is omitted. This does not change the existing default exporter.
/// Encode Telex or Film with the matching pinned AES cutover writer afterward.
pub fn project_header_cutover_source(
    source: &str,
    context: &HeaderCutoverSourceContext<'_>,
    limits: &TelexLimits,
) -> Result<HeaderCutoverSourceResult, HeaderCutoverSourceError> {
    let output_mapping = select_mapping(context)?;
    if context.profile != Some(COMPLETE_AES_PROFILE) {
        return Err(HeaderCutoverSourceError::new(
            "AES_COMPAT_UNSUPPORTED_CONTRACT",
            "context",
            "Complete AES profile is required",
        ));
    }
    if context.projection != Some(AEON_DOCUMENT_PROJECTION) {
        return Err(HeaderCutoverSourceError::new(
            "AES_HEADER_REQUIRES_PROJECTION",
            "context",
            "AEON document projection is required",
        ));
    }
    let source_limit = limits.max_input_bytes.min(MAX_SOURCE_BYTES);
    if source.len() > source_limit {
        return Err(HeaderCutoverSourceError::new(
            "AES_LIMIT_EXCEEDED",
            "aes",
            "AEON source exceeds max_input_bytes",
        ));
    }
    let compiled = compile(
        source,
        CompileOptions {
            max_input_bytes: Some(source_limit),
            max_events: Some(limits.max_events),
            include_header: true,
            include_event_annotations: true,
            ..CompileOptions::default()
        },
    );
    if let Some(error) = compiled.errors.first() {
        let code = if error.code == "EVENT_COUNT_EXCEEDED" {
            "AES_LIMIT_EXCEEDED"
        } else {
            error.code.as_str()
        };
        return Err(HeaderCutoverSourceError::new(code, "aes", &error.message));
    }
    if projection_exceeds_event_limit(
        &compiled.events,
        compiled.header.as_ref(),
        limits.max_events,
    ) {
        return Err(HeaderCutoverSourceError::new(
            "AES_LIMIT_EXCEEDED",
            "aes",
            "Source exceeds max_events before projection",
        ));
    }
    let legacy = project_telex_records_legacy(
        &compiled.events,
        &ExportTelexOptions {
            include_headers: true,
            header: compiled.header,
            limits: legacy_aes::TelexLimits::default(),
            ..ExportTelexOptions::default()
        },
    )
    .map_err(|error| HeaderCutoverSourceError::new(error.code, "aes", error.detail))?;
    if legacy.len() > limits.max_events {
        return Err(HeaderCutoverSourceError::new(
            "AES_LIMIT_EXCEEDED",
            "aes",
            "Projected source exceeds max_events",
        ));
    }
    let mut records = Vec::with_capacity(legacy.len());
    let mut native_addresses = Vec::with_capacity(legacy.len());
    for legacy_record in legacy {
        let record = lift_record(&legacy_record);
        if let Some(header) = record.get("header") {
            let (member, suffix) = legacy_header_parts(header)?;
            if output_mapping == LEGACY_HEADER_MAPPING_REVISION && member.is_empty() {
                return Err(HeaderCutoverSourceError::new(
                    "AES_COMPAT_UNREPRESENTABLE",
                    "aes",
                    "Empty first header member is unrepresentable in the legacy mapping",
                ));
            }
            let revised = revised_header(&member, suffix)?;
            native_addresses.push(format!("$.<\"aeon\">{}", &revised[1..]));
            if output_mapping != LEGACY_HEADER_MAPPING_REVISION {
                let root_node = suffix.is_empty() && record.get("kind") == Some("NodeLiteral");
                let mut fields = record.fields().to_vec();
                for (key, value) in &mut fields {
                    if key == "header" {
                        *value = revised.clone();
                    } else if root_node && key == "tag" {
                        *value = member.clone();
                    }
                }
                records.push(match record.datatype() {
                    Some(datatype) => TelexRecord::with_datatype(fields, datatype.clone()),
                    None => TelexRecord::new(fields),
                });
            } else {
                records.push(record);
            }
        } else if let Some(path) = record.get("path") {
            native_addresses.push(path.to_owned());
            records.push(record);
        } else {
            return Err(HeaderCutoverSourceError::new(
                "AES_COMPAT_ADDRESS_INVALID",
                "aes",
                "Projected record lacks path or header",
            ));
        }
    }
    header_cutover::validate_records(
        &records,
        &Context {
            input_mapping_revision: Some(output_mapping),
            route_mapping_revision: Some(output_mapping),
            require_document_projection: true,
        },
        COMPLETE_AES_PROFILE,
        Some(AEON_DOCUMENT_PROJECTION),
        &[],
        limits,
    )?;
    Ok(HeaderCutoverSourceResult {
        records,
        native_addresses,
    })
}
