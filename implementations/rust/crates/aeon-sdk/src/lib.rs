use std::fmt;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use aeon_aeos::{
    AesEvent, AesSourcePlane, AttributeEntry as AeosAttributeEntry, EventPath, EventValue,
    OffsetOnly, PathSegmentInput, ReferencePathSegment, ResultEnvelope, SELECTOR_COUNT_KEYS,
    SELECTOR_COUNT_MAX, Schema, SpanInput, ValidationEnvelope, ValidationOptions,
    invalid_json_selector_counts, is_selector_count_literal, selector_count, validate,
    validate_telex_records, validate_telex_records_legacy,
};
use aeon_core::{
    AeonCompileLimits, AeonicLimitsV1, AssignmentEvent, AttributeValue, Diagnostic,
    EffectiveTelexConfiguration, LimitsDiagnostic, NullLiteralMode, PathSegment, ReferenceSegment,
    Value, aeon_compile_limits, compile_to_telex, effective_telex_configuration,
    normalize_number_literal,
};
use aeon_finalize::{
    FinalizePortableJsonOptions, MaterializeError, finalize_into,
    finalize_json_with_literal_checks, finalize_portable_json_with_edition,
};
use aes_telex::encode_telex_with_projection_and_limits;
use serde::de::DeserializeOwned;
use serde_json::{Map as JsonMap, Value as JsonValue, json};

pub mod profiles;
pub mod sansa_document;
#[cfg(feature = "sansa")]
pub mod sansa_positional;

pub use aeon_core::{
    BehaviorMode, CompileOptions, CompileToTelexOptions, CompileToTelexResult, DatatypePolicy,
    SourceGrammar, TelexEdition, compile, header_prose,
};
pub use aeon_document::{
    AeonDocument, CapabilityState, DocumentCapabilities, DocumentInput, TelexGraphError,
};
pub use aeon_finalize::{FinalizeMode, FinalizeOptions, FinalizeScope, Materialization};
pub use aes_telex::{
    ParsedTelex, TelexLimits, TelexRecord, TelexSyntaxError,
    ValidationResult as TelexValidationResult,
};

#[derive(Debug, Clone, Default)]
pub struct LoadOptions {
    pub compile: CompileOptions,
    pub finalize: FinalizeOptions,
    pub schema: Option<Schema>,
    pub schema_file: Option<PathBuf>,
    pub validation: ValidationOptions,
}

#[derive(Debug, Clone)]
pub struct LoadedDocument<T> {
    pub compiled: aeon_core::CompileResult,
    pub validation: Option<ResultEnvelope>,
    pub document: T,
}

#[derive(Debug, Clone, Default)]
pub struct TelexLoadOptions {
    /// Tagged Telex 2 by default. Select Legacy explicitly for Telex 1.
    pub edition: TelexEdition,
    pub finalize: FinalizePortableJsonOptions,
    /// Explicit whole-codec override. When present, it takes precedence over
    /// `aeonic_limits`; `finalize.limits` remains a compatibility route.
    pub telex_limits: Option<TelexLimits>,
    pub schema: Option<Schema>,
    pub schema_file: Option<PathBuf>,
    pub validation: ValidationOptions,
    /// Trusted, consumer-selected common limits document.
    pub aeonic_limits: Option<AeonicLimitsV1>,
}

#[derive(Debug, Clone)]
pub struct LoadedTelexDocument<T> {
    pub parsed: ParsedTelex,
    pub validation: Option<ResultEnvelope>,
    pub document: T,
    pub effective_limits: Option<EffectiveTelexConfiguration>,
}

#[derive(Debug, Clone, Default)]
pub struct ConfiguredTelexExportOptions {
    pub portable: CompileToTelexOptions,
    /// Explicit normalized compiler-limit override for the selected document.
    pub compile_limits: Option<AeonCompileLimits>,
    /// Explicit whole-codec override for the selected document.
    pub telex_limits: Option<TelexLimits>,
}

#[derive(Debug, Clone)]
pub struct ConfiguredTelexExportResult {
    pub output: CompileToTelexResult,
    pub effective_limits: EffectiveTelexConfiguration,
}

#[derive(Debug)]
pub enum AeonLoadError {
    Read(std::io::Error),
    Compile(Vec<Diagnostic>),
    TelexSyntax(TelexSyntaxError),
    TelexValidation(TelexValidationResult),
    Limits(LimitsDiagnostic),
    SchemaLoad(String),
    Schema(ResultEnvelope),
    Finalize(aeon_finalize::FinalizeMeta),
    Deserialize(serde_json::Error),
}

impl fmt::Display for AeonLoadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Read(error) => write!(f, "failed to read AEON file: {error}"),
            Self::Compile(errors) => {
                write!(f, "AEON compile failed with {} error(s)", errors.len())
            }
            Self::TelexSyntax(error) => write!(f, "Telex decode failed: {error}"),
            Self::TelexValidation(result) => write!(
                f,
                "AES validation failed with {} error(s)",
                result.diagnostics.len()
            ),
            Self::Limits(error) => write!(f, "limits selection failed: {}", error.message),
            Self::SchemaLoad(message) => write!(f, "{message}"),
            Self::Schema(result) => {
                write!(
                    f,
                    "AEOS validation failed with {} error(s)",
                    result.errors.len()
                )
            }
            Self::Finalize(meta) => {
                write!(
                    f,
                    "AEON finalize failed with {} error(s)",
                    meta.errors.len()
                )
            }
            Self::Deserialize(error) => {
                write!(f, "failed to deserialize finalized AEON document: {error}")
            }
        }
    }
}

impl std::error::Error for AeonLoadError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Read(error) => Some(error),
            Self::Deserialize(error) => Some(error),
            Self::TelexSyntax(error) => Some(error),
            Self::Compile(_)
            | Self::TelexValidation(_)
            | Self::Limits(_)
            | Self::SchemaLoad(_)
            | Self::Schema(_)
            | Self::Finalize(_) => None,
        }
    }
}

pub fn load_str<T: DeserializeOwned>(
    source: &str,
    mut options: LoadOptions,
) -> Result<LoadedDocument<T>, AeonLoadError> {
    // Materialization and schema checks need complete values, even when a
    // caller reuses a validation-only configuration.
    options.compile.shallow_event_values = false;
    options.compile.include_event_annotations = true;
    let compiled = compile(source, options.compile);
    if !compiled.errors.is_empty() {
        return Err(AeonLoadError::Compile(compiled.errors));
    }

    let schema = if let Some(schema) = options.schema {
        Some(schema)
    } else if let Some(schema_file) = options.schema_file.as_ref() {
        Some(load_schema_file(schema_file)?)
    } else {
        None
    };

    let validation = if let Some(schema) = schema {
        let result = validate(&ValidationEnvelope {
            aes: assignment_events_to_aeos(&compiled.events),
            schema: Some(schema),
            options: options.validation,
        });
        if !result.errors.is_empty() {
            return Err(AeonLoadError::Schema(result));
        }
        Some(result)
    } else {
        None
    };

    let document =
        finalize_into(&compiled.events, options.finalize).map_err(AeonLoadError::from)?;

    Ok(LoadedDocument {
        compiled,
        validation,
        document,
    })
}

fn read_utf8(
    reader: impl Read,
    limit: Option<usize>,
    overflow: impl FnOnce(usize, usize) -> AeonLoadError,
) -> Result<String, AeonLoadError> {
    let mut bytes = Vec::new();
    let cap = limit.map_or(u64::MAX, |n| (n as u64).saturating_add(1));
    reader
        .take(cap)
        .read_to_end(&mut bytes)
        .map_err(AeonLoadError::Read)?;
    if let Some(limit) = limit
        && bytes.len() > limit
    {
        return Err(overflow(bytes.len(), limit));
    }
    String::from_utf8(bytes).map_err(|error| {
        AeonLoadError::Read(io::Error::new(
            io::ErrorKind::InvalidData,
            error.utf8_error(),
        ))
    })
}

/// Apply the optional compile byte limit to the raw file before decoding.
pub fn load_file<T: DeserializeOwned, P: AsRef<Path>>(
    path: P,
    options: LoadOptions,
) -> Result<LoadedDocument<T>, AeonLoadError> {
    let file = fs::File::open(path).map_err(AeonLoadError::Read)?;
    let source = read_utf8(file, options.compile.max_input_bytes, |observed, limit| {
        let mut error = Diagnostic::new(
            "INPUT_SIZE_EXCEEDED",
            format!(
                "Input size at least {observed} bytes exceeds configured limit of {limit} bytes"
            ),
        );
        error.phase = Some(0);
        if options.compile.grammar == SourceGrammar::Legacy {
            error.path = Some("$".into());
            error.span = Some(aeon_core::Span::zero());
        }
        AeonLoadError::Compile(vec![error])
    })?;
    load_str(&source, options)
}

/// Decode, validate, optionally bind, and directly materialize a complete
/// Telex stream without rebuilding the AEON parser's AST.
pub fn load_telex_str<T: DeserializeOwned>(
    source: &str,
    mut options: TelexLoadOptions,
) -> Result<LoadedTelexDocument<T>, AeonLoadError> {
    let effective_limits = configure_telex_load(&mut options)?;
    load_configured_telex(source, options, effective_limits)
}

