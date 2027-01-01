use std::collections::{BTreeMap, HashMap, HashSet};
use std::error::Error;
use std::fmt;

use crate::TelexEdition;
use aes_telex::{
    AEON_DOCUMENT_PROJECTION, AesCanonicalPath, AesEventAddress, AesEventRecord, AesValueKind,
    DatatypeClarifier, DatatypeDescriptor, GenericArgument, TelexEncodeError, TelexLimits,
    TelexRecord, encode_aes_event_records_with_projection_and_limits,
    encode_telex_with_projection_and_limits, parse_datatype_descriptor,
};
use aes_telex::{COMPLETE_AES_PROFILE, film::FilmStream};
use sha2::{Digest, Sha256};

use crate::pathing::{format_path, format_reference_target};
use crate::{
    AssignmentEvent, AttributeValue, Binding, CanonicalPath, PathSegment, Span, Value,
    normalize_number_literal,
};

/// Encoding-neutral AES event shape used by the portable projection work.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortableAesEvent {
    pub path: String,
    pub kind: &'static str,
    pub tag: Option<String>,
    pub identity: Option<String>,
    pub datatype: Option<String>,
    pub generics: Vec<GenericArgument>,
    pub clarifiers: Vec<DatatypeClarifier>,
    pub value: Option<String>,
    pub span: Option<Span>,
}

struct ProjectedAesEvent {
    path: AesCanonicalPath,
    kind: &'static str,
    tag: Option<String>,
    identity: Option<String>,
    datatype: Option<String>,
    generics: Vec<GenericArgument>,
    clarifiers: Vec<DatatypeClarifier>,
    value: Option<String>,
    span: Option<Span>,
}

impl ProjectedAesEvent {
    fn into_portable(self) -> PortableAesEvent {
        PortableAesEvent {
            path: self.path.as_str().to_owned(),
            kind: self.kind,
            tag: self.tag,
            identity: self.identity,
            datatype: self.datatype,
            generics: self.generics,
            clarifiers: self.clarifiers,
            value: self.value,
            span: self.span,
        }
    }
}

pub const RUST_ASSIGNMENT_EVENTS_CONTRACT_V0: &str = "aeon.rust.assignment-events.v0";
pub const RUST_PORTABLE_AES_ADAPTER_V0: &str = "aeon.rust.assignment-events.v0-to-aes.events.v1";
pub const RUST_PORTABLE_AES_ADAPTER_VERSION_V1: &str = "1.0.0";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortableAesSourceError {
    pub code: &'static str,
    pub detail: String,
}

impl fmt::Display for PortableAesSourceError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.detail)
    }
}

