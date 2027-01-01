mod header_prose;
pub use header_prose::{add_alternative, validate_document, validate_schema_stream};

use std::cell::Cell;
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::rc::Rc;
use std::sync::LazyLock;

use regex::Regex;
use sansa_runtime::property::{
    PropertyAccess, PropertyAccessContext, PropertyAccessError, PropertyNodeKind, PropertyScopeRole,
};

#[cfg(test)]
mod property_selector_tests;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;

use aes_telex::{TelexLimits, TelexRecord, format_datatype_descriptor};

use aeon_core::{
    RadixBaseResolution, SansaResolveBinding, SansaResolveNamespace, SansaResolveOptions,
    SansaRoot, SansaSelector, parse_sansa_address, radix_digit_value, render_sansa_address,
    resolve_radix_base_from_datatype, resolve_sansa_address,
};

#[derive(Debug, Clone, Deserialize)]
pub struct ValidationEnvelope {
    pub aes: Vec<AesEvent>,
    pub schema: Option<Schema>,
    #[serde(default)]
    pub options: ValidationOptions,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationOptions {
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default = "default_trailing_separator_policy")]
    pub trailing_separator_delimiter_policy: String,
    #[serde(default)]
    pub resource_policy: Option<JsonValue>,
}

fn default_mode() -> String {
    String::from("v1")
}

fn default_trailing_separator_policy() -> String {
    String::from("off")
}

pub const SELECTOR_COUNT_MAX: usize = i32::MAX as usize;
pub const SELECTOR_COUNT_KEYS: [&str; 2] = ["find_at_least", "find_at_most"];

const MAX_SCHEMA_REGEX_LENGTH: usize = 512;
const PORTABLE_REGEX_ESCAPES: &[char] = &[
    '0', 'b', 'B', 'd', 'D', 'f', 'n', 'r', 's', 'S', 't', 'v', 'w', 'W', '\\', '^', '$', '.', '|',
    '?', '*', '+', '(', ')', '[', ']', '{', '}', '-',
];

fn is_regex_quantifier_start(chars: &[char], index: usize) -> bool {
    matches!(chars.get(index), Some('*' | '+' | '{'))
}

fn has_nested_quantified_group(pattern: &str) -> bool {
    let chars: Vec<char> = pattern.chars().collect();
    let mut stack: Vec<bool> = Vec::new();
    let mut escaped = false;
    let mut in_class = false;

    for (index, char) in chars.iter().enumerate() {
        if escaped {
            escaped = false;
            continue;
        }
        if *char == '\\' {
            escaped = true;
            continue;
        }
        if *char == '[' {
            in_class = true;
            continue;
        }
        if *char == ']' && in_class {
            in_class = false;
            continue;
        }
        if in_class {
            continue;
        }
        if *char == '(' {
            stack.push(false);
            continue;
        }
        if *char == ')' {
            let Some(has_inner_quantifier) = stack.pop() else {
                continue;
            };
            if has_inner_quantifier && is_regex_quantifier_start(&chars, index + 1) {
                return true;
            }
            if is_regex_quantifier_start(&chars, index + 1)
                && let Some(parent) = stack.last_mut()
            {
                *parent = true;
            }
            continue;
        }
        if is_regex_quantifier_start(&chars, index)
            && let Some(current) = stack.last_mut()
        {
            *current = true;
        }
    }

    false
}

fn portable_pattern_problem(pattern: &str) -> Option<&'static str> {
    if pattern.len() > MAX_SCHEMA_REGEX_LENGTH {
        return Some("regex exceeds maximum length");
    }

    let chars: Vec<char> = pattern.chars().collect();
    let mut stack: Vec<char> = Vec::new();
    let mut escaped = false;
    let mut in_class = false;
    for (index, char) in chars.iter().enumerate() {
        if escaped {
            if char.is_ascii_digit() && *char != '0' {
                return Some("backreferences are not part of the AEOS portable pattern profile");
            }
            if matches!(*char, 'p' | 'P') && matches!(chars.get(index + 1), Some('{')) {
                return Some(
                    "Unicode property escapes are not part of the AEOS portable pattern profile",
                );
            }
            if *char == 'k' && matches!(chars.get(index + 1), Some('<')) {
                return Some(
                    "named backreferences are not part of the AEOS portable pattern profile",
                );
            }
            if char.is_ascii_alphanumeric() && !PORTABLE_REGEX_ESCAPES.contains(char) {
                return Some("unsupported escape sequence");
            }
            escaped = false;
            continue;
        }
        if *char == '\\' {
            escaped = true;
            continue;
        }
        if in_class {
            if *char == ']' {
                in_class = false;
            }
            continue;
        }
        if *char == '[' {
            in_class = true;
            continue;
        }
        if *char == '(' {
            if matches!(chars.get(index + 1), Some('?'))
                && !matches!(chars.get(index + 2), Some(':'))
            {
                return Some(
                    "lookaround, named groups, and inline regex flags are not part of the AEOS portable pattern profile",
                );
            }
            stack.push('(');
            continue;
        }
        if *char == ')' && stack.pop().is_none() {
            return Some("unmatched closing group");
        }
    }

    if escaped {
        return Some("trailing escape");
    }
    if in_class {
        return Some("unterminated character class");
    }
    if !stack.is_empty() {
        return Some("unterminated group");
    }
    if has_nested_quantified_group(pattern) {
        return Some("regex contains a nested quantified group");
    }
    if Regex::new(pattern).is_err() {
        return Some("regex is not valid portable syntax");
    }
    None
}

fn matches_portable_pattern(pattern: &str, value: &str) -> bool {
    if portable_pattern_problem(pattern).is_some() {
        return false;
    }
    let anchored = format!(
        "{}{}{}",
        if pattern.starts_with('^') { "" } else { "^" },
        pattern,
        if pattern.ends_with('$') { "" } else { "$" },
    );
    Regex::new(&anchored).is_ok_and(|regex| regex.is_match(value))
}

#[derive(Debug, Clone)]
struct ResourcePolicy {
    max_events: usize,
    max_rules: usize,
    max_any_of_cases: usize,
    max_schema_depth: usize,
    max_path_length: usize,
    max_reference_resolution_steps: usize,
    max_selector_expansions: usize,
    max_identity_inspections: usize,
    max_property_inspections: usize,
    max_string_length_default: usize,
    max_container_children_default: usize,
}

impl Default for ResourcePolicy {
    fn default() -> Self {
        Self {
            max_events: 100_000,
            max_rules: 10_000,
            max_any_of_cases: 64,
            max_schema_depth: 64,
            max_path_length: 4_096,
            max_reference_resolution_steps: 64,
            max_selector_expansions: 100_000,
            max_identity_inspections: 10_000,
            max_property_inspections: 10_000,
            max_string_length_default: 10_000_000,
            max_container_children_default: 1_000_000,
        }
    }
}

fn resolve_resource_policy(
    schema_policy: Option<&JsonValue>,
    option_policy: Option<&JsonValue>,
    ctx: &mut DiagContext,
) -> ResourcePolicy {
    let mut policy = ResourcePolicy::default();
    normalize_resource_policy(&mut policy, schema_policy, "schema", ctx);
    normalize_resource_policy(&mut policy, option_policy, "option", ctx);
    policy
}

fn normalize_resource_policy(
    policy: &mut ResourcePolicy,
    input: Option<&JsonValue>,
    source: &str,
    ctx: &mut DiagContext,
) {
    let Some(input) = input else {
        return;
    };
    let Some(map) = input.as_object() else {
        emit_resource_error(
            ctx,
            "$",
            format!("{source} resource policy must be an object"),
            None,
        );
        return;
    };
    for (key, value) in map {
        if key == "max_property_inspections" {
            if let Some(number) = value.as_f64()
                && number.is_finite()
                && number.fract() == 0.0
                && (0.0..=1_000_000.0).contains(&number)
            {
                policy.max_property_inspections = number as usize;
            } else {
                emit_resource_error(
                    ctx,
                    "$",
                    "max_property_inspections must be an integer in0..1000000".into(),
                    None,
                );
            }
            continue;
        }
        let Some(number) = value.as_u64() else {
            emit_resource_error(
                ctx,
                "$",
                format!("{source} resource policy {key} must be a non-negative integer"),
                None,
            );
            continue;
        };
        if key == "max_identity_inspections" && number > 9_007_199_254_740_991 {
            emit_resource_error(
                ctx,
                "$",
                "max_identity_inspections exceeds the portable safe integer range".into(),
                None,
            );
            continue;
        }
        let Ok(number) = usize::try_from(number) else {
            emit_resource_error(
                ctx,
                "$",
                format!("{source} resource policy {key} exceeds platform limits"),
                None,
            );
            continue;
        };
        match key.as_str() {
            "max_events" => policy.max_events = number,
            "max_rules" => policy.max_rules = number,
            "max_any_of_cases" => policy.max_any_of_cases = number,
            "max_schema_depth" => policy.max_schema_depth = number,
            "max_path_length" => policy.max_path_length = number,
            "max_reference_resolution_steps" => policy.max_reference_resolution_steps = number,
            "max_selector_expansions" => policy.max_selector_expansions = number,
            "max_identity_inspections" => policy.max_identity_inspections = number,
            "max_string_length_default" => policy.max_string_length_default = number,
            "max_container_children_default" => policy.max_container_children_default = number,
            _ => emit_resource_error(
                ctx,
                "$",
                format!("Unknown {source} resource policy key: {key}"),
                None,
            ),
        }
    }
}

fn emit_resource_error(
    ctx: &mut DiagContext,
    path: &str,
    message: String,
    span: Option<[usize; 2]>,
) {
    emit_error(
        ctx,
        ValidationDiagnostic {
            path: Some(String::from(path)),
            code: String::from("invalid_schema_policy"),
            phase: String::from("schema_validation"),
            span,
        },
    );
    let _ = message;
}

fn is_string_like_value_type(value_type: &str) -> bool {
    matches!(
        value_type,
        "StringLiteral"
            | "ProseLiteral"
            | "TrimtickLiteral"
            | "SymbolicLiteral"
            | "SeparatorLiteral"
            | "HexLiteral"
            | "EncodingLiteral"
            | "NullLiteral"
            | "DateLiteral"
            | "TimeLiteral"
            | "DateTimeLiteral"
            | "WTCDateTimeLiteral"
    )
}

fn string_like_payload_len(
    value_type: &str,
    raw: &str,
    value: Option<&JsonValue>,
) -> Option<usize> {
    if !is_string_like_value_type(value_type) {
        return None;
    }
    string_value(value)
        .filter(|inner| !inner.is_empty())
        .map(|inner| inner.chars().count())
        .or_else(|| Some(raw.chars().count()))
}

fn enforce_string_length_resource_budget(
    info: &EventInfo,
    path: &str,
    policy: &ResourcePolicy,
    ctx: &mut DiagContext,
) {
    enforce_string_length_resource_budget_inner(
        StringLengthResourceInput {
            value_type: &info.value_type,
            raw: &info.raw,
            value: info.value.as_ref(),
            span: info.span,
            attributes: &info.attributes,
            path,
        },
        policy,
        ctx,
    );
}

fn enforce_attribute_string_length_resource_budget(
    info: &EventInfo,
    path: &str,
    policy: &ResourcePolicy,
    ctx: &mut DiagContext,
) {
    enforce_string_length_resource_budget_inner(
        StringLengthResourceInput {
            value_type: &info.value_type,
            raw: &info.raw,
            value: info.value.as_ref(),
            span: info.span,
            attributes: &info.attributes,
            path,
        },
        policy,
        ctx,
    );
}

struct StringLengthResourceInput<'a> {
    value_type: &'a str,
    raw: &'a str,
    value: Option<&'a JsonValue>,
    span: Option<[usize; 2]>,
    attributes: &'a BTreeMap<String, EventInfo>,
    path: &'a str,
}

fn enforce_string_length_resource_budget_inner(
    input: StringLengthResourceInput<'_>,
    policy: &ResourcePolicy,
    ctx: &mut DiagContext,
) {
    if let Some(payload_len) = string_like_payload_len(input.value_type, input.raw, input.value)
        && payload_len > policy.max_string_length_default
    {
        emit_resource_error(
            ctx,
            input.path,
            format!(
                "String-like payload length {payload_len} exceeds max_string_length_default {}",
                policy.max_string_length_default
            ),
            input.span,
        );
    }
    for (key, attribute) in input.attributes {
        enforce_attribute_string_length_resource_budget(
            attribute,
            &format_attribute_path(input.path, key),
            policy,
            ctx,
        );
    }
}

fn inspect_schema_resource_shape(schema: &Schema, policy: &ResourcePolicy, ctx: &mut DiagContext) {
    for rule in &schema.rules {
        let rule_path = rule
            .path
            .as_ref()
            .filter(|path| !path.is_empty())
            .or_else(|| {
                rule.selector
                    .as_ref()
                    .filter(|selector| !selector.is_empty())
            })
            .map_or("$", String::as_str);
        if rule_path.len() > policy.max_path_length {
            emit_resource_error(
                ctx,
                rule_path,
                format!(
                    "Rule path length {} exceeds max_path_length {}",
                    rule_path.len(),
                    policy.max_path_length
                ),
                None,
            );
        }
        inspect_constraint_resource_shape(&rule.constraints, rule_path, 1, policy, ctx);
    }
    for (datatype, constraints) in &schema.datatype_rules {
        inspect_constraint_resource_shape(
            constraints,
            &format!("datatype_rules.{datatype}"),
            1,
            policy,
            ctx,
        );
    }
}

