#![allow(clippy::too_many_arguments)]

mod portable_json;

pub use portable_json::{FinalizePortableJsonOptions, finalize_portable_json};

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use aeon_core::{
    AssignmentEvent, AttributeValue, CompileOptions, Diagnostic, HeaderFields, NullLiteralMode,
    RadixBaseResolution, ReferenceSegment, SourcePlane, Span, Value, compile, format_path,
    normalize_number_literal, radix_digit_value, resolve_radix_base_from_datatype,
};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value as JsonValue, json};

fn canonical_datatype_name(name: &str) -> &str {
    name
}

fn ordered_header_fields(header: &HeaderFields) -> Vec<(&str, &Value)> {
    let mut fields = Vec::with_capacity(header.fields.len());
    let mut seen = BTreeSet::new();
    for key in header.order.iter().chain(header.fields.keys()) {
        if !seen.insert(key.as_str()) {
            continue;
        }
        if let Some(value) = header.fields.get(key) {
            fields.push((key.as_str(), value));
        }
    }
    fields
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FinalizeMode {
    Strict,
    Loose,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Materialization {
    All,
    Projected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FinalizeScope {
    Payload,
    Header,
    Full,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinalizeOptions {
    pub mode: FinalizeMode,
    pub materialization: Materialization,
    pub include_paths: Vec<String>,
    pub scope: FinalizeScope,
    pub header: Option<HeaderFields>,
    pub max_materialized_weight: Option<usize>,
    pub max_reference_depth: Option<usize>,
}

impl Default for FinalizeOptions {
    fn default() -> Self {
        Self {
            mode: FinalizeMode::Strict,
            materialization: Materialization::All,
            include_paths: Vec::new(),
            scope: FinalizeScope::Payload,
            header: None,
            max_materialized_weight: None,
            max_reference_depth: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinalizeMeta {
    pub errors: Vec<Diagnostic>,
    pub warnings: Vec<Diagnostic>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FinalizeJsonResult {
    pub document: JsonValue,
    pub meta: FinalizeMeta,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinalizedEntry {
    pub path: String,
    pub value: Value,
    pub span: Span,
    pub datatype: Option<String>,
    pub annotations: BTreeMap<String, AttributeValue>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinalizedMap {
    pub entries: Vec<FinalizedEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinalizeMapResult {
    pub document: FinalizedMap,
    pub meta: FinalizeMeta,
}

type NumberCheck = fn(&str, &str) -> bool;
type LiteralCheck = fn(&str, &Value) -> Option<&'static str>;

struct MaterializationTracker {
    check_number: Option<NumberCheck>,
    check_literal: Option<LiteralCheck>,
    max_materialized_weight: Option<usize>,
    max_reference_depth: Option<usize>,
    materialized_weight: usize,
    materialized_weight_cache: BTreeMap<String, usize>,
    active_clone_paths: Vec<String>,
}

impl MaterializationTracker {
    fn new(max_materialized_weight: Option<usize>, max_reference_depth: Option<usize>) -> Self {
        Self {
            check_number: None,
            check_literal: None,
            max_materialized_weight,
            max_reference_depth,
            materialized_weight: 0,
            materialized_weight_cache: BTreeMap::new(),
            active_clone_paths: Vec::new(),
        }
    }
}

#[derive(Debug)]
pub enum MaterializeError {
    Compile(Vec<Diagnostic>),
    Finalize(FinalizeMeta),
    Deserialize(serde_json::Error),
}

impl fmt::Display for MaterializeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Compile(errors) => {
                write!(f, "AEON compile failed with {} error(s)", errors.len())
            }
            Self::Finalize(meta) => write!(
                f,
                "AEON finalize failed with {} error(s)",
                meta.errors.len()
            ),
            Self::Deserialize(error) => {
                write!(f, "failed to deserialize finalized AEON document: {error}")
            }
        }
    }
}

impl std::error::Error for MaterializeError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Deserialize(error) => Some(error),
            Self::Compile(_) | Self::Finalize(_) => None,
        }
    }
}

pub fn finalize_into<T: DeserializeOwned>(
    events: &[AssignmentEvent],
    options: FinalizeOptions,
) -> Result<T, MaterializeError> {
    let finalized = finalize_json(events, options);
    if !finalized.meta.errors.is_empty() {
        return Err(MaterializeError::Finalize(finalized.meta));
    }
    serde_json::from_value(finalized.document).map_err(MaterializeError::Deserialize)
}

pub fn from_aeon_str<T: DeserializeOwned>(
    source: &str,
    compile_options: CompileOptions,
    finalize_options: FinalizeOptions,
) -> Result<T, MaterializeError> {
    let compiled = compile(source, compile_options);
    if !compiled.errors.is_empty() {
        return Err(MaterializeError::Compile(compiled.errors));
    }
    finalize_into(&compiled.events, finalize_options)
}

#[must_use]
pub fn finalize_json(events: &[AssignmentEvent], options: FinalizeOptions) -> FinalizeJsonResult {
    finalize_json_with_literal_checks(events, options, None, None)
}

/// Check parsed number lexemes at their output paths, before JSON coercion.
/// Cloned values are checked at the receiving path.
#[must_use]
pub fn finalize_json_with_number_check(
    events: &[AssignmentEvent],
    options: FinalizeOptions,
    check_number: fn(&str, &str) -> bool,
) -> FinalizeJsonResult {
    finalize_json_with_literal_checks(events, options, Some(check_number), None)
}

/// Check number lexemes and literal kinds at their receiving paths before
/// JSON conversion erases their source representation.
#[must_use]
pub fn finalize_json_with_literal_checks(
    events: &[AssignmentEvent],
    options: FinalizeOptions,
    check_number: Option<NumberCheck>,
    check_literal: Option<LiteralCheck>,
) -> FinalizeJsonResult {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let mut active_paths = BTreeSet::new();
    let mut tracker =
        MaterializationTracker::new(options.max_materialized_weight, options.max_reference_depth);
    tracker.check_number = check_number;
    tracker.check_literal = check_literal;
    let projection = Projection::new(options.materialization, options.include_paths.clone());
    let path_values = index_event_values(events);

    let payload = if matches!(options.scope, FinalizeScope::Payload | FinalizeScope::Full) {
        payload_to_json(
            events,
            &projection,
            &path_values,
            options.mode,
            &mut errors,
            &mut warnings,
            &mut active_paths,
            &mut tracker,
        )
    } else {
        JsonValue::Object(Map::new())
    };

    let header = if matches!(options.scope, FinalizeScope::Header | FinalizeScope::Full) {
        header_to_json(
            options.header.as_ref(),
            &projection,
            &path_values,
            options.scope,
            options.mode,
            &mut errors,
            &mut warnings,
            &mut active_paths,
            &mut tracker,
        )
    } else {
        JsonValue::Object(Map::new())
    };

    let document = match options.scope {
        FinalizeScope::Payload => payload,
        FinalizeScope::Header => header,
        FinalizeScope::Full => json!({
            "header": header,
            "payload": payload,
        }),
    };

    FinalizeJsonResult {
        document,
        meta: FinalizeMeta { errors, warnings },
    }
}

#[must_use]
pub fn finalize_map(events: &[AssignmentEvent], options: FinalizeOptions) -> FinalizeMapResult {
    let projection = Projection::new(options.materialization, options.include_paths.clone());
    let mut seen = BTreeSet::new();
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let mut entries = Vec::new();

    if matches!(options.scope, FinalizeScope::Header | FinalizeScope::Full)
        && let Some(header) = options.header.as_ref()
    {
        for (key, value) in ordered_header_fields(header) {
            let path = match options.scope {
                FinalizeScope::Header => format!("$.{key}"),
                FinalizeScope::Full => format!("$.header.{key}"),
                FinalizeScope::Payload => continue,
            };
            if !projection.includes(&path) {
                continue;
            }
            push_map_entry(
                &mut seen,
                &mut entries,
                &mut errors,
                &mut warnings,
                options.mode,
                path,
                value.clone(),
                Span::zero(),
                None,
                BTreeMap::new(),
            );
        }
    }

    if matches!(options.scope, FinalizeScope::Payload | FinalizeScope::Full) {
        for event in events {
            if event.source_plane == SourcePlane::Header {
                continue;
            }
            let base = format_path(&event.path);
            let path = match options.scope {
                FinalizeScope::Payload => base,
                FinalizeScope::Full => format!("$.payload{}", &base[1..]),
                FinalizeScope::Header => continue,
            };
            if !projection.includes(&path) {
                continue;
            }
            push_map_entry(
                &mut seen,
                &mut entries,
                &mut errors,
                &mut warnings,
                options.mode,
                path,
                event.value.clone(),
                event.span,
                event.datatype.clone(),
                event.annotations.clone(),
            );
        }
    }

    FinalizeMapResult {
        document: FinalizedMap { entries },
        meta: FinalizeMeta { errors, warnings },
    }
}

#[must_use]
pub fn value_to_ast_json(value: &Value) -> JsonValue {
    match value {
        Value::TypedValue {
            structural_id,
            datatype,
            value,
            ..
        } => json!({
            "type": "TypedValue",
            "structuralId": structural_id,
            "datatype": datatype.as_ref().map(|name| json!({
                "type": "TypeAnnotation",
                "name": canonical_datatype_name(name),
            })),
            "value": value_to_ast_json(value),
        }),
        Value::NumberLiteral { raw } => json!({
            "type": "NumberLiteral",
            "raw": raw,
            "value": normalize_number_literal(raw),
        }),
        Value::InfinityLiteral { raw, .. } => json!({
            "type": "InfinityLiteral",
            "raw": raw,
            "value": raw,
        }),
        Value::NaNLiteral { raw, .. } => json!({
            "type": "NaNLiteral",
            "raw": raw,
            "value": raw,
        }),
        Value::NullLiteral { mode, value, raw } => json!({
            "type": "NullLiteral",
            "mode": match mode {
                NullLiteralMode::Reserved => "reserved",
                NullLiteralMode::Reason => "reason",
            },
            "raw": raw,
            "value": value,
        }),
        Value::ProseLiteral { value } => json!({"type":"ProseLiteral","value":value}),
        Value::StringLiteral {
            value,
            raw,
            delimiter,
            trimticks,
        } => {
            let mut object = Map::new();
            object.insert(
                String::from("type"),
                JsonValue::String(String::from("StringLiteral")),
            );
            object.insert(String::from("raw"), JsonValue::String(raw.clone()));
            object.insert(String::from("value"), JsonValue::String(value.clone()));
            object.insert(
                String::from("delimiter"),
                JsonValue::String(delimiter.to_string()),
            );
            if let Some(metadata) = trimticks {
                object.insert(
                    String::from("trimticks"),
                    json!({
                        "rawValue": metadata.raw_value,
                    }),
                );
            }
            JsonValue::Object(object)
        }
        Value::ToggleLiteral { raw } => json!({
            "type": "ToggleLiteral",
            "value": raw,
        }),
        Value::BooleanLiteral { raw } => json!({
            "type": "BooleanLiteral",
            "value": raw == "true",
            "raw": raw,
        }),
        Value::HexLiteral { value, raw } => json!({
            "type": "HexLiteral",
            "value": value,
            "raw": raw,
        }),
        Value::SeparatorLiteral { raw } => json!({
            "type": "SeparatorLiteral",
            "value": raw.trim_start_matches('^'),
            "raw": raw,
        }),
        Value::SymbolicLiteral { value, raw } => json!({
            "type": "SymbolicLiteral",
            "value": value,
            "raw": raw,
        }),
        Value::EncodingLiteral { raw } => json!({
            "type": "EncodingLiteral",
            "value": raw.trim_start_matches('&'),
            "raw": raw,
        }),
        Value::RadixLiteral { raw } => json!({
            "type": "RadixLiteral",
            "value": raw.trim_start_matches('%'),
            "raw": raw,
        }),
        Value::SansaAddressLiteral {
            address,
            raw,
            canonical,
        } => json!({
            "type": "SansaAddressLiteral",
            "raw": raw,
            "value": canonical,
            "canonical": canonical,
            "address": {
                "type": "SansaAddress",
                "root": match address.root {
                    aeon_core::SansaRoot::Absolute => "absolute",
                    aeon_core::SansaRoot::Contextual => "contextual",
                },
                "canonical": canonical,
                "isExact": address.is_exact,
            },
        }),
        Value::DateLiteral { raw } => json!({
            "type": "DateLiteral",
            "value": raw,
            "raw": raw,
        }),
        Value::DateTimeLiteral { raw } => json!({
            "type": if raw.contains('&') { "WTCDateTimeLiteral" } else { "DateTimeLiteral" },
            "value": raw,
            "raw": raw,
        }),
        Value::TimeLiteral { raw } => json!({
            "type": "TimeLiteral",
            "value": raw,
            "raw": raw,
        }),
        Value::NodeLiteral {
            raw,
            tag,
            structural_id,
            attributes,
            datatype,
            children,
            ..
        } => json!({
            "type": "NodeLiteral",
            "raw": raw,
            "tag": tag,
            "structuralId": structural_id,
            "datatype": datatype.as_ref().map(|name| json!({ "type": "TypeAnnotation", "name": canonical_datatype_name(name) })),
            "attributes": attributes.iter().map(attribute_entries_to_ast_json).collect::<Vec<_>>(),
            "children": children.iter().map(value_to_ast_json).collect::<Vec<_>>(),
        }),
        Value::ListNode { items } => json!({
            "type": "ListNode",
            "elements": items.iter().map(value_to_ast_json).collect::<Vec<_>>(),
        }),
        Value::TupleLiteral { items } => json!({
            "type": "TupleLiteral",
            "elements": items.iter().map(value_to_ast_json).collect::<Vec<_>>(),
        }),
        Value::ObjectNode { bindings } => json!({
            "type": "ObjectNode",
            "bindings": bindings.iter().map(|binding| {
                json!({
                    "type": "Binding",
                    "key": binding.key,
                    "datatype": binding.datatype,
                    "value": value_to_ast_json(&binding.value),
                })
            }).collect::<Vec<_>>(),
        }),
        Value::CloneReference { segments, .. } => json!({
            "type": "CloneReference",
            "path": reference_segments_json(segments),
        }),
        Value::PointerReference { segments, .. } => json!({
            "type": "PointerReference",
            "path": reference_segments_json(segments),
        }),
    }
}

fn header_to_json(
    header: Option<&HeaderFields>,
    projection: &Projection,
    path_values: &ReferenceTargets<'_>,
    scope: FinalizeScope,
    mode: FinalizeMode,
    errors: &mut Vec<Diagnostic>,
    warnings: &mut Vec<Diagnostic>,
    active_paths: &mut BTreeSet<String>,
    tracker: &mut MaterializationTracker,
) -> JsonValue {
    let mut object = Map::new();
    if let Some(header) = header {
        for (key, value) in ordered_header_fields(header) {
            let path = match scope {
                FinalizeScope::Header => format!("$.{key}"),
                FinalizeScope::Full => format!("$.header.{key}"),
                FinalizeScope::Payload => continue,
            };
            if !projection.includes(&path) {
                continue;
            }
            if is_reserved_key(key) {
                errors.push(
                    Diagnostic::new("FINALIZE_RESERVED_KEY", format!("Reserved key: {key}"))
                        .at_path(&path),
                );
                continue;
            }
            object.insert(
                key.to_owned(),
                value_to_json(
                    value,
                    &path,
                    projection,
                    path_values,
                    mode,
                    errors,
                    warnings,
                    None,
                    None,
                    active_paths,
                    tracker,
                ),
            );
        }
    }
    JsonValue::Object(object)
}

fn payload_to_json(
    events: &[AssignmentEvent],
    projection: &Projection,
    path_values: &ReferenceTargets<'_>,
    mode: FinalizeMode,
    errors: &mut Vec<Diagnostic>,
    warnings: &mut Vec<Diagnostic>,
    active_paths: &mut BTreeSet<String>,
    tracker: &mut MaterializationTracker,
) -> JsonValue {
    let mut document = Map::new();
    let mut attrs = Map::new();
    for event in events {
        if event.path.segments.len() != 2 {
            continue;
        }
        let path = format_path(&event.path);
        if !projection.includes(&path) {
            continue;
        }
        let key = &event.key;
        if is_reserved_key(key) {
            errors.push(
                Diagnostic::new("FINALIZE_RESERVED_KEY", format!("Reserved key: {key}"))
                    .at_path(&path),
            );
            continue;
        }
        document.insert(
            key.clone(),
            value_to_json(
                &event.value,
                &path,
                projection,
                path_values,
                mode,
                errors,
                warnings,
                event.datatype.as_deref(),
                Some(event.span),
                active_paths,
                tracker,
            ),
        );
        if let Some(attr_json) = merge_attribute_json(
            if event.annotations.is_empty() {
                None
            } else {
                Some(attributes_to_json(
                    &event.annotations,
                    &path,
                    projection,
                    path_values,
                    mode,
                    errors,
                    warnings,
                    active_paths,
                    tracker,
                ))
            },
            indexed_child_attributes_to_json(
                &event.value,
                &path,
                projection,
                path_values,
                mode,
                errors,
                warnings,
                active_paths,
                tracker,
            ),
        ) {
            attrs.insert(key.clone(), attr_json);
        }
    }
    if !attrs.is_empty() {
        document.insert(String::from("@"), JsonValue::Object(attrs));
    }
    JsonValue::Object(document)
}

fn value_to_json(
    value: &Value,
    path: &str,
    projection: &Projection,
    path_values: &ReferenceTargets<'_>,
    mode: FinalizeMode,
    errors: &mut Vec<Diagnostic>,
    warnings: &mut Vec<Diagnostic>,
    datatype: Option<&str>,
    source_span: Option<Span>,
    active_paths: &mut BTreeSet<String>,
    tracker: &mut MaterializationTracker,
) -> JsonValue {
    value_to_json_with_active_key(
        value,
        path,
        path,
        projection,
        path_values,
        mode,
        errors,
        warnings,
        datatype,
        source_span,
        active_paths,
        tracker,
    )
}

fn value_to_json_with_active_key(
    value: &Value,
    path: &str,
    active_key: &str,
    projection: &Projection,
    path_values: &ReferenceTargets<'_>,
    mode: FinalizeMode,
    errors: &mut Vec<Diagnostic>,
    warnings: &mut Vec<Diagnostic>,
    datatype: Option<&str>,
    source_span: Option<Span>,
    active_paths: &mut BTreeSet<String>,
    tracker: &mut MaterializationTracker,
) -> JsonValue {
    if let Value::TypedValue {
        datatype, value, ..
    } = value
    {
        return value_to_json_with_active_key(
            value,
            path,
            active_key,
            projection,
            path_values,
            mode,
            errors,
            warnings,
            datatype.as_deref(),
            source_span,
            active_paths,
            tracker,
        );
    }

    // A clone is checked when its target arrives at this same output path.
    if !matches!(value, Value::CloneReference { .. })
        && let Some(message) = tracker.check_literal.and_then(|check| check(path, value))
    {
        errors.push(
            Diagnostic::new("FINALIZE_LITERAL_CHECK", format!("{message} at '{path}'"))
                .at_path(path),
        );
        return JsonValue::Null;
    }

    let inserted = active_paths.insert(String::from(active_key));
    if !inserted {
        let diag = Diagnostic::new(
            "FINALIZE_REFERENCE_CYCLE",
            format!("Reference cycle during finalization at '{path}'"),
        )
        .at_path(path);
        errors.push(diag);
        return JsonValue::Null;
    }

    let result = match value {
        Value::TypedValue { .. } => unreachable!("typed values are unwrapped before finalization"),
        Value::ProseLiteral { value } | Value::StringLiteral { value, .. } => {
            JsonValue::String(value.clone())
        }
        Value::NumberLiteral { raw } => {
            if tracker.check_number.is_some_and(|check| !check(path, raw)) {
                errors.push(
                    Diagnostic::new(
                        "FINALIZE_NUMBER_CHECK",
                        format!("Numeric literal is not admitted at '{path}'"),
                    )
                    .at_path(path),
                );
                JsonValue::Null
            } else {
                parse_number(raw, path, mode, errors, warnings)
            }
        }
        Value::InfinityLiteral { raw, span } => {
            let diag = Diagnostic::new(
                "FINALIZE_JSON_PROFILE_INFINITY",
                format!("Infinity literal is not representable in the strict JSON profile: {raw}"),
            )
            .at_path(path);
            let diag = if let Some(span) = Some(*span).or(source_span) {
                diag.with_span(span)
            } else {
                diag
            };
            if matches!(mode, FinalizeMode::Strict) {
                errors.push(diag);
            } else {
                warnings.push(diag);
            }
            JsonValue::String(raw.clone())
        }
        Value::NaNLiteral { raw, span } => {
            let diag = Diagnostic::new(
                "FINALIZE_JSON_PROFILE_NAN",
                format!("NaN literal is not representable in the strict JSON profile: {raw}"),
            )
            .at_path(path);
            let diag = if let Some(span) = Some(*span).or(source_span) {
                diag.with_span(span)
            } else {
                diag
            };
            if matches!(mode, FinalizeMode::Strict) {
                errors.push(diag);
            } else {
                warnings.push(diag);
            }
            JsonValue::String(raw.clone())
        }
        Value::NullLiteral {
            mode: literal_mode,
            value,
            raw,
        } => {
            if matches!(literal_mode, NullLiteralMode::Reserved) && value == "none" {
                JsonValue::Null
            } else {
                let diag = Diagnostic::new(
                    "FINALIZE_JSON_PROFILE_NULL",
                    format!("Null literal is not losslessly representable in the strict JSON profile: {raw}"),
                )
                .at_path(path);
                let diag = if let Some(span) = source_span {
                    diag.with_span(span)
                } else {
                    diag
                };
                if matches!(mode, FinalizeMode::Strict) {
                    errors.push(diag);
                } else {
                    warnings.push(diag);
                }
                JsonValue::String(raw.clone())
            }
        }
        Value::ToggleLiteral { raw } => {
            JsonValue::Bool(matches!(raw.as_str(), "yes" | "on" | "true"))
        }
        Value::BooleanLiteral { raw } => JsonValue::Bool(raw == "true"),
        Value::HexLiteral { raw, .. } => {
            JsonValue::String(raw.trim_start_matches('#').replace('_', ""))
        }
        Value::SeparatorLiteral { raw } => {
            JsonValue::String(raw.trim_start_matches('^').to_owned())
        }
        Value::SymbolicLiteral { value, .. } => {
            let diag = Diagnostic::new(
                "FINALIZE_JSON_PROFILE_SYMBOL",
                format!(
                    "Symbol literal is not losslessly representable in the strict JSON profile: {value}"
                ),
            )
            .at_path(path);
            let diag = if let Some(span) = source_span {
                diag.with_span(span)
            } else {
                diag
            };
            if matches!(mode, FinalizeMode::Strict) {
                errors.push(diag);
            } else {
                warnings.push(diag);
            }
            JsonValue::String(value.clone())
        }
        Value::EncodingLiteral { raw } => JsonValue::String(raw.trim_start_matches('&').to_owned()),
        Value::RadixLiteral { raw } => {
            let normalized = raw.trim_start_matches('%').replace('_', "");
            let resolved = resolve_radix_base_from_datatype(datatype);
            let message = match resolved {
                RadixBaseResolution::Invalid => Some(
                    "Invalid declared radix base: expected one integral number from 2 to 64"
                        .to_owned(),
                ),
                RadixBaseResolution::Base(base) if exceeds_declared_radix(&normalized, base) => {
                    Some(format!(
                        "Radix literal exceeds declared radix {base}: {raw}"
                    ))
                }
                _ => None,
            };
            if let Some(message) = message {
                let diag = Diagnostic::new("FINALIZE_INVALID_RADIX_BASE", message).at_path(path);
                let diag = if let Some(span) = source_span {
                    diag.with_span(span)
                } else {
                    diag
                };
                if matches!(mode, FinalizeMode::Strict) {
                    errors.push(diag);
                } else {
                    warnings.push(diag);
                }
            }
            JsonValue::String(normalized)
        }
        Value::DateLiteral { raw }
        | Value::DateTimeLiteral { raw }
        | Value::TimeLiteral { raw } => JsonValue::String(raw.clone()),
        Value::SansaAddressLiteral { canonical, .. } => JsonValue::String(canonical.clone()),
        Value::NodeLiteral {
            tag,
            attributes,
            children,
            ..
        } => {
            let mut output = Map::new();
            output.insert(String::from("$node"), JsonValue::String(tag.clone()));
            let attr_json = node_attributes_to_json(
                attributes,
                path,
                projection,
                path_values,
                mode,
                errors,
                warnings,
                active_paths,
                tracker,
            );
            if matches!(&attr_json, JsonValue::Object(map) if !map.is_empty()) {
                output.insert(String::from("@"), attr_json);
            }
            output.insert(
                String::from("$children"),
                JsonValue::Array(
                    children
                        .iter()
                        .enumerate()
                        .map(|(index, child)| {
                            let child_path = format!("{path}[{index}]");
                            value_to_json(
                                child,
                                &child_path,
                                projection,
                                path_values,
                                mode,
                                errors,
                                warnings,
                                None,
                                source_span,
                                active_paths,
                                tracker,
                            )
                        })
                        .collect(),
                ),
            );
            JsonValue::Object(output)
        }
        Value::ListNode { items } | Value::TupleLiteral { items } => {
            let mut output = Vec::new();
            for (index, item) in items.iter().enumerate() {
                let item_path = format!("{path}[{index}]");
                if projection.includes(&item_path) {
                    output.push(value_to_json(
                        item,
                        &item_path,
                        projection,
                        path_values,
                        mode,
                        errors,
                        warnings,
                        None,
                        source_span,
                        active_paths,
                        tracker,
                    ));
                }
            }
            JsonValue::Array(output)
        }
        Value::ObjectNode { bindings } => {
            let mut output = Map::new();
            let mut attrs = Map::new();
            for binding in bindings {
                let child_path = format!("{path}.{}", render_member_segment(&binding.key));
                if projection.includes(&child_path) {
                    if is_reserved_key(&binding.key) {
                        errors.push(
                            Diagnostic::new(
                                "FINALIZE_RESERVED_KEY",
                                format!("Reserved key: {}", binding.key),
                            )
                            .at_path(&child_path),
                        );
                        continue;
                    }
                    output.insert(
                        binding.key.clone(),
                        value_to_json(
                            &binding.value,
                            &child_path,
                            projection,
                            path_values,
                            mode,
                            errors,
                            warnings,
                            binding.datatype.as_deref(),
                            Some(binding.span),
                            active_paths,
                            tracker,
                        ),
                    );
                    if let Some(attr_json) = merge_attribute_json(
                        if binding.attributes.is_empty() {
                            None
                        } else {
                            Some(attributes_to_json(
                                &binding.attributes,
                                &child_path,
                                projection,
                                path_values,
                                mode,
                                errors,
                                warnings,
                                active_paths,
                                tracker,
                            ))
                        },
                        indexed_child_attributes_to_json(
                            &binding.value,
                            &child_path,
                            projection,
                            path_values,
                            mode,
                            errors,
                            warnings,
                            active_paths,
                            tracker,
                        ),
                    ) {
                        attrs.insert(binding.key.clone(), attr_json);
                    }
                }
            }
            if !attrs.is_empty() {
                output.insert(String::from("@"), JsonValue::Object(attrs));
            }
            JsonValue::Object(output)
        }
        Value::CloneReference { segments, span } => {
            let target = reference_target_path(segments);
            if let Some(resolved) = path_values.get(&target) {
                if active_paths.contains(&target) {
                    errors.push(Diagnostic::new(
                        "FINALIZE_REFERENCE_CYCLE",
                        format!("Reference cycle during finalization: '{path}' resolves through '{target}'"),
                    )
                    .at_path(path));
                    JsonValue::String(format!("~{}", render_reference_segments(segments)))
                } else if tracker
                    .max_reference_depth
                    .is_some_and(|limit| tracker.active_clone_paths.len() + 1 > limit)
                {
                    let limit = tracker.max_reference_depth.expect("checked above");
                    let observed_depth = tracker.active_clone_paths.len() + 1;
                    errors.push(
                        Diagnostic::new(
                            "FINALIZE_REFERENCE_DEPTH_EXCEEDED",
                            format!(
                                "Reference materialization depth {} exceeds max_reference_depth {}",
                                observed_depth, limit
                            ),
                        )
                        .at_path(path),
                    );
                    JsonValue::String(format!("~{}", render_reference_segments(segments)))
                } else if !consume_clone_budget(
                    &target,
                    resolved,
                    path,
                    segments,
                    path_values,
                    errors,
                    tracker,
                ) {
                    JsonValue::String(format!("~{}", render_reference_segments(segments)))
                } else {
                    tracker.active_clone_paths.push(target.clone());
                    let result = value_to_json_with_active_key(
                        resolved.value(),
                        path,
                        &target,
                        projection,
                        path_values,
                        mode,
                        errors,
                        warnings,
                        datatype,
                        source_span,
                        active_paths,
                        tracker,
                    );
                    tracker.active_clone_paths.pop();
                    result
                }
            } else {
                push_unresolved_reference_diagnostic(
                    mode,
                    errors,
                    warnings,
                    path,
                    &format!("~{}", render_reference_segments(segments)),
                    Some(*span).or(source_span),
                );
                JsonValue::String(format!("~{}", render_reference_segments(segments)))
            }
        }
        Value::PointerReference { segments, span } => {
            push_unresolved_reference_diagnostic(
                mode,
                errors,
                warnings,
                path,
                &format!("~>{}", render_reference_segments(segments)),
                Some(*span).or(source_span),
            );
            JsonValue::String(format!("~>{}", render_reference_segments(segments)))
        }
    };
    active_paths.remove(active_key);
    result
}

fn push_unresolved_reference_diagnostic(
    mode: FinalizeMode,
    errors: &mut Vec<Diagnostic>,
    warnings: &mut Vec<Diagnostic>,
    path: &str,
    token: &str,
    source_span: Option<Span>,
) {
    let diagnostic = Diagnostic::new(
        "FINALIZE_UNRESOLVED_REFERENCE",
        format!("Reference left unresolved during JSON finalization: {token}"),
    )
    .at_path(path);
    let diagnostic = if let Some(span) = source_span {
        diagnostic.with_span(span)
    } else {
        diagnostic
    };
    match mode {
        FinalizeMode::Strict => errors.push(diagnostic),
        FinalizeMode::Loose => warnings.push(diagnostic),
    }
}

fn consume_clone_budget(
    target_path: &str,
    value: &IndexedTarget<'_>,
    path: &str,
    _segments: &[ReferenceSegment],
    path_values: &ReferenceTargets<'_>,
    errors: &mut Vec<Diagnostic>,
    tracker: &mut MaterializationTracker,
) -> bool {
    let Some(limit) = tracker.max_materialized_weight else {
        return true;
    };

    let weight = measure_indexed_target_weight(
        value,
        target_path,
        path_values,
        tracker,
        &mut BTreeSet::new(),
    );
    let next_weight = tracker.materialized_weight.saturating_add(weight);
    if next_weight <= limit {
        tracker.materialized_weight = next_weight;
        return true;
    }

    errors.push(
        Diagnostic::new(
            "FINALIZE_REFERENCE_BUDGET_EXCEEDED",
            format!(
                "Reference materialization budget exceeded for '{target_path}' (budget=maxMaterializedWeight, observed={next_weight}, limit={limit})"
            ),
        )
        .at_path(path),
    );
    false
}

fn measure_indexed_target_weight(
    target: &IndexedTarget<'_>,
    path: &str,
    path_values: &ReferenceTargets<'_>,
    tracker: &mut MaterializationTracker,
    stack: &mut BTreeSet<String>,
) -> usize {
    match target {
        IndexedTarget::Owned(value) => {
            measure_materialized_weight(value, path, path_values, tracker, stack)
        }
        IndexedTarget::Borrowed(value) => {
            measure_materialized_weight(value, path, path_values, tracker, stack)
        }
        IndexedTarget::Attribute { attribute, .. } => {
            measure_attribute_target_weight(attribute, path, path_values, tracker, stack)
        }
    }
}

fn measure_attribute_target_weight(
    attribute: &AttributeValue,
    path: &str,
    path_values: &ReferenceTargets<'_>,
    tracker: &mut MaterializationTracker,
    stack: &mut BTreeSet<String>,
) -> usize {
    if let Some(value) = &attribute.value {
        return measure_materialized_weight(value, path, path_values, tracker, stack);
    }
    if stack.contains(path) {
        return 1;
    }
    let mut seen = BTreeSet::new();
    attribute
        .object_member_order
        .iter()
        .chain(attribute.object_members.keys())
        .filter_map(|key| {
            if !seen.insert(key.as_str()) {
                return None;
            }
            let member = attribute.object_members.get(key)?;
            let member_path = format!("{path}.{}", render_member_segment(key));
            Some(
                measure_attribute_target_weight(member, &member_path, path_values, tracker, stack)
                    + measure_attribute_weight(
                        &member.nested_attrs,
                        &member_path,
                        path_values,
                        tracker,
                        stack,
                    ),
            )
        })
        .sum()
}

fn measure_materialized_weight(
    value: &Value,
    current_path: &str,
    path_values: &ReferenceTargets<'_>,
    tracker: &mut MaterializationTracker,
    stack: &mut BTreeSet<String>,
) -> usize {
    if stack.contains(current_path) {
        return 1;
    }

    match value {
        Value::TypedValue { value, .. } => {
            measure_materialized_weight(value, current_path, path_values, tracker, stack)
        }
        Value::ProseLiteral { .. }
        | Value::StringLiteral { .. }
        | Value::NumberLiteral { .. }
        | Value::InfinityLiteral { .. }
        | Value::NaNLiteral { .. }
        | Value::NullLiteral { .. }
        | Value::ToggleLiteral { .. }
        | Value::BooleanLiteral { .. }
        | Value::HexLiteral { .. }
        | Value::SeparatorLiteral { .. }
        | Value::SymbolicLiteral { .. }
        | Value::EncodingLiteral { .. }
        | Value::RadixLiteral { .. }
        | Value::DateLiteral { .. }
        | Value::DateTimeLiteral { .. }
        | Value::TimeLiteral { .. }
        | Value::SansaAddressLiteral { .. }
        | Value::PointerReference { .. } => 1,
        Value::CloneReference { segments, .. } => {
            let target_path = reference_target_path(segments);
            if let Some(weight) = tracker.materialized_weight_cache.get(&target_path) {
                return *weight;
            }
            let Some(resolved) = path_values.get(&target_path) else {
                return 1;
            };
            let mut next_stack = stack.clone();
            next_stack.insert(String::from(current_path));
            let weight = measure_indexed_target_weight(
                resolved,
                &target_path,
                path_values,
                tracker,
                &mut next_stack,
            );
            tracker
                .materialized_weight_cache
                .insert(target_path, weight);
            weight
        }
        Value::ObjectNode { bindings } => bindings
            .iter()
            .map(|binding| {
                let child_path = format!("{current_path}.{}", render_member_segment(&binding.key));
                measure_materialized_weight(
                    &binding.value,
                    &child_path,
                    path_values,
                    tracker,
                    stack,
                ) + measure_attribute_weight(
                    &binding.attributes,
                    &child_path,
                    path_values,
                    tracker,
                    stack,
                )
            })
            .sum(),
        Value::ListNode { items } | Value::TupleLiteral { items } => items
            .iter()
            .enumerate()
            .map(|(index, item)| {
                let child_path = format!("{current_path}[{index}]");
                measure_materialized_weight(item, &child_path, path_values, tracker, stack)
            })
            .sum(),
        Value::NodeLiteral {
            attributes,
            children,
            ..
        } => {
            let attributes_weight: usize = attributes
                .iter()
                .map(|block| {
                    measure_attribute_weight(block, current_path, path_values, tracker, stack)
                })
                .sum();
            1 + attributes_weight
                + children
                    .iter()
                    .enumerate()
                    .map(|(index, child)| {
                        let child_path = format!("{current_path}[{index}]");
                        measure_materialized_weight(child, &child_path, path_values, tracker, stack)
                    })
                    .sum::<usize>()
        }
    }
}

fn measure_attribute_weight(
    attributes: &BTreeMap<String, AttributeValue>,
    path: &str,
    path_values: &ReferenceTargets<'_>,
    tracker: &mut MaterializationTracker,
    stack: &mut BTreeSet<String>,
) -> usize {
    attributes
        .iter()
        .map(|(key, entry)| {
            let entry_path = format!("{path}.@.{}", render_attribute_segment(key));
            measure_attribute_value_weight(entry, &entry_path, path_values, tracker, stack)
        })
        .sum()
}

fn measure_attribute_value_weight(
    entry: &AttributeValue,
    path: &str,
    path_values: &ReferenceTargets<'_>,
    tracker: &mut MaterializationTracker,
    stack: &mut BTreeSet<String>,
) -> usize {
    let mut total = 0;
    if let Some(value) = &entry.value {
        total += measure_materialized_weight(value, path, path_values, tracker, stack);
    }
    if !entry.nested_attrs.is_empty() {
        total += measure_attribute_weight(&entry.nested_attrs, path, path_values, tracker, stack);
    }
    if !entry.object_members.is_empty() {
        total += entry
            .object_members
            .iter()
            .map(|(key, member)| {
                let member_path = format!("{path}.{}", render_member_segment(key));
                measure_attribute_value_weight(member, &member_path, path_values, tracker, stack)
            })
            .sum::<usize>();
    }
    total
}

fn render_reference_segments(segments: &[ReferenceSegment]) -> String {
    let mut out = String::new();
    for (index, segment) in segments.iter().enumerate() {
        match segment {
            ReferenceSegment::Key(key) => {
                if index == 0 && is_identifier(key) {
                    out.push_str(key);
                } else if is_identifier(key) {
                    out.push('.');
                    out.push_str(key);
                } else {
                    out.push_str(&format!(
                        "[\"{}\"]",
                        key.replace('\\', "\\\\").replace('"', "\\\"")
                    ));
                }
            }
            ReferenceSegment::Index(index) => out.push_str(&format!("[{index}]")),
            ReferenceSegment::Attr(key) => {
                out.push_str(".@");
                out.push_str(&render_member_segment(key));
            }
        }
    }
    out
}

fn reference_segments_json(segments: &[ReferenceSegment]) -> Vec<JsonValue> {
    segments
        .iter()
        .map(|segment| match segment {
            ReferenceSegment::Key(key) => JsonValue::String(key.clone()),
            ReferenceSegment::Index(index) => json!(index),
            ReferenceSegment::Attr(key) => json!({ "type": "attr", "key": key }),
        })
        .collect()
}

fn attribute_entries_to_ast_json(entries: &BTreeMap<String, AttributeValue>) -> JsonValue {
    let mut mapped = Map::new();
    for (key, entry) in entries {
        mapped.insert(key.clone(), attribute_entry_to_ast_json(entry));
    }
    json!({
        "entries": mapped,
    })
}

fn attribute_entry_to_ast_json(entry: &AttributeValue) -> JsonValue {
    let mut object = Map::new();
    object.insert(
        String::from("structuralId"),
        entry
            .structural_id
            .as_ref()
            .map_or(JsonValue::Null, |value| JsonValue::String(value.clone())),
    );
    object.insert(
        String::from("datatype"),
        entry
            .datatype
            .as_ref()
            .map(|name| json!({ "type": "TypeAnnotation", "name": canonical_datatype_name(name) }))
            .unwrap_or(JsonValue::Null),
    );
    if let Some(value) = &entry.value {
        object.insert(String::from("value"), value_to_ast_json(value));
    }
    if !entry.nested_attrs.is_empty() {
        object.insert(
            String::from("attributes"),
            JsonValue::Array(vec![attribute_entries_to_ast_json(&entry.nested_attrs)]),
        );
    }
    JsonValue::Object(object)
}

fn reference_target_path(segments: &[ReferenceSegment]) -> String {
    let mut output = String::from("$");
    for segment in segments {
        match segment {
            ReferenceSegment::Key(key) => {
                if is_identifier(key) {
                    output.push('.');
                    output.push_str(key);
                } else {
                    output.push_str(".[\"");
                    output.push_str(&key.replace('\\', "\\\\").replace('"', "\\\""));
                    output.push_str("\"]");
                }
            }
            ReferenceSegment::Index(index) => output.push_str(&format!("[{index}]")),
            ReferenceSegment::Attr(key) => {
                output.push_str(".@");
                output.push_str(&render_member_segment(key));
            }
        }
    }
    output
}

fn parse_number(
    raw: &str,
    path: &str,
    mode: FinalizeMode,
    errors: &mut Vec<Diagnostic>,
    warnings: &mut Vec<Diagnostic>,
) -> JsonValue {
    let normalized = raw.replace('_', "");
    if let Ok(value) = normalized.parse::<i64>() {
        if !(-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&value) {
            let diag = Diagnostic::new(
                "FINALIZE_UNSAFE_NUMBER",
                format!("Numeric literal exceeds JSON safe range: {raw}"),
            )
            .at_path(path);
            if matches!(mode, FinalizeMode::Strict) {
                errors.push(diag);
            } else {
                warnings.push(diag);
            }
            return JsonValue::String(raw.to_owned());
        }
        return json!(value);
    }
    if let Ok(value) = normalized.parse::<f64>()
        && value.is_finite()
    {
        if value.abs() > 9_007_199_254_740_991.0 {
            let diag = Diagnostic::new(
                "FINALIZE_UNSAFE_NUMBER",
                format!("Numeric literal exceeds JSON safe range: {raw}"),
            )
            .at_path(path);
            if matches!(mode, FinalizeMode::Strict) {
                errors.push(diag);
            } else {
                warnings.push(diag);
            }
            return JsonValue::String(raw.to_owned());
        }
        return json!(value);
    }
    errors.push(
        Diagnostic::new(
            "FINALIZE_INVALID_NUMBER",
            format!("Numeric literal `{raw}` cannot be represented in JSON"),
        )
        .at_path(path),
    );
    JsonValue::String(raw.to_owned())
}

fn render_member_segment(key: &str) -> String {
    if is_identifier(key) {
        key.to_owned()
    } else {
        format!("[\"{}\"]", key.replace('\\', "\\\\").replace('"', "\\\""))
    }
}

fn render_attribute_segment(key: &str) -> String {
    render_member_segment(key)
}

fn is_identifier(value: &str) -> bool {
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first == '_' || first.is_ascii_alphabetic() => {}
        _ => return false,
    }
    chars.all(|ch| ch == '_' || ch.is_ascii_alphanumeric())
}

fn is_reserved_key(key: &str) -> bool {
    matches!(
        key,
        "@" | "$" | "$node" | "$children" | "__proto__" | "constructor" | "prototype"
    )
}

type ReferenceTargets<'a> = BTreeMap<String, IndexedTarget<'a>>;

enum IndexedTarget<'a> {
    Owned(Value),
    Borrowed(&'a Value),
    Attribute {
        attribute: &'a AttributeValue,
        materialized: std::cell::OnceCell<Value>,
    },
}

impl IndexedTarget<'_> {
    fn value(&self) -> &Value {
        match self {
            Self::Owned(value) => value,
            Self::Borrowed(value) => value,
            Self::Attribute {
                attribute,
                materialized,
            } => materialized.get_or_init(|| attribute_target_value(attribute)),
        }
    }
}

fn index_event_values(events: &[AssignmentEvent]) -> ReferenceTargets<'_> {
    let mut values = BTreeMap::new();
    for event in events {
        if event.source_plane == SourcePlane::Header {
            continue;
        }
        let _ = values.insert(
            format_path(&event.path),
            IndexedTarget::Owned(event.value.clone()),
        );
    }
    // Only attribute clone targets need the richer Core lookup. Ordinary
    // references retain the existing map and allocate no additional index.
    let mut targets = BTreeMap::new();
    for event in events {
        collect_attribute_clone_targets(&event.value, &mut targets);
        collect_annotation_clone_targets(&event.annotations, &mut targets);
    }
    if !targets.is_empty() {
        let event_lookup = events
            .iter()
            .enumerate()
            .filter(|(_, event)| event.source_plane == SourcePlane::Body)
            .map(|(index, event)| (format_path(&event.path), index))
            .collect();
        for (target, segments) in targets {
            if let Some(value) =
                aeon_core::resolve_assignment_reference_target(segments, events, &event_lookup)
            {
                let value = match value {
                    aeon_core::AssignmentReferenceTarget::Value(value) => {
                        IndexedTarget::Borrowed(value)
                    }
                    aeon_core::AssignmentReferenceTarget::Attribute(attribute) => {
                        IndexedTarget::Attribute {
                            attribute,
                            materialized: std::cell::OnceCell::new(),
                        }
                    }
                };
                values.insert(target, value);
            }
        }
    }
    values
}

// Attribute objects use the existing materialization model only inside this
// operation's private target map; authored ASTs and reference syntax are intact.
fn attribute_target_value(attribute: &AttributeValue) -> Value {
    if let Some(value) = &attribute.value {
        return value.clone();
    }
    let mut seen = BTreeSet::new();
    let bindings = attribute
        .object_member_order
        .iter()
        .chain(attribute.object_members.keys())
        .filter_map(|key| {
            if !seen.insert(key.as_str()) {
                return None;
            }
            let member = attribute.object_members.get(key)?;
            Some(aeon_core::Binding {
                key: key.clone(),
                is_header: false,
                structural_id: member.structural_id.clone(),
                datatype: member.datatype.clone(),
                attributes: member.nested_attrs.clone(),
                attribute_order: member.nested_attr_order.clone(),
                value: attribute_target_value(member),
                span: member.span.unwrap_or_else(Span::zero),
            })
        })
        .collect();
    Value::ObjectNode { bindings }
}

fn collect_annotation_clone_targets<'a>(
    annotations: &'a BTreeMap<String, AttributeValue>,
    targets: &mut BTreeMap<String, &'a [ReferenceSegment]>,
) {
    for entry in annotations.values() {
        if let Some(value) = &entry.value {
            collect_attribute_clone_targets(value, targets);
        }
        collect_annotation_clone_targets(&entry.nested_attrs, targets);
        collect_annotation_clone_targets(&entry.object_members, targets);
    }
}

fn collect_attribute_clone_targets<'a>(
    value: &'a Value,
    targets: &mut BTreeMap<String, &'a [ReferenceSegment]>,
) {
    match value {
        Value::CloneReference { segments, .. }
            if segments
                .iter()
                .any(|step| matches!(step, ReferenceSegment::Attr(_))) =>
        {
            targets
                .entry(reference_target_path(segments))
                .or_insert(segments);
        }
        Value::TypedValue {
            value, attributes, ..
        } => {
            collect_annotation_clone_targets(attributes, targets);
            collect_attribute_clone_targets(value, targets);
        }
        Value::ObjectNode { bindings } => {
            for binding in bindings {
                collect_annotation_clone_targets(&binding.attributes, targets);
                collect_attribute_clone_targets(&binding.value, targets);
            }
        }
        Value::ListNode { items } | Value::TupleLiteral { items } => {
            for item in items {
                collect_attribute_clone_targets(item, targets);
            }
        }
        Value::NodeLiteral {
            children,
            attributes,
            ..
        } => {
            for attributes in attributes {
                collect_annotation_clone_targets(attributes, targets);
            }
            for child in children {
                collect_attribute_clone_targets(child, targets);
            }
        }
        _ => {}
    }
}