fn configure_telex_load(
    options: &mut TelexLoadOptions,
) -> Result<Option<EffectiveTelexConfiguration>, AeonLoadError> {
    let mut effective_limits = options
        .aeonic_limits
        .as_ref()
        .map(effective_telex_configuration)
        .transpose()
        .map_err(AeonLoadError::Limits)?;
    if let Some(effective) = effective_limits.as_mut() {
        if let Some(explicit) = options.telex_limits {
            options.finalize.limits = explicit;
            if explicit != effective.telex {
                effective.telex = explicit;
                effective.overrides_applied = true;
            }
        } else if options.finalize.limits == TelexLimits::default() {
            options.finalize.limits = effective.telex;
        } else if options.finalize.limits != effective.telex {
            effective.telex = options.finalize.limits;
            effective.overrides_applied = true;
        }
        apply_finalization_limit(
            &mut options.finalize.max_reference_depth,
            &mut effective.finalization.max_reference_depth,
            &mut effective.overrides_applied,
        );
        apply_finalization_limit(
            &mut options.finalize.max_materialized_weight,
            &mut effective.finalization.max_materialized_weight,
            &mut effective.overrides_applied,
        );
    } else if let Some(explicit) = options.telex_limits {
        options.finalize.limits = explicit;
    }
    Ok(effective_limits)
}

fn load_configured_telex<T: DeserializeOwned>(
    source: &str,
    mut options: TelexLoadOptions,
    effective_limits: Option<EffectiveTelexConfiguration>,
) -> Result<LoadedTelexDocument<T>, AeonLoadError> {
    let parsed = options
        .edition
        .parse(source, &options.finalize.limits)
        .map_err(AeonLoadError::TelexSyntax)?;
    let registered = options
        .finalize
        .registered_fields
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>();
    let portable = options.edition.validate(
        &parsed.records,
        &parsed.profile,
        parsed.projection.as_deref(),
        &registered,
        &options.finalize.limits,
    );
    if !portable.valid {
        return Err(AeonLoadError::TelexValidation(portable));
    }

    let schema = if let Some(schema) = options.schema {
        Some(schema)
    } else if let Some(schema_file) = options.schema_file.as_ref() {
        Some(load_schema_file(schema_file)?)
    } else {
        None
    };
    let validation = schema.map(|schema| match options.edition {
        TelexEdition::Revised => {
            validate_telex_records(&parsed.records, Some(schema), options.validation)
        }
        TelexEdition::Legacy => {
            validate_telex_records_legacy(&parsed.records, Some(schema), options.validation)
        }
    });
    if let Some(result) = &validation
        && !result.errors.is_empty()
    {
        return Err(AeonLoadError::Schema(result.clone()));
    }

    options.finalize.profile = parsed.profile.clone();
    options.finalize.projection = parsed.projection.clone();
    let finalized =
        finalize_portable_json_with_edition(&parsed.records, options.finalize, options.edition);
    if !finalized.meta.errors.is_empty() {
        return Err(AeonLoadError::Finalize(finalized.meta));
    }
    let document =
        serde_json::from_value(finalized.document).map_err(AeonLoadError::Deserialize)?;
    Ok(LoadedTelexDocument {
        parsed,
        validation,
        document,
        effective_limits,
    })
}

fn apply_finalization_limit(
    option: &mut Option<usize>,
    effective: &mut Option<usize>,
    overrides_applied: &mut bool,
) {
    if let Some(explicit) = *option {
        if Some(explicit) != *effective {
            *effective = Some(explicit);
            *overrides_applied = true;
        }
    } else {
        *option = *effective;
    }
}

pub fn load_telex_file<T: DeserializeOwned, P: AsRef<Path>>(
    path: P,
    mut options: TelexLoadOptions,
) -> Result<LoadedTelexDocument<T>, AeonLoadError> {
    let file = fs::File::open(path).map_err(AeonLoadError::Read)?;
    let effective = configure_telex_load(&mut options)?;
    let source = read_utf8(
        file,
        Some(options.finalize.limits.max_input_bytes),
        |observed, limit| {
            AeonLoadError::TelexSyntax(TelexSyntaxError {
                code: "TELEX_LIMIT_EXCEEDED",
                line: None,
                detail: format!(
                    "max_input_bytes observed value {observed} exceeds configured limit {limit}"
                ),
                counter: Some("max_input_bytes"),
                observed: Some(observed),
                limit: Some(limit),
            })
        },
    )?;
    load_configured_telex(&source, options, effective)
}

/// Load a complete Telex stream as an immutable, navigable document graph.
pub fn load_telex_graph_str(
    source: &str,
    limits: &TelexLimits,
) -> Result<AeonDocument, TelexGraphError> {
    AeonDocument::from_telex_str(source, limits)
}

/// Load a historical Telex 1 graph without trying other editions.
pub fn load_telex_graph_str_legacy(
    source: &str,
    limits: &TelexLimits,
) -> Result<AeonDocument, TelexGraphError> {
    AeonDocument::from_telex_str_with_edition(source, limits, TelexEdition::Legacy)
}

/// Encode portable records with tagged nodes as Telex 2.
pub fn write_telex(
    records: &[TelexRecord],
    profile: Option<&str>,
    projection: Option<&str>,
    limits: &TelexLimits,
) -> Result<String, aes_telex::TelexEncodeError> {
    TelexEdition::Revised.write_records(records, profile, projection, limits)
}

/// Encode a historical Telex 1 stream for an explicitly selected peer.
pub fn write_telex_legacy(
    records: &[TelexRecord],
    profile: Option<&str>,
    projection: Option<&str>,
    limits: &TelexLimits,
) -> Result<String, aes_telex::TelexEncodeError> {
    encode_telex_with_projection_and_limits(records, profile, projection, limits)
}

/// Compile AEON and export Telex through the SDK facade.
#[must_use]
pub fn aeon_to_telex(source: &str, options: CompileToTelexOptions) -> CompileToTelexResult {
    compile_to_telex(source, options)
}

/// Compile AEON and export Telex under one trusted common limits document.
///
/// The existing `aeon_to_telex` remains the unconstrained-by-file route.
/// Whole-set call overrides are explicit so default-valued Rust fields are not
/// mistaken for caller intent.
pub fn aeon_to_telex_with_limits(
    source: &str,
    limits: &AeonicLimitsV1,
    mut options: ConfiguredTelexExportOptions,
) -> Result<ConfiguredTelexExportResult, LimitsDiagnostic> {
    let mut effective_limits = effective_telex_configuration(limits)?;
    let selected_compile_limits = aeon_compile_limits(limits)?;
    let compile_limits = if let Some(explicit) = options.compile_limits {
        if explicit != selected_compile_limits {
            effective_limits.overrides_applied = true;
        }
        explicit
    } else {
        selected_compile_limits
    };
    apply_compile_limits(&mut options.portable.compile, &compile_limits);

    if let Some(explicit) = options.telex_limits {
        if explicit != effective_limits.telex {
            effective_limits.overrides_applied = true;
        }
        effective_limits.telex = explicit;
    }
    options.portable.telex.limits = effective_limits.telex;

    Ok(ConfiguredTelexExportResult {
        output: compile_to_telex(source, options.portable),
        effective_limits,
    })
}

fn apply_compile_limits(options: &mut CompileOptions, limits: &AeonCompileLimits) {
    options.max_attribute_depth = limits.max_attribute_depth;
    options.max_clarifier_values = Some(limits.max_clarifier_values);
    options.max_generic_depth = limits.max_generic_depth;
    options.max_generic_arguments = limits.max_generic_arguments;
    options.max_datatype_components = limits.max_datatype_components;
    options.max_value_nesting_depth = Some(limits.max_value_nesting_depth);
    options.max_path_depth = limits.max_path_depth;
    options.max_string_codepoints = limits.max_string_codepoints;
    options.max_key_segment_codepoints = limits.max_key_segment_codepoints;
    options.max_list_items = limits.max_list_items;
    options.max_tuple_items = limits.max_tuple_items;
    options.max_path_characters = limits.max_path_characters;
    options.max_numeric_literal_characters = limits.max_numeric_literal_characters;
    options.max_structured_comment_characters = limits.max_structured_comment_characters;
    options.max_input_bytes = limits.max_input_bytes;
    options.max_events = limits.max_events;
}

pub fn load_schema_file<P: AsRef<Path>>(path: P) -> Result<Schema, AeonLoadError> {
    let path_ref = path.as_ref();
    let source = fs::read_to_string(path_ref).map_err(AeonLoadError::Read)?;
    if path_ref
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
    {
        return load_schema_str_with_label(&source, &path_ref.display().to_string(), true);
    }
    load_schema_str_with_label(&source, &path_ref.display().to_string(), false)
}

pub fn load_schema_str(source: &str) -> Result<Schema, AeonLoadError> {
    load_schema_str_with_label(source, "<memory>", false)
}

impl From<MaterializeError> for AeonLoadError {
    fn from(value: MaterializeError) -> Self {
        match value {
            MaterializeError::Compile(errors) => Self::Compile(errors),
            MaterializeError::Finalize(meta) => Self::Finalize(meta),
            MaterializeError::Deserialize(error) => Self::Deserialize(error),
        }
    }
}