fn inspect_constraint_resource_shape(
    constraints: &JsonValue,
    path: &str,
    depth: usize,
    policy: &ResourcePolicy,
    ctx: &mut DiagContext,
) {
    if depth > policy.max_schema_depth {
        emit_resource_error(
            ctx,
            path,
            format!(
                "Schema constraint depth exceeds max_schema_depth {}",
                policy.max_schema_depth
            ),
            None,
        );
        return;
    }
    let Some(map) = constraints.as_object() else {
        return;
    };
    if let Some(any_of) = map.get("any_of").and_then(JsonValue::as_array) {
        if any_of.len() > policy.max_any_of_cases {
            emit_resource_error(
                ctx,
                path,
                format!(
                    "any_of case count {} exceeds max_any_of_cases {}",
                    any_of.len(),
                    policy.max_any_of_cases
                ),
                None,
            );
        }
        for (index, branch) in any_of.iter().enumerate() {
            inspect_constraint_resource_shape(
                branch,
                &format!("{path}.any_of[{index}]"),
                depth + 1,
                policy,
                ctx,
            );
        }
    }
    if let Some(attributes) = map.get("attributes").and_then(JsonValue::as_object) {
        for (key, child) in attributes {
            inspect_constraint_resource_shape(
                child,
                &format_attribute_path(path, key),
                depth + 1,
                policy,
                ctx,
            );
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct Schema {
    #[serde(default)]
    pub rules: Vec<SchemaRule>,
    #[serde(default)]
    pub datatype_rules: BTreeMap<String, JsonValue>,
    #[serde(default)]
    pub datatype_allowlist: Vec<String>,
    #[serde(default = "default_world")]
    pub world: String,
    #[serde(default)]
    pub reference_policy: Option<String>,
    #[serde(default)]
    pub resource_policy: Option<JsonValue>,
}

fn default_world() -> String {
    String::from("open")
}

#[derive(Debug, Clone, Deserialize)]
pub struct SchemaRule {
    pub path: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub constraints: JsonValue,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AesEvent {
    pub path: EventPath,
    pub key: String,
    #[serde(default, rename = "sourcePlane")]
    pub source_plane: Option<AesSourcePlane>,
    #[serde(default, rename = "structuralId")]
    pub structural_id: Option<String>,
    #[serde(default)]
    pub datatype: Option<String>,
    #[serde(default)]
    pub annotations: BTreeMap<String, AttributeEntry>,
    pub value: EventValue,
    #[serde(default)]
    pub span: Option<SpanInput>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AesSourcePlane {
    Header,
    Body,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AttributeEntry {
    #[serde(default, rename = "structuralId")]
    pub structural_id: Option<String>,
    pub value: EventValue,
    #[serde(default)]
    pub datatype: Option<String>,
    #[serde(default)]
    pub annotations: BTreeMap<String, AttributeEntry>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EventPath {
    #[serde(default)]
    pub segments: Vec<PathSegmentInput>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PathSegmentInput {
    #[serde(rename = "type")]
    pub segment_type: String,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub index: Option<JsonValue>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EventValue {
    #[serde(default, rename = "structuralId")]
    pub structural_id: Option<String>,
    #[serde(rename = "type")]
    pub value_type: String,
    #[serde(default)]
    pub raw: Option<String>,
    #[serde(default)]
    pub value: Option<JsonValue>,
    #[serde(default)]
    pub path: Option<Vec<ReferencePathSegment>>,
    #[serde(default)]
    pub elements: Vec<EventValue>,
    #[serde(default)]
    pub bindings: Vec<JsonValue>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum ReferencePathSegment {
    Member(String),
    Index(i64),
    Attribute {
        #[serde(rename = "type")]
        segment_type: String,
        key: String,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum SpanInput {
    Pair([usize; 2]),
    Object { start: OffsetOnly, end: OffsetOnly },
}

#[derive(Debug, Clone, Deserialize)]
pub struct OffsetOnly {
    pub offset: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResultEnvelope {
    pub ok: bool,
    pub errors: Vec<ValidationDiagnostic>,
    pub warnings: Vec<ValidationDiagnostic>,
    pub guarantees: BTreeMap<String, Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ValidationDiagnostic {
    pub path: Option<String>,
    pub code: String,
    pub phase: String,
    pub span: Option<[usize; 2]>,
}

#[derive(Debug, Clone, Default)]
struct DiagContext {
    // Attribute paths actually checked, including successful alternative probes.
    covered_attributes: BTreeSet<String>,
    errors: Vec<ValidationDiagnostic>,
    warnings: Vec<ValidationDiagnostic>,
}

// Namespace insertion and later selector checks must preserve first encounter.
type EventIndex = IndexMap<String, EventInfo>;
type ExpandedRules = IndexMap<String, JsonValue>;

#[derive(Debug, Clone)]
struct EventInfo {
    span: Option<[usize; 2]>,
    // Batches can overlap. Only the receiving span changes on resolution.
    data: Rc<EventData>,
}

impl std::ops::Deref for EventInfo {
    type Target = EventData;

    fn deref(&self) -> &Self::Target {
        &self.data
    }
}

#[derive(Debug)]
struct EventData {
    fallback: bool,
    identity: Option<String>,
    value_type: String,
    datatype: Option<String>,
    raw: String,
    value: Option<JsonValue>,
    attributes: BTreeMap<String, EventInfo>,
    reference_path: Option<Vec<ReferencePathSegment>>,
}

const KNOWN_CONSTRAINT_KEYS: &[&str] = &[
    "required",
    "find_at_least",
    "find_at_most",
    "kind",
    "any_of",
    "nullable",
    "allow_infinity",
    "allow_nan",
    "null_value",
    "null_values",
    "toggle_pair",
    "reference",
    "reference_kind",
    "reference_target_pattern",
    "resolve_reference_form",
    "container_kind",
    "number_form",
    "integral",
    "length_exact",
    "min_children",
    "max_children",
    "sign",
    "min_digits",
    "max_digits",
    "radix",
    "allow_unspecified_radix",
    "min_value",
    "max_value",
    "min_length",
    "max_length",
    "temporal_max_second",
    "temporal_max_fraction_digits",
    "temporal_min_year",
    "temporal_max_year",
    "temporal_context_policy",
    "pattern",
    "datatype",
    "attributes",
    "closed_attributes",
];

#[must_use]
pub fn validate(envelope: &ValidationEnvelope) -> ResultEnvelope {
    validate_inner(
        &envelope.aes,
        envelope.schema.as_ref(),
        &envelope.options,
        None,
    )
}

/// Decode tagged Telex 2 and apply an AEOS schema to both planes.
/// Attribute-addressed records are restored as event annotations, while their
/// identities remain event metadata and never become path identity.
#[must_use]
pub fn validate_telex(
    input: &str,
    schema: Schema,
    options: ValidationOptions,
    limits: &TelexLimits,
    registered_fields: &[&str],
) -> ResultEnvelope {
    validate_telex_with_edition(
        input,
        schema,
        options,
        limits,
        registered_fields,
        aeon_core::TelexEdition::Revised,
    )
}

/// Decode an explicitly historical Telex 1 stream before applying AEOS.
#[must_use]
pub fn validate_telex_legacy(
    input: &str,
    schema: Schema,
    options: ValidationOptions,
    limits: &TelexLimits,
    registered_fields: &[&str],
) -> ResultEnvelope {
    validate_telex_with_edition(
        input,
        schema,
        options,
        limits,
        registered_fields,
        aeon_core::TelexEdition::Legacy,
    )
}

fn validate_telex_with_edition(
    input: &str,
    schema: Schema,
    options: ValidationOptions,
    limits: &TelexLimits,
    registered_fields: &[&str],
    edition: aeon_core::TelexEdition,
) -> ResultEnvelope {
    let parsed = match edition.parse(input, limits) {
        Ok(parsed) => parsed,
        Err(error) => return failing_telex_envelope(error.code),
    };
    let portable = edition.validate(
        &parsed.records,
        &parsed.profile,
        parsed.projection.as_deref(),
        registered_fields,
        limits,
    );
    if !portable.valid {
        return ResultEnvelope {
            ok: false,
            errors: portable
                .diagnostics
                .into_iter()
                .map(|diagnostic| ValidationDiagnostic {
                    path: diagnostic.path,
                    code: diagnostic.code.to_owned(),
                    phase: "aes_validation".to_owned(),
                    span: None,
                })
                .collect(),
            warnings: Vec::new(),
            guarantees: BTreeMap::new(),
        };
    }
    match edition {
        aeon_core::TelexEdition::Revised => {
            validate_telex_records(&parsed.records, Some(schema), options)
        }
        aeon_core::TelexEdition::Legacy => {
            validate_telex_records_legacy(&parsed.records, Some(schema), options)
        }
    }
}

/// Apply AEOS to already-decoded, event-locally valid portable AES records.
#[must_use]
pub fn validate_telex_records(
    records: &[TelexRecord],
    schema: Option<Schema>,
    options: ValidationOptions,
) -> ResultEnvelope {
    validate_portable_planes(records, schema.as_ref(), &options)
}

fn validate_portable_planes(
    records: &[TelexRecord],
    schema: Option<&Schema>,
    options: &ValidationOptions,
) -> ResultEnvelope {
    let (headers, body) = records.split_at(records.partition_point(|r| r.contains("header")));
    let mut events = portable_records_to_aeos(headers, "header");
    for event in &mut events {
        event.source_plane = Some(AesSourcePlane::Header);
        event.path.segments.insert(
            0,
            PathSegmentInput {
                segment_type: "header".into(),
                key: None,
                index: None,
            },
        );
    }
    events.extend(portable_records_to_aeos(body, "path"));
    validate_inner(&events, schema, options, Some(body))
}

/// Apply the historical body-only schema check to validated Telex 1 records.
#[must_use]
pub fn validate_telex_records_legacy(
    records: &[TelexRecord],
    schema: Option<Schema>,
    options: ValidationOptions,
) -> ResultEnvelope {
    let aes = portable_records_to_aeos(records, "path");
    validate_inner(&aes, schema.as_ref(), &options, Some(records))
}

fn failing_telex_envelope(code: &'static str) -> ResultEnvelope {
    ResultEnvelope {
        ok: false,
        errors: vec![ValidationDiagnostic {
            path: Some("$".to_owned()),
            code: code.to_owned(),
            phase: "telex_decode".to_owned(),
            span: None,
        }],
        warnings: Vec::new(),
        guarantees: BTreeMap::new(),
    }
}

fn portable_records_to_aeos(records: &[TelexRecord], address_field: &str) -> Vec<AesEvent> {
    let mut body = Vec::<(String, AesEvent)>::new();
    let mut attributes = Vec::<(&str, &TelexRecord)>::new();
    for record in records {
        let Some(path) = record.get(address_field) else {
            continue;
        };
        if is_attribute_record(path) {
            attributes.push((path, record));
            continue;
        }
        if let Some(event) = portable_aeos_event(path, record) {
            body.push((path.to_owned(), event));
        }
    }
    let mut by_address = if attributes.is_empty() {
        BTreeMap::new()
    } else {
        body.iter()
            .enumerate()
            .map(|(index, (path, _))| (path.clone(), index))
            .collect()
    };
    // Process actual attribute owners before their descendants, independent of
    // input order. Missing owners remain navigation-only, without invented values.
    attributes.sort_by_key(|(path, _)| path.len());
    for (path, record) in attributes {
        if let Some((owner, key)) = direct_attribute_owner(path)
            && let Some(index) = by_address.get(&owner)
        {
            insert_portable_attribute(&mut body[*index].1.annotations, &[key], record);
        } else if let Some((owner, keys)) = split_attribute_path(path)
            && let Some(index) = by_address.get(&owner)
        {
            insert_portable_attribute(&mut body[*index].1.annotations, &keys, record);
        } else if let Some(event) = portable_aeos_event(path, record) {
            // A partial stream may supply an attribute without its owner.
            // Preserve that actual occurrence for indexing and constraints.
            by_address.insert(path.to_owned(), body.len());
            body.push((path.to_owned(), event));
        }
    }
    body.into_iter().map(|(_, event)| event).collect()
}

fn portable_aeos_event(path: &str, record: &TelexRecord) -> Option<AesEvent> {
    let (event_path, key) = portable_event_path(path)?;
    Some(AesEvent {
        path: event_path,
        key,
        source_plane: Some(AesSourcePlane::Body),
        structural_id: record.get("identity").map(str::to_owned),
        datatype: portable_datatype(record),
        annotations: BTreeMap::new(),
        value: portable_event_value(record),
        span: portable_span(record.get("span")),
    })
}

fn portable_datatype(record: &TelexRecord) -> Option<String> {
    record.datatype().map(format_datatype_descriptor)
}

fn portable_event_value(record: &TelexRecord) -> EventValue {
    let value_type = record.get("kind").unwrap_or("").to_owned();
    let raw = record.get("value").map(str::to_owned);
    let value = raw.as_deref().map(|value| match value_type.as_str() {
        "BooleanLiteral" => JsonValue::Bool(value == "true"),
        "NullLiteral" => serde_json::json!({"mode": if matches!(value, "none" | "notSet" | "notApplicable" | "tombstone") { "reserved" } else { "reason" }, "value": value}),
        _ => JsonValue::String(value.to_owned()),
    });
    let path = matches!(value_type.as_str(), "CloneReference" | "PointerReference")
        .then(|| raw.as_deref().and_then(portable_reference_path))
        .flatten();
    EventValue {
        structural_id: None,
        value_type,
        raw,
        value,
        path,
        elements: Vec::new(),
        bindings: Vec::new(),
    }
}

fn insert_portable_attribute(
    target: &mut BTreeMap<String, AttributeEntry>,
    keys: &[String],
    record: &TelexRecord,
) {
    let Some((first, rest)) = keys.split_first() else {
        return;
    };
    let entry = target
        .entry(first.clone())
        .or_insert_with(|| AttributeEntry {
            structural_id: record.get("identity").map(str::to_owned),
            value: portable_event_value(record),
            datatype: portable_datatype(record),
            annotations: BTreeMap::new(),
        });
    if rest.is_empty() {
        *entry = AttributeEntry {
            structural_id: record.get("identity").map(str::to_owned),
            value: portable_event_value(record),
            datatype: portable_datatype(record),
            annotations: std::mem::take(&mut entry.annotations),
        };
    } else {
        insert_portable_attribute(&mut entry.annotations, rest, record);
    }
}

// Portable member names are JSON strings when quoted. An attribute
// separator inside such a name is data, including after an escaped quote.
fn attribute_markers(path: &str) -> impl Iterator<Item = usize> + '_ {
    let mut quoted = false;
    let mut escaped = false;
    path.bytes().enumerate().filter_map(move |(index, byte)| {
        if escaped {
            escaped = false;
        } else if quoted && byte == b'\\' {
            escaped = true;
        } else if byte == b'"' {
            quoted = !quoted;
        } else if !quoted && byte == b'.' && path[index..].starts_with(".@.") {
            return Some(index);
        }
        None
    })
}

fn split_attribute_path(path: &str) -> Option<(String, Vec<String>)> {
    let marker = attribute_markers(path).next()?;
    let owner = path[..marker].to_owned();
    let mut keys = Vec::new();
    let mut cursor = marker + 3;
    loop {
        let (key, end) = portable_member(path, cursor)?;
        keys.push(key);
        cursor = end;
        if cursor == path.len() {
            break;
        }
        if !path[cursor..].starts_with(".@.") {
            return None;
        }
        cursor += 3;
    }
    Some((owner, keys))
}

fn is_attribute_record(path: &str) -> bool {
    direct_attribute_owner(path).is_some()
}

fn direct_attribute_owner(path: &str) -> Option<(String, String)> {
    let marker = attribute_markers(path).last()?;
    let (key, end) = portable_member(path, marker + 3)?;
    (end == path.len()).then(|| (path[..marker].to_owned(), key))
}

fn portable_event_path(path: &str) -> Option<(EventPath, String)> {
    let mut cursor = 1;
    let mut segments = Vec::new();
    let mut key = String::new();
    while cursor < path.len() {
        if path[cursor..].starts_with(".@.") {
            let (member, end) = portable_member(path, cursor + 3)?;
            key = member.clone();
            segments.push(PathSegmentInput {
                segment_type: "attribute".to_owned(),
                key: Some(member),
                index: None,
            });
            cursor = end;
        } else if path.as_bytes().get(cursor) == Some(&b'.') {
            let (member, end) = portable_member(path, cursor + 1)?;
            key = member.clone();
            segments.push(PathSegmentInput {
                segment_type: "member".to_owned(),
                key: Some(member),
                index: None,
            });
            cursor = end;
        } else if path.as_bytes().get(cursor) == Some(&b'[') {
            let end = path[cursor + 1..].find(']')? + cursor + 1;
            let index = path[cursor + 1..end].to_owned();
            let numeric_index = index.parse::<u64>().ok()?;
            key = index.clone();
            segments.push(PathSegmentInput {
                segment_type: "index".to_owned(),
                key: None,
                index: Some(JsonValue::from(numeric_index)),
            });
            cursor = end + 1;
        } else {
            return None;
        }
    }
    Some((EventPath { segments }, key))
}

fn portable_member(path: &str, cursor: usize) -> Option<(String, usize)> {
    let bytes = path.as_bytes();
    if bytes.get(cursor) == Some(&b'[') {
        let mut end = cursor + 2;
        let mut escaped = false;
        while end < bytes.len() {
            if escaped {
                escaped = false;
            } else if bytes[end] == b'\\' {
                escaped = true;
            } else if bytes[end] == b'"' {
                break;
            }
            end += 1;
        }
        if bytes.get(end + 1) != Some(&b']') {
            return None;
        }
        return serde_json::from_str::<String>(&path[cursor + 1..=end])
            .ok()
            .map(|key| (key, end + 2));
    }
    let mut end = cursor;
    while bytes
        .get(end)
        .is_some_and(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
    {
        end += 1;
    }
    (end > cursor).then(|| (path[cursor..end].to_owned(), end))
}

fn portable_reference_path(path: &str) -> Option<Vec<ReferencePathSegment>> {
    let (event_path, _) = portable_event_path(path)?;
    event_path
        .segments
        .into_iter()
        .map(|segment| match segment.segment_type.as_str() {
            "member" => segment.key.map(ReferencePathSegment::Member),
            "attribute" => segment.key.map(|key| ReferencePathSegment::Attribute {
                segment_type: "attr".to_owned(),
                key,
            }),
            "index" => segment.index.and_then(|index| {
                index
                    .as_u64()
                    .and_then(|value| i64::try_from(value).ok())
                    .map(ReferencePathSegment::Index)
            }),
            _ => None,
        })
        .collect()
}

fn portable_span(span: Option<&str>) -> Option<SpanInput> {
    let (start, end) = span?.split_once(':')?;
    Some(SpanInput::Object {
        start: OffsetOnly {
            offset: start.parse().ok()?,
        },
        end: OffsetOnly {
            offset: end.parse().ok()?,
        },
    })
}

pub fn validate_cts_payload(payload: &str) -> Result<String, String> {
    let mut envelope: ValidationEnvelope =
        serde_json::from_str(payload).map_err(|_| String::from("Invalid JSON input"))?;

    if envelope.options.mode != "v1" {
        return Err(format!("Unsupported mode: {}", envelope.options.mode));
    }

    if let Some(schema) = &mut envelope.schema {
        for (index, key) in invalid_json_selector_counts(payload, schema, true)
            .map_err(|_| String::from("Invalid JSON input"))?
        {
            schema.rules[index].constraints[key] = JsonValue::Null;
        }
    }
    let result = validate(&envelope);
    serde_json::to_string_pretty(&result)
        .map_err(|error| format!("Failed to encode result: {error}"))
}

fn validate_inner(
    aes: &[AesEvent],
    schema: Option<&Schema>,
    options: &ValidationOptions,
    portable_records: Option<&[TelexRecord]>,
) -> ResultEnvelope {
    let mut ctx = DiagContext::default();
    let resource_policy = resolve_resource_policy(
        schema.and_then(|schema| schema.resource_policy.as_ref()),
        options.resource_policy.as_ref(),
        &mut ctx,
    );
    if !ctx.errors.is_empty() {
        return finalize_result(ctx, &BTreeSet::new(), &EventIndex::new());
    }
    if aes.len() > resource_policy.max_events {
        emit_resource_error(
            &mut ctx,
            "$",
            format!(
                "AES event count {} exceeds max_events {}",
                aes.len(),
                resource_policy.max_events
            ),
            None,
        );
    }
    if let Some(schema) = schema {
        if schema.rules.len() > resource_policy.max_rules {
            emit_resource_error(
                &mut ctx,
                "$",
                format!(
                    "Schema rule count {} exceeds max_rules {}",
                    schema.rules.len(),
                    resource_policy.max_rules
                ),
                None,
            );
        }
        inspect_schema_resource_shape(schema, &resource_policy, &mut ctx);
        if !ctx.errors.is_empty() {
            return finalize_result(ctx, &BTreeSet::new(), &EventIndex::new());
        }
    }

    let mut seen = BTreeSet::new();
    let mut bound_paths = BTreeSet::new();
    let mut events_by_path = EventIndex::new();
    let mut container_arity = BTreeMap::<String, usize>::new();

    for event in aes {
        let path = format_canonical_path(&event.path);
        if path.len() > resource_policy.max_path_length {
            emit_resource_error(
                &mut ctx,
                &path,
                format!(
                    "Path length {} exceeds max_path_length {}",
                    path.len(),
                    resource_policy.max_path_length
                ),
                event.span_pair(),
            );
        }
        if has_invalid_index_segment(&event.path) {
            emit_error(
                &mut ctx,
                ValidationDiagnostic {
                    path: Some(path.clone()),
                    code: String::from("invalid_index_format"),
                    phase: String::from("schema_validation"),
                    span: event.span_pair(),
                },
            );
        }

        if !seen.insert(path.clone()) {
            emit_error(
                &mut ctx,
                ValidationDiagnostic {
                    path: Some(path),
                    code: String::from("duplicate_binding"),
                    phase: String::from("schema_validation"),
                    span: event.span_pair(),
                },
            );
            continue;
        }

        bound_paths.insert(path.clone());
        let info = EventInfo {
            span: event.span_pair(),
            data: Rc::new(EventData {
                fallback: false,
                identity: event.structural_id.clone(),
                value_type: event.value.value_type.clone(),
                datatype: event.datatype.clone(),
                raw: event.value.constraint_raw(),
                value: event.value.value.clone(),
                attributes: build_attribute_info_map(&event.annotations),
                reference_path: event.value.path.clone(),
            }),
        };
        events_by_path.insert(path.clone(), info.clone());
        hydrate_attribute_info_events(&path, &info.attributes, &mut events_by_path);

        if portable_records.is_some() {
            // Portable rows already carry their actual indexes. Count direct
            // children once without synthesizing dense slots or copying values.
            if let Some((last, parent)) = event.path.segments.split_last()
                && matches!(last.segment_type.as_str(), "member" | "index")
            {
                *container_arity
                    .entry(format_path_segments(parent))
                    .or_default() += 1;
            }
            continue;
        }
        collect_attribute_arities(
            &path,
            &event.annotations,
            &mut container_arity,
            resource_policy.max_container_children_default,
            &mut ctx,
        );
        let count = match event.value.value_type.as_str() {
            "TupleLiteral" | "ListLiteral" | "ListNode" | "NodeLiteral" => {
                hydrate_indexed_fallback(
                    &path,
                    &event.value.elements,
                    event.span_pair(),
                    &mut events_by_path,
                );
                event.value.elements.len()
            }
            "ObjectNode" => event.value.bindings.len(),
            _ => continue,
        };
        container_arity.insert(path.clone(), count);
        check_child_budget(
            &mut ctx,
            &path,
            count,
            resource_policy.max_container_children_default,
            event.span_pair(),
        );
    }
    if portable_records.is_some() {
        // Include empty containers and containers owned by attributes. An
        // absent ancestor in a partial stream is not a binding.
        let mut counts = std::mem::take(&mut container_arity);
        for (path, info) in &events_by_path {
            if matches!(
                info.value_type.as_str(),
                "ObjectNode" | "ListNode" | "TupleLiteral" | "NodeLiteral"
            ) {
                let count = counts.remove(path).unwrap_or_default();
                container_arity.insert(path.clone(), count);
                check_child_budget(
                    &mut ctx,
                    path,
                    count,
                    resource_policy.max_container_children_default,
                    info.span,
                );
            }
        }
    }
    bound_paths.extend(events_by_path.keys().cloned());
    for (path, info) in &events_by_path {
        enforce_string_length_resource_budget(info, path, &resource_policy, &mut ctx);
    }

    if matches!(
        options.trailing_separator_delimiter_policy.as_str(),
        "warn" | "error"
    ) {
        for event in aes {
            if event.value.value_type != "SeparatorLiteral" {
                continue;
            }
            let payload = string_value(event.value.value.as_ref());
            let Some(payload) = payload else {
                continue;
            };
            if payload.is_empty() {
                continue;
            }
            let separators = decode_separator_chars(event.datatype.as_deref());
            if separators.is_empty() {
                continue;
            }
            let trailing = payload.chars().last();
            if trailing.is_none() || !separators.contains(&trailing.unwrap_or_default()) {
                continue;
            }
            let diag = ValidationDiagnostic {
                path: Some(format_canonical_path(&event.path)),
                code: String::from("trailing_separator_delimiter"),
                phase: String::from("schema_validation"),
                span: event.span_pair(),
            };
            if options.trailing_separator_delimiter_policy == "warn" {
                emit_warning(&mut ctx, diag);
            } else {
                emit_error(&mut ctx, diag);
            }
        }
    }

    let Some(schema) = schema else {
        return finalize_result(ctx, &bound_paths, &events_by_path);
    };

    let error_count_before_schema_index = ctx.errors.len();
    let rule_index = build_rule_index(schema, &mut ctx);
    if ctx.errors.len() > error_count_before_schema_index {
        return finalize_result(ctx, &bound_paths, &events_by_path);
    }
    let mut identity_state = IdentitySelectorState::new(
        resource_policy.max_identity_inspections,
        resource_policy.max_property_inspections,
        portable_records,
    );
    let mut expansion_budget = SelectorExpansion::default();
    let batches = expand_selector_rules(
        &rule_index,
        schema,
        &events_by_path,
        &mut ctx,
        &resource_policy,
        &mut expansion_budget,
        &mut identity_state,
    );
    if expansion_budget.incomplete_candidate {
        return finalize_result(ctx, &bound_paths, &events_by_path);
    }
    check_presence(&rule_index, &bound_paths, &mut ctx);
    check_reference_policy(schema, &events_by_path, &mut ctx);
    let mut plan = RulePlan {
        arities: &container_arity,
        schema,
        events: &events_by_path,
        primary_rules: &expansion_budget.primary_rules,
        max_steps: resource_policy.max_reference_resolution_steps,
        references: &mut ctx,
        resolution: DiagContext::default(),
        alternatives: DiagContext::default(),
        attributes: DiagContext::default(),
    };
    let mut checked = Vec::with_capacity(batches.len());
    for (index, mut batch) in batches.into_iter().enumerate() {
        // Tuple diagnostics use the first batch for parent lookups. Later
        // batches only need the events targeted by those rules.
        let mut events = if index == 0 {
            events_by_path.clone()
        } else {
            EventIndex::new()
        };
        for (path, constraints) in &mut batch {
            if let Some(event) = plan.prepare(path, constraints) {
                events.insert(path.clone(), event);
            } else {
                // All subsequent reads are keyed, never in map iteration order.
                events.swap_remove(path);
            }
        }
        checked.push((batch, events));
    }
    // Native and portable attributes are indexed after their owners. Wait for
    // selection and resolution before deciding which implicit rules remain.
    if !schema.datatype_rules.is_empty() {
        let mut rules = ExpandedRules::new();
        let mut events = EventIndex::new();
        for (path, event) in &events_by_path {
            if plan.primary_rules.contains_key(path)
                || plan.attributes.covered_attributes.contains(path)
                || plan.defaults(event).is_none()
            {
                continue;
            }
            let mut constraints = serde_json::json!({});
            if let Some(event) = plan.prepare(path, &mut constraints) {
                rules.insert(path.clone(), constraints);
                events.insert(path.clone(), event);
            }
        }
        if !rules.is_empty() {
            checked.push((rules, events));
        }
    }
    let RulePlan {
        resolution,
        alternatives,
        attributes,
        ..
    } = plan;
    ctx.errors.extend(resolution.errors);
    ctx.errors.extend(alternatives.errors);
    for (rules, events) in &checked {
        check_datatypes(rules, events, &mut ctx);
    }
    for (rules, events) in &checked {
        check_kinds(rules, events, &mut ctx, &checked[0].1);
    }
    for (rules, events) in &checked {
        check_container_kinds(rules, events, &mut ctx);
    }
    for (rules, events) in &checked {
        check_tuple_arity(rules, &container_arity, events, &mut ctx);
    }
    for (rules, events) in &checked {
        check_literal_lexical_constraints(rules, events, &mut ctx);
    }
    for (rules, events) in &checked {
        check_numeric_form(rules, events, &mut ctx);
    }
    for (rules, events) in &checked {
        check_string_form(rules, events, &mut ctx);
    }
    for (rules, events) in &checked {
        check_patterns(rules, events, &mut ctx);
    }
    ctx.errors.extend(attributes.errors);
    check_world_policy(
        schema,
        aes,
        &bound_paths,
        &events_by_path,
        &mut ctx,
        &mut identity_state,
        &expansion_budget.planned_matches,
    );

    finalize_result(ctx, &bound_paths, &events_by_path)
}

fn finalize_result(
    ctx: DiagContext,
    bound_paths: &BTreeSet<String>,
    events_by_path: &EventIndex,
) -> ResultEnvelope {
    if !ctx.errors.is_empty() {
        return ResultEnvelope {
            ok: false,
            errors: ctx.errors,
            warnings: ctx.warnings,
            guarantees: BTreeMap::new(),
        };
    }

    ResultEnvelope {
        ok: true,
        errors: Vec::new(),
        warnings: ctx.warnings,
        guarantees: build_guarantees(bound_paths, events_by_path),
    }
}

fn build_rule_index(schema: &Schema, ctx: &mut DiagContext) -> ExpandedRules {
    let mut index = ExpandedRules::new();
    let allowlist = &schema.datatype_allowlist;

    if let Some(reference_policy) = schema.reference_policy.as_deref()
        && !matches!(reference_policy, "allow" | "forbid")
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from("$")),
                code: String::from("invalid_reference_constraint"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
    }

    for (datatype, constraints) in &schema.datatype_rules {
        let path = format!("datatype_rules.{datatype}");
        let Some(constraints) = constraints.as_object() else {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path),
                    code: String::from("unknown_constraint_key"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            continue;
        };
        validate_constraint_tree(schema, &path, constraints, ctx, false);
    }

    for rule in &schema.rules {
        let path = rule.path.as_ref().filter(|path| !path.is_empty());
        let selector = rule
            .selector
            .as_ref()
            .filter(|selector| !selector.is_empty());
        let Some(rule_path) = path.or(selector) else {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: None,
                    code: String::from("rule_missing_path"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            continue;
        };
        if path.is_some() && selector.is_some() {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: None,
                    code: String::from("rule_missing_path"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            continue;
        }
        if let Some(path) = path
            && path.contains("[*]")
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path.clone()),
                    code: String::from("invalid_schema_policy"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            continue;
        }
        if let Some(selector) = selector
            && selector.contains("[*]")
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(selector.clone()),
                    code: String::from("invalid_schema_policy"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            continue;
        }

        if let Some(path) = path
            && (path.contains('\\') || path.contains('&'))
            && parse_sansa_address(path).is_ok_and(|a| {
                a.selectors.iter().any(|s| {
                    matches!(
                        s,
                        SansaSelector::ChildIdentity { .. } | SansaSelector::PropertyFilter { .. }
                    )
                })
            })
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path.clone()),
                    code: "invalid_schema_policy".into(),
                    phase: "schema_validation".into(),
                    span: None,
                },
            );
            continue;
        }
        if path.is_none() {
            let constraints = match &rule.constraints {
                JsonValue::Object(map) => JsonValue::Object(map.clone()),
                _ => JsonValue::Object(Default::default()),
            };
            let JsonValue::Object(constraints_map) = &constraints else {
                continue;
            };
            validate_constraint_tree(schema, rule_path, constraints_map, ctx, true);
            continue;
        }
        let path = path.expect("path checked above");

        if index.contains_key(path) {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path.clone()),
                    code: String::from("duplicate_rule_path"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            continue;
        }

        let constraints = match &rule.constraints {
            JsonValue::Object(map) => JsonValue::Object(map.clone()),
            _ => JsonValue::Object(Default::default()),
        };

        let JsonValue::Object(constraints_map) = &constraints else {
            continue;
        };

        if !validate_constraint_tree(schema, path, constraints_map, ctx, false) {
            continue;
        }

        if let Some(datatype) = constraints_map.get("datatype").and_then(JsonValue::as_str)
            && !allowlist.is_empty()
            && !allowlist.iter().any(|allowed| allowed == datatype)
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path.clone()),
                    code: String::from("datatype_allowlist_reject"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
        }

        index.insert(path.clone(), constraints);
    }

    index
}

fn validate_constraint_tree(
    schema: &Schema,
    path: &str,
    constraints: &serde_json::Map<String, JsonValue>,
    ctx: &mut DiagContext,
    selector_rule: bool,
) -> bool {
    let each =
        selector_rule && constraints.get("required").and_then(JsonValue::as_bool) == Some(true);
    if (each
        || SELECTOR_COUNT_KEYS
            .iter()
            .any(|key| constraints.contains_key(*key)))
        && (!selector_rule
            || match_count_range(constraints).is_none()
            || (each && required_selector_parts(path).is_none()))
    {
        emit_selector_diagnostic(ctx, path, "invalid_schema_policy");
        return false;
    }
    if constraints
        .keys()
        .any(|key| !KNOWN_CONSTRAINT_KEYS.contains(&key.as_str()))
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("unknown_constraint_key"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    for key in [
        "required",
        "nullable",
        "allow_infinity",
        "allow_nan",
        "closed_attributes",
        "allow_unspecified_radix",
    ] {
        if constraints
            .get(key)
            .is_some_and(|value| !value.is_boolean())
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("unknown_constraint_key"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            return false;
        }
    }

    if constraints.get("kind").is_some_and(|kind| {
        matches!(
            kind.as_str(),
            None | Some("" | "IntegerLiteral" | "FloatLiteral")
        )
    }) || constraints
        .get("container_kind")
        .is_some_and(|kind| !matches!(kind.as_str(), Some("tuple" | "list")))
        || constraints
            .get("number_form")
            .is_some_and(|form| !matches!(form.as_str(), Some("integer" | "decimal" | "exponent")))
        || constraints.get("integral").is_some_and(|v| !v.is_boolean())
    {
        emit_selector_diagnostic(ctx, path, "invalid_schema_policy");
        return false;
    }

    for key in ["null_value", "sign", "datatype", "temporal_context_policy"] {
        if constraints.get(key).is_some_and(|value| !value.is_string()) {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("unknown_constraint_key"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            return false;
        }
    }

    if constraints
        .get("temporal_context_policy")
        .and_then(JsonValue::as_str)
        .is_some_and(|value| value != "aeon.gp.temporal.v1")
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("unknown_constraint_key"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    if let Some(sign) = constraints.get("sign").and_then(JsonValue::as_str)
        && !matches!(sign, "signed" | "unsigned")
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("unknown_constraint_key"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    for key in [
        "min_children",
        "max_children",
        "length_exact",
        "radix",
        "min_digits",
        "max_digits",
        "min_length",
        "max_length",
        "temporal_max_second",
        "temporal_max_fraction_digits",
        "temporal_min_year",
        "temporal_max_year",
    ] {
        if constraints
            .get(key)
            .is_some_and(|value| value.as_u64().is_none())
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("unknown_constraint_key"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            return false;
        }
    }

    if constraints
        .get("temporal_max_second")
        .and_then(JsonValue::as_u64)
        .is_some_and(|value| value > 60)
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("unknown_constraint_key"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    for key in ["temporal_min_year", "temporal_max_year"] {
        if constraints
            .get(key)
            .and_then(JsonValue::as_u64)
            .is_some_and(|value| !(1..=9999).contains(&value))
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("unknown_constraint_key"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            return false;
        }
    }

    if let (Some(minimum), Some(maximum)) = (
        constraints
            .get("temporal_min_year")
            .and_then(JsonValue::as_u64),
        constraints
            .get("temporal_max_year")
            .and_then(JsonValue::as_u64),
    ) && minimum > maximum
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("unknown_constraint_key"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    for key in ["min_value", "max_value"] {
        if constraints.get(key).is_some_and(|value| {
            value
                .as_str()
                .is_none_or(|bound| parse_exact_decimal(bound).is_none())
        }) {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("unknown_constraint_key"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            return false;
        }
    }

    if let (Some(minimum), Some(maximum)) = (
        constraints.get("min_value").and_then(JsonValue::as_str),
        constraints.get("max_value").and_then(JsonValue::as_str),
    ) && compare_decimal_literals(minimum, maximum) == Some(Ordering::Greater)
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("unknown_constraint_key"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    if !validate_reference_constraints(schema, path, constraints, ctx) {
        return false;
    }

    if let Some(pattern) = constraints.get("pattern") {
        let Some(pattern) = pattern.as_str() else {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("unknown_constraint_key"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            return false;
        };
        if portable_pattern_problem(pattern).is_some() {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("unknown_constraint_key"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            return false;
        }
    }

    if constraints
        .get("allow_unspecified_radix")
        .is_some_and(|value| !value.is_boolean())
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("unknown_constraint_key"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    if let Some(any_of) = constraints.get("any_of") {
        let Some(branches) = any_of.as_array() else {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("unknown_constraint_key"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            return false;
        };
        if branches.is_empty() {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("unknown_constraint_key"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            return false;
        }
        for (index, branch) in branches.iter().enumerate() {
            let Some(branch_constraints) = branch.as_object() else {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(format!("{path}.any_of[{index}]")),
                        code: String::from("unknown_constraint_key"),
                        phase: String::from("schema_validation"),
                        span: None,
                    },
                );
                return false;
            };
            if !validate_constraint_tree(
                schema,
                &format!("{path}.any_of[{index}]"),
                branch_constraints,
                ctx,
                false,
            ) {
                return false;
            }
        }
    }

    let Some(JsonValue::Object(attribute_rules)) = constraints.get("attributes") else {
        return true;
    };

    for (key, value) in attribute_rules {
        let JsonValue::Object(child_constraints) = value else {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(format_attribute_path(path, key)),
                    code: String::from("unknown_constraint_key"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
            return false;
        };
        if !validate_constraint_tree(
            schema,
            &format_attribute_path(path, key),
            child_constraints,
            ctx,
            false,
        ) {
            return false;
        }
    }

    true
}

fn validate_reference_constraints(
    schema: &Schema,
    path: &str,
    constraints: &serde_json::Map<String, JsonValue>,
    ctx: &mut DiagContext,
) -> bool {
    let reference = constraints.get("reference").and_then(JsonValue::as_str);
    let reference_kind = constraints
        .get("reference_kind")
        .and_then(JsonValue::as_str);
    let reference_target_pattern = constraints
        .get("reference_target_pattern")
        .and_then(JsonValue::as_str);
    let expected_kind = constraints.get("kind").and_then(JsonValue::as_str);

    if constraints.get("reference").is_some()
        && !matches!(reference, Some("allow" | "forbid" | "require"))
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("invalid_reference_constraint"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    if constraints.get("reference_kind").is_some()
        && !matches!(reference_kind, Some("clone" | "pointer" | "either"))
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("invalid_reference_constraint"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    if reference_kind.is_some() && reference != Some("require") {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("invalid_reference_constraint"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    if constraints.get("reference_target_pattern").is_some() && reference_target_pattern.is_none() {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("invalid_reference_constraint"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    if let Some(pattern) = reference_target_pattern
        && (portable_pattern_problem(pattern).is_some() || reference == Some("forbid"))
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("invalid_reference_constraint"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    if constraints.get("resolve_reference_form").is_some()
        && constraints
            .get("resolve_reference_form")
            .and_then(JsonValue::as_bool)
            .is_none()
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("invalid_reference_constraint"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    if reference == Some("forbid") && expected_kind.is_some_and(is_reference_kind) {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("invalid_reference_constraint"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    if reference == Some("require") && expected_kind.is_some_and(|value| !is_reference_kind(value))
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("invalid_reference_constraint"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    if reference_kind == Some("clone") && expected_kind == Some("PointerReference") {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("invalid_reference_constraint"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    if reference_kind == Some("pointer") && expected_kind == Some("CloneReference") {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("invalid_reference_constraint"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    if schema.reference_policy.as_deref() == Some("forbid")
        && (reference == Some("require") || expected_kind.is_some_and(is_reference_kind))
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("invalid_reference_constraint"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return false;
    }

    true
}

/// Prepare each rule once. Buffer diagnostics from later phases to preserve
/// their ordering across overlapping batches and implicit datatype rules.
struct RulePlan<'a> {
    arities: &'a BTreeMap<String, usize>,
    schema: &'a Schema,
    events: &'a EventIndex,
    primary_rules: &'a BTreeMap<String, usize>,
    max_steps: usize,
    references: &'a mut DiagContext,
    resolution: DiagContext,
    alternatives: DiagContext,
    attributes: DiagContext,
}

impl<'a> RulePlan<'a> {
    fn defaults(&self, event: &EventInfo) -> Option<&'a serde_json::Map<String, JsonValue>> {
        let datatype = event.datatype.as_deref()?;
        self.schema
            .datatype_rules
            .get(&datatype_base(datatype).to_lowercase())?
            .as_object()
    }

    fn prepare(&mut self, path: &str, constraints: &mut JsonValue) -> Option<EventInfo> {
        let original = self.events.get(path)?;
        // Supplemental rules must not reinstate a primary override.
        let primary = self
            .primary_rules
            .get(path)
            .map(|&index| &self.schema.rules[index].constraints);
        let inherit = |constraints: &mut JsonValue,
                       defaults: &serde_json::Map<String, JsonValue>,
                       reference: bool| {
            if let Some(explicit) = constraints.as_object_mut() {
                for (key, value) in defaults {
                    let reference_key = matches!(
                        key.as_str(),
                        "reference"
                            | "reference_kind"
                            | "reference_target_pattern"
                            | "resolve_reference_form"
                    );
                    if reference_key == reference
                        && primary.is_none_or(|rule| rule.get(key).is_none())
                    {
                        explicit.entry(key.clone()).or_insert_with(|| value.clone());
                    }
                }
            }
        };
        if let Some(defaults) = self.defaults(original) {
            inherit(constraints, defaults, true);
        }
        check_reference_form(path, constraints, original, self.references);
        let resolve = is_reference_kind(&original.value_type)
            && constraints
                .get("resolve_reference_form")
                .and_then(JsonValue::as_bool)
                == Some(true);
        let event = if resolve {
            let mut exhausted = false;
            let terminal = resolve_terminal_reference_event(
                original,
                self.events,
                &mut BTreeSet::new(),
                self.max_steps,
                &mut exhausted,
            );
            if exhausted {
                emit_resource_error(
                    &mut self.resolution,
                    path,
                    format!(
                        "Reference resolution exceeded max_reference_resolution_steps {}",
                        self.max_steps
                    ),
                    original.span,
                );
            }
            EventInfo {
                span: original.span,
                ..terminal?
            }
        } else {
            original.clone()
        };
        if let Some(defaults) = self.defaults(&event) {
            inherit(constraints, defaults, false);
        }

        let mut checks = AttributeChecks {
            arities: self.arities,
            defaults: &self.schema.datatype_rules,
            outcomes: HashMap::new(),
        };
        let mut local = DiagContext::default();
        select_alternative(path, &event, constraints, &mut checks, &mut local);
        self.alternatives.errors.append(&mut local.errors);
        if constraints.get("attributes").is_some()
            || constraints
                .get("closed_attributes")
                .and_then(JsonValue::as_bool)
                == Some(true)
        {
            validate_attribute_map(
                path,
                &event.attributes,
                constraints,
                &mut checks,
                &mut local,
            );
        }
        self.attributes.errors.append(&mut local.errors);
        // A target's projected metadata does not consume the alias's own attributes.
        if !resolve {
            self.attributes
                .covered_attributes
                .extend(local.covered_attributes);
        }
        Some(event)
    }
}

fn check_presence(
    rule_index: &ExpandedRules,
    bound_paths: &BTreeSet<String>,
    ctx: &mut DiagContext,
) {
    for (path, constraints) in rule_index {
        if constraints
            .get("required")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false)
            && !bound_paths.contains(path)
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path.clone()),
                    code: String::from("missing_required_field"),
                    phase: String::from("schema_validation"),
                    span: None,
                },
            );
        }
    }
}

fn check_datatypes(rules: &ExpandedRules, events: &EventIndex, ctx: &mut DiagContext) {
    for (path, constraints) in rules {
        let Some(event) = events.get(path) else {
            continue;
        };
        if let Some(expected_datatype) = constraints.get("datatype").and_then(JsonValue::as_str)
            && event.datatype.as_deref() != Some(expected_datatype)
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path.clone()),
                    code: String::from("datatype_mismatch"),
                    phase: String::from("schema_validation"),
                    span: event.span,
                },
            );
        }
    }
}

fn check_kinds(
    rule_index: &ExpandedRules,
    events_by_path: &EventIndex,
    ctx: &mut DiagContext,
    parent_context: &EventIndex,
) {
    for (path, constraints) in rule_index {
        let Some(event) = events_by_path.get(path) else {
            continue;
        };

        if let Some(expected_kind) = constraints.get("kind").and_then(JsonValue::as_str)
            && !kind_matches(expected_kind, &event.value_type, constraints)
        {
            let code = if is_tuple_element_path(path, parent_context) {
                "tuple_element_kind_mismatch"
            } else {
                "kind_mismatch"
            };
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path.clone()),
                    code: String::from(code),
                    phase: String::from("schema_validation"),
                    span: event.span,
                },
            );
        }
    }
}

fn check_reference_policy(schema: &Schema, events_by_path: &EventIndex, ctx: &mut DiagContext) {
    if schema.reference_policy.as_deref().unwrap_or("allow") == "forbid" {
        for (path, event) in events_by_path {
            if !is_reference_kind(&event.value_type) {
                continue;
            }
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path.to_owned()),
                    code: String::from("reference_forbidden"),
                    phase: String::from("schema_validation"),
                    span: event.span,
                },
            );
        }
    }
}

fn check_reference_form(
    path: &str,
    constraints: &JsonValue,
    event: &EventInfo,
    ctx: &mut DiagContext,
) {
    let reference = constraints.get("reference").and_then(JsonValue::as_str);
    let reference_kind = constraints
        .get("reference_kind")
        .and_then(JsonValue::as_str);
    let reference_target_pattern = constraints
        .get("reference_target_pattern")
        .and_then(JsonValue::as_str);

    match reference {
        Some("allow") | None => {}
        Some("forbid") => {
            if is_reference_kind(&event.value_type) {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(path.to_owned()),
                        code: String::from("reference_forbidden"),
                        phase: String::from("schema_validation"),
                        span: event.span,
                    },
                );
            }
        }
        Some("require") => {
            if !is_reference_kind(&event.value_type) {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(path.to_owned()),
                        code: String::from("reference_required"),
                        phase: String::from("schema_validation"),
                        span: event.span,
                    },
                );
                return;
            }

            let expected_kind = match reference_kind {
                Some("clone") => Some("CloneReference"),
                Some("pointer") => Some("PointerReference"),
                _ => None,
            };
            if expected_kind.is_some_and(|expected| event.value_type != expected) {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(path.to_owned()),
                        code: String::from("reference_kind_mismatch"),
                        phase: String::from("schema_validation"),
                        span: event.span,
                    },
                );
            }
        }
        _ => {}
    }

    if let Some(pattern) = reference_target_pattern
        && is_reference_kind(&event.value_type)
        && event.reference_path.as_ref().is_some_and(|segments| {
            !matches_portable_pattern(pattern, &format_reference_target_path(segments))
        })
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(path.to_owned()),
                code: String::from("reference_target_mismatch"),
                phase: String::from("schema_validation"),
                span: event.span,
            },
        );
    }
}

fn check_container_kinds(
    rule_index: &ExpandedRules,
    events_by_path: &EventIndex,
    ctx: &mut DiagContext,
) {
    for (path, constraints) in rule_index {
        let Some(event) = events_by_path.get(path) else {
            continue;
        };
        if let Some(expected_container) = constraints
            .get("container_kind")
            .and_then(JsonValue::as_str)
        {
            let ok = match expected_container {
                "list" => matches!(event.value_type.as_str(), "ListLiteral" | "ListNode"),
                "tuple" => event.value_type == "TupleLiteral",
                _ => true,
            };
            if !ok {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(path.clone()),
                        code: String::from("WRONG_CONTAINER_KIND"),
                        phase: String::from("schema_validation"),
                        span: event.span,
                    },
                );
            }
        }
    }
}

fn check_tuple_arity(
    rule_index: &ExpandedRules,
    container_arity: &BTreeMap<String, usize>,
    events_by_path: &EventIndex,
    ctx: &mut DiagContext,
) {
    for (path, constraints) in rule_index {
        let Some(actual) = container_arity.get(path) else {
            continue;
        };
        check_child_constraints(
            path,
            constraints,
            *actual,
            events_by_path.get(path).and_then(|event| event.span),
            ctx,
        );
    }
}

fn check_child_constraints(
    path: &str,
    constraints: &JsonValue,
    actual: usize,
    span: Option<[usize; 2]>,
    ctx: &mut DiagContext,
) {
    if let Some(expected) = constraints.get("length_exact").and_then(JsonValue::as_u64)
        && actual != expected as usize
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(path.to_owned()),
                code: String::from("TUPLE_ARITY_MISMATCH"),
                phase: String::from("schema_validation"),
                span,
            },
        );
    }
    if let Some(minimum) = constraints.get("min_children").and_then(JsonValue::as_u64)
        && actual < minimum as usize
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(path.to_owned()),
                code: String::from("container_cardinality_mismatch"),
                phase: String::from("schema_validation"),
                span,
            },
        );
    }
    if let Some(maximum) = constraints.get("max_children").and_then(JsonValue::as_u64)
        && actual > maximum as usize
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(path.to_owned()),
                code: String::from("container_cardinality_mismatch"),
                phase: String::from("schema_validation"),
                span,
            },
        );
    }
}