impl Error for PortableAesSourceError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortableAesCompatibilityEvent {
    pub path: Option<String>,
    pub header: Option<String>,
    pub kind: &'static str,
    pub tag: Option<String>,
    pub identity: Option<String>,
    pub datatype: Option<String>,
    pub generics: Vec<GenericArgument>,
    pub clarifiers: Vec<DatatypeClarifier>,
    pub value: Option<String>,
    pub origin: Option<String>,
    pub span: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortableAesConversionChange {
    pub kind: &'static str,
    pub code: &'static str,
    pub field: &'static str,
    pub message: String,
    pub source_path: Option<String>,
    pub target_path: Option<String>,
    pub requires_authorization: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortableAesConversionReportV1 {
    pub source_contract: &'static str,
    pub target_contract: &'static str,
    pub adapter: &'static str,
    pub adapter_version: &'static str,
    pub profile: &'static str,
    pub projection: Option<&'static str>,
    pub semantic_lossless: bool,
    pub record_lossless: bool,
    pub provenance_lossless: bool,
    pub semantic_loss_authorized: bool,
    pub changes: Vec<PortableAesConversionChange>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PortableAesCompatibilityOptions {
    pub include_headers: bool,
    pub header: Option<crate::HeaderFields>,
    /// Exact, unnormalized UTF-8 source artifact used for optional provenance.
    pub source_bytes: Option<Vec<u8>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortableAesCompatibilityResultV1 {
    pub events: Vec<PortableAesCompatibilityEvent>,
    pub report: PortableAesConversionReportV1,
}

/// Run the named Rust legacy adapter and return a strict portable stream plus
/// its conversion report. Existing projection helpers retain their local span
/// behavior for same-process callers.
pub fn adapt_rust_assignment_events_to_portable_aes(
    events: &[AssignmentEvent],
    options: &PortableAesCompatibilityOptions,
) -> Result<PortableAesCompatibilityResultV1, PortableAesSourceError> {
    adapt_rust_assignment_events_to_portable_aes_with_mapping(
        events,
        options,
        HeaderTelexMapping::Legacy,
        &TelexLimits::default(),
    )
}

/// Project the complete document under the revised v1 header mapping. The
/// named compatibility adapter above keeps its historical mapping for callers
/// that explicitly request it.
pub fn project_revised_document_events(
    events: &[AssignmentEvent],
    options: &PortableAesCompatibilityOptions,
) -> Result<Vec<PortableAesCompatibilityEvent>, PortableAesSourceError> {
    adapt_rust_assignment_events_to_portable_aes_with_mapping(
        events,
        options,
        HeaderTelexMapping::Revised,
        &TelexLimits::default(),
    )
    .map(|result| result.events)
}

#[derive(Clone, Copy)]
enum HeaderTelexMapping {
    Legacy,
    Revised,
}

fn adapt_rust_assignment_events_to_portable_aes_with_mapping(
    events: &[AssignmentEvent],
    options: &PortableAesCompatibilityOptions,
    mapping: HeaderTelexMapping,
    limits: &TelexLimits,
) -> Result<PortableAesCompatibilityResultV1, PortableAesSourceError> {
    let source_context = options
        .source_bytes
        .as_deref()
        .map(create_source_context)
        .transpose()?;
    let is_header =
        |event: &AssignmentEvent| is_legacy_header_event(event, options.header.as_ref());
    let has_legacy_header_source = events.iter().any(is_header);
    let body = events
        .iter()
        .filter(|event| !is_header(event))
        .cloned()
        .collect::<Vec<_>>();
    let headers = if options.include_headers {
        events
            .iter()
            .filter(|event| is_header(event))
            .cloned()
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    let mut projected_headers = match mapping {
        HeaderTelexMapping::Legacy => project_portable_events(&headers),
        HeaderTelexMapping::Revised => project_inspected_events(&headers, true, limits),
    };
    if options.include_headers
        && let Some(header) = options.header.as_ref()
        && !has_complete_header(&headers, header, mapping)
    {
        // Expanded legacy events may contain only inline descendants of a
        // structured header value. The retained header model establishes the
        // complete ordered plane; matching legacy records overlay it to keep
        // their richer local metadata.
        projected_headers = merge_header_projections(
            project_header_fields(header, mapping, limits),
            projected_headers,
        );
    }
    let mut projected = projected_headers
        .into_iter()
        .map(|event| compatibility_event(event, true, source_context.as_ref()))
        .collect::<Result<Vec<_>, _>>()?;
    projected.extend(
        project_inspected_events(&body, false, limits)
            .into_iter()
            .map(|event| compatibility_event(event, false, source_context.as_ref()))
            .collect::<Result<Vec<_>, _>>()?,
    );
    let mut changes = compatibility_changes(
        events,
        &projected,
        options.include_headers,
        source_context.is_some(),
        options.header.as_ref(),
    );
    if options.header.is_some() && headers.is_empty() && !options.include_headers {
        changes.push(compatibility_change(
            "omitted",
            "AES_COMPAT_HEADER_EXCLUDED",
            "header",
            "The separate AEON header is excluded by the default body-only projection.",
            None,
            None,
        ));
    }
    let has_header_source = has_legacy_header_source || options.header.is_some();
    let no_source_records = events.is_empty() && !has_header_source;
    let all_source_records_included = options.include_headers || !has_header_source;
    let provenance_lossless = no_source_records
        || (source_context.is_some()
            && all_source_records_included
            && !projected.is_empty()
            && projected.iter().all(|event| event.span.is_some()));
    Ok(PortableAesCompatibilityResultV1 {
        events: projected,
        report: PortableAesConversionReportV1 {
            source_contract: RUST_ASSIGNMENT_EVENTS_CONTRACT_V0,
            target_contract: "aes.events.v1",
            adapter: RUST_PORTABLE_AES_ADAPTER_V0,
            adapter_version: RUST_PORTABLE_AES_ADAPTER_VERSION_V1,
            profile: "aes.complete.v1",
            projection: options.include_headers.then_some(AEON_DOCUMENT_PROJECTION),
            semantic_lossless: true,
            record_lossless: events.is_empty() && !has_header_source,
            provenance_lossless,
            semantic_loss_authorized: false,
            changes,
        },
    })
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExportTelexOptions {
    pub include_headers: bool,
    pub header: Option<crate::HeaderFields>,
    pub profile: Option<String>,
    pub projection: Option<String>,
    pub limits: TelexLimits,
    /// Exact, unnormalized UTF-8 source artifact used for optional provenance.
    pub source_bytes: Option<Vec<u8>>,
}

#[derive(Debug, Clone, Default)]
pub struct CompileToTelexOptions {
    pub compile: crate::CompileOptions,
    pub telex: ExportTelexOptions,
}

#[derive(Debug, Clone)]
pub struct CompileToTelexResult {
    pub compile: crate::CompileResult,
    pub records: Vec<TelexRecord>,
    pub telex: Option<String>,
    pub encode_error: Option<TelexEncodeError>,
}

/// Compile revised AEON to tagged Telex 2. Selecting `CompileOptions::legacy()`
/// pairs historical source syntax with Telex 1. Neither path retries another edition.
#[must_use]
pub fn compile_to_telex(input: &str, mut options: CompileToTelexOptions) -> CompileToTelexResult {
    let edition = match options.compile.grammar {
        crate::SourceGrammar::HeaderProse => TelexEdition::Revised,
        crate::SourceGrammar::Legacy => TelexEdition::Legacy,
    };
    options.compile.shallow_event_values = false;
    options.compile.include_event_annotations = true;
    if options.telex.include_headers {
        options.compile.include_header = true;
    }
    // Split descriptors under the source limits, then let the writer enforce
    // the independently selected wire limits on the complete descriptor.
    let wire_limits = options.telex.limits;
    options.telex.limits = crate::header_prose::descriptor_limits(&options.compile);
    let compile = crate::compile(input, options.compile);
    if !compile.errors.is_empty() {
        return CompileToTelexResult {
            compile,
            records: Vec::new(),
            telex: None,
            encode_error: None,
        };
    }
    if options
        .telex
        .source_bytes
        .as_deref()
        .is_some_and(|bytes| std::str::from_utf8(bytes).is_ok() && bytes != input.as_bytes())
    {
        return CompileToTelexResult {
            compile,
            records: Vec::new(),
            telex: None,
            encode_error: Some(TelexEncodeError {
                code: "AES_COMPAT_SOURCE_MISMATCH",
                detail: String::from(
                    "Exact source_bytes must match the AEON string compiled for Telex export.",
                ),
                counter: None,
                observed: None,
                limit: None,
            }),
        };
    }
    if options.telex.include_headers {
        options.telex.header = compile.header.clone();
    }
    let stream = match project_stream(&compile.events, &options.telex, edition) {
        Ok(stream) => stream,
        Err(error) => {
            return CompileToTelexResult {
                compile,
                records: Vec::new(),
                telex: None,
                encode_error: Some(error),
            };
        }
    };
    let (telex, encode_error) = match edition.write(&stream, &wire_limits) {
        Ok(wire) => (Some(wire), None),
        Err(error) => (None, Some(error)),
    };
    CompileToTelexResult {
        compile,
        records: stream.records,
        telex,
        encode_error,
    }
}

fn project_stream(
    events: &[AssignmentEvent],
    options: &ExportTelexOptions,
    edition: TelexEdition,
) -> Result<FilmStream, TelexEncodeError> {
    if edition == TelexEdition::Revised
        && let Some(projection) = options.projection.as_deref()
        && (!options.include_headers || projection != AEON_DOCUMENT_PROJECTION)
    {
        return Err(TelexEncodeError {
            code: "AES_INVALID_PROJECTION",
            detail: "A document projection requires include_headers and aeon.document.v1.".into(),
            counter: None,
            observed: None,
            limit: None,
        });
    }
    let projection = if options.include_headers {
        Some(AEON_DOCUMENT_PROJECTION.to_owned())
    } else {
        options.projection.clone()
    };
    Ok(FilmStream {
        records: project_telex_records(events, options)?,
        profile: options
            .profile
            .as_deref()
            .unwrap_or(COMPLETE_AES_PROFILE)
            .to_owned(),
        profile_explicit: options.profile.is_some(),
        projection_explicit: projection.is_some(),
        projection,
    })
}

/// Export AEON events as tagged Telex 2.
pub fn export_telex(
    events: &[AssignmentEvent],
    options: &ExportTelexOptions,
) -> Result<String, TelexEncodeError> {
    let stream = project_stream(events, options, TelexEdition::Revised)?;
    TelexEdition::Revised.write(&stream, &options.limits)
}

/// Export historical events as Telex 1 for existing consumers.
pub fn export_telex_legacy(
    events: &[AssignmentEvent],
    options: &ExportTelexOptions,
) -> Result<String, TelexEncodeError> {
    if supports_typed_body_projection(events, options) {
        let records = project_aes_event_records(events)?;
        return encode_aes_event_records_with_projection_and_limits(
            &records,
            options.profile.as_deref(),
            options.projection.as_deref(),
            &options.limits,
        );
    }
    let records = project_telex_records(events, options)?;
    let projection = if options.include_headers {
        Some(AEON_DOCUMENT_PROJECTION)
    } else {
        options.projection.as_deref()
    };
    encode_telex_with_projection_and_limits(
        &records,
        options.profile.as_deref(),
        projection,
        &options.limits,
    )
}

/// Export an owned historical Telex 1 event stream while moving ordinary scalar payloads into
/// AES records. Node expansion keeps borrowing its richer value tree, while
/// annotation traversal retains the fully borrowed fallback.
#[doc(hidden)]
pub fn export_telex_owned(
    mut events: Vec<AssignmentEvent>,
    options: &ExportTelexOptions,
) -> Result<String, TelexEncodeError> {
    if events.len() < MIN_TAKEN_AES_EVENT_RECORDS {
        return export_telex_legacy(&events, options);
    }
    if supports_typed_body_projection(&events, options) {
        let records = project_aes_event_records_taken(&mut events)?;
        return encode_aes_event_records_with_projection_and_limits(
            &records,
            options.profile.as_deref(),
            options.projection.as_deref(),
            &options.limits,
        );
    }
    export_telex_legacy(&events, options)
}

pub fn project_telex_records(
    events: &[AssignmentEvent],
    options: &ExportTelexOptions,
) -> Result<Vec<TelexRecord>, TelexEncodeError> {
    // The common body-only export needs neither the compatibility report nor
    // provenance fields. Project it directly so large streams do not clone the
    // complete assignment-event tree and then materialize a second event model.
    if supports_typed_body_projection(events, options) {
        let mut records = Vec::with_capacity(events.len());
        project_portable_events_into(events, &mut TelexRecordSink(&mut records, &options.limits));
        return Ok(records);
    }

    project_telex_records_via_compatibility_with_mapping(
        events,
        options,
        HeaderTelexMapping::Revised,
    )
}

/// Retain the historical synthetic `aeon:` header spelling for explicit
/// migration code. Ordinary document Telex exports use the revised mapping.
#[doc(hidden)]
pub fn project_telex_records_legacy(
    events: &[AssignmentEvent],
    options: &ExportTelexOptions,
) -> Result<Vec<TelexRecord>, TelexEncodeError> {
    project_telex_records_via_compatibility(events, options)
}

fn supports_typed_body_projection(
    events: &[AssignmentEvent],
    options: &ExportTelexOptions,
) -> bool {
    !options.include_headers
        && options.source_bytes.is_none()
        && events
            .iter()
            .all(|event| event.source_plane == crate::SourcePlane::Body)
}

/// Project body-plane assignments into AES's fixed-field producer model.
///
/// This is exposed for repository benchmark instrumentation; ordinary callers
/// should use [`export_telex`].
#[doc(hidden)]
pub fn project_aes_event_records(
    events: &[AssignmentEvent],
) -> Result<Vec<AesEventRecord>, TelexEncodeError> {
    let mut records = Vec::with_capacity(events.len());
    let mut sink = AesEventRecordSink(&mut records, false);
    project_portable_events_into(events, &mut sink);
    if sink.1 {
        return Err(unsupported_prose());
    }
    Ok(records)
}

fn unsupported_prose() -> TelexEncodeError {
    TelexEncodeError {
        code: "AES_UNKNOWN_KIND",
        detail: "The selected Telex vocabulary cannot carry ProseLiteral".into(),
        counter: None,
        observed: None,
        limit: None,
    }
}

/// Project a mutable body-plane event stream, taking scalar payload strings
/// while its container remains alive through validation and encoding.
#[doc(hidden)]
pub fn project_aes_event_records_taken(
    events: &mut [AssignmentEvent],
) -> Result<Vec<AesEventRecord>, TelexEncodeError> {
    if events.len() < MIN_TAKEN_AES_EVENT_RECORDS
        || events.iter().any(|event| !event.annotations.is_empty())
    {
        return project_aes_event_records(events);
    }

    let mut records = Vec::with_capacity(events.len());
    for event in events {
        let translated_path = aes_canonical_path(&event.path);
        if matches!(unwrap_typed_value(&event.value), Value::NodeLiteral { .. }) {
            let mut sink = AesEventRecordSink(&mut records, false);
            emit_projected_assignment(event, translated_path, &mut sink);
            if sink.1 {
                return Err(unsupported_prose());
            }
            continue;
        }

        let address = AesEventAddress::Path(translated_path);
        let (kind, value) = project_taken_value(&mut event.value)?;
        let datatype = event.datatype.take().map(|raw| {
            parse_datatype_descriptor(&raw, &TelexLimits::default()).unwrap_or(DatatypeDescriptor {
                datatype: raw,
                generics: Vec::new(),
                clarifiers: Vec::new(),
            })
        });
        records.push(AesEventRecord {
            address,
            kind,
            tag: None,
            datatype,
            identity: event.structural_id.take(),
            value,
            origin: None,
            span: None,
        });
    }
    Ok(records)
}

fn project_telex_records_via_compatibility(
    events: &[AssignmentEvent],
    options: &ExportTelexOptions,
) -> Result<Vec<TelexRecord>, TelexEncodeError> {
    project_telex_records_via_compatibility_with_mapping(
        events,
        options,
        HeaderTelexMapping::Legacy,
    )
}

fn project_telex_records_via_compatibility_with_mapping(
    events: &[AssignmentEvent],
    options: &ExportTelexOptions,
    mapping: HeaderTelexMapping,
) -> Result<Vec<TelexRecord>, TelexEncodeError> {
    let converted = adapt_rust_assignment_events_to_portable_aes_with_mapping(
        events,
        &PortableAesCompatibilityOptions {
            include_headers: options.include_headers,
            header: options.header.clone(),
            source_bytes: options.source_bytes.clone(),
        },
        mapping,
        &options.limits,
    )
    .map_err(source_error_to_telex)?;
    if matches!(mapping, HeaderTelexMapping::Legacy)
        && converted.events.iter().any(|e| e.kind == "ProseLiteral")
    {
        return Err(unsupported_prose());
    }
    converted
        .events
        .iter()
        .map(compatibility_event_to_telex)
        .collect()
}

fn portable_body_event_to_telex(event: PortableAesEvent) -> TelexRecord {
    let mut fields = vec![
        ("path".to_owned(), event.path),
        ("kind".to_owned(), event.kind.to_owned()),
    ];
    if let Some(tag) = event.tag {
        fields.push(("tag".to_owned(), tag));
    }
    let datatype = event.datatype.map(|datatype| DatatypeDescriptor {
        datatype,
        generics: event.generics,
        clarifiers: event.clarifiers,
    });
    if datatype.is_some() {
        fields.push(("datatype".to_owned(), String::new()));
    }
    if let Some(identity) = event.identity {
        fields.push(("identity".to_owned(), identity));
    }
    if let Some(value) = event.value {
        fields.push(("value".to_owned(), value));
    }
    match datatype {
        Some(datatype) => TelexRecord::with_datatype(fields, datatype),
        None => TelexRecord::new(fields),
    }
}

pub(crate) fn project_inspected_events(
    events: &[AssignmentEvent],
    header: bool,
    limits: &TelexLimits,
) -> Vec<PortableAesEvent> {
    let mut projected = Vec::with_capacity(events.len());
    if !header {
        project_portable_events_into(events, &mut projected);
    } else {
        for event in events {
            let start = projected.len();
            emit_projected_assignment(event, aes_revised_header_path(&event.path), &mut projected);
            if let [
                PathSegment::Root,
                PathSegment::Header,
                PathSegment::Member(member),
            ] = event.path.segments.as_slice()
                && let Some(root) = projected.get_mut(start)
                && root.kind == "NodeLiteral"
            {
                root.tag = Some(member.clone());
            }
        }
    }
    for event in &mut projected {
        split_datatype_with_limits(event, limits);
    }
    projected
}

fn project_header_fields(
    header: &crate::HeaderFields,
    mapping: HeaderTelexMapping,
    limits: &TelexLimits,
) -> Vec<PortableAesEvent> {
    let mut projected = Vec::new();
    let mut emitted = HashSet::new();
    for key in header.order.iter().chain(header.fields.keys()) {
        if !emitted.insert(key.as_str()) {
            continue;
        }
        let Some(value) = header.fields.get(key) else {
            continue;
        };
        let mut path = AesCanonicalPath::root();
        let member = match mapping {
            HeaderTelexMapping::Legacy => format!("aeon:{key}"),
            HeaderTelexMapping::Revised => key.clone(),
        };
        path.push_member(&member)
            .expect("header names produce nonempty canonical members");
        let start = projected.len();
        project_value_tree(
            path,
            value,
            ValueTreeMetadata {
                identity: header.structural_ids.get(key),
                datatype: header.datatypes.get(key),
                attributes: None,
                span: header.spans.get(key).copied(),
            },
            &mut projected,
        );
        if matches!(mapping, HeaderTelexMapping::Revised)
            && let Some(root) = projected.get_mut(start)
            && root.kind == "NodeLiteral"
        {
            root.tag = Some(key.clone());
        }
    }
    for event in &mut projected {
        split_datatype_with_limits(event, limits);
    }
    projected
}

// The retained field table omits binding attributes. Overlaying a complete
// stream on that table would move attributes after their owner's siblings.
fn has_complete_header(
    events: &[AssignmentEvent],
    header: &crate::HeaderFields,
    mapping: HeaderTelexMapping,
) -> bool {
    if !matches!(mapping, HeaderTelexMapping::Revised) {
        return false;
    }
    let fields = events
        .iter()
        .filter_map(|event| match event.path.segments.as_slice() {
            [
                PathSegment::Root,
                PathSegment::Header,
                PathSegment::Member(key),
            ] => Some(key.as_str()),
            _ => None,
        })
        .collect::<HashSet<_>>();
    header
        .fields
        .keys()
        .all(|key| fields.contains(key.as_str()))
}

fn merge_header_projections(
    retained: Vec<PortableAesEvent>,
    legacy: Vec<PortableAesEvent>,
) -> Vec<PortableAesEvent> {
    let mut legacy_by_path = legacy
        .iter()
        .cloned()
        .map(|event| (event.path.clone(), event))
        .collect::<HashMap<_, _>>();
    let mut merged = retained
        .into_iter()
        .map(|event| legacy_by_path.remove(&event.path).unwrap_or(event))
        .collect::<Vec<_>>();
    merged.extend(
        legacy
            .into_iter()
            .filter(|event| legacy_by_path.contains_key(&event.path)),
    );
    merged
}

fn compatibility_event_to_telex(
    event: &PortableAesCompatibilityEvent,
) -> Result<TelexRecord, TelexEncodeError> {
    let (address_field, address) = match (&event.path, &event.header) {
        (Some(path), None) => ("path", path),
        (None, Some(header)) => ("header", header),
        _ => {
            return Err(TelexEncodeError {
                code: "AES_COMPAT_ADDRESS_INVALID",
                detail: String::from(
                    "Portable compatibility events require exactly one path or header address.",
                ),
                counter: None,
                observed: None,
                limit: None,
            });
        }
    };
    let mut fields = vec![
        (address_field.to_owned(), address.clone()),
        ("kind".to_owned(), event.kind.to_owned()),
    ];
    if let Some(tag) = &event.tag {
        fields.push(("tag".to_owned(), tag.clone()));
    }
    let datatype = event.datatype.as_ref().map(|datatype| DatatypeDescriptor {
        datatype: datatype.clone(),
        generics: event.generics.clone(),
        clarifiers: event.clarifiers.clone(),
    });
    if datatype.is_some() {
        fields.push(("datatype".to_owned(), String::new()));
    }
    if let Some(identity) = &event.identity {
        fields.push(("identity".to_owned(), identity.clone()));
    }
    if let Some(value) = &event.value {
        fields.push(("value".to_owned(), value.clone()));
    }
    if let Some(origin) = &event.origin {
        fields.push(("origin".to_owned(), origin.clone()));
    }
    if let Some(span) = &event.span {
        fields.push(("span".to_owned(), span.clone()));
    }
    Ok(match datatype {
        Some(datatype) => TelexRecord::with_datatype(fields, datatype),
        None => TelexRecord::new(fields),
    })
}

/// Project legacy Rust assignment events into the portable flat AES shape.
///
/// Nodes carry their tag on `NodeLiteral`. Children and reference targets keep
/// their source paths. Attributes are emitted in source order under the owner's
/// `.@` address space.
#[must_use]
pub fn project_portable_events(events: &[AssignmentEvent]) -> Vec<PortableAesEvent> {
    let mut projected = Vec::with_capacity(events.len());
    project_portable_events_into(events, &mut projected);
    split_projected_datatypes(&mut projected);
    projected
}

const MIN_REUSABLE_AES_PATH_DEPTH: usize = 8;
const MAX_REUSABLE_AES_PATH_EVENTS: usize = 1_024;
const MIN_TAKEN_AES_EVENT_RECORDS: usize = 1_024;

trait PortableEventSink {
    fn reserve(&mut self, additional: usize);
    fn push(&mut self, event: ProjectedAesEvent);
}

impl PortableEventSink for Vec<PortableAesEvent> {
    fn reserve(&mut self, additional: usize) {
        Vec::reserve(self, additional);
    }

    fn push(&mut self, event: ProjectedAesEvent) {
        Vec::push(self, event.into_portable());
    }
}

struct TelexRecordSink<'a>(&'a mut Vec<TelexRecord>, &'a TelexLimits);

impl PortableEventSink for TelexRecordSink<'_> {
    fn reserve(&mut self, additional: usize) {
        self.0.reserve(additional);
    }

    fn push(&mut self, event: ProjectedAesEvent) {
        let mut event = event.into_portable();
        split_datatype_with_limits(&mut event, self.1);
        self.0.push(portable_body_event_to_telex(event));
    }
}

struct AesEventRecordSink<'a>(&'a mut Vec<AesEventRecord>, bool);

impl PortableEventSink for AesEventRecordSink<'_> {
    fn reserve(&mut self, additional: usize) {
        self.0.reserve(additional);
    }

    fn push(&mut self, event: ProjectedAesEvent) {
        if event.kind == "ProseLiteral" {
            self.1 = true;
            return;
        }
        let datatype = event.datatype.map(|raw| {
            parse_datatype_descriptor(&raw, &TelexLimits::default()).unwrap_or(DatatypeDescriptor {
                datatype: raw,
                generics: event.generics,
                clarifiers: event.clarifiers,
            })
        });
        self.0.push(AesEventRecord {
            address: AesEventAddress::Path(event.path),
            kind: aes_value_kind(event.kind),
            tag: event.tag,
            datatype,
            identity: event.identity,
            value: event.value,
            origin: None,
            span: None,
        });
    }
}

fn aes_value_kind(kind: &str) -> AesValueKind {
    match kind {
        "StringLiteral" => AesValueKind::StringLiteral,
        "NumberLiteral" => AesValueKind::NumberLiteral,
        "InfinityLiteral" => AesValueKind::InfinityLiteral,
        "NaNLiteral" => AesValueKind::NaNLiteral,
        "NullLiteral" => AesValueKind::NullLiteral,
        "BooleanLiteral" => AesValueKind::BooleanLiteral,
        "ToggleLiteral" => AesValueKind::ToggleLiteral,
        "HexLiteral" => AesValueKind::HexLiteral,
        "RadixLiteral" => AesValueKind::RadixLiteral,
        "EncodingLiteral" => AesValueKind::EncodingLiteral,
        "SeparatorLiteral" => AesValueKind::SeparatorLiteral,
        "SymbolicLiteral" => AesValueKind::SymbolicLiteral,
        "SansaAddressLiteral" => AesValueKind::SansaAddressLiteral,
        "DateLiteral" => AesValueKind::DateLiteral,
        "TimeLiteral" => AesValueKind::TimeLiteral,
        "DateTimeLiteral" => AesValueKind::DateTimeLiteral,
        "WTCDateTimeLiteral" => AesValueKind::WtcDateTimeLiteral,
        "ObjectNode" => AesValueKind::ObjectNode,
        "ListNode" => AesValueKind::ListNode,
        "TupleLiteral" => AesValueKind::TupleLiteral,
        "NodeLiteral" => AesValueKind::NodeLiteral,
        "CloneReference" => AesValueKind::CloneReference,
        "PointerReference" => AesValueKind::PointerReference,
        _ => unreachable!("Sofia projected an unknown AES value kind"),
    }
}

fn project_portable_events_into<S>(events: &[AssignmentEvent], emit: &mut S)
where
    S: PortableEventSink + ?Sized,
{
    emit.reserve(events.len());
    if events.len() > MAX_REUSABLE_AES_PATH_EVENTS
        || !events
            .iter()
            .any(|event| event.path.segments.len() >= MIN_REUSABLE_AES_PATH_DEPTH)
    {
        for event in events {
            let translated_path = aes_canonical_path(&event.path);
            emit_projected_assignment(event, translated_path, emit);
        }
        return;
    }

    let mut reusable_source_path: Option<&[PathSegment]> = None;
    let mut reusable_aes_path: Option<AesCanonicalPath> = None;

    for (event_index, event) in events.iter().enumerate() {
        let translated_path = match (&reusable_source_path, &reusable_aes_path) {
            (Some(source_path), Some(aes_path))
                if event.path.segments.len() == source_path.len().saturating_add(1)
                    && event.path.segments.starts_with(source_path) =>
            {
                let mut path = aes_path.clone();
                push_aes_path_segment(
                    &mut path,
                    event
                        .path
                        .segments
                        .last()
                        .expect("a direct child path has a final segment"),
                );
                path
            }
            _ => aes_canonical_path(&event.path),
        };
        let next_is_direct_child = event.path.segments.len() >= MIN_REUSABLE_AES_PATH_DEPTH
            && events
                .get(event_index.saturating_add(1))
                .is_some_and(|next| {
                    next.path.segments.len() == event.path.segments.len().saturating_add(1)
                        && next.path.segments.starts_with(&event.path.segments)
                });
        if next_is_direct_child {
            reusable_source_path = Some(&event.path.segments);
            reusable_aes_path = Some(translated_path.clone());
        } else {
            reusable_source_path = None;
            reusable_aes_path = None;
        }
        emit_projected_assignment(event, translated_path, emit);
    }
}

#[inline]
fn emit_projected_assignment<S>(event: &AssignmentEvent, path: AesCanonicalPath, emit: &mut S)
where
    S: PortableEventSink + ?Sized,
{
    let value = unwrap_typed_value(&event.value);
    // Anonymous scalar events inherit their owner's span. Nodes retain their own span.
    let span =
        (!matches!(event.path.segments.last(), Some(PathSegment::Index(_)))).then_some(event.span);
    let metadata = ValueTreeMetadata {
        identity: event.structural_id.as_ref(),
        datatype: event.datatype.as_ref(),
        attributes: None,
        span,
    };
    if event.annotations.is_empty() && !matches!(value, Value::NodeLiteral { .. }) {
        emit.push(project_value_event(path, Some(value), &metadata));
        return;
    }
    emit.push(project_value_event(path.clone(), Some(value), &metadata));
    project_attributes(&event.annotations, &event.annotation_order, &path, emit);
    if let Value::NodeLiteral {
        attributes,
        attribute_order,
        ..
    } = value
    {
        project_node_attributes(attributes, attribute_order, &path, emit);
    }
}

fn split_projected_datatypes(events: &mut [PortableAesEvent]) {
    for event in events {
        split_projected_datatype(event);
    }
}

fn split_projected_datatype(event: &mut PortableAesEvent) {
    split_datatype_with_limits(event, &TelexLimits::default());
}

fn split_datatype_with_limits(event: &mut PortableAesEvent, limits: &TelexLimits) {
    let Some(raw) = event.datatype.clone() else {
        return;
    };
    if let Ok(descriptor) = parse_datatype_descriptor(&raw, limits) {
        event.datatype = Some(descriptor.datatype);
        event.generics = descriptor.generics;
        event.clarifiers = descriptor.clarifiers;
    }
}

fn project_value_event(
    path: AesCanonicalPath,
    value: Option<&Value>,
    metadata: &ValueTreeMetadata<'_>,
) -> ProjectedAesEvent {
    let (kind, payload) = value.map_or(("ObjectNode", None), project_value);
    let mut event = ProjectedAesEvent {
        path,
        kind,
        tag: None,
        identity: metadata.identity.cloned(),
        datatype: metadata.datatype.cloned(),
        generics: Vec::new(),
        clarifiers: Vec::new(),
        value: payload,
        span: metadata.span,
    };
    if let Some(Value::NodeLiteral {
        tag,
        structural_id,
        datatype,
        span,
        ..
    }) = value
    {
        event.tag = Some(tag.clone());
        event.identity = structural_id.clone();
        event.datatype = datatype.clone();
        event.span = Some(*span);
    }
    event
}

fn project_attributes<S>(
    attributes: &BTreeMap<String, AttributeValue>,
    order: &[String],
    owner_path: &AesCanonicalPath,
    emit: &mut S,
) where
    S: PortableEventSink + ?Sized,
{
    emit.reserve(attributes.len());
    for key in ordered_keys(attributes, order) {
        let Some(entry) = attributes.get(key) else {
            continue;
        };
        let path = append_attribute(owner_path, key);
        project_attribute_value(path, entry, emit);
    }
}

fn project_node_attributes<S>(
    attribute_blocks: &[BTreeMap<String, AttributeValue>],
    order: &[String],
    owner_path: &AesCanonicalPath,
    emit: &mut S,
) where
    S: PortableEventSink + ?Sized,
{
    for (index, attributes) in attribute_blocks.iter().enumerate() {
        project_attributes(
            attributes,
            if index == 0 { order } else { &[] },
            owner_path,
            emit,
        );
    }
}

fn project_attribute_value<S>(path: AesCanonicalPath, entry: &AttributeValue, emit: &mut S)
where
    S: PortableEventSink + ?Sized,
{
    let value = entry.value.as_ref().map(unwrap_typed_value);
    emit.push(project_value_event(
        path.clone(),
        value,
        &ValueTreeMetadata {
            identity: entry.structural_id.as_ref(),
            datatype: entry.datatype.as_ref(),
            attributes: None,
            span: entry.span,
        },
    ));
    project_attributes(&entry.nested_attrs, &entry.nested_attr_order, &path, emit);

    if let Some(raw_value) = &entry.value {
        project_value_children(&path, unwrap_typed_value(raw_value), emit);
    } else {
        for key in ordered_keys(&entry.object_members, &entry.object_member_order) {
            let Some(member) = entry.object_members.get(key) else {
                continue;
            };
            project_attribute_value(append_member(&path, key), member, emit);
        }
    }
}

struct ValueTreeMetadata<'a> {
    identity: Option<&'a String>,
    datatype: Option<&'a String>,
    attributes: Option<(&'a BTreeMap<String, AttributeValue>, &'a [String])>,
    span: Option<Span>,
}

fn project_value_tree<S>(
    path: AesCanonicalPath,
    raw_value: &Value,
    metadata: ValueTreeMetadata<'_>,
    emit: &mut S,
) where
    S: PortableEventSink + ?Sized,
{
    let value = unwrap_typed_value(raw_value);
    emit.push(project_value_event(path.clone(), Some(value), &metadata));
    if let Some((mapped, order)) = metadata.attributes {
        project_attributes(mapped, order, &path, emit);
    }
    project_value_children(&path, value, emit);
}

fn project_value_children<S>(path: &AesCanonicalPath, value: &Value, emit: &mut S)
where
    S: PortableEventSink + ?Sized,
{
    match value {
        Value::ObjectNode { bindings } => {
            emit.reserve(bindings.len());
            for binding in bindings {
                project_binding_tree(append_member(path, &binding.key), binding, emit);
            }
        }
        Value::ListNode { items } | Value::TupleLiteral { items } => {
            emit.reserve(items.len());
            for (index, item) in items.iter().enumerate() {
                project_anonymous_tree(append_index(path, index), item, emit);
            }
        }
        Value::NodeLiteral {
            attributes,
            attribute_order,
            children,
            ..
        } => {
            project_node_attributes(attributes, attribute_order, path, emit);
            emit.reserve(children.len());
            for (index, child) in children.iter().enumerate() {
                project_anonymous_tree(append_index(path, index), child, emit);
            }
        }
        _ => {}
    }
}

fn project_binding_tree<S>(path: AesCanonicalPath, binding: &Binding, emit: &mut S)
where
    S: PortableEventSink + ?Sized,
{
    project_value_tree(
        path,
        &binding.value,
        ValueTreeMetadata {
            identity: binding.structural_id.as_ref(),
            datatype: binding.datatype.as_ref(),
            attributes: Some((&binding.attributes, &binding.attribute_order)),
            span: Some(binding.span),
        },
        emit,
    );
}

fn project_anonymous_tree<S>(path: AesCanonicalPath, raw_value: &Value, emit: &mut S)
where
    S: PortableEventSink + ?Sized,
{
    if let Value::TypedValue {
        structural_id,
        datatype,
        attributes,
        attribute_order,
        value,
    } = raw_value
    {
        project_value_tree(
            path,
            value,
            ValueTreeMetadata {
                identity: structural_id.as_ref(),
                datatype: datatype.as_ref(),
                attributes: Some((attributes, attribute_order)),
                span: None,
            },
            emit,
        );
    } else {
        project_value_tree(
            path,
            raw_value,
            ValueTreeMetadata {
                identity: None,
                datatype: None,
                attributes: None,
                span: None,
            },
            emit,
        );
    }
}

fn project_value(value: &Value) -> (&'static str, Option<String>) {
    match value {
        Value::TypedValue { value, .. } => project_value(value),
        Value::ProseLiteral { value } => ("ProseLiteral", Some(value.clone())),
        Value::StringLiteral { value, .. } => ("StringLiteral", Some(value.clone())),
        Value::NumberLiteral { raw } => ("NumberLiteral", Some(normalize_number_literal(raw))),
        Value::InfinityLiteral { raw, .. } => ("InfinityLiteral", Some(raw.clone())),
        Value::NaNLiteral { raw, .. } => ("NaNLiteral", Some(raw.clone())),
        Value::NullLiteral { value, .. } => ("NullLiteral", Some(value.clone())),
        Value::BooleanLiteral { raw } => ("BooleanLiteral", Some(raw.clone())),
        Value::ToggleLiteral { raw } => ("ToggleLiteral", Some(raw.clone())),
        Value::HexLiteral { value, .. } => ("HexLiteral", Some(value.clone())),
        Value::RadixLiteral { raw } => ("RadixLiteral", Some(crate::normalize_radix_literal(raw))),
        Value::EncodingLiteral { raw } => (
            "EncodingLiteral",
            Some(raw.trim_start_matches('&').to_owned()),
        ),
        Value::SeparatorLiteral { raw } => (
            "SeparatorLiteral",
            Some(raw.trim_start_matches('^').to_owned()),
        ),
        Value::SymbolicLiteral { value, .. } => ("SymbolicLiteral", Some(value.clone())),
        Value::SansaAddressLiteral { canonical, .. } => {
            ("SansaAddressLiteral", Some(canonical.clone()))
        }
        Value::DateLiteral { raw } => ("DateLiteral", Some(raw.clone())),
        Value::TimeLiteral { raw } => ("TimeLiteral", Some(raw.clone())),
        Value::DateTimeLiteral { raw } => (
            if raw.contains('&') {
                "WTCDateTimeLiteral"
            } else {
                "DateTimeLiteral"
            },
            Some(raw.clone()),
        ),
        Value::ObjectNode { .. } => ("ObjectNode", None),
        Value::ListNode { .. } => ("ListNode", None),
        Value::TupleLiteral { .. } => ("TupleLiteral", None),
        Value::NodeLiteral { .. } => ("NodeLiteral", None),
        Value::CloneReference { segments, .. } => {
            ("CloneReference", Some(format_reference_target(segments)))
        }
        Value::PointerReference { segments, .. } => {
            ("PointerReference", Some(format_reference_target(segments)))
        }
    }
}

fn project_taken_value(
    value: &mut Value,
) -> Result<(AesValueKind, Option<String>), TelexEncodeError> {
    Ok(match value {
        Value::TypedValue { value, .. } => return project_taken_value(value),
        Value::ProseLiteral { .. } => return Err(unsupported_prose()),
        Value::StringLiteral { value, .. } => {
            (AesValueKind::StringLiteral, Some(std::mem::take(value)))
        }
        Value::NumberLiteral { raw } => {
            let raw = std::mem::take(raw);
            let value = if raw
                .bytes()
                .any(|byte| matches!(byte, b'_' | b'E' | b'e' | b'.' | b'+'))
            {
                normalize_number_literal(&raw)
            } else {
                raw
            };
            (AesValueKind::NumberLiteral, Some(value))
        }
        Value::InfinityLiteral { raw, .. } => {
            (AesValueKind::InfinityLiteral, Some(std::mem::take(raw)))
        }
        Value::NaNLiteral { raw, .. } => (AesValueKind::NaNLiteral, Some(std::mem::take(raw))),
        Value::NullLiteral { value, .. } => {
            (AesValueKind::NullLiteral, Some(std::mem::take(value)))
        }
        Value::BooleanLiteral { raw } => (AesValueKind::BooleanLiteral, Some(std::mem::take(raw))),
        Value::ToggleLiteral { raw } => (AesValueKind::ToggleLiteral, Some(std::mem::take(raw))),
        Value::HexLiteral { value, .. } => (AesValueKind::HexLiteral, Some(std::mem::take(value))),
        Value::RadixLiteral { raw } => {
            let raw = std::mem::take(raw);
            (
                AesValueKind::RadixLiteral,
                Some(crate::normalize_radix_literal(&raw)),
            )
        }
        Value::EncodingLiteral { raw } => {
            let raw = std::mem::take(raw);
            (
                AesValueKind::EncodingLiteral,
                Some(raw.trim_start_matches('&').to_owned()),
            )
        }
        Value::SeparatorLiteral { raw } => {
            let raw = std::mem::take(raw);
            (
                AesValueKind::SeparatorLiteral,
                Some(raw.trim_start_matches('^').to_owned()),
            )
        }
        Value::SymbolicLiteral { value, .. } => {
            (AesValueKind::SymbolicLiteral, Some(std::mem::take(value)))
        }
        Value::SansaAddressLiteral { canonical, .. } => (
            AesValueKind::SansaAddressLiteral,
            Some(std::mem::take(canonical)),
        ),
        Value::DateLiteral { raw } => (AesValueKind::DateLiteral, Some(std::mem::take(raw))),
        Value::TimeLiteral { raw } => (AesValueKind::TimeLiteral, Some(std::mem::take(raw))),
        Value::DateTimeLiteral { raw } => {
            let kind = if raw.contains('&') {
                AesValueKind::WtcDateTimeLiteral
            } else {
                AesValueKind::DateTimeLiteral
            };
            (kind, Some(std::mem::take(raw)))
        }
        Value::ObjectNode { .. } => (AesValueKind::ObjectNode, None),
        Value::ListNode { .. } => (AesValueKind::ListNode, None),
        Value::TupleLiteral { .. } => (AesValueKind::TupleLiteral, None),
        Value::NodeLiteral { .. } => unreachable!("node events use the borrowed projector"),
        Value::CloneReference { segments, .. } => {
            let segments = std::mem::take(segments);
            (
                AesValueKind::CloneReference,
                Some(format_reference_target(&segments)),
            )
        }
        Value::PointerReference { segments, .. } => {
            let segments = std::mem::take(segments);
            (
                AesValueKind::PointerReference,
                Some(format_reference_target(&segments)),
            )
        }
    })
}

fn ordered_keys<'a>(
    values: &'a BTreeMap<String, AttributeValue>,
    order: &'a [String],
) -> Vec<&'a str> {
    let mut keys = Vec::with_capacity(values.len());
    for key in order {
        if values.contains_key(key) && !keys.contains(&key.as_str()) {
            keys.push(key.as_str());
        }
    }
    for key in values.keys() {
        if !keys.contains(&key.as_str()) {
            keys.push(key);
        }
    }
    keys
}