fn load_schema_str_with_label(
    source: &str,
    label: &str,
    force_json: bool,
) -> Result<Schema, AeonLoadError> {
    if force_json || source.trim_start().starts_with('{') {
        let parsed: JsonValue = serde_json::from_str(source).map_err(|error| {
            AeonLoadError::SchemaLoad(format!("failed to parse schema {label}: {error}"))
        })?;
        let schema = normalize_legacy_schema_contract_value(parsed, label)
            .map_err(AeonLoadError::SchemaLoad)?;
        check_json_selector_counts(source, &schema, label)?;
        return Ok(schema);
    }

    let compiled = compile(
        source,
        CompileOptions {
            datatype_policy: Some(DatatypePolicy::AllowCustom),
            ..CompileOptions::default()
        },
    );
    if !compiled.errors.is_empty() {
        return Err(AeonLoadError::SchemaLoad(format!(
            "Schema contract AEON file failed to parse: {label}"
        )));
    }
    let has_aeos_root = has_aeos_schema_root(&compiled.events);
    let check = if has_aeos_root {
        check_aeos_schema_number
    } else {
        check_legacy_schema_number
    };
    let finalized = finalize_json_with_literal_checks(
        &compiled.events,
        FinalizeOptions::default(),
        Some(check),
        Some(aeon_aeos::schema_literal_check(has_aeos_root)),
    );
    if let Some(error) = finalized
        .meta
        .errors
        .iter()
        .find(|e| e.code == "FINALIZE_LITERAL_CHECK")
    {
        return Err(AeonLoadError::SchemaLoad(format!(
            "{label}: {}",
            error.message
        )));
    }
    if let Some(error) = finalized
        .meta
        .errors
        .iter()
        .find(|error| error.code == "FINALIZE_NUMBER_CHECK")
    {
        return Err(AeonLoadError::SchemaLoad(format!(
            "Selector match bounds must be integers from 0 through {SELECTOR_COUNT_MAX}: {label}: {}",
            error.message
        )));
    }
    if !finalized.meta.errors.is_empty() {
        return Err(MaterializeError::Finalize(finalized.meta).into());
    }
    let document = finalized.document;
    if !has_aeos_root {
        return normalize_legacy_schema_contract_value(document, label)
            .map_err(AeonLoadError::SchemaLoad);
    }
    let aeos_root = document
        .as_object()
        .and_then(|object| object.get("aeos"))
        .and_then(JsonValue::as_object)
        .cloned()
        .ok_or_else(|| {
            AeonLoadError::SchemaLoad(format!(
                "Schema document missing required '$.aeos' object: {label}"
            ))
        })?;
    normalize_aeos_schema_value(JsonValue::Object(aeos_root), label)
        .map_err(AeonLoadError::SchemaLoad)
}

fn check_json_selector_counts(
    source: &str,
    schema: &Schema,
    label: &str,
) -> Result<(), AeonLoadError> {
    let invalid = invalid_json_selector_counts(source, schema, false).map_err(|error| {
        AeonLoadError::SchemaLoad(format!("failed to inspect schema {label}: {error}"))
    })?;
    if let Some((_, key)) = invalid.first() {
        return Err(AeonLoadError::SchemaLoad(format!(
            "{key} must be an integer from 0 through {SELECTOR_COUNT_MAX}: {label}"
        )));
    }
    Ok(())
}

fn check_aeos_schema_number(path: &str, raw: &str) -> bool {
    check_selector_count_path(path, "$.aeos.rules[", raw)
}

fn check_legacy_schema_number(path: &str, raw: &str) -> bool {
    check_selector_count_path(path, "$.rules[", raw)
}

fn check_selector_count_path(path: &str, prefix: &str, raw: &str) -> bool {
    let Some((index, key)) = path
        .strip_prefix(prefix)
        .and_then(|path| path.split_once("].constraints."))
    else {
        return true;
    };
    if !index.is_empty()
        && index.bytes().all(|byte| byte.is_ascii_digit())
        && SELECTOR_COUNT_KEYS.contains(&key)
    {
        return is_selector_count_literal(raw);
    }
    true
}

fn has_aeos_schema_root(events: &[AssignmentEvent]) -> bool {
    events.iter().any(|event| {
        event.key == "aeos"
            && event.datatype.as_deref() == Some("schema")
            && matches!(event.path.segments.as_slice(), [PathSegment::Root, PathSegment::Member(key)] if key == "aeos")
    })
}

fn normalize_legacy_schema_contract_value(parsed: JsonValue, file: &str) -> Result<Schema, String> {
    let object = parsed
        .as_object()
        .ok_or_else(|| format!("Schema file must be a JSON object: {file}"))?;
    let allowed_top_level = [
        "schema_id",
        "schema_version",
        "rules",
        "world",
        "reference_policy",
        "datatype_rules",
        "datatype_allowlist",
    ];
    for key in object.keys() {
        if !allowed_top_level.contains(&key.as_str()) {
            return Err(format!("Unknown schema contract key '{key}' in {file}"));
        }
    }
    match object.get("schema_id") {
        Some(JsonValue::String(value)) if !value.is_empty() => {}
        _ => {
            return Err(format!(
                "Schema contract missing required string field 'schema_id': {file}"
            ));
        }
    }
    match object.get("schema_version") {
        Some(JsonValue::String(value)) if !value.is_empty() => {}
        _ => {
            return Err(format!(
                "Schema contract missing required string field 'schema_version': {file}"
            ));
        }
    }
    materialize_schema(
        object.get("rules").ok_or_else(|| {
            format!("Schema contract missing required array field 'rules': {file}")
        })?,
        object.get("world"),
        object.get("reference_policy"),
        object.get("datatype_allowlist"),
        object.get("datatype_rules"),
        file,
        false,
    )
}

fn normalize_aeos_schema_value(parsed: JsonValue, file: &str) -> Result<Schema, String> {
    let object = parsed
        .as_object()
        .ok_or_else(|| format!("Schema document root must be an object: {file}"))?;
    let allowed_top_level = [
        "id",
        "version",
        "rules",
        "patterns",
        "charsets",
        "world",
        "reference_policy",
        "datatype_rules",
        "datatype_allowlist",
    ];
    for key in object.keys() {
        if !allowed_top_level.contains(&key.as_str()) {
            return Err(format!("Unknown schema document key '{key}' in {file}"));
        }
    }
    match object.get("id") {
        Some(JsonValue::String(value)) if !value.is_empty() => {}
        _ => {
            return Err(format!(
                "Schema document missing required string field 'id': {file}"
            ));
        }
    }
    match object.get("version") {
        Some(JsonValue::String(value)) if !value.is_empty() => {}
        _ => {
            return Err(format!(
                "Schema document missing required string field 'version': {file}"
            ));
        }
    }
    materialize_schema(
        object
            .get("rules")
            .ok_or_else(|| format!("Schema document missing required field 'rules': {file}"))?,
        object.get("world"),
        object.get("reference_policy"),
        object.get("datatype_allowlist"),
        object.get("datatype_rules"),
        file,
        true,
    )
}

fn materialize_schema(
    rules_raw: &JsonValue,
    world: Option<&JsonValue>,
    reference_policy: Option<&JsonValue>,
    datatype_allowlist: Option<&JsonValue>,
    datatype_rules: Option<&JsonValue>,
    file: &str,
    allow_object_rules: bool,
) -> Result<Schema, String> {
    let world_value = match world {
        Some(JsonValue::String(value)) if value == "open" || value == "closed" => value.clone(),
        Some(_) => {
            return Err(format!(
                "Schema contract field 'world' must be \"open\" or \"closed\": {file}"
            ));
        }
        None => String::from("open"),
    };
    let reference_policy_value = match reference_policy {
        Some(JsonValue::String(value)) if value == "allow" || value == "forbid" => {
            Some(value.clone())
        }
        Some(_) => {
            return Err(format!(
                "Schema contract field 'reference_policy' must be \"allow\" or \"forbid\": {file}"
            ));
        }
        None => None,
    };
    let datatype_allowlist_value = match datatype_allowlist {
        Some(JsonValue::Array(items)) => {
            let mut values = Vec::with_capacity(items.len());
            for item in items {
                let Some(value) = item.as_str() else {
                    return Err(format!(
                        "Schema contract field 'datatype_allowlist' must be array<string>: {file}"
                    ));
                };
                values.push(value.to_string());
            }
            values
        }
        Some(_) => {
            return Err(format!(
                "Schema contract field 'datatype_allowlist' must be array<string>: {file}"
            ));
        }
        None => Vec::new(),
    };
    let datatype_rules_value = match datatype_rules {
        Some(JsonValue::Object(map)) => {
            let mut projected = std::collections::BTreeMap::new();
            for (key, value) in map {
                let projected_value =
                    project_constraints(value, &format!("datatype_rules.{key}"), file)?;
                projected.insert(key.clone(), projected_value);
            }
            projected
        }
        Some(_) => {
            return Err(format!(
                "Schema contract field 'datatype_rules' must be object: {file}"
            ));
        }
        None => std::collections::BTreeMap::new(),
    };
    let rules = materialize_rules(rules_raw, file, allow_object_rules)?;

    Ok(Schema {
        rules,
        datatype_rules: datatype_rules_value,
        datatype_allowlist: datatype_allowlist_value,
        world: world_value,
        reference_policy: reference_policy_value,
        resource_policy: None,
    })
}

fn materialize_rules(
    rules_raw: &JsonValue,
    file: &str,
    allow_object_rules: bool,
) -> Result<Vec<aeon_aeos::SchemaRule>, String> {
    match rules_raw {
        JsonValue::Array(items) => items
            .iter()
            .enumerate()
            .map(|(index, rule)| {
                let object = rule.as_object().ok_or_else(|| {
                    format!("Schema contract rule at index {index} is not an object: {file}")
                })?;
                let path = object
                    .get("path")
                    .and_then(JsonValue::as_str)
                    .filter(|value| !value.is_empty());
                let selector = object
                    .get("selector")
                    .and_then(JsonValue::as_str)
                    .filter(|value| !value.is_empty());
                if path.is_none() && selector.is_none() {
                    return Err(format!(
                        "Schema contract rule at index {index} missing string 'path' or 'selector': {file}"
                    ));
                }
                if path.is_some() && selector.is_some() {
                    return Err(format!(
                        "Schema contract rule at index {index} must use either 'path' or 'selector': {file}"
                    ));
                }
                let constraints = object.get("constraints").ok_or_else(|| {
                    format!(
                        "Schema contract rule at index {index} missing object 'constraints': {file}"
                    )
                })?;
                let owner = path.or(selector).expect("target checked above");
                Ok(aeon_aeos::SchemaRule {
                    path: path.map(ToOwned::to_owned),
                    selector: selector.map(ToOwned::to_owned),
                    constraints: project_constraints(constraints, owner, file)?,
                })
            })
            .collect(),
        JsonValue::Object(map) if allow_object_rules => map
            .iter()
            .map(|(path, constraints)| {
                Ok(aeon_aeos::SchemaRule {
                    path: Some(path.clone()),
                    selector: None,
                    constraints: project_constraints(constraints, path, file)?,
                })
            })
            .collect(),
        _ if allow_object_rules => Err(format!(
            "Schema contract field 'rules' must be object or array: {file}"
        )),
        _ => Err(format!(
            "Schema contract missing required array field 'rules': {file}"
        )),
    }
}

