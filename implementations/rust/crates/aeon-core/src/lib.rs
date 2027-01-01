#![allow(clippy::result_large_err)]

mod document;
mod engine;
mod flatten;
mod gp_attributes;
mod header;
pub mod header_prose;
mod lexer;
mod limits;
mod pathing;
mod portable;
mod profile_rules;
mod progressive;
mod radix;
mod resource_limits;
mod sansa;
mod sansa_path;
mod telex;
mod temporal;
mod token_parser;
mod utf8_decoder;
mod validation;

use std::collections::BTreeMap;
use std::env;
use std::fmt;
use std::sync::Arc;

pub use header_prose::{
    is_reserved_datatype_name, parse_document, parse_document_with_newline_span, tokenize,
};
pub use telex::TelexEdition;

/// Historical reader for migration and replay of the previous source grammar.
pub mod legacy {
    pub use crate::document::{parse_document, parse_document_with_newline_span};
    pub use crate::lexer::tokenize;
    pub use crate::validation::is_reserved_datatype_name;

    #[must_use]
    pub fn compile(input: &str, mut options: crate::CompileOptions) -> crate::CompileResult {
        options.grammar = crate::SourceGrammar::Legacy;
        crate::compile(input, options)
    }
}
pub use engine::{
    Compiler, CompilerConfig, CompilerError, CompilerOperation, CompilerProgress, CompilerState,
    EventBatch, EventBatches, SourceRetention,
};
use flatten::{ValidationEvent, flatten_document, flatten_validation_document};
use gp_attributes::validate_profile_unprojected_datatypes;
pub use header::strip_leading_bom;
use header::{extract_header_fields, lower_header, strip_preamble};
pub use pathing::{format_legacy_assignment_path, format_path, render_member_segment};
pub use portable::{
    CompileToTelexOptions, CompileToTelexResult, ExportTelexOptions, PortableAesCompatibilityEvent,
    PortableAesCompatibilityOptions, PortableAesCompatibilityResultV1, PortableAesConversionChange,
    PortableAesConversionReportV1, PortableAesEvent, PortableAesSourceError,
    RUST_ASSIGNMENT_EVENTS_CONTRACT_V0, RUST_PORTABLE_AES_ADAPTER_V0,
    RUST_PORTABLE_AES_ADAPTER_VERSION_V1, adapt_rust_assignment_events_to_portable_aes,
    compile_to_telex, export_telex, export_telex_legacy, export_telex_owned,
    project_aes_event_records, project_aes_event_records_taken, project_portable_events,
    project_revised_document_events, project_telex_records, project_telex_records_legacy,
};
use profile_rules::DatatypeProfile;
pub use profile_rules::{
    ClarifierRule, DatatypeSemantics, GenericAdmissionPolicy, ProfileDatatypeRules,
};
pub use radix::{
    RadixBaseResolution, normalize_radix_literal, radix_base_from_number, radix_digit_value,
    resolve_radix_base_from_components, resolve_radix_base_from_datatype,
};
pub use sansa::{
    QualifierArgument, QualifierExpression, QualifierTerm, SANSA_MAX_POSITION_INDEX, SansaAddress,
    SansaParseError, SansaPropertyName, SansaResolveBinding, SansaResolveDiagnostic,
    SansaResolveNamespace, SansaResolveOptions, SansaResolveOutput, SansaRoot, SansaSelector,
    parse_address as parse_sansa_address, render_address as render_sansa_address,
    resolve_address as resolve_sansa_address,
    resolve_parsed_address as resolve_parsed_sansa_address,
};

#[doc(hidden)]
pub use validation::{AssignmentReferenceTarget, resolve_assignment_reference_target};
use validation::{
    build_validation_event_lookup, build_validation_indexes, validate_compact_reference_steps,
    validate_datatypes, validate_datatypes_light, validate_duplicate_canonical_paths,
    validate_duplicate_object_member_keys, validate_typed_mode_rules,
};

pub use lexer::{
    CommentChannel, CommentForm, CommentMetadata, LexError, LexResult, LexerOptions, Token,
    TokenKind,
};
pub use limits::{
    AEONIC_LIMITS_ID, AEONIC_LIMITS_VERSION, AeonCompileLimits, AeonFormatLimits, AeonicLimitsV1,
    EffectiveTelexConfiguration, FinalizationLimits, LIMITS_BOOTSTRAP, LimitSetting,
    LimitsBootstrap, LimitsDiagnostic, ProcessingLimits, StructureLimits, TelexFormatLimits,
    TransportLimits, aeon_compile_limits, effective_telex_configuration, finalization_limits,
    load_aeonic_limits, telex_limits,
};
#[cfg(feature = "sofia-bench")]
#[doc(hidden)]
pub use progressive::{
    ProgressiveBenchmarkReport, ProgressiveRetentionBounds, benchmark_compact_progressive_sofia,
};
#[cfg(feature = "sofia")]
#[doc(hidden)]
pub use progressive::{
    ProgressiveRetentionSnapshot, SofiaStreamBatch, SofiaStreamCompiler, SofiaStreamError,
    SofiaStreamProgress, SofiaStreamState, SofiaStreamTerminal,
};
use resource_limits::{validate_event_path_limits, validate_source_resource_limits};
use token_parser::{
    IncrementalSofiaFrontend, ParserImplementation, ParserLimits,
    parse_document_from_tokens_recovery_with_implementation,
    parse_document_from_tokens_with_implementation,
};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

fn trace_compile_enabled() -> bool {
    env::var_os("AEON_TRACE_COMPILE").is_some()
}