fn push_map_entry(
    seen: &mut BTreeSet<String>,
    entries: &mut Vec<FinalizedEntry>,
    errors: &mut Vec<Diagnostic>,
    warnings: &mut Vec<Diagnostic>,
    mode: FinalizeMode,
    path: String,
    value: Value,
    span: Span,
    datatype: Option<String>,
    annotations: BTreeMap<String, AttributeValue>,
) {
    if !seen.insert(path.clone()) {
        let diag = Diagnostic::new(
            "FINALIZE_DUPLICATE_PATH",
            format!("Duplicate path during finalization: {path}"),
        )
        .at_path(&path);
        if matches!(mode, FinalizeMode::Strict) {
            errors.push(diag);
            return;
        }
        warnings.push(diag);
    }
    entries.push(FinalizedEntry {
        path,
        value,
        span,
        datatype,
        annotations,
    });
}

fn attributes_to_json(
    attributes: &BTreeMap<String, AttributeValue>,
    path: &str,
    projection: &Projection,
    path_values: &ReferenceTargets<'_>,
    mode: FinalizeMode,
    errors: &mut Vec<Diagnostic>,
    warnings: &mut Vec<Diagnostic>,
    active_paths: &mut BTreeSet<String>,
    tracker: &mut MaterializationTracker,
) -> JsonValue {
    let mut object = Map::new();
    let mut nested = Map::new();
    for (key, entry) in attributes {
        let entry_path = format!("{path}.@.{}", render_attribute_segment(key));
        if !projection.includes(&entry_path) {
            continue;
        }
        if is_reserved_key(key) {
            errors.push(
                Diagnostic::new("FINALIZE_RESERVED_KEY", format!("Reserved key: {key}"))
                    .at_path(&entry_path),
            );
            continue;
        }
        let value = attribute_value_to_json(
            entry,
            &entry_path,
            projection,
            path_values,
            mode,
            errors,
            warnings,
            active_paths,
            tracker,
        );
        object.insert(key.clone(), value);
        if !entry.nested_attrs.is_empty() {
            nested.insert(
                key.clone(),
                attributes_to_json(
                    &entry.nested_attrs,
                    &entry_path,
                    projection,
                    path_values,
                    mode,
                    errors,
                    warnings,
                    active_paths,
                    tracker,
                ),
            );
        }
    }
    if !nested.is_empty() {
        object.insert(String::from("@"), JsonValue::Object(nested));
    }
    JsonValue::Object(object)
}