fn project_constraints(
    constraints: &JsonValue,
    owner: &str,
    file: &str,
) -> Result<JsonValue, String> {
    let object = constraints.as_object().ok_or_else(|| {
        format!("Schema rule '{owner}' must define constraints as an object: {file}")
    })?;
    let mut projected: JsonMap<String, JsonValue> = object.clone();
    for key in SELECTOR_COUNT_KEYS {
        if projected
            .get(key)
            .is_some_and(|value| selector_count(value).is_none())
        {
            return Err(format!(
                "{key} must be an integer from 0 through {SELECTOR_COUNT_MAX}: {file}"
            ));
        }
    }
    if let Some(path_selector) = projected.remove("reference_target_path") {
        if projected.contains_key("reference_target_pattern") {
            return Err(format!(
                "Schema rule '{owner}' cannot declare both 'reference_target_path' and 'reference_target_pattern': {file}"
            ));
        }
        let selector = path_selector.as_str().filter(|value| !value.is_empty()).ok_or_else(|| {
            format!(
                "Schema rule '{owner}' field 'reference_target_path' must be a non-empty string: {file}"
            )
        })?;
        projected.insert(
            String::from("reference_target_pattern"),
            JsonValue::String(reference_target_path_to_pattern(selector)?),
        );
    }
    Ok(JsonValue::Object(projected))
}

fn reference_target_path_to_pattern(selector: &str) -> Result<String, String> {
    if selector.contains('*') {
        return Err(format!(
            "Unsupported reference_target_path selector: {selector}"
        ));
    }
    Ok(format!("^{}$", escape_regex(selector)))
}

fn escape_regex(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '.' | '+' | '*' | '?' | '^' | '$' | '(' | ')' | '[' | ']' | '{' | '}' | '|' | '\\' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            _ => escaped.push(ch),
        }
    }
    escaped
}

/// Project compiled assignment events into the public AEOS validation shape.
#[must_use]
pub fn assignment_events_to_aeos(events: &[AssignmentEvent]) -> Vec<AesEvent> {
    let mut projected = Vec::with_capacity(events.len());
    for event in events {
        let owner = AesEvent {
            path: EventPath {
                segments: event
                    .path
                    .segments
                    .iter()
                    .filter_map(|segment| match segment {
                        PathSegment::Root => None,
                        PathSegment::Header => Some(PathSegmentInput {
                            segment_type: String::from("header"),
                            key: None,
                            index: None,
                        }),
                        PathSegment::Member(key) => Some(PathSegmentInput {
                            segment_type: String::from("member"),
                            key: Some(key.clone()),
                            index: None,
                        }),
                        PathSegment::Index(index) => Some(PathSegmentInput {
                            segment_type: String::from("index"),
                            key: None,
                            index: Some(json!(index)),
                        }),
                    })
                    .collect(),
            },
            key: event.key.clone(),
            source_plane: Some(match event.source_plane {
                aeon_core::SourcePlane::Header => AesSourcePlane::Header,
                aeon_core::SourcePlane::Body => AesSourcePlane::Body,
            }),
            structural_id: event.structural_id.clone(),
            datatype: event.datatype.clone(),
            value: core_value_to_aeos(&event.value),
            annotations: project_annotations(&event.annotations, Some(&event.value)),
            span: Some(SpanInput::Object {
                start: OffsetOnly {
                    offset: event.span.start.offset,
                },
                end: OffsetOnly {
                    offset: event.span.end.offset,
                },
            }),
        };
        let index = projected.len();
        projected.push(owner);
        if !projected[index].annotations.is_empty() {
            let mut children = AttributeChildren {
                path: projected[index].path.clone(),
                plane: projected[index].source_plane,
                span: projected[index].span.clone(),
                events: &mut projected,
            };
            children.annotations(&event.annotations);
            children.node_head(&event.value);
        }
    }
    projected
}

// Ordinary descendants already have assignment events. Inside annotations,
// only the attribute itself is indexed by AEOS, so emit its structural
// children separately, retaining their actual paths and native semantics.
struct AttributeChildren<'a> {
    path: EventPath,
    plane: Option<AesSourcePlane>,
    span: Option<SpanInput>,
    events: &'a mut Vec<AesEvent>,
}

impl AttributeChildren<'_> {
    fn annotations(&mut self, attrs: &std::collections::BTreeMap<String, AttributeValue>) {
        for (key, entry) in attrs {
            self.path.segments.push(PathSegmentInput {
                segment_type: "attribute".into(),
                key: Some(key.clone()),
                index: None,
            });
            self.attribute_value(entry);
            self.path.segments.pop();
        }
    }

    fn node_head(&mut self, value: &Value) {
        if let Value::NodeLiteral { attributes, .. } = value {
            for block in attributes {
                self.annotations(block);
            }
        }
    }

    fn attribute_value(&mut self, entry: &AttributeValue) {
        self.annotations(&entry.nested_attrs);
        if let Some(value) = &entry.value {
            self.children(value);
        } else {
            for (name, member) in &entry.object_members {
                self.member(name);
                self.emit(name.clone(), core_attribute_to_aeos(member));
                self.attribute_value(member);
                self.path.segments.pop();
            }
        }
    }

    fn member(&mut self, key: &str) {
        self.path.segments.push(PathSegmentInput {
            segment_type: "member".into(),
            key: Some(key.to_owned()),
            index: None,
        });
    }

    fn emit(&mut self, key: String, child: AeosAttributeEntry) {
        self.events.push(AesEvent {
            path: self.path.clone(),
            key,
            source_plane: self.plane,
            structural_id: child.structural_id,
            datatype: child.datatype,
            annotations: child.annotations,
            value: child.value,
            span: self.span.clone(),
        });
    }

    fn children(&mut self, value: &Value) {
        self.node_head(value);
        match value {
            Value::TypedValue {
                value, attributes, ..
            } => {
                self.annotations(attributes);
                self.children(value);
            }
            Value::ObjectNode { bindings } => {
                for binding in bindings {
                    self.member(&binding.key);
                    self.emit(
                        binding.key.clone(),
                        AeosAttributeEntry {
                            structural_id: binding.structural_id.clone(),
                            datatype: binding.datatype.clone(),
                            annotations: project_annotations(
                                &binding.attributes,
                                Some(&binding.value),
                            ),
                            value: core_value_to_aeos(&binding.value),
                        },
                    );
                    self.annotations(&binding.attributes);
                    self.children(&binding.value);
                    self.path.segments.pop();
                }
            }
            Value::NodeLiteral {
                children: items, ..
            }
            | Value::ListNode { items }
            | Value::TupleLiteral { items } => {
                for (index, child) in items.iter().enumerate() {
                    self.path.segments.push(PathSegmentInput {
                        segment_type: "index".into(),
                        key: None,
                        index: Some(json!(index)),
                    });
                    let empty = Default::default();
                    let (structural_id, datatype, attrs, raw) = match child {
                        Value::TypedValue {
                            structural_id,
                            datatype,
                            attributes,
                            value,
                            ..
                        } => (
                            structural_id.clone(),
                            datatype.clone(),
                            attributes,
                            value.as_ref(),
                        ),
                        Value::NodeLiteral {
                            structural_id,
                            datatype,
                            ..
                        } => (structural_id.clone(), datatype.clone(), &empty, child),
                        _ => (None, None, &empty, child),
                    };
                    self.emit(
                        index.to_string(),
                        AeosAttributeEntry {
                            structural_id,
                            datatype,
                            annotations: project_annotations(attrs, Some(raw)),
                            value: core_value_to_aeos(raw),
                        },
                    );
                    self.children(child);
                    self.path.segments.pop();
                }
            }
            _ => {}
        }
    }
}

fn project_annotations(
    binding: &std::collections::BTreeMap<String, AttributeValue>,
    value: Option<&Value>,
) -> std::collections::BTreeMap<String, AeosAttributeEntry> {
    let heads = match value {
        Some(Value::NodeLiteral { attributes, .. }) => attributes.as_slice(),
        _ => &[],
    };
    binding
        .iter()
        .chain(heads.iter().flatten())
        .map(|(key, entry)| (key.clone(), core_attribute_to_aeos(entry)))
        .collect()
}

fn core_attribute_to_aeos(entry: &AttributeValue) -> AeosAttributeEntry {
    AeosAttributeEntry {
        structural_id: entry.structural_id.clone(),
        value: entry
            .value
            .as_ref()
            .map(core_value_to_aeos)
            .unwrap_or_else(|| EventValue {
                structural_id: None,
                value_type: String::from("ObjectNode"),
                raw: None,
                value: None,
                path: None,
                elements: Vec::new(),
                bindings: entry
                    .object_members
                    .keys()
                    .map(|key| json!({"key":key}))
                    .collect(),
            }),
        datatype: entry.datatype.clone(),
        annotations: project_annotations(&entry.nested_attrs, entry.value.as_ref()),
    }
}