fn aes_canonical_path(path: &CanonicalPath) -> AesCanonicalPath {
    let mut rendered = AesCanonicalPath::root_with_capacity(estimated_aes_path_capacity(path));
    let segments = match path.segments.as_slice() {
        [
            PathSegment::Root,
            PathSegment::Header,
            PathSegment::Member(field),
            rest @ ..,
        ] => {
            rendered
                .push_member(&format!("aeon:{field}"))
                .expect("AEON header names produce canonical paths");
            rest
        }
        segments => segments,
    };
    for segment in segments {
        push_aes_path_segment(&mut rendered, segment);
    }
    rendered
}

fn aes_revised_header_path(path: &CanonicalPath) -> AesCanonicalPath {
    let [
        PathSegment::Root,
        PathSegment::Header,
        PathSegment::Member(field),
        rest @ ..,
    ] = path.segments.as_slice()
    else {
        return aes_canonical_path(path);
    };
    let mut rendered = AesCanonicalPath::root_with_capacity(estimated_aes_path_capacity(path));
    rendered
        .push_member(field)
        .expect("AEON header names produce canonical paths");
    for segment in rest {
        push_aes_path_segment(&mut rendered, segment);
    }
    rendered
}

fn estimated_aes_path_capacity(path: &CanonicalPath) -> usize {
    path.segments.iter().fold(1usize, |capacity, segment| {
        let additional = match segment {
            PathSegment::Root => 0,
            PathSegment::Header => 5,
            PathSegment::Member(member) => member.len().saturating_add(1),
            PathSegment::Index(index) => {
                let digits = if *index == 0 {
                    1
                } else {
                    index.ilog10() as usize + 1
                };
                digits.saturating_add(2)
            }
        };
        capacity.saturating_add(additional)
    })
}