fn check_literal_lexical_constraints(
    rule_index: &ExpandedRules,
    events_by_path: &EventIndex,
    ctx: &mut DiagContext,
) {
    for (path, constraints) in rule_index {
        let Some(event) = events_by_path.get(path) else {
            continue;
        };

        if event.value_type == "NullLiteral"
            && !null_value_matches(
                string_value(event.value.as_ref())
                    .as_deref()
                    .unwrap_or_default(),
                constraints,
            )
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path.clone()),
                    code: String::from("null_value_mismatch"),
                    phase: String::from("schema_validation"),
                    span: event.span,
                },
            );
        }

        if event.value_type == "ToggleLiteral"
            && let Some(pair) = constraints.get("toggle_pair").and_then(JsonValue::as_str)
            && pair != "any"
        {
            let value = event.raw.to_lowercase();
            let allowed = match pair {
                "yes_no" => matches!(value.as_str(), "yes" | "no"),
                "on_off" => matches!(value.as_str(), "on" | "off"),
                _ => true,
            };
            if !allowed {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(path.clone()),
                        code: String::from("toggle_pair_mismatch"),
                        phase: String::from("schema_validation"),
                        span: event.span,
                    },
                );
            }
        }

        check_temporal_field_constraints(path, event, constraints, ctx);
        check_temporal_context_policy(path, event, constraints, ctx);
    }
}

fn check_temporal_context_policy(
    path: &str,
    event: &EventInfo,
    constraints: &JsonValue,
    ctx: &mut DiagContext,
) {
    if constraints.get("temporal_context_policy").is_none() {
        return;
    }
    if event.value_type == "NullLiteral"
        && constraints.get("nullable").and_then(JsonValue::as_bool) == Some(true)
    {
        return;
    }
    if event.value_type != "WTCDateTimeLiteral" {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("constraint_inapplicable"),
                phase: String::from("schema_validation"),
                span: event.span,
            },
        );
        return;
    }
    let value = event.raw.strip_prefix('@').unwrap_or(&event.raw);
    let Some((temporal, context)) = value.rsplit_once('&') else {
        return;
    };
    let non_utc_timescale = matches!(context, "TAI" | "UT1" | "TT" | "GPS");
    let anchor = temporal_anchor(temporal);
    if non_utc_timescale && anchor.is_some_and(|value| value != "-00:00") {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("temporal_context_conflict"),
                phase: String::from("schema_validation"),
                span: event.span,
            },
        );
    }
}

fn temporal_anchor(value: &str) -> Option<&str> {
    if value.ends_with('Z') {
        return Some(&value[value.len() - 1..]);
    }
    if value.len() < 6 {
        return None;
    }
    let candidate = &value[value.len() - 6..];
    let bytes = candidate.as_bytes();
    if matches!(bytes[0], b'+' | b'-')
        && bytes[1..3].iter().all(u8::is_ascii_digit)
        && bytes[3] == b':'
        && bytes[4..6].iter().all(u8::is_ascii_digit)
    {
        Some(candidate)
    } else {
        None
    }
}

fn check_temporal_field_constraints(
    path: &str,
    event: &EventInfo,
    constraints: &JsonValue,
    ctx: &mut DiagContext,
) {
    let maximum_second = constraints
        .get("temporal_max_second")
        .and_then(JsonValue::as_u64);
    let maximum_fraction_digits = constraints
        .get("temporal_max_fraction_digits")
        .and_then(JsonValue::as_u64);
    let minimum_year = constraints
        .get("temporal_min_year")
        .and_then(JsonValue::as_u64);
    let maximum_year = constraints
        .get("temporal_max_year")
        .and_then(JsonValue::as_u64);
    if maximum_second.is_none()
        && maximum_fraction_digits.is_none()
        && minimum_year.is_none()
        && maximum_year.is_none()
    {
        return;
    }
    if event.value_type == "NullLiteral"
        && constraints.get("nullable").and_then(JsonValue::as_bool) == Some(true)
    {
        return;
    }

    let carries_seconds = matches!(
        event.value_type.as_str(),
        "TimeLiteral" | "DateTimeLiteral" | "WTCDateTimeLiteral"
    );
    let carries_year = matches!(
        event.value_type.as_str(),
        "DateLiteral" | "DateTimeLiteral" | "WTCDateTimeLiteral"
    );
    if ((maximum_second.is_some() || maximum_fraction_digits.is_some()) && !carries_seconds)
        || ((minimum_year.is_some() || maximum_year.is_some()) && !carries_year)
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("constraint_inapplicable"),
                phase: String::from("schema_validation"),
                span: event.span,
            },
        );
        return;
    }

    let value = event.raw.strip_prefix('@').unwrap_or(&event.raw);
    if maximum_second.is_some() || maximum_fraction_digits.is_some() {
        let clock = if event.value_type == "TimeLiteral" {
            Some(value)
        } else {
            value.split_once('T').map(|(_, clock)| clock)
        };
        if let Some(clock) = clock {
            let bytes = clock.as_bytes();
            if let Some(maximum) = maximum_second
                && bytes.len() >= 8
                && bytes[2] == b':'
                && bytes[5] == b':'
                && bytes[6..8].iter().all(u8::is_ascii_digit)
                && clock[6..8]
                    .parse::<u64>()
                    .ok()
                    .is_some_and(|second| second > maximum)
            {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(String::from(path)),
                        code: String::from("temporal_field_constraint_mismatch"),
                        phase: String::from("schema_validation"),
                        span: event.span,
                    },
                );
            }
            if let Some(maximum) = maximum_fraction_digits
                && bytes.get(8) == Some(&b'.')
            {
                let digits = bytes[9..]
                    .iter()
                    .take_while(|byte| byte.is_ascii_digit())
                    .count() as u64;
                if digits > maximum {
                    emit_error(
                        ctx,
                        ValidationDiagnostic {
                            path: Some(String::from(path)),
                            code: String::from("temporal_field_constraint_mismatch"),
                            phase: String::from("schema_validation"),
                            span: event.span,
                        },
                    );
                }
            }
        }
    }

    let bytes = value.as_bytes();
    if bytes.len() >= 5
        && bytes[4] == b'-'
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && let Ok(year) = value[..4].parse::<u64>()
        && (minimum_year.is_some_and(|minimum| year < minimum)
            || maximum_year.is_some_and(|maximum| year > maximum))
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("temporal_field_constraint_mismatch"),
                phase: String::from("schema_validation"),
                span: event.span,
            },
        );
    }
}

struct NumberProperties {
    form: &'static str,
    integral: bool,
}

/// AEON and AES already establish the finite number token. Inspect its form and
/// scale without converting the coefficient or expanding an unbounded exponent.
fn number_properties(raw: &str) -> NumberProperties {
    let (mantissa, exponent) = raw
        .split_once(['e', 'E'])
        .map_or((raw, None), |(m, e)| (m, Some(e)));
    let mut after_point = false;
    let mut fractional = 0usize;
    let mut trailing_zeros = 0usize;
    let mut nonzero = false;
    for byte in mantissa.bytes() {
        match byte {
            b'.' => after_point = true,
            b'0'..=b'9' => {
                fractional += usize::from(after_point);
                if byte == b'0' {
                    trailing_zeros += 1;
                } else {
                    nonzero = true;
                    trailing_zeros = 0;
                }
            }
            _ => {} // Sign and digit separators.
        }
    }
    let form = if exponent.is_some() {
        "exponent"
    } else if after_point {
        "decimal"
    } else {
        "integer"
    };
    // Only the comparison with fractional - trailing_zeros matters, so
    // magnitudes exceeding the token length are indistinguishable.
    let exponent = exponent.unwrap_or_default();
    let magnitude = exponent
        .bytes()
        .filter(u8::is_ascii_digit)
        .fold(0usize, |n, b| {
            n.saturating_mul(10)
                .saturating_add(usize::from(b - b'0'))
                .min(raw.len() + 1)
        });
    let integral = !nonzero
        || if exponent.starts_with('-') {
            trailing_zeros >= fractional + magnitude
        } else {
            trailing_zeros + magnitude >= fractional
        };
    NumberProperties { form, integral }
}

fn number_failures(
    kind: &str,
    raw: &str,
    constraints: &JsonValue,
) -> impl Iterator<Item = &'static str> + use<> {
    let form = constraints.get("number_form").and_then(JsonValue::as_str);
    let integral = constraints.get("integral").and_then(JsonValue::as_bool);
    let mut errors = [None, None];
    if form.is_some() || integral.is_some() {
        if kind == "NumberLiteral" && !raw.is_empty() {
            let actual = number_properties(raw);
            if form.is_some_and(|expected| expected != actual.form) {
                errors[0] = Some("numeric_form_violation");
            }
            if integral.is_some_and(|expected| expected != actual.integral) {
                errors[1] = Some("numeric_form_violation");
            }
        } else if constraints
            .get("kind")
            .and_then(JsonValue::as_str)
            .is_none_or(|expected| kind_matches(expected, kind, constraints))
        {
            errors[0] = Some("constraint_inapplicable");
        }
    }
    errors.into_iter().flatten()
}

fn check_number_predicates(
    path: &str,
    kind: &str,
    raw: &str,
    span: Option<[usize; 2]>,
    constraints: &JsonValue,
    ctx: &mut DiagContext,
) {
    for code in number_failures(kind, raw, constraints) {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(path.to_owned()),
                code: code.to_owned(),
                phase: "schema_validation".into(),
                span,
            },
        );
    }
}

fn check_numeric_form(
    rule_index: &ExpandedRules,
    events_by_path: &EventIndex,
    ctx: &mut DiagContext,
) {
    for (path, constraints) in rule_index {
        let Some(event) = events_by_path.get(path) else {
            continue;
        };
        check_number_predicates(
            path,
            &event.value_type,
            &event.raw,
            event.span,
            constraints,
            ctx,
        );
        if !is_digit_form_literal(&event.value_type) {
            continue;
        }

        if constraints.get("sign").and_then(JsonValue::as_str) == Some("unsigned")
            && matches!(event.value_type.as_str(), "NumberLiteral" | "RadixLiteral")
            && is_form_negative(&event.raw)
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path.clone()),
                    code: String::from("numeric_form_violation"),
                    phase: String::from("schema_validation"),
                    span: event.span,
                },
            );
            continue;
        }

        let digit_count = count_form_digits(&event.value_type, &event.raw);
        if let Some(min_digits) = constraints.get("min_digits").and_then(JsonValue::as_u64)
            && digit_count < min_digits as usize
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path.clone()),
                    code: String::from("numeric_form_violation"),
                    phase: String::from("schema_validation"),
                    span: event.span,
                },
            );
            continue;
        }
        if let Some(max_digits) = constraints.get("max_digits").and_then(JsonValue::as_u64)
            && digit_count > max_digits as usize
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path.clone()),
                    code: String::from("numeric_form_violation"),
                    phase: String::from("schema_validation"),
                    span: event.span,
                },
            );
            continue;
        }

        if event.value_type == "RadixLiteral"
            && let Some(radix) = constraints.get("radix").and_then(JsonValue::as_u64)
        {
            let declared_radix = declared_radix_from_datatype(event.datatype.as_deref());
            if matches!(
                resolve_radix_base_from_datatype(event.datatype.as_deref()),
                RadixBaseResolution::Invalid
            ) || (declared_radix.is_none()
                && constraints
                    .get("allow_unspecified_radix")
                    .and_then(JsonValue::as_bool)
                    != Some(true))
                || declared_radix.is_some_and(|declared| declared != radix as usize)
                || first_invalid_radix_digit(&event.raw, radix as usize).is_some()
            {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(path.clone()),
                        code: String::from("numeric_form_violation"),
                        phase: String::from("schema_validation"),
                        span: event.span,
                    },
                );
                continue;
            }
        }

        if constraints.get("min_value").is_some() || constraints.get("max_value").is_some() {
            let normalized = event.raw.replace('_', "");
            if parse_exact_decimal(&normalized).is_none() {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(path.clone()),
                        code: String::from("numeric_form_violation"),
                        phase: String::from("schema_validation"),
                        span: event.span,
                    },
                );
                continue;
            }
            if let Some(min_value) = constraints.get("min_value").and_then(JsonValue::as_str)
                && compare_decimal_literals(&normalized, min_value) == Some(Ordering::Less)
            {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(path.clone()),
                        code: String::from("numeric_form_violation"),
                        phase: String::from("schema_validation"),
                        span: event.span,
                    },
                );
                continue;
            }
            if let Some(max_value) = constraints.get("max_value").and_then(JsonValue::as_str)
                && compare_decimal_literals(&normalized, max_value) == Some(Ordering::Greater)
            {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(path.clone()),
                        code: String::from("numeric_form_violation"),
                        phase: String::from("schema_validation"),
                        span: event.span,
                    },
                );
            }
        }
    }
}

fn check_string_form(
    rule_index: &ExpandedRules,
    events_by_path: &EventIndex,
    ctx: &mut DiagContext,
) {
    for (path, constraints) in rule_index {
        let Some(event) = events_by_path.get(path) else {
            continue;
        };
        if !is_string_like_literal(&event.value_type) {
            continue;
        }
        let Some(value) = string_value(event.value.as_ref()) else {
            continue;
        };
        let length = value.encode_utf16().count();

        if let Some(min_length) = constraints.get("min_length").and_then(JsonValue::as_u64)
            && length < min_length as usize
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path.clone()),
                    code: String::from("string_length_violation"),
                    phase: String::from("schema_validation"),
                    span: event.span,
                },
            );
            continue;
        }
        if let Some(max_length) = constraints.get("max_length").and_then(JsonValue::as_u64)
            && length > max_length as usize
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path.clone()),
                    code: String::from("string_length_violation"),
                    phase: String::from("schema_validation"),
                    span: event.span,
                },
            );
        }
    }
}

fn check_patterns(rule_index: &ExpandedRules, events_by_path: &EventIndex, ctx: &mut DiagContext) {
    for (path, constraints) in rule_index {
        let Some(pattern) = constraints.get("pattern").and_then(JsonValue::as_str) else {
            continue;
        };
        let Some(event) = events_by_path.get(path) else {
            continue;
        };
        if !is_string_like_literal(&event.value_type) {
            continue;
        }
        let Some(value) = string_value(event.value.as_ref()) else {
            continue;
        };
        if !matches_portable_pattern(pattern, &value) {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(path.clone()),
                    code: String::from("pattern_mismatch"),
                    phase: String::from("schema_validation"),
                    span: event.span,
                },
            );
        }
    }
}

// Within one effective rule, the receiving path identifies a single entry.
// Common constraints and alternatives (including rejected ones) can reach
// the same child through recursively applied datatype defaults.
struct AttributeChecks<'a> {
    arities: &'a BTreeMap<String, usize>,
    defaults: &'a BTreeMap<String, JsonValue>,
    outcomes: HashMap<String, HashMap<JsonValue, DiagContext>>,
}

impl AttributeChecks<'_> {
    fn validate(
        &mut self,
        path: &str,
        entry: &EventInfo,
        constraints: &JsonValue,
        ctx: &mut DiagContext,
    ) {
        if self.defaults.is_empty() {
            validate_attribute_entry(path, entry, constraints, self, ctx);
            return;
        }
        let outcome = match self
            .outcomes
            .get(path)
            .and_then(|rules| rules.get(constraints))
        {
            Some(cached) => cached,
            None => {
                let mut result = DiagContext::default();
                validate_attribute_entry(path, entry, constraints, self, &mut result);
                self.outcomes
                    .entry(path.to_owned())
                    .or_default()
                    .entry(constraints.clone())
                    .or_insert(result)
            }
        };
        // Replay into this probe only. A rejected branch must not claim
        // coverage or publish diagnostics to the enclosing rule.
        ctx.errors.extend_from_slice(&outcome.errors);
        ctx.warnings.extend_from_slice(&outcome.warnings);
        ctx.covered_attributes
            .extend(outcome.covered_attributes.iter().cloned());
    }
}