fn core_value_to_aeos(value: &Value) -> EventValue {
    match value {
        Value::TypedValue { value, .. } => core_value_to_aeos(value),
        Value::InfinityLiteral { raw, .. } => scalar_value(
            "InfinityLiteral",
            raw.clone(),
            JsonValue::String(raw.clone()),
        ),
        Value::NaNLiteral { raw, .. } => {
            scalar_value("NaNLiteral", raw.clone(), JsonValue::String(raw.clone()))
        }
        Value::NullLiteral { mode, value, raw } => scalar_value(
            "NullLiteral",
            raw.clone(),
            json!({
                "mode": match mode {
                    NullLiteralMode::Reserved => "reserved",
                    NullLiteralMode::Reason => "reason",
                },
                "value": value,
            }),
        ),
        Value::NumberLiteral { raw } => scalar_value(
            "NumberLiteral",
            raw.clone(),
            JsonValue::String(normalize_number_literal(raw)),
        ),
        Value::ProseLiteral { value } => scalar_value(
            "ProseLiteral",
            value.clone(),
            JsonValue::String(value.clone()),
        ),
        Value::StringLiteral { value, .. } => scalar_value(
            "StringLiteral",
            value.clone(),
            JsonValue::String(value.clone()),
        ),
        Value::BooleanLiteral { raw } => scalar_value(
            "BooleanLiteral",
            raw.clone(),
            JsonValue::Bool(raw == "true"),
        ),
        Value::ToggleLiteral { raw } => {
            scalar_value("ToggleLiteral", raw.clone(), JsonValue::String(raw.clone()))
        }
        Value::HexLiteral { value, raw } => {
            scalar_value("HexLiteral", raw.clone(), JsonValue::String(value.clone()))
        }
        Value::SeparatorLiteral { raw } => scalar_value(
            "SeparatorLiteral",
            raw.clone(),
            JsonValue::String(raw.trim_start_matches('^').to_string()),
        ),
        Value::SymbolicLiteral { value, raw } => scalar_value(
            "SymbolicLiteral",
            raw.clone(),
            JsonValue::String(value.clone()),
        ),
        Value::EncodingLiteral { raw } => scalar_value(
            "EncodingLiteral",
            raw.clone(),
            JsonValue::String(raw.trim_start_matches('&').to_string()),
        ),
        Value::RadixLiteral { raw } => scalar_value(
            "RadixLiteral",
            raw.clone(),
            JsonValue::String(aeon_core::normalize_radix_literal(raw)),
        ),
        Value::DateLiteral { raw } => {
            scalar_value("DateLiteral", raw.clone(), JsonValue::String(raw.clone()))
        }
        Value::DateTimeLiteral { raw } => scalar_value(
            "DateTimeLiteral",
            raw.clone(),
            JsonValue::String(raw.clone()),
        ),
        Value::TimeLiteral { raw } => {
            scalar_value("TimeLiteral", raw.clone(), JsonValue::String(raw.clone()))
        }
        Value::SansaAddressLiteral { raw, canonical, .. } => scalar_value(
            "SansaAddressLiteral",
            raw.clone(),
            JsonValue::String(canonical.clone()),
        ),
        Value::NodeLiteral { raw, children, .. } => {
            let mut node = scalar_value("NodeLiteral", raw.clone(), JsonValue::String(raw.clone()));
            node.elements = children.iter().map(core_value_to_aeos).collect();
            node
        }
        Value::ListNode { items } => EventValue {
            structural_id: None,
            value_type: String::from("ListNode"),
            raw: None,
            value: None,
            path: None,
            elements: items.iter().map(core_value_to_aeos).collect(),
            bindings: Vec::new(),
        },
        Value::TupleLiteral { items } => EventValue {
            structural_id: None,
            value_type: String::from("TupleLiteral"),
            raw: None,
            value: None,
            path: None,
            elements: items.iter().map(core_value_to_aeos).collect(),
            bindings: Vec::new(),
        },
        Value::ObjectNode { bindings } => EventValue {
            structural_id: None,
            value_type: String::from("ObjectNode"),
            raw: None,
            value: None,
            path: None,
            elements: Vec::new(),
            bindings: bindings
                .iter()
                .map(|binding| json!({"key":binding.key}))
                .collect(),
        },
        Value::CloneReference { segments, .. } => reference_value("CloneReference", segments),
        Value::PointerReference { segments, .. } => reference_value("PointerReference", segments),
    }
}

fn scalar_value(value_type: &str, raw: String, value: JsonValue) -> EventValue {
    EventValue {
        structural_id: None,
        value_type: String::from(value_type),
        raw: Some(raw),
        value: Some(value),
        path: None,
        elements: Vec::new(),
        bindings: Vec::new(),
    }
}

fn reference_value(value_type: &str, segments: &[ReferenceSegment]) -> EventValue {
    EventValue {
        structural_id: None,
        value_type: String::from(value_type),
        raw: None,
        value: Some(JsonValue::Array(
            segments.iter().map(reference_segment_to_json).collect(),
        )),
        path: Some(segments.iter().map(reference_segment_to_aeos).collect()),
        elements: Vec::new(),
        bindings: Vec::new(),
    }
}

fn reference_segment_to_aeos(segment: &ReferenceSegment) -> ReferencePathSegment {
    match segment {
        ReferenceSegment::Key(key) => ReferencePathSegment::Member(key.clone()),
        ReferenceSegment::Index(index) => ReferencePathSegment::Index(*index as i64),
        ReferenceSegment::Attr(key) => ReferencePathSegment::Attribute {
            segment_type: String::from("attr"),
            key: key.clone(),
        },
    }
}