fn push_aes_path_segment(rendered: &mut AesCanonicalPath, segment: &PathSegment) {
    match segment {
        PathSegment::Root | PathSegment::Header => {}
        PathSegment::Member(member) => rendered
            .push_member(member)
            .expect("AEON member names produce canonical paths"),
        PathSegment::Index(index) => rendered.push_index(*index),
    }
}

fn append_member(owner_path: &AesCanonicalPath, key: &str) -> AesCanonicalPath {
    let mut path = owner_path.clone();
    path.push_member(key)
        .expect("AEON member names produce canonical paths");
    path
}

fn append_attribute(owner_path: &AesCanonicalPath, key: &str) -> AesCanonicalPath {
    let mut path = owner_path.clone();
    path.push_attribute(key)
        .expect("AEON attribute names produce canonical paths");
    path
}

fn append_index(owner_path: &AesCanonicalPath, index: usize) -> AesCanonicalPath {
    let mut path = owner_path.clone();
    path.push_index(index);
    path
}

fn unwrap_typed_value(value: &Value) -> &Value {
    match value {
        Value::TypedValue { value, .. } => unwrap_typed_value(value),
        _ => value,
    }
}

fn is_legacy_header_event(event: &AssignmentEvent, _header: Option<&crate::HeaderFields>) -> bool {
    event.source_plane == crate::SourcePlane::Header
}