fn trace_compile(message: impl AsRef<str>) {
    if trace_compile_enabled() {
        eprintln!("[aeon-core] {}", message.as_ref());
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Position {
    /// One-based source line.
    pub line: usize,
    /// One-based Unicode-scalar column.
    pub column: usize,
    /// Zero-based UTF-8 byte offset into the exact source artifact.
    pub offset: usize,
}

impl Position {
    #[must_use]
    pub const fn zero() -> Self {
        Self {
            line: 1,
            column: 1,
            offset: 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Span {
    pub start: Position,
    pub end: Position,
}

impl Span {
    #[must_use]
    pub const fn zero() -> Self {
        Self {
            start: Position::zero(),
            end: Position::zero(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum PathSegment {
    Root,
    Header,
    Member(String),
    Index(usize),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanonicalPath {
    pub segments: Vec<PathSegment>,
}

impl CanonicalPath {
    #[must_use]
    pub fn root() -> Self {
        Self {
            segments: vec![PathSegment::Root],
        }
    }

    /// The independent AEON document header address space.
    #[must_use]
    pub fn header_root() -> Self {
        Self {
            segments: vec![PathSegment::Root, PathSegment::Header],
        }
    }

    #[must_use]
    pub fn member(&self, key: impl Into<String>) -> Self {
        self.with_segment(PathSegment::Member(key.into()))
    }

    #[must_use]
    pub fn index(&self, index: usize) -> Self {
        self.with_segment(PathSegment::Index(index))
    }

    fn with_segment(&self, segment: PathSegment) -> Self {
        let mut segments = Vec::with_capacity(self.segments.len() + 1);
        segments.extend(self.segments.iter().cloned());
        segments.push(segment);
        Self { segments }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Diagnostic {
    pub code: String,
    pub path: Option<String>,
    pub span: Option<Span>,
    pub phase: Option<u8>,
    pub message: String,
}

impl Diagnostic {
    #[must_use]
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            path: None,
            span: None,
            phase: None,
            message: message.into(),
        }
    }

    #[must_use]
    pub fn at_path(mut self, path: impl Into<String>) -> Self {
        self.path = Some(path.into());
        self
    }

    #[must_use]
    pub fn with_span(mut self, span: Span) -> Self {
        self.span = Some(span);
        self
    }
}

impl fmt::Display for Diagnostic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DatatypePolicy {
    ReservedOnly,
    AllowCustom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BehaviorMode {
    Transport,
    Strict,
    Custom,
}

/// Select one grammar per source. No syntax detection or fallback is performed.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum SourceGrammar {
    #[default]
    HeaderProse,
    Legacy,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompileOptions {
    pub grammar: SourceGrammar,
    pub recovery: bool,
    pub max_input_bytes: Option<usize>,
    pub max_events: Option<usize>,
    pub max_attribute_depth: usize,
    /// Canonical clarifier-value limit. When absent, `max_separator_depth`
    /// remains a backwards-compatible alias.
    pub max_clarifier_values: Option<usize>,
    /// Deprecated compatibility alias; prefer `max_clarifier_values`.
    pub max_separator_depth: usize,
    pub max_generic_depth: usize,
    pub max_generic_arguments: usize,
    pub max_datatype_components: usize,
    /// Canonical logical container-depth limit. When absent,
    /// `max_nesting_depth` remains a backwards-compatible alias.
    pub max_value_nesting_depth: Option<usize>,
    /// Deprecated compatibility alias; prefer `max_value_nesting_depth`.
    pub max_nesting_depth: usize,
    pub max_path_depth: usize,
    pub max_string_codepoints: usize,
    pub max_key_segment_codepoints: usize,
    pub max_list_items: usize,
    pub max_tuple_items: usize,
    pub max_path_characters: usize,
    pub max_numeric_literal_characters: usize,
    pub max_structured_comment_characters: usize,
    pub datatype_policy: Option<DatatypePolicy>,
    pub profile: Option<String>,
    /// Trusted datatype rules. If present, these take precedence over ID-based profile selection.
    pub profile_datatype_rules: Option<Arc<ProfileDatatypeRules>>,
    pub mode: Option<BehaviorMode>,
    pub shallow_event_values: bool,
    pub emit_binding_projections: bool,
    pub include_header: bool,
    pub include_event_annotations: bool,
}

impl Default for CompileOptions {
    fn default() -> Self {
        Self {
            grammar: SourceGrammar::HeaderProse,
            recovery: false,
            max_input_bytes: None,
            max_events: None,
            max_attribute_depth: 1,
            max_clarifier_values: None,
            max_separator_depth: 1,
            max_generic_depth: 2,
            max_generic_arguments: 32,
            max_datatype_components: 64,
            max_value_nesting_depth: None,
            max_nesting_depth: 256,
            max_path_depth: 1024,
            max_string_codepoints: 1_048_576,
            max_key_segment_codepoints: 1024,
            max_list_items: 65_536,
            max_tuple_items: 65_536,
            max_path_characters: 8192,
            max_numeric_literal_characters: 1024,
            max_structured_comment_characters: 1_048_576,
            datatype_policy: None,
            profile: None,
            profile_datatype_rules: None,
            mode: None,
            shallow_event_values: false,
            emit_binding_projections: true,
            include_header: true,
            include_event_annotations: true,
        }
    }
}

impl CompileOptions {
    /// Select the historical grammar for migration and replay.
    #[must_use]
    pub fn legacy() -> Self {
        Self {
            grammar: SourceGrammar::Legacy,
            ..Self::default()
        }
    }

    pub(crate) fn loaded_datatype_profile(&self) -> Option<DatatypeProfile<'_>> {
        self.profile_datatype_rules.as_deref().map(|rules| {
            DatatypeProfile::Loaded(rules, self.profile.as_deref() == Some(AEON_GP_PROFILE_ID))
        })
    }

    #[must_use]
    pub fn effective_max_clarifier_values(&self) -> usize {
        self.max_clarifier_values
            .unwrap_or(self.max_separator_depth)
    }

    #[must_use]
    pub fn effective_max_value_nesting_depth(&self) -> usize {
        self.max_value_nesting_depth
            .unwrap_or(self.max_nesting_depth)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReferenceSegment {
    Key(String),
    Index(usize),
    Attr(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NullLiteralMode {
    Reserved,
    Reason,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Value {
    TypedValue {
        structural_id: Option<String>,
        datatype: Option<String>,
        attributes: BTreeMap<String, AttributeValue>,
        attribute_order: Vec<String>,
        value: Box<Value>,
    },
    NumberLiteral {
        raw: String,
    },
    InfinityLiteral {
        raw: String,
        span: Span,
    },
    NaNLiteral {
        raw: String,
        span: Span,
    },
    NullLiteral {
        mode: NullLiteralMode,
        value: String,
        raw: String,
    },
    ProseLiteral {
        value: String,
    },
    StringLiteral {
        value: String,
        raw: String,
        delimiter: char,
        trimticks: Option<TrimtickMetadata>,
    },
    ToggleLiteral {
        raw: String,
    },
    BooleanLiteral {
        raw: String,
    },
    HexLiteral {
        /// Lowercase hexadecimal payload, preserving leading zeros.
        value: String,
        /// Original sigiled token, including case and visual separators.
        raw: String,
    },
    SeparatorLiteral {
        raw: String,
    },
    SymbolicLiteral {
        value: String,
        raw: String,
    },
    EncodingLiteral {
        raw: String,
    },
    RadixLiteral {
        raw: String,
    },
    DateLiteral {
        raw: String,
    },
    DateTimeLiteral {
        raw: String,
    },
    TimeLiteral {
        raw: String,
    },
    SansaAddressLiteral {
        address: SansaAddress,
        raw: String,
        canonical: String,
    },
    NodeLiteral {
        raw: String,
        tag: String,
        structural_id: Option<String>,
        attributes: Vec<BTreeMap<String, AttributeValue>>,
        attribute_order: Vec<String>,
        datatype: Option<String>,
        children: Vec<Value>,
        head_span: Span,
        span: Span,
    },
    ListNode {
        items: Vec<Value>,
    },
    TupleLiteral {
        items: Vec<Value>,
    },
    ObjectNode {
        bindings: Vec<Binding>,
    },
    CloneReference {
        segments: Vec<ReferenceSegment>,
        span: Span,
    },
    PointerReference {
        segments: Vec<ReferenceSegment>,
        span: Span,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrimtickMetadata {
    pub raw_value: String,
}

#[must_use]
pub fn normalize_number_literal(raw: &str) -> String {
    if !raw
        .bytes()
        .any(|byte| matches!(byte, b'_' | b'E' | b'e' | b'.' | b'+'))
    {
        return raw.to_owned();
    }

    let mut value = raw.replace('_', "").replace('E', "e");
    if value.starts_with('.') {
        value = format!("0{value}");
    }
    if value.starts_with("-.") {
        value = value.replacen("-.", "-0.", 1);
    }
    if value.starts_with("+.") {
        value = value.replacen("+.", "0.", 1);
    }
    if value.starts_with('+') && value.as_bytes().get(1).is_some_and(u8::is_ascii_digit) {
        value.remove(0);
    }

    let (mut mantissa, exponent) = match value.split_once('e') {
        Some((mantissa, exponent)) => (mantissa.to_owned(), Some(exponent.to_owned())),
        None => (value, None),
    };

    if let Some((int_part, frac_part_raw)) = mantissa.split_once('.') {
        let mut frac_part = frac_part_raw.trim_end_matches('0').to_owned();
        if frac_part.is_empty() {
            frac_part = String::from("0");
        }
        if exponent.is_some() && frac_part == "0" {
            mantissa = int_part.to_owned();
        } else {
            mantissa = format!("{int_part}.{frac_part}");
        }
    }

    if let Some(mut exponent) = exponent {
        if mantissa == "0" || mantissa == "-0" {
            return format!("{mantissa}e0");
        }
        if exponent.starts_with('+') {
            exponent.remove(0);
        }
        let negative = exponent.starts_with('-');
        let digits = if negative {
            &exponent[1..]
        } else {
            &exponent[..]
        };
        let trimmed = digits.trim_start_matches('0');
        let normalized = if trimmed.is_empty() { "0" } else { trimmed };
        if normalized == "0" {
            format!("{mantissa}e0")
        } else if negative {
            format!("{mantissa}e-{normalized}")
        } else {
            format!("{mantissa}e{normalized}")
        }
    } else {
        mantissa
    }
}

impl Value {
    fn hex_literal(raw: String) -> Self {
        let value = raw
            .strip_prefix('#')
            .unwrap_or(&raw)
            .bytes()
            .filter(|byte| *byte != b'_')
            .map(|byte| char::from(byte.to_ascii_lowercase()))
            .collect();
        Self::HexLiteral { value, raw }
    }

    #[must_use]
    pub fn value_kind(&self) -> &'static str {
        match self {
            Self::TypedValue { .. } => "TypedValue",
            Self::NumberLiteral { .. } => "NumberLiteral",
            Self::InfinityLiteral { .. } => "InfinityLiteral",
            Self::NaNLiteral { .. } => "NaNLiteral",
            Self::NullLiteral { .. } => "NullLiteral",
            Self::ProseLiteral { .. } => "ProseLiteral",
            Self::StringLiteral { trimticks, .. } => {
                if trimticks.is_some() {
                    "TrimtickStringLiteral"
                } else {
                    "StringLiteral"
                }
            }
            Self::ToggleLiteral { .. } => "ToggleLiteral",
            Self::BooleanLiteral { .. } => "BooleanLiteral",
            Self::HexLiteral { .. } => "HexLiteral",
            Self::SeparatorLiteral { .. } => "SeparatorLiteral",
            Self::SymbolicLiteral { .. } => "SymbolicLiteral",
            Self::EncodingLiteral { .. } => "EncodingLiteral",
            Self::RadixLiteral { .. } => "RadixLiteral",
            Self::DateLiteral { .. } => "DateLiteral",
            Self::DateTimeLiteral { raw } => {
                if raw.contains('&') {
                    "WTCDateTimeLiteral"
                } else {
                    "DateTimeLiteral"
                }
            }
            Self::TimeLiteral { .. } => "TimeLiteral",
            Self::SansaAddressLiteral { .. } => "SansaAddressLiteral",
            Self::NodeLiteral { .. } => "NodeLiteral",
            Self::ListNode { .. } => "ListNode",
            Self::TupleLiteral { .. } => "TupleLiteral",
            Self::ObjectNode { .. } => "ObjectNode",
            Self::CloneReference { .. } => "CloneReference",
            Self::PointerReference { .. } => "PointerReference",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttributeValue {
    pub structural_id: Option<String>,
    pub datatype: Option<String>,
    pub value: Option<Value>,
    pub nested_attrs: BTreeMap<String, AttributeValue>,
    pub nested_attr_order: Vec<String>,
    pub object_members: BTreeMap<String, AttributeValue>,
    pub object_member_order: Vec<String>,
    pub span: Option<Span>,
}

impl AttributeValue {
    pub(crate) fn datatype_value(&self) -> &Value {
        // An authored bare attribute object uses the member map, even when empty.
        // Datatype checks only need its value kind.
        static OBJECT: Value = Value::ObjectNode {
            bindings: Vec::new(),
        };
        self.value.as_ref().unwrap_or(&OBJECT)
    }

    #[must_use]
    pub fn leaf() -> Self {
        Self {
            structural_id: None,
            datatype: None,
            value: None,
            nested_attrs: BTreeMap::new(),
            nested_attr_order: Vec::new(),
            object_members: BTreeMap::new(),
            object_member_order: Vec::new(),
            span: None,
        }
    }

    #[must_use]
    pub fn with_nested_attrs(
        nested_attrs: BTreeMap<String, AttributeValue>,
        nested_attr_order: Vec<String>,
    ) -> Self {
        Self {
            structural_id: None,
            datatype: None,
            value: None,
            nested_attrs,
            nested_attr_order,
            object_members: BTreeMap::new(),
            object_member_order: Vec::new(),
            span: None,
        }
    }

    #[must_use]
    pub fn with_object_members(
        object_members: BTreeMap<String, AttributeValue>,
        object_member_order: Vec<String>,
    ) -> Self {
        Self {
            structural_id: None,
            datatype: None,
            value: None,
            nested_attrs: BTreeMap::new(),
            nested_attr_order: Vec::new(),
            object_members,
            object_member_order,
            span: None,
        }
    }

    #[must_use]
    pub fn with_parts(
        structural_id: Option<String>,
        datatype: Option<String>,
        value: Option<Value>,
        nested_attrs: BTreeMap<String, AttributeValue>,
        nested_attr_order: Vec<String>,
        object_members: BTreeMap<String, AttributeValue>,
        object_member_order: Vec<String>,
    ) -> Self {
        Self {
            structural_id,
            datatype,
            value,
            nested_attrs,
            nested_attr_order,
            object_members,
            object_member_order,
            span: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binding {
    pub key: String,
    pub is_header: bool,
    pub structural_id: Option<String>,
    pub datatype: Option<String>,
    pub attributes: BTreeMap<String, AttributeValue>,
    pub attribute_order: Vec<String>,
    pub value: Value,
    pub span: Span,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssignmentEvent {
    pub path: CanonicalPath,
    pub key: String,
    pub source_plane: SourcePlane,
    pub structural_id: Option<String>,
    pub datatype: Option<String>,
    pub annotations: BTreeMap<String, AttributeValue>,
    pub annotation_order: Vec<String>,
    pub value: Value,
    pub span: Span,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SourcePlane {
    Header,
    Body,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BindingProjection {
    pub path: String,
    pub datatype: Option<String>,
    pub kind: &'static str,
}

impl AsRef<str> for BindingProjection {
    fn as_ref(&self) -> &str {
        &self.path
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct HeaderFields {
    pub fields: BTreeMap<String, Value>,
    pub order: Vec<String>,
    pub spans: BTreeMap<String, Span>,
    pub datatypes: BTreeMap<String, String>,
    /// Declared field occurrence identities, keyed like `fields` without `aeon:`.
    pub structural_ids: BTreeMap<String, String>,
}

impl HeaderFields {
    /// Canonical address of a retained header field.
    #[must_use]
    pub fn field_path(&self, key: &str) -> Option<CanonicalPath> {
        self.fields
            .contains_key(key)
            .then(|| CanonicalPath::header_root().member(key))
    }
}

impl fmt::Debug for HeaderFields {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut fields = formatter.debug_struct("HeaderFields");
        fields
            .field("fields", &self.fields)
            .field("order", &self.order)
            .field("spans", &self.spans)
            .field("datatypes", &self.datatypes);
        // Keep ordinary documents' existing diagnostic/debug observations stable.
        if !self.structural_ids.is_empty() {
            fields.field("structural_ids", &self.structural_ids);
        }
        fields.finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompileResult {
    pub source: String,
    pub events: Vec<AssignmentEvent>,
    pub errors: Vec<Diagnostic>,
    pub warnings: Vec<Diagnostic>,
    pub bindings: Vec<BindingProjection>,
    pub header: Option<HeaderFields>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct PhaseTiming {
    pub parse_ns: u128,
    pub lower_header_ns: u128,
    pub flatten_ns: u128,
    pub datatype_validation_ns: u128,
    pub reference_validation_ns: u128,
    pub mode_validation_ns: u128,
}

#[must_use]
pub fn compile(input: &str, options: CompileOptions) -> CompileResult {
    let mut compiler = Compiler::new(options);
    compiler
        .push_str(input)
        .expect("a new compiler must accept its initial UTF-8 input");
    compiler
        .finish()
        .expect("a compiler containing only validated UTF-8 must finish")
}

/// Compiles through the iterative Sofia parser for repository benchmarks.
///
/// This is not a stable parser-selection API. It is available only through the
/// `sofia-bench` feature used by the repository's migration benchmark.
#[cfg(feature = "sofia-bench")]
#[doc(hidden)]
#[must_use]
pub fn benchmark_compile_sofia(input: &str, options: CompileOptions) -> CompileResult {
    compile_sofia(input, options)
}

/// Compiles through the Sofia engine for feature-gated runtime adapters.
///
/// This is an internal integration boundary rather than a stable public
/// parser-selection API. Runtime packages opt in at build time so applications
/// cannot switch semantic engines per call.
#[cfg(feature = "sofia")]
#[doc(hidden)]
#[must_use]
pub fn compile_sofia(input: &str, options: CompileOptions) -> CompileResult {
    compile_sofia_owned(input.to_owned(), options)
}

/// Compiles an owned source string through Sofia without copying it first.
///
/// This is an internal runtime-adapter boundary, not a stable public parser
/// selection API.
#[cfg(feature = "sofia")]
#[doc(hidden)]
#[must_use]
pub fn compile_sofia_owned(input: String, options: CompileOptions) -> CompileResult {
    compile_owned_with_implementation(input, options, ParserImplementation::Sofia)
}

fn compile_owned(source: String, options: CompileOptions) -> CompileResult {
    match options.grammar {
        SourceGrammar::HeaderProse => header_prose::compile_owned(source, &options),
        SourceGrammar::Legacy => {
            compile_owned_with_implementation(source, options, ParserImplementation::Baseline)
        }
    }
}

fn compile_owned_with_implementation(
    source: String,
    options: CompileOptions,
    implementation: ParserImplementation,
) -> CompileResult {
    trace_compile("compile:start");
    let warnings = compile_portability_warnings(&options);
    if let Some(error) = input_size_diagnostic(&source, &options) {
        return failed_compile_result(source, warnings, vec![error]);
    }

    trace_compile(format!("compile:normalized bytes={}", source.len()));
    if implementation == ParserImplementation::Sofia {
        return progressive::compile_owned_sofia_streaming(source, options);
    }
    let parsed = parse_document_from_tokens_recovery_with_implementation(
        &source,
        ParserLimits::new(
            options.effective_max_value_nesting_depth(),
            options.max_attribute_depth,
            options.effective_max_clarifier_values(),
            options.max_generic_depth,
            options.max_generic_arguments,
            options.max_datatype_components,
        ),
        implementation,
    );
    compile_parsed(source, options, warnings, parsed)
}

pub(crate) fn compile_owned_sofia_whole(source: String, options: CompileOptions) -> CompileResult {
    let warnings = compile_portability_warnings(&options);
    let parsed = parse_document_from_tokens_recovery_with_implementation(
        &source,
        ParserLimits::new(
            options.effective_max_value_nesting_depth(),
            options.max_attribute_depth,
            options.effective_max_clarifier_values(),
            options.max_generic_depth,
            options.max_generic_arguments,
            options.max_datatype_components,
        ),
        ParserImplementation::Sofia,
    );
    compile_parsed(source, options, warnings, parsed)
}

#[allow(dead_code)]
fn compile_owned_incremental_sofia(
    source: String,
    options: CompileOptions,
) -> (CompileResult, bool, usize) {
    trace_compile("compile:incremental_sofia:start");
    let warnings = compile_portability_warnings(&options);
    if let Some(error) = input_size_diagnostic(&source, &options) {
        return (
            failed_compile_result(source, warnings, vec![error]),
            false,
            0,
        );
    }

    let mut frontend = IncrementalSofiaFrontend::new(&options);
    for scalar in source.chars() {
        frontend.push_str(scalar.encode_utf8(&mut [0; 4]));
    }
    let incremental = frontend.finish(&source);
    (
        compile_parsed(source, options, warnings, incremental.parsed),
        incremental.retention_fallback,
        incremental.peak_retained_token_bytes,
    )
}

fn input_size_diagnostic(source: &str, options: &CompileOptions) -> Option<Diagnostic> {
    input_size_diagnostic_for_len(source.len(), options)
}

pub(crate) fn input_size_diagnostic_for_len(
    actual_bytes: usize,
    options: &CompileOptions,
) -> Option<Diagnostic> {
    let max_bytes = options.max_input_bytes?;
    (actual_bytes > max_bytes).then(|| Diagnostic {
        code: String::from("INPUT_SIZE_EXCEEDED"),
        path: Some(String::from("$")),
        span: Some(Span::zero()),
        phase: Some(0),
        message: format!(
            "Input size {actual_bytes} bytes exceeds configured limit of {max_bytes} bytes"
        ),
    })
}

fn failed_compile_result(
    source: String,
    warnings: Vec<Diagnostic>,
    errors: Vec<Diagnostic>,
) -> CompileResult {
    CompileResult {
        source,
        events: Vec::new(),
        errors,
        warnings,
        bindings: Vec::new(),
        header: None,
    }
}

fn compile_parsed(
    source: String,
    options: CompileOptions,
    warnings: Vec<Diagnostic>,
    parsed: token_parser::ParseRecoveryResult,
) -> CompileResult {
    if !parsed.errors.is_empty() {
        return failed_compile_result(source, warnings, parsed.errors);
    }
    if let Some(error) = validate_source_resource_limits(&source, &parsed.bindings, &options) {
        return failed_compile_result(source, warnings, vec![error]);
    }
    trace_compile(format!("compile:parsed bindings={}", parsed.bindings.len()));
    finalize_compile(source, parsed.bindings, options)
}

pub fn benchmark_validation_phases(
    input: &str,
    options: CompileOptions,
) -> Result<PhaseTiming, Diagnostic> {
    benchmark_validation_phases_with_implementation(input, options, ParserImplementation::Baseline)
}

/// Measures the iterative Sofia parser and shared validation phases.
///
/// This is diagnostic instrumentation rather than a stable parser-selection
/// API. It is available only to the repository performance harness.
#[cfg(feature = "sofia-bench")]
#[doc(hidden)]
pub fn benchmark_sofia_validation_phases(
    input: &str,
    options: CompileOptions,
) -> Result<PhaseTiming, Diagnostic> {
    benchmark_validation_phases_with_implementation(input, options, ParserImplementation::Sofia)
}

fn benchmark_validation_phases_with_implementation(
    input: &str,
    options: CompileOptions,
    implementation: ParserImplementation,
) -> Result<PhaseTiming, Diagnostic> {
    let source = strip_preamble(&strip_leading_bom(input));
    let parse_start = std::time::Instant::now();
    let parsed = parse_document_from_tokens_with_implementation(
        &source,
        ParserLimits::new(
            options.effective_max_value_nesting_depth(),
            options.max_attribute_depth,
            options.effective_max_clarifier_values(),
            options.max_generic_depth,
            options.max_generic_arguments,
            options.max_datatype_components,
        ),
        implementation,
    )?;
    let parse_ns = parse_start.elapsed().as_nanos();

    let lower_header_start = std::time::Instant::now();
    let lowered = lower_header(parsed)?;
    let lower_header_ns = lower_header_start.elapsed().as_nanos();

    let flatten_start = std::time::Instant::now();
    let flattened = flatten_validation_document(
        &lowered,
        &CanonicalPath::root(),
        options.shallow_event_values,
    );
    let mut datatype_errors = Vec::new();
    let event_lookup = build_validation_event_lookup(&flattened.events, &mut datatype_errors);
    let flatten_ns = flatten_start.elapsed().as_nanos();

    let datatype_start = std::time::Instant::now();
    validate_datatypes_light(
        &flattened.events,
        &event_lookup,
        &lowered,
        options.mode,
        options.datatype_policy,
        options.effective_max_clarifier_values(),
        options.max_generic_depth,
        selected_datatype_profile(&options, &lowered),
        &mut datatype_errors,
    );
    let datatype_validation_ns = datatype_start.elapsed().as_nanos();

    let reference_start = std::time::Instant::now();
    let mut reference_errors = Vec::new();
    validate_compact_reference_steps(
        &flattened.reference_steps,
        &flattened.reference_targets,
        options.max_attribute_depth,
        &mut reference_errors,
    );
    let reference_validation_ns = reference_start.elapsed().as_nanos();

    let mode_start = std::time::Instant::now();
    let mut mode_errors = Vec::new();
    validate_typed_mode_rules(&lowered, options.mode, &mut mode_errors);
    let mode_validation_ns = mode_start.elapsed().as_nanos();

    Ok(PhaseTiming {
        parse_ns,
        lower_header_ns,
        flatten_ns,
        datatype_validation_ns,
        reference_validation_ns,
        mode_validation_ns,
    })
}

pub fn benchmark_token_parse(input: &str) -> Result<(), Diagnostic> {
    let source = strip_preamble(&strip_leading_bom(input));
    let defaults = CompileOptions::default();
    token_parser::parse_document_from_tokens(
        &source,
        defaults.effective_max_value_nesting_depth(),
        defaults.max_attribute_depth,
        defaults.effective_max_clarifier_values(),
        defaults.max_generic_depth,
        defaults.max_generic_arguments,
        defaults.max_datatype_components,
    )
    .map(|_| ())
}

#[cfg(any(test, feature = "sofia-fuzz"))]
fn drop_parser_bindings_iteratively(bindings: Vec<Binding>) {
    enum WorkItem {
        Binding(Binding),
        Value(Value),
        Attribute(AttributeValue),
    }

    let mut work = bindings
        .into_iter()
        .map(WorkItem::Binding)
        .collect::<Vec<_>>();
    while let Some(item) = work.pop() {
        match item {
            WorkItem::Binding(Binding {
                attributes, value, ..
            }) => {
                work.extend(attributes.into_values().map(WorkItem::Attribute));
                work.push(WorkItem::Value(value));
            }
            WorkItem::Attribute(AttributeValue {
                value,
                nested_attrs,
                object_members,
                ..
            }) => {
                work.extend(nested_attrs.into_values().map(WorkItem::Attribute));
                work.extend(object_members.into_values().map(WorkItem::Attribute));
                if let Some(value) = value {
                    work.push(WorkItem::Value(value));
                }
            }
            WorkItem::Value(Value::TypedValue {
                attributes, value, ..
            }) => {
                work.extend(attributes.into_values().map(WorkItem::Attribute));
                work.push(WorkItem::Value(*value));
            }
            WorkItem::Value(Value::NodeLiteral {
                attributes,
                children,
                ..
            }) => {
                for attributes in attributes {
                    work.extend(attributes.into_values().map(WorkItem::Attribute));
                }
                work.extend(children.into_iter().map(WorkItem::Value));
            }
            WorkItem::Value(Value::ListNode { items })
            | WorkItem::Value(Value::TupleLiteral { items }) => {
                work.extend(items.into_iter().map(WorkItem::Value));
            }
            WorkItem::Value(Value::ObjectNode { bindings }) => {
                work.extend(bindings.into_iter().map(WorkItem::Binding));
            }
            WorkItem::Value(_) => {}
        }
    }
}

/// Exercises the Sofia parser's strict and recovery paths for fuzzing.
///
/// This is not a stable parser-selection API. It is available only through the
/// `sofia-fuzz` feature used by the repository's dedicated fuzz crate.
#[cfg(feature = "sofia-fuzz")]
#[doc(hidden)]
pub fn fuzz_sofia_token_parse(input: &str) {
    let source = strip_preamble(&strip_leading_bom(input));
    let defaults = CompileOptions::default();
    let limits = ParserLimits::new(
        defaults.effective_max_value_nesting_depth(),
        defaults.max_attribute_depth,
        defaults.effective_max_clarifier_values(),
        defaults.max_generic_depth,
        defaults.max_generic_arguments,
        defaults.max_datatype_components,
    );

    if let Ok(bindings) = token_parser::parse_document_from_tokens_with_implementation(
        &source,
        limits,
        ParserImplementation::Sofia,
    ) {
        drop_parser_bindings_iteratively(bindings);
    }

    let recovery = parse_document_from_tokens_recovery_with_implementation(
        &source,
        limits,
        ParserImplementation::Sofia,
    );
    drop_parser_bindings_iteratively(recovery.bindings);
}

/// Exercises incremental UTF-8, lexer, parser, and lifecycle schedules for fuzzing.
///
/// This is not a stable incremental API. It is available only through the
/// `sofia-fuzz` feature used by the repository's dedicated fuzz crate.
#[cfg(feature = "sofia-fuzz")]
#[doc(hidden)]
pub fn fuzz_sofia_incremental(data: &[u8]) {
    const MAX_INPUT_BYTES: usize = 1 << 20;
    if data.len() > MAX_INPUT_BYTES {
        return;
    }

    let defaults = CompileOptions::default();
    let limits = ParserLimits::new(
        defaults.effective_max_value_nesting_depth(),
        defaults.max_attribute_depth,
        defaults.effective_max_clarifier_values(),
        defaults.max_generic_depth,
        defaults.max_generic_arguments,
        defaults.max_datatype_components,
    );
    token_parser::fuzz_sofia_incremental_session(data, limits);
}

fn finalize_compile(
    source: String,
    bindings: Vec<Binding>,
    options: CompileOptions,
) -> CompileResult {
    let warnings = compile_portability_warnings(&options);
    trace_compile("compile:finalize:start");
    // Check the authored tree before header lowering can discard envelope
    // metadata. Pass these diagnostics through the compact path unchanged.
    let mut errors = Vec::new();
    let has_nested_duplicate_keys = validate_duplicate_object_member_keys(&bindings, &mut errors);
    let mut header_head_claims = Vec::new();
    for binding in bindings
        .iter()
        .filter(|binding| binding.is_header && binding.key == "aeon:header")
    {
        flatten::append_structured_header_head_references(binding, &mut header_head_claims);
    }
    let bindings = match lower_header(bindings) {
        Ok(bindings) => bindings,
        Err(error) => {
            trace_compile(format!("compile:lower_header_error code={}", error.code));
            return CompileResult {
                source,
                events: Vec::new(),
                errors: vec![error],
                warnings,
                bindings: Vec::new(),
                header: None,
            };
        }
    };
    validate_compact_reference_steps(
        &header_head_claims,
        &Default::default(),
        options.max_attribute_depth,
        &mut errors,
    );
    let root = CanonicalPath::root();
    let has_top_level_duplicate_paths =
        validation::top_level_canonical_paths_have_duplicates(&bindings);
    let validation_only = options.shallow_event_values
        && !options.emit_binding_projections
        && !options.include_header
        && !options.include_event_annotations
        && !options.recovery;
    if validation_only {
        trace_compile("compile:validation_only");
        return validate_only_compile(source, bindings, options, &root, warnings, errors);
    }
    trace_compile("compile:flatten_document");
    let mut flattened = flatten_document(
        &bindings,
        &root,
        options.shallow_event_values,
        options.emit_binding_projections,
        options.include_event_annotations,
    );
    if options.emit_binding_projections {
        materialize_binding_projection_paths(&mut flattened);
    }
    let event_path_error = if options.emit_binding_projections {
        validate_event_path_limits(&flattened.events, &flattened.bindings, &options)
    } else {
        validate_event_path_limits(&flattened.events, &flattened.rendered_event_paths, &options)
    };
    if let Some(error) = event_path_error {
        errors.push(error);
    }
    if let Some(max_events) = options.max_events
        && flattened.events.len() > max_events
    {
        return CompileResult {
            source,
            events: Vec::new(),
            errors: vec![event_count_exceeded_error(
                flattened.events.len(),
                max_events,
            )],
            warnings,
            bindings: Vec::new(),
            header: options
                .include_header
                .then(|| extract_header_fields(&bindings)),
        };
    }
    // Unique binding keys and generated sequence indexes imply unique
    // canonical event paths. Preserve the full scan only when the earlier AST
    // checks found a scope that recovery or diagnostics must reconcile.
    if has_nested_duplicate_keys || has_top_level_duplicate_paths {
        validate_duplicate_canonical_paths(&mut flattened, options.recovery, &mut errors);
    }
    let indexes = if flattened.reference_steps.is_empty() {
        validation::ValidationIndexes::default()
    } else {
        build_validation_indexes(&flattened)
    };
    let header = options
        .include_header
        .then(|| extract_header_fields(&bindings));

    let datatype_profile = selected_datatype_profile(&options, &bindings);
    if options.emit_binding_projections {
        validate_datatypes(
            &flattened.events,
            &flattened.bindings,
            &indexes.event_lookup,
            &bindings,
            options.mode,
            options.datatype_policy,
            options.effective_max_clarifier_values(),
            options.max_generic_depth,
            options.recovery,
            datatype_profile,
            &mut errors,
        );
    } else {
        validate_datatypes(
            &flattened.events,
            &flattened.rendered_event_paths,
            &indexes.event_lookup,
            &bindings,
            options.mode,
            options.datatype_policy,
            options.effective_max_clarifier_values(),
            options.max_generic_depth,
            options.recovery,
            datatype_profile,
            &mut errors,
        );
    }
    if let Some(profile) = datatype_profile {
        if options.emit_binding_projections {
            validate_profile_event_datatypes(
                profile,
                &flattened.events,
                &flattened.bindings,
                &mut errors,
            );
        } else {
            validate_profile_event_datatypes(
                profile,
                &flattened.events,
                &flattened.rendered_event_paths,
                &mut errors,
            );
        }
        validate_profile_unprojected_datatypes(profile, &bindings, &mut errors, None);
    }
    validate_compact_reference_steps(
        &flattened.reference_steps,
        &flattened.reference_targets,
        options.max_attribute_depth,
        &mut errors,
    );
    validate_typed_mode_rules(&bindings, options.mode, &mut errors);
    trace_compile(format!(
        "compile:finalize:done events={} errors={}",
        flattened.events.len(),
        errors.len()
    ));

    if !errors.is_empty() && !options.recovery {
        return CompileResult {
            source,
            events: Vec::new(),
            errors,
            warnings,
            bindings: Vec::new(),
            header,
        };
    }

    CompileResult {
        source,
        events: flattened.events,
        errors,
        warnings,
        bindings: flattened.bindings,
        header,
    }
}

fn materialize_binding_projection_paths(flattened: &mut flatten::FlattenedDocument) {
    if flattened.bindings.is_empty() {
        return;
    }
    debug_assert_eq!(
        flattened.bindings.len(),
        flattened.rendered_event_paths.len()
    );
    let rendered_event_paths = std::mem::take(&mut flattened.rendered_event_paths);
    for (binding, path) in flattened.bindings.iter_mut().zip(rendered_event_paths) {
        binding.path = path;
    }
}

fn validate_only_compile(
    source: String,
    bindings: Vec<Binding>,
    options: CompileOptions,
    root: &CanonicalPath,
    warnings: Vec<Diagnostic>,
    mut errors: Vec<Diagnostic>,
) -> CompileResult {
    trace_compile("compile:validation_only:flatten");
    let flattened = flatten_validation_document(&bindings, root, options.shallow_event_values);
    if let Some(max_events) = options.max_events
        && flattened.events.len() > max_events
    {
        return CompileResult {
            source,
            events: Vec::new(),
            errors: vec![event_count_exceeded_error(
                flattened.events.len(),
                max_events,
            )],
            warnings,
            bindings: Vec::new(),
            header: None,
        };
    }
    trace_compile(format!(
        "compile:validation_only:flattened events={} ref_steps={} ref_targets={}",
        flattened.events.len(),
        flattened.reference_steps.len(),
        flattened.reference_targets.len()
    ));
    trace_compile("compile:validation_only:event_lookup");
    let event_lookup = build_validation_event_lookup(&flattened.events, &mut errors);
    trace_compile("compile:validation_only:datatypes");
    let datatype_profile = selected_datatype_profile(&options, &bindings);
    validate_datatypes_light(
        &flattened.events,
        &event_lookup,
        &bindings,
        options.mode,
        options.datatype_policy,
        options.effective_max_clarifier_values(),
        options.max_generic_depth,
        datatype_profile,
        &mut errors,
    );
    if let Some(profile) = datatype_profile {
        validate_profile_validation_datatypes(profile, &flattened.events, &mut errors);
        validate_profile_unprojected_datatypes(profile, &bindings, &mut errors, None);
    }
    trace_compile("compile:validation_only:references");
    validate_compact_reference_steps(
        &flattened.reference_steps,
        &flattened.reference_targets,
        options.max_attribute_depth,
        &mut errors,
    );
    trace_compile("compile:validation_only:mode");
    validate_typed_mode_rules(&bindings, options.mode, &mut errors);
    trace_compile(format!(
        "compile:validation_only:done errors={}",
        errors.len()
    ));

    CompileResult {
        source,
        events: Vec::new(),
        errors,
        warnings,
        bindings: Vec::new(),
        header: None,
    }
}

pub(crate) const AEON_GP_PROFILE_ID: &str = "aeon.gp.profile.v1";
pub(crate) const SET_TO_ELEVEN_PROFILE_ID: &str = "set.to.eleven.v1";

#[derive(Clone, Copy, PartialEq, Eq)]
enum GpDatatypePosition {
    Binding,
    NodeDeclaration,
    Argument,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum GpClarifierValue {
    String,
    Number(String),
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct GpDatatypeSurface {
    name: String,
    args: Vec<GpDatatypeSurface>,
    clarifiers: Option<Vec<GpClarifierValue>>,
}

fn selected_datatype_profile<'a>(
    options: &'a CompileOptions,
    bindings: &[Binding],
) -> Option<DatatypeProfile<'a>> {
    options.loaded_datatype_profile().or_else(|| {
        uses_gp_profile(options.profile.as_deref(), bindings).then_some(DatatypeProfile::BuiltinGp)
    })
}

fn uses_gp_profile(option_profile: Option<&str>, bindings: &[Binding]) -> bool {
    match option_profile {
        Some(AEON_GP_PROFILE_ID) => return true,
        Some(SET_TO_ELEVEN_PROFILE_ID) => return false,
        _ => {}
    }
    bindings.iter().any(|binding| {
        binding.is_header
            && binding.key == "aeon:profile"
            && matches!(
                &binding.value,
                Value::StringLiteral { value, .. } if value == AEON_GP_PROFILE_ID
            )
    })
}

fn datatype_has_generic_args(datatype: &str) -> bool {
    datatype
        .find(['<', '['])
        .is_some_and(|index| datatype.as_bytes()[index] == b'<')
}

pub(crate) fn validate_profile_event_datatypes<P: AsRef<str>>(
    profile: DatatypeProfile<'_>,
    events: &[AssignmentEvent],
    rendered_paths: &[P],
    errors: &mut Vec<Diagnostic>,
) {
    for (index, event) in events.iter().enumerate() {
        let Some(datatype) = event.datatype.as_deref() else {
            continue;
        };
        let rendered_path = rendered_paths
            .get(index)
            .map(|path| path.as_ref().to_owned())
            .unwrap_or_else(|| format_path(&event.path));
        validate_profile_authored_datatype(
            profile,
            datatype,
            &rendered_path,
            event.span,
            errors,
            Some(&event.value),
            if matches!(&event.value, Value::NodeLiteral { .. }) {
                GpDatatypePosition::NodeDeclaration
            } else {
                GpDatatypePosition::Binding
            },
        );
    }
}

fn validate_profile_validation_datatypes(
    profile: DatatypeProfile<'_>,
    events: &[ValidationEvent<'_>],
    errors: &mut Vec<Diagnostic>,
) {
    for event in events {
        let Some(datatype) = event.datatype.as_deref() else {
            continue;
        };
        validate_profile_authored_datatype(
            profile,
            datatype,
            &event.path,
            event.span,
            errors,
            Some(event.value),
            if matches!(&event.value, Value::NodeLiteral { .. }) {
                GpDatatypePosition::NodeDeclaration
            } else {
                GpDatatypePosition::Binding
            },
        );
    }
}

fn validate_profile_authored_datatype(
    profile: DatatypeProfile<'_>,
    datatype: &str,
    path: &str,
    span: Span,
    errors: &mut Vec<Diagnostic>,
    value: Option<&Value>,
    position: GpDatatypePosition,
) {
    // Core rejects the intrinsic datatype claim before GP can inspect the node.
    if position == GpDatatypePosition::NodeDeclaration
        && profile
            .custom_value_error(datatype, "NodeLiteral", path)
            .is_some()
    {
        return;
    }
    if let Some(surface) = parse_gp_datatype_surface(datatype) {
        validate_profile_datatype_surface(
            profile,
            &surface,
            path,
            span,
            errors,
            value.is_some_and(gp_custom_clarifier_literal),
            position,
        );
    }
}

fn validate_profile_datatype_surface(
    profile: DatatypeProfile<'_>,
    datatype: &GpDatatypeSurface,
    rendered_path: &str,
    span: Span,
    errors: &mut Vec<Diagnostic>,
    custom_clarifier_literal: bool,
    position: GpDatatypePosition,
) {
    let name = datatype.name.as_str();
    if !datatype.args.is_empty() && profile.enforces_generic_admission() {
        let message = if position == GpDatatypePosition::NodeDeclaration
            && !profile.allows_node_head_generic(name)
        {
            Some(match profile {
                DatatypeProfile::BuiltinGp => {
                    "Profile only allows generic arguments on node declaration datatype :node"
                        .to_owned()
                }
                DatatypeProfile::Loaded(..) => format!(
                    "Profile does not allow generic arguments on node declaration datatype ':{name}'"
                ),
            })
        } else if position == GpDatatypePosition::Binding
            && name == "node"
            && datatype
                .args
                .iter()
                .any(|arg| !profile.allows_binding_node_argument(&arg.name))
        {
            Some(match profile {
                DatatypeProfile::BuiltinGp => "Profile binding datatype :node accepts only node or custom datatype arguments",
                DatatypeProfile::Loaded(..) => "Profile does not allow this reserved generic argument on binding datatype :node",
            }.to_owned())
        } else if (validation::is_reserved_datatype(name) && !profile.allows_reserved_generic(name))
            || (!validation::is_reserved_datatype(name) && !profile.allows_custom_generic())
        {
            Some(format!(
                "Profile does not allow generic arguments on datatype ':{name}'"
            ))
        } else {
            None
        };
        if let Some(message) = message {
            errors.push(
                Diagnostic::new("PROFILE_DATATYPE_GENERIC_NOT_ALLOWED", message)
                    .at_path(rendered_path)
                    .with_span(span),
            );
        }
    }

    if let Some(clarifiers) = &datatype.clarifiers {
        match profile.clarifier_rule(name) {
            _ if position == GpDatatypePosition::NodeDeclaration => {
                errors.push(
                    Diagnostic::new(
                        "PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED",
                        "Profile does not allow clarifiers on node declaration datatypes",
                    )
                    .at_path(rendered_path)
                    .with_span(span),
                );
            }
            Some(ClarifierRule::RadixBase) => {
                if !valid_radix_base_clarifiers(clarifiers) {
                    errors.push(
                        Diagnostic::new(
                            "PROFILE_DATATYPE_CLARIFIER_INVALID",
                            format!(
                                "Profile datatype ':{}' expects exactly one integral radix-base clarifier from 2 to 64",
                                datatype.name
                            ),
                        )
                        .at_path(rendered_path)
                        .with_span(span),
                    );
                }
            }
            Some(ClarifierRule::SeparatorChars) => {
                if clarifiers.is_empty()
                    || clarifiers
                        .iter()
                        .any(|value| !matches!(value, GpClarifierValue::String))
                {
                    errors.push(
                        Diagnostic::new(
                            "PROFILE_DATATYPE_CLARIFIER_INVALID",
                            format!(
                                "Profile datatype ':{}' expects string separator-character clarifiers",
                                datatype.name
                            ),
                        )
                        .at_path(rendered_path)
                        .with_span(span),
                    );
                }
            }
            Some(ClarifierRule::EncodingName) => {
                if clarifiers.len() != 1
                    || !matches!(clarifiers.first(), Some(GpClarifierValue::String))
                {
                    errors.push(
                        Diagnostic::new(
                            "PROFILE_DATATYPE_CLARIFIER_INVALID",
                            format!(
                                "Profile datatype ':{}' expects exactly one string encoding-name clarifier",
                                datatype.name
                            ),
                        )
                        .at_path(rendered_path)
                        .with_span(span),
                    );
                }
            }
            None if custom_clarifier_literal
                && profile.allows_undeclared_literal_clarifier(name) => {}
            Some(ClarifierRule::None) | None => {
                errors.push(
                    Diagnostic::new(
                        "PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED",
                        format!(
                            "Profile does not allow clarifiers on datatype ':{}'",
                            datatype.name
                        ),
                    )
                    .at_path(rendered_path)
                    .with_span(span),
                );
            }
        }
    }

    for arg in &datatype.args {
        validate_profile_datatype_surface(
            profile,
            arg,
            rendered_path,
            span,
            errors,
            false,
            GpDatatypePosition::Argument,
        );
    }
}

fn gp_custom_clarifier_literal(value: &Value) -> bool {
    match value {
        Value::SeparatorLiteral { .. } | Value::RadixLiteral { .. } => true,
        Value::TypedValue { value, .. } => gp_custom_clarifier_literal(value),
        _ => false,
    }
}

fn gp_datatype_clarifier_rule(name: &str) -> Option<ClarifierRule> {
    match name {
        "decimal" | "radix16" | "kadot" | "symbol" => Some(ClarifierRule::None),
        "radix" => Some(ClarifierRule::RadixBase),
        "sep" | "separator" => Some(ClarifierRule::SeparatorChars),
        "encoding" | "inline" | "embed" => Some(ClarifierRule::EncodingName),
        _ => None,
    }
}

fn valid_radix_base_clarifiers(clarifiers: &[GpClarifierValue]) -> bool {
    let [GpClarifierValue::Number(raw)] = clarifiers else {
        return false;
    };
    radix_base_from_number(raw).is_some()
}

fn parse_gp_datatype_surface(input: &str) -> Option<GpDatatypeSurface> {
    let source = input.trim();
    let (name, mut index) = parse_gp_datatype_name(source, 0)?;
    index = skip_gp_whitespace(source, index);

    let mut args = Vec::new();
    if source[index..].starts_with('<') {
        let end = find_gp_matching_delimiter(source, index, '<', '>')?;
        let inner = &source[index + 1..end];
        for part in split_gp_top_level(inner, ',') {
            let part = part.trim();
            if !part.is_empty() {
                args.push(parse_gp_datatype_surface(part)?);
            }
        }
        index = skip_gp_whitespace(source, end + 1);
    }

    let clarifiers = if source[index..].starts_with('[') {
        let end = find_gp_matching_delimiter(source, index, '[', ']')?;
        let values = parse_gp_clarifier_values(&source[index + 1..end])?;
        index = skip_gp_whitespace(source, end + 1);
        Some(values)
    } else {
        None
    };

    if index != source.len() {
        return None;
    }

    Some(GpDatatypeSurface {
        name,
        args,
        clarifiers,
    })
}

fn parse_gp_datatype_name(source: &str, start: usize) -> Option<(String, usize)> {
    let mut chars = source[start..].char_indices();
    let (_, first) = chars.next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    let mut end = start + first.len_utf8();
    for (offset, ch) in chars {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            end = start + offset + ch.len_utf8();
        } else {
            break;
        }
    }
    Some((source[start..end].to_owned(), end))
}

fn parse_gp_clarifier_values(input: &str) -> Option<Vec<GpClarifierValue>> {
    let mut values = Vec::new();
    let mut index = skip_gp_whitespace(input, 0);
    if index == input.len() {
        return Some(values);
    }

    while index < input.len() {
        let (value, next_index) = parse_gp_clarifier_value(input, index)?;
        values.push(value);
        index = skip_gp_whitespace(input, next_index);
        if index == input.len() {
            break;
        }
        if input[index..].starts_with(',') {
            index = skip_gp_whitespace(input, index + 1);
            continue;
        }
        return None;
    }

    Some(values)
}

fn parse_gp_clarifier_value(input: &str, start: usize) -> Option<(GpClarifierValue, usize)> {
    let ch = input[start..].chars().next()?;
    if matches!(ch, '"' | '\'' | '`') {
        let end = scan_gp_quoted(input, start, ch)?;
        return Some((GpClarifierValue::String, end));
    }

    let mut end = start;
    for (offset, ch) in input[start..].char_indices() {
        if ch == ',' {
            break;
        }
        end = start + offset + ch.len_utf8();
    }
    let raw = input[start..end].trim();
    if raw.is_empty() {
        return None;
    }
    let is_number_like = raw
        .chars()
        .all(|ch| ch.is_ascii_digit() || matches!(ch, '+' | '-' | '_' | '.' | 'e' | 'E'));
    if is_number_like && raw.chars().any(|ch| ch.is_ascii_digit()) {
        Some((GpClarifierValue::Number(raw.to_owned()), end))
    } else {
        Some((GpClarifierValue::Other, end))
    }
}

fn scan_gp_quoted(input: &str, start: usize, quote: char) -> Option<usize> {
    let mut escaped = false;
    for (offset, ch) in input[start + quote.len_utf8()..].char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == quote {
            return Some(start + quote.len_utf8() + offset + quote.len_utf8());
        }
    }
    None
}

fn find_gp_matching_delimiter(
    source: &str,
    start: usize,
    open: char,
    close: char,
) -> Option<usize> {
    let mut depth = 0usize;
    let mut quoted: Option<char> = None;
    let mut escaped = false;
    for (offset, ch) in source[start..].char_indices() {
        if let Some(quote) = quoted {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == quote {
                quoted = None;
            }
            continue;
        }
        if matches!(ch, '"' | '\'' | '`') {
            quoted = Some(ch);
            continue;
        }
        if ch == open {
            depth += 1;
        } else if ch == close {
            depth = depth.checked_sub(1)?;
            if depth == 0 {
                return Some(start + offset);
            }
        }
    }
    None
}

fn split_gp_top_level(input: &str, delimiter: char) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0usize;
    let mut angle_depth = 0usize;
    let mut square_depth = 0usize;
    let mut quoted: Option<char> = None;
    let mut escaped = false;

    for (offset, ch) in input.char_indices() {
        if let Some(quote) = quoted {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == quote {
                quoted = None;
            }
            continue;
        }
        match ch {
            '"' | '\'' | '`' => quoted = Some(ch),
            '<' => angle_depth += 1,
            '>' => angle_depth = angle_depth.saturating_sub(1),
            '[' => square_depth += 1,
            ']' => square_depth = square_depth.saturating_sub(1),
            _ if ch == delimiter && angle_depth == 0 && square_depth == 0 => {
                parts.push(&input[start..offset]);
                start = offset + ch.len_utf8();
            }
            _ => {}
        }
    }
    parts.push(&input[start..]);
    parts
}

fn skip_gp_whitespace(source: &str, mut index: usize) -> usize {
    while index < source.len() {
        let Some(ch) = source[index..].chars().next() else {
            break;
        };
        if !ch.is_whitespace() {
            break;
        }
        index += ch.len_utf8();
    }
    index
}

pub(crate) fn compile_portability_warnings(options: &CompileOptions) -> Vec<Diagnostic> {
    let defaults = CompileOptions::default();
    let mut warnings = Vec::new();
    warn_if_above(
        &mut warnings,
        "AEON_NON_PORTABLE_POLICY_DEPTH",
        "max_attribute_depth",
        options.max_attribute_depth,
        8,
        defaults.max_attribute_depth,
    );
    warn_if_above(
        &mut warnings,
        "AEON_NON_PORTABLE_POLICY_DEPTH",
        "max_clarifier_values",
        options.effective_max_clarifier_values(),
        8,
        defaults.effective_max_clarifier_values(),
    );
    warn_if_above(
        &mut warnings,
        "AEON_NON_PORTABLE_POLICY_DEPTH",
        "max_generic_depth",
        options.max_generic_depth,
        8,
        defaults.max_generic_depth,
    );
    warn_if_above(
        &mut warnings,
        "AEON_NON_PORTABLE_CONTAINER_NESTING_DEPTH",
        "max_value_nesting_depth",
        options.effective_max_value_nesting_depth(),
        64,
        defaults.effective_max_value_nesting_depth(),
    );
    if let Some(max_events) = options.max_events {
        warn_if_above(
            &mut warnings,
            "AEON_NON_PORTABLE_EVENT_BUDGET",
            "max_events",
            max_events,
            100_000,
            defaults.max_events.unwrap_or(0),
        );
    }
    warnings
}

fn warn_if_above(
    warnings: &mut Vec<Diagnostic>,
    code: &str,
    policy: &str,
    observed: usize,
    portable_floor: usize,
    default_value: usize,
) {
    if observed == default_value || observed <= portable_floor {
        return;
    }
    warnings.push(Diagnostic {
        code: String::from(code),
        path: Some(String::from("$")),
        span: None,
        phase: None,
        message: format!("{policy} {observed} exceeds the AEON v1 portable floor {portable_floor}"),
    });
}

fn event_count_exceeded_error(actual_events: usize, max_events: usize) -> Diagnostic {
    Diagnostic {
        code: String::from("EVENT_COUNT_EXCEEDED"),
        path: Some(String::from("$")),
        span: Some(Span::zero()),
        phase: Some(4),
        message: format!("Event count {actual_events} exceeds configured limit of {max_events}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // These fixtures compare the historical baseline and Sofia engines.
    use super::legacy::{compile, parse_document};

    #[cfg(feature = "sofia")]
    #[test]
    fn owned_sofia_entrypoint_matches_borrowed_source() {
        let source = "first:int32 = 1\nitems = [2, 3]\ncopy = ~first\n";
        assert_eq!(
            compile_sofia(source, CompileOptions::default()),
            compile_sofia_owned(source.to_owned(), CompileOptions::default()),
        );
    }

    #[cfg(feature = "sofia-bench")]
    #[test]
    fn phase_benchmark_supports_sofia_parser_selection() {
        let source = "first:int32 = 1\nsecond = [2, 3, 4]\ncopy = ~first\n";
        let options = CompileOptions::default();
        let timing = benchmark_sofia_validation_phases(source, options.clone())
            .expect("valid input should produce Sofia phase timings");
        assert_ne!(timing, PhaseTiming::default());

        let malformed = "first = [1 2]";
        let baseline_error = benchmark_validation_phases(malformed, options.clone())
            .expect_err("malformed input should fail baseline phase timing");
        let sofia_error = benchmark_sofia_validation_phases(malformed, options)
            .expect_err("malformed input should fail Sofia phase timing");
        assert_eq!(sofia_error, baseline_error);
    }

    #[derive(Clone, Copy)]
    struct DiagnosticExpectation<'a> {
        code: &'a str,
        path: Option<&'a str>,
        phase: Option<u8>,
        has_span: bool,
    }

    fn assert_compile_diagnostic_parity(
        name: &str,
        source: &str,
        options: CompileOptions,
        expected: &[DiagnosticExpectation<'_>],
    ) -> CompileResult {
        let baseline = compile_owned_with_implementation(
            source.to_owned(),
            options.clone(),
            ParserImplementation::Baseline,
        );
        let sofia = compile_owned_with_implementation(
            source.to_owned(),
            options,
            ParserImplementation::Sofia,
        );
        assert_eq!(sofia, baseline, "complete diagnostic drift for {name}");
        assert_eq!(
            baseline.errors.len(),
            expected.len(),
            "unexpected diagnostic count for {name}: {:?}",
            baseline.errors,
        );
        for (diagnostic, expectation) in baseline.errors.iter().zip(expected) {
            assert_eq!(diagnostic.code, expectation.code, "code drift for {name}");
            assert_eq!(
                diagnostic.path.as_deref(),
                expectation.path,
                "path drift for {name}",
            );
            assert_eq!(
                diagnostic.phase, expectation.phase,
                "phase drift for {name}",
            );
            assert_eq!(
                diagnostic.span.is_some(),
                expectation.has_span,
                "span-presence drift for {name}",
            );
            assert!(
                !diagnostic.message.is_empty(),
                "diagnostic message must not be empty for {name}",
            );
        }
        baseline
    }

    fn configured_options(configure: impl FnOnce(&mut CompileOptions)) -> CompileOptions {
        let mut options = CompileOptions::default();
        configure(&mut options);
        options
    }

    fn assert_compile_resource_boundary(
        name: &str,
        source: &str,
        at_boundary: CompileOptions,
        beyond_boundary: CompileOptions,
        expected_code: &str,
        expected_phase: Option<u8>,
    ) {
        assert!(
            parse_document(source, &AeonCompileLimits::from(&at_boundary)).is_ok(),
            "native document must accept its boundary for {name}",
        );
        let native_errors = parse_document(source, &AeonCompileLimits::from(&beyond_boundary))
            .expect_err("native document must reject beyond its resource boundary");
        let baseline_at = compile_owned_with_implementation(
            source.to_owned(),
            at_boundary.clone(),
            ParserImplementation::Baseline,
        );
        let sofia_at = compile_owned_with_implementation(
            source.to_owned(),
            at_boundary,
            ParserImplementation::Sofia,
        );
        assert_eq!(
            sofia_at, baseline_at,
            "at-boundary compile drift for {name}",
        );
        assert!(
            baseline_at.errors.is_empty(),
            "{name} must accept its boundary: {:?}",
            baseline_at.errors,
        );

        let baseline_beyond = compile_owned_with_implementation(
            source.to_owned(),
            beyond_boundary.clone(),
            ParserImplementation::Baseline,
        );
        let sofia_beyond = compile_owned_with_implementation(
            source.to_owned(),
            beyond_boundary,
            ParserImplementation::Sofia,
        );
        assert_eq!(
            sofia_beyond, baseline_beyond,
            "beyond-boundary compile drift for {name}",
        );
        let diagnostic = baseline_beyond
            .errors
            .first()
            .unwrap_or_else(|| panic!("{name} must reject one unit beyond its boundary"));
        assert_eq!(diagnostic.code, expected_code, "code drift for {name}");
        let expected_path = (name != "max_structured_comment_characters").then_some("$");
        assert_eq!(
            diagnostic.path.as_deref(),
            expected_path,
            "path drift for {name}"
        );
        assert_eq!(diagnostic.phase, expected_phase, "phase drift for {name}");
        assert!(diagnostic.span.is_some(), "missing span for {name}");
        assert_eq!(
            native_errors[0], *diagnostic,
            "native document diagnostic drift for {name}"
        );
    }

    #[test]
    fn parser_selector_preserves_every_compile_resource_boundary() {
        let input_source = "a = \"😀\"";
        let cases = [
            (
                "max_input_bytes",
                input_source,
                configured_options(|options| {
                    options.max_input_bytes = Some(input_source.len());
                }),
                configured_options(|options| {
                    options.max_input_bytes = Some(input_source.len() - 1);
                }),
                "INPUT_SIZE_EXCEEDED",
                Some(0),
            ),
            (
                "max_events",
                "a = [1]",
                configured_options(|options| options.max_events = Some(2)),
                configured_options(|options| options.max_events = Some(1)),
                "EVENT_COUNT_EXCEEDED",
                Some(4),
            ),
            (
                "max_attribute_depth",
                "a@{b@{c = 3} = 2} = 1",
                configured_options(|options| options.max_attribute_depth = 2),
                configured_options(|options| options.max_attribute_depth = 1),
                "ATTRIBUTE_DEPTH_EXCEEDED",
                None,
            ),
            (
                "max_clarifier_values canonical precedence",
                "value:custom[\"first\", \"second\"] = 1",
                configured_options(|options| {
                    options.max_clarifier_values = Some(2);
                    options.max_separator_depth = 1;
                }),
                configured_options(|options| {
                    options.max_clarifier_values = Some(1);
                    options.max_separator_depth = 2;
                }),
                "CLARIFIER_VALUES_EXCEEDED",
                None,
            ),
            (
                "max_separator_depth compatibility alias",
                "value:custom[\"first\", \"second\"] = 1",
                configured_options(|options| options.max_separator_depth = 2),
                configured_options(|options| options.max_separator_depth = 1),
                "CLARIFIER_VALUES_EXCEEDED",
                None,
            ),
            (
                "max_generic_depth",
                "value:list<list<int32>> = [[1]]",
                configured_options(|options| options.max_generic_depth = 2),
                configured_options(|options| options.max_generic_depth = 1),
                "GENERIC_DEPTH_EXCEEDED",
                None,
            ),
            (
                "max_generic_arguments",
                "value:tuple<int32,string> = (1, \"x\")",
                configured_options(|options| options.max_generic_arguments = 2),
                configured_options(|options| options.max_generic_arguments = 1),
                "GENERIC_ARGUMENTS_EXCEEDED",
                None,
            ),
            (
                "max_datatype_components",
                "value:tuple<int32,string> = (1, \"x\")",
                configured_options(|options| options.max_datatype_components = 3),
                configured_options(|options| options.max_datatype_components = 2),
                "DATATYPE_COMPONENTS_EXCEEDED",
                None,
            ),
            (
                "max_value_nesting_depth canonical precedence",
                "a = [[1]]",
                configured_options(|options| {
                    options.max_value_nesting_depth = Some(2);
                    options.max_nesting_depth = 1;
                }),
                configured_options(|options| {
                    options.max_value_nesting_depth = Some(1);
                    options.max_nesting_depth = 2;
                }),
                "NESTING_DEPTH_EXCEEDED",
                None,
            ),
            (
                "max_nesting_depth compatibility alias",
                "a = [[1]]",
                configured_options(|options| options.max_nesting_depth = 2),
                configured_options(|options| options.max_nesting_depth = 1),
                "NESTING_DEPTH_EXCEEDED",
                None,
            ),
            (
                "max_path_depth reference",
                "source = 1\ncopy = ~$.source",
                configured_options(|options| options.max_path_depth = 1),
                configured_options(|options| options.max_path_depth = 0),
                "MAX_PATH_DEPTH_EXCEEDED",
                None,
            ),
            (
                "max_path_depth event",
                "a = { b = 1 }",
                configured_options(|options| options.max_path_depth = 2),
                configured_options(|options| options.max_path_depth = 1),
                "MAX_PATH_DEPTH_EXCEEDED",
                None,
            ),
            (
                "max_string_codepoints",
                "a = \"é😀\"",
                configured_options(|options| options.max_string_codepoints = 2),
                configured_options(|options| options.max_string_codepoints = 1),
                "MAX_STRING_CODEPOINTS_EXCEEDED",
                None,
            ),
            (
                "max_string_codepoints symbolic literal",
                "a = |é😀|",
                configured_options(|options| options.max_string_codepoints = 2),
                configured_options(|options| options.max_string_codepoints = 1),
                "MAX_STRING_CODEPOINTS_EXCEEDED",
                None,
            ),
            (
                "max_key_segment_codepoints",
                "ab = 1",
                configured_options(|options| options.max_key_segment_codepoints = 2),
                configured_options(|options| options.max_key_segment_codepoints = 1),
                "MAX_KEY_SEGMENT_CODEPOINTS_EXCEEDED",
                None,
            ),
            (
                "max_list_items",
                "a = [1, 2]",
                configured_options(|options| options.max_list_items = 2),
                configured_options(|options| options.max_list_items = 1),
                "MAX_LIST_ITEMS_EXCEEDED",
                None,
            ),
            (
                "max_tuple_items",
                "a = (1, 2)",
                configured_options(|options| options.max_tuple_items = 2),
                configured_options(|options| options.max_tuple_items = 1),
                "MAX_TUPLE_ITEMS_EXCEEDED",
                None,
            ),
            (
                "max_path_characters reference",
                "a = 1\nb = ~$.a",
                configured_options(|options| options.max_path_characters = 3),
                configured_options(|options| options.max_path_characters = 2),
                "MAX_PATH_CHARACTERS_EXCEEDED",
                None,
            ),
            (
                "max_path_characters event",
                "ab = 1",
                configured_options(|options| options.max_path_characters = 4),
                configured_options(|options| options.max_path_characters = 3),
                "MAX_PATH_CHARACTERS_EXCEEDED",
                None,
            ),
            (
                "max_numeric_literal_characters",
                "a = 1234",
                configured_options(|options| options.max_numeric_literal_characters = 4),
                configured_options(|options| options.max_numeric_literal_characters = 3),
                "MAX_NUMERIC_LITERAL_CHARACTERS_EXCEEDED",
                None,
            ),
            (
                "max_structured_comment_characters",
                "//@abc\na = 1",
                configured_options(|options| options.max_structured_comment_characters = 3),
                configured_options(|options| options.max_structured_comment_characters = 2),
                "MAX_STRUCTURED_COMMENT_CHARACTERS_EXCEEDED",
                None,
            ),
        ];

        for (name, source, at_boundary, beyond_boundary, expected_code, expected_phase) in cases {
            assert_compile_resource_boundary(
                name,
                source,
                at_boundary,
                beyond_boundary,
                expected_code,
                expected_phase,
            );
        }
    }

    #[test]
    fn incremental_sofia_preserves_retained_token_limits_and_diagnostic_precedence() {
        let numeric_source = "a = 1234";
        let numeric_boundary = configured_options(|options| {
            options.max_numeric_literal_characters = 4;
        });
        let expected = compile_owned_with_implementation(
            numeric_source.to_owned(),
            numeric_boundary.clone(),
            ParserImplementation::Sofia,
        );
        let (actual, fallback, peak_retained) =
            compile_owned_incremental_sofia(numeric_source.to_owned(), numeric_boundary);
        assert_eq!(actual, expected);
        assert!(!fallback, "numeric boundary should remain incremental");
        assert_eq!(peak_retained, 4);

        let numeric_beyond = configured_options(|options| {
            options.max_numeric_literal_characters = 3;
        });
        let baseline = compile_owned_with_implementation(
            numeric_source.to_owned(),
            numeric_beyond.clone(),
            ParserImplementation::Baseline,
        );
        let (actual, fallback, peak_retained) =
            compile_owned_incremental_sofia(numeric_source.to_owned(), numeric_beyond);
        assert_eq!(actual, baseline);
        assert!(
            fallback,
            "oversized numeric token should use exact fallback"
        );
        assert_eq!(peak_retained, 3);
        assert_eq!(
            actual.errors[0].code,
            "MAX_NUMERIC_LITERAL_CHARACTERS_EXCEEDED"
        );

        let malformed = "a = 1234e";
        let malformed_options = configured_options(|options| {
            options.max_numeric_literal_characters = 3;
        });
        let baseline = compile_owned_with_implementation(
            malformed.to_owned(),
            malformed_options.clone(),
            ParserImplementation::Baseline,
        );
        let (actual, fallback, peak_retained) =
            compile_owned_incremental_sofia(malformed.to_owned(), malformed_options);
        assert_eq!(actual, baseline);
        assert!(
            fallback,
            "oversized malformed token should use exact fallback"
        );
        assert_eq!(peak_retained, 3);
        assert_eq!(actual.errors[0].code, "INVALID_NUMBER");

        let comment_boundary_source = "//@🌊🌊🌊\na = 1";
        let comment_boundary = configured_options(|options| {
            options.max_numeric_literal_characters = 100;
            options.max_string_codepoints = 100;
            options.max_key_segment_codepoints = 100;
            options.max_path_characters = 100;
            options.max_structured_comment_characters = 3;
        });
        let expected = compile_owned_with_implementation(
            comment_boundary_source.to_owned(),
            comment_boundary.clone(),
            ParserImplementation::Sofia,
        );
        let (actual, fallback, peak_retained) =
            compile_owned_incremental_sofia(comment_boundary_source.to_owned(), comment_boundary);
        assert_eq!(actual, expected);
        assert!(
            !fallback,
            "structured-comment boundary should remain incremental"
        );
        assert_eq!(peak_retained, 1);

        let comment_beyond_source = "//@🌊🌊🌊🌊\na = 1";
        let comment_beyond = configured_options(|options| {
            options.max_numeric_literal_characters = 100;
            options.max_string_codepoints = 100;
            options.max_key_segment_codepoints = 100;
            options.max_path_characters = 100;
            options.max_structured_comment_characters = 3;
        });
        let baseline = compile_owned_with_implementation(
            comment_beyond_source.to_owned(),
            comment_beyond.clone(),
            ParserImplementation::Baseline,
        );
        let (actual, fallback, peak_retained) =
            compile_owned_incremental_sofia(comment_beyond_source.to_owned(), comment_beyond);
        assert_eq!(actual, baseline);
        assert!(
            !fallback,
            "oversized structured comment should remain incrementally classified"
        );
        assert_eq!(peak_retained, 1);
        assert_eq!(
            actual.errors[0].code,
            "MAX_STRUCTURED_COMMENT_CHARACTERS_EXCEEDED"
        );

        for (name, source, at_boundary, beyond_boundary, expected_code) in [
            (
                "string",
                "a = \"é😀\"",
                configured_options(|options| options.max_string_codepoints = 2),
                configured_options(|options| options.max_string_codepoints = 1),
                "MAX_STRING_CODEPOINTS_EXCEEDED",
            ),
            (
                "key",
                "ab = 1",
                configured_options(|options| options.max_key_segment_codepoints = 2),
                configured_options(|options| options.max_key_segment_codepoints = 1),
                "MAX_KEY_SEGMENT_CODEPOINTS_EXCEEDED",
            ),
            (
                "path",
                "a = 1\nb = ~$.a",
                configured_options(|options| options.max_path_characters = 3),
                configured_options(|options| options.max_path_characters = 2),
                "MAX_PATH_CHARACTERS_EXCEEDED",
            ),
        ] {
            let baseline_at = compile_owned_with_implementation(
                source.to_owned(),
                at_boundary.clone(),
                ParserImplementation::Baseline,
            );
            let (incremental_at, _, _) =
                compile_owned_incremental_sofia(source.to_owned(), at_boundary);
            assert_eq!(incremental_at, baseline_at, "{name} boundary drift");
            assert!(incremental_at.errors.is_empty());

            let baseline_beyond = compile_owned_with_implementation(
                source.to_owned(),
                beyond_boundary.clone(),
                ParserImplementation::Baseline,
            );
            let (incremental_beyond, _, _) =
                compile_owned_incremental_sofia(source.to_owned(), beyond_boundary);
            assert_eq!(
                incremental_beyond, baseline_beyond,
                "{name} beyond-boundary drift"
            );
            assert_eq!(incremental_beyond.errors[0].code, expected_code);
        }
    }

    #[test]
    fn parser_selector_preserves_complete_diagnostic_pipeline() {
        let at_root = Some("$");
        let no_phase = None;

        assert_compile_diagnostic_parity(
            "input byte limit",
            "hello",
            CompileOptions {
                max_input_bytes: Some(4),
                ..CompileOptions::default()
            },
            &[DiagnosticExpectation {
                code: "INPUT_SIZE_EXCEEDED",
                path: at_root,
                phase: Some(0),
                has_span: true,
            }],
        );
        assert_compile_diagnostic_parity(
            "lexer failure",
            "\"unterminated",
            CompileOptions::default(),
            &[DiagnosticExpectation {
                code: "UNTERMINATED_STRING",
                path: at_root,
                phase: no_phase,
                has_span: true,
            }],
        );
        assert_compile_diagnostic_parity(
            "ordered parser recovery",
            "bad = [1 2]\nlater = true\ntree = <root(1 2)>\nend = false",
            CompileOptions::default(),
            &[
                DiagnosticExpectation {
                    code: "SYNTAX_ERROR",
                    path: at_root,
                    phase: no_phase,
                    has_span: true,
                },
                DiagnosticExpectation {
                    code: "SYNTAX_ERROR",
                    path: at_root,
                    phase: no_phase,
                    has_span: true,
                },
            ],
        );
        assert_compile_diagnostic_parity(
            "header lowering",
            "aeon:header = { profile = \"core\" }\naeon:mode = \"strict\"\na:int32 = 1",
            CompileOptions::default(),
            &[DiagnosticExpectation {
                code: "HEADER_CONFLICT",
                path: at_root,
                phase: no_phase,
                has_span: true,
            }],
        );
        assert_compile_diagnostic_parity(
            "source resource limit",
            "a = \"xy\"",
            CompileOptions {
                max_string_codepoints: 1,
                ..CompileOptions::default()
            },
            &[DiagnosticExpectation {
                code: "MAX_STRING_CODEPOINTS_EXCEEDED",
                path: at_root,
                phase: no_phase,
                has_span: true,
            }],
        );
        assert_compile_diagnostic_parity(
            "event path limit",
            "a = { b = 1 }",
            CompileOptions {
                max_path_depth: 1,
                ..CompileOptions::default()
            },
            &[DiagnosticExpectation {
                code: "MAX_PATH_DEPTH_EXCEEDED",
                path: at_root,
                phase: no_phase,
                has_span: true,
            }],
        );
        assert_compile_diagnostic_parity(
            "event count limit",
            "a = 1\nb = 2",
            CompileOptions {
                max_events: Some(1),
                ..CompileOptions::default()
            },
            &[DiagnosticExpectation {
                code: "EVENT_COUNT_EXCEEDED",
                path: at_root,
                phase: Some(4),
                has_span: true,
            }],
        );
        let recovered_duplicate = assert_compile_diagnostic_parity(
            "duplicate path recovery",
            "a = 1\na = 2",
            CompileOptions {
                recovery: true,
                ..CompileOptions::default()
            },
            &[DiagnosticExpectation {
                code: "DUPLICATE_KEY",
                path: Some("$.a"),
                phase: no_phase,
                has_span: true,
            }],
        );
        assert_eq!(recovered_duplicate.events.len(), 1);
        assert_eq!(format_path(&recovered_duplicate.events[0].path), "$.a");

        assert_compile_diagnostic_parity(
            "datatype validation",
            "aeon:mode = \"strict\"\nstroke:myColor = #ff00ff",
            CompileOptions::default(),
            &[DiagnosticExpectation {
                code: "CUSTOM_DATATYPE_NOT_ALLOWED",
                path: Some("$.stroke"),
                phase: no_phase,
                has_span: true,
            }],
        );
        assert_compile_diagnostic_parity(
            "ordered reference and mode validation",
            "aeon:mode = \"custom\"\nfirst = 1\nforward = ~later\nlater:int32 = 1",
            CompileOptions::default(),
            &[
                DiagnosticExpectation {
                    code: "FORWARD_REFERENCE",
                    path: at_root,
                    phase: no_phase,
                    has_span: true,
                },
                DiagnosticExpectation {
                    code: "UNTYPED_VALUE_IN_STRICT_MODE",
                    path: Some("$.first"),
                    phase: no_phase,
                    has_span: true,
                },
                DiagnosticExpectation {
                    code: "UNTYPED_VALUE_IN_STRICT_MODE",
                    path: Some("$.forward"),
                    phase: no_phase,
                    has_span: true,
                },
            ],
        );

        let warnings = assert_compile_diagnostic_parity(
            "portability warnings",
            "a = 1",
            CompileOptions {
                max_attribute_depth: 9,
                max_separator_depth: 9,
                max_generic_depth: 9,
                max_nesting_depth: 65,
                max_events: Some(100_001),
                ..CompileOptions::default()
            },
            &[],
        )
        .warnings;
        assert_eq!(
            warnings
                .iter()
                .map(|warning| (
                    warning.code.as_str(),
                    warning.path.as_deref(),
                    warning.span,
                    warning.phase,
                ))
                .collect::<Vec<_>>(),
            vec![
                ("AEON_NON_PORTABLE_POLICY_DEPTH", at_root, None, no_phase),
                ("AEON_NON_PORTABLE_POLICY_DEPTH", at_root, None, no_phase),
                ("AEON_NON_PORTABLE_POLICY_DEPTH", at_root, None, no_phase),
                (
                    "AEON_NON_PORTABLE_CONTAINER_NESTING_DEPTH",
                    at_root,
                    None,
                    no_phase,
                ),
                ("AEON_NON_PORTABLE_EVENT_BUDGET", at_root, None, no_phase),
            ],
        );
    }

    #[test]
    fn retains_leading_bom_in_exact_source_coordinates() {
        let result = compile("\u{feff}hello = 1", CompileOptions::default());
        assert_eq!(result.source, "\u{feff}hello = 1");
        assert!(result.errors.is_empty());
        assert!(result.warnings.is_empty());
        assert_eq!(result.events[0].span.start.offset, 3);
        assert_eq!(result.events[0].span.start.column, 2);
    }

    #[test]
    fn retains_preamble_and_crlf_in_exact_source_coordinates() {
        let source = "\u{feff}#!/usr/bin/env aeon\r\n//! format:aeon.test.v1\r\nvalue = 1";
        let result = compile(source, CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.source, source);
        assert_eq!(
            result.events[0].span.start.offset,
            source.find("value").expect("value")
        );
        assert_eq!(result.events[0].span.start.line, 3);
        assert_eq!(result.events[0].span.start.column, 1);
    }

    #[test]
    fn rejects_inputs_over_the_configured_byte_limit() {
        let result = compile(
            "hello",
            CompileOptions {
                max_input_bytes: Some(4),
                ..CompileOptions::default()
            },
        );

        assert!(result.events.is_empty());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "INPUT_SIZE_EXCEEDED");
    }

    #[test]
    fn input_byte_limit_includes_the_utf8_bom() {
        let result = compile(
            "\u{feff}a=1",
            CompileOptions {
                max_input_bytes: Some(3),
                ..CompileOptions::default()
            },
        );

        assert_eq!(result.errors[0].code, "INPUT_SIZE_EXCEEDED");
    }

    #[test]
    fn rejects_inputs_over_the_configured_event_limit() {
        let result = compile(
            "a = 1\nb = 2",
            CompileOptions {
                max_events: Some(1),
                ..CompileOptions::default()
            },
        );

        assert!(result.events.is_empty());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "EVENT_COUNT_EXCEEDED");
    }

    #[test]
    fn warns_when_policy_ceilings_exceed_portable_floors() {
        let result = compile(
            "a = 1",
            CompileOptions {
                max_attribute_depth: 9,
                max_separator_depth: 9,
                max_generic_depth: 9,
                max_nesting_depth: 65,
                max_events: Some(100_001),
                ..CompileOptions::default()
            },
        );

        assert!(result.errors.is_empty());
        let codes = result
            .warnings
            .iter()
            .map(|warning| warning.code.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            codes,
            vec![
                "AEON_NON_PORTABLE_POLICY_DEPTH",
                "AEON_NON_PORTABLE_POLICY_DEPTH",
                "AEON_NON_PORTABLE_POLICY_DEPTH",
                "AEON_NON_PORTABLE_CONTAINER_NESTING_DEPTH",
                "AEON_NON_PORTABLE_EVENT_BUDGET",
            ]
        );
        assert!(result.warnings[0].message.contains("portable floor 8"));
        assert!(result.warnings[3].message.contains("portable floor 64"));
        assert!(result.warnings[4].message.contains("portable floor 100000"));
    }

    #[test]
    fn formats_root_member_and_index_segments() {
        let path = CanonicalPath::root()
            .member("users")
            .index(0)
            .member("full.name");
        assert_eq!(format_path(&path), "$.users[0].[\"full.name\"]");
    }

    #[test]
    fn parses_simple_binding_into_event_and_projection() {
        let result = compile("a:number = 1", CompileOptions::default());
        assert!(result.errors.is_empty());
        assert_eq!(result.bindings.len(), 1);
        assert_eq!(result.bindings[0].path, "$.a");
        assert_eq!(result.bindings[0].datatype.as_deref(), Some("number"));
        assert_eq!(result.events[0].value.value_kind(), "NumberLiteral");
    }

    #[test]
    fn preserves_structural_identity_on_binding_and_anonymous_events() {
        let result = compile(
            "age\\A1\\@{source = \"user\"}:int32 = 42\nitems = [\\B2\\ = \"red\", \\C3\\:string = \"green\"]",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events[0].structural_id.as_deref(), Some("A1"));
        assert_eq!(result.events[2].structural_id.as_deref(), Some("B2"));
        assert_eq!(result.events[3].structural_id.as_deref(), Some("C3"));
    }

    #[test]
    fn preserves_structural_identity_on_nodes_and_their_attributes() {
        let result = compile(
            r#"<value\NODE\@{source\META\:string = "user"}>"#,
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events[0].structural_id.as_deref(), Some("NODE"));
        let Value::NodeLiteral {
            structural_id,
            attributes,
            ..
        } = &result.events[0].value
        else {
            panic!("node");
        };
        assert_eq!(structural_id.as_deref(), Some("NODE"));
        assert_eq!(
            attributes[0]["source"].structural_id.as_deref(),
            Some("META")
        );
    }

    #[test]
    fn rejects_duplicate_identity_across_node_and_attribute() {
        let result = compile(
            r#"<value\same\@{source\same\ = "user"}>"#,
            CompileOptions::default(),
        );
        assert_eq!(result.errors[0].code, "DUPLICATE_STRUCTURAL_IDENTITY");
    }

    #[test]
    fn rejects_duplicate_and_malformed_structural_identity() {
        let duplicate = compile("a\\A1\\ = 1\nb = [\\A1\\ = 2]", CompileOptions::default());
        assert_eq!(duplicate.errors[0].code, "DUPLICATE_STRUCTURAL_IDENTITY");

        let malformed = compile("a\\bad.id\\ = 1", CompileOptions::default());
        assert_eq!(malformed.errors[0].code, "INVALID_STRUCTURAL_IDENTITY");

        let misplaced = compile(
            "a@{source = \"user\"}\\A1\\:int32 = 1",
            CompileOptions::default(),
        );
        assert_eq!(misplaced.errors[0].code, "SYNTAX_ERROR");
    }

    #[test]
    fn parses_sansa_address_literals() {
        let result = compile(
            "absolute:sansa = $.inventory:csv[\",\"]\ncontext:sansa = ?.name\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events.len(), 2);
        assert_eq!(
            result.events[0].value,
            Value::SansaAddressLiteral {
                address: parse_sansa_address("$.inventory:csv[\",\"]").expect("parse"),
                raw: String::from("$.inventory:csv[\",\"]"),
                canonical: String::from("$.inventory:csv[\",\"]"),
            }
        );
        assert_eq!(result.events[1].value.value_kind(), "SansaAddressLiteral");
    }

    #[test]
    fn sansa_datatype_rejects_non_address_literal_values() {
        let result = compile("address:sansa = \"$.path\"\n", CompileOptions::default());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "DATATYPE_LITERAL_MISMATCH");
    }

    #[test]
    fn clone_reference_root_dollar_is_not_scanned_as_sansa_address() {
        let result = compile("path = 1\ncopy = ~$.path\n", CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events[1].value.value_kind(), "CloneReference");
    }

    #[test]
    fn parses_sansa_address_literals_before_comments_and_inside_containers() {
        let result = compile(
            "a:sansa = $.name/* block */\n\
             b:sansa = $.name// line\n\
             c:list = [$.name]\n\
             <d($.name)>\n\
             e:tuple = ($.name)\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);

        let by_path = result
            .events
            .iter()
            .map(|event| (format_path(&event.path), event.value.value_kind()))
            .collect::<std::collections::BTreeMap<_, _>>();
        assert_eq!(by_path["$.a"], "SansaAddressLiteral");
        assert_eq!(by_path["$.b"], "SansaAddressLiteral");
        assert_eq!(by_path["$.c[0]"], "SansaAddressLiteral");
        assert_eq!(by_path["$.d[0]"], "SansaAddressLiteral");
        assert_eq!(by_path["$.e[0]"], "SansaAddressLiteral");
    }

    #[test]
    fn parses_lists_with_indexed_bindings() {
        let result = compile("a = [1]", CompileOptions::default());
        assert!(result.errors.is_empty());
        assert_eq!(result.bindings.len(), 2);
        assert_eq!(result.bindings[1].path, "$.a[0]");
    }

    #[test]
    fn reports_forward_reference() {
        let result = compile("b = ~a\na = 1", CompileOptions::default());
        assert_eq!(result.errors[0].code, "FORWARD_REFERENCE");
    }

    #[test]
    fn reports_self_reference_from_node_attribute() {
        let result = compile(
            "aeon:mode = \"custom\"\n<widget@{ \"a.b\":lookup = ~$.widget }:node>\n",
            CompileOptions::default(),
        );
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "SELF_REFERENCE")
        );
    }

    #[test]
    fn validates_direct_list_item_references() {
        let backward = compile("items = [1, ~items[0]]\n", CompileOptions::default());
        assert!(backward.errors.is_empty(), "{:?}", backward.errors);

        let binding_self_ref = compile("a:list = [~a]\n", CompileOptions::default());
        assert_eq!(binding_self_ref.errors[0].code, "SELF_REFERENCE");

        let backward_member = compile(
            "items = [{ email = \"a@example.com\" }, ~items[0].email]\n",
            CompileOptions::default(),
        );
        assert!(
            backward_member.errors.is_empty(),
            "{:?}",
            backward_member.errors
        );

        let forward = compile("items = [~items[1], 1]\n", CompileOptions::default());
        assert_eq!(forward.errors[0].code, "FORWARD_REFERENCE");

        let self_ref = compile("items = [~items[0]]\n", CompileOptions::default());
        assert_eq!(self_ref.errors[0].code, "SELF_REFERENCE");

        let missing = compile("items = [~items[9]]\n", CompileOptions::default());
        assert_eq!(missing.errors[0].code, "MISSING_REFERENCE_TARGET");

        let forward_member = compile(
            "items = [~items[1].email, { email = \"a@example.com\" }]\n",
            CompileOptions::default(),
        );
        assert_eq!(forward_member.errors[0].code, "FORWARD_REFERENCE");
    }

    #[test]
    fn validates_direct_tuple_item_references() {
        let forward = compile("items = (~items[1], 1)\n", CompileOptions::default());
        assert_eq!(forward.errors[0].code, "FORWARD_REFERENCE");

        let self_ref = compile("items = (~items[0], 1)\n", CompileOptions::default());
        assert_eq!(self_ref.errors[0].code, "SELF_REFERENCE");

        let missing = compile("items = (~items[9], 1)\n", CompileOptions::default());
        assert_eq!(missing.errors[0].code, "MISSING_REFERENCE_TARGET");
    }

    #[test]
    fn payload_can_reference_own_attached_attributes() {
        for source in [
            "a@{x = 2} = ~a.@.x\n",
            "a@{\"x.y\" = 2} = ~a.@.[\"x.y\"]\n",
            "a@{x = { z = 2 }} = ~a.@.x.z\n",
        ] {
            let result = compile(source, CompileOptions::default());
            assert!(result.errors.is_empty(), "{:?}", result.errors);
        }
    }

    #[test]
    fn attribute_payload_references_to_payload_follow_self_forward_and_missing_rules() {
        let backward = compile("b = 1\na@{x = ~b} = 1\n", CompileOptions::default());
        assert!(backward.errors.is_empty(), "{:?}", backward.errors);

        let self_ref = compile("a@{x = ~a} = 1\n", CompileOptions::default());
        assert_eq!(self_ref.errors[0].code, "SELF_REFERENCE");

        let forward = compile("a@{x = ~b} = 1\nb = 1\n", CompileOptions::default());
        assert_eq!(forward.errors[0].code, "FORWARD_REFERENCE");

        let missing = compile("a@{x = ~missing} = 1\n", CompileOptions::default());
        assert_eq!(missing.errors[0].code, "MISSING_REFERENCE_TARGET");
    }

    #[test]
    fn attribute_payload_self_and_missing_targets_fail_closed() {
        let self_ref = compile("a@{x = ~a.@.x} = 1\n", CompileOptions::default());
        assert_eq!(self_ref.errors[0].code, "SELF_REFERENCE");

        let nested_self = compile("a@{x = { z = ~a.@.x.z }} = 1\n", CompileOptions::default());
        assert_eq!(nested_self.errors[0].code, "SELF_REFERENCE");

        let missing = compile("a@{x = ~a.@.missing} = 1\n", CompileOptions::default());
        assert_eq!(missing.errors[0].code, "MISSING_REFERENCE_TARGET");
    }

    #[test]
    fn attribute_payload_sibling_order_is_source_ordered() {
        let backward = compile("a@{y = 1, x = ~a.@.y} = 1\n", CompileOptions::default());
        assert!(backward.errors.is_empty(), "{:?}", backward.errors);

        let quoted_backward = compile(
            "a@{\"z.y\" = 1, \"x.y\" = ~a.@.[\"z.y\"]} = 1\n",
            CompileOptions::default(),
        );
        assert!(
            quoted_backward.errors.is_empty(),
            "{:?}",
            quoted_backward.errors
        );

        let forward = compile("a@{x = ~a.@.y, y = 1} = 1\n", CompileOptions::default());
        assert_eq!(forward.errors[0].code, "FORWARD_REFERENCE");

        let quoted_forward = compile(
            "a@{\"x.y\" = ~a.@.[\"z.y\"], \"z.y\" = 1} = 1\n",
            CompileOptions::default(),
        );
        assert_eq!(quoted_forward.errors[0].code, "FORWARD_REFERENCE");
    }

    #[test]
    fn authored_reference_occurrences_match_across_compile_profiles() {
        // Public API regressions mirrored in test-fixtures/reference-authored-order.json.
        // Keep these inline so published crate tests do not depend on repository-only files.
        let cases: &[(&str, &str, usize, &[&str])] = &[
            (
                "object-forward",
                r###"a = { b = ~a.z, z = 1 }"###,
                1,
                &["FORWARD_REFERENCE"],
            ),
            ("object-backward", r###"a = { z = 1, b = ~a.z }"###, 1, &[]),
            (
                "attribute-forward",
                r###"a@{b = ~a.@.z, z = 1} = 0"###,
                1,
                &["FORWARD_REFERENCE"],
            ),
            (
                "attribute-backward",
                r###"a@{z = 1, b = ~a.@.z} = 0"###,
                1,
                &[],
            ),
            (
                "attribute-pointer-forward",
                r###"a@{b = ~>a.@.z, z = 1} = 0"###,
                1,
                &["FORWARD_REFERENCE"],
            ),
            (
                "attribute-pointer-backward",
                r###"a@{z = 1, b = ~>a.@.z} = 0"###,
                1,
                &[],
            ),
            (
                "attribute-self",
                r###"a@{x = ~a.@.x} = 0"###,
                1,
                &["SELF_REFERENCE"],
            ),
            (
                "attribute-own-payload",
                r###"a@{x = ~a} = 0"###,
                1,
                &["SELF_REFERENCE"],
            ),
            (
                "payload-own-earlier-attribute",
                r###"a@{x = 1} = ~a.@.x"###,
                1,
                &[],
            ),
            (
                "attribute-missing",
                r###"a@{b = ~a.@.missing} = 0"###,
                1,
                &["MISSING_REFERENCE_TARGET"],
            ),
            (
                "attribute-object-forward",
                r###"a@{meta = { b = ~a.@.meta.z, z = 1 }} = 0"###,
                1,
                &["FORWARD_REFERENCE"],
            ),
            (
                "attribute-object-backward",
                r###"a@{meta = { z = 1, b = ~a.@.meta.z }} = 0"###,
                1,
                &[],
            ),
            (
                "attribute-list-forward",
                r###"a@{items = [~a.@.items[1], 7]} = 0"###,
                1,
                &["FORWARD_REFERENCE"],
            ),
            (
                "attribute-list-backward",
                r###"a@{items = [7, ~a.@.items[0]]} = 0"###,
                1,
                &[],
            ),
            (
                "node-attribute-forward",
                r###"<a@{b = ~a.@.z, z = 1}>"###,
                1,
                &["FORWARD_REFERENCE"],
            ),
            (
                "node-attribute-backward",
                r###"<a@{z = 1, b = ~a.@.z}>"###,
                1,
                &[],
            ),
            (
                "anonymous-head-forward",
                r###"a = [@{b = ~a[0].@.z, z = 1} = 0]"###,
                1,
                &["FORWARD_REFERENCE"],
            ),
            (
                "anonymous-head-backward",
                r###"a = [@{z = 1, b = ~a[0].@.z} = 0]"###,
                1,
                &[],
            ),
            (
                "quoted-key-forward",
                r###""literal.@key"@{b = ~["literal.@key"].@.["z.z"], "z.z" = 1} = 0"###,
                1,
                &["FORWARD_REFERENCE"],
            ),
            (
                "quoted-key-backward",
                r###""literal.@key"@{"z.z" = 1, b = ~["literal.@key"].@.["z.z"]} = 0"###,
                1,
                &[],
            ),
            (
                "quoted-payload-not-attribute",
                r###""literal.@key" = 7
copy = ~["literal.@key"]"###,
                1,
                &[],
            ),
            (
                "nested-attribute-forward",
                r###"a@{b = ~a.@.z.@.q, z@{q = 7} = 1} = 0"###,
                2,
                &["FORWARD_REFERENCE"],
            ),
            (
                "nested-attribute-backward",
                r###"a@{z@{q = 7} = 1, b = ~a.@.z.@.q} = 0"###,
                2,
                &[],
            ),
            (
                "nested-attribute-own-payload",
                r###"a@{b@{x = ~a.@.b} = 1} = 0"###,
                2,
                &["SELF_REFERENCE"],
            ),
            (
                "attribute-reference-shaped-data",
                r###"a@{b = "~a.@.z", s = |~a.@.z|, z = 1} = 0"###,
                1,
                &[],
            ),
            ("ancestor-object", r###"a = { child = ~a }"###, 1, &[]),
            (
                "node-child-error-once",
                r###"<a(~missing)>"###,
                1,
                &["MISSING_REFERENCE_TARGET"],
            ),
            (
                "anonymous-head-own-payload",
                r###"a = [@{b = ~a[0]} = 1]"###,
                1,
                &["SELF_REFERENCE"],
            ),
            (
                "node-attribute-and-child-scopes",
                r###"<a@{b = 7}(<tag@{b = ~a.@.b}>)>"###,
                1,
                &[],
            ),
            (
                "node-head-external-backward",
                r###"z = 7
<a@{b = ~z}>"###,
                1,
                &[],
            ),
            (
                "node-head-external-forward",
                r###"<a@{b = ~z}>
z = 7"###,
                1,
                &["FORWARD_REFERENCE"],
            ),
            (
                "nested-payload-own-earlier-attribute",
                r###"a@{b@{x = 1} = ~a.@.b.@.x} = 0"###,
                2,
                &[],
            ),
            (
                "nested-attribute-later-payload-member",
                r###"a@{b@{x = ~a.@.b.z} = {z = 1}} = 0"###,
                2,
                &["FORWARD_REFERENCE"],
            ),
            (
                "attribute-ancestor-object",
                r###"a@{b = {z = ~a.@.b}} = 0"###,
                1,
                &[],
            ),
            (
                "node-head-nested-list-reference",
                r###"<a@{b = [~missing]}>"###,
                1,
                &["MISSING_REFERENCE_TARGET"],
            ),
            (
                "node-head-nested-object-reference",
                r###"<a@{b = {c = ~missing}}>"###,
                1,
                &["MISSING_REFERENCE_TARGET"],
            ),
            (
                "object-member-attribute-error-once",
                r###"a = {b@{x = ~missing} = 1}"###,
                1,
                &["MISSING_REFERENCE_TARGET"],
            ),
            (
                "anonymous-tuple-head-forward",
                r###"a = (@{b = ~a[0].@.z, z = 1} = 0)"###,
                1,
                &["FORWARD_REFERENCE"],
            ),
            (
                "anonymous-node-child-head-forward",
                r###"<a(@{b = ~a[0].@.z, z = 1} = 0)>"###,
                1,
                &["FORWARD_REFERENCE"],
            ),
            (
                "quoted-attribute-own-payload",
                r###""literal.@key"@{b = ~["literal.@key"]} = 0"###,
                1,
                &["SELF_REFERENCE"],
            ),
            (
                "node-attribute-binding-target",
                "<a@{z = 1}>\nb = ~a.@.z",
                1,
                &[],
            ),
        ];
        let anonymous_metadata_cases: &[(&str, &str, usize, &[&str])] = &[
            (
                "anonymous-list-payload-own-clone-metadata",
                r###"a = [@{z = 1} = ~a[0].@.z]"###,
                1,
                &[],
            ),
            (
                "anonymous-list-payload-own-pointer-metadata",
                r###"a = [@{z = 1} = ~>a[0].@.z]"###,
                1,
                &[],
            ),
            (
                "anonymous-list-payload-own-metadata-member",
                r###"a = [@{z = {leaf = 1}} = ~a[0].@.z.leaf]"###,
                1,
                &[],
            ),
            (
                "anonymous-list-head-later-payload-member",
                r###"a = [@{z = ~a[0].child} = {child = 1}]"###,
                1,
                &["FORWARD_REFERENCE"],
            ),
            (
                "anonymous-tuple-payload-own-clone-metadata",
                r###"a = (@{z = 1} = ~a[0].@.z)"###,
                1,
                &[],
            ),
            (
                "anonymous-tuple-payload-own-pointer-metadata",
                r###"a = (@{z = 1} = ~>a[0].@.z)"###,
                1,
                &[],
            ),
            (
                "anonymous-tuple-payload-own-metadata-member",
                r###"a = (@{z = {leaf = 1}} = ~a[0].@.z.leaf)"###,
                1,
                &[],
            ),
            (
                "anonymous-tuple-head-later-payload-member",
                r###"a = (@{z = ~a[0].child} = {child = 1})"###,
                1,
                &["FORWARD_REFERENCE"],
            ),
            (
                "anonymous-node-child-payload-own-clone-metadata",
                r###"<a(@{z = 1} = ~a[0].@.z)>"###,
                1,
                &[],
            ),
            (
                "anonymous-node-child-payload-own-pointer-metadata",
                r###"<a(@{z = 1} = ~>a[0].@.z)>"###,
                1,
                &[],
            ),
            (
                "anonymous-node-child-payload-own-metadata-member",
                r###"<a(@{z = {leaf = 1}} = ~a[0].@.z.leaf)>"###,
                1,
                &[],
            ),
            (
                "anonymous-node-child-head-later-payload-member",
                r###"<a(@{z = ~a[0].child} = {child = 1})>"###,
                1,
                &["FORWARD_REFERENCE"],
            ),
        ];
        for &(name, source, depth, expected) in cases.iter().chain(anonymous_metadata_cases) {
            for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
                for validation_only in [false, true] {
                    let result = compile_owned_with_implementation(
                        source.to_owned(),
                        CompileOptions {
                            max_attribute_depth: depth,
                            shallow_event_values: validation_only,
                            emit_binding_projections: !validation_only,
                            include_header: !validation_only,
                            include_event_annotations: !validation_only,
                            ..CompileOptions::default()
                        },
                        implementation,
                    );
                    let codes = result
                        .errors
                        .iter()
                        .map(|error| error.code.as_str())
                        .collect::<Vec<_>>();
                    assert_eq!(
                        codes, expected,
                        "{name}, {implementation:?}, validation_only={validation_only}"
                    );
                    if !expected.is_empty() {
                        assert!(result.events.is_empty(), "{name} must fail closed");
                        for error in &result.errors {
                            let span = error.span.expect("reference diagnostic span");
                            assert!(
                                source[span.start.offset..span.end.offset].starts_with('~'),
                                "{name}"
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn supports_allow_custom_datatypes() {
        let result = compile(
            "color:stroke = #ff00ff",
            CompileOptions {
                datatype_policy: Some(DatatypePolicy::AllowCustom),
                ..CompileOptions::default()
            },
        );
        assert!(result.errors.is_empty());
    }

    #[test]
    fn strict_mode_rejects_custom_datatypes_with_aligned_message() {
        let result = compile(
            "aeon:mode = \"strict\"\nstroke:myColor = #ff00ff\n",
            CompileOptions::default(),
        );
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "CUSTOM_DATATYPE_NOT_ALLOWED");
        assert_eq!(
            result.errors[0].message,
            "Custom datatype not allowed under reserved_only at '$.stroke': ':myColor' requires --datatype-policy allow_custom"
        );
        assert_eq!(result.errors[0].path.as_deref(), Some("$.stroke"));
        assert!(result.errors[0].span.is_some());
        assert!(result.events.is_empty());
    }

    #[test]
    fn accepts_reserved_generic_list_datatypes() {
        let result = compile("items:list<int32> = [1, 2]\n", CompileOptions::default());
        assert!(result.errors.is_empty());
        assert_eq!(result.events.len(), 3);
    }

    #[test]
    fn accepts_parameterized_object_and_node_claims() {
        let result = compile(
            "scores:object<number> = { alice:number = 10 }\n<doc:node<html>>\n<child:node<node>>\nmissing:null<number> = !none\nbad:nan<number> = NaN\nfast:infinity<speedofmass> = Infinity\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events[0].datatype.as_deref(), Some("object<number>"));
        assert_eq!(result.events[2].datatype.as_deref(), Some("node<html>"));
        assert_eq!(result.events[3].datatype.as_deref(), Some("node<node>"));
        assert_eq!(result.events[4].datatype.as_deref(), Some("null<number>"));
        assert_eq!(result.events[5].datatype.as_deref(), Some("nan<number>"));
        assert_eq!(
            result.events[6].datatype.as_deref(),
            Some("infinity<speedofmass>")
        );
    }

    #[test]
    fn core_preserves_binding_node_claims_with_reserved_child_value_datatypes() {
        let result = compile("<tag:node<string>>\n", CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events[0].datatype.as_deref(), Some("node<string>"));
    }

    #[test]
    fn strict_mode_accepts_embed_and_inline_as_reserved_encoding_aliases() {
        for datatype in ["embed", "inline"] {
            let source = format!("aeon:mode = \"strict\"\npayload:{datatype} = &QmFzZTY0IQ==\n");
            let result = compile(&source, CompileOptions::default());
            assert!(result.errors.is_empty(), "{datatype}: {:?}", result.errors);
        }
    }

    #[test]
    fn base64_requires_decodable_canonical_base64url() {
        for value in ["&QmFzZTY0IQ==", "&YWJjLQ", "&YWJjLQ=="] {
            let source = format!("payload:base64 = {value}\n");
            let result = compile(&source, CompileOptions::default());
            assert!(result.errors.is_empty(), "{value}: {:?}", result.errors);
        }
        for value in ["&abcde", "&abc-_==", "&Zh==", "&Zm9="] {
            let source = format!("payload:base64 = {value}\n");
            let result = compile(&source, CompileOptions::default());
            assert_eq!(result.errors.len(), 1, "{value}: {:?}", result.errors);
            assert_eq!(result.errors[0].code, "DATATYPE_LITERAL_MISMATCH");
        }
    }

    #[test]
    fn generic_encoding_aliases_do_not_require_decodable_base64() {
        for datatype in ["encoding", "inline", "embed"] {
            let source = format!("payload:{datatype} = &abcde\n");
            let result = compile(&source, CompileOptions::default());
            assert!(result.errors.is_empty(), "{datatype}: {:?}", result.errors);
        }
    }

    #[test]
    fn strict_mode_accepts_prose_as_reserved_trimtick_alias() {
        let result = compile(
            "aeon:mode = \"strict\"\nbody:prose = >`\n  # Heading\n\n  Markdown-ish content.\n`\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let body = result
            .events
            .iter()
            .find(|event| format_path(&event.path) == "$.body")
            .expect("body event");
        assert_eq!(body.datatype.as_deref(), Some("prose"));
        assert_eq!(body.value.value_kind(), "TrimtickStringLiteral");
    }

    #[test]
    fn prose_rejects_non_trimtick_values_in_all_binding_positions() {
        for value in ["\"text\"", "`text`", "|text|", "1"] {
            for body in [
                format!("v:prose = {value}"),
                format!("v:list = [:prose = {value}]"),
                format!("v:object = {{x:prose = {value}}}"),
                format!("v@{{x:prose = {value}}}:number = 1"),
            ] {
                let source = format!("aeon:mode = \"strict\"\n{body}");
                let result = compile(&source, CompileOptions::default());
                assert!(!result.errors.is_empty(), "{source}");
            }
        }
    }

    #[test]
    fn numeric_leading_zero_rules_distinguish_mantissas_from_exponents() {
        for literal in ["0_1", "0_0", "-0_1.2", "+0_1", "0_1e2", "00", "01.2"] {
            let result = compile(&format!("v = {literal}"), CompileOptions::default());
            assert!(
                result
                    .errors
                    .iter()
                    .any(|error| error.code == "INVALID_NUMBER"),
                "{literal}: {:?}",
                result.errors
            );
        }
        for literal in [
            "0e+01", "0e-01", "1e01", "1e0_1", "1e+00", "1_000", "0.01", "0",
        ] {
            let result = compile(&format!("v = {literal}"), CompileOptions::default());
            assert!(result.errors.is_empty(), "{literal}: {:?}", result.errors);
        }
    }

    #[test]
    fn number_literal_values_use_canonical_finite_numeric_text() {
        for (source, expected) in [
            ("+5", "5"),
            ("+.50", "0.5"),
            ("10.00", "10.0"),
            ("1.0E+03", "1e3"),
            ("1e0_1", "1e1"),
            ("0e+01", "0e0"),
            ("0e-01", "0e0"),
            ("-0e+01", "-0e0"),
            ("-0e-01", "-0e0"),
        ] {
            assert_eq!(normalize_number_literal(source), expected, "{source}");
        }
    }

    #[test]
    fn transport_mode_allows_custom_datatypes_without_explicit_override() {
        let result = compile(
            "aeon:mode = \"transport\"\ncolor:stroke = #ff00ff\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty());
    }

    #[test]
    fn custom_mode_requires_types_and_allows_custom_datatypes() {
        let ok = compile(
            "aeon:mode = \"custom\"\ncolor:stroke = #ff00ff\n",
            CompileOptions::default(),
        );
        assert!(ok.errors.is_empty());

        let fail = compile(
            "aeon:mode = \"custom\"\ncolor = #ff00ff\n",
            CompileOptions::default(),
        );
        assert!(
            fail.errors
                .iter()
                .any(|error| error.code == "UNTYPED_VALUE_IN_STRICT_MODE"
                    && error.path.as_deref() == Some("$.color"))
        );
    }

    #[test]
    fn strict_mode_rejects_custom_toggle_alias_even_with_allow_custom() {
        let result = compile(
            "aeon:mode = \"strict\"\ns:myToggle = on\n",
            CompileOptions {
                datatype_policy: Some(DatatypePolicy::AllowCustom),
                ..CompileOptions::default()
            },
        );
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "CUSTOM_TOGGLE_ALIAS_NOT_ALLOWED");
        assert_eq!(
            result.errors[0].message,
            "Custom toggle alias not allowed at '$.s': use ':toggle' instead of ':myToggle'"
        );
        assert_eq!(result.errors[0].path.as_deref(), Some("$.s"));
        assert!(result.events.is_empty());
    }

    #[test]
    fn custom_mode_allows_custom_toggle_aliases() {
        let result = compile(
            "aeon:mode = \"custom\"\ns:myToggle = on\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events.len(), 1);
    }

    #[test]
    fn custom_mode_rejects_removed_toggle_datatype_spelling() {
        let result = compile(
            "aeon:mode = \"custom\"\ns:switch = on\n",
            CompileOptions::default(),
        );
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "CUSTOM_TOGGLE_ALIAS_NOT_ALLOWED");
    }

    #[test]
    fn typed_clone_reference_uses_target_value_kind_for_datatype_checking() {
        let result = compile(
            "source:number = 99\ncopy:number = ~source",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty());
        assert_eq!(result.events.len(), 2);
    }

    #[test]
    fn accepts_supported_number_literal_forms() {
        let result = compile(
            "a:number = -.5\nb:number = +.5\nc:number = 3e33\nd:number = 0.5e3\ne:number = 1_1_1e2_2\nf:number = 1_1_1.2_2e3_3\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
    }

    #[test]
    fn rejects_invalid_number_literal_forms() {
        let invalid_number_cases = [
            "a:number = +00.5\n",
            "a:number = -00.5\n",
            "a:number = 3_e3\n",
            "a:number = 3e3__3\n",
            "a:number = 33__3\n",
            "a:number = 3e3_\n",
            "a:number = 1e\n",
            "a:number = 1e+\n",
            "a:number = 1e-\n",
        ];

        for source in invalid_number_cases {
            let result = compile(source, CompileOptions::default());
            assert!(
                result
                    .errors
                    .iter()
                    .any(|error| error.code == "INVALID_NUMBER"),
                "expected INVALID_NUMBER for {source:?}, got {:?}",
                result.errors
            );
        }

        let malformed_boundary_cases = ["a:number = 3e_3\n"];
        for source in malformed_boundary_cases {
            let result = compile(source, CompileOptions::default());
            assert!(
                !result.errors.is_empty(),
                "expected an error for {source:?}"
            );
        }
    }

    #[test]
    fn reports_invalid_radix_literal_with_exact_details() {
        let result = compile("a = 3e-3\nb = %3e-3\n", CompileOptions::default());
        assert!(result.events.is_empty());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "INVALID_NUMBER");
        assert_eq!(result.errors[0].message, "Invalid radix literal `%3e-3`");
        let span = result.errors[0].span.as_ref().expect("span");
        assert_eq!(span.start.line, 2);
        assert_eq!(span.start.column, 5);
        assert_eq!(span.start.offset, 13);
        assert_eq!(span.end.line, 2);
        assert_eq!(span.end.column, 10);
        assert_eq!(span.end.offset, 18);
    }

    #[test]
    fn rejects_malformed_transport_number_before_finalize() {
        let result = compile(
            "aeon:mode = \"transport\"\na = 1-1\n",
            CompileOptions::default(),
        );
        assert!(result.events.is_empty());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "INVALID_NUMBER");
        assert_eq!(
            result.errors[0].message,
            "Number literal `1-1` is not valid"
        );
    }

    #[test]
    fn accepts_valid_untyped_transport_dates() {
        let result = compile(
            "aeon:mode = \"transport\"\nd:date = 2012-06-13\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events.len(), 1);
        assert_eq!(result.events[0].value.value_kind(), "DateLiteral");
    }

    #[test]
    fn accepts_reduced_granularity_dates_and_datetime_date_components() {
        let accepted = compile(
            "year:date = 2024-\n\
             month:date = 2024-02\n\
             day:date = 2024-02-29\n\
             year_tick:datetime = 2024-T10:10:00\n\
             month_tick:datetime = 2024-12T10:10:00Z\n\
             year_zone:wtc = 2024-T10:10:00&Europe\n\
             month_zone:wtc = 2024-12T10:&Europe\n",
            CompileOptions::default(),
        );
        assert!(accepted.errors.is_empty(), "{:?}", accepted.errors);
        assert_eq!(accepted.events.len(), 7);
        assert!(
            accepted.events[..3]
                .iter()
                .all(|event| event.value.value_kind() == "DateLiteral")
        );
        assert!(accepted.events[3..].iter().all(|event| matches!(
            event.value.value_kind(),
            "DateTimeLiteral" | "WTCDateTimeLiteral"
        )));

        for source in [
            "date:date = 0000-\n",
            "date:date = 2024-00\n",
            "date:date = 2024-13\n",
            "date:date = 2024-2\n",
        ] {
            let result = compile(source, CompileOptions::default());
            assert_eq!(result.errors[0].code, "INVALID_DATE", "{source}");
        }
        for source in [
            "date:datetime = 0000-T10:10\n",
            "date:datetime = 2024-00T10:10\n",
            "date:datetime = 2024-13T10:10\n",
            "date:datetime = 2024-2T10:10\n",
        ] {
            let result = compile(source, CompileOptions::default());
            assert_eq!(result.errors[0].code, "INVALID_DATETIME", "{source}");
        }
    }

    #[test]
    fn rejects_incomplete_transport_exponent_forms_before_finalize() {
        for source in [
            "aeon:mode = \"transport\"\na = 1e\n",
            "aeon:mode = \"transport\"\na = 1e+\n",
            "aeon:mode = \"transport\"\na = 1e-\n",
        ] {
            let result = compile(source, CompileOptions::default());
            assert!(result.events.is_empty(), "{source}");
            assert_eq!(result.errors.len(), 1, "{source}");
            assert_eq!(
                result.errors[0].code, "INVALID_NUMBER",
                "{:?}",
                result.errors
            );
        }
    }

    #[test]
    fn accepts_leading_dot_radix_literals() {
        let result = compile(
            "a:radix = %-.3\nb:radix = %+.1\nc:radix = %.1\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events.len(), 3);
    }

    #[test]
    fn reports_unterminated_string_with_aligned_message_and_exact_span_details() {
        let result = compile("a = 1\nb = \"unterminated", CompileOptions::default());
        assert!(result.events.is_empty());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "UNTERMINATED_STRING");
        assert_eq!(
            result.errors[0].message,
            "Unterminated string literal (started with \")"
        );
        let span = result.errors[0].span.as_ref().expect("span");
        assert_eq!(span.start.line, 2);
        assert_eq!(span.start.column, 5);
        assert_eq!(span.start.offset, 10);
        assert_eq!(span.end.line, 2);
        assert_eq!(span.end.column, 18);
        assert_eq!(span.end.offset, 23);
    }

    #[test]
    fn reports_missing_reference_target_with_path_and_span_details() {
        let result = compile(
            "a@{ ns = \"alto.v1\" } = 1\nb = ~a.@.missing\n",
            CompileOptions::default(),
        );
        assert!(result.events.is_empty());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "MISSING_REFERENCE_TARGET");
        assert_eq!(
            result.errors[0].message,
            "Missing reference target: '$.a.@.missing'"
        );
        assert_eq!(result.errors[0].path.as_deref(), Some("$"));
        let span = result.errors[0].span.as_ref().expect("span");
        assert_eq!(span.start.line, 2);
        assert_eq!(span.start.column, 5);
        assert_eq!(span.start.offset, 29);
        assert_eq!(span.end.line, 2);
        assert_eq!(span.end.column, 17);
        assert_eq!(span.end.offset, 41);
    }

    #[test]
    fn classifies_missing_attribute_target_on_missing_binding_as_missing_reference_target() {
        let result = compile("b = ~a.@.missing\n", CompileOptions::default());
        assert!(result.events.is_empty());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "MISSING_REFERENCE_TARGET");
        assert_eq!(
            result.errors[0].message,
            "Missing reference target: '$.a.@.missing'"
        );
        assert_eq!(result.errors[0].path.as_deref(), Some("$"));
    }

    #[test]
    fn rejects_invalid_temporal_literals_with_aligned_messages_and_spans() {
        let cases = [
            (
                "a:date = 2024-13-13\n",
                "INVALID_DATE",
                "Invalid date literal: '2024-13-13'",
            ),
            (
                "a = 0000-1-20\n",
                "INVALID_DATE",
                "Invalid date literal: '0000-1-20'",
            ),
            (
                "a = 0000-02-1\n",
                "INVALID_DATE",
                "Invalid date literal: '0000-02-1'",
            ),
            (
                "a = 2024--02-01\n",
                "INVALID_DATE",
                "Invalid date literal: '2024--02-01'",
            ),
            (
                "a = 2024-12-01-\n",
                "INVALID_DATE",
                "Invalid date literal: '2024-12-01-'",
            ),
            (
                "a:time = 24:00\n",
                "INVALID_TIME",
                "Invalid time literal: '24:00'",
            ),
            (
                "a:datetime = 2024-13-13T09:30:00Z\n",
                "INVALID_DATETIME",
                "Invalid datetime literal: '2024-13-13T09:30:00Z'",
            ),
            (
                "a:datetime = 2007-01-02t10:10:25\n",
                "SYNTAX_ERROR",
                "Invalid datetime literal: '2007-01-02t10:10:25'",
            ),
            (
                "a:wtc = 2007-01-02t10:10:25Z&Australia/Melbourne\n",
                "SYNTAX_ERROR",
                "Invalid datetime literal: '2007-01-02t10:10:25Z&Australia/Melbourne'",
            ),
        ];

        for (source, expected_code, expected_message) in cases {
            let result = compile(source, CompileOptions::default());
            assert!(
                result.events.is_empty(),
                "expected no events for {source:?}"
            );
            assert_eq!(result.errors.len(), 1, "expected one error for {source:?}");
            assert_eq!(result.errors[0].code, expected_code);
            assert_eq!(result.errors[0].message, expected_message);
            assert!(
                result.errors[0].span.is_some(),
                "expected span for {source:?}"
            );
        }
    }

    #[test]
    fn rejects_lowercase_z_datetime_markers_as_syntax_errors() {
        for source in [
            "a:datetime = 2007-01-02T10:10:25z\n",
            "a:wtc = 2007-01-02T10:10:25z&Australia/Melbourne\n",
        ] {
            let result = compile(source, CompileOptions::default());
            assert!(
                result.events.is_empty(),
                "expected no events for {source:?}"
            );
            assert_eq!(result.errors.len(), 1, "expected one error for {source:?}");
            assert_eq!(result.errors[0].code, "SYNTAX_ERROR");
            assert!(
                result.errors[0]
                    .message
                    .starts_with("Invalid datetime literal:"),
                "{:?}",
                result.errors
            );
        }
    }

    #[test]
    fn rejects_malformed_wtc_reference_punctuation() {
        for source in [
            "z:wtc = 2025-01-01T09Z&Europe*Brussels\n",
            "z:wtc = 2025-01-01T09Z&Europe#Brussels\n",
            "z:wtc = 2025-01-01T09Z&Europe[Brussels\n",
            "z:wtc = 2025-01-01T09Z&Europe;Brussels\n",
            "z:wtc = 2025-01-01T09Z&Europe=Brussels\n",
            "z:wtc = 2025-01-01T09Z&Europe'Brussels\n",
            "z:wtc = 2025-01-01T09Z&*\n",
            "z:wtc = 2025-01-01T09Z&#\n",
            "z:wtc = 2025-01-01T09Z&Europe/Brussels&Local\n",
        ] {
            let result = compile(source, CompileOptions::default());
            assert!(
                result.events.is_empty(),
                "expected no events for {source:?}"
            );
            assert_eq!(result.errors.len(), 1, "expected one error for {source:?}");
            assert_eq!(result.errors[0].code, "SYNTAX_ERROR");
        }
    }

    #[test]
    fn accepts_valid_wtc_reference_characters() {
        for source in [
            "z:wtc = 2025-01-01T09Z&America/Port-au-Prince\n",
            "z:wtc = 2025-01-01T09Z&GB-Eire\n",
            "z:wtc = 2025-01-01T09Z&Etc/GMT-1\n",
            "z:wtc = 2025-01-01T09Z&Etc/GMT+1\n",
            "z:wtc = 2035-01-01T09:00&-36.7590183/144.2826718\n",
        ] {
            let result = compile(source, CompileOptions::default());
            assert!(result.errors.is_empty(), "{:?}", result.errors);
        }
    }

    #[test]
    fn parses_pointer_references() {
        let result = compile("target = 1\nptr = ~>target\n", CompileOptions::default());
        assert!(result.errors.is_empty());
        assert!(matches!(
            result.events[1].value,
            Value::PointerReference { .. }
        ));
    }

    #[test]
    fn parses_node_literals_with_attributes() {
        let result = compile(
            "<content@{id=\"text\", class:string=\"dark\"}(\"hello\")>\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty());
        match &result.events[0].value {
            Value::NodeLiteral {
                tag,
                attributes,
                datatype,
                children,
                ..
            } => {
                assert_eq!(tag, "content");
                assert!(datatype.is_none());
                assert_eq!(attributes.len(), 1);
                assert_eq!(attributes[0]["id"].datatype, None);
                assert_eq!(attributes[0]["class"].datatype.as_deref(), Some("string"));
                assert_eq!(children.len(), 1);
            }
            value => panic!("expected node literal, got {}", value.value_kind()),
        }
    }

    #[test]
    fn skips_structured_comments_during_parse() {
        let result = compile(
            "//# doc title\na = 1 //? inline\n/@ meta @/\nb = 2\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty());
        assert_eq!(result.events.len(), 2);
        assert_eq!(format_path(&result.events[0].path), "$.a");
        assert_eq!(format_path(&result.events[1].path), "$.b");
    }

    #[test]
    fn rejects_untyped_toggle_literals_in_strict_mode_with_aligned_message() {
        let result = compile(
            "aeon:mode = \"strict\"\ndebug = yes\n",
            CompileOptions::default(),
        );
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "UNTYPED_TOGGLE_LITERAL");
        assert_eq!(
            result.errors[0].message,
            "Untyped toggle literal in typed mode: '$.debug' requires ':toggle' type annotation"
        );
        assert_eq!(result.errors[0].path.as_deref(), Some("$.debug"));
        assert!(result.errors[0].span.is_some());
        assert!(result.events.is_empty());
    }

    #[test]
    fn custom_mode_treats_untyped_toggle_literals_like_other_untyped_values() {
        let result = compile(
            "aeon:mode = \"custom\"\ndebug = yes\n",
            CompileOptions::default(),
        );
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "UNTYPED_VALUE_IN_STRICT_MODE"
                    && error.path.as_deref() == Some("$.debug"))
        );
        assert!(
            !result
                .errors
                .iter()
                .any(|error| error.code == "UNTYPED_TOGGLE_LITERAL"
                    && error.path.as_deref() == Some("$.debug"))
        );
        assert!(result.events.is_empty());
    }

    #[test]
    fn rejects_duplicate_canonical_paths_fail_closed_with_duplicate_site_span_details() {
        let result = compile("a = 1\na = 2\n", CompileOptions::default());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "DUPLICATE_KEY");
        assert_eq!(result.errors[0].message, "Duplicate key: 'a'");
        assert_eq!(result.errors[0].path.as_deref(), Some("$.a"));
        assert_eq!(
            result.errors[0].span,
            Some(Span {
                start: Position {
                    line: 2,
                    column: 1,
                    offset: 6,
                },
                end: Position {
                    line: 2,
                    column: 6,
                    offset: 11,
                },
            })
        );
        assert!(result.events.is_empty());
        assert!(result.bindings.is_empty());
    }

    #[test]
    fn retains_first_duplicate_in_recovery_mode() {
        let result = compile(
            "a = 1\na = 2\n",
            CompileOptions {
                recovery: true,
                ..CompileOptions::default()
            },
        );
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "DUPLICATE_KEY")
        );
        assert_eq!(result.events.len(), 1);
        assert_eq!(format_path(&result.events[0].path), "$.a");
    }

    #[test]
    fn recovery_checks_datatypes_against_the_first_duplicate_bindings_metadata() {
        for (first, second, expected_mismatch_paths) in [
            ("7", "\"second\"", &[][..]),
            ("\"first\"", "7", &["$.item", "$.item.@.copy"][..]),
        ] {
            let source = format!(
                "source@{{metadata = {first}}}:number = 1\n\
                 source@{{metadata = {second}}}:number = 2\n\
                 item@{{copy:number = ~>source.@.metadata}}:number = ~>source.@.metadata\n"
            );
            for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
                for include_event_annotations in [true, false] {
                    let result = compile_owned_with_implementation(
                        source.clone(),
                        CompileOptions {
                            recovery: true,
                            include_event_annotations,
                            ..CompileOptions::default()
                        },
                        implementation,
                    );
                    assert_eq!(result.events.len(), 2);
                    assert_eq!(result.events[0].key, "source");
                    assert_eq!(
                        result.events[0].value,
                        Value::NumberLiteral { raw: "1".into() },
                    );
                    let (duplicate, mismatches) = result
                        .errors
                        .split_first()
                        .expect("duplicate key is reported");
                    assert_eq!(duplicate.code, "DUPLICATE_KEY");
                    assert_eq!(duplicate.path.as_deref(), Some("$.source"));
                    assert_eq!(
                        mismatches.len(),
                        expected_mismatch_paths.len(),
                        "{implementation:?}: {:?}",
                        result.errors
                    );
                    for (error, path) in mismatches.iter().zip(expected_mismatch_paths) {
                        assert_eq!(error.code, "DATATYPE_LITERAL_MISMATCH");
                        assert_eq!(error.path.as_deref(), Some(*path));
                        assert!(error.message.ends_with("got StringLiteral"), "{error:?}");
                    }
                }
            }
        }
    }

    #[test]
    fn datatype_references_cannot_reach_header_descendants() {
        for source in [
            r#"aeon:header = {x = {leaf@{meta = 7} = 2}}
"aeon:x" = 0
value@{copy:number = ~>["aeon:x"].leaf.@.meta}:number = ~>["aeon:x"].leaf.@.meta"#,
            r#"aeon:header = {x = [@{meta = 7} = 2]}
"aeon:x" = 0
value:number = ~>["aeon:x"][0].@.meta"#,
        ] {
            for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
                for validation_only in [false, true] {
                    let result = compile_owned_with_implementation(
                        source.to_owned(),
                        CompileOptions {
                            shallow_event_values: validation_only,
                            emit_binding_projections: !validation_only,
                            include_header: !validation_only,
                            include_event_annotations: !validation_only,
                            ..CompileOptions::default()
                        },
                        implementation,
                    );
                    assert!(
                        result
                            .errors
                            .iter()
                            .any(|error| error.code == "MISSING_REFERENCE_TARGET"),
                        "{source}\n{implementation:?}, validation_only={validation_only}: {:?}",
                        result.errors
                    );
                }
            }
        }
    }

    #[test]
    fn validation_only_accepts_header_and_body_at_the_same_descendant_path() {
        let source = r#"aeon:header = {
  x = {leaf@{meta = "header"} = "header"}
  items = [{leaf = "header"}]
}
"aeon:x" = {leaf@{meta = 7} = 3}
"aeon:items" = [{leaf = 4}]
value@{metadata:number = ~>["aeon:x"].leaf.@.meta}:number = ~>["aeon:x"].leaf
indexed:number = ~>["aeon:items"][0].leaf"#;
        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            let result = compile_owned_with_implementation(
                source.to_owned(),
                CompileOptions {
                    shallow_event_values: true,
                    emit_binding_projections: false,
                    include_header: false,
                    include_event_annotations: false,
                    ..CompileOptions::default()
                },
                implementation,
            );
            assert!(
                result.errors.is_empty(),
                "{implementation:?}: {:?}",
                result.errors
            );
        }
    }

    #[test]
    fn datatype_references_use_body_values_when_header_paths_overlap() {
        let header = r#"aeon:x = {leaf = "header"}"#;
        let body = r#""aeon:x" = {leaf = 3}"#;
        for (first, second, target, datatype, value_kind) in [
            (
                header,
                body,
                r#"~["aeon:x"].leaf"#,
                "number",
                "NumberLiteral",
            ),
            (
                r#"aeon:x = ["header"]"#,
                r#""aeon:x" = [[]]"#,
                r#"~["aeon:x"][0]"#,
                "list",
                "ListNode",
            ),
        ] {
            let source =
                format!("{first}\n{second}\nok:{datatype} = {target}\nbad:string = {target}");
            for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
                for validation_only in [false, true] {
                    let result = compile_owned_with_implementation(
                        source.clone(),
                        CompileOptions {
                            shallow_event_values: validation_only,
                            emit_binding_projections: !validation_only,
                            include_header: !validation_only,
                            include_event_annotations: !validation_only,
                            ..CompileOptions::default()
                        },
                        implementation,
                    );
                    let [error] = result.errors.as_slice() else {
                        panic!(
                            "{source}\n{implementation:?}, validation_only={validation_only}: {:?}",
                            result.errors
                        );
                    };
                    assert_eq!(error.code, "DATATYPE_LITERAL_MISMATCH");
                    assert_eq!(error.path.as_deref(), Some("$.bad"));
                    assert!(error.message.ends_with(value_kind), "{error:?}");
                }
            }
        }
    }

    #[test]
    fn reference_validation_publishes_only_body_metadata() {
        let header = r#"aeon:header = {x = {leaf@{meta = 7} = 2}, items = [@{meta = 8} = 4]}"#;
        for (body, expected) in [
            (
                r#""aeon:x" = {leaf = 3}
out = ~>["aeon:x"].leaf.@.meta"#,
                &["MISSING_REFERENCE_TARGET"][..],
            ),
            (
                r#""aeon:items" = [3]
out = ~>["aeon:items"][0].@.meta"#,
                &["MISSING_REFERENCE_TARGET"][..],
            ),
            (
                r#"out = ~>["aeon:x"].leaf.@.meta
"aeon:x" = {leaf@{meta = 9} = 3}"#,
                &["FORWARD_REFERENCE"][..],
            ),
            (
                r#"out = ~>["aeon:x"].leaf
"aeon:x" = {leaf = 3}"#,
                &["FORWARD_REFERENCE"][..],
            ),
            (
                r#""aeon:x" = {leaf@{meta = 9} = 3}
out = ~>["aeon:x"].leaf.@.meta"#,
                &[][..],
            ),
            (
                r#""aeon:x" = 3
out = ~>["aeon:x"].leaf.@.meta"#,
                &["MISSING_REFERENCE_TARGET"][..],
            ),
        ] {
            let source = format!("{header}\n{body}");
            for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
                for validation_only in [false, true] {
                    let result = compile_owned_with_implementation(
                        source.clone(),
                        CompileOptions {
                            shallow_event_values: validation_only,
                            emit_binding_projections: !validation_only,
                            include_header: !validation_only,
                            include_event_annotations: !validation_only,
                            ..CompileOptions::default()
                        },
                        implementation,
                    );
                    let codes = result
                        .errors
                        .iter()
                        .map(|error| error.code.as_str())
                        .collect::<Vec<_>>();
                    assert_eq!(
                        codes, expected,
                        "{source}\n{implementation:?}, validation_only={validation_only}: {:?}",
                        result.errors
                    );
                }
            }
        }
    }

    #[test]
    fn validation_only_reports_duplicates_within_the_same_plane_after_an_overlap() {
        let source = r#"aeon:x = [2]
"aeon:x" = [1]
"aeon:x" = [3]"#;
        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            let result = compile_owned_with_implementation(
                source.to_owned(),
                CompileOptions {
                    shallow_event_values: true,
                    emit_binding_projections: false,
                    include_header: false,
                    include_event_annotations: false,
                    ..CompileOptions::default()
                },
                implementation,
            );
            let diagnostics = result
                .errors
                .iter()
                .map(|error| {
                    (
                        error.code.as_str(),
                        error.path.as_deref(),
                        error.span.map(|span| span.start.line),
                    )
                })
                .collect::<Vec<_>>();
            assert_eq!(
                diagnostics,
                [
                    ("DUPLICATE_KEY", Some(r#"$.["aeon:x"]"#), Some(3)),
                    ("DUPLICATE_KEY", Some(r#"$.["aeon:x"][0]"#), Some(3)),
                ],
                "{implementation:?}"
            );
        }
    }

    #[test]
    fn recovery_checks_datatypes_against_retained_duplicate_descendants() {
        let source = r#"source = {earlier = 1, shared@{metadata = 7}:number = 1}
source = {child@{metadata = 7}:number = 2, shared@{metadata = "discarded"}:number = 2}
item@{copy:number = ~>source.child.@.metadata}:number = ~>source.child.@.metadata
other:number = ~>source.shared.@.metadata"#;
        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            for include_event_annotations in [true, false] {
                let result = compile_owned_with_implementation(
                    source.to_owned(),
                    CompileOptions {
                        recovery: true,
                        include_event_annotations,
                        ..CompileOptions::default()
                    },
                    implementation,
                );
                let diagnostics = result
                    .errors
                    .iter()
                    .map(|error| (error.code.as_str(), error.path.as_deref()))
                    .collect::<Vec<_>>();
                assert_eq!(
                    diagnostics,
                    [
                        ("DUPLICATE_KEY", Some("$.source")),
                        ("DUPLICATE_KEY", Some("$.source.shared"))
                    ],
                    "{implementation:?}, include_event_annotations={include_event_annotations}"
                );
                assert!(
                    result
                        .events
                        .iter()
                        .any(|event| format_path(&event.path) == "$.source.child")
                );
            }
        }
    }

    #[test]
    fn reports_nested_duplicate_object_member_path() {
        let result = compile(
            "app:object = {\n  config:object = {\n    name:string = \"first\"\n    name:string = \"second\"\n  }\n}\n",
            CompileOptions::default(),
        );
        let error = result
            .errors
            .iter()
            .find(|error| error.code == "DUPLICATE_KEY")
            .expect("duplicate nested object member should be reported");
        assert_eq!(error.path.as_deref(), Some("$.app.config.name"));
    }

    #[test]
    fn accepts_literal_words_as_shorthand_header_field_names() {
        let source =
            "aeon:yes = \"yes\"\naeon:true = false\naeon:on = off\n\"aeon:yes\" = \"body\"";
        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            let result = compile_owned_with_implementation(
                source.to_owned(),
                CompileOptions::default(),
                implementation,
            );
            assert!(
                result.errors.is_empty(),
                "{implementation:?}: {:?}",
                result.errors
            );
            let header = result.header.expect("shorthand header");
            assert_eq!(header.order, ["yes", "true", "on"]);
            assert!(matches!(
                header.fields.get("yes"),
                Some(Value::StringLiteral { value, .. }) if value == "yes"
            ));
            assert!(matches!(
                header.fields.get("true"),
                Some(Value::BooleanLiteral { raw }) if raw == "false"
            ));
            assert!(matches!(
                header.fields.get("on"),
                Some(Value::ToggleLiteral { raw }) if raw == "off"
            ));
            assert_eq!(result.events.len(), 1);
            assert_eq!(result.events[0].source_plane, SourcePlane::Body);
            assert_eq!(result.events[0].key, "aeon:yes");
        }
    }

    #[test]
    fn noninitial_aeon_prefix_uses_normal_binding_and_attribute_syntax() {
        let source = r#"aeon:header = { version = "1" }
obj = { aeon:yes = "nested" }
aeon:yes = "late"
item@{aeon:yes = "attribute"} = 3"#;
        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            let result = compile_owned_with_implementation(
                source.to_owned(),
                CompileOptions::default(),
                implementation,
            );
            assert!(
                result.errors.is_empty(),
                "{implementation:?}: {:?}",
                result.errors
            );
            assert_eq!(result.header.expect("structured header").order, ["version"]);
            for path in ["$.obj.aeon", "$.aeon"] {
                let event = result
                    .events
                    .iter()
                    .find(|event| format_path(&event.path) == path)
                    .expect("body event");
                assert_eq!(event.source_plane, SourcePlane::Body);
                assert_eq!(event.datatype.as_deref(), Some("yes"));
            }
            let item = result
                .events
                .iter()
                .find(|event| event.key == "item")
                .expect("annotated body event");
            assert_eq!(item.annotations["aeon"].datatype.as_deref(), Some("yes"));

            let late_wrapper = compile_owned_with_implementation(
                "aeon:yes = true\nbody = 1\naeon:header = {}".to_owned(),
                CompileOptions::default(),
                implementation,
            );
            assert_eq!(late_wrapper.errors.len(), 1);
            assert_eq!(late_wrapper.errors[0].code, "SYNTAX_ERROR");
            assert_eq!(
                late_wrapper.errors[0].message,
                "Structured headers must appear before body bindings"
            );
        }
    }

    #[test]
    fn rejects_duplicate_shorthand_header_keys_before_projection() {
        let source = r#"aeon:yes = "one"
aeon:yes = "two"
"aeon:yes" = "body""#;
        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            for include_header in [true, false] {
                let result = compile_owned_with_implementation(
                    source.to_owned(),
                    CompileOptions {
                        include_header,
                        ..CompileOptions::default()
                    },
                    implementation,
                );
                assert_eq!(result.errors.len(), 1, "{implementation:?}");
                let error = &result.errors[0];
                assert_eq!(error.code, "DUPLICATE_KEY");
                assert_eq!(error.path.as_deref(), Some(r#"$.<"aeon">.yes"#));
                assert_eq!(error.span.map(|span| span.start.line), Some(2));
                assert!(result.events.is_empty());
            }
        }
    }

    #[test]
    fn sofia_keeps_header_position_and_duplicates_across_streaming_chunks() {
        let padding = "x".repeat(512 * 1024);
        let late = compile_owned_with_implementation(
            format!("body = 1\n// {padding}\naeon:yes = \"late\""),
            CompileOptions::default(),
            ParserImplementation::Sofia,
        );
        assert!(late.errors.is_empty(), "{:?}", late.errors);
        assert!(
            late.header
                .as_ref()
                .is_none_or(|header| header.order.is_empty())
        );
        assert_eq!(late.events[1].key, "aeon");
        assert_eq!(late.events[1].datatype.as_deref(), Some("yes"));

        let duplicate = compile_owned_with_implementation(
            format!("aeon:yes = \"one\"\n// {padding}\naeon:yes = \"two\"\nbody = 1"),
            CompileOptions {
                include_header: false,
                ..CompileOptions::default()
            },
            ParserImplementation::Sofia,
        );
        assert_eq!(duplicate.errors.len(), 1, "{:?}", duplicate.errors);
        assert_eq!(duplicate.errors[0].code, "DUPLICATE_KEY");
        assert!(duplicate.events.is_empty());
    }

    #[test]
    fn rejects_mixed_structured_and_shorthand_headers_with_message_and_span_details() {
        let result = compile(
            "aeon:header = { profile = \"core\" }\naeon:mode = \"strict\"\na:int32 = 1\n",
            CompileOptions::default(),
        );
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "HEADER_CONFLICT");
        assert_eq!(
            result.errors[0].message,
            "Header conflict: cannot use both structured header (aeon:header) and shorthand header fields"
        );
        assert_eq!(result.errors[0].path.as_deref(), Some("$"));
        assert_eq!(
            result.errors[0].span,
            Some(Span {
                start: Position {
                    line: 1,
                    column: 1,
                    offset: 0,
                },
                end: Position {
                    line: 2,
                    column: 21,
                    offset: 55,
                },
            })
        );
        assert!(result.events.is_empty());
    }

    #[test]
    fn structured_header_allows_newline_layout_between_key_tokens() {
        let result = compile(
            "aeon\n:\nheader = {\n  mode:\nstring = \"strict\"\n}\na:string = \"ok\"\n",
            CompileOptions::default(),
        );
        assert_eq!(result.errors, Vec::new());
        assert_eq!(result.events.len(), 1);
        assert_eq!(format_path(&result.events[0].path), "$.a");
        assert!(matches!(
            result.header.expect("header").fields.get("mode"),
            Some(Value::StringLiteral { value, .. }) if value == "strict"
        ));
    }

    #[test]
    fn parses_structured_header_split_across_whitespace_and_newlines() {
        let result = compile(
            "aeon\n:\nheader = {\n  mode:\nstring = \"strict\"\n  encoding:string = \"utf-8\"\n}\n",
            CompileOptions {
                max_separator_depth: 8,
                ..CompileOptions::default()
            },
        );

        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(
            result
                .header
                .as_ref()
                .map(|header| header.fields.keys().cloned().collect::<Vec<_>>()),
            Some(vec![String::from("encoding"), String::from("mode")])
        );
        assert!(result.events.is_empty());
    }

    #[test]
    fn supports_datatype_after_attribute_block() {
        let result = compile(
            "a@{ ns = \"alto.v1\" }:int32 = 3\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty());
        assert_eq!(result.events.len(), 1);
        assert_eq!(result.events[0].datatype.as_deref(), Some("int32"));
        assert_eq!(
            result.events[0].annotations["ns"].value,
            Some(Value::StringLiteral {
                value: String::from("alto.v1"),
                raw: String::from("alto.v1"),
                delimiter: '"',
                trimticks: None,
            })
        );
    }

    #[test]
    fn treats_structured_header_metadata_as_control_plane_in_strict_mode() {
        let result = compile(
            "aeon:header = {\n  mode = \"strict\"\n  version = \"1\"\n  profile = \"aeon.gp.profile.v1\"\n  schema = \"altopelago.example.schema.v1\"\n}\nname:string = \"AEON\"\n",
            CompileOptions::default(),
        );

        assert!(result.errors.is_empty());
        assert!(!result.events.is_empty());
    }

    #[test]
    fn consumer_selected_transport_mode_overrides_declared_strict_mode() {
        let result = compile(
            "aeon:mode = \"strict\"\nname = \"AEON\"\n",
            CompileOptions {
                mode: Some(BehaviorMode::Transport),
                ..CompileOptions::default()
            },
        );

        assert!(result.errors.is_empty());
        assert!(!result.events.is_empty());
    }

    #[test]
    fn supports_single_quoted_keys_and_references() {
        let result = compile(
            "'single\\'quote':int32 = 2\nref = ~['single\\'quote']\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty());
        assert_eq!(result.events.len(), 2);
    }

    #[test]
    fn rejects_backtick_quoted_keys() {
        let result = compile("`hello`:number = 2\n", CompileOptions::default());
        assert!(result.errors.iter().any(|error| {
            error.code == "SYNTAX_ERROR"
                && error
                    .message
                    .contains("Backtick strings are not valid keys")
        }));
    }

    #[test]
    fn rejects_duplicate_top_level_datatype_annotations() {
        let result = compile("c:number:number = 2\n", CompileOptions::default());
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "SYNTAX_ERROR"
                    && error.message.contains("Expected '=' after key 'c'"))
        );
    }

    #[test]
    fn rejects_multiple_bindings_in_single_datatype_slot() {
        let result = compile("c:number, b:number = 2\n", CompileOptions::default());
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "SYNTAX_ERROR"
                    && error.message.contains("Expected '=' after key 'c'"))
        );
    }

    #[test]
    fn rejects_unquoted_comma_separator_clarifiers() {
        let result = compile("badSepType2:sep[,] = ^0,0,0,\n", CompileOptions::default());
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "SYNTAX_ERROR"
                    && error.message.contains("Expected clarifier value"))
        );
    }

    #[test]
    fn recovers_past_old_separator_clarifiers_to_report_syntax_errors() {
        let result = compile(
            "badSepType1:matrix[,][;] = ^1,2,3;4,5,6\nbadSepType2:sep[,] = ^0,0,0,\n",
            CompileOptions::default(),
        );
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "SYNTAX_ERROR")
        );
    }

    #[test]
    fn rejects_unquoted_slash_separator_clarifiers() {
        let result = compile("badSepType3:sep[/] = ^000.000\n", CompileOptions::default());
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "SYNTAX_ERROR")
        );
    }

    #[test]
    fn accepts_reserved_angle_separator_datatypes() {
        let result = compile(
            "a:sep[\"<\"] = ^a<b\nb:sep[\">\"] = ^a>b\nc:sep[\"<\"] = ^a<b\nd:sep[\">\"] = ^a>b\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
    }

    #[test]
    fn accepts_reserved_caret_separator_datatypes() {
        let result = compile(
            "a:sep[\"^\"] = ^a^b\nb:sep[\"^\"] = ^a^b\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
    }

    #[test]
    fn rejects_inline_separator_boundary_collisions_in_lists() {
        let result = compile(
            "badInline1 = [ ^0,0 , 0,1 ]\nbadInline2 = [ ^0,0,0,1 ]\n",
            CompileOptions::default(),
        );
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "INVALID_SEPARATOR_CHAR"),
            "{:?}",
            result.errors
        );
    }

    #[test]
    fn compiles_empty_quoted_keys_and_references() {
        let result = compile(
            "a = { \"\" = 1 }\nv = ~a.[\"\"]\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(
            crate::pathing::format_path(&result.events[1].path),
            "$.a.[\"\"]"
        );
    }

    #[test]
    fn recovers_to_quoted_key_bindings_after_parse_errors() {
        let result = parse_document_from_tokens_recovery_with_implementation(
            "a = }\n\"\" = 2\n",
            ParserLimits::new(64, 1, 1, 1, 32, 128),
            ParserImplementation::Baseline,
        );
        assert!(!result.errors.is_empty());
        assert!(result.bindings.iter().any(|binding| binding.key.is_empty()));
    }

    #[test]
    fn accepts_numeric_radix_clarifiers_for_downstream_validation() {
        let result = compile(
            "a:radix[.2] = %2\nb:radix[1] = %2\nc:radix[65] = %2\nd:radix[333333333333333333333333333333333333333333333333333333] = %2\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events[0].datatype.as_deref(), Some("radix[0.2]"));
        assert_eq!(result.events[1].datatype.as_deref(), Some("radix[1]"));
        assert_eq!(result.events[2].datatype.as_deref(), Some("radix[65]"));
    }

    #[test]
    fn rejects_invalid_numeric_datatype_clarifiers() {
        let result = compile("a:radix[03] = %2\n", CompileOptions::default());
        assert!(result.events.is_empty());
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "INVALID_NUMBER"),
            "{:?}",
            result.errors
        );
    }

    #[test]
    fn rejects_missing_datatype_name_after_binding_colon() {
        let result = compile("a::n = 0\n", CompileOptions::default());
        assert!(result.events.is_empty());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "SYNTAX_ERROR");
        assert_eq!(result.errors[0].message, "Expected datatype annotation");
    }

    #[test]
    fn rejects_quoted_type_names() {
        let result = compile("a:'string' = 'hello world'\n", CompileOptions::default());
        assert!(result.errors.iter().any(|error| {
            error.code == "SYNTAX_ERROR"
                && error
                    .message
                    .contains("Quoted type names are not supported")
        }));
    }

    #[test]
    fn accepts_singleton_tuple_literals() {
        let result = compile("aa:tuple<string> = (3)\n", CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);
    }

    #[test]
    fn accepts_singleton_tuple_literals_with_trailing_comma() {
        let result = compile("aa:tuple<string> = (3,)\n", CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);
    }

    #[test]
    fn rejects_attribute_datatype_mismatches_with_aligned_message() {
        let result = compile("b@{n:string=3}:n = 3\n", CompileOptions::default());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "DATATYPE_LITERAL_MISMATCH");
        assert_eq!(
            result.errors[0].message,
            "Datatype/literal mismatch at '$.b.@.n': datatype ':string' expects StringLiteral, got NumberLiteral"
        );
        assert_eq!(result.errors[0].path.as_deref(), Some("$.b.@.n"));
    }

    #[test]
    fn accepts_typed_attribute_reference_chains() {
        let source = concat!(
            "aeon:mode = \"transport\"\n",
            "target:list = [1]\n",
            "alias:list = ~>target\n",
            "item@{first:list = ~>alias, second:list = ~item.@.first, third:list = ~>item.@.second}:number = 1\n",
        );
        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            let result = compile_owned_with_implementation(
                source.to_owned(),
                CompileOptions::default(),
                implementation,
            );
            assert!(
                result.errors.is_empty(),
                "{implementation:?}: {:?}",
                result.errors
            );
            let item = result
                .events
                .iter()
                .find(|event| event.key == "item")
                .expect("compiled document must contain the item binding");
            for (key, kind) in [
                ("first", "PointerReference"),
                ("second", "CloneReference"),
                ("third", "PointerReference"),
            ] {
                assert_eq!(
                    item.annotations[key]
                        .value
                        .as_ref()
                        .expect("typed attribute must retain its value")
                        .value_kind(),
                    kind
                );
            }
        }
    }

    #[test]
    fn reports_terminal_kind_of_mismatched_attribute_reference_chain() {
        let source = concat!(
            "aeon:mode = \"transport\"\n",
            "target:list = [1]\n",
            "alias:list = ~>target\n",
            "item@{value:number = ~>alias}:number = 1\n",
        );
        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            let result = compile_owned_with_implementation(
                source.to_owned(),
                CompileOptions::default(),
                implementation,
            );
            assert!(result.events.is_empty(), "{implementation:?}");
            assert_eq!(
                result.errors.len(),
                1,
                "{implementation:?}: {:?}",
                result.errors
            );
            assert_eq!(
                result.errors[0].code, "DATATYPE_LITERAL_MISMATCH",
                "{implementation:?}"
            );
            assert_eq!(
                result.errors[0].message,
                "Datatype/literal mismatch at '$.item.@.value': datatype ':number' expects NumberLiteral, got ListNode",
                "{implementation:?}"
            );
        }
    }

    #[test]
    fn resolves_typed_attribute_reference_chains_without_emitting_annotations() {
        let source = concat!(
            "source@{items:list = [1], metadata:object = { code:number = 2 }}:number = 0\n",
            "item@{itemsAlias:list = ~>source.@.items, metadataAlias:object = ~source.@.metadata}:number = 1\n",
            "next@{items:list = ~item.@.itemsAlias, metadata:object = ~>item.@.metadataAlias}:number = 2\n",
        );
        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            for shallow_event_values in [false, true] {
                let options = CompileOptions {
                    include_event_annotations: false,
                    include_header: !shallow_event_values,
                    emit_binding_projections: !shallow_event_values,
                    shallow_event_values,
                    ..CompileOptions::default()
                };
                let result =
                    compile_owned_with_implementation(source.to_owned(), options, implementation);
                assert!(
                    result.errors.is_empty(),
                    "{implementation:?}: {:?}",
                    result.errors
                );
                assert!(
                    result
                        .events
                        .iter()
                        .all(|event| event.annotations.is_empty())
                );
            }
        }
    }

    #[test]
    fn typed_attributes_resolve_metadata_and_payload_fields_of_indexed_items() {
        let source = concat!(
            "source = [@{leaf:number = 7} = {field:number = 8}]\n",
            "item@{metadata:number = ~>source[0].@.leaf, payload:number = ~>source[0].field}:number = 1\n",
        );
        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            for options in [
                CompileOptions::default(),
                CompileOptions {
                    include_event_annotations: false,
                    include_header: false,
                    emit_binding_projections: false,
                    shallow_event_values: true,
                    ..CompileOptions::default()
                },
            ] {
                let result =
                    compile_owned_with_implementation(source.to_owned(), options, implementation);
                assert!(
                    result.errors.is_empty(),
                    "{implementation:?}: {:?}",
                    result.errors
                );
            }
        }
    }

    #[test]
    fn strict_mode_rejects_untyped_attribute_entries() {
        let result = compile(
            "aeon:mode = \"strict\"\nb@{n=3}:n = 3\n",
            CompileOptions::default(),
        );
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "UNTYPED_VALUE_IN_STRICT_MODE"
                    && error.path.as_deref() == Some("$.b.@.n")),
            "{:?}",
            result.errors
        );
    }

    #[test]
    fn strict_mode_rejects_untyped_node_head_attribute_entries() {
        let result = compile(
            "aeon:mode = \"strict\"\n<content@{id=\"text\", class=\"dark\"}(\"hello\")>\n",
            CompileOptions::default(),
        );
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "UNTYPED_VALUE_IN_STRICT_MODE"
                    && error.path.as_deref() == Some("$.content.@.id")),
            "{:?}",
            result.errors
        );
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "UNTYPED_VALUE_IN_STRICT_MODE"
                    && error.path.as_deref() == Some("$.content.@.class")),
            "{:?}",
            result.errors
        );
    }

    #[test]
    fn strict_mode_accepts_typed_attribute_entries() {
        let result = compile(
            "aeon:mode = \"strict\"\nb@{n:number=3}:n = 3\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
    }

    #[test]
    fn accepts_typed_null_literals_and_rejects_number_for_null_datatype() {
        let ok = compile(
            "value:null = !none\nreason:null = !\"postponed\"\n",
            CompileOptions::default(),
        );
        assert!(ok.errors.is_empty(), "{:?}", ok.errors);
        assert_eq!(ok.events[0].value.value_kind(), "NullLiteral");
        assert_eq!(ok.events[1].value.value_kind(), "NullLiteral");

        let result = compile("value:null = 0\n", CompileOptions::default());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "DATATYPE_LITERAL_MISMATCH");
        assert_eq!(
            result.errors[0].message,
            "Datatype/literal mismatch at '$.value': datatype ':null' expects NullLiteral, got NumberLiteral"
        );
        assert_eq!(result.errors[0].path.as_deref(), Some("$.value"));
    }

    #[test]
    fn accepts_not_set_null_sentinel() {
        let ok = compile("value:null = !notSet\n", CompileOptions::default());
        assert!(ok.errors.is_empty(), "{:?}", ok.errors);
        match &ok.events[0].value {
            Value::NullLiteral { mode, value, .. } => {
                assert_eq!(mode, &NullLiteralMode::Reserved);
                assert_eq!(value, "notSet");
            }
            other => panic!("expected NullLiteral, got {:?}", other),
        }
    }

    #[test]
    fn custom_bracket_specs_allow_single_digit_for_separator_and_radix_literals() {
        let separator_result = compile(
            "aeon:mode = \"strict\"\na:custom[2] = ^a2a\n",
            CompileOptions {
                datatype_policy: Some(DatatypePolicy::AllowCustom),
                ..CompileOptions::default()
            },
        );
        assert!(
            separator_result.errors.is_empty(),
            "{:?}",
            separator_result.errors
        );

        let radix_result = compile(
            "aeon:mode = \"strict\"\nb:custom[2] = %0101\n",
            CompileOptions {
                datatype_policy: Some(DatatypePolicy::AllowCustom),
                ..CompileOptions::default()
            },
        );
        assert!(radix_result.errors.is_empty(), "{:?}", radix_result.errors);
    }

    #[test]
    fn core_allows_scalar_values_for_generic_custom_datatypes() {
        let result = compile(
            "aeon:mode = \"custom\"\na:custom<custom> = 0\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
    }

    #[test]
    fn custom_mode_allows_list_and_tuple_values_for_generic_custom_datatypes() {
        let list_result = compile(
            "aeon:mode = \"custom\"\nb:custom<custom> = [2]\n",
            CompileOptions::default(),
        );
        assert!(list_result.errors.is_empty(), "{:?}", list_result.errors);

        let tuple_result = compile(
            "aeon:mode = \"custom\"\nc:custom<custom> = (2)\n",
            CompileOptions::default(),
        );
        assert!(tuple_result.errors.is_empty(), "{:?}", tuple_result.errors);
    }

    #[test]
    fn custom_mode_allows_scalar_values_for_clarified_custom_datatypes() {
        let radix_like_result = compile(
            "aeon:mode = \"custom\"\nd:custom[3] = 3\n",
            CompileOptions::default(),
        );
        assert!(
            radix_like_result.errors.is_empty(),
            "{:?}",
            radix_like_result.errors
        );

        let separator_like_result = compile(
            "aeon:mode = \"custom\"\ne:custom[\".\"] = 3\n",
            CompileOptions::default(),
        );
        assert!(
            separator_like_result.errors.is_empty(),
            "{:?}",
            separator_like_result.errors
        );
    }

    #[test]
    fn custom_mode_preserves_custom_clarifier_bindings() {
        let radix_result = compile(
            "aeon:mode = \"custom\"\nf:custom[2] = %10101\n",
            CompileOptions::default(),
        );
        assert!(radix_result.errors.is_empty(), "{:?}", radix_result.errors);

        let separator_result = compile(
            "aeon:mode = \"custom\"\ng:custom[\".\"] = ^1.1.1\n",
            CompileOptions::default(),
        );
        assert!(
            separator_result.errors.is_empty(),
            "{:?}",
            separator_result.errors
        );

        let ambiguous_result = compile(
            "aeon:mode = \"custom\"\nh:custom[1] = ^1.1.1\n",
            CompileOptions::default(),
        );
        assert!(
            ambiguous_result.errors.is_empty(),
            "{:?}",
            ambiguous_result.errors
        );
    }

    #[test]
    fn custom_mode_allows_generic_custom_datatypes_with_clarifiers() {
        let result = compile(
            "aeon:mode = \"custom\"\na:custom<custom>[\".\"] = [2]\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
    }

    #[test]
    fn custom_mode_ignores_angle_brackets_inside_clarifiers() {
        assert!(datatype_has_generic_args("custom<custom>"));
        assert!(!datatype_has_generic_args("custom[\"<\",\">\"]"));
    }

    #[test]
    fn custom_numeric_clarifiers_do_not_constrain_separator_or_radix_literals() {
        let separator_result = compile(
            "aeon:mode = \"strict\"\na:test[22] = ^300x200\n",
            CompileOptions {
                datatype_policy: Some(DatatypePolicy::AllowCustom),
                ..CompileOptions::default()
            },
        );
        assert!(
            separator_result.errors.is_empty(),
            "{:?}",
            separator_result.errors
        );

        let radix_result = compile(
            "aeon:mode = \"strict\"\nb:test[22] = %0101\n",
            CompileOptions {
                datatype_policy: Some(DatatypePolicy::AllowCustom),
                ..CompileOptions::default()
            },
        );
        assert!(radix_result.errors.is_empty(), "{:?}", radix_result.errors);
    }

    #[test]
    fn custom_string_clarifiers_do_not_constrain_separator_or_radix_literals() {
        let separator_result = compile(
            "aeon:mode = \"strict\"\na:custom[\".\"] = ^300x200\n",
            CompileOptions {
                datatype_policy: Some(DatatypePolicy::AllowCustom),
                ..CompileOptions::default()
            },
        );
        assert!(
            separator_result.errors.is_empty(),
            "{:?}",
            separator_result.errors
        );

        let radix_result = compile(
            "aeon:mode = \"strict\"\nb:custom[\".\"] = %0101\n",
            CompileOptions {
                datatype_policy: Some(DatatypePolicy::AllowCustom),
                ..CompileOptions::default()
            },
        );
        assert!(radix_result.errors.is_empty(), "{:?}", radix_result.errors);
    }

    #[test]
    fn custom_clarifier_values_outside_core_meaning_are_allowed() {
        let result = compile(
            "aeon:mode = \"strict\"\na:custom[222] = %222\n",
            CompileOptions {
                datatype_policy: Some(DatatypePolicy::AllowCustom),
                ..CompileOptions::default()
            },
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
    }

    #[test]
    fn core_preserves_reserved_scalar_datatype_generics() {
        let result = compile(
            "a:n<string> = 3\nb:boolean<toggle> = true",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events[0].datatype.as_deref(), Some("n<string>"));
        assert_eq!(
            result.events[1].datatype.as_deref(),
            Some("boolean<toggle>")
        );
    }

    #[test]
    fn preserves_reserved_datatype_clarifiers_without_core_meaning() {
        let result = compile(
            "aeon:mode = \"strict\"\na:n[10] = 22\nb:string[333] = \"hello world\"\nr:radix2[4] = %111\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events[0].datatype.as_deref(), Some("n[10]"));
        assert_eq!(result.events[1].datatype.as_deref(), Some("string[333]"));
        assert_eq!(result.events[2].datatype.as_deref(), Some("radix2[4]"));
    }

    #[test]
    fn gp_profile_rejects_disallowed_datatype_clarifiers() {
        let result = compile(
            "aeon:profile = \"aeon.gp.profile.v1\"\na:n[3] = 3\n",
            CompileOptions::default(),
        );
        assert!(result.events.is_empty());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(
            result.errors[0].code,
            "PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED"
        );
    }

    #[test]
    fn gp_profile_allows_custom_clarifiers_for_separator_and_radix_literals() {
        let result = compile(
            "aeon:profile = \"aeon.gp.profile.v1\"\nversion:ver[\".\"] = ^1.2.0\nseparator_numeric:custom[2] = ^a2a\nradix_numeric:bits[2] = %10101\nradix_string:bits[\"binary\"] = %10101\n",
            CompileOptions {
                mode: Some(BehaviorMode::Strict),
                datatype_policy: Some(DatatypePolicy::AllowCustom),
                ..CompileOptions::default()
            },
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(
            result
                .events
                .iter()
                .map(|event| event.datatype.as_deref())
                .collect::<Vec<_>>(),
            vec![
                Some("ver[\".\"]"),
                Some("custom[2]"),
                Some("bits[2]"),
                Some("bits[\"binary\"]"),
            ]
        );
    }

    #[test]
    fn gp_profile_rejects_custom_clarifiers_for_other_literal_families() {
        let result = compile(
            "aeon:profile = \"aeon.gp.profile.v1\"\nvalue:custom[\".\"] = \"1.2.0\"\n",
            CompileOptions {
                mode: Some(BehaviorMode::Strict),
                datatype_policy: Some(DatatypePolicy::AllowCustom),
                ..CompileOptions::default()
            },
        );
        assert!(result.events.is_empty());
        assert_eq!(
            result.errors[0].code,
            "PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED"
        );
    }

    #[test]
    fn gp_profile_validates_radix_datatype_clarifiers() {
        let result = compile(
            "aeon:profile = \"aeon.gp.profile.v1\"\nb:radix[\"hello\"] = %01\n",
            CompileOptions::default(),
        );
        assert!(result.events.is_empty());
        assert!(result.errors.iter().any(|error| {
            error.code == "PROFILE_DATATYPE_CLARIFIER_INVALID" || error.code == "DATATYPE_SHAPE"
        }));
    }

    #[test]
    fn gp_profile_allows_encoding_name_clarifiers() {
        for source in [
            "aeon:profile = \"aeon.gp.profile.v1\"\ncode:encoding[\"base58\"] = &FFF\n",
            "aeon:profile = \"aeon.gp.profile.v1\"\ncode:inline[\"base58\"] = &FFF\n",
            "aeon:profile = \"aeon.gp.profile.v1\"\ncode:embed[\"base58\"] = &FFF\n",
        ] {
            let result = compile(source, CompileOptions::default());
            assert!(result.errors.is_empty(), "{:?}", result.errors);
        }
    }

    #[test]
    fn gp_profile_rejects_invalid_encoding_name_clarifiers() {
        let result = compile(
            "aeon:profile = \"aeon.gp.profile.v1\"\ncode:encoding[58] = &FFF\n",
            CompileOptions::default(),
        );
        assert!(result.events.is_empty());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "PROFILE_DATATYPE_CLARIFIER_INVALID");
    }

    #[test]
    fn gp_profile_option_enables_datatype_clarifier_validation() {
        let result = compile(
            "a:n[3] = 3\n",
            CompileOptions {
                profile: Some(String::from("aeon.gp.profile.v1")),
                ..CompileOptions::default()
            },
        );
        assert!(result.events.is_empty());
        assert_eq!(
            result.errors[0].code,
            "PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED"
        );
    }

    #[test]
    fn rejects_empty_separator_literals() {
        let result = compile("blue:sep = ^\n", CompileOptions::default());
        assert!(!result.errors.is_empty());
    }

    #[test]
    fn rejects_hex_literals_with_trailing_underscore() {
        let result = compile("blue = #FF_FF_FF_\n", CompileOptions::default());
        assert!(!result.errors.is_empty());
    }

    #[test]
    fn rejects_untyped_hex_literals_with_double_underscore() {
        let result = compile("blue = #F__f\n", CompileOptions::default());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "SYNTAX_ERROR");
    }

    #[test]
    fn rejects_asterisk_delimited_preprocessor_placeholders() {
        let result = compile("password = *secret-key*\n", CompileOptions::default());
        assert!(!result.errors.is_empty());
        assert_eq!(result.errors[0].code, "SYNTAX_ERROR");
    }

    #[test]
    fn supports_backtick_strings_and_multiline_node_introducers() {
        let result = compile(
            "text:string = `hello`\n<content(\n  <span@{id=\"text\"}:node(\n    `world`\n  )>\n)>\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty());
        assert_eq!(result.events.len(), 4);
        assert!(matches!(
            result.events[0].value,
            Value::StringLiteral { .. }
        ));
        assert!(matches!(result.events[1].value, Value::NodeLiteral { .. }));
    }

    #[test]
    fn anonymous_typed_sequence_items_emit_indexed_datatypes() {
        let result = compile(
            "values:list = [:int32 = 3, :string = \"4\"]\npair:tuple = (:float64 = 10.5, :float64 = 2.0)\n<page(:string = \"hello\", <tag>, :int32 = 3)>\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let by_path = result
            .events
            .iter()
            .map(|event| (format_path(&event.path), event))
            .collect::<std::collections::BTreeMap<_, _>>();
        assert_eq!(by_path["$.values[0]"].datatype.as_deref(), Some("int32"));
        assert_eq!(by_path["$.values[1]"].datatype.as_deref(), Some("string"));
        assert_eq!(by_path["$.pair[0]"].datatype.as_deref(), Some("float64"));
        assert_eq!(by_path["$.pair[1]"].datatype.as_deref(), Some("float64"));
        assert!(matches!(by_path["$.page"].value, Value::NodeLiteral { .. }));
        assert_eq!(by_path["$.page[0]"].datatype.as_deref(), Some("string"));
        assert!(matches!(
            by_path["$.page[1]"].value,
            Value::NodeLiteral { .. }
        ));
        assert_eq!(by_path["$.page[2]"].datatype.as_deref(), Some("int32"));
    }

    #[test]
    fn anonymous_attributed_sequence_items_emit_indexed_annotations() {
        let result = compile(
            "<page(@{unit:string=\"cm\"}:int32 = 3)>\nvalues:list = [@{unit:string=\"cm\"} = 4]\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let by_path = result
            .events
            .iter()
            .map(|event| (format_path(&event.path), event))
            .collect::<std::collections::BTreeMap<_, _>>();
        assert_eq!(by_path["$.page[0]"].datatype.as_deref(), Some("int32"));
        assert_eq!(
            by_path["$.page[0]"]
                .annotations
                .get("unit")
                .and_then(|value| value.datatype.as_deref()),
            Some("string")
        );
        assert!(by_path["$.values[0]"].datatype.is_none());
        assert_eq!(
            by_path["$.values[0]"]
                .annotations
                .get("unit")
                .and_then(|value| value.datatype.as_deref()),
            Some("string")
        );
    }

    #[test]
    fn node_children_emit_indexed_paths_and_descendants() {
        let result = compile(
            "<page({a:n = 1, b:n = 2}, \"hello\")>\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let by_path = result
            .events
            .iter()
            .map(|event| (format_path(&event.path), event))
            .collect::<std::collections::BTreeMap<_, _>>();
        assert!(by_path.contains_key("$.page"));
        assert!(by_path.contains_key("$.page[0]"));
        assert!(by_path.contains_key("$.page[0].a"));
        assert!(by_path.contains_key("$.page[0].b"));
        assert!(by_path.contains_key("$.page[1]"));
    }

    #[test]
    fn references_resolve_through_node_child_indexes() {
        let result = compile(
            "<page({a:n = 1})>\ncopy:n = ~page[0].a\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert!(
            result
                .events
                .iter()
                .any(|event| format_path(&event.path) == "$.copy")
        );
    }

    #[test]
    fn strict_mode_rejects_non_node_inline_node_head_datatypes_with_aligned_message() {
        let result = compile(
            "aeon:mode = \"strict\"\n<widget:contact(\"x\")>\n",
            CompileOptions::default(),
        );
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "INVALID_NODE_DATATYPE");
        assert_eq!(
            result.errors[0].message,
            "Invalid node datatype in strict mode at '$.widget': expected ':node', got ':contact'"
        );
        assert_eq!(result.errors[0].path.as_deref(), Some("$.widget"));
        assert!(result.errors[0].span.is_some());
    }

    #[test]
    fn strict_mode_allows_node_inline_node_head_datatype() {
        let result = compile(
            "aeon:mode = \"strict\"\n<widget:node(\"x\")>\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
    }

    #[test]
    fn transport_mode_allows_custom_inline_node_head_datatype() {
        let result = compile(
            "aeon:mode = \"transport\"\n<widget:pair(\"x\", \"y\")>\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
    }

    #[test]
    fn supports_escaped_backticks_in_backtick_strings() {
        let result = compile(
            "string006:string = `\\``\nstring007:string = `\\``\nstring008:string = \"'`\\\"\"\nstring009:string = '\"`'\nsrting010:string = `\"'`\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty());
        assert_eq!(result.events.len(), 5);
        assert_eq!(
            result.events[0].value,
            Value::StringLiteral {
                value: String::from("`"),
                raw: String::from("\\`"),
                delimiter: '`',
                trimticks: None,
            }
        );
        assert_eq!(
            result.events[4].value,
            Value::StringLiteral {
                value: String::from("\"'"),
                raw: String::from("\"'"),
                delimiter: '`',
                trimticks: None,
            }
        );
    }

    #[test]
    fn supports_space_and_tab_trimtick_gutters() {
        let result = compile(
            "note1:trimtick = >`\n  one\n  two\n`\nnote2:trimtick = >`\n\t\talpha\n\t\t\tbeta\n\t\tgamma\n`\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty());
        assert_eq!(
            result.events[0].value,
            Value::StringLiteral {
                value: String::from("one\ntwo"),
                raw: String::from("\n  one\n  two\n"),
                delimiter: '`',
                trimticks: Some(TrimtickMetadata {
                    raw_value: String::from("\n  one\n  two\n"),
                }),
            }
        );
        assert_eq!(
            result.events[1].value,
            Value::StringLiteral {
                value: String::from("alpha\n\tbeta\ngamma"),
                raw: String::from("\n\t\talpha\n\t\t\tbeta\n\t\tgamma\n"),
                delimiter: '`',
                trimticks: Some(TrimtickMetadata {
                    raw_value: String::from("\n\t\talpha\n\t\t\tbeta\n\t\tgamma\n"),
                }),
            }
        );
    }

    #[test]
    fn supports_comma_delimited_separator_literals() {
        let result = compile(
            "obj = { sep10:sep[\".\"] = ^93.2.3.3, sep11:sep[\"x\"] = ^800x600, sep12:sep[\"-\"] = ^2025-01-01 }\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty());
        assert_eq!(result.events.len(), 4);
    }

    #[test]
    fn supports_newline_delimited_node_children_and_multiline_node_attributes() {
        let result = compile(
            "<n (\n  <title (\"hello\")>\n  <text (\"world\", {n:n = 234, <m>})>\n)>\n<s\n  @\n  {class = \"line-4\"}\n  (\"world\")\n>\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty());
        assert_eq!(result.events.len(), 10);
        let by_path = result
            .events
            .iter()
            .map(|event| (format_path(&event.path), event))
            .collect::<std::collections::BTreeMap<_, _>>();
        assert!(matches!(by_path["$.n"].value, Value::NodeLiteral { .. }));
        assert!(matches!(by_path["$.s"].value, Value::NodeLiteral { .. }));
    }

    #[test]
    fn supports_multiline_binding_layout_around_colon_and_equals() {
        let result = compile(
            "name\n  :\n  string = \n  \"playground\"\n\n<\n  order001\n  (\n    \"hello\"\n  )\n>\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty());
        assert_eq!(result.events.len(), 3);
    }

    #[test]
    fn accepts_empty_quoted_keys_in_binding_positions() {
        let result = compile("\"\" = 1\n", CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events[0].key, "");
        assert_eq!(
            crate::pathing::format_path(&result.events[0].path),
            "$.[\"\"]"
        );
    }

    #[test]
    fn rejects_nested_attribute_heads_at_default_depth() {
        let result = compile("a@{b@{c=3}=2} = 1\n", CompileOptions::default());
        assert!(!result.errors.is_empty(), "{:?}", result.errors);
        assert!(
            result
                .errors
                .iter()
                .any(|error| error.code == "ATTRIBUTE_DEPTH_EXCEEDED"),
            "{:?}",
            result.errors
        );
    }

    #[test]
    fn accepts_root_quoted_member_reference_after_dollar_dot() {
        let result = compile(
            "\"a.b\" = 1\nv = ~$. [\"a.b\"]\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
    }

    #[test]
    fn fails_closed_on_deep_valid_nesting() {
        let options = CompileOptions {
            max_nesting_depth: 32,
            ..CompileOptions::default()
        };
        let source = format!("v = {}0{}\n", "[".repeat(40), "]".repeat(40));
        let result = compile(&source, options);
        assert!(result.events.is_empty());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "NESTING_DEPTH_EXCEEDED");
    }

    #[test]
    fn honors_nesting_depth_conformance_floor() {
        let source = format!("v = {}0{}\n", "[".repeat(64), "]".repeat(64));

        let passing = compile(
            &source,
            CompileOptions {
                max_nesting_depth: 64,
                ..CompileOptions::default()
            },
        );
        assert!(passing.errors.is_empty(), "{:?}", passing.errors);

        let failing = compile(
            &source,
            CompileOptions {
                max_nesting_depth: 63,
                ..CompileOptions::default()
            },
        );
        assert!(failing.events.is_empty());
        assert_eq!(failing.errors.len(), 1);
        assert_eq!(failing.errors[0].code, "NESTING_DEPTH_EXCEEDED");
    }

    #[test]
    fn reports_unterminated_block_comment() {
        let result = compile("/? orphan eof", CompileOptions::default());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(result.errors[0].code, "UNTERMINATED_BLOCK_COMMENT");
    }

    #[test]
    fn supports_comment_prefixed_list_elements() {
        let result = compile(
            "list = [\n  1 /# postfix #/\n  /# prefix #/ 2\n  3\n]\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty());
        assert_eq!(result.events.len(), 4);
        assert_eq!(format_path(&result.events[3].path), "$.list[2]");
    }

    #[test]
    fn supports_bracketed_quoted_reference_segments() {
        let result = compile(
            "obj = { \"key with space\" = { \"inner.dot\" = 7 } }\nvia = ~obj[\"key with space\"][\"inner.dot\"]\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty());
        assert_eq!(result.events.len(), 4);
    }

    #[test]
    fn strict_mode_accepts_temporal_and_extended_reserved_datatypes() {
        let result = compile(
            "aeon:mode = \"strict\"\n\
             d:date = 2025-12-12\n\
             t:time = 09:30:00Z\n\
             dt:datetime = 2025-01-01T09:30:00Z\n\
             z:wtc = 2025-01-01T00:00:00Z&Australia/Sydney\n\
             sep:sep[\";\"] = ^a;b;c\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events.len(), 5);
    }

    #[test]
    fn validation_only_profile_accepts_raw_sensitive_literal_datatypes() {
        let source = "aeon:mode = \"strict\"\n\
                      h:hex = #ff_ff\n\
                      r:radix = %10_10\n\
                      e:encoding = &QmFzZTY0IQ==\n\
                      b:base64 = &TQ\n\
                      alias:base64 = ~>b\n\
                      dt:datetime = 2025-01-01T09:30:00Z\n\
                      z:wtc = 2025-01-01T00:00:00Z&Australia/Sydney\n";
        let result = compile(
            source,
            CompileOptions {
                shallow_event_values: true,
                emit_binding_projections: false,
                include_header: false,
                include_event_annotations: false,
                ..CompileOptions::default()
            },
        );

        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert!(result.events.is_empty());
        assert!(result.bindings.is_empty());
        assert!(result.header.is_none());
    }

    #[test]
    fn separator_literals_accept_quoted_sections_in_payload() {
        let result = compile(
            "a:sep[\"|\"] = ^\"hello world\"|\"this, [is] fine\"\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events.len(), 1);
    }

    #[test]
    fn separator_literals_reject_unterminated_quoted_sections() {
        let result = compile("a:sep[\"|\"] = ^\"0;0\n", CompileOptions::default());
        assert!(!result.errors.is_empty());
        assert_eq!(result.errors[0].code, "UNTERMINATED_STRING");
    }

    #[test]
    fn separator_literals_stop_before_comments_resume() {
        let result = compile("a:sep[\"|\"] = ^aaa // d\n", CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events.len(), 1);
    }

    #[test]
    fn separator_literals_reject_raw_slashes() {
        let result = compile("a:sep[\"|\"] = ^root/main\n", CompileOptions::default());
        assert!(!result.errors.is_empty());
        assert_eq!(result.errors[0].code, "SYNTAX_ERROR");
    }

    #[test]
    fn unparameterized_reserved_separator_datatype_accepts_caret_literals() {
        let result = compile("blue:sep = ^200\n", CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events.len(), 1);
    }

    #[test]
    fn unparameterized_reserved_kadot_datatype_accepts_caret_literals() {
        let result = compile("semver:kadot = ^3.14.15\n", CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events.len(), 1);
    }

    #[test]
    fn symbol_literals_decode_escapes_and_support_the_reserved_datatype() {
        let result = compile(
            "aeon:mode = \"strict\"\nstage:symbol = |this has \\| spaces|\n",
            CompileOptions::default(),
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events.len(), 1);
        assert!(matches!(
            &result.events[0].value,
            Value::SymbolicLiteral { value, raw }
                if value == "this has | spaces" && raw == "|this has \\| spaces|"
        ));
    }

    #[test]
    fn symbol_literals_are_nonempty_and_reject_raw_newlines() {
        for source in [
            "stage = ||\n",
            "stage = |first\nsecond|\n",
            "stage = |first\rsecond|\n",
        ] {
            let result = compile(source, CompileOptions::default());
            assert!(result.events.is_empty(), "{source}");
            assert!(!result.errors.is_empty(), "{source}");
        }
    }

    #[test]
    fn gp_symbol_datatype_rejects_clarifiers() {
        let result = compile(
            "aeon:profile = \"aeon.gp.profile.v1\"\nstage:symbol[\"state\"] = |approved|\n",
            CompileOptions::default(),
        );
        assert_eq!(result.errors.len(), 1);
        assert_eq!(
            result.errors[0].code,
            "PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED"
        );

        let custom = compile(
            "aeon:profile = \"aeon.gp.profile.v1\"\nstage:status[\"state\"] = |approved|\n",
            CompileOptions {
                datatype_policy: Some(DatatypePolicy::AllowCustom),
                ..CompileOptions::default()
            },
        );
        assert_eq!(custom.errors.len(), 1);
        assert_eq!(
            custom.errors[0].code,
            "PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED"
        );
    }

    #[test]
    fn core_does_not_enforce_kadot_shape() {
        let result = compile("dimensions:kadot = ^300x250\n", CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.events.len(), 1);
    }

    #[test]
    fn scenarios_fixture_parses_cleanly() {
        let fixture = std::fs::read_to_string(format!(
            "{}/../../../../stress-tests/full/scenarios-tagged-nodes.aeon",
            env!("CARGO_MANIFEST_DIR")
        ))
        .expect("read tagged-node scenarios fixture");
        let result = compile(&fixture, CompileOptions::default());
        assert!(result.errors.is_empty(), "{:?}", result.errors);
    }
}

#[cfg(test)]
mod child_identity_tests;