fn node_attributes_to_json(
    attributes: &[BTreeMap<String, AttributeValue>],
    path: &str,
    projection: &Projection,
    path_values: &ReferenceTargets<'_>,
    mode: FinalizeMode,
    errors: &mut Vec<Diagnostic>,
    warnings: &mut Vec<Diagnostic>,
    active_paths: &mut BTreeSet<String>,
    tracker: &mut MaterializationTracker,
) -> JsonValue {
    let mut merged = Map::new();
    for block in attributes {
        let JsonValue::Object(current) = attributes_to_json(
            block,
            path,
            projection,
            path_values,
            mode,
            errors,
            warnings,
            active_paths,
            tracker,
        ) else {
            continue;
        };
        merge_json_object(&mut merged, current);
    }
    JsonValue::Object(merged)
}

fn indexed_child_attributes_to_json(
    value: &Value,
    path: &str,
    projection: &Projection,
    path_values: &ReferenceTargets<'_>,
    mode: FinalizeMode,
    errors: &mut Vec<Diagnostic>,
    warnings: &mut Vec<Diagnostic>,
    active_paths: &mut BTreeSet<String>,
    tracker: &mut MaterializationTracker,
) -> Option<JsonValue> {
    let mut items = Map::new();
    match value {
        Value::ListNode { items: children } | Value::TupleLiteral { items: children } => {
            for (index, child) in children.iter().enumerate() {
                let Value::TypedValue { attributes, .. } = child else {
                    continue;
                };
                if attributes.is_empty() {
                    continue;
                }
                let child_path = format!("{path}[{index}]");
                let JsonValue::Object(attr_json) = attributes_to_json(
                    attributes,
                    &child_path,
                    projection,
                    path_values,
                    mode,
                    errors,
                    warnings,
                    active_paths,
                    tracker,
                ) else {
                    continue;
                };
                if !attr_json.is_empty() {
                    items.insert(index.to_string(), JsonValue::Object(attr_json));
                }
            }
        }
        Value::NodeLiteral { children, .. } => {
            for (index, child) in children.iter().enumerate() {
                let Value::TypedValue { attributes, .. } = child else {
                    continue;
                };
                if attributes.is_empty() {
                    continue;
                }
                let child_path = format!("{path}[{index}]");
                let JsonValue::Object(attr_json) = attributes_to_json(
                    attributes,
                    &child_path,
                    projection,
                    path_values,
                    mode,
                    errors,
                    warnings,
                    active_paths,
                    tracker,
                ) else {
                    continue;
                };
                if !attr_json.is_empty() {
                    items.insert(index.to_string(), JsonValue::Object(attr_json));
                }
            }
        }
        _ => return None,
    }

    if items.is_empty() {
        None
    } else {
        let mut object = Map::new();
        object.insert(String::from("@items"), JsonValue::Object(items));
        Some(JsonValue::Object(object))
    }
}