fn reference_segment_to_json(segment: &ReferenceSegment) -> JsonValue {
    match segment {
        ReferenceSegment::Key(key) => JsonValue::String(key.clone()),
        ReferenceSegment::Index(index) => json!(index),
        ReferenceSegment::Attr(key) => json!({ "type": "attr", "key": key }),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;

    use super::*;
    use aeon_aeos::{Schema, SchemaRule};
    use aeon_core::{DatatypePolicy, load_aeonic_limits};
    use serde::Deserialize;

    #[derive(Debug, Deserialize, PartialEq, Eq)]
    struct GreetingDoc {
        greeting: String,
    }

    #[derive(Debug, Deserialize, PartialEq, Eq)]
    struct FarewellDoc {
        sun: Farewell,
    }

    #[derive(Debug, Deserialize, PartialEq, Eq)]
    #[serde(rename_all = "camelCase")]
    struct Farewell {
        version: String,
        daytime: String,
        farewell: String,
        sunset_hour: i64,
        cooldown_hours: i64,
    }

    #[test]
    fn loads_typed_document_from_string() {
        let loaded = load_str::<GreetingDoc>("greeting = \"Hello\"\n", LoadOptions::default())
            .expect("load success");
        assert_eq!(
            loaded.document,
            GreetingDoc {
                greeting: String::from("Hello"),
            }
        );
        assert!(loaded.validation.is_none());
    }

    fn replay_film(telex: &str) -> String {
        use aes_telex::{
            film::FilmLimits,
            v2::{self, Nodes::Tagged},
        };
        let limits = TelexLimits::default();
        let physical = FilmLimits::default();
        let stream = v2::read_telex(telex, Tagged, &limits).expect("read Telex 2");
        let film = v2::write_film(&stream, Tagged, &physical, &limits).expect("encode Film 2");
        let replay = v2::read_film(&film, Tagged, &physical, &limits).expect("decode Film 2");
        v2::write_telex(&replay, Tagged, &limits).expect("write Telex 2")
    }

    #[test]
    fn loads_tagged_nodes_after_aes_film_transcoding() {
        let source = "<book@{edition:number=2}(\"hello\", <chapter>)>\ncopy = ~book[0]";
        let compiled = aeon_to_telex(source, CompileToTelexOptions::default());
        assert!(
            compiled.compile.errors.is_empty(),
            "{:?}",
            compiled.compile.errors
        );
        let telex = compiled.telex.expect("portable Telex");
        let replay = replay_film(&telex);
        assert_eq!(replay, telex);
        let loaded =
            load_telex_str::<JsonValue>(&replay, TelexLoadOptions::default()).expect("load replay");
        assert_eq!(loaded.document["book"]["$node"], "book");
        assert_eq!(loaded.document["book"]["$children"][0], "hello");
        assert_eq!(loaded.document["book"]["$children"][1]["$node"], "chapter");
        assert_eq!(loaded.document["book"]["@"]["edition"], 2);
        assert_eq!(loaded.document["copy"], "hello");
    }

    #[test]
    fn film_round_trips_empty_named_and_indexed_node_tags() {
        let compiled = aeon_to_telex(
            "<\"\">\nitems = [<\"\">, <\" \">]",
            CompileToTelexOptions::default(),
        );
        let telex = compiled.telex.expect("portable Telex with explicit tags");
        let replay = replay_film(&telex);
        assert_eq!(replay, telex);
        let loaded =
            load_telex_str::<JsonValue>(&replay, TelexLoadOptions::default()).expect("load replay");
        assert_eq!(loaded.document[""]["$node"], "");
        assert_eq!(loaded.document["items"][0]["$node"], "");
        assert_eq!(loaded.document["items"][1]["$node"], " ");
    }

    #[test]
    fn projects_named_header_nodes_with_their_lowered_tag() {
        for (source, member, header, tag) in [
            (
                ":aeon = { <extra(\"note\")> }\n<main>",
                "extra",
                "$.extra",
                "extra",
            ),
            (
                ":aeon = { <\"aeon:extra\"(\"note\")> }\n<main>",
                "aeon:extra",
                r#"$.["aeon:extra"]"#,
                "aeon:extra",
            ),
        ] {
            let mut options = CompileToTelexOptions::default();
            options.telex.include_headers = true;
            let compiled = aeon_to_telex(source, options);
            let wire = compiled.telex.expect("Telex with the header plane");
            let node = compiled
                .records
                .iter()
                .find(|record| record.get("header") == Some(header))
                .expect("named header node");
            assert_eq!(node.get("tag"), Some(tag));

            let mut load_options = TelexLoadOptions::default();
            load_options.finalize.scope = aeon_finalize::FinalizeScope::Full;
            let document =
                load_telex_str::<JsonValue>(&wire, load_options).expect("load header node");
            assert_eq!(document.document["header"][member]["$node"], tag);
            assert_eq!(document.document["header"][member]["$children"][0], "note");
            assert_eq!(document.document["payload"]["main"]["$node"], "main");
            aeon_document::AeonDocument::compile(source, CompileOptions::default())
                .expect("SDK accepts the compiled header plane");
        }
    }

    #[test]
    fn rejects_duplicate_header_nodes_with_the_same_decoded_name() {
        for (header, path) in [
            ("extra=1, <extra>", r#"$.<"aeon">.extra"#),
            ("<extra>, extra=1", r#"$.<"aeon">.extra"#),
            (
                r#""aeon:extra"=1, <"aeon:extra">"#,
                r#"$.<"aeon">.["aeon:extra"]"#,
            ),
            (
                r#"<"aeon:extra">, "aeon:extra"=1"#,
                r#"$.<"aeon">.["aeon:extra"]"#,
            ),
            (r#""aeon:"=1, <"aeon:">"#, r#"$.<"aeon">.["aeon:"]"#),
            (r#"<"aeon:">, "aeon:"=1"#, r#"$.<"aeon">.["aeon:"]"#),
        ] {
            let source = format!(":aeon = {{ {header} }}\n<main>");
            let compiled = aeon_to_telex(&source, CompileToTelexOptions::default());
            assert!(compiled.telex.is_none());
            assert_eq!(compiled.compile.errors[0].code, "DUPLICATE_KEY");
            assert_eq!(compiled.compile.errors[0].path.as_deref(), Some(path));
        }
    }

    #[test]
    fn keeps_ordinary_and_literal_prefix_header_nodes_distinct() {
        let source = ":aeon = { <extra>, <\"aeon:extra\"> }\n\"aeon:extra\" = 1";
        let mut options = CompileToTelexOptions::default();
        options.telex.include_headers = true;
        let compiled = aeon_to_telex(source, options);
        assert!(compiled.compile.errors.is_empty());
        assert!(compiled.telex.is_some());
        assert!(compiled.records.iter().any(|record| {
            record.get("header") == Some("$.extra") && record.get("tag") == Some("extra")
        }));
        assert!(compiled.records.iter().any(|record| {
            record.get("header") == Some(r#"$.["aeon:extra"]"#)
                && record.get("tag") == Some("aeon:extra")
        }));
        assert!(
            compiled
                .records
                .iter()
                .any(|record| { record.get("path") == Some(r#"$.["aeon:extra"]"#) })
        );
    }

    #[test]
    fn preserves_a_header_node_named_like_the_namespace_prefix() {
        let source = ":aeon = { <\"aeon:\"(\"note\")> }\n<main>";
        let mut options = CompileToTelexOptions::default();
        options.telex.include_headers = true;
        let compiled = aeon_to_telex(source, options);
        let wire = compiled.telex.expect("Telex with the header plane");
        let mut load_options = TelexLoadOptions::default();
        load_options.finalize.scope = aeon_finalize::FinalizeScope::Full;
        let document = load_telex_str::<JsonValue>(&wire, load_options).expect("load header node");
        assert_eq!(document.document["header"]["aeon:"]["$node"], "aeon:");
        assert_eq!(document.document["header"]["aeon:"]["$children"][0], "note");
    }

    #[test]
    fn returns_compile_errors_for_invalid_source() {
        let error = load_str::<GreetingDoc>("greeting = {\n", LoadOptions::default())
            .expect_err("compile failure");
        assert!(matches!(error, AeonLoadError::Compile(_)));
    }

    #[test]
    fn surfaced_literal_values_drop_encoding_and_radix_sigils() {
        let loaded = load_str::<BTreeMap<String, JsonValue>>(
            "encoding = &QmFzZTY0IQ==\nradix = %+A_!_&z\n",
            LoadOptions::default(),
        )
        .expect("load success");

        let events = assignment_events_to_aeos(&loaded.compiled.events);
        let by_key = events
            .iter()
            .map(|event| (event.key.as_str(), &event.value))
            .collect::<BTreeMap<_, _>>();

        assert_eq!(by_key["encoding"].raw, Some(String::from("&QmFzZTY0IQ==")));
        assert_eq!(
            by_key["encoding"].value,
            Some(JsonValue::String(String::from("QmFzZTY0IQ==")))
        );
        assert_eq!(by_key["radix"].raw, Some(String::from("%+A_!_&z")));
        assert_eq!(
            by_key["radix"].value,
            Some(JsonValue::String(String::from("+A!&z")))
        );
    }

    #[test]
    fn surfaced_hex_values_preserve_raw_and_normalize_value() {
        let loaded =
            load_str::<BTreeMap<String, JsonValue>>("color = #Ff_00_Aa\n", LoadOptions::default())
                .expect("load success");

        let events = assignment_events_to_aeos(&loaded.compiled.events);
        let by_key = events
            .iter()
            .map(|event| (event.key.as_str(), &event.value))
            .collect::<BTreeMap<_, _>>();

        assert_eq!(by_key["color"].raw, Some(String::from("#Ff_00_Aa")));
        assert_eq!(
            by_key["color"].value,
            Some(JsonValue::String(String::from("ff00aa")))
        );
    }

    #[test]
    fn surfaced_number_values_preserve_raw_and_normalize_value() {
        let loaded = load_str::<BTreeMap<String, JsonValue>>(
            "a = 1_000_000\nb = 1_2.3_4\n",
            LoadOptions::default(),
        )
        .expect("load success");

        let events = assignment_events_to_aeos(&loaded.compiled.events);
        let by_key = events
            .iter()
            .map(|event| (event.key.as_str(), &event.value))
            .collect::<BTreeMap<_, _>>();

        assert_eq!(by_key["a"].raw, Some(String::from("1_000_000")));
        assert_eq!(
            by_key["a"].value,
            Some(JsonValue::String(String::from("1000000")))
        );
        assert_eq!(by_key["b"].raw, Some(String::from("1_2.3_4")));
        assert_eq!(
            by_key["b"].value,
            Some(JsonValue::String(String::from("12.34")))
        );
    }

    #[test]
    fn aeos_projection_preserves_event_and_nested_attributes() {
        let compiled = compile(
            "value@{\n  unit:string = \"cm\"\n  note@{lang:string = \"en\"}:string = \"label\"\n}:number = 3\n",
            CompileOptions {
                max_attribute_depth: 2,
                ..CompileOptions::default()
            },
        );
        assert!(compiled.errors.is_empty(), "{:?}", compiled.errors);

        let projected = assignment_events_to_aeos(&compiled.events);
        let event = projected
            .iter()
            .find(|event| event.key == "value")
            .expect("value event");
        let unit = event.annotations.get("unit").expect("unit attribute");
        assert_eq!(unit.datatype.as_deref(), Some("string"));
        assert_eq!(unit.value.value_type, "StringLiteral");
        assert_eq!(unit.value.value, Some(json!("cm")));
        let note = event.annotations.get("note").expect("note attribute");
        let lang = note.annotations.get("lang").expect("nested lang attribute");
        assert_eq!(lang.value.value, Some(json!("en")));
    }

    #[test]
    fn checks_node_attribute_child_budget() {
        for (items, valid) in [("[]", true), ("[1,2]", false)] {
            let schema = serde_json::from_value(json!({
                "rules":[{"path":"$.x.@.tag","constraints":{"kind":"ListNode","required":true}}],
                "resource_policy":{"max_container_children_default":0}
            }))
            .expect("valid attribute budget schema");
            let result = load_str::<JsonValue>(
                &format!("<x@{{tag={items}}}>"),
                LoadOptions {
                    schema: Some(schema),
                    ..Default::default()
                },
            );
            assert_eq!(result.is_ok(), valid, "{result:?}");
        }
    }

    #[test]
    fn validates_schema_when_provided() {
        let source = ":mode = |custom|\n\nsun:farewell = {\n  version:ver[\".\"] = ^1.1.0\n  daytime:string = \"Hello, Sun\"\n  farewell:string = \"Sayonara, Sun\"\n  sunsetHour:number = 18\n  cooldownHours:number = 3\n}\n";
        let loaded = load_str::<FarewellDoc>(
            source,
            LoadOptions {
                compile: CompileOptions {
                    datatype_policy: Some(DatatypePolicy::AllowCustom),
                    ..CompileOptions::default()
                },
                schema: Some(build_schema()),
                ..LoadOptions::default()
            },
        )
        .expect("schema-valid load");
        assert!(loaded.validation.as_ref().is_some_and(|result| result.ok));
        assert_eq!(loaded.document.sun.farewell, "Sayonara, Sun");
    }

    #[test]
    fn returns_schema_errors_when_schema_fails() {
        let source = ":mode = |custom|\n\nsun:farewell = {\n  version:ver[\".\"] = ^1.1.0\n}\n";
        let error = load_str::<FarewellDoc>(
            source,
            LoadOptions {
                compile: CompileOptions {
                    datatype_policy: Some(DatatypePolicy::AllowCustom),
                    ..CompileOptions::default()
                },
                schema: Some(build_schema()),
                ..LoadOptions::default()
            },
        )
        .expect_err("schema failure");
        assert!(matches!(error, AeonLoadError::Schema(_)));
    }

    #[test]
    fn loads_schema_from_aeos_document() {
        let schema = load_schema_str(
            "aeos:schema = {\n  id = \"com.example.person\"\n  version = \"1\"\n  world = \"closed\"\n  rules:list<object> = [\n    {\n      selector:sansa = $.ages.*\n      constraints:object = {\n        kind:string = \"NumberLiteral\"\n        integral:boolean = true\n        reference_target_pattern:string = \"^\\\\$\\\\.people\\\\[\\\\d+\\\\]\\\\.age$\"\n      }\n    }\n  ]\n}\n",
        )
        .expect("schema load success");
        assert_eq!(schema.world, "closed");
        assert_eq!(schema.rules[0].selector.as_deref(), Some("$.ages.*"));
        assert_eq!(
            schema.rules[0]
                .constraints
                .get("reference_target_pattern")
                .and_then(JsonValue::as_str),
            Some(r"^\$\.people\[\d+\]\.age$")
        );
    }

    #[test]
    fn schema_literal_checks_use_the_receiving_root() {
        for helper in ["rules", "datatype_rules", "defaults"] {
            let source = format!(
                r#"{helper}={{kind=true}}
                aeos:schema={{id="s",version="1",rules={{"$.n"={{required=~{helper}.kind}}}}}}"#
            );
            let schema = load_schema_str(&source).expect("helper data is outside the schema");
            assert_eq!(schema.rules[0].constraints["required"], true);
            let error = load_schema_str(&source.replace("required=", "kind="))
                .expect_err("wrong receiving kind");
            assert!(
                error
                    .to_string()
                    .contains("kind must be a string at '$.aeos.rules"),
                "{error}"
            );
        }
        let legacy = r#"schema_id="s"
            schema_version="1"
            rules=[{path="$.n",constraints={kind=true}}]"#;
        let error = load_schema_str(legacy).expect_err("legacy schema still checked");
        assert!(
            error
                .to_string()
                .contains("kind must be a string at '$.rules"),
            "{error}"
        );
    }

    #[test]
    fn number_form_requires_a_string_even_through_clones() {
        for literal in ["^integer", r#""integer""#] {
            for field in [literal, "~flag"] {
                let source = format!(
                    r#"
                    flag = {literal}
                    aeos:schema = {{
                        id = "example.numbers"
                        version = "1"
                        rules = [{{path = "$.n", constraints = {{any_of = [{{number_form = {field} }}]}}}}]
                    }}"#
                );
                let result = load_schema_str(&source);
                if literal.starts_with('^') {
                    assert!(
                        matches!(result, Err(AeonLoadError::SchemaLoad(ref msg)) if msg.contains("number_form must be a string")),
                        "{source} {result:?}"
                    );
                } else {
                    assert!(result.is_ok(), "{source} {result:?}");
                }
            }
        }
    }

    #[test]
    fn integral_requires_a_boolean_even_through_clones() {
        for literal in ["on", "off", "yes", "no", "true", "false"] {
            for field in [literal, "~flag"] {
                let source = format!(
                    r#"
                    flag = {literal}
                    aeos:schema = {{
                        id = "example.numbers"
                        version = "1"
                        rules = [{{path = "$.n", constraints = {{any_of = [{{integral = {field}}}]}}}}]
                    }}"#
                );
                let result = load_schema_str(&source);
                if matches!(literal, "true" | "false") {
                    assert!(result.is_ok(), "{source} {result:?}");
                } else {
                    assert!(
                        matches!(result, Err(AeonLoadError::SchemaLoad(ref msg)) if msg.contains("integral must be boolean")),
                        "{source} {result:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn selector_presence_schema_uses_exact_counts_from_cloned_source() {
        let schema_source = r#"
            defaults = {required = true, find_at_least = 1.0}
            aeos:schema = {
                id = "example.contacts"
                version = "1"
                rules:list<object> = [{selector:sansa = $.contacts.*.email, constraints = ~defaults}]
            }
        "#;
        for invalid in ["1e-400", "1.00000000000000000001", "\"1\""] {
            let source = schema_source.replace("1.0", invalid);
            assert!(load_schema_str(&source).is_err(), "{invalid}");
        }
        let schema = load_schema_str(schema_source).expect("cloned constraints");
        let compiled = compile(
            r#"contacts = [{email = "alice@example.com"}, {name = "Bob"}]"#,
            CompileOptions::default(),
        );
        assert!(compiled.errors.is_empty());
        let result = validate(&ValidationEnvelope {
            aes: assignment_events_to_aeos(&compiled.events),
            schema: Some(schema),
            options: ValidationOptions::default(),
        });
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "missing_required_field");
        assert_eq!(
            result.errors[0].path.as_deref(),
            Some("$.contacts[1].email")
        );
        assert_eq!(result.errors[0].span, None);
    }

    #[test]
    fn selector_presence_budget_checks_contacts_in_resolver_order() {
        let contacts = (0..12)
            .map(|i| {
                if i == 2 {
                    r#"{name = "Bob"}"#
                } else {
                    r#"{email = "present"}"#
                }
            })
            .collect::<Vec<_>>()
            .join(", ");
        let compiled = compile(
            &format!("contacts = [{contacts}]"),
            CompileOptions::default(),
        );
        assert!(compiled.errors.is_empty());
        let schema = serde_json::from_value(json!({
            "resource_policy": {"max_selector_expansions": 4},
            "rules": [{"selector": "$.contacts.*.email", "constraints": {
                "required": true,
            }}],
        }))
        .expect("schema");
        let result = validate(&ValidationEnvelope {
            aes: assignment_events_to_aeos(&compiled.events),
            schema: Some(schema),
            options: ValidationOptions::default(),
        });
        let errors = result
            .errors
            .iter()
            .map(|error| (error.code.as_str(), error.path.as_deref()))
            .collect::<Vec<_>>();
        assert_eq!(
            errors,
            [
                ("missing_required_field", Some("$.contacts[2].email")),
                ("invalid_schema_policy", Some("$.contacts.*.email")),
            ]
        );
    }

    #[test]
    fn selector_presence_keeps_value_constraints_when_rules_overlap() {
        let compiled = compile("contacts = [{email = 12}]", CompileOptions::default());
        assert!(compiled.errors.is_empty());
        let marked = json!({"selector": "$.contacts.*.email", "constraints": {
            "required": true, "kind": "StringLiteral",
        }});
        let exact = json!({"path": "$.contacts[0].email", "constraints": {}});
        let legacy = json!({"selector": "$.contacts.*.email", "constraints": {"required": true}});
        for rules in [
            [exact, marked.clone()],
            [legacy.clone(), marked.clone()],
            [marked, legacy],
        ] {
            let schema = serde_json::from_value(json!({"rules":rules})).expect("schema");
            let result = validate(&ValidationEnvelope {
                aes: assignment_events_to_aeos(&compiled.events),
                schema: Some(schema),
                options: ValidationOptions::default(),
            });
            assert_eq!(result.errors.len(), 1, "{result:?}");
            assert_eq!(result.errors[0].code, "kind_mismatch");
            assert_eq!(
                result.errors[0].path.as_deref(),
                Some("$.contacts[0].email")
            );
        }
    }

    #[test]
    fn legacy_json_source_preserves_exact_count_admission() {
        let source = r#"{"schema_id":"contacts","schema_version":"1","rules":[{"selector":"$.contacts.*","constraints":{"find_at_least":BOUND}}]}"#;
        for bound in ["1e-400", "1.00000000000000000001"] {
            let result = load_schema_str(&source.replace("BOUND", bound));
            assert!(
                matches!(result, Err(AeonLoadError::SchemaLoad(message)) if message.contains("find_at_least"))
            );
        }
        assert!(load_schema_str(&source.replace("BOUND", "1.0")).is_ok());
    }

    #[test]
    fn loads_document_with_schema_file_option() {
        let schema_path = std::env::temp_dir().join(format!(
            "aeon-schema-{}.aeos",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("duration")
                .as_nanos()
        ));
        fs::write(
            &schema_path,
            "aeos:schema = {\n  id = \"com.example.port\"\n  version = \"1\"\n  rules = {\n    \"$.port\" = { required = true, kind = \"NumberLiteral\", integral = true }\n  }\n}\n",
        )
        .expect("write schema");

        let loaded = load_str::<BTreeMap<String, JsonValue>>(
            "port = 8080\n",
            LoadOptions {
                schema_file: Some(schema_path.clone()),
                ..LoadOptions::default()
            },
        )
        .expect("load success");
        assert!(loaded.validation.as_ref().is_some_and(|result| result.ok));

        let _ = fs::remove_file(schema_path);
    }

    #[test]
    fn transport_generics_match_the_type_only_contract() {
        let fixtures: JsonValue = serde_json::from_str(include_str!(
            "../../../../../test-fixtures/transport-generic-arguments.json"
        ))
        .expect("fixtures");
        let wire = |datatype: &str| {
            format!("telex.aes=2\n\npath=$.a\nkind=NumberLiteral\ndatatype={datatype}\nvalue=0\n")
        };
        for datatype in fixtures["invalid_datatypes"]
            .as_array()
            .expect("invalid types")
        {
            let source = wire(datatype.as_str().expect("datatype"));
            let error = aes_telex::v2::parse_telex(&source, &TelexLimits::default())
                .expect_err("literal generic");
            assert_eq!(error.code, "TELEX_INVALID_DATATYPE");
            assert_eq!(error.line, Some(5));
            assert!(
                aes_telex::v2::canonicalize_telex(
                    &source,
                    aes_telex::v2::Nodes::Tagged,
                    &[],
                    &TelexLimits::default()
                )
                .is_err()
            );
            assert!(load_telex_str::<JsonValue>(&source, TelexLoadOptions::default()).is_err());
        }
        let source = wire(fixtures["valid_datatype"].as_str().expect("valid type"));
        assert_eq!(
            aes_telex::v2::canonicalize_telex(
                &source,
                aes_telex::v2::Nodes::Tagged,
                &[],
                &TelexLimits::default()
            )
            .expect("canonical"),
            source
        );
        let loaded = load_telex_str::<JsonValue>(&source, TelexLoadOptions::default())
            .expect("exact clarifiers");
        assert_eq!(loaded.document, json!({ "a": 0 }));
    }

    #[test]
    fn writer_rejects_event_overflow_before_bad_context() {
        let records = [TelexRecord::new(vec![]), TelexRecord::new(vec![])];
        let limits = TelexLimits {
            max_events: 1,
            ..Default::default()
        };
        let err = write_telex(&records, Some("bad"), None, &limits).expect_err("over budget");
        assert_eq!(err.code, "AES_LIMIT_EXCEEDED");
        assert_eq!(
            (err.counter, err.observed, err.limit),
            (Some("max_events"), Some(2), Some(1))
        );
    }

    #[test]
    fn bounded_reader_stops_before_decoding_an_oversized_prefix() {
        for length in [128, 8192] {
            let mut reader = io::Cursor::new(vec![0xff; length]);
            assert!(matches!(
                read_utf8(&mut reader, Some(8), |n, max| {
                    assert_eq!((n, max), (9, 8));
                    AeonLoadError::Compile(vec![])
                }),
                Err(AeonLoadError::Compile(_))
            ));
            assert_eq!(reader.position(), 9);
        }
    }

    #[test]
    fn file_loaders_count_utf8_bytes() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock after epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("aeon-read-{}-{nonce}", std::process::id()));
        fs::create_dir(&dir).expect("reserve a fresh file loader fixture directory");
        let path = dir.join("input");
        let source = r#"name="é""#;
        fs::write(&path, source).expect("write UTF-8 source fixture");
        let mut options = LoadOptions::default();
        options.compile.max_input_bytes = Some(source.len());
        assert_eq!(
            load_file::<JsonValue, _>(&path, options.clone())
                .expect("load source at exact byte limit")
                .document["name"],
            "é"
        );
        options.compile.max_input_bytes = Some(source.len() - 1);
        assert!(matches!(load_file::<JsonValue,_>(&path, options),
            Err(AeonLoadError::Compile(errors)) if errors[0].code == "INPUT_SIZE_EXCEEDED"));

        let wire = "telex.aes=2\n\npath=$.name\nkind=StringLiteral\nvalue=é\n";
        fs::write(&path, wire).expect("write UTF-8 Telex fixture");
        let mut options = TelexLoadOptions::default();
        options.finalize.limits.max_input_bytes = wire.len() - 1;
        assert!(
            matches!(load_telex_file::<JsonValue,_>(&path, options.clone()),
            Err(AeonLoadError::TelexSyntax(error)) if error.counter == Some("max_input_bytes"))
        );
        options.telex_limits = Some(TelexLimits {
            max_input_bytes: wire.len(),
            ..Default::default()
        });
        assert_eq!(
            load_telex_file::<JsonValue, _>(&path, options)
                .expect("load Telex at exact byte limit")
                .document["name"],
            "é"
        );
        fs::remove_file(path).expect("remove file loader fixture");
        fs::remove_dir(dir).expect("remove empty file loader fixture directory");
    }

    #[test]
    fn loads_complete_telex_without_reconstructing_parser_events() {
        let wire = "telex.aes=2\n\npath=$.config\nkind=ObjectNode\n\npath=$.config.name\nkind=StringLiteral\nvalue=AEON\n\npath=$.config.values\nkind=ListNode\n\npath=$.config.values[0]\nkind=NumberLiteral\nvalue=2\n\npath=$.config.values[1]\nkind=NumberLiteral\nvalue=3\n";
        let loaded =
            load_telex_str::<BTreeMap<String, JsonValue>>(wire, TelexLoadOptions::default())
                .expect("Telex load success");
        assert_eq!(
            loaded.document,
            BTreeMap::from([(
                "config".to_owned(),
                json!({"name": "AEON", "values": [2, 3]}),
            )])
        );
        assert_eq!(loaded.parsed.profile, aes_telex::COMPLETE_AES_PROFILE);
    }

    #[test]
    fn selects_common_limits_for_the_sdk_telex_boundary() {
        let limits = load_aeonic_limits(include_str!(
            "../../../../../test-fixtures/altopelago.aeonic-limits.v1.aeon"
        ))
        .expect("common limits");
        let wire = "telex.aes=2\n\npath=$.answer\nkind=StringLiteral\nvalue=x\n";
        let loaded = load_telex_str::<BTreeMap<String, JsonValue>>(
            wire,
            TelexLoadOptions {
                aeonic_limits: Some(limits),
                telex_limits: Some(TelexLimits {
                    max_string_codepoints: 2,
                    ..TelexLimits::default()
                }),
                finalize: FinalizePortableJsonOptions {
                    max_reference_depth: Some(2),
                    ..FinalizePortableJsonOptions::default()
                },
                ..TelexLoadOptions::default()
            },
        )
        .expect("Telex load with common limits");
        let effective = loaded.effective_limits.expect("effective limits view");
        assert_eq!(effective.limits_id, "altopelago.aeonic-limits.v1");
        assert_eq!(effective.telex.max_string_codepoints, 2);
        assert_eq!(effective.finalization.max_reference_depth, Some(2));
        assert!(effective.overrides_applied);
    }

    #[test]
    fn exports_aeon_to_telex_through_the_sdk_facade() {
        let result = aeon_to_telex("answer = 42", CompileToTelexOptions::default());
        assert!(result.compile.errors.is_empty());
        assert!(
            result
                .telex
                .is_some_and(|wire| wire.contains("path=$.answer"))
        );
    }

    #[test]
    fn exports_aeon_to_telex_with_common_limits_and_explicit_overrides() {
        let policy = include_str!("../../../../../test-fixtures/altopelago.aeonic-limits.v1.aeon")
            .replace(
                "max_string_codepoints = 1048576",
                "max_string_codepoints = 1",
            );
        let limits = load_aeonic_limits(&policy).expect("constrained common limits");
        let constrained = aeon_to_telex_with_limits(
            "answer = \"xx\"",
            &limits,
            ConfiguredTelexExportOptions::default(),
        )
        .expect("configured export result");
        assert_eq!(
            constrained.output.compile.errors[0].code,
            "MAX_STRING_CODEPOINTS_EXCEEDED"
        );
        assert!(!constrained.effective_limits.overrides_applied);

        let mut compile_limits = aeon_compile_limits(&limits).expect("compiler limits");
        compile_limits.max_string_codepoints = 2;
        let mut telex_limits = aeon_core::telex_limits(&limits).expect("Telex limits");
        telex_limits.max_string_codepoints = 2;
        let overridden = aeon_to_telex_with_limits(
            "answer = \"xx\"",
            &limits,
            ConfiguredTelexExportOptions {
                compile_limits: Some(compile_limits),
                telex_limits: Some(telex_limits),
                ..ConfiguredTelexExportOptions::default()
            },
        )
        .expect("overridden configured export");
        assert!(overridden.output.compile.errors.is_empty());
        assert!(overridden.output.encode_error.is_none());
        assert!(overridden.effective_limits.overrides_applied);
        assert_eq!(overridden.effective_limits.telex.max_string_codepoints, 2);
    }

    #[test]
    fn sdk_telex_export_supports_exact_source_provenance() {
        let source = "\u{feff}answer = \"😀\"";
        let mut options = CompileToTelexOptions::default();
        options.telex.source_bytes = Some(source.as_bytes().to_vec());
        let result = aeon_to_telex(source, options);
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
    }

    #[test]
    fn rejects_partial_telex_at_the_materialization_boundary() {
        let wire = "telex.aes=2\nprofile=aes.partial.v1\n\npath=$.nested.answer\nkind=NumberLiteral\nvalue=42\n";
        let error = load_telex_str::<JsonValue>(wire, TelexLoadOptions::default())
            .expect_err("partial Telex must fail");
        assert!(matches!(error, AeonLoadError::Finalize(_)));
    }

    #[test]
    fn validates_telex_against_aeos_before_materialization() {
        let wire = "telex.aes=2\n\npath=$.port\nkind=StringLiteral\nvalue=8080\n";
        let error = load_telex_str::<JsonValue>(
            wire,
            TelexLoadOptions {
                schema: Some(Schema {
                    rules: vec![rule(
                        "$.port",
                        json!({"required": true, "kind": "NumberLiteral"}),
                    )],
                    datatype_rules: BTreeMap::new(),
                    datatype_allowlist: Vec::new(),
                    world: "open".to_owned(),
                    reference_policy: None,
                    resource_policy: None,
                }),
                ..TelexLoadOptions::default()
            },
        )
        .expect_err("schema mismatch");
        assert!(matches!(error, AeonLoadError::Schema(_)));
    }

    fn build_schema() -> Schema {
        Schema {
            rules: vec![
                rule("$.sun", json!({"required": true, "kind": "ObjectNode"})),
                rule(
                    "$.sun.version",
                    json!({"required": true, "kind": "SeparatorLiteral"}),
                ),
                rule(
                    "$.sun.daytime",
                    json!({"required": true, "kind": "StringLiteral"}),
                ),
                rule(
                    "$.sun.farewell",
                    json!({"required": true, "kind": "StringLiteral"}),
                ),
                rule(
                    "$.sun.sunsetHour",
                    json!({"required": true, "kind": "NumberLiteral", "sign": "unsigned", "min_digits": 1, "max_digits": 2}),
                ),
                rule(
                    "$.sun.cooldownHours",
                    json!({"required": true, "kind": "NumberLiteral", "sign": "unsigned", "min_digits": 1, "max_digits": 1}),
                ),
            ],
            datatype_rules: BTreeMap::new(),
            datatype_allowlist: vec![String::from("farewell")],
            world: String::from("open"),
            reference_policy: None,
            resource_policy: None,
        }
    }

    fn rule(path: &str, constraints: JsonValue) -> SchemaRule {
        SchemaRule {
            path: Some(String::from(path)),
            selector: None,
            constraints,
        }
    }
}