struct PortableSourceContext<'a> {
    source: &'a str,
    origin: String,
}

fn create_source_context(
    source_bytes: &[u8],
) -> Result<PortableSourceContext<'_>, PortableAesSourceError> {
    let source = std::str::from_utf8(source_bytes).map_err(|_| PortableAesSourceError {
        code: "AES_SOURCE_INVALID_UTF8",
        detail: String::from("Portable source provenance requires a valid UTF-8 artifact."),
    })?;
    let digest = Sha256::digest(source_bytes);
    let origin = format!(
        "sha256:{}",
        digest
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    );
    Ok(PortableSourceContext { source, origin })
}

fn compatibility_event(
    event: PortableAesEvent,
    header: bool,
    source_context: Option<&PortableSourceContext<'_>>,
) -> Result<PortableAesCompatibilityEvent, PortableAesSourceError> {
    let (origin, span) = match source_context {
        None => (None, None),
        Some(context) => {
            let span = event
                .span
                .map(|span| validate_portable_source_span(span, context.source))
                .transpose()?;
            (Some(context.origin.clone()), span)
        }
    };
    Ok(PortableAesCompatibilityEvent {
        path: (!header).then(|| event.path.clone()),
        header: header.then_some(event.path),
        kind: event.kind,
        tag: event.tag,
        identity: event.identity,
        datatype: event.datatype,
        generics: event.generics,
        clarifiers: event.clarifiers,
        value: event.value,
        origin,
        span,
    })
}

fn validate_portable_source_span(
    span: Span,
    source: &str,
) -> Result<String, PortableAesSourceError> {
    let start = span.start.offset;
    let end = span.end.offset;
    if start >= end
        || end > source.len()
        || !source.is_char_boundary(start)
        || !source.is_char_boundary(end)
    {
        return Err(PortableAesSourceError {
            code: "AES_COMPAT_SOURCE_RANGE_INVALID",
            detail: format!(
                "Native source span {start}:{end} is outside the exact UTF-8 artifact, is not positive, or splits a Unicode scalar."
            ),
        });
    }
    Ok(format!("{start}:{end}"))
}

fn source_error_to_telex(error: PortableAesSourceError) -> TelexEncodeError {
    TelexEncodeError {
        code: error.code,
        detail: error.detail,
        counter: None,
        observed: None,
        limit: None,
    }
}

fn compatibility_change(
    kind: &'static str,
    code: &'static str,
    field: &'static str,
    message: impl Into<String>,
    source_path: Option<String>,
    target_path: Option<String>,
) -> PortableAesConversionChange {
    PortableAesConversionChange {
        kind,
        code,
        field,
        message: message.into(),
        source_path,
        target_path,
        requires_authorization: kind == "semantic-loss",
    }
}