fn merge_json_object(target: &mut Map<String, JsonValue>, source: Map<String, JsonValue>) {
    for (key, value) in source {
        match (target.get_mut(&key), value) {
            (Some(JsonValue::Object(existing)), JsonValue::Object(incoming)) => {
                merge_json_object(existing, incoming);
            }
            (_, replacement) => {
                target.insert(key, replacement);
            }
        }
    }
}

fn merge_attribute_json(left: Option<JsonValue>, right: Option<JsonValue>) -> Option<JsonValue> {
    match (left, right) {
        (Some(JsonValue::Object(mut left_obj)), Some(JsonValue::Object(right_obj))) => {
            merge_json_object(&mut left_obj, right_obj);
            Some(JsonValue::Object(left_obj))
        }
        (Some(left), None) => Some(left),
        (None, Some(right)) => Some(right),
        (None, None) => None,
        (Some(left), Some(_)) => Some(left),
    }
}

fn attribute_value_to_json(
    entry: &AttributeValue,
    path: &str,
    projection: &Projection,
    path_values: &ReferenceTargets<'_>,
    mode: FinalizeMode,
    errors: &mut Vec<Diagnostic>,
    warnings: &mut Vec<Diagnostic>,
    active_paths: &mut BTreeSet<String>,
    tracker: &mut MaterializationTracker,
) -> JsonValue {
    if !entry.object_members.is_empty() {
        return object_attribute_members_to_json(
            &entry.object_members,
            path,
            projection,
            path_values,
            mode,
            errors,
            warnings,
            active_paths,
            tracker,
        );
    }
    if let Some(value) = &entry.value {
        return value_to_json(
            value,
            path,
            projection,
            path_values,
            mode,
            errors,
            warnings,
            entry.datatype.as_deref(),
            None,
            active_paths,
            tracker,
        );
    }
    JsonValue::Object(Map::new())
}

