//! Default AEON 1.0 header and prose grammar.
//! No legacy syntax detection, fallback, source rewriting or implicit profile.
pub use crate::lexer::tokenize_header_prose as tokenize;
use crate::{Diagnostic, Value};

/// Construct prose from decoded scalars. Indentation is an exact byte prefix
/// of spaces and tabs. No other whitespace or Unicode normalization applies.
#[must_use]
pub fn normalize_prose(decoded: &str) -> String {
    let folded = decoded.replace("\r\n", "\n").replace('\r', "\n");
    let blank = |line: &str| line.trim_matches([' ', '\t']).is_empty();
    let mut content = folded.split('\n').filter(|s| !blank(s));
    let Some(first) = content.next() else {
        return String::new();
    };
    let mut indent = &first[..first.len() - first.trim_start_matches([' ', '\t']).len()];
    for line in content {
        let common = indent
            .bytes()
            .zip(line.bytes())
            .take_while(|(a, b)| a == b)
            .count();
        indent = &indent[..common];
        if indent.is_empty() {
            break;
        }
    }
    let mut out = String::with_capacity(folded.len());
    let mut pending = 0;
    for line in folded.split('\n') {
        if !blank(line) {
            out.extend(std::iter::repeat_n('\n', pending));
            out.push_str(&line[indent.len()..]);
            pending = 0;
        }
        if !out.is_empty() {
            pending += 1;
        }
    }
    out
}

/// Check an established value without repairing it.
pub fn validate_prose(text: &str) -> Result<(), Diagnostic> {
    if normalize_prose(text) == text {
        Ok(())
    } else {
        Err(Diagnostic::new(
            "AES_INVALID_VALUE",
            "Established prose must be a fixed point",
        ))
    }
}

impl Value {
    #[must_use]
    pub fn prose(decoded: &str) -> Self {
        Self::ProseLiteral {
            value: normalize_prose(decoded),
        }
    }
}

use crate::{
    AssignmentEvent, BehaviorMode, Binding, CanonicalPath, CompileOptions, DatatypePolicy,
    Position, SourcePlane, Span, TokenKind, flatten, token_parser, utf8_decoder::Utf8Decoder,
    validation,
};
use std::collections::{BTreeMap, HashSet};

pub use crate::portable::PortableAesEvent;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    pub stage: &'static str,
    pub diagnostic: Diagnostic,
}
impl Failure {
    fn new(stage: &'static str, diagnostic: Diagnostic) -> Self {
        Self { stage, diagnostic }
    }
}