fn validate_attribute_map(
    base_path: &str,
    attributes: &BTreeMap<String, EventInfo>,
    constraints: &JsonValue,
    checks: &mut AttributeChecks<'_>,
    ctx: &mut DiagContext,
) {
    let attribute_rules = constraints.get("attributes").and_then(JsonValue::as_object);

    if let Some(attribute_rules) = attribute_rules {
        for (key, child_constraints_value) in attribute_rules {
            let child_path = format_attribute_path(base_path, key);
            let required = child_constraints_value
                .get("required")
                .and_then(JsonValue::as_bool)
                .unwrap_or(false);
            let entry = attributes.get(key);
            if required && entry.is_none() {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(child_path),
                        code: String::from("missing_required_field"),
                        phase: String::from("schema_validation"),
                        span: None,
                    },
                );
                continue;
            }
            let Some(entry) = entry else {
                continue;
            };
            if !checks.defaults.is_empty() {
                ctx.covered_attributes.insert(child_path.clone());
            }
            checks.validate(&child_path, entry, child_constraints_value, ctx);
        }
    }

    let closed_attributes = constraints
        .get("closed_attributes")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    if closed_attributes {
        let allowed: BTreeSet<&str> = attribute_rules
            .map(|rules| rules.keys().map(String::as_str).collect())
            .unwrap_or_default();
        for (key, entry) in attributes {
            if allowed.contains(key.as_str()) {
                continue;
            }
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(format_attribute_path(base_path, key)),
                    code: String::from("unexpected_attribute_entry"),
                    phase: String::from("schema_validation"),
                    span: entry.span,
                },
            );
        }
    }
}

fn validate_attribute_entry(
    path: &str,
    entry: &EventInfo,
    constraints: &JsonValue,
    checks: &mut AttributeChecks<'_>,
    ctx: &mut DiagContext,
) {
    #[cfg(test)]
    tests::ATTRIBUTE_VISITS.set(tests::ATTRIBUTE_VISITS.get() + 1);
    let mut effective_constraints =
        merge_attribute_datatype_rules(constraints, entry.datatype.as_deref(), checks.defaults);
    if effective_constraints.get("any_of").is_some() {
        select_alternative(path, entry, &mut effective_constraints, checks, ctx);
    }

    if let Some(count) = checks.arities.get(path) {
        check_child_constraints(path, &effective_constraints, *count, entry.span, ctx);
    }
    if let Some(expected_datatype) = effective_constraints
        .get("datatype")
        .and_then(JsonValue::as_str)
        && entry.datatype.as_deref() != Some(expected_datatype)
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("datatype_mismatch"),
                phase: String::from("schema_validation"),
                span: entry.span,
            },
        );
    }

    if let Some(expected_kind) = effective_constraints
        .get("kind")
        .and_then(JsonValue::as_str)
        && !kind_matches(expected_kind, &entry.value_type, &effective_constraints)
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("kind_mismatch"),
                phase: String::from("schema_validation"),
                span: entry.span,
            },
        );
    }

    if let Some(expected_container) = effective_constraints
        .get("container_kind")
        .and_then(JsonValue::as_str)
    {
        let ok = match expected_container {
            "list" => matches!(entry.value_type.as_str(), "ListLiteral" | "ListNode"),
            "tuple" => entry.value_type == "TupleLiteral",
            _ => true,
        };
        if !ok {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("WRONG_CONTAINER_KIND"),
                    phase: String::from("schema_validation"),
                    span: entry.span,
                },
            );
        }
    }

    check_attribute_lexical_constraints(path, entry, &effective_constraints, ctx);

    if let Some(reference) = effective_constraints
        .get("reference")
        .and_then(JsonValue::as_str)
    {
        match reference {
            "forbid" if is_reference_kind(&entry.value_type) => emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("reference_forbidden"),
                    phase: String::from("schema_validation"),
                    span: entry.span,
                },
            ),
            "require" if !is_reference_kind(&entry.value_type) => emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("reference_required"),
                    phase: String::from("schema_validation"),
                    span: entry.span,
                },
            ),
            _ => {}
        }
    }

    if effective_constraints
        .get("reference")
        .and_then(JsonValue::as_str)
        == Some("require")
        && let Some(reference_kind) = effective_constraints
            .get("reference_kind")
            .and_then(JsonValue::as_str)
    {
        let expected = match reference_kind {
            "clone" => Some("CloneReference"),
            "pointer" => Some("PointerReference"),
            _ => None,
        };
        if expected.is_some_and(|expected_kind| entry.value_type != expected_kind) {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("reference_kind_mismatch"),
                    phase: String::from("schema_validation"),
                    span: entry.span,
                },
            );
        }
    }

    check_number_predicates(
        path,
        &entry.value_type,
        &entry.raw,
        entry.span,
        &effective_constraints,
        ctx,
    );
    if is_digit_form_literal(&entry.value_type) {
        let digit_count = count_form_digits(&entry.value_type, &entry.raw);
        if effective_constraints
            .get("sign")
            .and_then(JsonValue::as_str)
            == Some("unsigned")
            && matches!(entry.value_type.as_str(), "NumberLiteral" | "RadixLiteral")
            && is_form_negative(&entry.raw)
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("numeric_form_violation"),
                    phase: String::from("schema_validation"),
                    span: entry.span,
                },
            );
        }
        if let Some(min_digits) = effective_constraints
            .get("min_digits")
            .and_then(JsonValue::as_u64)
            && digit_count < min_digits as usize
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("numeric_form_violation"),
                    phase: String::from("schema_validation"),
                    span: entry.span,
                },
            );
        }
        if let Some(max_digits) = effective_constraints
            .get("max_digits")
            .and_then(JsonValue::as_u64)
            && digit_count > max_digits as usize
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("numeric_form_violation"),
                    phase: String::from("schema_validation"),
                    span: entry.span,
                },
            );
        }
        if entry.value_type == "RadixLiteral"
            && let Some(radix) = effective_constraints
                .get("radix")
                .and_then(JsonValue::as_u64)
        {
            let declared_radix = declared_radix_from_datatype(entry.datatype.as_deref());
            if matches!(
                resolve_radix_base_from_datatype(entry.datatype.as_deref()),
                RadixBaseResolution::Invalid
            ) || (declared_radix.is_none()
                && effective_constraints
                    .get("allow_unspecified_radix")
                    .and_then(JsonValue::as_bool)
                    != Some(true))
                || declared_radix.is_some_and(|declared| declared != radix as usize)
                || first_invalid_radix_digit(&entry.raw, radix as usize).is_some()
            {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(String::from(path)),
                        code: String::from("numeric_form_violation"),
                        phase: String::from("schema_validation"),
                        span: entry.span,
                    },
                );
            }
        }
        if effective_constraints.get("min_value").is_some()
            || effective_constraints.get("max_value").is_some()
        {
            let normalized = entry.raw.replace('_', "");
            if parse_exact_decimal(&normalized).is_none() {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(String::from(path)),
                        code: String::from("numeric_form_violation"),
                        phase: String::from("schema_validation"),
                        span: entry.span,
                    },
                );
                return;
            }
            if let Some(min_value) = effective_constraints
                .get("min_value")
                .and_then(JsonValue::as_str)
                && compare_decimal_literals(&normalized, min_value) == Some(Ordering::Less)
            {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(String::from(path)),
                        code: String::from("numeric_form_violation"),
                        phase: String::from("schema_validation"),
                        span: entry.span,
                    },
                );
            }
            if let Some(max_value) = effective_constraints
                .get("max_value")
                .and_then(JsonValue::as_str)
                && compare_decimal_literals(&normalized, max_value) == Some(Ordering::Greater)
            {
                emit_error(
                    ctx,
                    ValidationDiagnostic {
                        path: Some(String::from(path)),
                        code: String::from("numeric_form_violation"),
                        phase: String::from("schema_validation"),
                        span: entry.span,
                    },
                );
            }
        }
    }

    if is_string_like_literal(&entry.value_type) {
        let value = string_value(entry.value.as_ref()).unwrap_or_default();
        let length = value.encode_utf16().count();
        if let Some(min_length) = effective_constraints
            .get("min_length")
            .and_then(JsonValue::as_u64)
            && length < min_length as usize
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("string_length_violation"),
                    phase: String::from("schema_validation"),
                    span: entry.span,
                },
            );
        }
        if let Some(max_length) = effective_constraints
            .get("max_length")
            .and_then(JsonValue::as_u64)
            && length > max_length as usize
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("string_length_violation"),
                    phase: String::from("schema_validation"),
                    span: entry.span,
                },
            );
        }
        if let Some(pattern) = effective_constraints
            .get("pattern")
            .and_then(JsonValue::as_str)
            && !matches_portable_pattern(pattern, &value)
        {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("pattern_mismatch"),
                    phase: String::from("schema_validation"),
                    span: entry.span,
                },
            );
        }
    }
    let closed_attributes = effective_constraints
        .get("closed_attributes")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false);
    let has_nested_rules = effective_constraints
        .get("attributes")
        .is_some_and(|value| value.is_object());
    if has_nested_rules || closed_attributes {
        validate_attribute_map(path, &entry.attributes, &effective_constraints, checks, ctx);
    }
}

fn merge_attribute_datatype_rules(
    constraints: &JsonValue,
    datatype: Option<&str>,
    datatype_rules: &BTreeMap<String, JsonValue>,
) -> JsonValue {
    let Some(datatype) = datatype else {
        return constraints.clone();
    };
    let Some(JsonValue::Object(rule_constraints)) =
        datatype_rules.get(&datatype_base(datatype).to_lowercase())
    else {
        return constraints.clone();
    };
    let mut merged = rule_constraints.clone();
    if let JsonValue::Object(existing) = constraints {
        for (key, value) in existing {
            merged.insert(key.clone(), value.clone());
        }
    }
    JsonValue::Object(merged)
}

fn check_world_policy(
    schema: &Schema,
    aes: &[AesEvent],
    bound_paths: &BTreeSet<String>,
    events_by_path: &EventIndex,
    ctx: &mut DiagContext,
    identity_state: &mut IdentitySelectorState,
    planned_matches: &BTreeMap<usize, Rc<BTreeSet<String>>>,
) {
    if schema.world != "closed" {
        return;
    }

    let mut allowed_paths = BTreeSet::new();
    let mut resolved_selectors = BTreeSet::new();
    for (index, rule) in schema.rules.iter().enumerate() {
        if let Some(path) = rule.path.as_ref().filter(|path| !path.is_empty()) {
            allowed_paths.insert(path.clone());
        } else if let Some(selector) = rule
            .selector
            .as_deref()
            .filter(|selector| !selector.is_empty())
        {
            if let Some(matches) = planned_matches.get(&index) {
                allowed_paths.extend(matches.iter().cloned());
            } else if resolved_selectors.insert(selector)
                && let Some(matches) = resolve_sansa_selector_path_set(
                    selector,
                    events_by_path,
                    ctx,
                    identity_state,
                    selector,
                    false,
                )
            {
                allowed_paths.extend(matches.iter().cloned());
            }
        }
    }
    for event in aes {
        if event.source_plane == Some(AesSourcePlane::Header)
            || (event.source_plane.is_none() && event.key.starts_with("aeon:"))
        {
            continue;
        }
        let path = format_canonical_path(&event.path);
        if !bound_paths.contains(&path) || allowed_paths.contains(&path) {
            continue;
        }
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(path),
                code: String::from("unexpected_binding"),
                phase: String::from("schema_validation"),
                span: event.span_pair(),
            },
        );
    }
}

fn build_guarantees(
    bound_paths: &BTreeSet<String>,
    events_by_path: &EventIndex,
) -> BTreeMap<String, Vec<String>> {
    let mut guarantees = BTreeMap::new();

    for path in bound_paths {
        let Some(event) = events_by_path.get(path) else {
            continue;
        };
        let mut labels = vec![String::from("present")];
        match event.value_type.as_str() {
            "NumberLiteral" => {
                if !event.raw.is_empty() && number_properties(&event.raw).integral {
                    labels.push(String::from("integer-representable"));
                }
                labels.push(String::from("float-representable"));
            }
            "StringLiteral" | "ProseLiteral" => {
                if string_value(event.value.as_ref())
                    .map(|value| !value.is_empty())
                    .unwrap_or(false)
                {
                    labels.push(String::from("non-empty-string"));
                }
            }
            _ => {}
        }
        if labels.len() > 1 {
            guarantees.insert(path.clone(), labels);
        }
    }

    guarantees
}

fn collect_attribute_arities(
    owner: &str,
    attributes: &BTreeMap<String, AttributeEntry>,
    counts: &mut BTreeMap<String, usize>,
    limit: usize,
    ctx: &mut DiagContext,
) {
    for (key, entry) in attributes {
        let path = format_attribute_path(owner, key);
        collect_attribute_arities(&path, &entry.annotations, counts, limit, ctx);
        let count = match entry.value.value_type.as_str() {
            "ObjectNode" => entry.value.bindings.len(),
            "TupleLiteral" | "ListLiteral" | "ListNode" | "NodeLiteral" => {
                entry.value.elements.len()
            }
            _ => continue,
        };
        check_child_budget(ctx, &path, count, limit, None);
        counts.insert(path, count);
    }
}

fn check_child_budget(
    ctx: &mut DiagContext,
    path: &str,
    count: usize,
    limit: usize,
    span: Option<[usize; 2]>,
) {
    if count > limit {
        emit_resource_error(
            ctx,
            path,
            format!("Container child count {count} exceeds max_container_children_default {limit}"),
            span,
        );
    }
}

fn hydrate_indexed_fallback(
    path: &str,
    elements: &[EventValue],
    parent_span: Option<[usize; 2]>,
    events_by_path: &mut EventIndex,
) {
    for (index, element) in elements.iter().enumerate() {
        let child_path = format!("{path}[{index}]");
        events_by_path
            .entry(child_path)
            .or_insert_with(|| EventInfo {
                span: parent_span,
                data: Rc::new(EventData {
                    fallback: true,
                    identity: element.structural_id.clone(),
                    value_type: element.value_type.clone(),
                    datatype: None,
                    raw: element.constraint_raw(),
                    value: element.value.clone(),
                    attributes: BTreeMap::new(),
                    reference_path: element.path.clone(),
                }),
            });
    }
}

fn build_attribute_info_map(
    annotations: &BTreeMap<String, AttributeEntry>,
) -> BTreeMap<String, EventInfo> {
    let mut mapped = BTreeMap::new();
    for (key, entry) in annotations {
        mapped.insert(
            key.clone(),
            EventInfo {
                span: None,
                data: Rc::new(EventData {
                    fallback: false,
                    reference_path: None,
                    identity: entry.structural_id.clone(),
                    value_type: entry.value.value_type.clone(),
                    datatype: entry.datatype.clone(),
                    raw: entry.value.constraint_raw(),
                    value: entry.value.value.clone(),
                    attributes: build_attribute_info_map(&entry.annotations),
                }),
            },
        );
    }
    mapped
}

fn hydrate_attribute_info_events(
    base_path: &str,
    attributes: &BTreeMap<String, EventInfo>,
    events_by_path: &mut EventIndex,
) {
    for (key, entry) in attributes {
        let attribute_path = format_attribute_path(base_path, key);
        events_by_path.insert(attribute_path.clone(), entry.clone());
        hydrate_attribute_info_events(&attribute_path, &entry.attributes, events_by_path);
    }
}

#[allow(clippy::too_many_arguments)]
#[derive(Default)]
struct SelectorExpansion {
    count: usize,
    incomplete_candidate: bool,
    planned_matches: BTreeMap<usize, Rc<BTreeSet<String>>>,
    primary_rules: BTreeMap<String, usize>,
}

/// Check resolved literals only at destinations within the selected schema.
/// A document with an aeos:schema root can use top-level rules as helper data.
pub fn schema_literal_check(
    has_aeos_root: bool,
) -> fn(&str, &aeon_core::Value) -> Option<&'static str> {
    if has_aeos_root {
        |path, value| schema_literal_error(path.strip_prefix("$.aeos.")?, value)
    } else {
        |path, value| schema_literal_error(path.strip_prefix("$.")?, value)
    }
}

fn schema_literal_error(relative: &str, value: &aeon_core::Value) -> Option<&'static str> {
    use aeon_core::Value;
    // A user-defined attribute or datatype named like a constraint carries
    // a constraint object, not the literal of the corresponding predicate.
    if matches!(value, Value::ObjectNode { .. }) {
        return None;
    }
    if !["rules.", "rules[", "datatype_rules.", "datatype_rules["]
        .iter()
        .any(|prefix| relative.starts_with(prefix))
    {
        return None;
    }
    match relative.rsplit('.').next()? {
        "integral" if !matches!(value, Value::BooleanLiteral { .. }) => {
            Some("integral must be boolean")
        }
        "number_form" if !matches!(value, Value::StringLiteral { .. }) => {
            Some("number_form must be a string")
        }
        "container_kind" if !matches!(value, Value::StringLiteral { .. }) => {
            Some("container_kind must be a string")
        }
        "kind" if !matches!(value, Value::StringLiteral { .. }) => Some("kind must be a string"),
        _ => None,
    }
}

/// Normalize a host number to the portable AEOS selector count domain.
pub fn selector_count(value: &JsonValue) -> Option<usize> {
    exact_selector_count(value.as_f64()?)
}

fn exact_selector_count(number: f64) -> Option<usize> {
    ((0.0..=SELECTOR_COUNT_MAX as f64).contains(&number) && number.fract() == 0.0)
        .then_some(number as usize)
}

/// Check the original decimal spelling before converting schema source to a host number.
pub fn is_selector_count_literal(raw: &str) -> bool {
    let raw = raw.replace('_', "");
    raw.parse::<f64>()
        .ok()
        .and_then(exact_selector_count)
        .is_some_and(|count| {
            compare_decimal_literals(&raw, &count.to_string()) == Some(Ordering::Equal)
        })
}

/// Find schema count literals that JSON conversion would silently round into range.
pub fn invalid_json_selector_counts(
    source: &str,
    schema: &Schema,
    envelope: bool,
) -> Result<Vec<(usize, &'static str)>, serde_json::Error> {
    use serde_json::value::RawValue;
    type RawObject<'a> = BTreeMap<String, &'a RawValue>;

    let mut counts = Vec::new();
    for (index, rule) in schema.rules.iter().enumerate() {
        for key in SELECTOR_COUNT_KEYS {
            if let Some(value) = rule.constraints.get(key)
                && value.is_f64()
                && selector_count(value).is_some()
            {
                counts.push((index, key));
            }
        }
    }
    if counts.is_empty() {
        return Ok(Vec::new());
    }

    let invalid_shape = || {
        serde_json::Error::io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "JSON schema does not match the supplied validated shape",
        ))
    };
    let root: RawObject<'_> = serde_json::from_str(source)?;
    let schema = if envelope {
        serde_json::from_str(root.get("schema").ok_or_else(invalid_shape)?.get())?
    } else {
        root
    };
    let rules: Vec<&RawValue> =
        serde_json::from_str(schema.get("rules").ok_or_else(invalid_shape)?.get())?;
    let mut invalid = Vec::new();
    for (index, key) in counts {
        let rule: RawObject<'_> =
            serde_json::from_str(rules.get(index).ok_or_else(invalid_shape)?.get())?;
        let constraints: RawObject<'_> =
            serde_json::from_str(rule.get("constraints").ok_or_else(invalid_shape)?.get())?;
        if !is_selector_count_literal(constraints.get(key).ok_or_else(invalid_shape)?.get()) {
            invalid.push((index, key));
        }
    }
    Ok(invalid)
}

fn match_count_range(constraints: &serde_json::Map<String, JsonValue>) -> Option<(usize, usize)> {
    let lower = constraints
        .get("find_at_least")
        .map_or(Some(0), selector_count)?;
    let upper = constraints
        .get("find_at_most")
        .map_or(Some(SELECTOR_COUNT_MAX), selector_count)?;
    (lower <= upper).then_some((lower, upper))
}

fn emit_selector_diagnostic(ctx: &mut DiagContext, path: &str, code: &str) {
    emit_error(
        ctx,
        ValidationDiagnostic {
            path: Some(path.into()),
            code: code.into(),
            phase: "schema_validation".into(),
            span: None,
        },
    );
}

#[derive(Clone, Copy)]
enum RequiredChildSpace {
    Member,
    Position,
    Attribute,
}

impl RequiredChildSpace {
    fn admits(self, kind: &str) -> bool {
        match self {
            Self::Member => kind == "ObjectNode",
            Self::Position => matches!(
                kind,
                "ListNode" | "ListLiteral" | "TupleLiteral" | "NodeLiteral"
            ),
            Self::Attribute => true,
        }
    }
}

fn required_selector_parts(selector: &str) -> Option<(String, String, RequiredChildSpace)> {
    let mut address = parse_sansa_address(selector).ok()?;
    if address.root != SansaRoot::Absolute {
        return None;
    }
    let split = address.selectors.iter().rposition(|step| {
        !matches!(
            step,
            SansaSelector::Member { .. }
                | SansaSelector::Position { .. }
                | SansaSelector::AttributeSpace
        )
    })? + 1;
    if matches!(
        address.selectors.last(),
        Some(SansaSelector::AttributeSpace)
    ) {
        return None;
    }
    let child_space = match address.selectors.get(split)? {
        SansaSelector::Member { .. } => RequiredChildSpace::Member,
        SansaSelector::Position { .. } => RequiredChildSpace::Position,
        SansaSelector::AttributeSpace => RequiredChildSpace::Attribute,
        _ => unreachable!("required selector suffix contains only structural steps"),
    };
    let steps = address.selectors.split_off(split);
    address.is_exact = false;
    let mut suffix = String::new();
    for step in steps {
        match step {
            SansaSelector::Member { name, .. } => suffix.push_str(&format_member_selector(&name)),
            SansaSelector::Position { index } => suffix.push_str(&format!("[{index}]")),
            SansaSelector::AttributeSpace => suffix.push_str(".@"),
            _ => unreachable!("required selector suffix contains only structural steps"),
        }
    }
    Some((render_sansa_address(&address), suffix, child_space))
}

fn is_per_parent_rule(constraints: &JsonValue) -> bool {
    constraints.get("required").and_then(JsonValue::as_bool) == Some(true)
}

// Start a new run only when a path repeats. Returning later matches to
// an earlier run would reorder a selector that overlaps another rule.
fn schedule_rule(batches: &mut Vec<ExpandedRules>, path: String, constraints: JsonValue) {
    if batches.last().is_none_or(|batch| batch.contains_key(&path)) {
        batches.push(ExpandedRules::new());
    }
    batches
        .last_mut()
        .expect("nonempty rule batches")
        .insert(path, constraints);
}

fn expand_selector_rules(
    rule_index: &ExpandedRules,
    schema: &Schema,
    events_by_path: &EventIndex,
    ctx: &mut DiagContext,
    resource_policy: &ResourcePolicy,
    expansion: &mut SelectorExpansion,
    identity_state: &mut IdentitySelectorState,
) -> Vec<ExpandedRules> {
    let mut batches = vec![ExpandedRules::new()];
    let mut parts_by_selector = BTreeMap::new();
    for rule in &schema.rules {
        if let Some(selector) = rule.selector.as_deref()
            && is_per_parent_rule(&rule.constraints)
            && !parts_by_selector.contains_key(selector)
            && let Some(parts) = required_selector_parts(selector)
        {
            parts_by_selector.insert(selector, parts);
        }
    }
    let mut prefixes = BTreeMap::new();
    let mut ordinary_matches = BTreeMap::new();
    let mut candidate_reads = BTreeMap::new();
    // Exact rules still take precedence over ordinary selectors.
    let mut ordinary = rule_index.keys().cloned().collect::<BTreeSet<_>>();
    for (ordinal, rule) in schema.rules.iter().enumerate() {
        if let Some(path) = rule.path.as_ref().filter(|p| !p.is_empty()) {
            if !schema.datatype_rules.is_empty() {
                expansion.primary_rules.insert(path.clone(), ordinal);
            }
            schedule_rule(&mut batches, path.clone(), rule_index[path].clone());
            continue;
        }
        let Some(selector) = rule
            .selector
            .as_deref()
            .filter(|selector| !selector.is_empty())
        else {
            continue;
        };
        let each = is_per_parent_rule(&rule.constraints);
        let counted = SELECTOR_COUNT_KEYS
            .iter()
            .any(|key| rule.constraints.get(*key).is_some());
        let candidate = counted || each;
        let parts = parts_by_selector.get(selector);
        let selection = parts.map_or(selector, |(prefix, _, _)| prefix);
        let cached_fields = if parts.is_some() && !each {
            ordinary_matches.get(&(selector, candidate))
        } else {
            None
        };
        let resolved_paths = if let Some(cached) = cached_fields {
            Some(Rc::clone(cached))
        } else if parts.is_some() {
            prefixes
                .entry(selection)
                .or_insert_with(|| {
                    resolve_sansa_selector_path_set(
                        selection,
                        events_by_path,
                        ctx,
                        identity_state,
                        selector,
                        true,
                    )
                })
                .clone()
        } else if candidate {
            candidate_reads
                .entry(selection)
                .or_insert_with(|| {
                    resolve_sansa_selector_path_set(
                        selection,
                        events_by_path,
                        ctx,
                        identity_state,
                        selector,
                        false,
                    )
                })
                .clone()
        } else {
            resolve_sansa_selector_path_set(
                selection,
                events_by_path,
                ctx,
                identity_state,
                selector,
                false,
            )
        };
        let Some(resolved_paths) = resolved_paths else {
            if (parts.is_some() || candidate) && schema.world == "closed" {
                expansion.planned_matches.insert(ordinal, Rc::default());
            }
            continue;
        };
        let property_selector = identity_state.property_selectors.contains(selection);
        let original_paths = if candidate || property_selector {
            identity_state.original_paths.as_ref()
        } else {
            None
        };
        let field_exists = |path: &str| {
            events_by_path.contains_key(path)
                && original_paths.is_none_or(|paths| paths.contains(path))
        };
        let mut fields = Vec::new();
        let mut count = 0;
        for parent in resolved_paths.iter() {
            let require_field = each
                && field_exists(parent)
                && parts.is_some_and(|(_, _, child_space)| {
                    events_by_path
                        .get(parent)
                        .is_some_and(|info| !info.fallback && child_space.admits(&info.value_type))
                });
            let actual_path = match parts {
                Some((_, suffix, _)) if cached_fields.is_none() => format!("{parent}{suffix}"),
                _ => parent.clone(),
            };
            if !require_field
                && (candidate || (parts.is_some() && cached_fields.is_none()))
                && !field_exists(&actual_path)
            {
                continue;
            }
            expansion.count += 1;
            if expansion.count > resource_policy.max_selector_expansions {
                emit_resource_error(
                    ctx,
                    selector,
                    format!(
                        "Selector expansion count exceeds max_selector_expansions {}",
                        resource_policy.max_selector_expansions
                    ),
                    None,
                );
                expansion.incomplete_candidate = parts.is_some() || candidate;
                return batches;
            }
            if require_field && !field_exists(&actual_path) {
                emit_selector_diagnostic(ctx, &actual_path, "missing_required_field");
                identity_state.selector_check_errors += 1;
                continue;
            }
            count += 1;
            if (parts.is_some() || candidate) && cached_fields.is_none() {
                fields.push(actual_path.clone());
            }
            let first_ordinary = !candidate && ordinary.insert(actual_path.clone());
            if candidate || first_ordinary || property_selector {
                if !schema.datatype_rules.is_empty() {
                    if first_ordinary {
                        expansion.primary_rules.insert(actual_path.clone(), ordinal);
                    } else {
                        expansion
                            .primary_rules
                            .entry(actual_path.clone())
                            .or_insert(ordinal);
                    }
                }
                schedule_rule(&mut batches, actual_path, rule.constraints.clone());
            }
        }
        if parts.is_some() || candidate {
            let matches = cached_fields.cloned().unwrap_or_else(|| Rc::new(fields));
            if parts.is_some() && !each {
                ordinary_matches.insert((selector, candidate), Rc::clone(&matches));
            }
            if schema.world == "closed" {
                expansion
                    .planned_matches
                    .insert(ordinal, Rc::new(matches.iter().cloned().collect()));
            }
        }
        if counted
            && let Some(constraints) = rule.constraints.as_object()
            && let Some((lower, upper)) = match_count_range(constraints)
            && !(lower..=upper).contains(&count)
        {
            emit_selector_diagnostic(ctx, selector, "selector_cardinality_mismatch");
            identity_state.selector_check_errors += 1;
        }
    }
    batches
}