fn object_attribute_members_to_json(
    members: &BTreeMap<String, AttributeValue>,
    path: &str,
    projection: &Projection,
    path_values: &ReferenceTargets<'_>,
    mode: FinalizeMode,
    errors: &mut Vec<Diagnostic>,
    warnings: &mut Vec<Diagnostic>,
    active_paths: &mut BTreeSet<String>,
    tracker: &mut MaterializationTracker,
) -> JsonValue {
    let mut object = Map::new();
    let mut attrs = Map::new();
    for (key, entry) in members {
        let child_path = format!("{path}.{}", render_member_segment(key));
        if !projection.includes(&child_path) {
            continue;
        }
        if is_reserved_key(key) {
            errors.push(
                Diagnostic::new("FINALIZE_RESERVED_KEY", format!("Reserved key: {key}"))
                    .at_path(&child_path),
            );
            continue;
        }
        object.insert(
            key.clone(),
            attribute_value_to_json(
                entry,
                &child_path,
                projection,
                path_values,
                mode,
                errors,
                warnings,
                active_paths,
                tracker,
            ),
        );
        if !entry.nested_attrs.is_empty() {
            attrs.insert(
                key.clone(),
                attributes_to_json(
                    &entry.nested_attrs,
                    &child_path,
                    projection,
                    path_values,
                    mode,
                    errors,
                    warnings,
                    active_paths,
                    tracker,
                ),
            );
        }
    }
    if !attrs.is_empty() {
        object.insert(String::from("@"), JsonValue::Object(attrs));
    }
    JsonValue::Object(object)
}

fn exceeds_declared_radix(value: &str, base: usize) -> bool {
    value.chars().any(|ch| match ch {
        '+' | '-' | '.' => false,
        _ => radix_digit_value(ch).is_none_or(|digit| digit >= base),
    })
}

#[derive(Debug, Clone)]
struct Projection {
    materialization: Materialization,
    include_paths: Vec<String>,
}

impl Projection {
    fn new(materialization: Materialization, include_paths: Vec<String>) -> Self {
        Self {
            materialization,
            include_paths,
        }
    }

    fn includes(&self, candidate: &str) -> bool {
        if matches!(self.materialization, Materialization::All) {
            return true;
        }
        let normalized_candidate = normalize_projection_path(candidate);

        self.include_paths.iter().any(|include| {
            let normalized_include = normalize_projection_path(include);
            normalized_candidate == normalized_include
                || has_path_prefix(&normalized_candidate, &normalized_include)
                || has_path_prefix(&normalized_include, &normalized_candidate)
        })
    }
}