/// Source locations in the retained input, including the colon on shorthand
/// fields and the marker on prose. Intrinsic types have no datatype span.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SourceLocation {
    pub binding: Span,
    pub key: Option<Span>,
    pub literal: Span,
    pub datatype: Option<Span>,
    pub(crate) custom_argument: Option<Span>,
    pub intrinsic: bool,
    pub(crate) literal_token: TokenKind,
}
impl Default for SourceLocation {
    fn default() -> Self {
        Self {
            binding: Span::zero(),
            key: None,
            literal: Span::zero(),
            datatype: None,
            custom_argument: None,
            intrinsic: false,
            literal_token: TokenKind::Eof,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Inspection {
    bindings: Vec<Binding>,
    // Retain admission independently of the public diagnostics. Taking an
    // error for display must never turn failed input into empty success.
    admission_error: Option<Box<Failure>>,
    trailing_comma: bool,
    descriptor_limits: aes_telex::TelexLimits,
    pub source: String,
    pub format_id: Option<String>,
    pub header_present: Option<bool>,
    pub wrapper_span: Option<Span>,
    pub declared_mode: Option<BehaviorMode>,
    pub effective_mode: Option<BehaviorMode>,
    pub mode_source: Option<&'static str>,
    pub version: Option<String>,
    pub version_support: &'static str,
    pub claim: &'static str,
    pub claim_error: Option<Failure>,
    pub error: Option<Failure>,
    pub warnings: Vec<Failure>,
    pub events: Vec<AssignmentEvent>,
    pub locations: BTreeMap<String, SourceLocation>,
    /// First decoded string or string clarifier containing CR.
    pub non_lf_string_span: Option<Span>,
}

impl Inspection {
    fn empty(source: String) -> Self {
        Self {
            source,
            bindings: Vec::new(),
            admission_error: None,
            trailing_comma: false,
            descriptor_limits: aes_telex::TelexLimits::default(),
            format_id: None,
            header_present: None,
            wrapper_span: None,
            declared_mode: None,
            effective_mode: None,
            mode_source: None,
            version: None,
            version_support: "undiscovered",
            claim: "absent",
            claim_error: None,
            error: None,
            warnings: Vec::new(),
            events: Vec::new(),
            locations: BTreeMap::new(),
            non_lf_string_span: None,
        }
    }

    /// Validated top-level bindings with decoded keys in authored order.
    /// Header fields have `is_header` set. Callers producing output must
    /// also check for a failed declaration under an external override.
    #[must_use]
    pub fn bindings(&self) -> &[Binding] {
        &self.bindings
    }

    /// Whether a delimiter follows the last binding before trailing trivia.
    #[must_use]
    pub fn has_trailing_comma(&self) -> bool {
        self.trailing_comma
    }

    /// Return the original bindings only after both policy checks pass.
    pub fn verified_bindings(&self) -> Result<&[Binding], &Failure> {
        self.aeos_gate()?;
        Ok(self.bindings())
    }

    /// Apply the independent declared-mode gate before schema evaluation.
    pub fn aeos_gate(&self) -> Result<(), &Failure> {
        self.error
            .as_ref()
            .or(self.claim_error.as_ref())
            .or(self.admission_error.as_deref())
            .map_or(Ok(()), Err)
    }

    pub fn project_body(&self) -> Result<Vec<PortableAesEvent>, &Failure> {
        // Source projection requires successful effective inspection. A
        // separate declared-mode failure remains available to the AEOS gate.
        if let Some(error) = self.error.as_ref().or_else(|| {
            self.admission_error
                .as_deref()
                .filter(|e| e.stage != "claim")
        }) {
            return Err(error);
        }
        let index = self
            .events
            .partition_point(|e| e.source_plane == SourcePlane::Header);
        Ok(crate::portable::project_inspected_events(
            &self.events[index..],
            false,
            &self.descriptor_limits,
        ))
    }

    pub fn project_document(&self) -> Result<Vec<Record>, &Failure> {
        let body = self.project_body()?;
        let index = self
            .events
            .partition_point(|e| e.source_plane == SourcePlane::Header);
        let header = crate::portable::project_inspected_events(
            &self.events[..index],
            true,
            &self.descriptor_limits,
        );
        Ok(header
            .into_iter()
            .map(|e| Record::from_projection(SourcePlane::Header, e))
            .chain(
                body.into_iter()
                    .map(|e| Record::from_projection(SourcePlane::Body, e)),
            )
            .collect())
    }
}

#[must_use]
pub fn discover_format(source: &str) -> Option<&str> {
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
    let source = if source.starts_with("#!") {
        source.split_once('\n')?.1
    } else {
        source
    };
    let line = source
        .split_once('\n')
        .map_or(source, |(s, _)| s.strip_suffix('\r').unwrap_or(s));
    let id = line
        .strip_prefix("//! format:")?
        .trim_end_matches([' ', '\t']);
    (id.as_bytes().first()?.is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_')))
    .then_some(id)
}

#[derive(Debug, Default)]
struct Frame {
    decoder: Utf8Decoder,
    bytes: Vec<u8>,
    error: Option<usize>,
    size: usize,
}

/// Incrementally validate UTF-8 across arbitrary byte boundaries. The retained
/// frame is parsed only at EOF so input failures precede every grammar check.
#[derive(Debug, Default)]
pub struct Reader {
    options: CompileOptions,
    frame: Frame,
}
impl Reader {
    #[must_use]
    pub fn new(options: CompileOptions) -> Self {
        Self {
            options,
            frame: Frame::default(),
        }
    }
    pub fn push(&mut self, chunk: &[u8]) {
        let frame = &mut self.frame;
        frame.size = frame.size.saturating_add(chunk.len());
        if self
            .options
            .max_input_bytes
            .is_some_and(|max| frame.size > max)
        {
            return;
        }
        if frame.error.is_none()
            && let Err(e) = frame.decoder.push(chunk, |_, _| {})
        {
            frame.error = Some(e.valid_up_to);
        }
        frame.bytes.extend_from_slice(chunk);
    }
    #[must_use]
    pub fn finish_frame(&mut self) -> Inspection {
        let frame = std::mem::take(&mut self.frame);
        if let Some(d) = input_size_failure(frame.size, &self.options) {
            return input_failure(d);
        }
        if let Some(offset) = frame
            .error
            .or_else(|| frame.decoder.finish().err().map(|e| e.valid_up_to))
        {
            let width = match frame.bytes[offset] {
                0xc0..=0xdf => 2,
                0xe0..=0xef => 3,
                0xf0..=0xf7 => 4,
                _ => 1,
            };
            let end = offset
                + 1
                + frame.bytes[offset + 1..]
                    .iter()
                    .take(width - 1)
                    .take_while(|b| **b & 0xc0 == 0x80)
                    .count();
            return input_failure(
                Diagnostic::new("INVALID_UTF8", "Malformed UTF-8")
                    .with_span(input_span(offset, end)),
            );
        }
        let source = String::from_utf8(frame.bytes).expect("validated UTF-8 frame");
        inspect_owned(source, &self.options)
    }
}
fn input_span(start: usize, end: usize) -> Span {
    let position = |offset| Position {
        offset,
        column: offset + 1,
        line: 1,
    };
    Span {
        start: position(start),
        end: position(end),
    }
}
// The frame budget applies before there is an addressable source occurrence.
fn input_size_failure(bytes: usize, options: &CompileOptions) -> Option<Diagnostic> {
    let mut diagnostic = crate::input_size_diagnostic_for_len(bytes, options)?;
    diagnostic.path = None;
    diagnostic.span = None;
    Some(diagnostic)
}

fn input_failure(d: Diagnostic) -> Inspection {
    let mut result = Inspection::empty(String::new());
    result.error = Some(Failure::new("input", d));
    result.admission_error = result.error.clone().map(Box::new);
    result
}
#[must_use]
pub fn inspect_bytes(bytes: &[u8], options: CompileOptions) -> Inspection {
    let mut reader = Reader::new(options);
    reader.push(bytes);
    reader.finish_frame()
}
#[must_use]
pub fn inspect_utf16(units: &[u16], options: CompileOptions) -> Inspection {
    let mut source = String::new();
    let mut offset = 0;
    for scalar in char::decode_utf16(units.iter().copied()) {
        let Ok(ch) = scalar else {
            return input_failure(
                Diagnostic::new("INVALID_UNICODE_SCALAR", "Unpaired UTF-16 surrogate")
                    .with_span(input_span(offset, offset + 1)),
            );
        };
        offset += ch.len_utf16();
        source.push(ch);
    }
    inspect_owned(source, &options)
}
#[must_use]
pub fn inspect(source: &str, options: CompileOptions) -> Inspection {
    if let Some(error) = input_size_failure(source.len(), &options) {
        return input_failure(error);
    }
    inspect_owned(source.to_owned(), &options)
}
pub(crate) fn descriptor_limits(options: &CompileOptions) -> aes_telex::TelexLimits {
    aes_telex::TelexLimits {
        max_generic_depth: options.max_generic_depth,
        max_generic_arguments: options.max_generic_arguments,
        max_clarifier_values: options.effective_max_clarifier_values(),
        max_datatype_components: options.max_datatype_components,
        ..Default::default()
    }
}
fn inspect_owned(source: String, options: &CompileOptions) -> Inspection {
    let mut result = Inspection::empty(source);
    result.descriptor_limits = descriptor_limits(options);
    result.error = process(&mut result, options, None).err();
    result.admission_error = result.aeos_gate().err().cloned().map(Box::new);
    result
}
pub(crate) fn standard(key: &str) -> Option<(&'static str, &'static str)> {
    match key {
        "mode" => Some(("symbol", "SymbolicLiteral")),
        "version" => Some(("kadot", "SeparatorLiteral")),
        "profile" => Some(("string", "StringLiteral")),
        _ => None,
    }
}

// The parser detects these limits before the descriptor is complete.
// They are structural failures located by the offending token alone.
pub(crate) fn is_descriptor_limit(code: &str) -> bool {
    matches!(
        code,
        "GENERIC_DEPTH_EXCEEDED"
            | "GENERIC_ARGUMENTS_EXCEEDED"
            | "DATATYPE_COMPONENTS_EXCEEDED"
            | "CLARIFIER_VALUES_EXCEEDED"
    )
}

/// Parse authored syntax and enforce structural limits without semantic approval.
/// Header fields retain decoded keys and have `Binding::is_header` set.
pub fn parse_document(
    input: &str,
    limits: &crate::AeonCompileLimits,
) -> Result<Vec<Binding>, Vec<Diagnostic>> {
    parse_document_with_newline_span(input, limits).map(|(bindings, _)| bindings)
}

/// As [`parse_document`], also observing the first non-LF decoded string.
pub fn parse_document_with_newline_span(
    input: &str,
    limits: &crate::AeonCompileLimits,
) -> Result<(Vec<Binding>, Option<Span>), Vec<Diagnostic>> {
    let options = limits.compile_options();
    if let Some(error) = input_size_failure(input.len(), &options) {
        return Err(vec![error]);
    }
    let mut doc = Inspection::empty(input.to_owned());
    parse_source(&mut doc, &options).map_err(|error| vec![error.diagnostic])?;
    Ok((doc.bindings, doc.non_lf_string_span))
}

pub(crate) fn compile_owned(source: String, options: &CompileOptions) -> crate::CompileResult {
    let mut warnings = crate::compile_portability_warnings(options);
    if options.recovery {
        let error = Diagnostic::new(
            "UNSUPPORTED_RECOVERY",
            "Source recovery requires the legacy grammar",
        );
        return crate::failed_compile_result(source, warnings, vec![error]);
    }
    let mut doc = Inspection::empty(source);
    let mut bindings = Vec::new();
    let result = process(&mut doc, options, Some(&mut bindings));
    warnings.extend(doc.warnings.into_iter().map(|failure| failure.diagnostic));
    // A compiled result can be materialized or evaluated without another gate.
    // Inspection remains available for observing a failed authored declaration.
    if let Some(failure) = result.err().or(doc.claim_error) {
        return crate::failed_compile_result(doc.source, warnings, vec![failure.diagnostic]);
    }
    let header = (options.include_header && doc.header_present == Some(true))
        .then(|| crate::extract_header_fields(&doc.bindings));
    crate::CompileResult {
        source: doc.source,
        events: doc.events,
        errors: Vec::new(),
        warnings,
        bindings,
        header,
    }
}

fn parse_source(out: &mut Inspection, options: &CompileOptions) -> Result<(), Failure> {
    if let Some(error) = input_size_failure(out.source.len(), options) {
        return Err(Failure::new("input", error));
    }
    out.format_id = discover_format(&out.source).map(str::to_owned);
    let (lexed, comment_limit) = crate::lexer::tokenize_header_prose_with_limit(
        &out.source,
        crate::LexerOptions {
            include_newlines: true,
            include_comments: false,
        },
        Some(options.max_structured_comment_characters),
    );
    if let Some(e) = lexed.errors.into_iter().next() {
        let code = if e.code == "UNEXPECTED_CHARACTER" {
            "SYNTAX_ERROR"
        } else {
            &e.code
        };
        return Err(Failure::new(
            "syntax",
            Diagnostic::new(code, e.message).with_span(e.span),
        ));
    }
    let parsed = token_parser::header_prose::parse(&lexed.tokens, options).map_err(|e| {
        Failure::new(
            if e.code.starts_with("MAX_")
                || is_descriptor_limit(&e.code)
                || matches!(
                    e.code.as_str(),
                    "DUPLICATE_KEY"
                        | "DUPLICATE_STRUCTURAL_IDENTITY"
                        | "HEADER_CONFLICT"
                        | "NESTING_DEPTH_EXCEEDED"
                        | "ATTRIBUTE_DEPTH_EXCEEDED"
                        | "EVENT_COUNT_EXCEEDED"
                )
            {
                "structure"
            } else {
                "syntax"
            },
            e,
        )
    })?;
    out.trailing_comma = lexed
        .tokens
        .iter()
        .rev()
        .find(|token| !matches!(token.kind, TokenKind::Eof | TokenKind::Newline))
        .is_some_and(|token| token.kind == TokenKind::Comma);
    let bindings = parsed.bindings;
    out.non_lf_string_span = parsed.non_lf_string_span;
    out.locations = parsed.locations;
    out.wrapper_span = parsed.wrapper;
    out.header_present = Some(bindings.first().is_some_and(|b| b.is_header));
    if let Some(e) = crate::resource_limits::validate_binding_resource_limits(&bindings, options) {
        return Err(Failure::new("structure", e));
    }
    if let Some(limit) = comment_limit {
        return Err(Failure::new(
            "structure",
            crate::resource_limits::structured_comment_limit_diagnostic(
                limit.observed,
                limit.limit,
                limit.span,
            ),
        ));
    }
    out.bindings = bindings;
    Ok(())
}

fn process(
    out: &mut Inspection,
    options: &CompileOptions,
    projections: Option<&mut Vec<crate::BindingProjection>>,
) -> Result<(), Failure> {
    parse_source(out, options)?;
    let mut bindings = std::mem::take(&mut out.bindings);
    // Lower only the internal namespace key for the shared event traversal.
    // Node tags and literal prefixes remain the decoded authored names.
    for binding in bindings.iter_mut().take_while(|b| b.is_header) {
        binding.key.insert_str(0, "aeon:");
    }
    let mut flat = flatten::flatten_projection(
        &bindings,
        &CanonicalPath::root(),
        projections.is_some() && options.shallow_event_values,
        projections.is_some() && options.emit_binding_projections,
        projections.is_none() || options.include_event_annotations,
        true,
    );
    let mut references = Vec::new();
    crate::validate_compact_reference_steps(
        &flat.reference_steps,
        &flat.reference_targets,
        options.max_attribute_depth,
        &mut references,
    );
    // Depth belongs to the address itself, independent of target lookup.
    if let Some(mut error) = references
        .iter()
        .find(|d| d.code == "ATTRIBUTE_DEPTH_EXCEEDED")
        .cloned()
    {
        if let Some(span) = error.span {
            error.path = out
                .locations
                .iter()
                .find(|(_, loc)| loc.literal.start == span.start)
                .map(|(path, _)| path.clone());
        }
        return Err(Failure::new("structure", error));
    }
    let mut field_failure = None;
    let mut version_present = false;
    let mode_path = CanonicalPath::header_root().member("mode");
    let mode_field = flat.events.iter().filter(|e| e.path == mode_path);
    let other_fields = flat.events.iter().filter(|e| e.path != mode_path);
    for event in mode_field.chain(other_fields) {
        let [
            crate::PathSegment::Root,
            crate::PathSegment::Header,
            crate::PathSegment::Member(key),
        ] = event.path.segments.as_slice()
        else {
            continue;
        };
        let Some((datatype, kind)) = standard(key) else {
            continue;
        };
        let path = crate::format_path(&event.path);
        let location = out.locations[&path];
        let failure = |stage, code, span| {
            Failure::new(
                stage,
                Diagnostic::new(code, format!("Invalid header field {key}"))
                    .at_path(&path)
                    .with_span(span),
            )
        };
        if key == "version" {
            version_present = true;
            if event.datatype.is_none()
                && !matches!(event.value, Value::NodeLiteral { .. })
                && matches!(
                    options.mode.or(out.declared_mode),
                    Some(BehaviorMode::Strict | BehaviorMode::Custom)
                )
            {
                // A missing declaration blocks both the value and capability checks.
                continue;
            }
            out.version_support = "invalid";
        }
        let wrong_type = event.datatype.as_deref().is_some_and(|d| d != datatype);
        if wrong_type || event.value.value_kind() != kind {
            let span = if wrong_type {
                location.datatype.unwrap_or(location.literal)
            } else {
                location.literal
            };
            if key == "mode" {
                return Err(failure("declaration", "DATATYPE_LITERAL_MISMATCH", span));
            }
            field_failure
                .get_or_insert_with(|| failure("family", "DATATYPE_LITERAL_MISMATCH", span));
            continue;
        }
        match &event.value {
            Value::SymbolicLiteral { value, .. } => {
                out.declared_mode = Some(match value.as_str() {
                    "strict" => BehaviorMode::Strict,
                    "custom" => BehaviorMode::Custom,
                    "transport" => BehaviorMode::Transport,
                    _ => return Err(failure("declaration", "INVALID_MODE", location.literal)),
                });
                out.claim = "unchecked";
            }
            Value::SeparatorLiteral { raw } => {
                let version = raw.strip_prefix('^').unwrap_or(raw);
                if !version
                    .split('.')
                    .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
                {
                    field_failure.get_or_insert_with(|| {
                        failure("value", "INVALID_VERSION", location.literal)
                    });
                } else {
                    out.version = Some(version.into());
                    out.version_support = if version == "1.0" {
                        "supported"
                    } else {
                        out.warnings.push(failure(
                            "capability",
                            "UNSUPPORTED_VERSION",
                            location.literal,
                        ));
                        "unsupported"
                    };
                }
            }
            Value::StringLiteral { value, .. } if value.trim().is_empty() => {
                field_failure
                    .get_or_insert_with(|| failure("value", "INVALID_PROFILE", location.literal));
            }
            _ => {}
        }
    }
    if !version_present {
        out.version_support = "absent";
    }
    let mode = options
        .mode
        .or(out.declared_mode)
        .unwrap_or(BehaviorMode::Transport);
    out.effective_mode = Some(mode);
    out.mode_source = Some(if options.mode.is_some() {
        "external"
    } else if out.declared_mode.is_some() {
        "declared"
    } else {
        "default"
    });
    let invalid_references = references
        .iter()
        .filter_map(|error| error.span.map(|span| span.start.offset))
        .collect();
    if let Some(error) = references.first_mut()
        && let Some(span) = error.span
        && let Some((path, _)) = out
            .locations
            .iter()
            .find(|(_, loc)| loc.literal.start == span.start)
    {
        error.path = Some(path.clone());
    }
    let validate = |mode, policy| {
        let presence_or_type = validate_mode(
            &bindings,
            &out.locations,
            &invalid_references,
            mode,
            policy,
            options,
        )
        .err();
        let reference = references
            .first()
            .cloned()
            .map(|d| Failure::new("reference", d));
        [reference, field_failure.clone(), presence_or_type]
            .into_iter()
            .flatten()
            .min_by_key(|f| {
                let d = &f.diagnostic;
                let offset = d
                    .path
                    .as_ref()
                    .and_then(|p| out.locations.get(p))
                    .map(|loc| loc.binding.start.offset);
                let order = match f.stage {
                    "presence" => 0,
                    "policy" => 1,
                    "reference" => 2,
                    "family" => 3,
                    "value" => 4,
                    _ => 5,
                };
                (offset.or(d.span.map(|s| s.start.offset)), order)
            })
            .map_or(Ok(()), Err)
    };
    validate(mode, options.datatype_policy)?;
    if let Some(declared) = out.declared_mode {
        let check = if mode == declared && options.datatype_policy.is_none() {
            Ok(())
        } else {
            validate(declared, None)
        };
        if let Err(mut failure) = check {
            failure.stage = "claim";
            out.claim = "failed";
            out.claim_error = Some(failure);
        } else {
            out.claim = "verified";
        }
    }
    if let Some(projections) = projections {
        if options.emit_binding_projections {
            crate::materialize_binding_projection_paths(&mut flat);
            *projections = flat.bindings;
        }
    } else {
        // Undo exactly the internal prefix for the authored inspection view.
        // A field may itself have a decoded name beginning with "aeon:".
        for binding in bindings.iter_mut().take_while(|b| b.is_header) {
            binding.key.drain(.."aeon:".len());
        }
    }
    out.bindings = bindings;
    // The namespace prefix is internal to flattening. Only the root field
    // uses it, and the decoded path already preserves literal "aeon:" keys.
    for event in &mut flat.events {
        if let [
            crate::PathSegment::Root,
            crate::PathSegment::Header,
            crate::PathSegment::Member(name),
        ] = event.path.segments.as_slice()
        {
            event.key.clone_from(name);
        }
    }
    out.events = flat.events;
    Ok(())
}

/// The legacy target reserves trimtick. In this target it is an ordinary
/// custom name and never implies a text family.
#[must_use]
pub fn is_reserved_datatype_name(name: &str) -> bool {
    name != "trimtick" && crate::validation::is_reserved_datatype_name(name)
}

fn validate_mode(
    bindings: &[Binding],
    locations: &BTreeMap<String, SourceLocation>,
    invalid_references: &HashSet<usize>,
    mode: BehaviorMode,
    policy: Option<DatatypePolicy>,
    options: &CompileOptions,
) -> Result<(), Failure> {
    let mut errors = Vec::new();
    let policy = validation::effective_datatype_policy(mode, policy);
    for (path, location) in locations {
        if policy == DatatypePolicy::ReservedOnly && location.custom_argument.is_some() {
            errors.push(
                Diagnostic::new(
                    "CUSTOM_DATATYPE_NOT_ALLOWED",
                    "Custom generic argument requires allow_custom",
                )
                .at_path(path)
                .with_span(location.binding),
            );
        }
        if mode == BehaviorMode::Transport || location.datatype.is_some() || location.intrinsic {
            continue;
        }
        // A named strict toggle also lacks a declaration. Report the specific failure first.
        if mode == BehaviorMode::Strict
            && matches!(
                location.literal_token,
                TokenKind::Yes | TokenKind::No | TokenKind::On | TokenKind::Off
            )
        {
            errors.push(
                Diagnostic::new(
                    "UNTYPED_TOGGLE_LITERAL",
                    "Strict mode requires ':toggle' on toggle literals",
                )
                .at_path(path)
                .with_span(location.binding),
            );
        } else if location.key.is_some() && location.literal_token != TokenKind::LeftAngle {
            errors.push(
                Diagnostic::new(
                    "UNTYPED_VALUE_IN_STRICT_MODE",
                    "Typed mode requires a declaration",
                )
                .at_path(path)
                .with_span(location.binding),
            );
        }
    }
    let first_type_error = errors.len();
    validation::validate_header_prose_datatypes(
        bindings,
        invalid_references,
        mode,
        policy,
        options,
        &mut errors,
    );
    for error in &mut errors[first_type_error..] {
        if let Some(path) = &error.path
            && let Some(location) = locations.get(path)
        {
            error.span = Some(location.binding);
        }
    }
    let priority = |d: &Diagnostic| match d.code.as_str() {
        "UNTYPED_VALUE_IN_STRICT_MODE" | "UNTYPED_TOGGLE_LITERAL" => 0,
        "CUSTOM_DATATYPE_NOT_ALLOWED" => 1,
        _ => 2,
    };
    if let Some(mut error) = errors
        .into_iter()
        .min_by_key(|d| (d.span.map(|s| s.start.offset), priority(d)))
    {
        let stage = match priority(&error) {
            0 => "presence",
            1 => "policy",
            _ => "family",
        };
        if let Some(path) = &error.path
            && let Some(location) = locations.get(path)
        {
            error.span = match stage {
                "policy" => location.custom_argument.or(location.datatype),
                "presence" => Some(location.binding),
                _ => Some(location.literal),
            };
        }
        return Err(Failure::new(stage, error));
    }
    Ok(())
}

mod carrier;
pub use carrier::tagged_document;
mod records;
pub use records::{Record, validate_records};

impl Inspection {
    /// Assignment and attribute occurrences share one native address space.
    /// Preserve scalar payloads, optional descriptors and original locations.
    #[must_use]
    pub fn native_events(&self) -> Vec<PortableAesEvent> {
        let index = self
            .events
            .partition_point(|event| event.source_plane == SourcePlane::Header);
        let mut events = crate::portable::project_inspected_events(
            &self.events[..index],
            true,
            &self.descriptor_limits,
        );
        for field in &mut events {
            field.path.insert_str(1, crate::pathing::HEADER_ROOT_SUFFIX);
        }
        events.extend(crate::portable::project_inspected_events(
            &self.events[index..],
            false,
            &self.descriptor_limits,
        ));
        for event in &mut events {
            event.span = self.locations.get(&event.path).map(|loc| loc.binding);
        }
        events
    }
}