fn compatibility_changes(
    source_events: &[AssignmentEvent],
    projected: &[PortableAesCompatibilityEvent],
    include_headers: bool,
    source_backed: bool,
    header: Option<&crate::HeaderFields>,
) -> Vec<PortableAesConversionChange> {
    let mut changes = Vec::new();
    for event in source_events {
        let source_path = format_path(&event.path);
        let header_event = is_legacy_header_event(event, header);
        let target_path = (!header_event || include_headers)
            .then(|| aes_canonical_path(&event.path).as_str().to_owned());
        if !source_backed {
            changes.push(compatibility_change(
                "omitted",
                "AES_COMPAT_PROVENANCE_OMITTED",
                "span",
                "The local source span is omitted because it is not bound to an immutable portable origin.",
                Some(source_path.clone()),
                target_path.clone(),
            ));
        }
        changes.push(compatibility_change(
            "transformed",
            "AES_COMPAT_SOURCE_REPRESENTATION_REDUCED",
            "key,value",
            "Implementation-specific navigation fields and AST representation are reduced to portable AES fields.",
            Some(source_path.clone()),
            target_path.clone(),
        ));
        if header_event && !include_headers {
            changes.push(compatibility_change(
                "omitted",
                "AES_COMPAT_HEADER_EXCLUDED",
                "event",
                "The synthetic AEON header event is excluded by the default body-only projection.",
                Some(source_path),
                None,
            ));
            continue;
        }
        if header_event {
            changes.push(compatibility_change(
                "transformed",
                "AES_COMPAT_HEADER_PROJECTED",
                "path",
                "The recognized synthetic AEON header event is moved to the header address plane.",
                Some(source_path),
                target_path,
            ));
        }
    }

    for event in projected {
        let target_path = event.path.clone().or_else(|| event.header.clone());
        if source_backed {
            changes.push(compatibility_change(
                if event.span.is_some() {
                    "retained"
                } else {
                    "omitted"
                },
                if event.span.is_some() {
                    "AES_COMPAT_UTF8_BYTE_SPAN_RETAINED"
                } else {
                    "AES_COMPAT_PROVENANCE_RANGE_OMITTED"
                },
                "span",
                if event.span.is_some() {
                    "The native UTF-8 byte range is retained against the exact source artifact."
                } else {
                    "The exact source is identified, but this occurrence has no independently retained source range."
                },
                None,
                target_path.clone(),
            ));
        }
        if event.header.is_some() {
            changes.push(compatibility_change(
                "transformed",
                "AES_COMPAT_HEADER_PROJECTED",
                "header",
                "The recognized AEON header field is emitted in the header address plane.",
                None,
                target_path.clone(),
            ));
        }
        if target_path
            .as_deref()
            .is_some_and(|path| path.contains(".@"))
        {
            changes.push(compatibility_change(
                "transformed",
                "AES_COMPAT_ATTRIBUTE_FLATTENED",
                "attributes",
                "The nested implementation attribute entry is emitted as an ordinary flat AES event.",
                None,
                target_path.clone(),
            ));
        }
        if event.datatype.is_some() {
            changes.push(compatibility_change(
                "transformed",
                "AES_COMPAT_DATATYPE_EXPANDED",
                "datatype",
                "The combined datatype descriptor is expanded into datatype, generics, and clarifiers.",
                None,
                target_path,
            ));
        }
    }
    changes
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CompileOptions, legacy::compile};

    // These compatibility fixtures exercise the previous source grammar.
    fn compile_to_telex(source: &str, mut options: CompileToTelexOptions) -> CompileToTelexResult {
        options.compile.grammar = crate::SourceGrammar::Legacy;
        super::compile_to_telex(source, options)
    }

    fn project(source: &str) -> Vec<PortableAesEvent> {
        let result = compile(
            source,
            CompileOptions {
                max_attribute_depth: 8,
                ..CompileOptions::default()
            },
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        project_portable_events(&result.events)
    }

    #[test]
    fn control_keys_project_nodes_attributes_and_references_without_panicking() {
        for byte in 0_u8..32 {
            let key = format!("z{}", char::from(byte));
            let quoted = serde_json::to_string(&key).expect("JSON key");
            let path = format!("$.[{quoted}]");
            let events = project(&format!(
                "<{quoted}@{{{quoted}=1}}(<inner(\"leaf\")>)>\ncopy=~[{quoted}][0][0]\npointer=~>[{quoted}].@.[{quoted}]"
            ));
            assert_eq!(events[0].path, path);
            assert_eq!(events[1].path, format!("{path}.@.[{quoted}]"));
            assert!(
                events
                    .iter()
                    .any(|event| event.path == format!("{path}[0][0]"))
            );
            assert_eq!(
                events[events.len() - 2].value,
                Some(format!("{path}[0][0]"))
            );
            assert_eq!(
                events.last().expect("pointer").value,
                Some(format!("{path}.@.[{quoted}]"))
            );
        }
    }

    #[test]
    fn named_legacy_adapter_returns_an_explicit_conversion_report() {
        let result = compile(
            "<a@{role = \"root\"}(\"child\")>\ncopy = ~a[0]\nitems:list<int> = [1]",
            CompileOptions {
                max_attribute_depth: 8,
                ..CompileOptions::default()
            },
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let converted = adapt_rust_assignment_events_to_portable_aes(
            &result.events,
            &PortableAesCompatibilityOptions::default(),
        )
        .expect("portable adaptation");
        assert_eq!(
            converted.report.source_contract,
            RUST_ASSIGNMENT_EVENTS_CONTRACT_V0
        );
        assert_eq!(converted.report.target_contract, "aes.events.v1");
        assert_eq!(converted.report.adapter, RUST_PORTABLE_AES_ADAPTER_V0);
        assert_eq!(converted.report.profile, "aes.complete.v1");
        assert_eq!(converted.report.projection, None);
        assert!(converted.report.semantic_lossless);
        assert!(!converted.report.record_lossless);
        assert!(!converted.report.provenance_lossless);
        assert!(converted.events.iter().all(|event| event.span.is_none()));
        let codes = converted
            .report
            .changes
            .iter()
            .map(|change| change.code)
            .collect::<HashSet<_>>();
        for expected in [
            "AES_COMPAT_ATTRIBUTE_FLATTENED",
            "AES_COMPAT_DATATYPE_EXPANDED",
            "AES_COMPAT_PROVENANCE_OMITTED",
        ] {
            assert!(codes.contains(expected), "missing {expected}: {codes:?}");
        }
    }

    #[test]
    fn named_legacy_adapter_keeps_headers_opt_in() {
        let source = "aeon:mode = \"transport\"\r\na = 1";
        let result = compile(source, CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let body = adapt_rust_assignment_events_to_portable_aes(
            &result.events,
            &PortableAesCompatibilityOptions {
                header: result.header.clone(),
                ..PortableAesCompatibilityOptions::default()
            },
        )
        .expect("body projection");
        assert_eq!(body.events.len(), 1);
        assert_eq!(body.events[0].path.as_deref(), Some("$.a"));
        assert!(
            body.report
                .changes
                .iter()
                .any(|change| change.code == "AES_COMPAT_HEADER_EXCLUDED")
        );
        let document = adapt_rust_assignment_events_to_portable_aes(
            &result.events,
            &PortableAesCompatibilityOptions {
                include_headers: true,
                header: result.header.clone(),
                ..PortableAesCompatibilityOptions::default()
            },
        )
        .expect("document projection");
        assert_eq!(document.report.projection, Some(AEON_DOCUMENT_PROJECTION));
        assert_eq!(
            document.events[0].header.as_deref(),
            Some("$.[\"aeon:mode\"]")
        );
        assert_eq!(document.events[1].path.as_deref(), Some("$.a"));

        let source_backed = adapt_rust_assignment_events_to_portable_aes(
            &result.events,
            &PortableAesCompatibilityOptions {
                include_headers: true,
                header: result.header.clone(),
                source_bytes: Some(source.as_bytes().to_vec()),
            },
        )
        .expect("source-backed document projection");
        assert_eq!(source_backed.events[0].span.as_deref(), Some("0:23"));
        assert_eq!(source_backed.events[1].span.as_deref(), Some("25:30"));
        assert!(source_backed.report.provenance_lossless);
    }

    #[test]
    fn document_projection_completes_structured_header_containers() {
        let source = concat!(
            "aeon:header = {\n",
            "  mode:string = \"transport\"\n",
            "  conventions = [\"one\", \"two\"]\n",
            "}\n",
            "a = 1\n",
        );
        let result = compile(source, CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let document = adapt_rust_assignment_events_to_portable_aes(
            &result.events,
            &PortableAesCompatibilityOptions {
                include_headers: true,
                header: result.header.clone(),
                ..PortableAesCompatibilityOptions::default()
            },
        )
        .expect("document projection");
        assert_eq!(
            document.events[..4]
                .iter()
                .map(|event| event.header.as_deref())
                .collect::<Vec<_>>(),
            vec![
                Some("$.[\"aeon:mode\"]"),
                Some("$.[\"aeon:conventions\"]"),
                Some("$.[\"aeon:conventions\"][0]"),
                Some("$.[\"aeon:conventions\"][1]"),
            ]
        );
        assert_eq!(
            document.events[..4]
                .iter()
                .map(|event| event.kind)
                .collect::<Vec<_>>(),
            vec![
                "StringLiteral",
                "ListNode",
                "StringLiteral",
                "StringLiteral"
            ]
        );
        assert_eq!(document.events[0].datatype.as_deref(), Some("string"));
        assert_eq!(document.events[4].path.as_deref(), Some("$.a"));
    }

    fn check_retained_header_identities(
        compiler: fn(&str, CompileOptions) -> crate::CompileResult,
    ) {
        let ordinary = compiler("a=1", CompileOptions::default());
        assert_eq!(
            format!("{:?}", ordinary.header.expect("valid regression fixture")),
            "HeaderFields { fields: {}, order: [], spans: {}, datatypes: {} }"
        );
        for include_header in [false, true] {
            for source in [
                "aeon:header={value\\head\\:number=1,items\\list\\=[\\entry\\=2]}\n\"aeon:value\"\\body\\=3",
                "aeon:mode\\head\\:string=\"transport\"\n\"aeon:value\"\\body\\=3",
            ] {
                let result = compiler(
                    source,
                    CompileOptions {
                        include_header,
                        ..CompileOptions::default()
                    },
                );
                assert!(result.errors.is_empty(), "{:?}", result.errors);
                if !include_header {
                    assert!(result.header.is_none());
                    continue;
                }
                let retained = result.header.as_ref().expect("valid regression fixture");
                assert!(format!("{retained:?}").contains("structural_ids:"));
                let field = if source.starts_with("aeon:header") {
                    "value"
                } else {
                    "mode"
                };
                assert_eq!(
                    retained.structural_ids.get(field).map(String::as_str),
                    Some("head")
                );
                let projected = adapt_rust_assignment_events_to_portable_aes(
                    &result.events,
                    &PortableAesCompatibilityOptions {
                        include_headers: true,
                        header: result.header,
                        ..PortableAesCompatibilityOptions::default()
                    },
                )
                .expect("valid regression fixture");
                let address = format!("$.[\"aeon:{field}\"]");
                let event = projected
                    .events
                    .iter()
                    .find(|e| e.header.as_deref() == Some(&address))
                    .expect("valid regression fixture");
                assert_eq!(event.identity.as_deref(), Some("head"));
                assert_eq!(
                    event.datatype.as_deref(),
                    Some(if field == "value" { "number" } else { "string" })
                );
                let body = projected
                    .events
                    .iter()
                    .find(|e| e.path.as_deref() == Some("$.[\"aeon:value\"]"))
                    .expect("valid regression fixture");
                assert_eq!(body.identity.as_deref(), Some("body"));
                if field == "value" {
                    assert_eq!(
                        projected
                            .events
                            .iter()
                            .find(|e| e.header.as_deref() == Some("$.[\"aeon:items\"]"))
                            .expect("valid regression fixture")
                            .identity
                            .as_deref(),
                        Some("list")
                    );
                    assert_eq!(
                        projected
                            .events
                            .iter()
                            .find(|e| e.header.as_deref() == Some("$.[\"aeon:items\"][0]"))
                            .expect("valid regression fixture")
                            .identity
                            .as_deref(),
                        Some("entry")
                    );
                }
            }
        }
        let duplicate = compiler(
            "aeon:header={value\\same\\=1}\nbody\\same\\=2",
            CompileOptions::default(),
        );
        assert!(
            duplicate
                .errors
                .iter()
                .any(|e| e.code == "DUPLICATE_STRUCTURAL_IDENTITY")
        );
    }

    #[test]
    fn retained_header_identities_survive_projection_and_keep_document_uniqueness() {
        check_retained_header_identities(compile);
    }

    #[cfg(feature = "sofia")]
    #[test]
    fn sofia_retained_header_identities_survive_projection_and_keep_document_uniqueness() {
        check_retained_header_identities(crate::compile_sofia);
    }

    fn shapes(events: &[PortableAesEvent]) -> Vec<(&str, &str, Option<&str>)> {
        events
            .iter()
            .map(|event| (event.path.as_str(), event.kind, event.identity.as_deref()))
            .collect()
    }

    #[test]
    fn retains_node_and_child_identities_at_direct_paths() {
        let source = r#"<a\NODE\(\CHILD\ = "value")>"#;
        let events = project(source);
        assert_eq!(
            shapes(&events),
            vec![
                ("$.a", "NodeLiteral", Some("NODE")),
                ("$.a[0]", "StringLiteral", Some("CHILD")),
            ]
        );
        assert_eq!(events[0].value, None);
        assert_eq!(events[0].tag.as_deref(), Some("a"));
        let span = events[0].span.expect("node span");
        assert_eq!(&source[span.start.offset..span.end.offset], source);
    }

    #[test]
    fn preserves_reference_targets_inside_attribute_node_children() {
        let events = project("a@{<x(1, ~a.@.x[0])>} = 1\ncopy = ~a.@.x[0]");
        let nested_reference = events
            .iter()
            .find(|event| event.path == "$.a.@.x[1]")
            .expect("nested backward reference");
        assert_eq!(nested_reference.value.as_deref(), Some("$.a.@.x[0]"));
        let external_reference = events
            .iter()
            .find(|event| event.path == "$.copy")
            .expect("external reference");
        assert_eq!(external_reference.value.as_deref(), Some("$.a.@.x[0]"));

        let forward = compile(
            "a@{<x(~a.@.x[1], 1)>} = 1",
            CompileOptions {
                max_attribute_depth: 8,
                ..CompileOptions::default()
            },
        );
        assert_eq!(forward.errors.len(), 1, "{:?}", forward.errors);
        assert_eq!(forward.errors[0].code, "FORWARD_REFERENCE");
    }

    #[test]
    fn node_record_span_covers_the_full_declaration() {
        let source = "<a:node\n(\"value\")>";
        let events = project(source);
        let node = events
            .iter()
            .find(|event| event.path == "$.a")
            .expect("node");
        let span = node.span.expect("node span");
        assert_eq!(&source[span.start.offset..span.end.offset], source);
    }

    #[test]
    fn retains_exact_utf8_byte_ranges_and_unicode_scalar_columns() {
        let source = concat!(
            "\u{feff}",
            r#"<a\NODE\@{role = "café"}:node("😀")>"#,
            "\r\n",
            "b = \"nai\u{308}ve\"",
        );
        let result = compile(
            source,
            CompileOptions {
                max_attribute_depth: 8,
                ..CompileOptions::default()
            },
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.source, source);
        assert_eq!(result.events[0].span.start.offset, 3);
        assert_eq!(result.events[0].span.start.column, 2);
        let b_event = result
            .events
            .iter()
            .find(|event| format_path(&event.path) == "$.b")
            .expect("b event");
        assert_eq!(b_event.span.start.offset, 44);
        assert_eq!(b_event.span.start.line, 2);
        assert_eq!(b_event.span.start.column, 1);

        let projected = project_portable_events(&result.events);
        let node = projected
            .iter()
            .find(|event| event.path == "$.a")
            .expect("node");
        let node_span = node.span.expect("node span");
        assert_eq!((node_span.start.offset, node_span.end.offset), (3, 42));
        assert_eq!(node_span.start.column, 2);
        let role = projected
            .iter()
            .find(|event| event.path == "$.a.@.role")
            .expect("role attribute");
        assert_eq!(
            role.span.map(|span| (span.start.offset, span.end.offset)),
            Some((13, 27))
        );

        let converted = adapt_rust_assignment_events_to_portable_aes(
            &result.events,
            &PortableAesCompatibilityOptions {
                source_bytes: Some(source.as_bytes().to_vec()),
                ..PortableAesCompatibilityOptions::default()
            },
        )
        .expect("source-backed projection");
        let origin = create_source_context(source.as_bytes())
            .expect("origin")
            .origin;
        assert!(
            converted
                .events
                .iter()
                .all(|event| event.origin.as_deref() == Some(origin.as_str()))
        );
        assert_eq!(converted.events[0].span.as_deref(), Some("3:42"));
        assert_eq!(converted.events[1].span.as_deref(), Some("13:27"));
        assert_eq!(converted.events[2].span, None);
        assert_eq!(converted.events[3].span.as_deref(), Some("44:57"));
        assert!(!converted.report.provenance_lossless);
        assert!(converted.report.changes.iter().any(|change| {
            change.code == "AES_COMPAT_PROVENANCE_RANGE_OMITTED"
                && change.target_path.as_deref() == Some("$.a[0]")
        }));
    }

    #[test]
    fn rejects_invalid_utf8_and_invalid_native_source_ranges() {
        let source = "a = \"😀\"";
        let result = compile(source, CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);

        let invalid_utf8 = adapt_rust_assignment_events_to_portable_aes(
            &result.events,
            &PortableAesCompatibilityOptions {
                source_bytes: Some(vec![0xff]),
                ..PortableAesCompatibilityOptions::default()
            },
        )
        .expect_err("invalid UTF-8 must fail");
        assert_eq!(invalid_utf8.code, "AES_SOURCE_INVALID_UTF8");

        let mut invalid_events = result.events.clone();
        invalid_events[0].span.end.offset = 99;
        let invalid_range = adapt_rust_assignment_events_to_portable_aes(
            &invalid_events,
            &PortableAesCompatibilityOptions {
                source_bytes: Some(source.as_bytes().to_vec()),
                ..PortableAesCompatibilityOptions::default()
            },
        )
        .expect_err("out-of-range span must fail");
        assert_eq!(invalid_range.code, "AES_COMPAT_SOURCE_RANGE_INVALID");
    }

    #[test]
    fn distinguishes_datetime_and_wtc_representation_kinds() {
        let events = project("ordinary = 2025-01-01T09:30Z\nworld = 2025-01-01T09:30&local");
        assert_eq!(events[0].kind, "DateTimeLiteral");
        assert_eq!(events[1].kind, "WTCDateTimeLiteral");
    }

    #[test]
    fn expands_nested_nodes_and_reference_targets() {
        let events = project("<a(<inner(\"leaf\")>)>\ncopy = ~a[0]\nalias = ~>a[0]");
        let paths = events
            .iter()
            .map(|event| (event.path.as_str(), event.kind))
            .collect::<Vec<_>>();
        assert_eq!(
            &paths[..3],
            &[
                ("$.a", "NodeLiteral"),
                ("$.a[0]", "NodeLiteral"),
                ("$.a[0][0]", "StringLiteral"),
            ]
        );
        assert_eq!(events[3].value.as_deref(), Some("$.a[0]"));
        assert_eq!(events[4].value.as_deref(), Some("$.a[0]"));
    }

    #[test]
    fn flattens_attributes_in_source_preorder() {
        let events = project(
            r#"<a\ROOT\@{x\X\@{deep\D\ = 3} = { b\B\ = 2 }, role\R\ = "button"}(\CHILD\@{unit\U\ = "cm"} = "value")>"#,
        );
        assert_eq!(
            shapes(&events),
            vec![
                ("$.a", "NodeLiteral", Some("ROOT")),
                ("$.a.@.x", "ObjectNode", Some("X")),
                ("$.a.@.x.@.deep", "NumberLiteral", Some("D")),
                ("$.a.@.x.b", "NumberLiteral", Some("B")),
                ("$.a.@.role", "StringLiteral", Some("R")),
                ("$.a[0]", "StringLiteral", Some("CHILD")),
                ("$.a[0].@.unit", "StringLiteral", Some("U")),
            ]
        );
    }

    #[test]
    fn expands_nodes_and_quoted_members_inside_attribute_space() {
        let events = project(r#"a@{<"x.y"\NODE\(\CHILD\ = "value")>} = 1"#);
        assert_eq!(
            events
                .iter()
                .map(|event| event.path.as_str())
                .collect::<Vec<_>>(),
            vec!["$.a", "$.a.@.[\"x.y\"]", "$.a.@.[\"x.y\"][0]",]
        );
    }

    #[test]
    fn preserves_attribute_declaration_order() {
        let events = project("a@{z = 1, a = 2} = 0");
        assert_eq!(
            events
                .iter()
                .map(|event| event.path.as_str())
                .collect::<Vec<_>>(),
            vec!["$.a", "$.a.@.z", "$.a.@.a"]
        );
    }

    #[test]
    fn compiles_to_telex_without_changing_the_native_compile_api() {
        let result = compile_to_telex(
            "aeon:mode = \"transport\"\na:list<int> = [2, 3]",
            CompileToTelexOptions::default(),
        );
        assert!(
            result.compile.errors.is_empty(),
            "{:?}",
            result.compile.errors
        );
        assert_eq!(result.records.len(), 3);
        let telex = result.telex.expect("encoded Telex");
        assert!(telex.starts_with("telex.aes=1\n"));
        assert!(
            telex.contains("path=$.a\nkind=ListNode\ndatatype=list<int>"),
            "{telex}"
        );
    }

    #[test]
    fn direct_body_telex_projection_matches_the_named_compatibility_adapter() {
        let source = concat!(
            "<a\\NODE\\@{role = \"root\"}(\"child\")>\n",
            "copy = ~a[0]\n",
            "items:list<int> = [1, 2]\n",
            "metadata = { enabled = true }",
        );
        let result = compile(
            source,
            CompileOptions {
                max_attribute_depth: 8,
                ..CompileOptions::default()
            },
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let options = ExportTelexOptions::default();
        let direct = project_telex_records(&result.events, &options).expect("direct projection");
        let compatibility = project_telex_records_via_compatibility(&result.events, &options)
            .expect("compatibility projection");
        assert_eq!(direct, compatibility);
    }

    #[test]
    fn typed_body_export_matches_extensible_telex_record_encoding() {
        let source = concat!(
            "<a\\NODE\\@{role = \"root\"}(\"child\")>\n",
            "copy = ~a[0]\n",
            "items:list<int> = [1, 2]\n",
            "metadata = { enabled = true }",
        );
        let result = compile(
            source,
            CompileOptions {
                max_attribute_depth: 8,
                ..CompileOptions::default()
            },
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let options = ExportTelexOptions::default();
        let typed = export_telex_legacy(&result.events, &options).expect("typed AES export");
        let extensible = project_telex_records(&result.events, &options)
            .and_then(|records| {
                encode_telex_with_projection_and_limits(
                    &records,
                    options.profile.as_deref(),
                    options.projection.as_deref(),
                    &options.limits,
                )
            })
            .expect("extensible Telex record export");
        assert_eq!(typed, extensible);
    }

    #[test]
    fn owned_telex_export_matches_borrowed_fast_and_fallback_paths() {
        let options = ExportTelexOptions::default();
        let wide = format!(
            "items:list<int> = [{}]",
            (0..MIN_TAKEN_AES_EVENT_RECORDS)
                .map(|index| index.to_string())
                .collect::<Vec<_>>()
                .join(",")
        );
        let wide_node = format!(
            "<row:node({})>",
            (0..MIN_TAKEN_AES_EVENT_RECORDS)
                .map(|index| index.to_string())
                .collect::<Vec<_>>()
                .join(",")
        );
        for source in [
            wide.as_str(),
            wide_node.as_str(),
            "<a\\NODE\\@{role = \"root\"}(\"child\")>",
        ] {
            let result = compile(
                source,
                CompileOptions {
                    max_attribute_depth: 8,
                    ..CompileOptions::default()
                },
            );
            assert!(result.errors.is_empty(), "{:?}", result.errors);
            let borrowed = export_telex_legacy(&result.events, &options).expect("borrowed export");
            let owned = export_telex_owned(result.events, &options).expect("owned export");
            assert_eq!(owned, borrowed, "owned export drift for {source}");
        }
    }

    #[test]
    fn taken_aes_projection_moves_scalar_children_beside_a_node() {
        let source = format!(
            "<row:node({})>",
            (0..MIN_TAKEN_AES_EVENT_RECORDS)
                .map(|index| index.to_string())
                .collect::<Vec<_>>()
                .join(",")
        );
        let mut events = compile(&source, CompileOptions::default()).events;
        let borrowed = project_aes_event_records(&events).expect("legacy kinds");
        let taken = project_aes_event_records_taken(&mut events).expect("legacy kinds");

        assert_eq!(taken, borrowed);
        assert!(matches!(
            unwrap_typed_value(&events[0].value),
            Value::NodeLiteral { .. }
        ));
        assert!(events.iter().skip(1).all(|event| matches!(
            unwrap_typed_value(&event.value),
            Value::NumberLiteral { raw } if raw.is_empty()
        )));
    }

    #[test]
    fn compiles_to_telex_with_exact_source_backed_provenance() {
        let source = "\u{feff}answer = \"😀\"";
        let result = compile_to_telex(
            source,
            CompileToTelexOptions {
                telex: ExportTelexOptions {
                    source_bytes: Some(source.as_bytes().to_vec()),
                    ..ExportTelexOptions::default()
                },
                ..CompileToTelexOptions::default()
            },
        );
        assert!(
            result.compile.errors.is_empty(),
            "{:?}",
            result.compile.errors
        );
        assert!(result.encode_error.is_none(), "{:?}", result.encode_error);
        assert_eq!(
            result.records[0].get("origin"),
            Some("sha256:c1c6f9dfcbb991dadfd099abb19a091d85e5f1e2b722634dfb83e56f73f57a18")
        );
        assert_eq!(result.records[0].get("span"), Some("3:18"));
        let telex = result.telex.expect("encoded Telex");
        assert!(telex.contains("origin=sha256:"), "{telex}");
        assert!(telex.contains("span=3:18"), "{telex}");
    }

    #[test]
    fn compile_to_telex_rejects_a_different_source_artifact() {
        let result = compile_to_telex(
            "answer = 1",
            CompileToTelexOptions {
                telex: ExportTelexOptions {
                    source_bytes: Some(b"answer = 2".to_vec()),
                    ..ExportTelexOptions::default()
                },
                ..CompileToTelexOptions::default()
            },
        );
        assert_eq!(
            result.encode_error.map(|error| error.code),
            Some("AES_COMPAT_SOURCE_MISMATCH")
        );
        assert!(result.records.is_empty());
        assert!(result.telex.is_none());
    }

    #[test]
    fn exposes_datatype_generics_and_clarifiers_as_separate_event_components() {
        let events = project("a:list<int> = [2]\nb:sep[\".\"] = ^one.two");
        assert_eq!(events[0].datatype.as_deref(), Some("list"));
        assert!(matches!(
            events[0].generics.as_slice(),
            [GenericArgument::Datatype(datatype)] if datatype.datatype == "int"
        ));
        let separator = events
            .iter()
            .find(|event| event.path == "$.b")
            .expect("separator event");
        assert_eq!(separator.datatype.as_deref(), Some("sep"));
        assert!(matches!(
            separator.clarifiers.as_slice(),
            [DatatypeClarifier { kind: aes_telex::ClarifierKind::StringLiteral, value }] if value == "."
        ));
    }

    #[test]
    fn canonicalizes_hex_values_for_portable_aes() {
        let result = compile("color:hex = #FF_00_aA", CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let records = project_telex_records(&result.events, &ExportTelexOptions::default())
            .expect("Telex projection");
        assert_eq!(records[0].get("kind"), Some("HexLiteral"));
        assert_eq!(records[0].get("value"), Some("ff00aa"));
        let validation = aes_telex::validate_telex_records_with_projection_and_limits(
            &records,
            "aes.complete.v1",
            None,
            &[],
            &TelexLimits::default(),
        );
        assert!(validation.valid, "{:?}", validation.diagnostics);
    }

    #[test]
    fn complete_exports_reject_header_only_reference_targets_without_partial_output() {
        for marker in ["~", "~>"] {
            let source = format!(
                "aeon:header={{x={{leaf=1}}}}\n\"aeon:x\"=2\ncopy={marker}[\"aeon:x\"].leaf"
            );
            for include_headers in [false, true] {
                let result = compile_to_telex(
                    &source,
                    CompileToTelexOptions {
                        telex: ExportTelexOptions {
                            include_headers,
                            ..ExportTelexOptions::default()
                        },
                        ..CompileToTelexOptions::default()
                    },
                );
                assert_eq!(result.compile.errors[0].code, "MISSING_REFERENCE_TARGET");
                assert!(result.encode_error.is_none());
                assert!(result.telex.is_none() && result.records.is_empty());
            }
        }
    }

    #[test]
    fn header_isolation_preserves_body_targets_partial_streams_and_limits() {
        let source = "aeon:header={x={leaf=1}}\n\"aeon:x\"={leaf=2}\ncopy=~>[\"aeon:x\"].leaf";
        let result = compile_to_telex(
            source,
            CompileToTelexOptions {
                telex: ExportTelexOptions {
                    include_headers: true,
                    ..ExportTelexOptions::default()
                },
                ..CompileToTelexOptions::default()
            },
        );
        assert!(
            result.compile.errors.is_empty() && result.encode_error.is_none(),
            "{result:?}"
        );
        let source = "aeon:header={x={leaf=1}}\n\"aeon:x\"=2\ncopy=~>[\"aeon:x\"].leaf";
        let partial = compile_to_telex(
            source,
            CompileToTelexOptions {
                telex: ExportTelexOptions {
                    profile: Some(String::from("aes.partial.v1")),
                    ..ExportTelexOptions::default()
                },
                ..CompileToTelexOptions::default()
            },
        );
        assert_eq!(partial.compile.errors[0].code, "MISSING_REFERENCE_TARGET");
        assert!(partial.telex.is_none() && partial.records.is_empty());
        // Caller-supplied raw partial events can still refer to an external body.
        let mut external = compile("copy=1", crate::CompileOptions::default()).events;
        external[0].value = Value::PointerReference {
            segments: vec![crate::ReferenceSegment::Key(String::from("aeon:external"))],
            span: external[0].span,
        };
        assert!(
            export_telex_legacy(
                &external,
                &ExportTelexOptions {
                    profile: Some(String::from("aes.partial.v1")),
                    ..ExportTelexOptions::default()
                }
            )
            .is_ok()
        );
        let mut options = CompileToTelexOptions::default();
        options.telex.limits.max_events = 0;
        let limited = compile_to_telex("body=1", options);
        assert_eq!(
            limited.encode_error.expect("limit error").code,
            "TELEX_LIMIT_EXCEEDED"
        );
    }

    #[test]
    fn borrowed_and_owned_typed_exports_reject_missing_body_targets() {
        let mut source = String::from("aeon:header={x=1}\ncopy=1\n");
        for i in 0..MIN_TAKEN_AES_EVENT_RECORDS {
            source.push_str(&format!("v{i}={i}\n"));
        }
        let mut compiled = compile(&source, crate::CompileOptions::default());
        assert!(compiled.errors.is_empty(), "{:?}", compiled.errors);
        compiled.events[0].value = Value::PointerReference {
            segments: vec![crate::ReferenceSegment::Key(String::from("aeon:x"))],
            span: compiled.events[0].span,
        };
        let options = ExportTelexOptions {
            profile: Some(String::from("aes.complete.v1")),
            ..ExportTelexOptions::default()
        };
        for encoded in [
            export_telex_legacy(&compiled.events, &options),
            export_telex_owned(compiled.events, &options),
        ] {
            let wire = encoded.expect("wire encoding");
            let validation = aes_telex::validate_telex(&wire, &[]).expect("valid framing");
            assert!(!validation.valid);
            assert_eq!(
                validation.diagnostics[0].code,
                "AES_MISSING_REFERENCE_TARGET"
            );
        }
    }

    #[test]
    fn exports_headers_only_under_the_document_projection() {
        let result = compile_to_telex(
            "aeon:mode = \"transport\"\na = 1",
            CompileToTelexOptions {
                telex: ExportTelexOptions {
                    include_headers: true,
                    ..ExportTelexOptions::default()
                },
                ..CompileToTelexOptions::default()
            },
        );
        let telex = result.telex.expect("encoded Telex");
        assert!(telex.contains("projection=aeon.document.v1"));
        assert!(telex.contains("header=$.mode"), "{telex}");
    }

    #[test]
    fn revised_document_headers_preserve_shortcuts_literals_and_empty_members() {
        let project = |source| {
            let result = compile_to_telex(
                source,
                CompileToTelexOptions {
                    telex: ExportTelexOptions {
                        include_headers: true,
                        ..ExportTelexOptions::default()
                    },
                    ..CompileToTelexOptions::default()
                },
            );
            assert!(
                result.compile.errors.is_empty(),
                "{:?}",
                result.compile.errors
            );
            assert!(result.telex.is_some(), "{:?}", result.encode_error);
            result
        };
        let shortcut = project("aeon:poem = 1");
        let structured = project("aeon:header = { poem = 1 }");
        assert_eq!(shortcut.records, structured.records);
        assert_eq!(shortcut.records[0].get("header"), Some("$.poem"));

        let empty = project("aeon:header = { \"\" = 1 }");
        assert_eq!(empty.records[0].get("header"), Some("$.[\"\"]"));

        let distinct = project("aeon:header = { <extra>, <\"aeon:extra\"> }\n\"aeon:extra\" = 1");
        assert_eq!(distinct.records[0].get("header"), Some("$.extra"));
        assert_eq!(distinct.records[0].get("tag"), Some("extra"));
        assert_eq!(
            distinct.records[1].get("header"),
            Some("$.[\"aeon:extra\"]")
        );
        assert_eq!(distinct.records[1].get("tag"), Some("aeon:extra"));
        assert_eq!(distinct.records[2].get("path"), Some("$.[\"aeon:extra\"]"));

        let legacy = project_telex_records_legacy(
            &structured.compile.events,
            &ExportTelexOptions {
                include_headers: true,
                header: structured.compile.header,
                ..ExportTelexOptions::default()
            },
        )
        .expect("explicit legacy projection");
        assert_eq!(legacy[0].get("header"), Some("$.[\"aeon:poem\"]"));
    }

    #[test]
    fn same_name_quoted_aeon_prefix_key_remains_in_the_body_plane() {
        let result = compile_to_telex(
            "aeon:mode = \"transport\"\n\"aeon:mode\" = 1",
            CompileToTelexOptions {
                telex: ExportTelexOptions {
                    include_headers: true,
                    ..ExportTelexOptions::default()
                },
                ..CompileToTelexOptions::default()
            },
        );
        assert!(
            result.compile.errors.is_empty(),
            "{:?}",
            result.compile.errors
        );
        assert_eq!(result.compile.events.len(), 1);
        assert_eq!(result.compile.events[0].key, "aeon:mode");
        assert_eq!(
            result.compile.events[0].source_plane,
            crate::SourcePlane::Body
        );
        let telex = result.telex.expect("encoded Telex");
        assert!(telex.contains("header=$.mode"), "{telex}");
        assert!(telex.contains("path=$.[\"aeon:mode\"]"), "{telex}");
    }
}