fn candidate_matches(
    path: &str,
    candidate: &JsonValue,
    event: &EventInfo,
    checks: &mut AttributeChecks<'_>,
) -> Option<BTreeSet<String>> {
    if !constraint_branch_matches_event(candidate, event) {
        return None;
    }
    let mut probe = DiagContext::default();
    if let Some(count) = checks.arities.get(path) {
        check_child_constraints(path, candidate, *count, event.span, &mut probe);
        if !probe.errors.is_empty() {
            return None;
        }
    }
    if candidate.get("attributes").is_some()
        || candidate.get("closed_attributes") == Some(&JsonValue::Bool(true))
    {
        validate_attribute_map(path, &event.attributes, candidate, checks, &mut probe);
        if !probe.errors.is_empty() {
            return None;
        }
    }
    if let Some(children) = candidate.get("any_of").and_then(JsonValue::as_array) {
        let matched = children
            .iter()
            .find_map(|child| candidate_matches(path, child, event, checks))?;
        probe.covered_attributes.extend(matched);
    }
    Some(probe.covered_attributes)
}

fn select_alternative(
    path: &str,
    event: &EventInfo,
    constraints: &mut JsonValue,
    checks: &mut AttributeChecks<'_>,
    ctx: &mut DiagContext,
) {
    let Some(shared) = constraints.as_object_mut() else {
        return;
    };
    let Some(JsonValue::Array(branches)) = shared.remove("any_of") else {
        return;
    };
    let Some((JsonValue::Object(branch), covered)) = branches.into_iter().find_map(|branch| {
        let covered = candidate_matches(path, &branch, event, checks)?;
        Some((branch, covered))
    }) else {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(path.to_owned()),
                code: "kind_mismatch".into(),
                phase: "schema_validation".into(),
                span: event.span,
            },
        );
        return;
    };
    ctx.covered_attributes.extend(covered);
    for (key, value) in branch {
        // The successful probe already validated the entire attribute subtree.
        // Re-running it for every enclosing alternative doubles work per level.
        if !matches!(key.as_str(), "attributes" | "closed_attributes" | "any_of") {
            shared.entry(key).or_insert(value);
        }
    }
}

fn constraint_branch_matches_event(constraints: &JsonValue, event: &EventInfo) -> bool {
    if let Some(expected_container) = constraints
        .get("container_kind")
        .and_then(JsonValue::as_str)
    {
        let ok = match expected_container {
            "list" => matches!(event.value_type.as_str(), "ListLiteral" | "ListNode"),
            "tuple" => event.value_type == "TupleLiteral",
            _ => true,
        };
        if !ok {
            return false;
        }
    }
    if let Some(expected_kind) = constraints.get("kind").and_then(JsonValue::as_str)
        && !kind_matches(expected_kind, &event.value_type, constraints)
    {
        return false;
    }
    if let Some(expected_datatype) = constraints.get("datatype").and_then(JsonValue::as_str)
        && event.datatype.as_deref() != Some(expected_datatype)
    {
        return false;
    }
    if event.value_type == "NullLiteral"
        && !null_value_matches(
            event
                .value
                .as_ref()
                .and_then(JsonValue::as_str)
                .unwrap_or_default(),
            constraints,
        )
    {
        return false;
    }
    if event.value_type == "ToggleLiteral"
        && let Some(pair) = constraints.get("toggle_pair").and_then(JsonValue::as_str)
        && pair != "any"
    {
        let raw = event.raw.to_lowercase();
        let allowed = match pair {
            "yes_no" => matches!(raw.as_str(), "yes" | "no"),
            "on_off" => matches!(raw.as_str(), "on" | "off"),
            _ => true,
        };
        if !allowed {
            return false;
        }
    }
    if is_string_like_literal(&event.value_type) {
        let value = event
            .value
            .as_ref()
            .and_then(JsonValue::as_str)
            .unwrap_or_default();
        if let Some(min_length) = constraints.get("min_length").and_then(JsonValue::as_u64)
            && value.encode_utf16().count() < min_length as usize
        {
            return false;
        }
        if let Some(max_length) = constraints.get("max_length").and_then(JsonValue::as_u64)
            && value.encode_utf16().count() > max_length as usize
        {
            return false;
        }
        if let Some(pattern) = constraints.get("pattern").and_then(JsonValue::as_str)
            && !matches_portable_pattern(pattern, value)
        {
            return false;
        }
    }
    if number_failures(&event.value_type, &event.raw, constraints)
        .next()
        .is_some()
    {
        return false;
    }
    if has_digit_form_constraints(constraints) && is_digit_form_literal(&event.value_type) {
        let digit_count = count_form_digits(&event.value_type, &event.raw);
        if constraints.get("sign").and_then(JsonValue::as_str) == Some("unsigned")
            && is_form_negative(&event.raw)
        {
            return false;
        }
        if let Some(min_digits) = constraints.get("min_digits").and_then(JsonValue::as_u64)
            && digit_count < min_digits as usize
        {
            return false;
        }
        if let Some(max_digits) = constraints.get("max_digits").and_then(JsonValue::as_u64)
            && digit_count > max_digits as usize
        {
            return false;
        }
        if event.value_type == "RadixLiteral"
            && let Some(radix) = constraints.get("radix").and_then(JsonValue::as_u64)
        {
            let declared_radix = declared_radix_from_datatype(event.datatype.as_deref());
            if matches!(
                resolve_radix_base_from_datatype(event.datatype.as_deref()),
                RadixBaseResolution::Invalid
            ) || (declared_radix.is_none()
                && constraints
                    .get("allow_unspecified_radix")
                    .and_then(JsonValue::as_bool)
                    != Some(true))
                || declared_radix.is_some_and(|declared| declared != radix as usize)
                || first_invalid_radix_digit(&event.raw, radix as usize).is_some()
            {
                return false;
            }
        }
        if constraints.get("min_value").is_some() || constraints.get("max_value").is_some() {
            let normalized = event.raw.replace('_', "");
            if parse_exact_decimal(&normalized).is_none() {
                return false;
            }
            if let Some(minimum) = constraints.get("min_value").and_then(JsonValue::as_str)
                && compare_decimal_literals(&normalized, minimum) == Some(Ordering::Less)
            {
                return false;
            }
            if let Some(maximum) = constraints.get("max_value").and_then(JsonValue::as_str)
                && compare_decimal_literals(&normalized, maximum) == Some(Ordering::Greater)
            {
                return false;
            }
        }
    }
    true
}

// Per-validation snapshot and cache; no public Core session/counter API is needed.
/// Keep resolver order for candidate budgets and deduplicate by exact AES path.
fn collect_selector_paths<'a>(paths: impl Iterator<Item = &'a str>) -> Rc<Vec<String>> {
    let mut seen = BTreeSet::new();
    Rc::new(
        paths
            .filter(|path| seen.insert(*path))
            .map(str::to_owned)
            .collect(),
    )
}

struct SelectorPathMatches {
    actual: Rc<Vec<String>>,
    with_scaffolds: Rc<Vec<String>>,
}

impl SelectorPathMatches {
    fn new(paths: Rc<Vec<String>>, actual: impl Fn(&str) -> bool) -> Self {
        let present = if paths.iter().all(|path| actual(path)) {
            Rc::clone(&paths)
        } else {
            Rc::new(paths.iter().filter(|path| actual(path)).cloned().collect())
        };
        Self {
            actual: present,
            with_scaffolds: paths,
        }
    }

    fn project(&self, include_scaffolds: bool) -> Rc<Vec<String>> {
        Rc::clone(if include_scaffolds {
            &self.with_scaffolds
        } else {
            &self.actual
        })
    }
}

struct IdentitySelectorState {
    limit: usize,
    namespace: Option<IdentitySelectorNamespace>,
    cache: BTreeMap<String, Option<SelectorPathMatches>>,
    property_namespace: Option<IdentitySelectorNamespace>,
    property_topology: bool,
    original_paths: Option<BTreeSet<String>>,
    portable_tags: BTreeMap<String, String>,
    property_limit: usize,
    property_selectors: BTreeSet<String>,
    selector_check_errors: usize,
}
impl IdentitySelectorState {
    fn new(limit: usize, property_limit: usize, portable_records: Option<&[TelexRecord]>) -> Self {
        Self {
            limit,
            namespace: None,
            cache: BTreeMap::new(),
            property_namespace: None,
            property_topology: portable_records.is_some(),
            original_paths: portable_records.map(|records| {
                records
                    .iter()
                    .filter_map(|record| record.get("path").map(str::to_owned))
                    .collect()
            }),
            portable_tags: portable_records
                .into_iter()
                .flatten()
                .filter_map(|record| {
                    Some((
                        record.get("path")?.to_owned(),
                        record.get("tag")?.to_owned(),
                    ))
                })
                .collect(),
            property_limit,
            property_selectors: BTreeSet::new(),
            selector_check_errors: 0,
        }
    }
}
#[derive(Default)]
struct IdentitySelectorRow {
    parent: Option<usize>,
    tag: Option<String>,
    address: Option<String>,
    name: Option<String>,
    index: Option<usize>,
    structural_identity: Option<String>,
    datatype: Option<String>,
    kind: Option<String>,
    children: Vec<usize>,
    attribute_space: Option<usize>,
}
struct IdentitySelectorNamespace {
    rows: Vec<IdentitySelectorRow>,
    inspections: Cell<usize>,
    property_inspections: Cell<usize>,
    properties_enabled: bool,
}
impl IdentitySelectorNamespace {
    fn new(root: SansaResolveBinding) -> Self {
        let mut rows = vec![IdentitySelectorRow::default()];
        let mut pending = vec![(0, None, root)];
        while let Some((index, parent, node)) = pending.pop() {
            let mut children = Vec::new();
            for child in node.children {
                let i = rows.len();
                rows.push(IdentitySelectorRow::default());
                children.push(i);
                pending.push((i, Some(index), child));
            }
            let attribute_space = node.attribute_space.map(|attr| {
                let i = rows.len();
                rows.push(IdentitySelectorRow::default());
                pending.push((i, Some(index), *attr));
                i
            });
            rows[index] = IdentitySelectorRow {
                parent,
                tag: None,
                address: node.address,
                name: node.name,
                index: node.index,
                structural_identity: node.structural_identity,
                datatype: node.datatype,
                kind: node.kind,
                children,
                attribute_space,
            };
        }
        Self {
            rows,
            inspections: Cell::new(0),
            property_inspections: Cell::new(0),
            properties_enabled: false,
        }
    }

    fn with_properties(root: SansaResolveBinding, tags: &BTreeMap<String, String>) -> Self {
        let mut namespace = Self::new(root);
        namespace.properties_enabled = true;
        for index in 0..namespace.rows.len() {
            let row = &mut namespace.rows[index];
            if row.kind.as_deref() == Some("NodeLiteral") {
                row.tag = row
                    .address
                    .as_ref()
                    .and_then(|path| tags.get(path))
                    .cloned();
            }
            let mut children = std::mem::take(&mut row.children);
            children.sort_by_key(|child| namespace.rows[*child].index);
            namespace.rows[index].children = children;
        }
        namespace
    }

    fn inside(&self, binding: usize, boundary: usize) -> bool {
        if self.rows.get(binding).is_none() || self.rows.get(boundary).is_none() {
            return false;
        }
        let mut current = Some(binding);
        while let Some(index) = current {
            if index == boundary {
                return true;
            }
            current = self.rows[index].parent;
        }
        false
    }
}
impl PropertyAccess for IdentitySelectorNamespace {
    type Binding = usize;
    fn supports_key(&self) -> bool {
        true
    }
    fn supports_nodes(&self) -> bool {
        true
    }
    fn scope(
        &self,
        binding: &usize,
        context: &PropertyAccessContext<'_, usize>,
    ) -> Result<PropertyScopeRole, PropertyAccessError> {
        self.property_inspections
            .set(self.property_inspections.get() + 1);
        if !self.inside(*binding, *context.scope_root)
            || !self.inside(*context.evaluation_root, *context.scope_root)
        {
            return Ok(PropertyScopeRole::Outside);
        }
        Ok(if binding == context.scope_root {
            PropertyScopeRole::Root
        } else {
            PropertyScopeRole::Inside
        })
    }
    fn key(
        &self,
        binding: &usize,
        _context: &PropertyAccessContext<'_, usize>,
    ) -> Result<Option<String>, PropertyAccessError> {
        Ok(self.rows[*binding].name.clone())
    }
    fn node_kind(
        &self,
        binding: &usize,
        _context: &PropertyAccessContext<'_, usize>,
    ) -> Result<PropertyNodeKind, PropertyAccessError> {
        Ok(match self.rows[*binding].kind.as_deref() {
            Some("NodeLiteral") => PropertyNodeKind::NodeLiteral,
            _ => PropertyNodeKind::Other,
        })
    }
    fn node_tag(
        &self,
        binding: &usize,
        _context: &PropertyAccessContext<'_, usize>,
    ) -> Result<Option<String>, PropertyAccessError> {
        Ok(self.rows[*binding].tag.clone())
    }
}
impl sansa_runtime::resolve::Namespace for IdentitySelectorNamespace {
    type Binding = usize;
    fn properties(&self) -> Option<&dyn PropertyAccess<Binding = usize>> {
        self.properties_enabled.then_some(self)
    }
    fn identity_children<'a>(&'a self, b: &'a usize) -> Box<dyn Iterator<Item = usize> + 'a> {
        Box::new(self.rows[*b].children.iter().copied())
    }
    fn root(&self) -> Option<usize> {
        Some(0)
    }
    fn children(&self, b: &usize) -> Vec<usize> {
        self.rows[*b].children.clone()
    }
    fn name(&self, b: &usize) -> Option<String> {
        self.rows[*b].name.clone()
    }
    fn position(&self, b: &usize) -> Option<usize> {
        self.rows[*b].index
    }
    fn positional_child(&self, binding: &usize, index: usize) -> Option<usize> {
        let children = &self.rows[*binding].children;
        children
            .iter()
            .copied()
            .find(|child| self.rows[*child].index == Some(index))
            .or_else(|| {
                if self.properties_enabled {
                    None
                } else {
                    children.get(index).copied()
                }
            })
    }
    fn supports_structural_identity(&self) -> bool {
        true
    }
    fn structural_identity(&self, b: &usize) -> Option<String> {
        self.inspections.set(self.inspections.get() + 1);
        self.rows[*b].structural_identity.clone()
    }
    fn attribute_space(&self, b: &usize) -> sansa_runtime::resolve::Navigation<usize> {
        self.rows[*b].attribute_space.map_or(
            sansa_runtime::resolve::Navigation::Missing,
            sansa_runtime::resolve::Navigation::Binding,
        )
    }
    fn semantic_type(&self, b: &usize) -> Option<String> {
        self.rows[*b].datatype.clone()
    }
    fn representation_kind(&self, b: &usize) -> Option<String> {
        self.rows[*b].kind.clone()
    }
    fn binding_address(&self, b: &usize) -> Option<String> {
        self.rows[*b].address.clone()
    }
}

fn resolve_sansa_selector_path_set(
    selector: &str,
    events_by_path: &EventIndex,
    ctx: &mut DiagContext,
    identity_state: &mut IdentitySelectorState,
    diagnostic_path: &str,
    include_scaffolds: bool,
) -> Option<Rc<Vec<String>>> {
    let has_property = selector.contains('&')
        && parse_sansa_address(selector).is_ok_and(|address| {
            address
                .selectors
                .iter()
                .any(|s| matches!(s, SansaSelector::PropertyFilter { .. }))
        });
    if has_property {
        identity_state.property_selectors.insert(selector.into());
    }
    if has_property && !identity_state.property_topology {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(diagnostic_path.into()),
                code: "invalid_schema_policy".into(),
                phase: "schema_validation".into(),
                span: None,
            },
        );
        return None;
    }
    if has_property {
        if let Some(paths) = identity_state.cache.get(selector) {
            return paths.as_ref().map(|paths| paths.project(include_scaffolds));
        }
        if ctx.errors.len() > identity_state.selector_check_errors {
            return None;
        }
        let used_identity = identity_state
            .namespace
            .as_ref()
            .map_or(0, |ns| ns.inspections.get())
            + identity_state
                .property_namespace
                .as_ref()
                .map_or(0, |ns| ns.inspections.get());
        let original_paths = identity_state.original_paths.as_ref();
        let tags = &identity_state.portable_tags;
        let namespace = identity_state.property_namespace.get_or_insert_with(|| {
            IdentitySelectorNamespace::with_properties(
                build_aeos_sansa_resolve_tree_with_source_limits(
                    events_by_path,
                    true,
                    original_paths,
                ),
                tags,
            )
        });
        let result = sansa_runtime::resolve::resolve_address(
            selector,
            namespace,
            &sansa_runtime::resolve::ResolveOptions {
                max_identity_inspections: identity_state.limit.saturating_sub(used_identity),
                max_property_inspections: identity_state
                    .property_limit
                    .saturating_sub(namespace.property_inspections.get())
                    as u32,
                ..sansa_runtime::resolve::ResolveOptions::default()
            },
        );
        let paths = if result.is_ok() {
            let paths = collect_selector_paths(
                result
                    .bindings
                    .iter()
                    .filter_map(|binding| namespace.rows[*binding].address.as_deref()),
            );
            Some(SelectorPathMatches::new(paths, |path| {
                original_paths.is_some_and(|original| original.contains(path))
            }))
        } else {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(diagnostic_path.into()),
                    code: "invalid_schema_policy".into(),
                    phase: "schema_validation".into(),
                    span: None,
                },
            );
            None
        };
        let selected = paths.as_ref().map(|paths| paths.project(include_scaffolds));
        identity_state.cache.insert(selector.into(), paths);
        return selected;
    }
    if selector.contains('\\')
        && parse_sansa_address(selector).is_ok_and(|a| {
            a.selectors
                .iter()
                .any(|s| matches!(s, SansaSelector::ChildIdentity { .. }))
        })
    {
        if let Some(paths) = identity_state.cache.get(selector) {
            return paths.as_ref().map(|paths| paths.project(include_scaffolds));
        }
        let property_identity = identity_state
            .property_namespace
            .as_ref()
            .map_or(0, |ns| ns.inspections.get());
        let ns = identity_state.namespace.get_or_insert_with(|| {
            IdentitySelectorNamespace::new(build_aeos_sansa_resolve_tree(events_by_path))
        });
        let result = sansa_runtime::resolve::resolve_address(
            selector,
            ns,
            &sansa_runtime::resolve::ResolveOptions {
                max_identity_inspections: identity_state
                    .limit
                    .saturating_sub(ns.inspections.get() + property_identity),
                ..sansa_runtime::resolve::ResolveOptions::default()
            },
        );
        let paths = if result.is_ok() {
            let paths = collect_selector_paths(
                result
                    .bindings
                    .iter()
                    .filter_map(|binding| ns.rows[*binding].address.as_deref()),
            );
            Some(SelectorPathMatches::new(paths, |path| {
                events_by_path.contains_key(path)
            }))
        } else {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(diagnostic_path.into()),
                    code: "invalid_schema_policy".into(),
                    phase: "schema_validation".into(),
                    span: None,
                },
            );
            None
        };
        let selected = paths.as_ref().map(|paths| paths.project(include_scaffolds));
        identity_state.cache.insert(selector.into(), paths);
        return selected;
    }
    let namespace = create_aeos_sansa_resolve_namespace(events_by_path);
    let result = resolve_sansa_address(selector, &namespace, &SansaResolveOptions::default());
    if !result.ok {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(diagnostic_path.into()),
                code: String::from("invalid_schema_policy"),
                phase: String::from("schema_validation"),
                span: None,
            },
        );
        return None;
    }
    let paths = result
        .bindings
        .iter()
        .filter_map(|binding| binding.address.as_deref());
    Some(collect_selector_paths(paths.filter(|path| {
        include_scaffolds || events_by_path.contains_key(*path)
    })))
}

fn create_aeos_sansa_resolve_namespace(events_by_path: &EventIndex) -> SansaResolveNamespace {
    let mut namespace = SansaResolveNamespace::new(build_aeos_sansa_resolve_tree(events_by_path));
    namespace.supports_attribute_space = true;
    namespace.supports_local_space = false;
    namespace
}

fn build_aeos_sansa_resolve_tree(events_by_path: &EventIndex) -> SansaResolveBinding {
    build_aeos_sansa_resolve_tree_with_source_limits(events_by_path, false, None)
}

fn build_aeos_sansa_resolve_tree_with_source_limits(
    events_by_path: &EventIndex,
    portable: bool,
    original_paths: Option<&BTreeSet<String>>,
) -> SansaResolveBinding {
    let mut root = SansaResolveBinding {
        address: Some(String::from("$")),
        children: Vec::new(),
        ..SansaResolveBinding::default()
    };
    for (path, info) in events_by_path {
        if original_paths.is_none_or(|paths| paths.contains(path)) {
            insert_aeos_sansa_resolve_path(&mut root, path, info, portable);
        }
    }
    root
}

fn insert_aeos_sansa_resolve_path(
    root: &mut SansaResolveBinding,
    path: &str,
    info: &EventInfo,
    portable: bool,
) {
    let selectors = if portable {
        use sansa_runtime::address::{ParseOptions, Selector, parse_address_with_options};
        let Ok(parsed) = parse_address_with_options(
            path,
            ParseOptions {
                max_position_index: usize::MAX,
            },
        ) else {
            return;
        };
        let Some(selectors) = parsed
            .address
            .selectors
            .into_iter()
            .map(|selector| match selector {
                Selector::Member { name, quoted } => Some(SansaSelector::Member { name, quoted }),
                Selector::Position { index } => Some(SansaSelector::Position { index }),
                Selector::AttributeSpace => Some(SansaSelector::AttributeSpace),
                _ => None,
            })
            .collect::<Option<Vec<_>>>()
        else {
            return;
        };
        selectors
    } else {
        let Ok(address) = parse_sansa_address(path) else {
            return;
        };
        address.selectors
    };
    let mut current = root;
    let mut current_path = String::from("$");
    for selector in selectors {
        match selector {
            SansaSelector::Member { name, .. } => {
                current_path.push_str(&format_member_selector(&name));
                current = get_or_create_sansa_child_binding(
                    current,
                    current_path.clone(),
                    Some(name),
                    None,
                );
            }
            SansaSelector::Position { index } => {
                current_path.push('[');
                current_path.push_str(&index.to_string());
                current_path.push(']');
                current = get_or_create_sansa_child_binding(
                    current,
                    current_path.clone(),
                    None,
                    Some(index),
                );
            }
            SansaSelector::AttributeSpace => {
                current_path.push_str(".@");
                current = get_or_create_sansa_attribute_space(current, current_path.clone());
            }
            _ => return,
        }
    }
    if portable {
        current.address = Some(path.to_owned());
    }
    current.identity = info.identity.clone();
    current.structural_identity = info.identity.clone();
    current.semantic_type = info.datatype.clone();
    current.datatype = info.datatype.clone();
    current.representation_kind = Some(info.value_type.clone());
    current.kind = Some(info.value_type.clone());
    current.value_type = Some(info.value_type.clone());
}

fn get_or_create_sansa_child_binding(
    parent: &mut SansaResolveBinding,
    path: String,
    name: Option<String>,
    index: Option<usize>,
) -> &mut SansaResolveBinding {
    if let Some(existing_index) = parent.children.iter().position(|child| {
        if let Some(name) = name.as_deref() {
            child.name.as_deref() == Some(name)
        } else {
            child.index == index
        }
    }) {
        return &mut parent.children[existing_index];
    }
    parent.children.push(SansaResolveBinding {
        address: Some(path),
        name,
        index,
        children: Vec::new(),
        ..SansaResolveBinding::default()
    });
    parent.children.last_mut().expect("inserted child")
}

fn get_or_create_sansa_attribute_space(
    parent: &mut SansaResolveBinding,
    path: String,
) -> &mut SansaResolveBinding {
    if parent.attribute_space.is_none() {
        parent.attribute_space = Some(Box::new(SansaResolveBinding {
            address: Some(path),
            children: Vec::new(),
            ..SansaResolveBinding::default()
        }));
    }
    parent
        .attribute_space
        .as_deref_mut()
        .expect("attribute space exists")
}

fn format_member_selector(name: &str) -> String {
    if is_identifier(name) {
        format!(".{name}")
    } else {
        format!(".[\"{}\"]", escape_quoted_key(name))
    }
}

fn resolve_terminal_reference_event(
    event: &EventInfo,
    events_by_path: &EventIndex,
    active_paths: &mut BTreeSet<String>,
    remaining_steps: usize,
    exhausted: &mut bool,
) -> Option<EventInfo> {
    if remaining_steps == 0 {
        *exhausted = true;
        return None;
    }
    if !is_reference_kind(&event.value_type) {
        return Some(event.clone());
    }
    let target_path = format_reference_target_path(event.reference_path.as_ref()?);
    if !active_paths.insert(target_path.clone()) {
        return None;
    }
    let resolved = events_by_path.get(&target_path).and_then(|target| {
        if is_reference_kind(&target.value_type) {
            resolve_terminal_reference_event(
                target,
                events_by_path,
                active_paths,
                remaining_steps - 1,
                exhausted,
            )
        } else {
            Some(target.clone())
        }
    });
    active_paths.remove(&target_path);
    resolved
}

fn emit_error(ctx: &mut DiagContext, diag: ValidationDiagnostic) {
    ctx.errors.push(diag);
}

fn emit_warning(ctx: &mut DiagContext, diag: ValidationDiagnostic) {
    ctx.warnings.push(diag);
}