fn has_path_prefix(path: &str, prefix: &str) -> bool {
    path.strip_prefix(prefix)
        .map(|rest| {
            rest.starts_with('.')
                || rest.starts_with('[')
                || rest.starts_with('@')
                || rest.starts_with('<')
        })
        .unwrap_or(false)
}

fn normalize_projection_path(path: &str) -> String {
    let bytes = path.as_bytes();
    let mut out = String::new();
    let mut index = 0;

    while index < bytes.len() {
        let current = bytes[index] as char;
        if matches!(current, '.' | '@' | '$')
            && index + 3 < bytes.len()
            && bytes[index + 1] == b'['
            && bytes[index + 2] == b'"'
        {
            let mut key = String::new();
            let mut cursor = index + 3;
            let mut escaped = false;
            while cursor < bytes.len() {
                let ch = bytes[cursor] as char;
                if escaped {
                    key.push(ch);
                    escaped = false;
                    cursor += 1;
                    continue;
                }
                if ch == '\\' {
                    escaped = true;
                    cursor += 1;
                    continue;
                }
                if ch == '"' {
                    break;
                }
                key.push(ch);
                cursor += 1;
            }
            if cursor + 1 < bytes.len()
                && bytes[cursor] == b'"'
                && bytes[cursor + 1] == b']'
                && is_identifier(&key)
            {
                if current == '$' {
                    out.push_str("$.");
                } else {
                    out.push(current);
                }
                out.push_str(&key);
                index = cursor + 2;
                continue;
            }
        }
        out.push(current);
        index += 1;
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use aeon_core::{CompileOptions, compile};
    use serde::Deserialize;

    #[test]
    fn finalizes_basic_payload_to_json() {
        let source = "name = \"AEON\"\nflags = [true, false]\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(finalized.document["name"], json!("AEON"));
        assert_eq!(finalized.document["flags"], json!([true, false]));
    }

    #[test]
    fn finalizes_anonymous_typed_values_without_reference_cycles() {
        let source = "values:list = [:int32 = 3, :string = \"4\"]\npair:tuple = (:float64 = 10.5, :float64 = 2.0)\n<page(:string = \"hello\", <tag>, :int32 = 3)>\n";
        let result = compile(source, CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);

        let finalized = finalize_json(&result.events, FinalizeOptions::default());

        assert!(
            finalized.meta.errors.is_empty(),
            "{:?}",
            finalized.meta.errors
        );
        assert_eq!(finalized.document["values"], json!([3, "4"]));
        assert_eq!(finalized.document["pair"], json!([10.5, 2.0]));
        assert_eq!(
            finalized.document["page"],
            json!({
                "$node": "page",
                "$children": [
                    "hello",
                    { "$node": "tag", "$children": [] },
                    3
                ]
            })
        );
    }

    #[test]
    fn finalized_json_preserves_object_source_order() {
        let source = "a:o = {\n  a:n = 2\n  c:list = [2, 2]\n  b:n = 3\n}\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        let rendered =
            serde_json::to_string_pretty(&finalized.document).expect("serialize finalized json");
        let c_index = rendered.find("\"c\"").expect("c key present");
        let b_index = rendered.find("\"b\"").expect("b key present");
        assert!(
            c_index < b_index,
            "expected source order to keep c before b, got: {rendered}"
        );
    }

    #[test]
    fn projected_materialization_keeps_selected_descendants() {
        let source = "config = {\n  host = \"localhost\"\n  port = 5432\n}\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(
            &result.events,
            FinalizeOptions {
                materialization: Materialization::Projected,
                include_paths: vec![String::from("$.config.host")],
                ..FinalizeOptions::default()
            },
        );
        assert_eq!(
            finalized.document,
            json!({ "config": { "host": "localhost" } })
        );
    }

    #[test]
    fn projected_json_keeps_exact_top_level_attribute_selection_without_siblings() {
        let source = "title@{lang = \"en\", tone = \"warm\"} = \"Hello\"\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(
            &result.events,
            FinalizeOptions {
                materialization: Materialization::Projected,
                include_paths: vec![String::from("$.title.@.lang")],
                ..FinalizeOptions::default()
            },
        );
        assert_eq!(
            finalized.document,
            json!({
                "title": "Hello",
                "@": {
                    "title": {
                        "lang": "en"
                    }
                }
            })
        );
    }

    #[test]
    fn projected_json_keeps_attribute_descendants_without_leaking_siblings() {
        let source =
            "card = { title@{meta = { keep = 2, \"x.y\" = 1 }, tone = \"warm\"} = \"Hello\" }\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(
            &result.events,
            FinalizeOptions {
                materialization: Materialization::Projected,
                include_paths: vec![String::from("$.card.title.@.meta.keep")],
                ..FinalizeOptions::default()
            },
        );
        assert_eq!(
            finalized.document,
            json!({
                "card": {
                    "title": "Hello",
                    "@": {
                        "title": {
                            "meta": {
                                "keep": 2
                            }
                        }
                    }
                }
            })
        );
    }

    #[test]
    fn projected_json_keeps_exact_node_attribute_selection_without_siblings() {
        let source = "<badge@{id = \"main\", class = \"hero\"}(\"new\")>\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(
            &result.events,
            FinalizeOptions {
                materialization: Materialization::Projected,
                include_paths: vec![String::from("$.badge.@.id")],
                ..FinalizeOptions::default()
            },
        );
        assert_eq!(
            finalized.document,
            json!({
                "badge": {
                    "$node": "badge",
                    "@": {
                        "id": "main"
                    },
                    "$children": ["new"]
                }
            })
        );
    }

    #[test]
    fn projected_map_preserves_assignment_chain_for_attribute_paths() {
        let source = "title@{lang = \"en\", meta = { keep = 2 }} = \"Hello\"\ncard = { label@{meta = { keep = 3, \"x.y\" = 4 }} = \"Hi\" }\n<rich@{id = \"main\", meta = { keep = 5 }}(\"new\")>\n";
        let result = compile(source, CompileOptions::default());

        let top_level = finalize_map(
            &result.events,
            FinalizeOptions {
                materialization: Materialization::Projected,
                include_paths: vec![
                    String::from("$.title.@.lang"),
                    String::from("$.title.@.meta.keep"),
                ],
                ..FinalizeOptions::default()
            },
        );
        assert_eq!(
            top_level
                .document
                .entries
                .iter()
                .map(|entry| entry.path.as_str())
                .collect::<Vec<_>>(),
            vec!["$.title"]
        );

        let nested = finalize_map(
            &result.events,
            FinalizeOptions {
                materialization: Materialization::Projected,
                include_paths: vec![
                    String::from("$.card.label.@.meta.keep"),
                    String::from("$.card.label.@.meta.[\"x.y\"]"),
                ],
                ..FinalizeOptions::default()
            },
        );
        assert_eq!(
            nested
                .document
                .entries
                .iter()
                .map(|entry| entry.path.as_str())
                .collect::<Vec<_>>(),
            vec!["$.card", "$.card.label"]
        );

        let node = finalize_map(
            &result.events,
            FinalizeOptions {
                materialization: Materialization::Projected,
                include_paths: vec![
                    String::from("$.rich.@.id"),
                    String::from("$.rich.@.meta.keep"),
                ],
                ..FinalizeOptions::default()
            },
        );
        assert_eq!(
            node.document
                .entries
                .iter()
                .map(|entry| entry.path.as_str())
                .collect::<Vec<_>>(),
            vec!["$.rich"]
        );
    }

    #[test]
    fn surfaced_string_ast_preserves_delimiters_and_trimtick_metadata() {
        let result = compile(
            "single = 'alpha'\nraw = `beta`\ntrim:trimtick = >`\n  one\n  two\n`\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);

        let by_path = result
            .events
            .iter()
            .map(|event| (format_path(&event.path), value_to_ast_json(&event.value)))
            .collect::<std::collections::BTreeMap<_, _>>();

        assert_eq!(by_path["$.single"]["delimiter"], "'");
        assert_eq!(by_path["$.single"]["raw"], "alpha");
        assert_eq!(by_path["$.raw"]["delimiter"], "`");
        assert_eq!(by_path["$.raw"]["raw"], "beta");
        assert_eq!(by_path["$.trim"]["delimiter"], "`");
        assert_eq!(by_path["$.trim"]["raw"], "\n  one\n  two\n");
        assert_eq!(
            by_path["$.trim"]["trimticks"]["rawValue"],
            "\n  one\n  two\n"
        );
    }

    #[test]
    fn surfaced_number_ast_preserves_raw_and_normalizes_value() {
        let result = compile("a = 1_000_000\nb = 1_2.3_4\n", CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);

        let by_path = result
            .events
            .iter()
            .map(|event| (format_path(&event.path), value_to_ast_json(&event.value)))
            .collect::<std::collections::BTreeMap<_, _>>();

        assert_eq!(by_path["$.a"]["raw"], "1_000_000");
        assert_eq!(by_path["$.a"]["value"], "1000000");
        assert_eq!(by_path["$.b"]["raw"], "1_2.3_4");
        assert_eq!(by_path["$.b"]["value"], "12.34");
    }

    #[test]
    fn surfaced_typed_value_ast_preserves_structural_identity() {
        let result = compile("items = [\\A1\\ = \"red\"]\n", CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let parent = result
            .events
            .iter()
            .find(|event| format_path(&event.path) == "$.items")
            .expect("items event");
        let ast = value_to_ast_json(&parent.value);
        assert_eq!(ast["elements"][0]["structuralId"], "A1");
    }

    #[test]
    fn surfaced_node_and_attribute_ast_preserves_structural_identity() {
        let result = compile(
            "<value\\HEAD\\@{source\\META\\ = \"user\"}>\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let ast = value_to_ast_json(&result.events[0].value);
        assert_eq!(ast["structuralId"], "HEAD");
        assert_eq!(
            ast["attributes"][0]["entries"]["source"]["structuralId"],
            "META"
        );
    }

    #[test]
    fn resolves_clone_references_into_json_values() {
        let source = "source = 99\ncopy = ~source\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(finalized.document, json!({ "copy": 99, "source": 99 }));
    }

    #[test]
    fn materializes_attribute_clones_through_core_target_lookup() {
        for (source, expected) in [
            ("a@{unit=\"cm\"}=1\ncopy=~a.@.unit", json!("cm")),
            ("a@{meta={unit=\"cm\"}}=1\ncopy=~a.@.meta.unit", json!("cm")),
            (
                "a@{unit@{label=\"cm\"}=1}=0\ncopy=~a.@.unit.@.label",
                json!("cm"),
            ),
            ("a@{\"u.x\"=[10,20]}=1\ncopy=~a.@.[\"u.x\"][1]", json!(20)),
            (
                "a@{unit=\"cm\",alias=~a.@.unit}=1\ncopy=~a.@.alias",
                json!("cm"),
            ),
        ] {
            let compiled = compile(
                source,
                CompileOptions {
                    max_attribute_depth: 8,
                    ..CompileOptions::default()
                },
            );
            assert!(
                compiled.errors.is_empty(),
                "{source}: {:?}",
                compiled.errors
            );
            let result = finalize_json(&compiled.events, FinalizeOptions::default());
            assert!(
                result.meta.errors.is_empty(),
                "{source}: {:?}",
                result.meta.errors
            );
            assert_eq!(result.document["copy"], expected, "{source}");
        }
    }

    #[test]
    fn materializes_whole_attribute_objects_and_distinguishes_empty_from_null() {
        for (source, expected) in [
            (
                "a@{meta={unit=\"cm\"}}=1\ncopy=~a.@.meta",
                json!({"unit":"cm"}),
            ),
            (
                "a@{meta={nested={unit=\"cm\"}}}=1\ncopy=~a.@.meta",
                json!({"nested":{"unit":"cm"}}),
            ),
            ("a@{meta={}}=1\ncopy=~a.@.meta", json!({})),
            (
                "a@{meta={leaf@{tag=\"x\"}=\"cm\"}}=1\ncopy=~a.@.meta",
                json!({"leaf":"cm","@":{"leaf":{"tag":"x"}}}),
            ),
        ] {
            let compiled = compile(
                source,
                CompileOptions {
                    max_attribute_depth: 8,
                    ..CompileOptions::default()
                },
            );
            assert!(
                compiled.errors.is_empty(),
                "{source}: {:?}",
                compiled.errors
            );
            let result = finalize_json(&compiled.events, FinalizeOptions::default());
            assert!(
                result.meta.errors.is_empty(),
                "{source}: {:?}",
                result.meta.errors
            );
            assert_eq!(result.document["copy"], expected, "{source}");
            assert_eq!(result.document["@"]["a"]["meta"], expected, "{source}");
        }
        let compiled = compile("a@{empty={},n=!none}=1", CompileOptions::default());
        assert!(compiled.errors.is_empty(), "{:?}", compiled.errors);
        let result = finalize_json(&compiled.events, FinalizeOptions::default());
        assert!(result.document["@"]["a"]["empty"].is_object());
        assert!(result.document["@"]["a"]["n"].is_null());
        let compiled = compile(
            "a@{meta={x=1,y=2}}=1\ncopy=~a.@.meta",
            CompileOptions::default(),
        );
        assert!(compiled.errors.is_empty(), "{:?}", compiled.errors);
        // Existing object weight is the sum of its leaves (two here).
        let allowed = finalize_json(
            &compiled.events,
            FinalizeOptions {
                max_materialized_weight: Some(2),
                ..FinalizeOptions::default()
            },
        );
        assert!(allowed.meta.errors.is_empty(), "{:?}", allowed.meta.errors);
        let result = finalize_json(
            &compiled.events,
            FinalizeOptions {
                max_materialized_weight: Some(1),
                ..FinalizeOptions::default()
            },
        );
        assert!(
            result
                .meta
                .errors
                .iter()
                .any(|error| error.code == "FINALIZE_REFERENCE_BUDGET_EXCEEDED")
        );
    }

    #[test]
    fn attribute_clone_lookup_keeps_materialization_limits_and_pointer_policy() {
        let compiled = compile(
            "a@{unit=\"cm\"}=1\ncopy=~a.@.unit",
            CompileOptions::default(),
        );
        for (options, code) in [
            (
                FinalizeOptions {
                    max_reference_depth: Some(0),
                    ..FinalizeOptions::default()
                },
                "FINALIZE_REFERENCE_DEPTH_EXCEEDED",
            ),
            (
                FinalizeOptions {
                    max_materialized_weight: Some(0),
                    ..FinalizeOptions::default()
                },
                "FINALIZE_REFERENCE_BUDGET_EXCEEDED",
            ),
        ] {
            let result = finalize_json(&compiled.events, options);
            assert!(
                result.meta.errors.iter().any(|error| error.code == code),
                "{:?}",
                result.meta.errors
            );
        }
        let pointer = compile(
            "a@{unit=\"cm\"}=1\ncopy=~>a.@.unit",
            CompileOptions::default(),
        );
        let result = finalize_json(&pointer.events, FinalizeOptions::default());
        assert!(
            result
                .meta
                .errors
                .iter()
                .any(|error| error.code == "FINALIZE_UNRESOLVED_REFERENCE")
        );
        assert!(
            result.document["copy"]
                .as_str()
                .expect("symbolic pointer")
                .starts_with("~>")
        );
    }

    #[test]
    fn attribute_clone_lookup_does_not_invent_missing_targets_or_bypass_cycles() {
        let mut compiled = compile(
            "a@{unit=\"cm\"}=1\ncopy=~a.@.unit",
            CompileOptions::default(),
        );
        let span = compiled.events[1].span;
        compiled.events[0]
            .annotations
            .get_mut("unit")
            .expect("unit")
            .value = Some(Value::CloneReference {
            segments: vec![ReferenceSegment::Key(String::from("copy"))],
            span,
        });
        let result = finalize_json(&compiled.events, FinalizeOptions::default());
        assert!(
            result
                .meta
                .errors
                .iter()
                .any(|error| error.code == "FINALIZE_REFERENCE_CYCLE"),
            "{:?}",
            result.meta.errors
        );
        if let Value::CloneReference { segments, .. } = &mut compiled.events[1].value {
            segments[1] = ReferenceSegment::Attr(String::from("missing"));
        }
        let result = finalize_json(&compiled.events, FinalizeOptions::default());
        assert!(
            result
                .meta
                .errors
                .iter()
                .any(|error| error.code == "FINALIZE_UNRESOLVED_REFERENCE")
        );
    }

    #[test]
    fn keeps_pointer_references_symbolic_in_json_values() {
        let source = "target = 99\nptr = ~>target\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(
            finalized.document,
            json!({ "ptr": "~>target", "target": 99 })
        );
        assert!(
            finalized
                .meta
                .errors
                .iter()
                .any(|error| error.code == "FINALIZE_UNRESOLVED_REFERENCE")
        );
    }

    #[test]
    fn unresolved_pointer_diagnostics_use_reference_token_span() {
        let source = "target = 99\nptr = ~>target\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        let error = finalized
            .meta
            .errors
            .iter()
            .find(|error| error.code == "FINALIZE_UNRESOLVED_REFERENCE")
            .expect("unresolved pointer diagnostic");

        assert_eq!(error.path.as_deref(), Some("$.ptr"));
        assert_eq!(error.span.expect("reference span").start.line, 2);
        assert_eq!(error.span.expect("reference span").start.column, 7);
        assert_eq!(error.span.expect("reference span").end.column, 15);
    }

    #[test]
    fn projected_clone_references_preserve_the_clone_path() {
        let source = "a = { x = 1 }\nb = ~a\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(
            &result.events,
            FinalizeOptions {
                materialization: Materialization::Projected,
                include_paths: vec![String::from("$.b.x")],
                ..FinalizeOptions::default()
            },
        );
        assert_eq!(finalized.document, json!({ "b": { "x": 1 } }));
    }

    #[test]
    fn finalize_json_enforces_max_materialized_weight_for_repeated_clone_expansion() {
        let source = "big = { a = 1, b = 2, c = 3 }\ncopy1 = ~big\ncopy2 = ~big\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(
            &result.events,
            FinalizeOptions {
                max_materialized_weight: Some(4),
                ..FinalizeOptions::default()
            },
        );

        assert_eq!(
            finalized.document,
            json!({
                "big": { "a": 1, "b": 2, "c": 3 },
                "copy1": { "a": 1, "b": 2, "c": 3 },
                "copy2": "~big"
            })
        );
        assert!(
            finalized
                .meta
                .errors
                .iter()
                .any(|error| error.code == "FINALIZE_REFERENCE_BUDGET_EXCEEDED"),
            "{:?}",
            finalized.meta.errors
        );
    }

    #[test]
    fn finalize_json_enforces_max_materialized_weight_for_transitive_clone_chains() {
        let source = "base = { a = 1, b = 2 }\ncopy1 = ~base\ncopy2 = ~copy1\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(
            &result.events,
            FinalizeOptions {
                max_materialized_weight: Some(3),
                ..FinalizeOptions::default()
            },
        );

        assert_eq!(
            finalized.document,
            json!({
                "base": { "a": 1, "b": 2 },
                "copy1": { "a": 1, "b": 2 },
                "copy2": "~copy1"
            })
        );
        assert!(
            finalized
                .meta
                .errors
                .iter()
                .any(|error| error.code == "FINALIZE_REFERENCE_BUDGET_EXCEEDED"),
            "{:?}",
            finalized.meta.errors
        );
    }

    #[test]
    fn finalize_json_enforces_max_reference_depth_for_transitive_clone_chains() {
        let source = "base = { a = 1, b = 2 }\ncopy1 = ~base\ncopy2 = ~copy1\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(
            &result.events,
            FinalizeOptions {
                max_reference_depth: Some(1),
                ..FinalizeOptions::default()
            },
        );

        assert_eq!(
            finalized.document,
            json!({
                "base": { "a": 1, "b": 2 },
                "copy1": { "a": 1, "b": 2 },
                "copy2": "~base"
            })
        );
        assert!(
            finalized
                .meta
                .errors
                .iter()
                .any(|error| error.code == "FINALIZE_REFERENCE_DEPTH_EXCEEDED"),
            "{:?}",
            finalized.meta.errors
        );
    }

    #[test]
    fn finalize_json_does_not_treat_container_nesting_as_reference_depth() {
        let source = "base = { value = { nested = 1 } }\nwrapper = { copy = ~base }\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(
            &result.events,
            FinalizeOptions {
                max_reference_depth: Some(1),
                ..FinalizeOptions::default()
            },
        );

        assert_eq!(
            finalized.document,
            json!({
                "base": { "value": { "nested": 1 } },
                "wrapper": { "copy": { "value": { "nested": 1 } } }
            })
        );
        assert!(
            !finalized
                .meta
                .errors
                .iter()
                .any(|error| error.code == "FINALIZE_REFERENCE_DEPTH_EXCEEDED"),
            "{:?}",
            finalized.meta.errors
        );
    }

    #[test]
    fn finalize_json_reports_reference_cycles_instead_of_recursing() {
        let events = vec![AssignmentEvent {
            path: aeon_core::CanonicalPath::root().member("a"),
            key: String::from("a"),
            source_plane: aeon_core::SourcePlane::Body,
            structural_id: None,
            datatype: Some(String::from("list")),
            annotations: BTreeMap::new(),
            annotation_order: Vec::new(),
            value: Value::ListNode {
                items: vec![Value::CloneReference {
                    segments: vec![ReferenceSegment::Key(String::from("a"))],
                    span: Span::zero(),
                }],
            },
            span: Span::zero(),
        }];
        let finalized = finalize_json(
            &events,
            FinalizeOptions {
                mode: FinalizeMode::Strict,
                ..FinalizeOptions::default()
            },
        );
        assert_eq!(finalized.document, json!({ "a": ["~a"] }));
        assert!(
            finalized
                .meta
                .errors
                .iter()
                .any(|error| error.code == "FINALIZE_REFERENCE_CYCLE"),
            "{:?}",
            finalized.meta.errors
        );
    }

    #[test]
    fn rejects_reserved_projection_keys() {
        let source = "\"@\" = 1\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(
            &result.events,
            FinalizeOptions {
                mode: FinalizeMode::Loose,
                ..FinalizeOptions::default()
            },
        );
        assert_eq!(finalized.document, json!({}));
        assert_eq!(finalized.meta.errors.len(), 1);
        assert_eq!(finalized.meta.errors[0].code, "FINALIZE_RESERVED_KEY");
    }

    #[test]
    fn rejects_host_dangerous_projection_keys() {
        let source = "\"__proto__\" = { polluted = \"yes\" }\npayload = { prototype = 1, constructor = 2 }\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());

        assert_eq!(finalized.document, json!({ "payload": {} }));
        assert_eq!(finalized.meta.errors.len(), 3);
        assert!(
            finalized
                .meta
                .errors
                .iter()
                .all(|error| error.code == "FINALIZE_RESERVED_KEY"),
            "{:?}",
            finalized.meta.errors
        );
    }

    #[test]
    fn projects_top_level_attributes_under_at_key() {
        let source = "title@{lang = \"en\"} = \"Hello\"\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(
            finalized.document,
            json!({
                "title": "Hello",
                "@": {
                    "title": {
                        "lang": "en"
                    }
                }
            })
        );
    }

    #[test]
    fn localizes_nested_object_attributes() {
        let source = "a@{b = 1} = { c@{d = 3} = 2 }\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(
            finalized.document,
            json!({
                "a": {
                    "c": 2,
                    "@": {
                        "c": {
                            "d": 3
                        }
                    }
                },
                "@": {
                    "a": {
                        "b": 1
                    }
                }
            })
        );
    }

    #[test]
    fn projects_indexed_child_attributes_under_at_items_for_lists() {
        let source = "width@{x:string = \"cm\"}:list = [@{unit:string = \"cm\"} = 3]\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(
            finalized.document,
            json!({
                "width": [3],
                "@": {
                    "width": {
                        "x": "cm",
                        "@items": {
                            "0": {
                                "unit": "cm"
                            }
                        }
                    }
                }
            })
        );
    }

    #[test]
    fn projects_indexed_child_attributes_under_at_items_for_node_children() {
        let source = "<page(@{role:string = \"title\"} = \"Hello\")>\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(
            finalized.document,
            json!({
                "page": {
                    "$node": "page",
                    "$children": ["Hello"]
                },
                "@": {
                    "page": {
                        "@items": {
                            "0": {
                                "role": "title"
                            }
                        }
                    }
                }
            })
        );
    }

    #[test]
    fn materializes_node_literals_with_reserved_projection_keys() {
        let source = "<view@{id = \"main\"}(\"hello\")>\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(
            finalized.document,
            json!({
                "view": {
                    "$node": "view",
                    "@": {
                        "id": "main"
                    },
                    "$children": ["hello"]
                }
            })
        );
    }

    #[test]
    fn materializes_nested_node_list_and_tuple_children_like_typescript() {
        let source = "<b(<a(1,2,3)>)>\n<c([1,2])>\n<d((1,2))>\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(
            &result.events,
            FinalizeOptions {
                mode: FinalizeMode::Loose,
                ..FinalizeOptions::default()
            },
        );
        assert_eq!(
            finalized.document,
            json!({
                "b": {
                    "$node": "b",
                    "$children": [
                        {
                            "$node": "a",
                            "$children": [1, 2, 3]
                        }
                    ]
                },
                "c": {
                    "$node": "c",
                    "$children": [
                        [1, 2]
                    ]
                },
                "d": {
                    "$node": "d",
                    "$children": [
                        [1, 2]
                    ]
                }
            })
        );
    }

    #[test]
    fn strips_literal_sigils_in_finalized_json_like_typescript() {
        let source = "hex = #Ff_FF\nrad = %1011\nenc = &QmFzZTY0\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(
            finalized.document,
            json!({
                "hex": "FfFF",
                "rad": "1011",
                "enc": "QmFzZTY0"
            })
        );
    }

    #[test]
    fn strips_underscore_separators_from_finalized_radix_strings() {
        let source = "mask = %101_0101\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(finalized.document, json!({ "mask": "1010101" }));
    }

    #[test]
    fn reports_radix_digits_that_exceed_declared_base_during_finalization() {
        let source = "mask:radix[10] = %1A\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(finalized.document, json!({ "mask": "1A" }));
        assert_eq!(finalized.meta.errors.len(), 1);
        assert!(
            finalized.meta.errors[0]
                .message
                .contains("declared radix 10")
        );
    }

    #[test]
    fn reports_radix_digits_that_exceed_decimal_alias_base_during_finalization() {
        let source = "mask:decimal = %1A\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(finalized.document, json!({ "mask": "1A" }));
        assert_eq!(finalized.meta.errors.len(), 1);
        assert!(
            finalized.meta.errors[0]
                .message
                .contains("declared radix 10")
        );
    }

    #[test]
    fn reports_unsafe_floating_numbers_during_finalization() {
        let source = "n = 9007199254740993.0\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(finalized.document, json!({ "n": "9007199254740993.0" }));
        assert_eq!(finalized.meta.errors.len(), 1);
        assert_eq!(finalized.meta.errors[0].code, "FINALIZE_UNSAFE_NUMBER");
    }

    #[test]
    fn reports_the_i64_minimum_as_unsafe_without_overflowing() {
        let source = "n = -9223372036854775808\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(finalized.document, json!({ "n": "-9223372036854775808" }));
        assert_eq!(finalized.meta.errors.len(), 1);
        assert_eq!(finalized.meta.errors[0].code, "FINALIZE_UNSAFE_NUMBER");
    }

    #[test]
    fn reports_infinity_as_outside_strict_json_profile() {
        let source = "limit:infinity = Infinity\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(finalized.document, json!({ "limit": "Infinity" }));
        assert_eq!(finalized.meta.errors.len(), 1);
        assert_eq!(
            finalized.meta.errors[0].code,
            "FINALIZE_JSON_PROFILE_INFINITY"
        );
        assert_eq!(
            finalized.meta.errors[0]
                .span
                .expect("infinity literal span")
                .start
                .column,
            18
        );
    }

    #[test]
    fn reports_nan_as_outside_strict_json_profile() {
        let source = "limit:nan = NaN\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(finalized.document, json!({ "limit": "NaN" }));
        assert_eq!(finalized.meta.errors.len(), 1);
        assert_eq!(finalized.meta.errors[0].code, "FINALIZE_JSON_PROFILE_NAN");
    }

    #[test]
    fn reports_symbols_as_lossy_in_strict_and_loose_json_profiles() {
        let source = "stage:symbol = |in review|\n";
        let result = compile(source, CompileOptions::default());

        let strict = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(strict.document, json!({ "stage": "in review" }));
        assert_eq!(strict.meta.errors.len(), 1);
        assert_eq!(strict.meta.errors[0].code, "FINALIZE_JSON_PROFILE_SYMBOL");

        let loose = finalize_json(
            &result.events,
            FinalizeOptions {
                mode: FinalizeMode::Loose,
                ..FinalizeOptions::default()
            },
        );
        assert_eq!(loose.document, json!({ "stage": "in review" }));
        assert_eq!(loose.meta.warnings.len(), 1);
        assert_eq!(loose.meta.warnings[0].code, "FINALIZE_JSON_PROFILE_SYMBOL");
    }

    #[test]
    fn materializes_none_null_literal_as_json_null() {
        let source = "limit:null = !none\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(finalized.document, json!({ "limit": null }));
        assert!(
            finalized.meta.errors.is_empty(),
            "{:?}",
            finalized.meta.errors
        );
    }

    #[test]
    fn reports_non_none_null_literal_as_outside_strict_json_profile() {
        let source = "limit:null = !\"postponed\"\n";
        let result = compile(source, CompileOptions::default());
        let finalized = finalize_json(&result.events, FinalizeOptions::default());
        assert_eq!(finalized.document, json!({ "limit": "!\"postponed\"" }));
        assert_eq!(finalized.meta.errors.len(), 1);
        assert_eq!(finalized.meta.errors[0].code, "FINALIZE_JSON_PROFILE_NULL");
    }

    #[derive(Debug, Deserialize, PartialEq)]
    struct GreetingDoc {
        greeting: String,
    }

    #[test]
    fn materializes_typed_struct_from_events() {
        let source = "greeting = \"Hello\"\n";
        let result = compile(source, CompileOptions::default());
        let document: GreetingDoc =
            finalize_into(&result.events, FinalizeOptions::default()).expect("typed finalize");
        assert_eq!(
            document,
            GreetingDoc {
                greeting: String::from("Hello"),
            }
        );
    }

    #[test]
    fn materializes_typed_struct_from_source() {
        let document: GreetingDoc = from_aeon_str(
            "greeting = \"Hello\"\n",
            CompileOptions::default(),
            FinalizeOptions::default(),
        )
        .expect("typed materialization");
        assert_eq!(
            document,
            GreetingDoc {
                greeting: String::from("Hello"),
            }
        );
    }

    #[test]
    fn returns_compile_errors_when_source_is_invalid() {
        let error = from_aeon_str::<GreetingDoc>(
            "greeting = {\n",
            CompileOptions::default(),
            FinalizeOptions::default(),
        )
        .expect_err("compile failure");
        assert!(matches!(error, MaterializeError::Compile(_)));
    }

    #[test]
    fn returns_finalize_errors_when_json_materialization_fails() {
        let source = "\"@\" = 1\n";
        let result = compile(source, CompileOptions::default());
        let error = finalize_into::<serde_json::Value>(
            &result.events,
            FinalizeOptions {
                mode: FinalizeMode::Loose,
                ..FinalizeOptions::default()
            },
        )
        .expect_err("finalize failure");
        assert!(matches!(error, MaterializeError::Finalize(_)));
    }

    #[test]
    fn returns_deserialize_errors_when_target_type_mismatches() {
        #[allow(dead_code)]
        #[derive(Debug, Deserialize)]
        struct WrongDoc {
            greeting: usize,
        }

        let error = from_aeon_str::<WrongDoc>(
            "greeting = \"Hello\"\n",
            CompileOptions::default(),
            FinalizeOptions::default(),
        )
        .expect_err("deserialize failure");
        assert!(matches!(error, MaterializeError::Deserialize(_)));
    }
}