fn kind_matches(expected: &str, actual: &str, constraints: &JsonValue) -> bool {
    if constraints
        .get("nullable")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false)
        && actual == "NullLiteral"
    {
        return true;
    }
    if constraints
        .get("allow_infinity")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false)
        && actual == "InfinityLiteral"
        && expected == "NumberLiteral"
    {
        return true;
    }
    if constraints
        .get("allow_nan")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false)
        && actual == "NaNLiteral"
        && expected == "NumberLiteral"
    {
        return true;
    }
    match actual {
        "ListLiteral" | "ListNode" => matches!(expected, "ListLiteral" | "ListNode"),
        _ => expected == actual,
    }
}

fn check_attribute_lexical_constraints(
    path: &str,
    entry: &EventInfo,
    constraints: &JsonValue,
    ctx: &mut DiagContext,
) {
    if entry.value_type == "NullLiteral"
        && !null_value_matches(
            string_value(entry.value.as_ref())
                .as_deref()
                .unwrap_or_default(),
            constraints,
        )
    {
        emit_error(
            ctx,
            ValidationDiagnostic {
                path: Some(String::from(path)),
                code: String::from("null_value_mismatch"),
                phase: String::from("schema_validation"),
                span: entry.span,
            },
        );
    }

    if entry.value_type == "ToggleLiteral"
        && let Some(pair) = constraints.get("toggle_pair").and_then(JsonValue::as_str)
        && pair != "any"
    {
        let value = entry.raw.to_lowercase();
        let allowed = match pair {
            "yes_no" => matches!(value.as_str(), "yes" | "no"),
            "on_off" => matches!(value.as_str(), "on" | "off"),
            _ => true,
        };
        if !allowed {
            emit_error(
                ctx,
                ValidationDiagnostic {
                    path: Some(String::from(path)),
                    code: String::from("toggle_pair_mismatch"),
                    phase: String::from("schema_validation"),
                    span: entry.span,
                },
            );
        }
    }
}

fn is_reference_kind(value_type: &str) -> bool {
    matches!(value_type, "CloneReference" | "PointerReference")
}

fn is_tuple_element_path(path: &str, events_by_path: &EventIndex) -> bool {
    let Some(index_start) = path.rfind('[') else {
        return false;
    };
    if !path.ends_with(']') {
        return false;
    }
    if path[index_start + 1..path.len() - 1]
        .parse::<usize>()
        .is_err()
    {
        return false;
    }
    let parent_path = &path[..index_start];
    events_by_path
        .get(parent_path)
        .is_some_and(|event| event.value_type == "TupleLiteral")
}

fn count_integer_digits(raw: &str) -> usize {
    raw.chars()
        .skip_while(|ch| *ch == '-' || *ch == '+')
        .take_while(|ch| *ch != '.')
        .filter(|ch| ch.is_ascii_digit())
        .count()
}

fn is_digit_form_literal(value_type: &str) -> bool {
    matches!(value_type, "NumberLiteral" | "HexLiteral" | "RadixLiteral")
}

fn is_string_like_literal(value_type: &str) -> bool {
    matches!(
        value_type,
        "StringLiteral"
            | "ProseLiteral"
            | "TrimtickLiteral"
            | "TrimtickStringLiteral"
            | "SymbolicLiteral"
            | "SeparatorLiteral"
            | "NullLiteral"
            | "EncodingLiteral"
            | "DateLiteral"
            | "TimeLiteral"
            | "DateTimeLiteral"
            | "WTCDateTimeLiteral"
    )
}

fn declared_radix_from_datatype(datatype: Option<&str>) -> Option<usize> {
    resolve_radix_base_from_datatype(datatype).base()
}

fn has_digit_form_constraints(constraints: &JsonValue) -> bool {
    constraints.get("sign").is_some()
        || constraints.get("min_digits").is_some()
        || constraints.get("max_digits").is_some()
        || constraints.get("radix").is_some()
        || constraints.get("min_value").is_some()
        || constraints.get("max_value").is_some()
}

fn count_form_digits(value_type: &str, raw: &str) -> usize {
    if value_type == "NumberLiteral" {
        return count_integer_digits(raw);
    }
    let body = raw
        .trim_start_matches(['#', '%', '^'])
        .trim_start_matches(['+', '-'])
        .replace('_', "");
    body.chars()
        .filter(|ch| ch.is_ascii_digit() || ch.is_ascii_alphabetic() || *ch == '&' || *ch == '!')
        .count()
}

fn is_form_negative(raw: &str) -> bool {
    if raw.starts_with('-') {
        return true;
    }
    raw.chars()
        .next()
        .is_some_and(|ch| matches!(ch, '$' | '#' | '%' | '^'))
        && raw.chars().nth(1) == Some('-')
}

fn first_invalid_radix_digit(raw: &str, radix: usize) -> Option<char> {
    let body = raw
        .strip_prefix('%')
        .unwrap_or(raw)
        .trim_start_matches(['+', '-'])
        .replace('_', "");
    body.chars()
        .find(|ch| radix_digit_value(*ch).is_some_and(|digit| digit >= radix))
}

fn null_value_matches(value: &str, constraints: &JsonValue) -> bool {
    let values = expected_null_values(constraints);
    values.is_empty() || values.iter().any(|expected| expected == value)
}

fn expected_null_values(constraints: &JsonValue) -> Vec<String> {
    let mut values = Vec::new();
    if let Some(value) = constraints.get("null_value").and_then(JsonValue::as_str) {
        values.push(String::from(value));
    }
    if let Some(list) = constraints.get("null_values").and_then(JsonValue::as_array) {
        values.extend(list.iter().filter_map(JsonValue::as_str).map(String::from));
    }
    values
}

#[derive(Debug, Clone)]
struct ExactDecimal {
    sign: i8,
    digits: String,
    order: SignedDecimal,
}

#[derive(Debug, Clone, Eq, PartialEq)]
struct SignedDecimal {
    negative: bool,
    digits: String,
}

static EXACT_DECIMAL_PATTERN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([+-]?)(?:([0-9]+)(?:\.([0-9]+))?|\.([0-9]+))(?:[eE]([+-]?[0-9]+))?$")
        .expect("exact decimal regex must compile")
});

fn parse_exact_decimal(raw: &str) -> Option<ExactDecimal> {
    if raw.len() > 65_536 {
        return None;
    }
    let captures = EXACT_DECIMAL_PATTERN.captures(raw)?;
    let integer = captures.get(2).map_or("", |value| value.as_str());
    let fraction = captures
        .get(3)
        .or_else(|| captures.get(4))
        .map_or("", |value| value.as_str());
    if integer.len() > 1 && integer.starts_with('0') {
        return None;
    }

    let coefficient = format!("{integer}{fraction}");
    let digits = coefficient.trim_start_matches('0');
    if digits.is_empty() {
        return Some(ExactDecimal {
            sign: 0,
            digits: String::from("0"),
            order: SignedDecimal::zero(),
        });
    }

    let exponent = SignedDecimal::parse(captures.get(5).map_or("0", |value| value.as_str()))?;
    let significant_length = i64::try_from(digits.len()).ok()?;
    let fraction_length = i64::try_from(fraction.len()).ok()?;
    Some(ExactDecimal {
        sign: if captures.get(1).is_some_and(|value| value.as_str() == "-") {
            -1
        } else {
            1
        },
        digits: String::from(digits),
        order: exponent.add_small(significant_length - fraction_length),
    })
}

fn compare_decimal_literals(left: &str, right: &str) -> Option<Ordering> {
    let left = parse_exact_decimal(left)?;
    let right = parse_exact_decimal(right)?;
    if left.sign != right.sign {
        return Some(left.sign.cmp(&right.sign));
    }
    if left.sign == 0 {
        return Some(Ordering::Equal);
    }

    let magnitude = left
        .order
        .cmp(&right.order)
        .then_with(|| compare_right_padded_digits(&left.digits, &right.digits));
    Some(if left.sign < 0 {
        magnitude.reverse()
    } else {
        magnitude
    })
}

fn compare_right_padded_digits(left: &str, right: &str) -> Ordering {
    let width = left.len().max(right.len());
    for index in 0..width {
        let left_digit = left.as_bytes().get(index).copied().unwrap_or(b'0');
        let right_digit = right.as_bytes().get(index).copied().unwrap_or(b'0');
        match left_digit.cmp(&right_digit) {
            Ordering::Equal => {}
            ordering => return ordering,
        }
    }
    Ordering::Equal
}

impl SignedDecimal {
    fn zero() -> Self {
        Self {
            negative: false,
            digits: String::from("0"),
        }
    }

    fn parse(value: &str) -> Option<Self> {
        let (negative, unsigned) = value
            .strip_prefix('-')
            .map_or((false, value), |digits| (true, digits));
        let unsigned = unsigned.strip_prefix('+').unwrap_or(unsigned);
        if unsigned.is_empty() || !unsigned.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let digits = unsigned.trim_start_matches('0');
        if digits.is_empty() {
            return Some(Self::zero());
        }
        Some(Self {
            negative,
            digits: String::from(digits),
        })
    }

    fn add_small(&self, value: i64) -> Self {
        if value == 0 {
            return self.clone();
        }
        let value_negative = value < 0;
        let value_digits = value.unsigned_abs().to_string();
        if self.digits == "0" {
            return Self {
                negative: value_negative,
                digits: value_digits,
            };
        }
        if self.negative == value_negative {
            return Self {
                negative: self.negative,
                digits: add_unsigned_decimal(&self.digits, &value_digits),
            };
        }

        match compare_unsigned_decimal(&self.digits, &value_digits) {
            Ordering::Equal => Self::zero(),
            Ordering::Greater => Self {
                negative: self.negative,
                digits: subtract_unsigned_decimal(&self.digits, &value_digits),
            },
            Ordering::Less => Self {
                negative: value_negative,
                digits: subtract_unsigned_decimal(&value_digits, &self.digits),
            },
        }
    }
}

impl Ord for SignedDecimal {
    fn cmp(&self, other: &Self) -> Ordering {
        if self.negative != other.negative {
            return if self.negative {
                Ordering::Less
            } else {
                Ordering::Greater
            };
        }
        let magnitude = compare_unsigned_decimal(&self.digits, &other.digits);
        if self.negative {
            magnitude.reverse()
        } else {
            magnitude
        }
    }
}

impl PartialOrd for SignedDecimal {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn compare_unsigned_decimal(left: &str, right: &str) -> Ordering {
    left.len().cmp(&right.len()).then_with(|| left.cmp(right))
}

fn add_unsigned_decimal(left: &str, right: &str) -> String {
    let mut carry = 0_u8;
    let mut output = Vec::with_capacity(left.len().max(right.len()) + 1);
    let mut left = left.bytes().rev();
    let mut right = right.bytes().rev();
    loop {
        let left_digit = left.next().map(|digit| digit - b'0');
        let right_digit = right.next().map(|digit| digit - b'0');
        if left_digit.is_none() && right_digit.is_none() && carry == 0 {
            break;
        }
        let sum = left_digit.unwrap_or(0) + right_digit.unwrap_or(0) + carry;
        output.push(b'0' + (sum % 10));
        carry = sum / 10;
    }
    output.reverse();
    String::from_utf8(output).unwrap_or_else(|_| String::from("0"))
}

fn subtract_unsigned_decimal(left: &str, right: &str) -> String {
    let mut borrow = 0_i8;
    let mut output = Vec::with_capacity(left.len());
    let mut right = right.bytes().rev();
    for left_digit in left.bytes().rev() {
        let mut difference = i8::try_from(left_digit - b'0').unwrap_or(0)
            - borrow
            - i8::try_from(right.next().unwrap_or(b'0') - b'0').unwrap_or(0);
        if difference < 0 {
            difference += 10;
            borrow = 1;
        } else {
            borrow = 0;
        }
        output.push(b'0' + u8::try_from(difference).unwrap_or(0));
    }
    while output.len() > 1 && output.last() == Some(&b'0') {
        output.pop();
    }
    output.reverse();
    String::from_utf8(output).unwrap_or_else(|_| String::from("0"))
}

fn datatype_base(datatype: &str) -> &str {
    let generic_idx = datatype.find('<');
    let separator_idx = datatype.find('[');
    let end_idx = [generic_idx, separator_idx]
        .into_iter()
        .flatten()
        .min()
        .unwrap_or(datatype.len());
    &datatype[..end_idx]
}

fn string_value(value: Option<&JsonValue>) -> Option<String> {
    match value {
        Some(JsonValue::String(inner)) => Some(inner.clone()),
        _ => None,
    }
}

fn has_invalid_index_segment(path: &EventPath) -> bool {
    path.segments.iter().any(|segment| {
        segment.segment_type == "index"
            && !matches!(segment.index, Some(JsonValue::Number(ref number)) if number.as_u64().is_some())
    })
}

fn decode_separator_chars(datatype: Option<&str>) -> Vec<char> {
    let Some(datatype) = datatype else {
        return Vec::new();
    };
    if datatype_base(datatype) != "sep" {
        return Vec::new();
    }
    let Some(inner) = datatype
        .trim()
        .strip_prefix("sep[")
        .and_then(|rest| rest.strip_suffix(']'))
    else {
        return Vec::new();
    };
    let Ok(values) = serde_json::from_str::<Vec<JsonValue>>(&format!("[{inner}]")) else {
        return Vec::new();
    };
    values
        .iter()
        .filter_map(JsonValue::as_str)
        .filter(|value| value.chars().count() == 1)
        .flat_map(str::chars)
        .collect()
}

fn format_canonical_path(path: &EventPath) -> String {
    format_path_segments(&path.segments)
}

fn format_path_segments(segments: &[PathSegmentInput]) -> String {
    let mut rendered = String::from("$");
    for segment in segments {
        match segment.segment_type.as_str() {
            "root" => {}
            "header" => rendered.push_str(".<\"aeon\">"),
            "member" => {
                let key = segment.key.as_deref().unwrap_or_default();
                if is_identifier(key) {
                    rendered.push('.');
                    rendered.push_str(key);
                } else {
                    rendered.push_str(".[\"");
                    rendered.push_str(&escape_quoted_key(key));
                    rendered.push_str("\"]");
                }
            }
            "index" => {
                rendered.push('[');
                match &segment.index {
                    Some(JsonValue::Number(number)) => rendered.push_str(&number.to_string()),
                    Some(JsonValue::String(value)) => rendered.push_str(value),
                    _ => rendered.push('?'),
                }
                rendered.push(']');
            }
            "attribute" => {
                let key = segment.key.as_deref().unwrap_or_default();
                rendered.push_str(".@");
                if is_identifier(key) {
                    rendered.push('.');
                    rendered.push_str(key);
                } else {
                    rendered.push_str(".[\"");
                    rendered.push_str(&escape_quoted_key(key));
                    rendered.push_str("\"]");
                }
            }
            _ => {}
        }
    }
    rendered
}

fn format_reference_target_path(segments: &[ReferencePathSegment]) -> String {
    let mut rendered = String::from("$");
    for segment in segments {
        match segment {
            ReferencePathSegment::Member(key) => {
                if is_identifier(key) {
                    rendered.push('.');
                    rendered.push_str(key);
                } else {
                    rendered.push_str(".[\"");
                    rendered.push_str(&escape_quoted_key(key));
                    rendered.push_str("\"]");
                }
            }
            ReferencePathSegment::Index(index) => {
                rendered.push('[');
                rendered.push_str(&index.to_string());
                rendered.push(']');
            }
            ReferencePathSegment::Attribute { segment_type, key } if segment_type == "attr" => {
                if is_identifier(key) {
                    rendered.push_str(".@.");
                    rendered.push_str(key);
                } else {
                    rendered.push_str(".@.[\"");
                    rendered.push_str(&escape_quoted_key(key));
                    rendered.push_str("\"]");
                }
            }
            _ => {}
        }
    }
    rendered
}

fn format_attribute_path(owner_path: &str, key: &str) -> String {
    if is_identifier(key) {
        format!("{owner_path}.@.{key}")
    } else {
        format!("{owner_path}.@.[\"{}\"]", escape_quoted_key(key))
    }
}

fn is_identifier(key: &str) -> bool {
    let mut chars = key.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first == '_' || first.is_ascii_alphabetic())
        && chars.all(|ch| ch == '_' || ch.is_ascii_alphanumeric())
}

fn escape_quoted_key(key: &str) -> String {
    let quoted = serde_json::to_string(key).expect("string JSON encoding");
    quoted[1..quoted.len() - 1].to_owned()
}

impl EventValue {
    fn constraint_raw(&self) -> String {
        if self.value_type == "NumberLiteral" && self.raw.as_deref().is_none_or(str::is_empty) {
            return self
                .value
                .as_ref()
                .and_then(JsonValue::as_str)
                .unwrap_or_default()
                .to_owned();
        }
        self.raw.clone().unwrap_or_default()
    }
}

impl AesEvent {
    fn span_pair(&self) -> Option<[usize; 2]> {
        self.span.as_ref().map(SpanInput::pair)
    }
}