#[cfg(test)]
mod lazy_attribute_target_regressions {
    use super::*;
    #[test]
    fn attribute_projection_is_not_reified_before_reference_admission() {
        for width in [32, 128] {
            let members = (0..width)
                .map(|i| format!("k{i}=\"{}\"", "x".repeat(128)))
                .collect::<Vec<_>>()
                .join(",");
            let compiled = compile(
                &format!("a@{{meta={{{members}}}}}=1\ncopy=~a.@.meta"),
                CompileOptions::default(),
            );
            assert!(compiled.errors.is_empty(), "{:?}", compiled.errors);
            let targets = index_event_values(&compiled.events);
            let materialized = targets
                .values()
                .find_map(|target| match target {
                    IndexedTarget::Attribute { materialized, .. } => Some(materialized),
                    _ => None,
                })
                .expect("borrowed attribute target");
            assert!(materialized.get().is_none());
            let projection = Projection::new(Materialization::Projected, vec!["$.copy".into()]);
            for (weight, depth, code) in [
                (None, Some(0), "FINALIZE_REFERENCE_DEPTH_EXCEEDED"),
                (Some(0), None, "FINALIZE_REFERENCE_BUDGET_EXCEEDED"),
                (Some(1), Some(1), "FINALIZE_REFERENCE_BUDGET_EXCEEDED"),
            ] {
                let mut errors = Vec::new();
                payload_to_json(
                    &compiled.events,
                    &projection,
                    &targets,
                    FinalizeMode::Strict,
                    &mut errors,
                    &mut Vec::new(),
                    &mut BTreeSet::new(),
                    &mut MaterializationTracker::new(weight, depth),
                );
                assert_eq!(errors[0].code, code);
                assert!(
                    materialized.get().is_none(),
                    "rejected reference projected its attribute AST"
                );
            }
            let mut errors = Vec::new();
            let result = payload_to_json(
                &compiled.events,
                &projection,
                &targets,
                FinalizeMode::Strict,
                &mut errors,
                &mut Vec::new(),
                &mut BTreeSet::new(),
                &mut MaterializationTracker::new(Some(width), Some(1)),
            );
            assert!(errors.is_empty(), "{errors:?}");
            assert_eq!(
                result["copy"].as_object().expect("projected object").len(),
                width
            );
            assert!(materialized.get().is_some());
        }
    }
}