impl SpanInput {
    fn pair(&self) -> [usize; 2] {
        match self {
            Self::Pair(pair) => *pair,
            Self::Object { start, end } => [start.offset, end.offset],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    thread_local! {
        pub(super) static ATTRIBUTE_VISITS: Cell<usize> = const { Cell::new(0) };
    }

    #[test]
    fn successful_alternatives_check_each_attribute_once() {
        for depth in [4, 8] {
            let mut attributes = json!({});
            let mut constraints = json!({});
            for _ in 0..depth {
                attributes = json!({"a":{"annotations":attributes,"value":{"type":"NumberLiteral","raw":"1"}}});
                constraints = json!({"any_of":[{"attributes":{"a":constraints}}]});
            }
            let envelope = serde_json::from_value(json!({
                "aes":[{"key":"n","path":{"segments":[{"type":"root"},{"type":"member","key":"n"}]},
                    "value":{"type":"NumberLiteral","raw":"1"}, "annotations":attributes}],
                "schema":{"rules":[{"path":"$.n","constraints":constraints}],
                    "resource_policy":{"max_any_of_cases":1,"max_schema_depth":24}}
            }))
            .expect("envelope");
            ATTRIBUTE_VISITS.set(0);
            assert!(validate(&envelope).ok);
            assert_eq!(ATTRIBUTE_VISITS.get(), depth);
        }
    }

    #[test]
    fn repeated_default_probes_check_each_attribute_once() {
        let shared = json!({"attributes":{"a":{}},"any_of":[{"attributes":{"a":{}}}]});
        let failed = json!({"attributes":{"a":{},"z":{"required":true}}});
        let retries = json!({"any_of":[failed,failed,failed,{"attributes":{"a":{}}}]});
        for (rule, width) in [(shared, 1), (retries, 4)] {
            let schema = serde_json::from_value(json!({
                "rules":[], "datatype_rules":{"number":rule},
                "resource_policy":{"max_any_of_cases":width,"max_schema_depth":3}
            }))
            .expect("schema");
            for depth in [4, 8, 10] {
                let source = format!(
                    "n{}{}:number=1",
                    "@{a".repeat(depth),
                    ":number=1}".repeat(depth)
                );
                ATTRIBUTE_VISITS.set(0);
                let result = validate_document(
                    &source,
                    &schema,
                    aeon_core::CompileOptions {
                        max_attribute_depth: 16,
                        ..Default::default()
                    },
                    &Default::default(),
                )
                .expect("document");
                assert!(result.ok, "{result:?}");
                assert_eq!(ATTRIBUTE_VISITS.get(), depth);
            }
        }
    }

    #[test]
    fn cached_probes_preserve_branch_specific_diagnostics_and_coverage() {
        let inherited = json!({"attributes":{"a":{}}});
        let override_rule = json!({"attributes":{"a":{"integral":false}}});
        for (rule, expected_errors) in [
            (json!({"any_of":[inherited, inherited, override_rule]}), 0),
            (
                json!({"any_of":[inherited, inherited, {}], "attributes":{"a":{}}}),
                1,
            ),
            (
                json!({"any_of":[{"attributes":{"a":{"integral":false},"z":{"required":true}}},{}]}),
                1,
            ),
        ] {
            let schema = serde_json::from_value(json!({
                "rules":[{"path":"$.n", "constraints":rule}],
                "datatype_rules":{"number":{"integral":true}}
            }))
            .expect("schema");
            let result = validate_document(
                "n@{a:number=1.5}=0",
                &schema,
                Default::default(),
                &Default::default(),
            )
            .expect("document");
            assert_eq!(result.errors.len(), expected_errors, "{rule} {result:?}");
            for error in result.errors {
                assert_eq!(error.code, "numeric_form_violation");
                assert_eq!(error.path.as_deref(), Some("$.n.@.a"));
            }
        }
    }

    #[test]
    fn unresolved_references_do_not_disturb_later_rule_order() {
        let mut aes = Vec::new();
        let mut rules = Vec::new();
        for i in 0..32 {
            let key = format!("a{i}");
            let value = if i % 8 == 0 {
                json!({"type":"StringLiteral","value":"text"})
            } else {
                json!({"type":"CloneReference","path":["absent"]})
            };
            aes.push(json!({"key":key,"path":{"segments":[{"type":"root"},{"type":"member","key":key}]},"value":value}));
            rules.push(json!({"path":format!("$.{key}"),"constraints":{"resolve_reference_form":true,"kind":"NumberLiteral"}}));
        }
        let result = validate(
            &serde_json::from_value(json!({"aes":aes,"schema":{"rules":rules}})).expect("envelope"),
        );
        assert_eq!(
            result
                .errors
                .iter()
                .filter_map(|e| e.path.as_deref())
                .collect::<Vec<_>>(),
            ["$.a0", "$.a8", "$.a16", "$.a24"]
        );
    }

    #[test]
    fn cts_json_payload_does_not_round_fractional_counts() {
        let source = r#"{"aes":[],"options":{"mode":"v1"},"schema":{"rules":[{"selector":"$.contacts.*","constraints":{"find_at_least":BOUND}}]}}"#;
        for bound in ["1e-400", "1.00000000000000000001"] {
            let output =
                validate_cts_payload(&source.replace("BOUND", bound)).expect("validation result");
            let result: JsonValue = serde_json::from_str(&output).expect("result JSON");
            assert_eq!(result["ok"], false);
            assert_eq!(result["errors"][0]["code"], "invalid_schema_policy");
            assert_eq!(result["errors"][0]["path"], "$.contacts.*");
        }
    }

    #[test]
    fn symbolic_literals_are_string_like_for_form_constraints() {
        assert!(is_string_like_value_type("SymbolicLiteral"));
        assert!(is_string_like_literal("SymbolicLiteral"));
    }
    use serde_json::json;

    #[test]
    fn empty_envelope_is_ok() {
        let envelope = ValidationEnvelope {
            aes: Vec::new(),
            schema: Some(Schema {
                rules: Vec::new(),
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };
        let result = validate(&envelope);
        assert!(result.ok);
        assert!(result.errors.is_empty());
    }

    #[test]
    fn explicit_body_plane_is_not_exempted_by_an_aeon_prefixed_key() {
        let payload = r#"{
          "aes": [
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "aeon:mode" } ] },
              "key": "aeon:mode",
              "sourcePlane": "body",
              "value": { "type": "NumberLiteral", "raw": "1", "value": 1 }
            }
          ],
          "schema": { "world": "closed", "rules": [] },
          "options": {}
        }"#;
        let parsed = validate_cts_payload(payload).expect("payload should validate");
        let envelope: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
        assert!(!envelope.ok);
        assert!(envelope.errors.iter().any(|error| {
            error.path.as_deref() == Some("$.[\"aeon:mode\"]") && error.code == "unexpected_binding"
        }));
    }

    #[test]
    fn cts_payload_adapter_round_trips() {
        let payload = r#"{"aes":[],"schema":{"rules":[]},"options":{}}"#;
        let parsed = validate_cts_payload(payload).expect("payload should validate");
        let envelope: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
        assert!(envelope.ok);
    }

    #[test]
    fn datatype_constraint_requires_exact_label() {
        let payload = r#"{
          "aes": [
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "id" } ] },
              "key": "id",
              "datatype": "user-id",
              "value": { "type": "StringLiteral", "raw": "\"U-1\"", "value": "U-1" },
              "span": [0, 1]
            }
          ],
          "schema": {
            "rules": [
              { "path": "$.id", "constraints": { "datatype": "product-id" } }
            ]
          },
          "options": {}
        }"#;
        let parsed = validate_cts_payload(payload).expect("payload should validate");
        let envelope: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
        assert!(!envelope.ok);
        assert!(envelope.errors.iter().any(|error| {
            error.path.as_deref() == Some("$.id") && error.code == "datatype_mismatch"
        }));
    }

    #[test]
    fn validates_temporal_field_constraints_without_zero_filling() {
        let payload = r#"{
          "aes": [
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "ordinary" } ] },
              "key": "ordinary",
              "datatype": "datetime",
              "value": { "type": "DateTimeLiteral", "raw": "2027-01-31T23:59:59Z", "value": "2027-01-31T23:59:59Z" }
            },
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "leap" } ] },
              "key": "leap",
              "datatype": "datetime",
              "value": { "type": "DateTimeLiteral", "raw": "2016-12-31T23:59:60Z", "value": "2016-12-31T23:59:60Z" }
            },
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "reduced" } ] },
              "key": "reduced",
              "datatype": "datetime",
              "value": { "type": "DateTimeLiteral", "raw": "2027-01-31T23:59Z", "value": "2027-01-31T23:59Z" }
            }
          ],
          "schema": {
            "datatype_rules": {
              "datetime": {
                "temporal_max_second": 59,
                "temporal_min_year": 1,
                "temporal_max_year": 9999
              }
            },
            "rules": []
          },
          "options": {}
        }"#;
        let parsed = validate_cts_payload(payload).expect("payload should validate");
        let envelope: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
        assert!(!envelope.ok);
        assert_eq!(envelope.errors.len(), 1);
        assert_eq!(envelope.errors[0].path.as_deref(), Some("$.leap"));
        assert_eq!(
            envelope.errors[0].code,
            "temporal_field_constraint_mismatch"
        );
    }

    #[test]
    fn rejects_invalid_and_inapplicable_temporal_constraints() {
        for constraints in [
            json!({"temporal_max_second": 61}),
            json!({"temporal_max_second": 59.5}),
            json!({"temporal_max_fraction_digits": -1}),
            json!({"temporal_max_fraction_digits": 9.5}),
            json!({"temporal_min_year": 0}),
            json!({"temporal_max_year": 10_000}),
            json!({"temporal_min_year": 2027, "temporal_max_year": 2026}),
        ] {
            let envelope = ValidationEnvelope {
                aes: Vec::new(),
                schema: Some(Schema {
                    rules: vec![SchemaRule {
                        path: Some(String::from("$.value")),
                        selector: None,
                        constraints,
                    }],
                    datatype_rules: BTreeMap::new(),
                    datatype_allowlist: Vec::new(),
                    world: String::from("open"),
                    reference_policy: None,
                    resource_policy: None,
                }),
                options: ValidationOptions::default(),
            };
            assert_eq!(validate(&envelope).errors[0].code, "unknown_constraint_key");
        }

        let payload = r#"{
          "aes": [{
            "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "value" } ] },
            "key": "value",
            "value": { "type": "StringLiteral", "raw": "\"not temporal\"", "value": "not temporal" }
          }],
          "schema": { "rules": [{ "path": "$.value", "constraints": { "temporal_max_second": 59 } }] },
          "options": {}
        }"#;
        let parsed = validate_cts_payload(payload).expect("payload should validate");
        let envelope: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
        assert_eq!(envelope.errors[0].code, "constraint_inapplicable");
    }

    #[test]
    fn schema_wide_temporal_precision_applies_to_untyped_literals() {
        let payload = r#"{
          "aes": [
            { "path": { "segments": [{"type":"root"},{"type":"member","key":"allowed"}] }, "key": "allowed", "value": {"type":"TimeLiteral","raw":"23:55:59.999999999","value":"23:55:59.999999999"} },
            { "path": { "segments": [{"type":"root"},{"type":"member","key":"too_precise"}] }, "key": "too_precise", "value": {"type":"TimeLiteral","raw":"23:55:59.1234567890","value":"23:55:59.1234567890"} },
            { "path": { "segments": [{"type":"root"},{"type":"member","key":"leap"}] }, "key": "leap", "value": {"type":"TimeLiteral","raw":"23:55:60.5","value":"23:55:60.5"} },
            { "path": { "segments": [{"type":"root"},{"type":"member","key":"reduced"}] }, "key": "reduced", "value": {"type":"TimeLiteral","raw":"23:55","value":"23:55"} }
          ],
          "schema": { "rules": [{
            "selector": "$.**%timeLiteral",
            "constraints": {"temporal_max_second":59,"temporal_max_fraction_digits":9}
          }] },
          "options": {}
        }"#;
        let parsed = validate_cts_payload(payload).expect("payload should validate");
        let envelope: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
        assert_eq!(envelope.errors.len(), 2);
        assert_eq!(envelope.errors[0].path.as_deref(), Some("$.too_precise"));
        assert_eq!(envelope.errors[1].path.as_deref(), Some("$.leap"));
        assert!(
            envelope
                .errors
                .iter()
                .all(|error| error.code == "temporal_field_constraint_mismatch")
        );
    }

    #[test]
    fn gp_temporal_context_policy_rejects_mixed_timescale_anchors() {
        let payload = r#"{
          "aes": [
            { "path": { "segments": [{"type":"root"},{"type":"member","key":"z"}] }, "key":"z", "value": {"type":"WTCDateTimeLiteral","raw":"2026-01-01T09:10:10Z&TAI","value":"2026-01-01T09:10:10Z&TAI"} },
            { "path": { "segments": [{"type":"root"},{"type":"member","key":"offset"}] }, "key":"offset", "value": {"type":"WTCDateTimeLiteral","raw":"2026-01-01T09:10:10+01:00&GPS","value":"2026-01-01T09:10:10+01:00&GPS"} },
            { "path": { "segments": [{"type":"root"},{"type":"member","key":"unknown"}] }, "key":"unknown", "value": {"type":"WTCDateTimeLiteral","raw":"2026-01-01T09:10:10-00:00&TAI","value":"2026-01-01T09:10:10-00:00&TAI"} },
            { "path": { "segments": [{"type":"root"},{"type":"member","key":"civil"}] }, "key":"civil", "value": {"type":"WTCDateTimeLiteral","raw":"2026-01-01T09:10:10&TAI","value":"2026-01-01T09:10:10&TAI"} },
            { "path": { "segments": [{"type":"root"},{"type":"member","key":"utc"}] }, "key":"utc", "value": {"type":"WTCDateTimeLiteral","raw":"2026-01-01T09:10:10Z&UTC","value":"2026-01-01T09:10:10Z&UTC"} }
          ],
          "schema": { "rules": [
            {"path":"$.z","constraints":{"temporal_context_policy":"aeon.gp.temporal.v1"}},
            {"path":"$.offset","constraints":{"temporal_context_policy":"aeon.gp.temporal.v1"}},
            {"path":"$.unknown","constraints":{"temporal_context_policy":"aeon.gp.temporal.v1"}},
            {"path":"$.civil","constraints":{"temporal_context_policy":"aeon.gp.temporal.v1"}},
            {"path":"$.utc","constraints":{"temporal_context_policy":"aeon.gp.temporal.v1"}}
          ] },
          "options": {}
        }"#;
        let parsed = validate_cts_payload(payload).expect("payload should validate");
        let envelope: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
        assert_eq!(
            envelope
                .errors
                .iter()
                .map(|error| (error.path.as_deref(), error.code.as_str()))
                .collect::<Vec<_>>(),
            vec![
                (Some("$.z"), "temporal_context_conflict"),
                (Some("$.offset"), "temporal_context_conflict")
            ]
        );

        let invalid = ValidationEnvelope {
            aes: Vec::new(),
            schema: Some(Schema {
                rules: vec![SchemaRule {
                    path: Some(String::from("$.when")),
                    selector: None,
                    constraints: json!({"temporal_context_policy": "document-selected"}),
                }],
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };
        assert_eq!(validate(&invalid).errors[0].code, "unknown_constraint_key");
    }

    #[test]
    fn validates_radix_constraint_for_radix_literals() {
        let payload = r#"{
          "aes": [
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "bits" } ] },
              "key": "bits",
              "value": { "type": "RadixLiteral", "raw": "%1050", "value": "1050" },
              "span": [28, 33]
            }
          ],
          "schema": {
            "rules": [
              {
                "path": "$.bits",
                "constraints": { "kind": "RadixLiteral", "radix": 2 }
              }
            ]
          },
          "options": {}
        }"#;
        let parsed = validate_cts_payload(payload).expect("payload should validate");
        let envelope: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
        assert!(!envelope.ok);
        assert!(envelope.errors.iter().any(|error| {
            error.path.as_deref() == Some("$.bits") && error.code == "numeric_form_violation"
        }));
    }

    #[test]
    fn datatype_helpers_decode_clarifier_lists() {
        assert_eq!(declared_radix_from_datatype(Some("decimal")), Some(10));
        assert_eq!(declared_radix_from_datatype(Some("radix[12]")), Some(12));
        assert_eq!(declared_radix_from_datatype(Some("radix[65]")), None);
        assert_eq!(declared_radix_from_datatype(Some("radix12")), Some(12));
        assert_eq!(declared_radix_from_datatype(Some("radix65")), None);
        assert_eq!(
            decode_separator_chars(Some("sep[\"|\", \".\"]")),
            vec!['|', '.']
        );
        assert_eq!(
            decode_separator_chars(Some("custom[\"|\"]")),
            Vec::<char>::new()
        );
    }

    #[test]
    fn datatype_rule_pattern_applies_to_separator_literals() {
        let payload = r#"{
          "aes": [
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "ip" } ] },
              "key": "ip",
              "datatype": "kadot",
              "value": { "type": "SeparatorLiteral", "raw": "^198.0.126.255", "value": "198.0.126.255" },
              "span": [0, 14]
            },
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "dimensions" } ] },
              "key": "dimensions",
              "datatype": "kadot",
              "value": { "type": "SeparatorLiteral", "raw": "^300x250", "value": "300x250" },
              "span": [15, 23]
            }
          ],
          "schema": {
            "rules": [
              { "path": "$.ip", "constraints": {} },
              { "path": "$.dimensions", "constraints": {} }
            ],
            "datatype_rules": {
              "kadot": {
                "kind": "SeparatorLiteral",
                "pattern": "^[0-9.]+$"
              }
            }
          },
          "options": {}
        }"#;
        let parsed = validate_cts_payload(payload).expect("payload should validate");
        let envelope: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
        assert!(!envelope.ok);
        assert!(
            !envelope
                .errors
                .iter()
                .any(|error| error.path.as_deref() == Some("$.ip"))
        );
        assert!(envelope.errors.iter().any(|error| {
            error.path.as_deref() == Some("$.dimensions") && error.code == "pattern_mismatch"
        }));
    }

    #[test]
    fn validates_multiple_null_values() {
        let payload = r#"{
          "aes": [
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "reason" } ] },
              "key": "reason",
              "value": { "type": "NullLiteral", "raw": "!notApplicable", "value": "notApplicable" },
              "span": [0, 14]
            }
          ],
          "schema": {
            "rules": [
              {
                "path": "$.reason",
                "constraints": { "kind": "StringLiteral", "nullable": true, "null_values": ["none", "notApplicable"] }
              }
            ]
          },
          "options": {}
        }"#;
        let parsed = validate_cts_payload(payload).expect("payload should validate");
        let envelope: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
        assert!(envelope.ok);
    }

    #[test]
    fn constraint_families_preserve_rule_and_match_order() {
        let mut input = json!({
            "aes": [
                {"path":{"segments":[{"type":"root"},{"type":"member","key":"area"}]},"key":"area","value":{"type":"StringLiteral","value":"y","raw":"\"y\""}},
                {"path":{"segments":[{"type":"root"},{"type":"member","key":"zone"}]},"key":"zone","value":{"type":"StringLiteral","value":"x","raw":"\"x\""}}
            ],
            "schema":{"rules":[
                {"path":"$.zone","constraints":{"pattern":"^[A-Z]+$","min_length":3}},
                {"path":"$.area","constraints":{"min_length":3,"pattern":"^[A-Z]+$"}},
                {"selector":"$.*","constraints":{"find_at_least":1,"kind":"NumberLiteral"}}
            ]},
            "options":{}
        });
        for paths in [vec!["$.zone", "$.area"], vec!["$.area"]] {
            let parsed = validate_cts_payload(&input.to_string()).expect("valid CTS payload");
            let result: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
            let mut expected = vec![("kind_mismatch", "$.area"), ("kind_mismatch", "$.zone")];
            for code in ["string_length_violation", "pattern_mismatch"] {
                expected.extend(paths.iter().map(|path| (code, *path)));
            }
            assert_eq!(
                result
                    .errors
                    .iter()
                    .map(|d| (d.code.as_str(), d.path.as_deref().expect("path")))
                    .collect::<Vec<_>>(),
                expected
            );
            input["schema"]["rules"]
                .as_array_mut()
                .expect("rules")
                .remove(0);
        }
    }

    #[test]
    fn overlapping_rules_share_phase_order() {
        let input = json!({
            "aes": [
                {"path":{"segments":[{"type":"root"},{"type":"member","key":"a"}]},"key":"a","value":{"type":"StringLiteral","value":"x","raw":"\"x\""}},
                {"path":{"segments":[{"type":"root"},{"type":"member","key":"b"}]},"key":"b","value":{"type":"StringLiteral","value":"y","raw":"\"y\""}}
            ],
            "schema":{"world":"closed","rules":[
                {"path":"$.a","constraints":{"min_length":3}},
                {"selector":"$.a","constraints":{"find_at_least":1,"kind":"NumberLiteral"}}
            ]},
            "options":{}
        });
        let parsed = validate_cts_payload(&input.to_string()).expect("valid CTS payload");
        let result: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
        let codes: Vec<_> = result.errors.iter().map(|d| d.code.as_str()).collect();
        assert_eq!(
            codes,
            [
                "kind_mismatch",
                "string_length_violation",
                "unexpected_binding"
            ]
        );
    }

    #[test]
    fn required_children_charge_the_first_sibling_before_the_budget_expires() {
        let payload = r#"{
          "aes": [
            {"path":{"segments":[{"type":"root"},{"type":"member","key":"profile"}]},"key":"profile","value":{"type":"ObjectNode","bindings":[]}},
            {"path":{"segments":[{"type":"root"},{"type":"member","key":"a"}]},"key":"a","value":{"type":"ObjectNode","bindings":[]}}
          ],
          "schema":{"rules":[{"selector":"$.*.contact","constraints":{"required":true}}],
                    "resource_policy":{"max_selector_expansions":1}},
          "options":{}
        }"#;
        let result: ResultEnvelope =
            serde_json::from_str(&validate_cts_payload(payload).expect("valid CTS payload"))
                .expect("result JSON");
        let errors: Vec<_> = result
            .errors
            .iter()
            .map(|d| (d.code.as_str(), d.path.as_deref()))
            .collect();
        assert_eq!(
            errors,
            [
                ("missing_required_field", Some("$.profile.contact")),
                ("invalid_schema_policy", Some("$.*.contact")),
            ]
        );
    }

    #[test]
    fn sansa_selector_rules_apply_to_indexed_children_without_requiring_placeholder() {
        let payload = r#"{
          "aes": [
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "contact" }, { "type": "member", "key": "measurements" } ] },
              "key": "measurements",
              "value": { "type": "ListNode", "elements": [] },
              "span": [1, 8]
            },
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "contact" }, { "type": "member", "key": "measurements" }, { "type": "index", "index": 0 } ] },
              "key": "0",
              "value": { "type": "NumberLiteral", "raw": "3", "value": "3" },
              "span": [2, 3]
            }
          ],
          "schema": {
            "rules": [
              {
                "selector": "$.contact.measurements.*",
                "constraints": { "find_at_least": 1, "kind": "NumberLiteral" }
              }
            ]
          },
          "options": {}
        }"#;
        let parsed = validate_cts_payload(payload).expect("payload should validate");
        let envelope: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
        assert!(envelope.ok);
        assert!(envelope.errors.is_empty());

        let failing_payload = payload.replace(
            "\"constraints\": { \"find_at_least\": 1, \"kind\": \"NumberLiteral\" }",
            "\"constraints\": { \"find_at_least\": 1, \"kind\": \"StringLiteral\" }",
        );
        let failing_parsed =
            validate_cts_payload(&failing_payload).expect("failing payload should validate");
        let failing: ResultEnvelope =
            serde_json::from_str(&failing_parsed).expect("failing result JSON");
        assert!(failing.errors.iter().any(|error| {
            error.code == "kind_mismatch"
                && error.path.as_deref() == Some("$.contact.measurements[0]")
        }));
        assert!(!failing.errors.iter().any(|error| {
            error.code == "selector_cardinality_mismatch"
                && error.path.as_deref() == Some("$.contact.measurements.*")
        }));
    }

    #[test]
    fn legacy_bracket_wildcard_is_rejected_as_rule_address() {
        let payload = r#"{
          "aes": [
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "contact" }, { "type": "member", "key": "measurements" } ] },
              "key": "measurements",
              "value": { "type": "ListNode", "elements": [] },
              "span": [1, 8]
            }
          ],
          "schema": {
            "rules": [
              {
                "path": "$.contact.measurements[*]",
                "constraints": { "required": true, "kind": "NumberLiteral" }
              }
            ]
          },
          "options": {}
        }"#;
        let parsed = validate_cts_payload(payload).expect("payload should validate");
        let envelope: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
        assert!(!envelope.ok);
        assert!(
            envelope
                .errors
                .iter()
                .any(|error| error.code == "invalid_schema_policy")
        );
    }

    #[test]
    fn schema_expresses_generic_container_content_claims() {
        let payload = r#"{
          "aes": [
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "numbers" } ] },
              "key": "numbers",
              "datatype": "list<number>",
              "value": { "type": "ListNode", "elements": [] },
              "span": [1, 2]
            },
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "numbers" }, { "type": "index", "index": 0 } ] },
              "key": "0",
              "datatype": "string",
              "value": { "type": "StringLiteral", "raw": "\"bad\"", "value": "bad" },
              "span": [2, 3]
            },
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "point" } ] },
              "key": "point",
              "datatype": "tuple<number>",
              "value": { "type": "TupleLiteral", "elements": [] },
              "span": [4, 5]
            },
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "point" }, { "type": "index", "index": 1 } ] },
              "key": "1",
              "datatype": "string",
              "value": { "type": "StringLiteral", "raw": "\"bad\"", "value": "bad" },
              "span": [5, 6]
            },
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "scores" } ] },
              "key": "scores",
              "datatype": "object<number>",
              "value": { "type": "ObjectNode", "bindings": [] },
              "span": [7, 8]
            },
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "scores" }, { "type": "member", "key": "bob" } ] },
              "key": "bob",
              "datatype": "string",
              "value": { "type": "StringLiteral", "raw": "\"bad\"", "value": "bad" },
              "span": [8, 9]
            },
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "group" } ] },
              "key": "group",
              "datatype": "node",
              "value": { "type": "NodeLiteral", "tag": "group", "datatype": "node<node>", "children": [] },
              "span": [10, 11]
            },
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "group" }, { "type": "index", "index": 1 } ] },
              "key": "1",
              "value": { "type": "StringLiteral", "raw": "\"bad\"", "value": "bad" },
              "span": [11, 12]
            }
          ],
          "schema": {
            "rules": [
              { "path": "$.numbers", "constraints": { "kind": "ListNode", "datatype": "list<number>" } },
              { "selector": "$.numbers.*", "constraints": { "kind": "NumberLiteral" } },
              { "path": "$.point", "constraints": { "kind": "TupleLiteral", "datatype": "tuple<number>" } },
              { "selector": "$.point.*", "constraints": { "kind": "NumberLiteral" } },
              { "path": "$.scores", "constraints": { "kind": "ObjectNode", "datatype": "object<number>" } },
              { "selector": "$.scores.*", "constraints": { "kind": "NumberLiteral" } },
              { "path": "$.group", "constraints": { "kind": "NodeLiteral" } },
              { "selector": "$.group.*", "constraints": { "kind": "NodeLiteral" } }
            ]
          },
          "options": {}
        }"#;
        let parsed = validate_cts_payload(payload).expect("payload should validate");
        let envelope: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
        assert!(!envelope.ok);
        for (path, code) in [
            ("$.numbers[0]", "kind_mismatch"),
            ("$.point[1]", "tuple_element_kind_mismatch"),
            ("$.scores.bob", "kind_mismatch"),
            ("$.group[1]", "kind_mismatch"),
        ] {
            assert!(
                envelope
                    .errors
                    .iter()
                    .any(|error| { error.code == code && error.path.as_deref() == Some(path) })
            );
        }
    }

    #[test]
    fn schema_reference_policy_forbids_reference_bindings() {
        let envelope = ValidationEnvelope {
            aes: vec![AesEvent {
                path: EventPath {
                    segments: vec![
                        PathSegmentInput {
                            segment_type: String::from("root"),
                            key: None,
                            index: None,
                        },
                        PathSegmentInput {
                            segment_type: String::from("member"),
                            key: Some(String::from("a")),
                            index: None,
                        },
                    ],
                },
                key: String::from("a"),
                source_plane: None,
                structural_id: None,
                datatype: None,
                annotations: BTreeMap::new(),
                value: EventValue {
                    structural_id: None,
                    value_type: String::from("CloneReference"),
                    raw: None,
                    value: None,
                    path: None,
                    elements: Vec::new(),
                    bindings: Vec::new(),
                },
                span: Some(SpanInput::Pair([0, 1])),
            }],
            schema: Some(Schema {
                rules: Vec::new(),
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: Some(String::from("forbid")),
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };

        let result = validate(&envelope);
        assert!(!result.ok);
        assert_eq!(result.errors[0].code, "reference_forbidden");
    }

    #[test]
    fn rule_reference_kind_requires_matching_reference_type() {
        let envelope = ValidationEnvelope {
            aes: vec![AesEvent {
                path: EventPath {
                    segments: vec![
                        PathSegmentInput {
                            segment_type: String::from("root"),
                            key: None,
                            index: None,
                        },
                        PathSegmentInput {
                            segment_type: String::from("member"),
                            key: Some(String::from("a")),
                            index: None,
                        },
                    ],
                },
                key: String::from("a"),
                source_plane: None,
                structural_id: None,
                datatype: None,
                annotations: BTreeMap::new(),
                value: EventValue {
                    structural_id: None,
                    value_type: String::from("PointerReference"),
                    raw: None,
                    value: None,
                    path: None,
                    elements: Vec::new(),
                    bindings: Vec::new(),
                },
                span: Some(SpanInput::Pair([0, 1])),
            }],
            schema: Some(Schema {
                rules: vec![SchemaRule {
                    path: Some(String::from("$.a")),
                    selector: None,
                    constraints: json!({
                        "reference": "require",
                        "reference_kind": "clone"
                    }),
                }],
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };

        let result = validate(&envelope);
        assert!(!result.ok);
        assert_eq!(result.errors[0].code, "reference_kind_mismatch");
    }

    #[test]
    fn invalid_reference_constraints_fail_schema_validation() {
        let envelope = ValidationEnvelope {
            aes: Vec::new(),
            schema: Some(Schema {
                rules: vec![SchemaRule {
                    path: Some(String::from("$.a")),
                    selector: None,
                    constraints: json!({
                        "reference_kind": "clone"
                    }),
                }],
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };

        let result = validate(&envelope);
        assert!(!result.ok);
        assert_eq!(result.errors[0].code, "invalid_reference_constraint");
    }

    #[test]
    fn non_portable_pattern_fails_schema_validation() {
        let envelope = ValidationEnvelope {
            aes: Vec::new(),
            schema: Some(Schema {
                rules: vec![SchemaRule {
                    path: Some(String::from("$.a")),
                    selector: None,
                    constraints: json!({ "pattern": "(?=test)test" }),
                }],
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };

        let result = validate(&envelope);
        assert!(!result.ok);
        assert_eq!(result.errors[0].code, "unknown_constraint_key");
    }

    #[test]
    fn non_portable_reference_target_pattern_fails_schema_validation() {
        let envelope = ValidationEnvelope {
            aes: Vec::new(),
            schema: Some(Schema {
                rules: vec![SchemaRule {
                    path: Some(String::from("$.a")),
                    selector: None,
                    constraints: json!({ "reference_target_pattern": "^(a)\\1$" }),
                }],
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };

        let result = validate(&envelope);
        assert!(!result.ok);
        assert_eq!(result.errors[0].code, "invalid_reference_constraint");
    }

    #[test]
    fn reference_target_pattern_matches_canonicalized_target() {
        let envelope = ValidationEnvelope {
            aes: vec![AesEvent {
                path: EventPath {
                    segments: vec![
                        PathSegmentInput {
                            segment_type: String::from("root"),
                            key: None,
                            index: None,
                        },
                        PathSegmentInput {
                            segment_type: String::from("member"),
                            key: Some(String::from("postcode")),
                            index: None,
                        },
                    ],
                },
                key: String::from("postcode"),
                source_plane: None,
                structural_id: None,
                datatype: None,
                annotations: BTreeMap::new(),
                value: EventValue {
                    structural_id: None,
                    value_type: String::from("CloneReference"),
                    raw: None,
                    value: None,
                    path: Some(vec![
                        ReferencePathSegment::Member(String::from("safe keys")),
                        ReferencePathSegment::Member(String::from("postcode")),
                    ]),
                    elements: Vec::new(),
                    bindings: Vec::new(),
                },
                span: Some(SpanInput::Pair([0, 12])),
            }],
            schema: Some(Schema {
                rules: vec![SchemaRule {
                    path: Some(String::from("$.postcode")),
                    selector: None,
                    constraints: json!({ "reference_target_pattern": "^\\$\\.\\[\"safe keys\"\\]\\.postcode$" }),
                }],
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };

        let result = validate(&envelope);
        assert!(result.ok);
    }

    #[test]
    fn resolve_reference_form_checks_terminal_literal() {
        let envelope = ValidationEnvelope {
            aes: vec![
                AesEvent {
                    path: EventPath {
                        segments: vec![
                            PathSegmentInput {
                                segment_type: String::from("root"),
                                key: None,
                                index: None,
                            },
                            PathSegmentInput {
                                segment_type: String::from("member"),
                                key: Some(String::from("source")),
                                index: None,
                            },
                        ],
                    },
                    key: String::from("source"),
                    source_plane: None,
                    structural_id: None,
                    datatype: None,
                    annotations: BTreeMap::new(),
                    value: EventValue {
                        structural_id: None,
                        value_type: String::from("NumberLiteral"),
                        raw: Some(String::from("2000")),
                        value: Some(JsonValue::String(String::from("2000"))),
                        path: None,
                        elements: Vec::new(),
                        bindings: Vec::new(),
                    },
                    span: Some(SpanInput::Pair([0, 4])),
                },
                AesEvent {
                    path: EventPath {
                        segments: vec![
                            PathSegmentInput {
                                segment_type: String::from("root"),
                                key: None,
                                index: None,
                            },
                            PathSegmentInput {
                                segment_type: String::from("member"),
                                key: Some(String::from("postcode")),
                                index: None,
                            },
                        ],
                    },
                    key: String::from("postcode"),
                    source_plane: None,
                    structural_id: None,
                    datatype: None,
                    annotations: BTreeMap::new(),
                    value: EventValue {
                        structural_id: None,
                        value_type: String::from("CloneReference"),
                        raw: None,
                        value: None,
                        path: Some(vec![ReferencePathSegment::Member(String::from("source"))]),
                        elements: Vec::new(),
                        bindings: Vec::new(),
                    },
                    span: Some(SpanInput::Pair([5, 13])),
                },
            ],
            schema: Some(Schema {
                rules: vec![SchemaRule {
                    path: Some(String::from("$.postcode")),
                    selector: None,
                    constraints: json!({ "kind": "NumberLiteral", "number_form": "integer", "min_value": "1000", "max_value": "9999", "resolve_reference_form": true }),
                }],
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };

        let result = validate(&envelope);
        assert!(result.ok);
    }

    #[test]
    fn resolve_reference_form_keeps_missing_targets_core_owned() {
        let envelope = ValidationEnvelope {
            aes: vec![AesEvent {
                path: EventPath {
                    segments: vec![
                        PathSegmentInput {
                            segment_type: String::from("root"),
                            key: None,
                            index: None,
                        },
                        PathSegmentInput {
                            segment_type: String::from("member"),
                            key: Some(String::from("postcode")),
                            index: None,
                        },
                    ],
                },
                key: String::from("postcode"),
                source_plane: None,
                structural_id: None,
                datatype: None,
                annotations: BTreeMap::new(),
                value: EventValue {
                    structural_id: None,
                    value_type: String::from("CloneReference"),
                    raw: None,
                    value: None,
                    path: Some(vec![ReferencePathSegment::Member(String::from("missing"))]),
                    elements: Vec::new(),
                    bindings: Vec::new(),
                },
                span: Some(SpanInput::Pair([0, 9])),
            }],
            schema: Some(Schema {
                rules: vec![SchemaRule {
                    path: Some(String::from("$.postcode")),
                    selector: None,
                    constraints: json!({ "kind": "NumberLiteral", "number_form": "integer", "min_value": "1000", "max_value": "9999", "resolve_reference_form": true }),
                }],
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };

        let result = validate(&envelope);
        assert!(result.ok);
    }

    #[test]
    fn accepts_indexed_node_child_paths() {
        let envelope = ValidationEnvelope {
            aes: vec![
                AesEvent {
                    path: EventPath {
                        segments: vec![
                            PathSegmentInput {
                                segment_type: String::from("root"),
                                key: None,
                                index: None,
                            },
                            PathSegmentInput {
                                segment_type: String::from("member"),
                                key: Some(String::from("page")),
                                index: None,
                            },
                        ],
                    },
                    key: String::from("page"),
                    source_plane: None,
                    structural_id: None,
                    datatype: None,
                    annotations: BTreeMap::new(),
                    value: EventValue {
                        structural_id: None,
                        value_type: String::from("NodeLiteral"),
                        raw: None,
                        value: None,
                        path: None,
                        elements: Vec::new(),
                        bindings: Vec::new(),
                    },
                    span: Some(SpanInput::Pair([0, 1])),
                },
                AesEvent {
                    path: EventPath {
                        segments: vec![
                            PathSegmentInput {
                                segment_type: String::from("root"),
                                key: None,
                                index: None,
                            },
                            PathSegmentInput {
                                segment_type: String::from("member"),
                                key: Some(String::from("page")),
                                index: None,
                            },
                            PathSegmentInput {
                                segment_type: String::from("index"),
                                key: None,
                                index: Some(JsonValue::from(0)),
                            },
                        ],
                    },
                    key: String::from("0"),
                    source_plane: None,
                    structural_id: None,
                    datatype: Some(String::from("int32")),
                    annotations: BTreeMap::new(),
                    value: EventValue {
                        structural_id: None,
                        value_type: String::from("NumberLiteral"),
                        raw: Some(String::from("3")),
                        value: Some(JsonValue::String(String::from("3"))),
                        path: None,
                        elements: Vec::new(),
                        bindings: Vec::new(),
                    },
                    span: Some(SpanInput::Pair([2, 3])),
                },
            ],
            schema: Some(Schema {
                rules: vec![
                    SchemaRule {
                        path: Some(String::from("$.page")),
                        selector: None,
                        constraints: json!({ "kind": "NodeLiteral" }),
                    },
                    SchemaRule {
                        path: Some(String::from("$.page[0]")),
                        selector: None,
                        constraints: json!({ "kind": "NumberLiteral" }),
                    },
                ],
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };

        let result = validate(&envelope);
        assert!(result.ok);
        assert!(result.errors.is_empty());
    }

    #[test]
    fn rejects_indexed_node_child_kind_mismatch() {
        let envelope = ValidationEnvelope {
            aes: vec![AesEvent {
                path: EventPath {
                    segments: vec![
                        PathSegmentInput {
                            segment_type: String::from("root"),
                            key: None,
                            index: None,
                        },
                        PathSegmentInput {
                            segment_type: String::from("member"),
                            key: Some(String::from("page")),
                            index: None,
                        },
                        PathSegmentInput {
                            segment_type: String::from("index"),
                            key: None,
                            index: Some(JsonValue::from(0)),
                        },
                    ],
                },
                key: String::from("0"),
                source_plane: None,
                structural_id: None,
                datatype: Some(String::from("int32")),
                annotations: BTreeMap::new(),
                value: EventValue {
                    structural_id: None,
                    value_type: String::from("NumberLiteral"),
                    raw: Some(String::from("3")),
                    value: Some(JsonValue::String(String::from("3"))),
                    path: None,
                    elements: Vec::new(),
                    bindings: Vec::new(),
                },
                span: Some(SpanInput::Pair([2, 3])),
            }],
            schema: Some(Schema {
                rules: vec![SchemaRule {
                    path: Some(String::from("$.page[0]")),
                    selector: None,
                    constraints: json!({ "kind": "StringLiteral" }),
                }],
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };

        let result = validate(&envelope);
        assert!(!result.ok);
        assert_eq!(result.errors[0].code, "kind_mismatch");
        assert_eq!(result.errors[0].path, Some(String::from("$.page[0]")));
    }

    #[test]
    fn requires_attribute_entries_when_declared_in_schema() {
        let envelope = ValidationEnvelope {
            aes: vec![AesEvent {
                path: EventPath {
                    segments: vec![
                        PathSegmentInput {
                            segment_type: String::from("root"),
                            key: None,
                            index: None,
                        },
                        PathSegmentInput {
                            segment_type: String::from("member"),
                            key: Some(String::from("value")),
                            index: None,
                        },
                    ],
                },
                key: String::from("value"),
                source_plane: None,
                structural_id: None,
                datatype: Some(String::from("number")),
                annotations: BTreeMap::new(),
                value: EventValue {
                    structural_id: None,
                    value_type: String::from("NumberLiteral"),
                    raw: Some(String::from("3")),
                    value: Some(JsonValue::String(String::from("3"))),
                    path: None,
                    elements: Vec::new(),
                    bindings: Vec::new(),
                },
                span: Some(SpanInput::Pair([0, 1])),
            }],
            schema: Some(Schema {
                rules: vec![SchemaRule {
                    path: Some(String::from("$.value")),
                    selector: None,
                    constraints: json!({
                        "kind": "NumberLiteral",
                        "attributes": {
                            "unit": { "required": true, "kind": "StringLiteral", "datatype": "string" }
                        }
                    }),
                }],
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };

        let result = validate(&envelope);
        assert!(!result.ok);
        assert_eq!(result.errors[0].code, "missing_required_field");
        assert_eq!(result.errors[0].path, Some(String::from("$.value.@.unit")));
    }

    #[test]
    fn rejects_unexpected_attribute_entries_when_closed_attributes_is_true() {
        let mut annotations = BTreeMap::new();
        annotations.insert(
            String::from("unit"),
            AttributeEntry {
                structural_id: None,
                value: EventValue {
                    structural_id: None,
                    value_type: String::from("StringLiteral"),
                    raw: Some(String::from("\"cm\"")),
                    value: Some(JsonValue::String(String::from("cm"))),
                    path: None,
                    elements: Vec::new(),
                    bindings: Vec::new(),
                },
                datatype: Some(String::from("string")),
                annotations: BTreeMap::new(),
            },
        );
        annotations.insert(
            String::from("extra"),
            AttributeEntry {
                structural_id: None,
                value: EventValue {
                    structural_id: None,
                    value_type: String::from("StringLiteral"),
                    raw: Some(String::from("\"x\"")),
                    value: Some(JsonValue::String(String::from("x"))),
                    path: None,
                    elements: Vec::new(),
                    bindings: Vec::new(),
                },
                datatype: Some(String::from("string")),
                annotations: BTreeMap::new(),
            },
        );

        let envelope = ValidationEnvelope {
            aes: vec![AesEvent {
                path: EventPath {
                    segments: vec![
                        PathSegmentInput {
                            segment_type: String::from("root"),
                            key: None,
                            index: None,
                        },
                        PathSegmentInput {
                            segment_type: String::from("member"),
                            key: Some(String::from("value")),
                            index: None,
                        },
                    ],
                },
                key: String::from("value"),
                source_plane: None,
                structural_id: None,
                datatype: Some(String::from("number")),
                annotations,
                value: EventValue {
                    structural_id: None,
                    value_type: String::from("NumberLiteral"),
                    raw: Some(String::from("3")),
                    value: Some(JsonValue::String(String::from("3"))),
                    path: None,
                    elements: Vec::new(),
                    bindings: Vec::new(),
                },
                span: Some(SpanInput::Pair([0, 1])),
            }],
            schema: Some(Schema {
                rules: vec![SchemaRule {
                    path: Some(String::from("$.value")),
                    selector: None,
                    constraints: json!({
                        "attributes": {
                            "unit": { "kind": "StringLiteral" }
                        },
                        "closed_attributes": true
                    }),
                }],
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };

        let result = validate(&envelope);
        assert!(!result.ok);
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "unexpected_attribute_entry"
                    && error.path.as_deref() == Some("$.value.@.extra"))
        );
    }

    #[test]
    fn applies_datatype_rules_to_attribute_entries_automatically() {
        let mut annotations = BTreeMap::new();
        annotations.insert(
            String::from("unit"),
            AttributeEntry {
                structural_id: None,
                value: EventValue {
                    structural_id: None,
                    value_type: String::from("NumberLiteral"),
                    raw: Some(String::from("-7")),
                    value: Some(JsonValue::String(String::from("-7"))),
                    path: None,
                    elements: Vec::new(),
                    bindings: Vec::new(),
                },
                datatype: Some(String::from("uint")),
                annotations: BTreeMap::new(),
            },
        );

        let mut datatype_rules = BTreeMap::new();
        datatype_rules.insert(
            String::from("uint"),
            json!({ "kind": "NumberLiteral", "sign": "unsigned" }),
        );

        let envelope = ValidationEnvelope {
            aes: vec![AesEvent {
                path: EventPath {
                    segments: vec![
                        PathSegmentInput {
                            segment_type: String::from("root"),
                            key: None,
                            index: None,
                        },
                        PathSegmentInput {
                            segment_type: String::from("member"),
                            key: Some(String::from("value")),
                            index: None,
                        },
                    ],
                },
                key: String::from("value"),
                source_plane: None,
                structural_id: None,
                datatype: Some(String::from("number")),
                annotations,
                value: EventValue {
                    structural_id: None,
                    value_type: String::from("NumberLiteral"),
                    raw: Some(String::from("3")),
                    value: Some(JsonValue::String(String::from("3"))),
                    path: None,
                    elements: Vec::new(),
                    bindings: Vec::new(),
                },
                span: Some(SpanInput::Pair([0, 1])),
            }],
            schema: Some(Schema {
                rules: vec![SchemaRule {
                    path: Some(String::from("$.value")),
                    selector: None,
                    constraints: json!({
                        "attributes": {
                            "unit": {}
                        }
                    }),
                }],
                datatype_rules,
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };

        let result = validate(&envelope);
        assert!(!result.ok);
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "numeric_form_violation"
                    && error.path.as_deref() == Some("$.value.@.unit"))
        );
    }

    #[test]
    fn validates_literal_widening_and_cardinality_constraints() {
        let payload = r#"{
          "aes": [
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "app" } ] },
              "key": "app",
              "value": {
                "type": "ObjectNode",
                "bindings": [
                  { "type": "Binding", "key": "a", "value": { "type": "StringLiteral", "raw": "\"a\"", "value": "a" } },
                  { "type": "Binding", "key": "b", "value": { "type": "StringLiteral", "raw": "\"b\"", "value": "b" } }
                ]
              },
              "span": [0, 13]
            },
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "name" } ] },
              "key": "name",
              "value": { "type": "NullLiteral", "raw": "!notApplicable", "value": "notApplicable" },
              "span": [14, 28]
            },
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "visible" } ] },
              "key": "visible",
              "value": { "type": "ToggleLiteral", "raw": "on", "value": "on" },
              "span": [29, 31]
            },
            {
              "path": { "segments": [ { "type": "root" }, { "type": "member", "key": "score" } ] },
              "key": "score",
              "value": { "type": "InfinityLiteral", "raw": "Infinity", "value": "Infinity" },
              "span": [32, 40]
            }
          ],
          "schema": {
            "rules": [
              { "path": "$.app", "constraints": { "kind": "ObjectNode", "max_children": 1 } },
              { "path": "$.name", "constraints": { "kind": "StringLiteral", "nullable": true, "null_value": "none" } },
              { "path": "$.visible", "constraints": { "kind": "ToggleLiteral", "toggle_pair": "yes_no" } },
              { "path": "$.score", "constraints": { "kind": "NumberLiteral", "allow_infinity": true } }
            ]
          },
          "options": {}
        }"#;

        let parsed = validate_cts_payload(payload).expect("payload should validate");
        let result: ResultEnvelope = serde_json::from_str(&parsed).expect("result JSON");
        assert!(!result.ok);
        let codes = result
            .errors
            .iter()
            .map(|error| error.code.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            codes,
            vec![
                "container_cardinality_mismatch",
                "null_value_mismatch",
                "toggle_pair_mismatch",
            ]
        );
    }

    #[test]
    fn validates_telex_attributes_without_making_identity_part_of_the_path() {
        let wire = "telex.aes=2\n\npath=$.value\nkind=NumberLiteral\ndatatype=number\nidentity=BINDING\nvalue=3\n\npath=$.value.@.unit\nkind=StringLiteral\nidentity=ATTRIBUTE\nvalue=ms\n";
        let schema = Schema {
            rules: vec![SchemaRule {
                path: Some("$.value".to_owned()),
                selector: None,
                constraints: json!({
                    "kind": "NumberLiteral",
                    "attributes": {"unit": {"kind": "StringLiteral"}},
                    "closed_attributes": true
                }),
            }],
            datatype_rules: BTreeMap::new(),
            datatype_allowlist: Vec::new(),
            world: "open".to_owned(),
            reference_policy: None,
            resource_policy: None,
        };
        let result = validate_telex(
            wire,
            schema,
            ValidationOptions::default(),
            &TelexLimits::default(),
            &[],
        );
        assert!(result.ok, "{:?}", result.errors);

        let parsed =
            aes_telex::v2::parse_telex(wire, &TelexLimits::default()).expect("valid Telex");
        let aes = portable_records_to_aeos(&parsed.records, "path");
        let event = aes
            .iter()
            .find(|event| format_canonical_path(&event.path) == "$.value")
            .expect("body event");
        assert_eq!(event.structural_id.as_deref(), Some("BINDING"));
        assert_eq!(
            event
                .annotations
                .get("unit")
                .and_then(|entry| entry.structural_id.as_deref()),
            Some("ATTRIBUTE")
        );

        let attributes = build_attribute_info_map(&event.annotations);
        let info = EventInfo {
            span: event.span_pair(),
            data: Rc::new(EventData {
                fallback: false,
                identity: event.structural_id.clone(),
                value_type: event.value.value_type.clone(),
                datatype: event.datatype.clone(),
                raw: event.value.constraint_raw(),
                value: event.value.value.clone(),
                attributes,
                reference_path: event.value.path.clone(),
            }),
        };
        let mut events_by_path = EventIndex::from([(String::from("$.value"), info.clone())]);
        hydrate_attribute_info_events("$.value", &info.attributes, &mut events_by_path);
        assert!(Rc::ptr_eq(
            &info.attributes["unit"].data,
            &events_by_path["$.value.@.unit"].data
        ));
        let namespace = create_aeos_sansa_resolve_namespace(&events_by_path);
        let binding = resolve_sansa_address("$.value", &namespace, &SansaResolveOptions::default());
        assert!(binding.ok);
        assert_eq!(binding.bindings[0].identity.as_deref(), Some("BINDING"));
        let attribute = resolve_sansa_address(
            "$.value.@.unit",
            &namespace,
            &SansaResolveOptions::default(),
        );
        assert!(attribute.ok);
        assert_eq!(attribute.bindings[0].identity.as_deref(), Some("ATTRIBUTE"));
    }

    #[test]
    fn validates_structural_descendants_inside_telex_attribute_values() {
        let wire = "telex.aes=2\n\npath=$.value\nkind=NumberLiteral\nvalue=3\n\npath=$.value.@.settings\nkind=ObjectNode\n\npath=$.value.@.settings.enabled\nkind=BooleanLiteral\nvalue=true\n";
        let schema = Schema {
            rules: vec![SchemaRule {
                path: Some("$.value.@.settings.enabled".to_owned()),
                selector: None,
                constraints: json!({"required": true, "kind": "BooleanLiteral"}),
            }],
            datatype_rules: BTreeMap::new(),
            datatype_allowlist: Vec::new(),
            world: "open".to_owned(),
            reference_policy: None,
            resource_policy: None,
        };
        let result = validate_telex(
            wire,
            schema,
            ValidationOptions::default(),
            &TelexLimits::default(),
            &[],
        );
        assert!(result.ok, "{:?}", result.errors);
    }

    #[test]
    fn portable_indexes_are_not_compacted_for_validation() {
        let wire = "telex.aes=2\nprojection=aeon.document.v1\n\nheader=$.items\nkind=ListNode\n\nheader=$.items[2]\nkind=StringLiteral\nvalue=real\n\npath=$.items\nkind=ListNode\n\npath=$.items[0]\nkind=StringLiteral\nvalue=body\n";
        for (path, present) in [
            (r#"$.<"aeon">.items[0]"#, false),
            (r#"$.<"aeon">.items[2]"#, true),
            ("$.items[0]", true),
            ("$.items[2]", false),
        ] {
            let schema = serde_json::from_value(json!({"rules":[
                {"path":path, "constraints":{"required":true,"kind":"StringLiteral"}}
            ]}))
            .expect("schema");
            let result = validate_telex(
                wire,
                schema,
                Default::default(),
                &TelexLimits::default(),
                &[],
            );
            assert_eq!(result.ok, present, "{path} {:?}", result.errors);
            if !present {
                assert_eq!(result.errors[0].code, "missing_required_field");
                assert!(!result.guarantees.contains_key(path));
            }
        }
    }

    #[test]
    fn portable_attribute_arity_uses_only_direct_children() {
        for (field, prefix) in [("header", r#"$.<"aeon">"#), ("path", "$")] {
            for count in [0, 1] {
                let mut wire = format!(
                    "telex.aes=2\nprojection=aeon.document.v1\n\n{field}=$.item\nkind=NumberLiteral\nvalue=1\n\n{field}=$.item.@.tags\nkind=ListNode\n"
                );
                if count == 1 {
                    wire.push_str(&format!(
                        "\n{field}=$.item.@.tags[0]\nkind=NumberLiteral\nvalue=1\n"
                    ));
                }
                for expected in [0, 1] {
                    let schema = serde_json::from_value(json!({"rules":[
                        {"path":format!("{prefix}.item.@.tags"), "constraints":{"required":true,"kind":"ListNode","min_children":expected,"max_children":expected}}
                    ]})).expect("schema");
                    let result = validate_telex(
                        &wire,
                        schema,
                        Default::default(),
                        &TelexLimits::default(),
                        &[],
                    );
                    assert_eq!(result.ok, expected == count, "{wire} {:?}", result.errors);
                    if !result.ok {
                        assert_eq!(result.errors[0].code, "container_cardinality_mismatch");
                    }
                }
            }
        }
    }

    #[test]
    fn derives_telex_container_cardinality_from_flat_children() {
        let wire = "telex.aes=2\n\npath=$.values\nkind=ListNode\n\npath=$.values[0]\nkind=NumberLiteral\nvalue=1\n\npath=$.values[1]\nkind=NumberLiteral\nvalue=2\n";
        let schema = Schema {
            rules: vec![SchemaRule {
                path: Some("$.values".to_owned()),
                selector: None,
                constraints: json!({"kind": "ListNode", "max_children": 1}),
            }],
            datatype_rules: BTreeMap::new(),
            datatype_allowlist: Vec::new(),
            world: "open".to_owned(),
            reference_policy: None,
            resource_policy: None,
        };
        let result = validate_telex(
            wire,
            schema,
            ValidationOptions::default(),
            &TelexLimits::default(),
            &[],
        );
        assert!(result.errors.iter().any(|error| {
            error.code == "container_cardinality_mismatch"
                && error.path.as_deref() == Some("$.values")
        }));
    }

    #[test]
    fn recombines_telex_datatype_components_for_schema_validation() {
        let wire = "telex.aes=2\n\npath=$.items\nkind=ListNode\ndatatype=list<int>\n\npath=$.items[0]\nkind=NumberLiteral\ndatatype=int\nvalue=2\n";
        let schema = Schema {
            rules: vec![
                SchemaRule {
                    path: Some("$.items".to_owned()),
                    selector: None,
                    constraints: json!({"kind": "ListNode", "datatype": "list<int>"}),
                },
                SchemaRule {
                    path: Some("$.items[0]".to_owned()),
                    selector: None,
                    constraints: json!({"kind": "NumberLiteral", "datatype": "int"}),
                },
            ],
            datatype_rules: BTreeMap::new(),
            datatype_allowlist: Vec::new(),
            world: "open".to_owned(),
            reference_policy: None,
            resource_policy: None,
        };
        let result = validate_telex(
            wire,
            schema,
            ValidationOptions::default(),
            &TelexLimits::default(),
            &[],
        );
        assert!(result.ok, "{:?}", result.errors);
    }

    #[test]
    fn counts_direct_tagged_node_contents() {
        let wire = "telex.aes=2\n\npath=$.node\nkind=NodeLiteral\ntag=node\n\npath=$.node[0]\nkind=StringLiteral\nvalue=one\n\npath=$.node[1]\nkind=StringLiteral\nvalue=two\n";
        let schema = Schema {
            rules: vec![SchemaRule {
                path: Some("$.node".to_owned()),
                selector: None,
                constraints: json!({"kind": "NodeLiteral", "min_children": 2, "max_children": 2}),
            }],
            datatype_rules: BTreeMap::new(),
            datatype_allowlist: Vec::new(),
            world: "open".to_owned(),
            reference_policy: None,
            resource_policy: None,
        };
        let result = validate_telex(
            wire,
            schema,
            ValidationOptions::default(),
            &TelexLimits::default(),
            &[],
        );
        assert!(result.ok, "{:?}", result.errors);
    }

    #[test]
    fn preserves_wtc_kind_through_the_telex_adapter() {
        let wire = "telex.aes=2\n\npath=$.when\nkind=WTCDateTimeLiteral\ndatatype=wtc\nvalue=2025-01-01T09:30&local\n";
        let schema = Schema {
            rules: vec![SchemaRule {
                path: Some("$.when".to_owned()),
                selector: None,
                constraints: json!({"kind": "WTCDateTimeLiteral", "datatype": "wtc"}),
            }],
            datatype_rules: BTreeMap::new(),
            datatype_allowlist: Vec::new(),
            world: "open".to_owned(),
            reference_policy: None,
            resource_policy: None,
        };
        let result = validate_telex(
            wire,
            schema,
            ValidationOptions::default(),
            &TelexLimits::default(),
            &[],
        );
        assert!(result.ok, "{:?}", result.errors);
    }

    #[test]
    fn compares_numeric_bounds_without_i128_or_float_precision_limits() {
        assert_eq!(
            compare_decimal_literals("9007199254740993", "9007199254740992"),
            Some(Ordering::Greater)
        );
        assert_eq!(
            compare_decimal_literals("0.1000000000000000000000000000000001", "0.1"),
            Some(Ordering::Greater)
        );
        assert_eq!(
            compare_decimal_literals("1e999999999999999999999", "9e999999999999999999998"),
            Some(Ordering::Greater)
        );
        assert_eq!(
            compare_decimal_literals("-12.50", "-1.25e1"),
            Some(Ordering::Equal)
        );
    }

    #[test]
    fn rejects_non_numeric_and_reversed_schema_bounds() {
        let invalid_bound = ValidationEnvelope {
            aes: Vec::new(),
            schema: Some(Schema {
                rules: vec![SchemaRule {
                    path: Some(String::from("$.value")),
                    selector: None,
                    constraints: json!({"min_value": "not-a-number"}),
                }],
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };
        assert!(!validate(&invalid_bound).ok);

        let reversed = ValidationEnvelope {
            aes: Vec::new(),
            schema: Some(Schema {
                rules: vec![SchemaRule {
                    path: Some(String::from("$.value")),
                    selector: None,
                    constraints: json!({"min_value": "2", "max_value": "1"}),
                }],
                datatype_rules: BTreeMap::new(),
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };
        assert!(!validate(&reversed).ok);
    }

    #[test]
    fn rejects_invalid_and_reversed_datatype_rule_bounds() {
        let datatype_rules = BTreeMap::from([
            (String::from("malformed"), json!({"min_value": 1})),
            (
                String::from("reversed"),
                json!({"min_value": "2", "max_value": "1"}),
            ),
        ]);
        let envelope = ValidationEnvelope {
            aes: Vec::new(),
            schema: Some(Schema {
                rules: Vec::new(),
                datatype_rules,
                datatype_allowlist: Vec::new(),
                world: String::from("open"),
                reference_policy: None,
                resource_policy: None,
            }),
            options: ValidationOptions::default(),
        };

        let result = validate(&envelope);

        assert!(!result.ok);
        assert_eq!(result.errors.len(), 2);
        assert!(
            result
                .errors
                .iter()
                .all(|error| error.code == "unknown_constraint_key")
        );
    }

    #[test]
    fn numeric_bounds_accept_ascii_digits_only() {
        assert!(parse_exact_decimal("123.45e6").is_some());
        assert!(parse_exact_decimal("١").is_none());
    }
}

#[cfg(test)]
mod child_identity_tests;

#[cfg(test)]
mod unicode_length_regressions {
    use super::*;
    use serde_json::json;

    #[test]
    fn unicode_length_uses_utf16_across_ordinary_attribute_and_alternate_paths() {
        let fixture: JsonValue =
            serde_json::from_str(include_str!("../tests/fixtures/unicode-hardening-v1.json"))
                .expect("unicode fixtures");
        for case in fixture["length_cases"].as_array().expect("length cases") {
            let value = case["value"].as_str().expect("value");
            let units = case["utf16"].as_u64().expect("utf16");
            for (constraint, expected) in [
                (json!({"min_length":units,"max_length":units}), true),
                (json!({"max_length":units-1}), false),
                (json!({"min_length":units+1}), false),
            ] {
                for surface in [
                    "ordinary",
                    "attribute",
                    "attribute-path",
                    "datatype",
                    "attribute-datatype",
                    "alternate",
                ] {
                    let mut event = json!({"path":{"segments":[{"type":"root"},{"type":"member","key":"value"}]},"key":"value","value":{"type":"StringLiteral","value":value},"annotations":{"label":{"value":{"type":"StringLiteral","value":value}}}});
                    let mut schema = json!({"rules":[],"datatype_rules":{},"world":"open"});
                    match surface {
                        "ordinary" => {
                            schema["rules"] = json!([{"path":"$.value","constraints":constraint}])
                        }
                        "attribute" => {
                            schema["rules"] = json!([{"path":"$.value","constraints":{"attributes":{"label":constraint}}}])
                        }
                        "attribute-path" => {
                            schema["rules"] =
                                json!([{"path":"$.value.@.label","constraints":constraint}])
                        }
                        "datatype" => {
                            event["datatype"] = json!("lengthtext");
                            schema["datatype_rules"] = json!({"lengthtext":constraint});
                        }
                        "attribute-datatype" => {
                            event["annotations"]["label"]["datatype"] = json!("lengthtext");
                            schema["datatype_rules"] = json!({"lengthtext":constraint});
                        }
                        "alternate" => {
                            schema["rules"] =
                                json!([{"path":"$.value","constraints":{"any_of":[constraint]}}])
                        }
                        _ => unreachable!(),
                    }
                    let envelope: ValidationEnvelope =
                        serde_json::from_value(json!({"aes":[event],"schema":schema}))
                            .expect("envelope");
                    let result = validate(&envelope);
                    assert_eq!(
                        result.ok, expected,
                        "{} / {surface} / {constraint}: {:?}",
                        case["id"], result.errors
                    );
                    if !expected {
                        assert!(!result.errors.is_empty());
                        assert!(
                            result.errors.iter().any(|d| d
                                .path
                                .as_deref()
                                .is_some_and(|p| p.starts_with("$.value"))),
                            "original structural target required"
                        );
                    }
                }
            }
        }
    }
}
