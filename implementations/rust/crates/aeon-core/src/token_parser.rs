#![allow(clippy::result_large_err)]

pub(crate) mod header_prose;
mod sofia;

const NODE_DECLARATION_MESSAGE: &str = "A node declaration carries its own tag and metadata";

fn node_binding(value: Value) -> Binding {
    let Value::NodeLiteral { tag, span, .. } = &value else {
        unreachable!("node binding requires a node");
    };
    Binding {
        key: tag.clone(),
        is_header: false,
        structural_id: None,
        datatype: None,
        attributes: BTreeMap::new(),
        attribute_order: Vec::new(),
        span: *span,
        value,
    }
}

fn node_attribute(value: Value) -> (String, Span, AttributeValue) {
    let Value::NodeLiteral {
        tag,
        span,
        head_span,
        ..
    } = &value
    else {
        unreachable!("node attribute requires a node");
    };
    let key = tag.clone();
    let key_span = *head_span;
    let mut attribute = AttributeValue::leaf();
    attribute.span = Some(*span);
    attribute.value = Some(value);
    (key, key_span, attribute)
}
use crate::sansa_path::{
    MemberContext, StructuralCursor, StructuralStep, parse_dot_step, parse_member_step,
    parse_position_step,
};

use std::borrow::Cow;
use std::collections::{BTreeMap, HashSet};

use crate::header::apply_trimticks;
use crate::lexer::{LexerSession, tokenize, tokenize_sofia};
use crate::resource_limits::structured_comment_limit_diagnostic;
use crate::sansa::parse_address as parse_sansa_address;
use crate::temporal::{classify_temporal_literal, invalid_temporal_literal};
use crate::{
    AttributeValue, Binding, CompileOptions, Diagnostic, LexerOptions, NullLiteralMode,
    ReferenceSegment, Span, Token, TokenKind, TrimtickMetadata, Value,
};

fn reserved_attribute_key(key: &str, span: Span) -> Diagnostic {
    Diagnostic::new("SYNTAX_ERROR", format!("Reserved attribute key: {key}"))
        .at_path("$")
        .with_span(span)
}

const RESERVED_ATTRIBUTE_KEYS: &[&str] = &[
    "@",
    "@items",
    "@sourceItems",
    "__proto__",
    "constructor",
    "prototype",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ParserImplementation {
    Baseline,
    #[allow(dead_code)]
    Sofia,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ParserLimits {
    max_value_nesting_depth: usize,
    max_attribute_depth: usize,
    max_clarifier_values: usize,
    max_generic_depth: usize,
    max_generic_arguments: usize,
    max_datatype_components: usize,
}

impl ParserLimits {
    pub(crate) const fn new(
        max_value_nesting_depth: usize,
        max_attribute_depth: usize,
        max_clarifier_values: usize,
        max_generic_depth: usize,
        max_generic_arguments: usize,
        max_datatype_components: usize,
    ) -> Self {
        Self {
            max_value_nesting_depth,
            max_attribute_depth,
            max_clarifier_values,
            max_generic_depth,
            max_generic_arguments,
            max_datatype_components,
        }
    }
}

#[cfg(feature = "sofia-fuzz")]
pub(crate) fn fuzz_sofia_incremental_session(data: &[u8], limits: ParserLimits) {
    sofia::fuzz_incremental_session(data, limits);
}

fn is_bare_key_kind(kind: TokenKind) -> bool {
    matches!(
        kind,
        TokenKind::Identifier
            | TokenKind::True
            | TokenKind::False
            | TokenKind::Yes
            | TokenKind::No
            | TokenKind::On
            | TokenKind::Off
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BindingPosition {
    HeaderBlock,
    DocumentBody,
    Nested,
}

impl BindingPosition {
    fn recognizes_header_field(self, token: &Token) -> bool {
        match self {
            Self::HeaderBlock => true,
            // Keep recognizing a late structured wrapper so header validation
            // can reject it explicitly.
            Self::DocumentBody => token.kind == TokenKind::Identifier && token.text == "header",
            Self::Nested => false,
        }
    }
}

pub(crate) fn parse_document_from_tokens(
    input: &str,
    max_value_nesting_depth: usize,
    max_attribute_depth: usize,
    max_clarifier_values: usize,
    max_generic_depth: usize,
    max_generic_arguments: usize,
    max_datatype_components: usize,
) -> Result<Vec<Binding>, Diagnostic> {
    parse_document_from_tokens_with_implementation(
        input,
        ParserLimits::new(
            max_value_nesting_depth,
            max_attribute_depth,
            max_clarifier_values,
            max_generic_depth,
            max_generic_arguments,
            max_datatype_components,
        ),
        ParserImplementation::Baseline,
    )
}

pub(crate) fn parse_document_from_tokens_with_implementation(
    input: &str,
    limits: ParserLimits,
    implementation: ParserImplementation,
) -> Result<Vec<Binding>, Diagnostic> {
    let lexed = tokenize_for_implementation(input, implementation);
    if let Some(error) = lexed.errors.first() {
        return Err(Diagnostic {
            code: error.code.clone(),
            path: Some(String::from("$")),
            span: Some(error.span),
            phase: None,
            message: error.message.clone(),
        });
    }
    parse_tokenized_document(&lexed.tokens, limits, implementation)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParseRecoveryResult {
    pub bindings: Vec<Binding>,
    pub errors: Vec<Diagnostic>,
}

pub(crate) struct IncrementalSofiaFrontend {
    lexer: Option<LexerSession<'static>>,
    parser: Option<sofia::ParserSession<'static>>,
    limits: ParserLimits,
    fallback_to_one_shot: bool,
    retention_fallback: bool,
    peak_retained_token_bytes: usize,
    released_completed_binding_count: usize,
    structured_comment_count: usize,
    structured_comment_error: Option<Diagnostic>,
}

pub(crate) struct IncrementalSofiaResult {
    pub parsed: ParseRecoveryResult,
    pub retention_fallback: bool,
    pub peak_retained_token_bytes: usize,
    pub structured_comment_count: usize,
    pub structured_comment_error: Option<Diagnostic>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct IncrementalSofiaRetention {
    pub lexer_active_bytes: usize,
    pub parser_token_count: usize,
    pub parser_token_storage_bytes: usize,
    pub parser_frame_count: usize,
    pub structural_identity_count: usize,
    pub structural_identity_storage_bytes: usize,
    pub completed_binding_count: usize,
    pub completed_binding_storage_bytes: usize,
    pub released_completed_binding_count: usize,
}

impl IncrementalSofiaFrontend {
    pub(crate) fn new(options: &CompileOptions) -> Self {
        let limits = ParserLimits::new(
            options.effective_max_value_nesting_depth(),
            options.max_attribute_depth,
            options.effective_max_clarifier_values(),
            options.max_generic_depth,
            options.max_generic_arguments,
            options.max_datatype_components,
        );
        Self {
            lexer: Some(LexerSession::with_compile_limits(
                LexerOptions {
                    include_newlines: true,
                    ..LexerOptions::default()
                },
                options,
            )),
            parser: Some(sofia::ParserSession::new(limits, true)),
            limits,
            fallback_to_one_shot: false,
            retention_fallback: false,
            peak_retained_token_bytes: 0,
            released_completed_binding_count: 0,
            structured_comment_count: 0,
            structured_comment_error: None,
        }
    }

    pub(crate) fn push_str(&mut self, chunk: &str) -> &[Binding] {
        if self.fallback_to_one_shot {
            return &[];
        }
        let batch = self
            .lexer
            .as_mut()
            .expect("active incremental front end must retain its lexer")
            .push(Cow::Owned(chunk.to_owned()));
        self.peak_retained_token_bytes = self.peak_retained_token_bytes.max(
            self.lexer
                .as_ref()
                .expect("active incremental front end must retain its lexer")
                .retained_input_bytes(),
        );
        self.sync_structured_comment_state();
        if !batch.errors.is_empty() {
            self.retention_fallback = batch
                .errors
                .iter()
                .any(|error| error.code == "INCREMENTAL_TOKEN_RETENTION_EXCEEDED");
            self.fallback_to_one_shot = true;
            self.lexer = None;
            self.parser = None;
            return &[];
        }

        let progress = self
            .parser
            .as_mut()
            .expect("active incremental front end must retain its parser")
            .push_tokens(Cow::Owned(batch.tokens));
        match progress {
            Ok(sofia::ParserSessionProgress::NeedMoreInput) => self
                .parser
                .as_mut()
                .expect("active incremental front end must retain its parser")
                .newly_completed_bindings(),
            Ok(sofia::ParserSessionProgress::Complete(_)) | Err(_) => {
                // A terminal non-final parse is deterministic, but replaying
                // the complete source keeps this migration surface fail-closed
                // until the public compiler selects the incremental result
                // directly.
                self.fallback_to_one_shot = true;
                self.lexer = None;
                self.parser = None;
                &[]
            }
        }
    }

    pub(crate) fn retention(&self) -> IncrementalSofiaRetention {
        let parser = self.parser.as_ref();
        IncrementalSofiaRetention {
            lexer_active_bytes: self
                .lexer
                .as_ref()
                .map_or(0, LexerSession::retained_input_bytes),
            parser_token_count: parser.map_or(0, sofia::ParserSession::retained_token_count),
            parser_token_storage_bytes: parser
                .map_or(0, sofia::ParserSession::retained_token_storage_bytes),
            parser_frame_count: parser.map_or(0, sofia::ParserSession::active_frame_count),
            structural_identity_count: parser
                .map_or(0, sofia::ParserSession::structural_identity_count),
            structural_identity_storage_bytes: parser
                .map_or(0, sofia::ParserSession::structural_identity_storage_bytes),
            completed_binding_count: parser
                .map_or(0, sofia::ParserSession::completed_binding_count),
            completed_binding_storage_bytes: parser
                .map_or(0, sofia::ParserSession::completed_binding_storage_bytes),
            released_completed_binding_count: self.released_completed_binding_count,
        }
    }

    pub(crate) fn structured_comment_state(&self) -> (usize, Option<Diagnostic>) {
        (
            self.structured_comment_count,
            self.structured_comment_error.clone(),
        )
    }

    fn sync_structured_comment_state(&mut self) {
        let Some(lexer) = self.lexer.as_ref() else {
            return;
        };
        self.structured_comment_count = lexer.structured_comment_count();
        if self.structured_comment_error.is_none()
            && let Some(violation) = lexer.structured_comment_limit_violation()
        {
            self.structured_comment_error = Some(structured_comment_limit_diagnostic(
                violation.observed,
                violation.limit,
                violation.span,
            ));
        }
    }

    pub(crate) fn take_completed_bindings(&mut self) -> Vec<Binding> {
        let completed = self
            .parser
            .as_mut()
            .map_or_else(Vec::new, sofia::ParserSession::take_completed_bindings);
        self.released_completed_binding_count = self
            .released_completed_binding_count
            .saturating_add(completed.len());
        completed
    }

    pub(crate) fn finish(self, source: &str) -> IncrementalSofiaResult {
        self.finish_inner(Some(source))
    }

    pub(crate) fn finish_without_replay(self) -> IncrementalSofiaResult {
        self.finish_inner(None)
    }

    fn finish_inner(mut self, source: Option<&str>) -> IncrementalSofiaResult {
        if self.fallback_to_one_shot {
            let Some(source) = source else {
                return IncrementalSofiaResult {
                    parsed: ParseRecoveryResult {
                        bindings: Vec::new(),
                        errors: vec![Diagnostic::new(
                            "SOFIA_INCREMENTAL_REPLAY_REQUIRED",
                            "Incremental Sofia requires retained source to recover from an internal fallback",
                        )
                        .at_path("$")],
                    },
                    retention_fallback: true,
                    peak_retained_token_bytes: self.peak_retained_token_bytes,
                    structured_comment_count: self.structured_comment_count,
                    structured_comment_error: self.structured_comment_error,
                };
            };
            return IncrementalSofiaResult {
                parsed: parse_document_from_tokens_recovery_with_implementation(
                    source,
                    self.limits,
                    ParserImplementation::Sofia,
                ),
                retention_fallback: self.retention_fallback,
                peak_retained_token_bytes: self.peak_retained_token_bytes,
                structured_comment_count: self.structured_comment_count,
                structured_comment_error: self.structured_comment_error,
            };
        }

        let batch = self
            .lexer
            .as_mut()
            .expect("active incremental front end must retain its lexer")
            .finish();
        self.sync_structured_comment_state();
        if !batch.errors.is_empty() {
            return IncrementalSofiaResult {
                parsed: ParseRecoveryResult {
                    bindings: Vec::new(),
                    errors: batch.errors.into_iter().map(lex_error_diagnostic).collect(),
                },
                retention_fallback: false,
                peak_retained_token_bytes: self.peak_retained_token_bytes,
                structured_comment_count: self.structured_comment_count,
                structured_comment_error: self.structured_comment_error,
            };
        }

        let outcome = self
            .parser
            .as_mut()
            .expect("active incremental front end must retain its parser")
            .finish_tokens(Cow::Owned(batch.tokens))
            .expect("lexer finish must provide one final EOF");
        IncrementalSofiaResult {
            parsed: recovery_result_from_sofia(outcome),
            retention_fallback: false,
            peak_retained_token_bytes: self.peak_retained_token_bytes,
            structured_comment_count: self.structured_comment_count,
            structured_comment_error: self.structured_comment_error,
        }
    }
}

fn lex_error_diagnostic(error: crate::LexError) -> Diagnostic {
    Diagnostic {
        code: error.code,
        path: Some(String::from("$")),
        span: Some(error.span),
        phase: None,
        message: error.message,
    }
}

fn recovery_result_from_sofia(outcome: sofia::ParseOutcome) -> ParseRecoveryResult {
    match outcome {
        sofia::ParseOutcome::Recovered { bindings, errors } => {
            ParseRecoveryResult { bindings, errors }
        }
        sofia::ParseOutcome::Failed(error) => ParseRecoveryResult {
            bindings: Vec::new(),
            errors: vec![error],
        },
        sofia::ParseOutcome::Parsed(_) => {
            unreachable!("recovery Sofia session returned a strict product")
        }
    }
}

pub(crate) fn parse_document_from_tokens_recovery_with_implementation(
    input: &str,
    limits: ParserLimits,
    implementation: ParserImplementation,
) -> ParseRecoveryResult {
    parse_document_from_tokens_recovery_with_observation(input, limits, implementation, false).0
}

pub(crate) fn parse_document_from_tokens_recovery_with_observation(
    input: &str,
    limits: ParserLimits,
    implementation: ParserImplementation,
    observe_newlines: bool,
) -> (ParseRecoveryResult, Option<Span>) {
    let mut lexed = tokenize_for_implementation(input, implementation);
    if !lexed.errors.is_empty() {
        return (
            ParseRecoveryResult {
                bindings: Vec::new(),
                errors: lexed.errors.into_iter().map(lex_error_diagnostic).collect(),
            },
            None,
        );
    }
    if implementation == ParserImplementation::Sofia
        && lexed.tokens.capacity() > lexed.tokens.len().saturating_add(lexed.tokens.len() / 5)
    {
        lexed.tokens.shrink_to_fit();
    }
    parse_tokenized_document_recovery(&lexed.tokens, limits, implementation, observe_newlines)
}

fn tokenize_for_implementation(
    input: &str,
    implementation: ParserImplementation,
) -> crate::LexResult {
    let options = LexerOptions {
        include_newlines: true,
        ..LexerOptions::default()
    };
    match implementation {
        ParserImplementation::Baseline => tokenize(input, options),
        ParserImplementation::Sofia => tokenize_sofia(input, options),
    }
}

fn parse_tokenized_document(
    tokens: &[Token],
    limits: ParserLimits,
    implementation: ParserImplementation,
) -> Result<Vec<Binding>, Diagnostic> {
    match implementation {
        ParserImplementation::Baseline => TokenParser::new(tokens, limits).parse_document(),
        ParserImplementation::Sofia => match sofia::parse_document(tokens, limits) {
            sofia::ParseOutcome::Parsed(bindings) => Ok(bindings),
            sofia::ParseOutcome::Failed(error) => Err(error),
            sofia::ParseOutcome::Recovered { .. } => {
                unreachable!("strict Sofia parsing returned a recovery product")
            }
        },
    }
}

fn parse_tokenized_document_recovery(
    tokens: &[Token],
    limits: ParserLimits,
    implementation: ParserImplementation,
    observe_newlines: bool,
) -> (ParseRecoveryResult, Option<Span>) {
    if implementation == ParserImplementation::Baseline {
        return (
            TokenParser::new(tokens, limits).parse_document_recovery(),
            None,
        );
    }
    let (outcome, newline_span) =
        sofia::parse_document_recovery_with_observation(tokens, limits, observe_newlines);
    match outcome {
        sofia::ParseOutcome::Recovered { bindings, errors } => {
            (ParseRecoveryResult { bindings, errors }, newline_span)
        }
        sofia::ParseOutcome::Failed(error) => (
            ParseRecoveryResult {
                bindings: Vec::new(),
                errors: vec![error],
            },
            None,
        ),
        sofia::ParseOutcome::Parsed(_) => {
            unreachable!("recovery Sofia parsing returned a strict product")
        }
    }
}

struct TokenParser<'a> {
    trace: Option<header_prose::Trace<'a>>,
    tokens: &'a [Token],
    current: usize,
    max_value_nesting_depth: usize,
    current_nesting_depth: usize,
    max_attribute_depth: usize,
    max_clarifier_values: usize,
    max_generic_depth: usize,
    max_generic_arguments: usize,
    max_datatype_components: usize,
    structural_identities: HashSet<String>,
}

impl StructuralCursor for TokenParser<'_> {
    type Error = Diagnostic;
    fn match_syntax(&mut self, ch: char) -> bool {
        let kind = match ch {
            '@' => TokenKind::At,
            '[' => TokenKind::LeftBracket,
            _ => unreachable!("structural punctuation"),
        };
        self.match_kind(kind)
    }
    fn member(&mut self, quoted: bool, context: MemberContext) -> Result<String, Self::Error> {
        if !quoted {
            return self.parse_reference_key();
        }
        let message = match context {
            MemberContext::Attribute => "Expected quoted attribute key",
            _ => "Expected quoted member key",
        };
        let token = self.consume(TokenKind::String, message)?;
        let key = decode_reference_key_token(token)?;
        Ok(key)
    }
    fn close_bracket(&mut self, context: MemberContext) -> Result<(), Self::Error> {
        let message = match context {
            MemberContext::Attribute => "Expected `]` after quoted attribute key",
            MemberContext::Member => "Expected `]` after quoted member key",
            MemberContext::Bracket => "Expected `]` after index segment",
        };
        self.consume(TokenKind::RightBracket, message)?;
        Ok(())
    }
    fn optional_index(&mut self) -> Result<Option<usize>, Self::Error> {
        let token = self.consume(TokenKind::Number, "Expected index segment")?;
        let parsed = crate::sansa_path::parse_position_index(&token.text);
        // Keep the existing cold-path missing-close precedence.
        if parsed.is_err()
            && !self.check(TokenKind::RightBracket)
            && token.text.parse::<usize>().is_ok()
        {
            self.consume(TokenKind::RightBracket, "Expected `]` after index segment")?;
        }
        parsed
            .map(Some)
            .map_err(|_| self.error_at_current("Invalid index segment"))
    }
    fn match_range(&mut self) -> bool {
        false
    }
    fn missing_index(&self) -> Self::Error {
        self.error_at_current("Invalid index segment")
    }
    fn empty_range(&self) -> Self::Error {
        self.error_at_current("Invalid index segment")
    }
}

impl<'a> TokenParser<'a> {
    fn new(tokens: &'a [Token], limits: ParserLimits) -> Self {
        Self {
            tokens,
            current: 0,
            max_value_nesting_depth: limits.max_value_nesting_depth,
            current_nesting_depth: 0,
            max_attribute_depth: limits.max_attribute_depth,
            max_clarifier_values: limits.max_clarifier_values,
            max_generic_depth: limits.max_generic_depth,
            max_generic_arguments: limits.max_generic_arguments,
            max_datatype_components: limits.max_datatype_components,
            structural_identities: HashSet::new(),
            trace: None,
        }
    }

    fn parse_document(&mut self) -> Result<Vec<Binding>, Diagnostic> {
        let mut bindings = Vec::new();
        let mut position = BindingPosition::HeaderBlock;
        self.skip_newlines();
        while !self.is_at_end() {
            if self.check(TokenKind::Colon) {
                return Err(self.error_at_current("Expected key"));
            }
            match self.parse_binding(position) {
                Ok(binding) => {
                    if !binding.is_header {
                        position = BindingPosition::DocumentBody;
                    }
                    bindings.push(binding);
                }
                Err(error) if error.code == "SYNTAX_ERROR" && error.message == "Expected key" => {
                    if self.synchronize_to_next_binding() {
                        self.skip_newlines();
                        continue;
                    }
                    return Err(error);
                }
                Err(error) => return Err(error),
            }
            self.consume_separator()?;
            self.skip_newlines();
        }
        Ok(bindings)
    }

    fn parse_document_recovery(&mut self) -> ParseRecoveryResult {
        let mut bindings = Vec::new();
        let mut errors = Vec::new();
        let mut position = BindingPosition::HeaderBlock;
        self.skip_newlines();
        while !self.is_at_end() {
            let binding_start = self.current;
            match self.parse_binding(position) {
                Ok(binding) => {
                    if !binding.is_header {
                        position = BindingPosition::DocumentBody;
                    }
                    bindings.push(binding);
                }
                Err(error) => {
                    let depth_rejected_node = error.code == "NESTING_DEPTH_EXCEEDED"
                        && self.check(TokenKind::LeftAngle)
                        && error.span == Some(self.peek().span);
                    errors.push(error);
                    if depth_rejected_node || (self.current == binding_start && !self.is_at_end()) {
                        self.advance();
                    }
                    if !self.synchronize_to_next_binding() {
                        break;
                    }
                    self.skip_newlines();
                    continue;
                }
            }
            if let Err(error) = self.consume_separator() {
                errors.push(error);
                if !self.synchronize_to_next_binding() {
                    break;
                }
            }
            self.skip_newlines();
        }
        ParseRecoveryResult { bindings, errors }
    }

    fn parse_binding(&mut self, position: BindingPosition) -> Result<Binding, Diagnostic> {
        let key_span = self.peek().span;
        if let Some(trace) = &self.trace {
            trace.check_event(key_span)?;
        }
        let parent_len = self.trace.as_ref().map_or(0, |t| t.path.len());
        if self.check(TokenKind::LeftAngle) {
            if let Some(trace) = &mut self.trace {
                let token = self.tokens[self.current + 1..]
                    .iter()
                    .find(|t| t.kind != TokenKind::Newline)
                    .expect("EOF token");
                let key = if token.kind == TokenKind::String {
                    decode_quoted_token(token)?
                } else {
                    token.text.clone()
                };
                trace.enter(&key, token.span, false)?;
            }
            let binding = self.parse_value().map(node_binding)?;
            if let Some(trace) = &mut self.trace {
                trace.leave(parent_len, binding.span);
            }
            return Ok(binding);
        }
        let start = key_span.start;
        let (key, is_header) = self.parse_key(position)?;
        if let Some(trace) = &mut self.trace {
            trace.enter(&key, key_span, false)?;
        }
        self.skip_newlines();
        let structural_id = self.parse_optional_structural_identity()?;
        self.skip_newlines();
        let mut attributes = BTreeMap::new();
        let mut attribute_order = Vec::new();
        if self.check(TokenKind::At) {
            let (parsed_attrs, parsed_order) = self.parse_attribute_block(1)?;
            for key in parsed_order {
                if !attributes.contains_key(&key) {
                    attribute_order.push(key.clone());
                }
            }
            attributes.extend(parsed_attrs);
            self.skip_newlines();
            if self.check(TokenKind::At) {
                return Err(self.error_at_current(
                    "Only one attribute block is allowed before a binding datatype",
                ));
            }
        }
        let mut datatype = None;
        if self.match_kind(TokenKind::Colon) {
            self.skip_newlines();
            if self.check(TokenKind::Colon) {
                return Err(self.error_at_current("Expected datatype annotation"));
            }
            datatype = Some(self.parse_simple_datatype()?);
        }
        self.skip_newlines();
        let equals_message = format!("Expected '=' after key '{key}'");
        self.consume(TokenKind::Equals, &equals_message)?;
        self.skip_newlines();
        let value = if is_header && key == "aeon:header" && self.check(TokenKind::LeftBrace) {
            self.parse_object()?
        } else {
            self.parse_assigned_value()?
        };
        let end = self.previous().span.end;
        if let Some(trace) = &mut self.trace {
            trace.leave(parent_len, Span { start, end });
        }
        Ok(Binding {
            key,
            is_header,
            structural_id,
            datatype,
            attributes,
            attribute_order,
            value,
            span: Span { start, end },
        })
    }

    fn parse_key(&mut self, position: BindingPosition) -> Result<(String, bool), Diagnostic> {
        let token = self.peek();
        match token.kind {
            kind if is_bare_key_kind(kind) => {
                if position != BindingPosition::Nested && token.text == "aeon" {
                    let saved = self.current;
                    self.advance();
                    self.skip_newlines();
                    if self.check(TokenKind::Colon) {
                        self.advance();
                        self.skip_newlines();
                        if position.recognizes_header_field(self.peek()) {
                            if !is_bare_key_kind(self.peek().kind) {
                                return Err(
                                    self.error_at_current("Expected header field after `aeon:`")
                                );
                            }
                            let field = self.advance();
                            return Ok((format!("aeon:{}", field.text), true));
                        }
                    }
                    self.current = saved;
                }
                Ok((self.advance().text.clone(), false))
            }
            TokenKind::String => {
                if token.quote == Some('`') {
                    return Err(self.error_at_current("Backtick strings are not valid keys"));
                }
                let token = self.advance();
                let key = decode_quoted_token(token)?;
                Ok((key, false))
            }
            _ => Err(self.error_at_current("Expected key")),
        }
    }

    fn parse_simple_datatype(&mut self) -> Result<String, Diagnostic> {
        let mut component_count = 0;
        let outer = self.current;
        let start = self.peek().span.start;
        let datatype = self.parse_datatype_annotation(0, &mut component_count)?;
        let end = self.previous_non_newline().span.end;
        if let Some(trace) = &mut self.trace {
            let record = trace
                .locations
                .get_mut(&trace.path)
                .expect("admitted occurrence");
            record.datatype = Some(Span { start, end });
            // The outer label is checked first by datatype_value_error_for.
            if !crate::header_prose::is_reserved_datatype_name(&self.tokens[outer].text) {
                record.custom_argument = None;
            }
        }
        Ok(datatype)
    }

    fn parse_datatype_annotation(
        &mut self,
        generic_depth: usize,
        component_count: &mut usize,
    ) -> Result<String, Diagnostic> {
        self.count_datatype_component(component_count, self.peek().span)?;

        let start = self.current;
        if self.peek().kind == TokenKind::String {
            return Err(Diagnostic {
                code: String::from("SYNTAX_ERROR"),
                path: Some(String::from("$")),
                span: Some(self.peek().span),
                phase: None,
                message: String::from("Quoted type names are not supported"),
            });
        }
        if !is_bare_key_kind(self.peek().kind) {
            return Err(self.error_at_current("Expected datatype annotation"));
        }
        // Keep the first custom argument for both effective and declared policy.
        // Use the original token so quoted clarifier text cannot look like a type.
        if generic_depth > 0
            && let Some(trace) = &mut self.trace
            && !crate::header_prose::is_reserved_datatype_name(&self.tokens[start].text)
        {
            trace
                .locations
                .get_mut(&trace.path)
                .expect("admitted occurrence")
                .custom_argument
                .get_or_insert(self.tokens[start].span);
        }
        self.advance();
        self.skip_newlines();

        if self.match_kind(TokenKind::LeftAngle) {
            if generic_depth + 1 > self.max_generic_depth {
                return Err(Diagnostic {
                    code: String::from("GENERIC_DEPTH_EXCEEDED"),
                    path: Some(String::from("$")),
                    span: Some(self.previous().span),
                    phase: None,
                    message: format!(
                        "Generic depth {} exceeds max_generic_depth {}",
                        generic_depth + 1,
                        self.max_generic_depth
                    ),
                });
            }
            self.skip_newlines();
            let mut generic_count = 0usize;
            loop {
                match self.peek().kind {
                    kind if is_bare_key_kind(kind) => {
                        self.parse_datatype_annotation(generic_depth + 1, component_count)?;
                    }
                    _ => {
                        return Err(self.error_at_current("Expected generic argument"));
                    }
                }
                generic_count += 1;
                if generic_count > self.max_generic_arguments {
                    return Err(Diagnostic {
                        code: String::from("GENERIC_ARGUMENTS_EXCEEDED"),
                        path: Some(String::from("$")),
                        span: Some(self.previous().span),
                        phase: None,
                        message: format!(
                            "Generic argument count {generic_count} exceeds max_generic_arguments {}",
                            self.max_generic_arguments
                        ),
                    });
                }

                self.skip_newlines();
                if self.match_kind(TokenKind::RightAngle) {
                    self.skip_newlines();
                    break;
                }
                self.consume(TokenKind::Comma, "Expected ',' between generic arguments")?;
                self.skip_newlines();
            }
        }

        if self.match_kind(TokenKind::LeftBracket) {
            self.skip_newlines();
            let mut clarifier_count = 0usize;
            loop {
                self.skip_newlines();
                let token = self.peek().clone();
                match token.kind {
                    TokenKind::Number => {
                        if !is_valid_number_literal(&token.text) {
                            return Err(Diagnostic {
                                code: String::from("INVALID_NUMBER"),
                                path: Some(String::from("$")),
                                span: Some(token.span),
                                phase: None,
                                message: format!("Number literal `{}` is not valid", token.text),
                            });
                        }
                        self.advance();
                        clarifier_count += 1;
                        if clarifier_count > self.max_clarifier_values {
                            return Err(Diagnostic {
                                code: String::from("CLARIFIER_VALUES_EXCEEDED"),
                                path: Some(String::from("$")),
                                span: Some(token.span),
                                phase: None,
                                message: format!(
                                    "Clarifier value count {clarifier_count} exceeds max_clarifier_values {}",
                                    self.max_clarifier_values
                                ),
                            });
                        }
                        self.count_datatype_component(component_count, token.span)?;
                        if let Some(trace) = &self.trace {
                            trace.check_number(&token.text, token.span)?;
                        }
                    }
                    TokenKind::String => {
                        self.advance();
                        clarifier_count += 1;
                        if clarifier_count > self.max_clarifier_values {
                            return Err(Diagnostic {
                                code: String::from("CLARIFIER_VALUES_EXCEEDED"),
                                path: Some(String::from("$")),
                                span: Some(token.span),
                                phase: None,
                                message: format!(
                                    "Clarifier value count {clarifier_count} exceeds max_clarifier_values {}",
                                    self.max_clarifier_values
                                ),
                            });
                        }
                        self.count_datatype_component(component_count, token.span)?;
                        if let Some(trace) = &self.trace {
                            trace.check_string(&decode_quoted_token(&token)?, token.span, true)?;
                        }
                    }
                    TokenKind::RightBracket if clarifier_count == 0 => {
                        return Err(self.error_at_current(
                            "Datatype clarifier must contain at least one string or number",
                        ));
                    }
                    _ => return Err(self.error_at_current("Expected clarifier value")),
                }
                self.skip_newlines();
                if self.match_kind(TokenKind::RightBracket) {
                    break;
                }
                self.consume(TokenKind::Comma, "Expected ',' between clarifier values")?;
            }
            self.skip_newlines();
            if self.check(TokenKind::LeftBracket) {
                return Err(Diagnostic {
                    code: String::from("SYNTAX_ERROR"),
                    path: Some(String::from("$")),
                    span: Some(self.peek().span),
                    phase: None,
                    message: String::from(
                        "Datatype clarifiers must use a single bracketed list like `sep[\"/\", \".\"]`",
                    ),
                });
            }
        }

        let mut datatype = String::new();
        for token in &self.tokens[start..self.current] {
            match token.kind {
                TokenKind::Number => {
                    datatype.push_str(&crate::normalize_number_literal(&token.text))
                }
                TokenKind::String if self.trace.is_some() => {
                    // Descriptor interchange uses double quotes regardless of
                    // the source delimiter. Decode using the ordinary string rules.
                    datatype.push_str(&render_quoted_string(&decode_quoted_token(token)?));
                }
                TokenKind::String => datatype.push_str(&token.text),
                _ => datatype.extend(
                    token
                        .text
                        .chars()
                        .filter(|ch| !matches!(ch, ' ' | '\t' | '\n' | '\r')),
                ),
            }
        }
        Ok(datatype)
    }

    fn count_datatype_component(
        &self,
        component_count: &mut usize,
        span: Span,
    ) -> Result<(), Diagnostic> {
        *component_count += 1;
        if *component_count > self.max_datatype_components {
            return Err(Diagnostic {
                code: String::from("DATATYPE_COMPONENTS_EXCEEDED"),
                path: Some(String::from("$")),
                span: Some(span),
                phase: None,
                message: format!(
                    "Datatype component count {} exceeds max_datatype_components {}",
                    *component_count, self.max_datatype_components
                ),
            });
        }
        Ok(())
    }

    fn parse_value(&mut self) -> Result<Value, Diagnostic> {
        self.parse_value_at_attribute_depth(1)
    }

    fn parse_assigned_value(&mut self) -> Result<Value, Diagnostic> {
        if self.check(TokenKind::LeftAngle) {
            return Err(self.error_at_current(NODE_DECLARATION_MESSAGE));
        }
        self.parse_value()
    }

    fn parse_value_at_attribute_depth(
        &mut self,
        node_attribute_depth: usize,
    ) -> Result<Value, Diagnostic> {
        if let Some(trace) = &mut self.trace {
            trace.literal(&self.tokens[self.current]);
        }
        let counts_toward_nesting = matches!(
            self.peek().kind,
            TokenKind::LeftBracket
                | TokenKind::LeftParen
                | TokenKind::LeftBrace
                | TokenKind::LeftAngle
        );
        if counts_toward_nesting {
            self.enter_container()?;
        }
        let start = self.peek().span.start;
        let result = self.do_parse_value(node_attribute_depth);
        if counts_toward_nesting {
            self.current_nesting_depth -= 1;
        } else if let Some(trace) = &self.trace
            && let Ok(
                Value::StringLiteral { value, .. }
                | Value::SymbolicLiteral { value, .. }
                | Value::ProseLiteral { value },
            ) = &result
        {
            trace.check_string(
                value,
                Span {
                    start,
                    end: self.previous().span.end,
                },
                matches!(&result, Ok(Value::StringLiteral { .. })),
            )?;
        }
        result
    }

    fn enter_container(&mut self) -> Result<(), Diagnostic> {
        self.current_nesting_depth += 1;
        if self.trace.is_none()
            && let Some(projected_depth) = self.projected_opening_container_depth()
        {
            let span = self.peek().span;
            self.current_nesting_depth -= 1;
            return Err(Diagnostic {
                code: String::from("NESTING_DEPTH_EXCEEDED"),
                path: Some(String::from("$")),
                span: Some(span),
                phase: None,
                message: format!(
                    "Value nesting depth {} exceeds max_value_nesting_depth {}",
                    projected_depth, self.max_value_nesting_depth
                ),
            });
        }
        if self.current_nesting_depth > self.max_value_nesting_depth {
            let span = self.peek().span;
            let observed_depth = self.current_nesting_depth;
            self.current_nesting_depth -= 1;
            return Err(Diagnostic {
                code: String::from("NESTING_DEPTH_EXCEEDED"),
                path: Some(String::from("$")),
                span: Some(span),
                phase: None,
                message: format!(
                    "Value nesting depth {} exceeds max_value_nesting_depth {}",
                    observed_depth, self.max_value_nesting_depth
                ),
            });
        }
        Ok(())
    }

    fn parse_item(&mut self, index: usize, container: TokenKind) -> Result<Value, Diagnostic> {
        let span = self.peek().span;
        let start = span.start;
        let parent_len = self.trace.as_ref().map_or(0, |t| t.path.len());
        if let Some(trace) = &mut self.trace {
            trace.item(index, container, span)?;
        }
        let value = self.parse_anonymous_value()?;
        let end = self.previous().span.end;
        if let Some(trace) = &mut self.trace {
            trace.leave(parent_len, Span { start, end });
        }
        Ok(value)
    }

    fn parse_anonymous_value(&mut self) -> Result<Value, Diagnostic> {
        if !self.check(TokenKind::StructuralIdentity)
            && !self.check(TokenKind::Colon)
            && !self.check(TokenKind::At)
        {
            return self.parse_value();
        }
        let structural_id = self.parse_optional_structural_identity()?;
        self.skip_newlines();
        let mut attributes = BTreeMap::new();
        let mut attribute_order = Vec::new();
        if self.check(TokenKind::At) {
            let (parsed_attrs, parsed_order) = self.parse_attribute_block(1)?;
            for key in parsed_order {
                if !attributes.contains_key(&key) {
                    attribute_order.push(key.clone());
                }
            }
            attributes.extend(parsed_attrs);
            self.skip_newlines();
            if self.check(TokenKind::At) {
                return Err(self.error_at_current(
                    "Only one attribute block is allowed before an anonymous value datatype",
                ));
            }
        }
        self.skip_newlines();
        let datatype = if self.match_kind(TokenKind::Colon) {
            self.skip_newlines();
            let parsed = self.parse_simple_datatype()?;
            Some(parsed)
        } else {
            None
        };
        self.skip_newlines();
        self.consume(TokenKind::Equals, "Expected `=` after anonymous value head")?;
        self.skip_newlines();
        let value = self.parse_assigned_value()?;
        Ok(Value::TypedValue {
            structural_id,
            datatype,
            attributes,
            attribute_order,
            value: Box::new(value),
        })
    }

    fn parse_optional_structural_identity(&mut self) -> Result<Option<String>, Diagnostic> {
        if !self.check(TokenKind::StructuralIdentity) {
            return Ok(None);
        }
        let token = self.advance();
        let structural_id = token.text.clone();
        if !self.structural_identities.insert(structural_id.clone()) {
            return Err(Diagnostic::new(
                "DUPLICATE_STRUCTURAL_IDENTITY",
                format!("Duplicate structural identity: '{structural_id}'"),
            )
            .at_path("$")
            .with_span(token.span));
        }
        Ok(Some(structural_id))
    }

    fn projected_opening_container_depth(&self) -> Option<usize> {
        let mut extra_depth = 0usize;
        for token in &self.tokens[self.current..] {
            match token.kind {
                TokenKind::LeftBracket
                | TokenKind::LeftParen
                | TokenKind::LeftBrace
                | TokenKind::LeftAngle => extra_depth += 1,
                _ => break,
            }
        }
        // parse_value() has already counted the current value slot, so only the
        // additional nested container openers beyond that first value add depth.
        let projected_depth = self.current_nesting_depth + extra_depth.saturating_sub(1);
        (projected_depth > self.max_value_nesting_depth).then_some(projected_depth)
    }

    fn do_parse_value(&mut self, node_attribute_depth: usize) -> Result<Value, Diagnostic> {
        let token = self.peek();
        match token.kind {
            TokenKind::String => {
                let token = self.advance();
                Ok(Value::StringLiteral {
                    value: decode_quoted_token(token)?,
                    raw: token.text[1..token.text.len() - 1].to_string(),
                    delimiter: token.quote.unwrap_or('"'),
                    trimticks: None,
                })
            }
            TokenKind::Number => {
                let raw = self.advance().text.clone();
                if let Some(value) = classify_temporal_literal(&raw) {
                    return Ok(value);
                }
                if let Some((code, message)) = invalid_temporal_literal(&raw) {
                    return Err(Diagnostic {
                        code: String::from(code),
                        path: Some(String::from("$")),
                        span: Some(self.previous().span),
                        phase: None,
                        message,
                    });
                }
                if !is_valid_number_literal(&raw) {
                    return Err(Diagnostic {
                        code: String::from("INVALID_NUMBER"),
                        path: Some(String::from("$")),
                        span: Some(self.previous().span),
                        phase: None,
                        message: format!("Number literal `{raw}` is not valid"),
                    });
                }
                if let Some(trace) = &self.trace {
                    trace.check_number(&raw, self.previous().span)?;
                }
                Ok(Value::NumberLiteral { raw })
            }
            TokenKind::Identifier if token.text == "Infinity" => {
                let token = self.advance();
                Ok(Value::InfinityLiteral {
                    raw: token.text.clone(),
                    span: token.span,
                })
            }
            TokenKind::Identifier if token.text == "NaN" => {
                let token = self.advance();
                Ok(Value::NaNLiteral {
                    raw: token.text.clone(),
                    span: token.span,
                })
            }
            TokenKind::Symbol
                if token.text == "-"
                    && self.peek_next().kind == TokenKind::Identifier
                    && self.peek_next().text == "Infinity" =>
            {
                let start = self.advance().span.start;
                let end = self.advance().span.end;
                Ok(Value::InfinityLiteral {
                    raw: String::from("-Infinity"),
                    span: Span { start, end },
                })
            }
            TokenKind::Symbol
                if token.text == "-"
                    && self.peek_next().kind == TokenKind::Identifier
                    && self.peek_next().text == "NaN" =>
            {
                let start = self.advance().span.start;
                let end = self.advance().span.end;
                Ok(Value::NaNLiteral {
                    raw: String::from("-NaN"),
                    span: Span { start, end },
                })
            }
            TokenKind::Symbol if token.text == "!" => self.parse_null_literal(),
            TokenKind::True | TokenKind::False => Ok(Value::BooleanLiteral {
                raw: self.advance().text.clone(),
            }),
            TokenKind::Yes | TokenKind::No | TokenKind::On | TokenKind::Off => {
                Ok(Value::ToggleLiteral {
                    raw: self.advance().text.clone(),
                })
            }
            TokenKind::HexLiteral => Ok(Value::hex_literal(self.advance().text.clone())),
            TokenKind::RadixLiteral => Ok(Value::RadixLiteral {
                raw: self.advance().text.clone(),
            }),
            TokenKind::EncodingLiteral => Ok(Value::EncodingLiteral {
                raw: self.advance().text.clone(),
            }),
            TokenKind::SeparatorLiteral => Ok(Value::SeparatorLiteral {
                raw: self.advance().text.clone(),
            }),
            TokenKind::SymbolicLiteral => {
                let token = self.advance();
                Ok(Value::SymbolicLiteral {
                    value: decode_quoted_text(&token.text, true).map_err(|message| Diagnostic {
                        code: String::from("SYNTAX_ERROR"),
                        path: Some(String::from("$")),
                        span: Some(token.span),
                        phase: None,
                        message: String::from(message),
                    })?,
                    raw: token.text.clone(),
                })
            }
            TokenKind::SansaAddressLiteral => {
                let token = self.advance();
                let raw = token.text.clone();
                let address = parse_sansa_address(&raw).map_err(|error| Diagnostic {
                    code: String::from("SYNTAX_ERROR"),
                    path: Some(String::from("$")),
                    span: Some(token.span),
                    phase: None,
                    message: error.message,
                })?;
                let canonical = address.canonical.clone();
                Ok(Value::SansaAddressLiteral {
                    address,
                    raw,
                    canonical,
                })
            }
            TokenKind::LeftBracket => self.parse_list(),
            TokenKind::LeftParen => self.parse_tuple(),
            TokenKind::LeftBrace => self.parse_object(),
            TokenKind::LeftAngle => self.parse_node_literal(node_attribute_depth),
            TokenKind::RightAngle => self.parse_trimtick(),
            TokenKind::Tilde | TokenKind::TildeArrow => self.parse_reference(),
            _ => Err(self.error_at_current(&format!("Unexpected token '{}'", token.text))),
        }
    }

    fn parse_null_literal(&mut self) -> Result<Value, Diagnostic> {
        let bang = self.advance().span;
        let token = self.peek();
        match token.kind {
            TokenKind::Identifier => {
                let span = Span {
                    start: bang.start,
                    end: token.span.end,
                };
                if !is_reserved_null_sentinel(&token.text) {
                    return Err(Diagnostic::new(
                        "INVALID_NULL_SENTINEL",
                        format!("Invalid null sentinel '{}'", token.text),
                    )
                    .at_path("$")
                    .with_span(span));
                }
                let ident = self.advance().text.clone();
                Ok(Value::NullLiteral {
                    mode: NullLiteralMode::Reserved,
                    raw: format!("!{ident}"),
                    value: ident,
                })
            }
            TokenKind::String => {
                let token = self.advance();
                let decoded = decode_quoted_token(token)?;
                let span = Span {
                    start: bang.start,
                    end: token.span.end,
                };
                if decoded.is_empty() {
                    return Err(Diagnostic::new(
                        "INVALID_NULL_REASON_EMPTY",
                        "Null reason must not be empty",
                    )
                    .at_path("$")
                    .with_span(span));
                }
                if is_ascii_whitespace_only(&decoded) {
                    return Err(Diagnostic::new(
                        "INVALID_NULL_REASON_WHITESPACE",
                        "Null reason must not be ASCII-whitespace-only",
                    )
                    .at_path("$")
                    .with_span(span));
                }
                if is_reserved_null_sentinel(&decoded) {
                    return Err(Diagnostic::new(
                        "INVALID_NULL_REASON_COLLISION",
                        format!("Null reason collides with reserved sentinel '{decoded}'"),
                    )
                    .at_path("$")
                    .with_span(span));
                }
                Ok(Value::NullLiteral {
                    mode: NullLiteralMode::Reason,
                    raw: format!("!{}", render_quoted_string(&decoded)),
                    value: decoded,
                })
            }
            _ => Err(Diagnostic::new(
                "INVALID_NULL_LITERAL",
                "Null literal must be followed by a reserved sentinel or quoted reason",
            )
            .at_path("$")
            .with_span(bang)),
        }
    }

    fn parse_trimtick(&mut self) -> Result<Value, Diagnostic> {
        let marker = self.advance();
        if self.trace.is_some() {
            if !self.check(TokenKind::String)
                || self.peek().quote != Some('`')
                || self.peek().span.start.offset != marker.span.end.offset
            {
                return Err(
                    Diagnostic::new("SYNTAX_ERROR", "Expected adjacent prose opener")
                        .with_span(marker.span),
                );
            }
            return Ok(Value::prose(&decode_quoted_token(self.advance())?));
        }
        if !self.check(TokenKind::String) || self.peek().quote != Some('`') {
            return Err(
                self.error_at_current("Trimtick marker must be followed by a backtick string")
            );
        }
        let token = self.advance();
        let raw = decode_quoted_token(token)?;
        let value = apply_trimticks(&raw);
        Ok(Value::StringLiteral {
            value,
            raw: raw.clone(),
            delimiter: '`',
            trimticks: Some(TrimtickMetadata { raw_value: raw }),
        })
    }

    fn parse_list(&mut self) -> Result<Value, Diagnostic> {
        self.consume(TokenKind::LeftBracket, "Expected `[`")?;
        let items =
            self.parse_delimited_values(TokenKind::RightBracket, "Expected list delimiter")?;
        self.consume(TokenKind::RightBracket, "Expected `]` after list")?;
        Ok(Value::ListNode { items })
    }

    fn parse_tuple(&mut self) -> Result<Value, Diagnostic> {
        self.consume(TokenKind::LeftParen, "Expected `(`")?;
        let mut items = Vec::new();
        self.skip_newlines();
        while !(self.check(TokenKind::RightParen) || self.trace.is_some() && self.is_at_end()) {
            items.push(self.parse_item(items.len(), TokenKind::LeftParen)?);
            if self.match_kind(TokenKind::Comma) {
                self.skip_newlines();
                if self.check(TokenKind::RightParen) {
                    break;
                }
                if self.check(TokenKind::Comma) {
                    return Err(self.error_at_current("Expected tuple delimiter"));
                }
                continue;
            }
            if self.check(TokenKind::RightParen) {
                break;
            }
            if self.peek().kind == TokenKind::Newline {
                self.skip_newlines();
                continue;
            }
            return Err(self.error_at_current("Expected tuple delimiter"));
        }
        self.consume(TokenKind::RightParen, "Expected `)` after tuple")?;
        Ok(Value::TupleLiteral { items })
    }

    fn parse_object(&mut self) -> Result<Value, Diagnostic> {
        self.consume(TokenKind::LeftBrace, "Expected `{`")?;
        let bindings = self
            .parse_delimited_bindings(TokenKind::RightBrace, "Expected object member delimiter")?;
        self.consume(TokenKind::RightBrace, "Expected `}` after object")?;
        Ok(Value::ObjectNode { bindings })
    }

    fn parse_reference(&mut self) -> Result<Value, Diagnostic> {
        let start = self.peek().span.start;
        let is_pointer = if self.match_kind(TokenKind::TildeArrow) {
            true
        } else {
            self.consume(TokenKind::Tilde, "Expected `~`")?;
            false
        };

        if self.trace.is_some() {
            self.skip_newlines();
        }
        let first = self.current;
        let path = self.parse_reference_segments();
        if self.trace.is_some() {
            // Include the unexpected token when a required segment was missing.
            // A newline token can represent just the LF inside a block comment.
            let mut stop = self.current;
            if path.is_err() {
                while self.tokens[stop].kind == TokenKind::Newline {
                    stop += 1;
                }
                stop += 1;
            }
            let mut previous = None;
            for token in &self.tokens[first..stop] {
                if token.kind == TokenKind::Newline {
                    continue;
                }
                if let Some(start) = previous {
                    let end = token.span.start;
                    if start != end {
                        return Err(Diagnostic::new(
                            "SYNTAX_ERROR",
                            "Reference addresses must be contiguous",
                        )
                        .with_span(Span { start, end }));
                    }
                }
                previous = Some(token.span.end);
            }
        }
        let segments = path?;
        let end = self.previous().span.end;
        let span = Span { start, end };

        Ok(if is_pointer {
            Value::PointerReference { segments, span }
        } else {
            Value::CloneReference { segments, span }
        })
    }

    fn parse_reference_segments(&mut self) -> Result<Vec<ReferenceSegment>, Diagnostic> {
        let mut segments = Vec::new();
        if self.match_kind(TokenKind::Dollar) {
            self.consume(TokenKind::Dot, "Expected `.` after `$`")?;
            if self.match_kind(TokenKind::LeftBracket) {
                let key_token = self.consume(TokenKind::String, "Expected quoted member key")?;
                let key = decode_reference_key_token(key_token)?;
                self.consume(
                    TokenKind::RightBracket,
                    "Expected `]` after quoted member key",
                )?;
                segments.push(ReferenceSegment::Key(key));
            } else {
                segments.push(ReferenceSegment::Key(self.parse_reference_key()?));
            }
        } else if self.match_kind(TokenKind::LeftBracket) {
            let key_token = self.consume(TokenKind::String, "Expected quoted reference key")?;
            let key = decode_reference_key_token(key_token)?;
            self.consume(
                TokenKind::RightBracket,
                "Expected `]` after quoted reference key",
            )?;
            segments.push(ReferenceSegment::Key(key));
        } else {
            segments.push(ReferenceSegment::Key(self.parse_reference_key()?));
        }

        loop {
            if self.match_kind(TokenKind::Dot) {
                match parse_dot_step(self)? {
                    StructuralStep::Member { name, .. } => {
                        segments.push(ReferenceSegment::Key(name))
                    }
                    StructuralStep::AttributeSpace => {
                        self.consume(
                            TokenKind::Dot,
                            "Expected `.` after attribute address-space marker",
                        )?;
                        let StructuralStep::Member { name, .. } =
                            parse_member_step(self, MemberContext::Attribute)?
                        else {
                            unreachable!("member grammar")
                        };
                        segments.push(ReferenceSegment::Attr(name));
                    }
                    _ => unreachable!("dot grammar"),
                }
                continue;
            }
            if self.match_kind(TokenKind::LeftBracket) {
                if self.check(TokenKind::String) {
                    let key_token = self.advance();
                    let key = decode_reference_key_token(key_token)?;
                    self.consume(TokenKind::RightBracket, "Expected `]` after quoted key")?;
                    segments.push(ReferenceSegment::Key(key));
                } else {
                    let StructuralStep::Position { index } = parse_position_step(self)? else {
                        unreachable!("native positions cannot be ranges")
                    };
                    segments.push(ReferenceSegment::Index(index));
                }
                continue;
            }
            break;
        }

        Ok(segments)
    }

    fn parse_reference_key(&mut self) -> Result<String, Diagnostic> {
        match self.peek().kind {
            kind if is_bare_key_kind(kind) => Ok(self.advance().text.clone()),
            TokenKind::String => {
                let token = self.advance();
                let key = decode_reference_key_token(token)?;
                Ok(key)
            }
            _ => Err(self.error_at_current("Expected reference path segment")),
        }
    }

    fn parse_node_tag(&mut self) -> Result<String, Diagnostic> {
        match self.peek().kind {
            kind if is_bare_key_kind(kind) => Ok(self.advance().text.clone()),
            TokenKind::String => {
                let token = self.peek();
                if token.quote == Some('`') {
                    return Err(self.error_at_current("Backtick strings are not valid node tags"));
                }
                decode_quoted_token(self.advance())
            }
            _ => Err(self.error_at_current("Expected node tag")),
        }
    }

    fn parse_node_literal(&mut self, attribute_depth: usize) -> Result<Value, Diagnostic> {
        let start_index = self.current;
        let start = self
            .consume(TokenKind::LeftAngle, "Expected `<`")?
            .span
            .start;
        self.skip_newlines();
        let head_start = self.peek().span.start;
        let tag = self.parse_node_tag()?;
        // Indexed nodes have no member key, but their tag still has a segment limit.
        if let Some(trace) = &self.trace {
            trace.check_key(&tag, self.previous().span)?;
        }
        if attribute_depth > 1 && RESERVED_ATTRIBUTE_KEYS.contains(&tag.as_str()) {
            return Err(reserved_attribute_key(&tag, self.previous().span));
        }
        let mut head_end = self.previous().span.end;
        self.skip_newlines();
        let structural_id = self.parse_optional_structural_identity()?;
        if structural_id.is_some() {
            head_end = self.previous().span.end;
        }

        let mut attributes = Vec::new();
        let mut attribute_order = Vec::new();
        self.skip_newlines();
        if self.check(TokenKind::At) {
            let (attribute_map, parsed_order) = self.parse_attribute_block(attribute_depth)?;
            head_end = self.previous().span.end;
            attributes.push(attribute_map);
            attribute_order = parsed_order;
            self.skip_newlines();
            if self.check(TokenKind::At) {
                return Err(self.error_at_current(
                    "Only one attribute block is allowed before a node datatype",
                ));
            }
        }

        let mut datatype = None;
        if self.match_kind(TokenKind::Colon) {
            self.skip_newlines();
            let parsed = self.parse_simple_datatype()?;
            head_end = self.previous_non_newline().span.end;
            datatype = Some(parsed);
        }

        self.skip_newlines();
        let mut children = Vec::new();
        if self.match_kind(TokenKind::RightAngle) {
            let raw = self.tokens_text(start_index, self.current);
            return Ok(Value::NodeLiteral {
                raw,
                tag,
                structural_id,
                attributes,
                attribute_order,
                datatype,
                children,
                head_span: Span {
                    start: head_start,
                    end: head_end,
                },
                span: Span {
                    start,
                    end: self.previous().span.end,
                },
            });
        }

        self.consume(TokenKind::LeftParen, "Expected `(` or `>` in node literal")?;
        children =
            self.parse_delimited_values(TokenKind::RightParen, "Expected node child delimiter")?;
        self.consume(TokenKind::RightParen, "Expected `)` after node children")?;
        self.skip_newlines();
        self.consume(TokenKind::RightAngle, "Expected `>` after node children")?;

        let raw = self.tokens_text(start_index, self.current);
        Ok(Value::NodeLiteral {
            raw,
            tag,
            structural_id,
            attributes,
            attribute_order,
            datatype,
            children,
            head_span: Span {
                start: head_start,
                end: head_end,
            },
            span: Span {
                start,
                end: self.previous().span.end,
            },
        })
    }

    fn parse_attribute_block(
        &mut self,
        depth: usize,
    ) -> Result<(BTreeMap<String, AttributeValue>, Vec<String>), Diagnostic> {
        if depth > self.max_attribute_depth {
            return Err(Diagnostic::new(
                "ATTRIBUTE_DEPTH_EXCEEDED",
                format!(
                    "Attribute depth {depth} exceeds max_attribute_depth {}",
                    self.max_attribute_depth
                ),
            )
            .at_path("$")
            .with_span(self.peek().span));
        }
        self.consume(TokenKind::At, "Expected `@` before attribute block")?;
        self.skip_newlines();
        self.consume(TokenKind::LeftBrace, "Expected `{` after `@`")?;
        let map = self.parse_attribute_members(
            TokenKind::RightBrace,
            "Expected attribute delimiter",
            "Expected `=` after attribute key",
            depth,
        )?;
        self.consume(TokenKind::RightBrace, "Expected `}` after attribute block")?;
        Ok(map)
    }

    fn parse_attribute_value_shape(&mut self) -> Result<AttributeValue, Diagnostic> {
        if self.check(TokenKind::LeftBrace) {
            if self.trace.is_some() {
                self.enter_container()?;
            }
            let result = self.parse_attribute_object_members();
            if self.trace.is_some() {
                self.current_nesting_depth -= 1;
            }
            let (members, member_order) = result?;
            return Ok(AttributeValue::with_parts(
                None,
                None,
                None,
                BTreeMap::new(),
                Vec::new(),
                members,
                member_order,
            ));
        }
        let value = self.parse_assigned_value()?;
        Ok(AttributeValue::with_parts(
            None,
            None,
            Some(value),
            BTreeMap::new(),
            Vec::new(),
            BTreeMap::new(),
            Vec::new(),
        ))
    }

    fn parse_attribute_object_members(
        &mut self,
    ) -> Result<(BTreeMap<String, AttributeValue>, Vec<String>), Diagnostic> {
        self.consume(TokenKind::LeftBrace, "Expected `{` in attribute object")?;
        let members = self.parse_attribute_members(
            TokenKind::RightBrace,
            "Expected object member delimiter",
            "Expected `=` after object member key",
            0,
        )?;
        self.consume(TokenKind::RightBrace, "Expected `}` after attribute object")?;
        Ok(members)
    }

    fn parse_delimited_values(
        &mut self,
        terminator: TokenKind,
        delimiter_message: &str,
    ) -> Result<Vec<Value>, Diagnostic> {
        let mut items = Vec::new();
        self.skip_newlines();
        while !(self.check(terminator) || self.trace.is_some() && self.is_at_end()) {
            let container = if terminator == TokenKind::RightBracket {
                TokenKind::LeftBracket
            } else {
                TokenKind::LeftAngle
            };
            items.push(self.parse_item(items.len(), container)?);
            self.consume_member_delimiter(terminator, delimiter_message)?;
        }
        Ok(items)
    }

    fn parse_delimited_bindings(
        &mut self,
        terminator: TokenKind,
        delimiter_message: &str,
    ) -> Result<Vec<Binding>, Diagnostic> {
        let mut bindings = Vec::new();
        self.skip_newlines();
        while !(self.check(terminator) || self.trace.is_some() && self.is_at_end()) {
            bindings.push(self.parse_binding(BindingPosition::Nested)?);
            self.consume_member_delimiter(terminator, delimiter_message)?;
        }
        Ok(bindings)
    }

    fn parse_attribute_members(
        &mut self,
        terminator: TokenKind,
        delimiter_message: &str,
        equals_message: &str,
        depth: usize,
    ) -> Result<(BTreeMap<String, AttributeValue>, Vec<String>), Diagnostic> {
        let mut members = BTreeMap::new();
        let mut member_order = Vec::new();
        self.skip_newlines();
        while !(self.check(terminator) || self.trace.is_some() && self.is_at_end()) {
            if let Some(trace) = &self.trace {
                trace.check_event(self.peek().span)?;
            }
            let parent_len = self.trace.as_ref().map_or(0, |t| t.path.len());
            if self.check(TokenKind::LeftAngle) {
                if let Some(trace) = &mut self.trace {
                    let token = self.tokens[self.current + 1..]
                        .iter()
                        .find(|t| t.kind != TokenKind::Newline)
                        .expect("EOF token");
                    let key = if token.kind == TokenKind::String {
                        decode_quoted_token(token)?
                    } else {
                        token.text.clone()
                    };
                    trace.enter(&key, token.span, depth > 0)?;
                }
                let node = self.parse_value_at_attribute_depth(depth + 1)?;
                let (key, key_span, entry) = node_attribute(node);
                if let Some(trace) = &mut self.trace {
                    trace.leave(parent_len, entry.span.expect("node span"));
                }
                if members.contains_key(&key) {
                    return Err(Diagnostic::new(
                        "DUPLICATE_KEY",
                        format!("Duplicate key: '{key}'"),
                    )
                    .at_path("$")
                    .with_span(key_span));
                }
                member_order.push(key.clone());
                members.insert(key, entry);
                self.consume_member_delimiter(terminator, delimiter_message)?;
                continue;
            }
            let key_span = self.peek().span;
            let entry_start = key_span.start;
            let (key, _) = self.parse_key(BindingPosition::Nested)?;
            if let Some(trace) = &mut self.trace {
                trace.enter(&key, key_span, depth > 0)?;
            }
            if depth > 0 && RESERVED_ATTRIBUTE_KEYS.contains(&key.as_str()) {
                return Err(reserved_attribute_key(&key, key_span));
            }
            self.skip_newlines();
            let structural_id = self.parse_optional_structural_identity()?;
            self.skip_newlines();
            let mut datatype = None;
            let mut nested_attrs = BTreeMap::new();
            let mut nested_attr_order = Vec::new();
            if self.check(TokenKind::At) {
                let (parsed_attrs, parsed_order) = self.parse_attribute_block(depth + 1)?;
                for nested_key in parsed_order {
                    if !nested_attrs.contains_key(&nested_key) {
                        nested_attr_order.push(nested_key.clone());
                    }
                }
                nested_attrs.extend(parsed_attrs);
                self.skip_newlines();
                if self.check(TokenKind::At) {
                    return Err(self.error_at_current(
                        "Only one attribute block is allowed before an attribute entry datatype",
                    ));
                }
            }
            self.skip_newlines();
            if self.match_kind(TokenKind::Colon) {
                self.skip_newlines();
                let parsed = self.parse_simple_datatype()?;
                datatype = Some(parsed);
            }
            self.skip_newlines();
            self.consume(TokenKind::Equals, equals_message)?;
            self.skip_newlines();
            if let Some(trace) = &mut self.trace {
                trace.literal(&self.tokens[self.current]);
            }
            let value = self.parse_attribute_value_shape()?;
            let entry_end = self.previous().span.end;
            if members.contains_key(&key) {
                return Err(
                    Diagnostic::new("DUPLICATE_KEY", format!("Duplicate key: '{key}'"))
                        .at_path("$")
                        .with_span(key_span),
                );
            }
            let mut entry = AttributeValue::with_parts(
                structural_id,
                datatype,
                value.value,
                nested_attrs,
                nested_attr_order,
                value.object_members,
                value.object_member_order,
            );
            entry.span = Some(Span {
                start: entry_start,
                end: entry_end,
            });
            if let Some(trace) = &mut self.trace {
                trace.leave(parent_len, entry.span.expect("attribute span"));
            }
            members.insert(key.clone(), entry);
            if !member_order.contains(&key) {
                member_order.push(key);
            }
            self.consume_member_delimiter(terminator, delimiter_message)?;
        }
        Ok((members, member_order))
    }

    fn consume_member_delimiter(
        &mut self,
        terminator: TokenKind,
        delimiter_message: &str,
    ) -> Result<(), Diagnostic> {
        let mut saw_newline = false;
        while self.match_kind(TokenKind::Newline) {
            saw_newline = true;
        }
        if self.match_kind(TokenKind::Comma) {
            let comma = self.previous();
            let previous_value = self
                .current
                .checked_sub(2)
                .and_then(|index| self.tokens.get(index));
            let next_token = self.tokens.get(self.current);
            if self.trace.is_none()
                && previous_value.is_some_and(|token| token.kind == TokenKind::SeparatorLiteral)
                && previous_value
                    .is_some_and(|token| token.span.end.offset == comma.span.start.offset)
                && next_token.is_some_and(|token| token.span.start.offset == comma.span.end.offset)
            {
                return Err(Diagnostic {
                    code: String::from("INVALID_SEPARATOR_CHAR"),
                    path: Some(String::from("$")),
                    span: Some(comma.span),
                    phase: None,
                    message: String::from("Invalid separator character `,`"),
                });
            }
            self.skip_newlines();
            return Ok(());
        }
        if self.check(terminator) {
            return Ok(());
        }
        if saw_newline {
            return Ok(());
        }
        Err(self.error_at_current(delimiter_message))
    }

    fn consume_separator(&mut self) -> Result<(), Diagnostic> {
        if self.is_at_end() {
            return Ok(());
        }
        if self.match_kind(TokenKind::Comma) {
            self.skip_newlines();
            return Ok(());
        }
        if self.peek().kind == TokenKind::Newline {
            self.skip_newlines();
            return Ok(());
        }
        Err(self.error_at_current("Expected binding delimiter"))
    }

    fn skip_newlines(&mut self) {
        while self.match_kind(TokenKind::Newline) {}
    }

    fn synchronize_to_next_binding(&mut self) -> bool {
        while !self.is_at_end() {
            let token = self.peek();
            if token.kind == TokenKind::LeftAngle
                && matches!(self.previous().kind, TokenKind::Newline | TokenKind::Comma)
            {
                return true;
            }
            let is_binding_key = is_bare_key_kind(token.kind)
                || (token.kind == TokenKind::String && token.quote != Some('`'));
            if is_binding_key {
                let next = self.peek_next();
                if matches!(
                    next.kind,
                    TokenKind::Equals | TokenKind::Colon | TokenKind::At
                ) {
                    return true;
                }
            }
            self.advance();
        }
        false
    }

    fn consume(&mut self, kind: TokenKind, message: &str) -> Result<&'a Token, Diagnostic> {
        if self.peek().kind == kind {
            Ok(self.advance())
        } else {
            Err(self.error_at_current(message))
        }
    }

    fn match_kind(&mut self, kind: TokenKind) -> bool {
        if self.peek().kind == kind {
            self.advance();
            true
        } else {
            false
        }
    }

    fn advance(&mut self) -> &'a Token {
        let token = &self.tokens[self.current];
        self.current += 1;
        token
    }

    fn previous(&self) -> &'a Token {
        &self.tokens[self.current.saturating_sub(1)]
    }

    fn previous_non_newline(&self) -> &'a Token {
        self.tokens[..self.current]
            .iter()
            .rev()
            .find(|token| token.kind != TokenKind::Newline)
            .unwrap_or_else(|| self.previous())
    }

    fn peek(&self) -> &'a Token {
        &self.tokens[self.current]
    }

    fn peek_next(&self) -> &'a Token {
        self.tokens
            .get(self.current + 1)
            .unwrap_or_else(|| self.tokens.last().expect("token stream has EOF"))
    }

    fn check(&self, kind: TokenKind) -> bool {
        self.peek().kind == kind
    }

    fn is_at_end(&self) -> bool {
        self.peek().kind == TokenKind::Eof
    }

    fn error_at_current(&self, message: &str) -> Diagnostic {
        Diagnostic {
            code: String::from("SYNTAX_ERROR"),
            path: Some(String::from("$")),
            span: Some(self.peek().span),
            phase: None,
            message: String::from(message),
        }
    }

    fn tokens_text(&self, start: usize, end: usize) -> String {
        self.tokens[start..end]
            .iter()
            .map(|token| token.text.as_str())
            .collect::<String>()
    }
}

// Reference members use ordinary quoted keys; backticks remain value syntax.
fn decode_reference_key_token(token: &Token) -> Result<String, Diagnostic> {
    if token.quote == Some('`') {
        return Err(Diagnostic::new(
            "SYNTAX_ERROR",
            "Backtick strings are not valid reference keys",
        )
        .at_path("$")
        .with_span(token.span));
    }
    decode_quoted_token(token)
}

fn decode_quoted_token(token: &Token) -> Result<String, Diagnostic> {
    if !token.text.starts_with('`') && token.text[1..token.text.len() - 1].contains(['\n', '\r']) {
        return Err(
            Diagnostic::new("UNTERMINATED_STRING", "Unterminated string")
                .at_path("$")
                .with_span(token.span),
        );
    }
    decode_quoted_text(&token.text, false).map_err(|message| {
        Diagnostic::new("INVALID_ESCAPE", message)
            .at_path("$")
            .with_span(token.span)
    })
}

fn is_reserved_null_sentinel(value: &str) -> bool {
    matches!(value, "none" | "notSet" | "notApplicable" | "tombstone")
}

fn is_ascii_whitespace_only(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|ch| matches!(ch, ' ' | '\t' | '\n' | '\r'))
}

fn render_quoted_string(value: &str) -> String {
    let mut output = String::from("\"");
    for ch in value.chars() {
        match ch {
            '"' => output.push_str("\\\""),
            '\\' => output.push_str("\\\\"),
            '\n' => output.push_str("\\n"),
            '\r' => output.push_str("\\r"),
            '\t' => output.push_str("\\t"),
            '\u{08}' => output.push_str("\\b"),
            '\u{0C}' => output.push_str("\\f"),
            ch if ch < ' ' => {
                use std::fmt::Write;
                write!(output, "\\u{:04x}", u32::from(ch)).expect("writing to String");
            }
            _ => output.push(ch),
        }
    }
    output.push('"');
    output
}

fn decode_quoted_text(text: &str, symbolic: bool) -> Result<String, &'static str> {
    decode_quoted_with_offset(text, symbolic, &mut 0)
}

fn decode_quoted_with_offset(
    text: &str,
    symbolic: bool,
    escape_start: &mut usize,
) -> Result<String, &'static str> {
    if text.len() < 2 {
        return Ok(String::from(text));
    }
    let inner = &text[1..text.len() - 1];
    let mut output = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            *escape_start = inner.len() - chars.as_str().len();
            let escaped = chars.next().ok_or("Invalid escape sequence")?;
            match escaped {
                '\\' => output.push('\\'),
                '"' => output.push('"'),
                '\'' => output.push('\''),
                '`' => output.push('`'),
                '|' if symbolic => output.push('|'),
                'n' => output.push('\n'),
                'r' => output.push('\r'),
                't' => output.push('\t'),
                'b' => output.push('\u{0008}'),
                'f' => output.push('\u{000C}'),
                'u' => {
                    let next = chars.next().ok_or("Invalid unicode escape")?;
                    if next == '{' {
                        let mut hex_digits = String::new();
                        loop {
                            let ch = chars.next().ok_or("Invalid unicode escape")?;
                            if ch == '}' {
                                break;
                            }
                            hex_digits.push(ch);
                        }
                        if !(1..=6).contains(&hex_digits.len())
                            || !hex_digits.chars().all(|digit| digit.is_ascii_hexdigit())
                        {
                            return Err("Invalid unicode escape");
                        }
                        let codepoint = u32::from_str_radix(&hex_digits, 16)
                            .map_err(|_| "Invalid unicode escape")?;
                        let decoded = char::from_u32(codepoint).ok_or("Invalid unicode escape")?;
                        output.push(decoded);
                    } else {
                        let mut hex_digits = String::with_capacity(4);
                        hex_digits.push(next);
                        for _ in 0..3 {
                            hex_digits.push(chars.next().ok_or("Invalid unicode escape")?);
                        }
                        if !hex_digits.chars().all(|digit| digit.is_ascii_hexdigit()) {
                            return Err("Invalid unicode escape");
                        }
                        let codepoint = u32::from_str_radix(&hex_digits, 16)
                            .map_err(|_| "Invalid unicode escape")?;
                        if (0xD800..=0xDBFF).contains(&codepoint) {
                            if chars.next() != Some('\\') || chars.next() != Some('u') {
                                return Err("Invalid unicode escape");
                            }
                            let mut low_hex_digits = String::with_capacity(4);
                            for _ in 0..4 {
                                low_hex_digits.push(chars.next().ok_or("Invalid unicode escape")?);
                            }
                            if !low_hex_digits
                                .chars()
                                .all(|digit| digit.is_ascii_hexdigit())
                            {
                                return Err("Invalid unicode escape");
                            }
                            let low_codepoint = u32::from_str_radix(&low_hex_digits, 16)
                                .map_err(|_| "Invalid unicode escape")?;
                            if !(0xDC00..=0xDFFF).contains(&low_codepoint) {
                                return Err("Invalid unicode escape");
                            }
                            let combined =
                                0x10000 + ((codepoint - 0xD800) << 10) + (low_codepoint - 0xDC00);
                            let decoded =
                                char::from_u32(combined).ok_or("Invalid unicode escape")?;
                            output.push(decoded);
                        } else if (0xDC00..=0xDFFF).contains(&codepoint) {
                            return Err("Invalid unicode escape");
                        } else {
                            let decoded =
                                char::from_u32(codepoint).ok_or("Invalid unicode escape")?;
                            output.push(decoded);
                        }
                    }
                }
                _ => return Err("Invalid escape sequence"),
            }
        } else {
            output.push(ch);
        }
    }
    Ok(output)
}

fn is_valid_number_literal(raw: &str) -> bool {
    if raw.is_empty() {
        return false;
    }

    let body = raw
        .strip_prefix('+')
        .or_else(|| raw.strip_prefix('-'))
        .unwrap_or(raw);
    if body.is_empty() {
        return false;
    }

    let (mantissa, exponent) = match body.split_once(['e', 'E']) {
        Some((mantissa, exponent)) => {
            if mantissa.is_empty() || exponent.is_empty() || exponent.contains(['e', 'E']) {
                return false;
            }
            (mantissa, Some(exponent))
        }
        None => (body, None),
    };

    if let Some(exponent) = exponent {
        let exponent_digits = exponent
            .strip_prefix('+')
            .or_else(|| exponent.strip_prefix('-'))
            .unwrap_or(exponent);
        if !is_valid_exponent_digits(exponent_digits) {
            return false;
        }
    }

    match mantissa.split_once('.') {
        Some((integer, fraction)) => {
            if fraction.is_empty() || fraction.contains('.') {
                return false;
            }
            if !integer.is_empty() && !is_valid_digit_group(integer) {
                return false;
            }
            if !is_valid_digit_group(fraction) {
                return false;
            }
            !has_invalid_leading_zero(integer)
        }
        None => is_valid_digit_group(mantissa) && !has_invalid_leading_zero(mantissa),
    }
}

fn is_valid_digit_group(raw: &str) -> bool {
    if raw.is_empty() {
        return false;
    }

    let mut chars = raw.chars().peekable();
    let mut saw_digit = false;
    while let Some(ch) = chars.next() {
        match ch {
            '0'..='9' => saw_digit = true,
            '_' => {
                if !saw_digit {
                    return false;
                }
                match chars.peek() {
                    Some('0'..='9') => {}
                    _ => return false,
                }
                saw_digit = false;
            }
            _ => return false,
        }
    }
    saw_digit
}

fn has_invalid_leading_zero(raw: &str) -> bool {
    raw.len() > 1 && raw.starts_with('0')
}

fn is_valid_exponent_digits(raw: &str) -> bool {
    is_valid_digit_group(raw)
}

#[cfg(test)]
mod tests {
    use std::borrow::Cow;

    use super::{
        IncrementalSofiaFrontend, ParserImplementation, ParserLimits, parse_document_from_tokens,
        parse_document_from_tokens_recovery_with_implementation,
        parse_document_from_tokens_with_implementation, parse_tokenized_document,
    };
    use crate::lexer::LexerSession;
    use crate::{CompileOptions, LexerOptions, TrimtickMetadata, Value};

    const TEST_LIMITS: ParserLimits = ParserLimits::new(256, 8, 8, 8, 32, 64);

    fn parse(input: &str) -> Result<Vec<crate::Binding>, crate::Diagnostic> {
        parse_document_from_tokens(input, 256, 1, 1, 1, 32, 64)
    }

    #[test]
    fn incremental_frontend_surfaces_completed_binding_prefixes() {
        let source = concat!(
            "aeon:mode = \"strict\"\n",
            "first = 1\n",
            "nested = { child = true }\n",
            "pending = \"final\"",
        );
        let mut frontend = IncrementalSofiaFrontend::new(&CompileOptions::default());
        let mut completed = Vec::new();
        for chunk in [
            "aeon:mode = \"strict\"\n",
            "first = 1\n",
            "nested = { child = true }\n",
            "pending = \"final\"",
        ] {
            completed.extend(
                frontend
                    .push_str(chunk)
                    .iter()
                    .map(|binding| binding.key.clone()),
            );
        }

        assert_eq!(completed, ["aeon:mode", "first", "nested"]);

        let finished = frontend.finish(source);
        assert!(!finished.retention_fallback);
        assert!(finished.parsed.errors.is_empty());
        assert_eq!(
            finished
                .parsed
                .bindings
                .iter()
                .map(|binding| binding.key.as_str())
                .collect::<Vec<_>>(),
            ["aeon:mode", "first", "nested", "pending"]
        );
    }

    fn parse_chunks(
        input: &str,
        split: usize,
        implementation: ParserImplementation,
    ) -> Result<Vec<crate::Binding>, crate::Diagnostic> {
        let mut lexer = LexerSession::new(LexerOptions {
            include_newlines: true,
            ..LexerOptions::default()
        });
        let mut tokens = Vec::new();
        let mut errors = Vec::new();
        for chunk in [&input[..split], &input[split..]] {
            let result = lexer.push(Cow::Owned(chunk.to_owned()));
            tokens.extend(result.tokens);
            errors.extend(result.errors);
        }
        let result = lexer.finish();
        tokens.extend(result.tokens);
        errors.extend(result.errors);
        assert!(errors.is_empty(), "incremental lexer errors: {errors:#?}");
        parse_tokenized_document(&tokens, TEST_LIMITS, implementation)
    }

    #[test]
    fn structural_reference_cursor_preserves_targets_and_diagnostics_at_each_split() {
        for path in [
            "$.a.b",
            "a[\"b\"]",
            "a.'b'",
            "a.`b`",
            "$.a /*gap*/ . b",
            "$.[\"é\"].@.[\"unit\"]",
            "$.a.@.unit.b",
            "$.a.@.unit.@.note",
            "$.a[0].b",
            "$.a.@",
            "$.a.@.@.unit",
            "$.a.[\"\"]",
            "$.a.[\"b\"",
            "$.a.@.[\"b\"",
            "$.a[0..1]",
            "$.a.*",
            "$.a.\\id\\",
        ] {
            for marker in ["~", "~>"] {
                let source = format!("copy={marker}{path}\nnext=7");
                let expected = parse_with(&source, ParserImplementation::Baseline);
                for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia]
                {
                    assert_eq!(parse_with(&source, implementation), expected, "{source}");
                    for split in (0..=source.len()).filter(|split| source.is_char_boundary(*split))
                    {
                        assert_eq!(
                            parse_chunks(&source, split, implementation),
                            expected,
                            "{source} split {split}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn reference_indexes_use_sansa_spelling_across_engines_and_chunks() {
        for raw in [
            "0",
            "1",
            "999999",
            "1000000",
            "+1",
            "-0",
            "01",
            "1_0",
            "1.5",
            "1e2",
            "0x10",
            "18446744073709551615",
            "18446744073709551616",
        ] {
            let accepted = crate::parse_sansa_address(&format!("$.items[{raw}]")).is_ok();
            for marker in ["~", "~>"] {
                for source in [
                    format!("copy={marker}items[{raw}]\nnext=2"),
                    format!("obj={{copy={marker}$.items[{raw}],next=2}}"),
                    format!("items=[{marker}items[{raw}],2]"),
                    format!("obj@{{copy={marker}items[{raw}]}}=1"),
                ] {
                    let expected = parse_with(&source, ParserImplementation::Baseline);
                    assert_eq!(expected.is_ok(), accepted, "{source}");
                    for engine in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
                        assert_eq!(parse_with(&source, engine), expected, "{source}");
                        for split in 0..=source.len() {
                            assert_eq!(
                                parse_chunks(&source, split, engine),
                                expected,
                                "{source} at {split}"
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn reference_index_missing_close_preserves_native_error_precedence() {
        for raw in [
            "0",
            "1",
            "999999",
            "1000000",
            "+1",
            "-0",
            "01",
            "1_0",
            "1.5",
            "1e2",
            "0x10",
            "18446744073709551615",
            "18446744073709551616",
        ] {
            // The lexer splits 0x10 into a numeric 0 and a following identifier.
            let message = if raw.parse::<usize>().is_ok() || raw == "0x10" {
                "Expected `]` after index segment"
            } else {
                "Invalid index segment"
            };
            for marker in ["~", "~>"] {
                let source = format!("copy={marker}items[{raw}\nnext=2");
                let expected = parse_with(&source, ParserImplementation::Baseline);
                assert_eq!(
                    expected
                        .as_ref()
                        .expect_err("expected regression rejection")
                        .message,
                    message,
                    "{source}"
                );
                for engine in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
                    assert_eq!(parse_with(&source, engine), expected, "{source}");
                    for split in 0..=source.len() {
                        assert_eq!(
                            parse_chunks(&source, split, engine),
                            expected,
                            "{source} at {split}"
                        );
                    }
                }
            }
        }
    }

    fn parse_with(
        input: &str,
        implementation: ParserImplementation,
    ) -> Result<Vec<crate::Binding>, crate::Diagnostic> {
        parse_document_from_tokens_with_implementation(input, TEST_LIMITS, implementation)
    }

    fn recover_with(
        input: &str,
        implementation: ParserImplementation,
    ) -> super::ParseRecoveryResult {
        parse_document_from_tokens_recovery_with_implementation(input, TEST_LIMITS, implementation)
    }

    fn assert_parser_parity(input: &str) {
        assert_eq!(
            parse_with(input, ParserImplementation::Sofia),
            parse_with(input, ParserImplementation::Baseline),
            "strict parser drift for input:\n{input}",
        );
        assert_eq!(
            recover_with(input, ParserImplementation::Sofia),
            recover_with(input, ParserImplementation::Baseline),
            "recovery parser drift for input:\n{input}",
        );
    }

    fn assert_parser_parity_with_limits(input: &str, limits: ParserLimits) {
        assert_eq!(
            parse_document_from_tokens_with_implementation(
                input,
                limits,
                ParserImplementation::Sofia,
            ),
            parse_document_from_tokens_with_implementation(
                input,
                limits,
                ParserImplementation::Baseline,
            ),
            "strict parser drift for input:\n{input}",
        );
        assert_eq!(
            parse_document_from_tokens_recovery_with_implementation(
                input,
                limits,
                ParserImplementation::Sofia,
            ),
            parse_document_from_tokens_recovery_with_implementation(
                input,
                limits,
                ParserImplementation::Baseline,
            ),
            "recovery parser drift for input:\n{input}",
        );
    }

    #[test]
    fn structured_header_depth_starts_at_each_field() {
        for (source, depth, accepted) in [
            ("aeon:header = { mode = \"transport\" }\nx = 0", 0, true),
            ("aeon:header = { meta = [1] }\nx = 0", 1, true),
            ("aeon:meta = [1]\nx = 0", 1, true),
            ("aeon:header = { meta = [1] }\nx = 0", 0, false),
            ("\"aeon:header\" = {}", 0, false),
            ("outer = { aeon:header = {} }", 1, false),
        ] {
            let limits = ParserLimits::new(depth, 8, 8, 8, 32, 64);
            assert_parser_parity_with_limits(source, limits);
            let result = parse_document_from_tokens_with_implementation(
                source,
                limits,
                ParserImplementation::Sofia,
            );
            if accepted {
                assert!(result.is_ok(), "{source}: {result:?}");
            } else {
                assert_eq!(
                    result
                        .expect_err("header exceeds the configured depth")
                        .code,
                    "NESTING_DEPTH_EXCEEDED",
                    "{source}"
                );
            }
        }
    }

    #[test]
    fn recovery_progresses_past_a_rejected_node() {
        let limits = ParserLimits::new(0, 8, 8, 8, 32, 64);
        for source in ["before=1\n<entry>\nafter=2", "before=1,<entry>,after=2"] {
            for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
                let recovered = parse_document_from_tokens_recovery_with_implementation(
                    source,
                    limits,
                    implementation,
                );
                assert_eq!(
                    recovered
                        .bindings
                        .iter()
                        .map(|binding| binding.key.as_str())
                        .collect::<Vec<_>>(),
                    ["before", "after"]
                );
                assert_eq!(recovered.errors.len(), 1);
                assert_eq!(recovered.errors[0].code, "NESTING_DEPTH_EXCEEDED");
            }
        }
    }

    #[test]
    fn recovery_keeps_rejected_nested_nodes_outside_the_root_scope() {
        let source = "before=1\n<outer(\n<inner>\n)>\nafter=2";
        let limits = ParserLimits::new(1, 8, 8, 8, 32, 64);
        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            let recovered = parse_document_from_tokens_recovery_with_implementation(
                source,
                limits,
                implementation,
            );
            assert_eq!(
                recovered
                    .bindings
                    .iter()
                    .map(|binding| binding.key.as_str())
                    .collect::<Vec<_>>(),
                ["before", "after"]
            );
            assert_eq!(recovered.errors.len(), 1);
            assert_eq!(recovered.errors[0].code, "NESTING_DEPTH_EXCEEDED");
        }
    }

    #[test]
    fn node_metadata_uses_the_reserved_keys_of_its_actual_scope() {
        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            let accepted = "host@{data={<constructor>, prototype=1}}=0";
            assert!(parse_with(accepted, implementation).is_ok());
            for denied in ["host@{<constructor>}=0", "host@{<node@{prototype=1}>}=0"] {
                let error = parse_with(denied, implementation).expect_err("reserved attribute key");
                assert!(error.message.starts_with("Reserved attribute key"));
            }
        }
    }

    #[test]
    fn parser_selector_preserves_native_resource_diagnostics() {
        let corpus = [
            (
                "nested = [[1]]\nlater = true",
                ParserLimits::new(1, 8, 8, 8, 32, 64),
            ),
            (
                "<root(<leaf>)>\nlater = true",
                ParserLimits::new(1, 8, 8, 8, 32, 64),
            ),
            (
                "root@{outer@{inner = 1} = 2} = 3\nlater = true",
                ParserLimits::new(256, 1, 8, 8, 32, 64),
            ),
            (
                "value:outer<inner<value>> = 1\nlater = true",
                ParserLimits::new(256, 8, 8, 0, 32, 64),
            ),
            (
                "value:outer<first, second> = 1\nlater = true",
                ParserLimits::new(256, 8, 8, 8, 1, 64),
            ),
            (
                "value:custom[\"first\", \"second\"] = 1\nlater = true",
                ParserLimits::new(256, 8, 1, 8, 32, 64),
            ),
            (
                "value:outer<first, second> = 1\nlater = true",
                ParserLimits::new(256, 8, 8, 8, 32, 2),
            ),
        ];

        for (input, limits) in corpus {
            assert_parser_parity_with_limits(input, limits);
        }
    }

    #[test]
    fn parser_selector_preserves_strict_and_recovery_results() {
        let corpus = [
            "",
            "name = \"Pat\"\nage = 49",
            "empty_list = []\nempty_tuple = ()\nempty_object = {}",
            "lines = [1\n2\n3,]\npair = (true, false,)",
            "record = { first = 1\nsecond = [2, 3], }",
            "nested = [1, (true, { name = \"Pat\" })]",
            r#"root\root\:list = [
  \child\:string = "value"
  :number = 1
  { "nested key"\nested\:object = {} }
]"#,
            r#"payload:custom<
  tuple<string, number>,
  3
>["x", 1_0] = 1"#,
            r#"payload\root\@{
  source\meta\:string = "user"
  policy@{inherited:boolean = true}:object = {
    enabled:boolean = true
    nested = { count:number = 2 }
  }
}:object = { value = 1 }
items = [@{note:string = "first"}:number = 1]"#,
            "items:list<string> = [\"one\", \"two\"]",
            "record:object = { nested@{flag = true}:string = \"value\" }",
            r#"aeon
:
header = { mode:string = "strict", encoding = "utf-8" }
aeon:profile = "core"
"aeon:mode" = "body"
aeon = "ordinary""#,
            "aeon:header = { mode = \"strict\" }\naeon:mode = \"strict\"\nvalue = 1",
            "aeon:true = 1\nlater = true",
            "@ nonsense\nlater = true",
            "broken hello\nlater = true",
            "first = 1 garbage\nlater = true",
            r#"positive = Infinity
negative = -Infinity
not_a_number = -NaN
reserved = !notSet
reason = !"postponed"
absolute = $.inventory:csv[","]
context = ?.name
trim = >`
    one
    two
  `"#,
            "bad = !missing\nlater = true",
            "bad = !\"none\"\nlater = true",
            "bad = >>`value`\nlater = true",
            "bad = > >`value`\nlater = true",
            r#"source = { "quoted.key" = [1, 2] }
clone = ~$.["source"].["quoted.key"][1]
pointer = ~>source.@.meta.["x.y"][0]
literal = ~true.off"#,
            "bad = ~$[\"source\"]\nlater = true",
            "bad = ~source.@.[\"\"\nlater = true",
            "bad = [1 2]\nlater = true",
            "bad = [1)\nlater = true",
            "bad = (1 2)\nlater = true",
            "bad = (1]\nlater = true",
            "bad = (1,,2)\nlater = true",
            "bad = { first = 1 second = 2 }\nlater = true",
            "bad = { first = 1 ]\nlater = true",
            "bad = [^0,0,0,1]\nlater = true",
            "<root(1 2)>\nlater = true",
            "<root(1]>\nlater = true",
            "<root(1)\nlater = true",
            "<>\nlater = true",
            "<\"\">\nlater = true",
            "<`root`>\nlater = true",
            "<root garbage>\nlater = true",
            "<root@{first=1}@{second=2}>\nlater = true",
            "bad = [@{first=1}@{second=2} = 3]\nlater = true",
            "bad = [:number 1]\nlater = true",
            "bad@{first=1}@{second=2} = 3\nlater = true",
            "bad@{first=1 first=2} = 3\nlater = true",
            "bad@{first=1, first=2} = 3\nlater = true",
            "bad@{__proto__=1} = 3\nlater = true",
            "bad@{first = { nested=1 other=2 }} = 3\nlater = true",
            "bad@{first = ^0,0,0,1} = 3\nlater = true",
            "bad:outer<> = 1\nlater = true",
            "bad:outer<first second> = 1\nlater = true",
            "bad:custom[] = 1\nlater = true",
            "bad:custom[\"first\" \"second\"] = 1\nlater = true",
            "bad:custom[\"first\"][\"second\"] = 1\nlater = true",
            "bad:radix<10> = 1\nlater = true",
            "bad:\"string\" = 1\nlater = true",
            r#"<"root tag"\root\@{class:string = "top"}:node<custom>(
  "text"
  \child\:string = "typed"
  <leaf>
)>"#,
            "<glyph:node>\nexplicit:<br()>",
            "<on(off, <true>)>",
            "<span\n@\n{class = \"line-4\"}\n(\"world\")\n>",
            "<root(child, :string = \"typed\")>",
            "<span(\"hello\")\nnext = true",
            "<tag:pair<int32,string>(\"x\")>",
            "<tag@{first=1}@{second=2}>",
            "broken = [1,,2]\nlater = true",
            "quoted = \"unterminated",
        ];

        for input in corpus {
            assert_parser_parity(input);
        }
    }

    #[test]
    fn parser_selector_preserves_utf8_offsets_scalar_columns_and_crlf() {
        let source = "\u{feff}\"café😀\" = \"nai\u{308}ve\"\r\n<\"タグ\"(\"🙂\")>";
        assert_parser_parity(source);

        let bindings = parse_with(source, ParserImplementation::Sofia).expect("Sofia parse");
        assert_eq!(bindings.len(), 2);
        assert_eq!(bindings[0].key, "café😀");
        assert_eq!(bindings[0].span.start.offset, '\u{feff}'.len_utf8());
        assert_eq!(bindings[0].span.start.line, 1);
        assert_eq!(bindings[0].span.start.column, 2);
        assert_eq!(
            bindings[0].span.end.offset,
            source.find("\r\n").expect("CRLF")
        );
        assert_eq!(bindings[0].span.end.line, 1);
        assert_eq!(bindings[0].span.end.column, 20);

        let second_offset = source.find('<').expect("second binding");
        assert_eq!(bindings[1].key, "タグ");
        assert_eq!(bindings[1].span.start.offset, second_offset);
        assert_eq!(bindings[1].span.start.line, 2);
        assert_eq!(bindings[1].span.start.column, 1);

        let preamble = concat!(
            "\u{feff}#!/usr/bin/env aeon\r\n",
            "//! format:aeon.test.v1\r\n",
            "\"café😀\" = true",
        );
        assert_parser_parity(preamble);
        let preamble_bindings =
            parse_with(preamble, ParserImplementation::Sofia).expect("Sofia preamble parse");
        assert_eq!(preamble_bindings.len(), 1);
        assert_eq!(
            preamble_bindings[0].span.start.offset,
            preamble.find("\"café😀\"").expect("binding after preamble"),
        );
        assert_eq!(preamble_bindings[0].span.start.line, 3);
        assert_eq!(preamble_bindings[0].span.start.column, 1);
    }

    #[test]
    fn parser_selector_preserves_unicode_diagnostic_spans_and_recovery_order() {
        let source = concat!(
            "\u{feff}\"café\u{301}😀\" = [1 2]\r\n",
            "\"次\" = true\r\n",
            "<\"タグ\"(1 2)>\r\n",
            "\"終\" = false",
        );
        assert_parser_parity(source);

        let strict_error =
            parse_with(source, ParserImplementation::Sofia).expect_err("strict Sofia failure");
        assert_eq!(strict_error.message, "Expected list delimiter");
        let strict_span = strict_error.span.expect("strict diagnostic span");
        assert_eq!(
            strict_span.start.offset,
            source.find("2]").expect("list error")
        );
        assert_eq!(strict_span.start.line, 1);
        assert_eq!(strict_span.start.column, 16);
        assert_eq!(strict_span.end.offset, strict_span.start.offset + 1);
        assert_eq!(strict_span.end.line, 1);
        assert_eq!(strict_span.end.column, 17);

        let recovered = recover_with(source, ParserImplementation::Sofia);
        assert_eq!(
            recovered
                .bindings
                .iter()
                .map(|binding| binding.key.as_str())
                .collect::<Vec<_>>(),
            vec!["次", "終"],
        );
        assert_eq!(recovered.errors.len(), 2);
        assert_eq!(recovered.errors[0], strict_error);
        assert_eq!(recovered.errors[1].message, "Expected node child delimiter");
        let node_span = recovered.errors[1]
            .span
            .expect("recovered node diagnostic span");
        assert_eq!(
            node_span.start.offset,
            source.rfind("2)>").expect("node child error"),
        );
        assert_eq!(node_span.start.line, 3);
        assert_eq!(node_span.start.column, 9);
        assert_eq!(node_span.end.offset, node_span.start.offset + 1);
        assert_eq!(node_span.end.line, 3);
        assert_eq!(node_span.end.column, 10);
    }

    #[test]
    #[ignore = "run with npm run test:sofia:differential"]
    fn parser_selector_matches_tagged_corpus() {
        use sha2::{Digest, Sha256};

        let repository_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .ancestors()
            .nth(4)
            .expect("AEON repository root");
        let generated_root = std::path::PathBuf::from(
            std::env::var_os("AEON_SOFIA_GENERATED_CORPUS")
                .expect("AEON_SOFIA_GENERATED_CORPUS must name generated fixtures"),
        );
        let manifest_path = repository_root.join("benchmarks/sofia/corpus.json");
        let manifest: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(&manifest_path).expect("read Sofia corpus manifest"),
        )
        .expect("parse Sofia corpus manifest");
        let cases = manifest["cases"].as_array().expect("manifest cases array");
        assert_eq!(cases.len(), 17, "incomplete frozen Sofia manifest");
        let limits = ParserLimits::new(256, 1, 1, 1, 32, 64);

        for case in cases {
            let id = case["id"].as_str().expect("case id");
            let expected_valid = match case["expected"].as_str().expect("case expectation") {
                "valid" => true,
                "invalid" => false,
                other => panic!("unsupported expectation for {id}: {other}"),
            };
            let source_descriptor = &case["source"];
            let source_path = match source_descriptor["kind"].as_str().expect("source kind") {
                "repository" => repository_root.join(
                    source_descriptor["path"]
                        .as_str()
                        .expect("repository source path"),
                ),
                "generated" => generated_root.join(
                    source_descriptor["fixture"]
                        .as_str()
                        .expect("generated fixture name"),
                ),
                other => panic!("unsupported source kind for {id}: {other}"),
            };
            let source =
                std::fs::read_to_string(&source_path).expect("read Sofia corpus source as UTF-8");
            let actual_hash = Sha256::digest(source.as_bytes())
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>();
            assert_eq!(
                actual_hash,
                case["sha256"].as_str().expect("case SHA-256"),
                "frozen corpus bytes drifted for case {id}",
            );

            // Apply only the two tagged-node migrations after verifying the frozen bytes.
            let source = match id {
                "ecosystem-site" => source.replacen("page:node = <page(", "<page:node(", 1),
                "wide-node-20000" => source.replacen("root:node = <row(", "<row:node(", 1),
                _ => source,
            };
            let baseline = parse_document_from_tokens_with_implementation(
                &source,
                limits,
                ParserImplementation::Baseline,
            );
            let sofia = parse_document_from_tokens_with_implementation(
                &source,
                limits,
                ParserImplementation::Sofia,
            );
            assert_eq!(sofia, baseline, "strict parser drift for corpus case {id}");
            assert_eq!(
                baseline.is_ok(),
                expected_valid,
                "manifest acceptance drift for corpus case {id}",
            );
            drop(sofia);
            drop(baseline);

            let baseline_recovery = parse_document_from_tokens_recovery_with_implementation(
                &source,
                limits,
                ParserImplementation::Baseline,
            );
            let sofia_recovery = parse_document_from_tokens_recovery_with_implementation(
                &source,
                limits,
                ParserImplementation::Sofia,
            );
            assert_eq!(
                sofia_recovery, baseline_recovery,
                "recovery parser drift for corpus case {id}",
            );
            drop(sofia_recovery);
            drop(baseline_recovery);

            let options = crate::CompileOptions::default();
            let baseline_compile = crate::compile_owned_with_implementation(
                source.clone(),
                options.clone(),
                ParserImplementation::Baseline,
            );
            let sofia_compile = crate::compile_owned_with_implementation(
                source.clone(),
                options,
                ParserImplementation::Sofia,
            );
            assert_eq!(
                sofia_compile, baseline_compile,
                "complete compile drift for corpus case {id}",
            );
            assert_eq!(
                baseline_compile.errors.is_empty(),
                expected_valid,
                "manifest compile acceptance drift for corpus case {id}",
            );

            println!("Sofia differential parity: {id} ({} bytes)", source.len());
        }

        println!(
            "Sofia full parser and compile differential passed: {} manifest cases",
            cases.len(),
        );
    }

    #[test]
    fn parses_simple_top_level_bindings_from_tokens() {
        let bindings = parse("name = \"Pat\"\nage = 49").expect("token parse");
        assert_eq!(bindings.len(), 2);
        assert_eq!(bindings[0].key, "name");
        assert!(matches!(bindings[0].value, Value::StringLiteral { .. }));
        assert_eq!(bindings[1].key, "age");
        assert!(matches!(bindings[1].value, Value::NumberLiteral { .. }));
    }

    #[test]
    fn parses_shorthand_header_key_from_tokens() {
        let bindings = parse("aeon:mode = \"strict\"").expect("token parse");
        assert_eq!(bindings[0].key, "aeon:mode");
    }

    #[test]
    fn parses_literal_words_as_keys_in_key_contexts() {
        let bindings = parse(
            r#"yes:string = "top"
copy:string = ~yes
true@{no:string = "attr"}:string = "named true"
<on(off)>
group:object = {
  false:boolean = true
  off:toggle = yes
}"#,
        )
        .expect("literal-word keys should parse");

        assert_eq!(bindings[0].key, "yes");
        assert_eq!(bindings[2].key, "true");
        assert!(bindings[2].attributes.contains_key("no"));
        match &bindings[3].value {
            Value::NodeLiteral { tag, .. } => assert_eq!(tag, "on"),
            _ => panic!("expected node literal"),
        }
        match &bindings[4].value {
            Value::ObjectNode { bindings } => {
                assert_eq!(bindings[0].key, "false");
                assert_eq!(bindings[1].key, "off");
            }
            _ => panic!("expected object node"),
        }
    }

    #[test]
    fn parses_literal_words_as_datatype_names() {
        let bindings = parse(
            "a:yes = yes\nb:no = no\nc:on = on\nd:off = off\ne:true = true\nf:false = false\ng:list<yes> = [yes]\n",
        )
        .expect("literal-word datatype names should parse");

        let datatypes = bindings
            .iter()
            .map(|binding| binding.datatype.as_deref())
            .collect::<Vec<_>>();
        assert_eq!(
            datatypes,
            vec![
                Some("yes"),
                Some("no"),
                Some("on"),
                Some("off"),
                Some("true"),
                Some("false"),
                Some("list<yes>"),
            ]
        );
    }

    #[test]
    fn rejects_malformed_bare_number_tokens() {
        let error = parse("a = 1-1\n").expect_err("expected invalid number");
        assert_eq!(error.code, "INVALID_NUMBER");
        assert_eq!(error.message, "Number literal `1-1` is not valid");
    }

    #[test]
    fn rejects_unsupported_complex_value_in_token_seam() {
        let bindings = parse("items = [1, 2]").expect("token parse");
        assert!(matches!(bindings[0].value, Value::ListNode { .. }));
    }

    #[test]
    fn parses_objects_tuples_and_references_from_tokens() {
        let bindings = parse("obj = { a = 1, pair = (2, 3) }\nref = ~obj.pair[1]\nptr = ~>$.obj.a")
            .expect("token parse");
        assert!(matches!(bindings[0].value, Value::ObjectNode { .. }));
        assert!(matches!(bindings[1].value, Value::CloneReference { .. }));
        assert!(matches!(bindings[2].value, Value::PointerReference { .. }));
    }

    #[test]
    fn parses_binding_attributes_from_tokens() {
        let bindings = parse("user@{ role = \"admin\"\n level = 5 } = 1").expect("token parse");
        assert!(bindings[0].attributes.contains_key("role"));
        assert!(bindings[0].attributes.contains_key("level"));
    }

    #[test]
    fn rejects_repeated_binding_attribute_blocks_from_tokens() {
        let error = parse("a@{unit:n=3}@{precision:n=2}:n = 3")
            .expect_err("repeated binding attributes should fail");
        assert_eq!(error.code, "SYNTAX_ERROR");
    }

    #[test]
    fn rejects_duplicate_attribute_keys_from_tokens() {
        let error = parse("a@{x=1, x=2} = 3").expect_err("duplicate attribute keys should fail");
        assert_eq!(error.code, "DUPLICATE_KEY");
    }

    #[test]
    fn rejects_repeated_attribute_heads_on_attribute_entries_from_tokens() {
        let error = parse_document_from_tokens("a@{x@{y=1}@{z=2}=3} = 4", 256, 8, 1, 1, 32, 64)
            .expect_err("repeated attribute entry heads should fail");
        assert_eq!(error.code, "SYNTAX_ERROR");
    }

    #[test]
    fn rejects_floating_object_attributes_from_tokens() {
        let error =
            parse("x = { @{meta=1} k = 2 }").expect_err("floating object attributes should fail");
        assert_eq!(error.code, "SYNTAX_ERROR");
    }

    #[test]
    fn parses_node_literals_from_tokens() {
        let bindings = parse("<div(\n  <span@{id = \"text\"}:node(\"hello\")>,\n  <br()>\n)>")
            .expect("token parse");
        assert!(matches!(bindings[0].value, Value::NodeLiteral { .. }));
    }

    #[test]
    fn rejects_repeated_node_head_attribute_blocks_from_tokens() {
        let error = parse("<span@{id = \"text\"}@{class = \"body\"}:node>")
            .expect_err("repeated node head attributes should fail");
        assert_eq!(error.code, "SYNTAX_ERROR");
    }

    #[test]
    fn parses_anonymous_typed_container_values_from_tokens() {
        let bindings = parse(
            "values:list = [:int32 = 3, :string = \"4\"]\npair:tuple = (:float64 = 10.5, :float64 = 2.0)\n<page(:string = \"hello\", <tag>, :int32 = 3)>",
        )
        .expect("token parse");
        match &bindings[0].value {
            Value::ListNode { items } => {
                assert!(matches!(items[0], Value::TypedValue { .. }));
                assert!(matches!(items[1], Value::TypedValue { .. }));
            }
            other => panic!("expected list literal, got {other:?}"),
        }
        match &bindings[1].value {
            Value::TupleLiteral { items } => {
                assert!(matches!(items[0], Value::TypedValue { .. }));
                assert!(matches!(items[1], Value::TypedValue { .. }));
            }
            other => panic!("expected tuple literal, got {other:?}"),
        }
        match &bindings[2].value {
            Value::NodeLiteral { children, .. } => {
                assert!(matches!(children[0], Value::TypedValue { .. }));
                assert!(matches!(children[2], Value::TypedValue { .. }));
            }
            other => panic!("expected node literal, got {other:?}"),
        }
    }

    #[test]
    fn parses_anonymous_attributed_container_values_from_tokens() {
        let bindings = parse(
            "values:list = [@{unit:string=\"cm\"} = 3, @{unit:string=\"cm\", precision:n=2}:n = 4]",
        )
        .expect("token parse");
        match &bindings[0].value {
            Value::ListNode { items } => {
                match &items[0] {
                    Value::TypedValue {
                        datatype,
                        attributes,
                        ..
                    } => {
                        assert!(datatype.is_none());
                        assert_eq!(attributes.len(), 1);
                        assert!(attributes.contains_key("unit"));
                    }
                    other => panic!("expected typed wrapper, got {other:?}"),
                }
                match &items[1] {
                    Value::TypedValue {
                        datatype,
                        attributes,
                        ..
                    } => {
                        assert_eq!(datatype.as_deref(), Some("n"));
                        assert_eq!(attributes.len(), 2);
                        assert!(attributes.contains_key("unit"));
                        assert!(attributes.contains_key("precision"));
                    }
                    other => panic!("expected typed wrapper, got {other:?}"),
                }
            }
            other => panic!("expected list literal, got {other:?}"),
        }
    }

    #[test]
    fn reserved_indexed_metadata_reports_the_key_token() {
        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            for key in ["@items", "@sourceItems"] {
                let ordinary = format!(r#""{key}"=1"#);
                assert!(parse_with(&ordinary, implementation).is_ok());
                for source in [
                    format!(r#"x@{{"{key}"=0}}=1"#),
                    format!(r#"x@{{<"{key}":node>}}=1"#),
                ] {
                    let err =
                        parse_with(&source, implementation).expect_err("reserved attribute key");
                    let span = err.span.expect("key span");
                    assert_eq!(
                        &source[span.start.offset..span.end.offset],
                        format!(r#""{key}""#)
                    );
                }
            }
        }
    }

    #[test]
    fn rejects_reserved_attribute_keys_from_tokens() {
        for source in [
            "a@{\"@items\":n=0}:list = [1]",
            "a@{\"@sourceItems\":n=0}:list = [1]",
            "a:list = [@{\"@sourceItems\":n=0}:n = 4]",
            "a:list = [@{\"@items\":n=0}:n = 4]",
            "a@{\"@\":n=0} = 1",
            "a@{\"__proto__\":n=0} = 1",
            "a@{\"constructor\":n=0} = 1",
            "a@{\"prototype\":n=0} = 1",
        ] {
            let error = parse(source).expect_err("reserved attribute key should fail");
            assert_eq!(error.code, "SYNTAX_ERROR", "{source}");
            assert!(
                error.message.contains("Reserved attribute key"),
                "{source}: {}",
                error.message
            );
        }
    }

    #[test]
    fn rejects_malformed_anonymous_typed_values_from_tokens() {
        for source in [
            ":n = 3",
            "a:n = :n = 3",
            "a:list = [:n = :n = 3]",
            "<tag(:n = :n = 3)>",
            "a:object = { :n = 3 }",
            "a:list[ :n = :n = 3 ]",
            "a:list[ n = 3 ]",
            "a:list[ : = 3 ]",
            "a:list[ = 3 ]",
            "a:list = [@{unit:n=3}@{a:n=2}:n = 3]",
        ] {
            let error = parse(source).expect_err("expected syntax error");
            assert_eq!(error.code, "SYNTAX_ERROR", "{source}");
        }
    }

    #[test]
    fn rejects_node_literals_without_trailing_right_angle_after_children() {
        let err = parse("<span(\"hello\")\n").expect_err("missing closing angle should fail");
        assert_eq!(err.code, "SYNTAX_ERROR");
    }

    #[test]
    fn parses_empty_node_shorthand_after_node_head_datatype() {
        let bindings = parse("<glyph:node>\n").expect("token parse");
        match &bindings[0].value {
            Value::NodeLiteral {
                tag,
                datatype,
                children,
                ..
            } => {
                assert_eq!(tag, "glyph");
                assert_eq!(datatype.as_deref(), Some("node"));
                assert!(children.is_empty());
            }
            other => panic!("expected node literal, got {other:?}"),
        }
    }

    #[test]
    fn parses_empty_node_shorthand_after_node_head_attributes_and_datatype() {
        let bindings = parse("<glyph@{id=\"x\"}:node>\n").expect("token parse");
        match &bindings[0].value {
            Value::NodeLiteral {
                tag,
                datatype,
                children,
                attributes,
                ..
            } => {
                assert_eq!(tag, "glyph");
                assert_eq!(datatype.as_deref(), Some("node"));
                assert!(children.is_empty());
                assert_eq!(attributes.len(), 1);
            }
            other => panic!("expected node literal, got {other:?}"),
        }
    }

    #[test]
    fn parses_parameterized_node_head_datatypes() {
        let bindings = parse("<title:node<string>(\"Hello\")>\n").expect("token parse");
        match &bindings[0].value {
            Value::NodeLiteral { datatype, .. } => {
                assert_eq!(datatype.as_deref(), Some("node<string>"));
            }
            other => panic!("expected node literal, got {other:?}"),
        }
    }

    #[test]
    fn preserves_generics_and_clarifiers_in_binding_and_node_head_datatypes() {
        let bindings = parse(r#"<tag:pair<int32,string>["x"]("x")>"#).expect("token parse");
        assert_eq!(bindings[0].datatype, None);
        let Value::NodeLiteral { datatype, .. } = &bindings[0].value else {
            panic!("expected node literal");
        };
        assert_eq!(datatype.as_deref(), Some(r#"pair<int32,string>["x"]"#));
    }

    #[test]
    fn parses_multiline_clarifiers_and_generic_boundaries_from_tokens() {
        let bindings =
            parse("size:sep\n[\n\"x\"\n]\n= ^300x250\nitems:list\n<\nn\n>\n=\n[\n2,\n3\n]\n")
                .expect("token parse");
        assert_eq!(bindings.len(), 2);
        assert_eq!(bindings[0].datatype.as_deref(), Some("sep[\"x\"]"));
        assert_eq!(bindings[1].datatype.as_deref(), Some("list<n>"));
        assert!(matches!(bindings[1].value, Value::ListNode { .. }));
    }

    #[test]
    fn incremental_datatypes_match_both_parsers_at_every_scalar_split() {
        let source = r#"payload:custom<
  tuple<string, number>,
  domain[3]
>["x", 1_0] = 1
items:list<string> = ["one", "two"]"#;
        let mut splits = source
            .char_indices()
            .map(|(index, _)| index)
            .collect::<Vec<_>>();
        splits.push(source.len());

        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            let expected = parse_with(source, implementation).expect("one-shot datatype parse");
            for &split in &splits {
                let actual = parse_chunks(source, split, implementation)
                    .unwrap_or_else(|error| panic!("split {split} failed: {error:#?}"));
                assert_eq!(actual, expected, "datatype split at byte {split}");
            }
            assert_eq!(
                expected[0].datatype.as_deref(),
                Some(r#"custom<tuple<string,number>,domain[3]>["x",10]"#)
            );
            assert_eq!(expected[1].datatype.as_deref(), Some("list<string>"));
        }
    }

    #[test]
    fn quoted_clarifier_whitespace_is_payload_at_every_scalar_split() {
        let source = "v:custom\n[\"in review\"] = |yes|\na@{m:custom['a b'] = 1} = 0\nb = [:custom[\"a,b\"] = 2]";
        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            let expected = parse_with(source, implementation).expect("quoted clarifier payload");
            assert_eq!(
                expected[0].datatype.as_deref(),
                Some("custom[\"in review\"]")
            );
            assert_eq!(
                expected[1].attributes["m"].datatype.as_deref(),
                Some("custom['a b']")
            );
            let Value::ListNode { items } = &expected[2].value else {
                panic!("list");
            };
            let Value::TypedValue { datatype, .. } = &items[0] else {
                panic!("anonymous head");
            };
            assert_eq!(datatype.as_deref(), Some("custom[\"a,b\"]"));
            for split in source
                .char_indices()
                .map(|(offset, _)| offset)
                .chain(std::iter::once(source.len()))
            {
                assert_eq!(
                    parse_chunks(source, split, implementation)
                        .expect("incremental quoted datatype"),
                    expected,
                    "split {split}"
                );
            }
        }
    }

    #[test]
    fn malformed_incremental_datatypes_match_one_shot_errors() {
        for source in [
            "value:custom[] = 1",
            "value:outer<inner = 1",
            "value:custom<1.00>[1.00] = 0",
            "value:custom<child<1>> = 0",
            "<tag:node<1.00>>",
        ] {
            let mut splits = source
                .char_indices()
                .map(|(index, _)| index)
                .collect::<Vec<_>>();
            splits.push(source.len());

            for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
                let expected =
                    parse_with(source, implementation).expect_err("datatype must be malformed");
                for &split in &splits {
                    let actual = parse_chunks(source, split, implementation)
                        .expect_err("incremental datatype must remain malformed");
                    assert_eq!(actual, expected, "datatype split at byte {split}");
                }
            }
        }
    }

    #[test]
    fn incremental_references_sansa_and_structural_identities_match_both_parsers() {
        let source = r#"root\root-id\:object = { "root.key" = [1, 2] }
clone = ~$.["root.key"][1].member
pointer = ~>root.@.meta.["x.y"][0]
literal = ~true.off
absolute = $.inventory:string[",","."]
context = ?.name"#;
        let mut splits = source
            .char_indices()
            .map(|(index, _)| index)
            .collect::<Vec<_>>();
        splits.push(source.len());

        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            let expected =
                parse_with(source, implementation).expect("one-shot reference and SANSA parse");
            for &split in &splits {
                let actual = parse_chunks(source, split, implementation)
                    .unwrap_or_else(|error| panic!("split {split} failed: {error:#?}"));
                assert_eq!(actual, expected, "reference/SANSA split at byte {split}");
            }

            assert_eq!(expected[0].structural_id.as_deref(), Some("root-id"));
            assert!(matches!(expected[1].value, Value::CloneReference { .. }));
            assert!(matches!(expected[2].value, Value::PointerReference { .. }));
            assert!(matches!(expected[3].value, Value::CloneReference { .. }));
            let Value::SansaAddressLiteral { raw, canonical, .. } = &expected[4].value else {
                panic!("expected absolute SANSA address");
            };
            assert_eq!(raw, r#"$.inventory:string[",","."]"#);
            assert_eq!(canonical, raw);
            assert!(matches!(
                expected[5].value,
                Value::SansaAddressLiteral { .. }
            ));
        }
    }

    #[test]
    fn malformed_incremental_references_and_sansa_match_one_shot_errors() {
        for source in [
            "bad = $.inventory:csv[,]\nlater = true",
            "bad = ~$[\"source\"]\nlater = true",
            "bad = ~source.@.[\"\"\nlater = true",
        ] {
            let mut splits = source
                .char_indices()
                .map(|(index, _)| index)
                .collect::<Vec<_>>();
            splits.push(source.len());

            for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
                let expected =
                    parse_with(source, implementation).expect_err("source must be malformed");
                for &split in &splits {
                    let actual = parse_chunks(source, split, implementation)
                        .expect_err("incremental source must remain malformed");
                    assert_eq!(
                        actual, expected,
                        "malformed reference/SANSA split at byte {split}"
                    );
                }
            }
        }
    }

    #[test]
    fn incremental_preambles_and_line_endings_match_both_parsers() {
        let source = concat!(
            "\u{feff}#!/usr/bin/env aeon\r\n",
            "//! format:aeon.test.v1\r\n",
            "\"café😀\" = true\r\n",
            "second = [1, 2]\n",
            "third = ?.name\r",
            "pointer = ~>$.second[0]",
        );
        let mut splits = source
            .char_indices()
            .map(|(index, _)| index)
            .collect::<Vec<_>>();
        splits.push(source.len());

        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            let expected =
                parse_with(source, implementation).expect("one-shot preamble and newline parse");
            for &split in &splits {
                let actual = parse_chunks(source, split, implementation)
                    .unwrap_or_else(|error| panic!("split {split} failed: {error:#?}"));
                assert_eq!(actual, expected, "preamble split at byte {split}");
            }

            assert_eq!(expected.len(), 4);
            assert_eq!(expected[0].key, "café😀");
            assert_eq!(
                expected[0].span.start.offset,
                source.find("\"café😀\"").expect("first binding")
            );
            assert_eq!(expected[0].span.start.line, 3);
            assert_eq!(expected[0].span.start.column, 1);
            assert!(matches!(expected[3].value, Value::PointerReference { .. }));
        }
    }

    #[test]
    fn malformed_incremental_preambles_match_one_shot_errors() {
        for source in [
            concat!(
                "\u{feff}#!/usr/bin/env aeon\r\n",
                "//! format:aeon.test.v1\r\n",
                "bad = [1 2]\r\nlater = true",
            ),
            "value:number = 1\r\n#!/usr/bin/env aeon\r\n",
        ] {
            let mut splits = source
                .char_indices()
                .map(|(index, _)| index)
                .collect::<Vec<_>>();
            splits.push(source.len());

            for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
                let expected =
                    parse_with(source, implementation).expect_err("source must be malformed");
                for &split in &splits {
                    let actual = parse_chunks(source, split, implementation)
                        .expect_err("incremental source must remain malformed");
                    assert_eq!(actual, expected, "malformed preamble split at byte {split}");
                }
            }
        }
    }

    #[test]
    fn parses_escaped_backticks_from_tokens() {
        let bindings = parse("value = `\\``\nquoted = \"a\\\"b\"\n").expect("token parse");
        assert_eq!(
            bindings[0].value,
            Value::StringLiteral {
                value: String::from("`"),
                raw: String::from("\\`"),
                delimiter: '`',
                trimticks: None,
            }
        );
        assert_eq!(
            bindings[1].value,
            Value::StringLiteral {
                value: String::from("a\"b"),
                raw: String::from("a\\\"b"),
                delimiter: '"',
                trimticks: None,
            }
        );
    }

    #[test]
    fn decodes_standard_and_unicode_quoted_escapes() {
        let bindings = parse(
            "\"a\\n\" = 1\nvalue = \"x\\u0041\"\nemoji = \"\\uD83D\\uDE00\"\n<\"a\\u{41}\">\n",
        )
        .expect("token parse");
        assert_eq!(bindings[0].key, "a\n");
        assert_eq!(
            bindings[1].value,
            Value::StringLiteral {
                value: String::from("xA"),
                raw: String::from("x\\u0041"),
                delimiter: '"',
                trimticks: None,
            }
        );
        assert_eq!(
            bindings[2].value,
            Value::StringLiteral {
                value: String::from("😀"),
                raw: String::from("\\uD83D\\uDE00"),
                delimiter: '"',
                trimticks: None,
            }
        );
        match &bindings[3].value {
            Value::NodeLiteral { tag, .. } => assert_eq!(tag, "aA"),
            other => panic!("expected node literal, got {other:?}"),
        }
    }

    #[test]
    fn rejects_invalid_quoted_escapes() {
        for (source, message) in [
            ("value = \"x\\q\"\n", "Invalid escape sequence"),
            ("value = \"x\\u{110000}\"\n", "Invalid unicode escape"),
            ("<\"a\\q\">\n", "Invalid escape sequence"),
        ] {
            let error = parse(source).expect_err("expected syntax error");
            assert_eq!(error.code, "INVALID_ESCAPE");
            assert_eq!(error.message, message);
        }
    }

    #[test]
    fn rejects_literal_newlines_inside_quoted_strings() {
        for source in ["value = \"line1\nline2\"\n", "value = 'line1\nline2'\n"] {
            let error = parse(source).expect_err("expected unterminated string");
            assert_eq!(error.code, "UNTERMINATED_STRING", "{source}");
            assert_eq!(error.message, "Unterminated string", "{source}");
        }
    }

    #[test]
    fn parses_trimticks_from_tokens() {
        let bindings = parse("note:trimtick = >`\n  one\n  two\n`\n").expect("token parse");
        assert_eq!(
            bindings[0].value,
            Value::StringLiteral {
                value: String::from("one\ntwo"),
                raw: String::from("\n  one\n  two\n"),
                delimiter: '`',
                trimticks: Some(TrimtickMetadata {
                    raw_value: String::from("\n  one\n  two\n"),
                }),
            }
        );
    }

    #[test]
    fn incremental_trimticks_preserve_metadata_at_every_scalar_split() {
        let source = "note1:trimtick = >`\n  one\n  two\n`\nnote2:trimtick = >`\n\t\talpha\n\t\t\tbeta 🌊\n`\n";
        let mut splits = source
            .char_indices()
            .map(|(index, _)| index)
            .collect::<Vec<_>>();
        splits.push(source.len());

        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            let expected = parse_with(source, implementation).expect("one-shot trimticks parse");
            for &split in &splits {
                let actual = parse_chunks(source, split, implementation)
                    .unwrap_or_else(|error| panic!("split {split} failed: {error:#?}"));
                assert_eq!(actual, expected, "trimtick split at byte {split}");
            }

            let Value::StringLiteral {
                raw,
                delimiter,
                trimticks: Some(metadata),
                ..
            } = &expected[1].value
            else {
                panic!("expected trimtick metadata");
            };
            assert_eq!(*delimiter, '`');
            assert_eq!(metadata.raw_value, *raw);
            assert!(raw.contains("beta 🌊"));
        }
    }

    #[test]
    fn repeated_incremental_trimtick_marker_matches_one_shot_error() {
        let source = "bad:trimtick = >>`value`\n";
        let mut splits = source
            .char_indices()
            .map(|(index, _)| index)
            .collect::<Vec<_>>();
        splits.push(source.len());

        for implementation in [ParserImplementation::Baseline, ParserImplementation::Sofia] {
            let expected = parse_with(source, implementation).expect_err("marker is repeated");
            for &split in &splits {
                let actual = parse_chunks(source, split, implementation)
                    .expect_err("incremental marker must remain invalid");
                assert_eq!(actual, expected, "trimtick split at byte {split}");
            }
        }
    }

    #[test]
    fn parses_multiline_node_attributes_from_tokens() {
        let bindings =
            parse("<span\n  @\n  {class = \"line-4\"}\n  (\"world\")\n>\n").expect("token parse");
        assert!(matches!(bindings[0].value, Value::NodeLiteral { .. }));
    }

    #[test]
    fn parses_multiline_binding_layout_from_tokens() {
        let bindings = parse("name\n:\nstring =\n\"playground\"\n").expect("token parse");
        assert_eq!(bindings.len(), 1);
        assert_eq!(bindings[0].datatype.as_deref(), Some("string"));
        assert!(matches!(bindings[0].value, Value::StringLiteral { .. }));
    }

    #[test]
    fn parses_empty_quoted_reference_segments() {
        for source in [
            "a = { \"\" = 1 }\nv = ~a.[\"\"]\n",
            "a = 1\nv = ~a.@.[\"\"]\n",
            "a = 1\nv = ~a[\"\"]\n",
        ] {
            assert!(parse(source).is_ok(), "{source}");
        }
    }

    #[test]
    fn reports_missing_equals_after_key_with_key_name() {
        let error = parse("a hello\n").expect_err("expected syntax error");
        assert_eq!(error.code, "SYNTAX_ERROR");
        assert_eq!(error.message, "Expected '=' after key 'a'");
        let span = error.span.expect("span");
        assert_eq!(span.start.line, 1);
        assert_eq!(span.start.column, 3);
        assert_eq!(span.end.line, 1);
        assert_eq!(span.end.column, 8);
    }

    #[test]
    fn reports_unexpected_identifier_token_in_value_position() {
        let error = parse("a = hello\n").expect_err("expected syntax error");
        assert_eq!(error.code, "SYNTAX_ERROR");
        assert_eq!(error.message, "Unexpected token 'hello'");
        let span = error.span.expect("span");
        assert_eq!(span.start.line, 1);
        assert_eq!(span.start.column, 5);
        assert_eq!(span.end.line, 1);
        assert_eq!(span.end.column, 10);
    }

    #[test]
    fn parses_extremely_multiline_binding_attributes_from_tokens() {
        let bindings = parse("a\n@ \n{\nn\n:\nn \n=\n1\n}\n:\nn \n= \n2\n").expect("token parse");
        assert_eq!(bindings.len(), 1);
        assert_eq!(bindings[0].key, "a");
        assert_eq!(bindings[0].datatype.as_deref(), Some("n"));
        assert!(bindings[0].attributes.contains_key("n"));
        assert!(matches!(bindings[0].value, Value::NumberLiteral { .. }));
    }

    #[test]
    fn parses_root_quoted_member_reference_after_dollar_dot() {
        let bindings = parse("\"a.b\" = 1\nv = ~$. [\"a.b\"]\n").expect("token parse");
        assert!(matches!(bindings[1].value, Value::CloneReference { .. }));
    }

    #[test]
    fn rejects_root_bracket_reference_without_dot_after_dollar() {
        let error = parse("a = 1\nv = ~$[\"a\"]\n").expect_err("expected syntax error");
        assert_eq!(error.code, "SYNTAX_ERROR");
        assert_eq!(error.message, "Expected `.` after `$`");
    }

    #[test]
    fn rejects_deep_valid_nesting_with_structured_diagnostic() {
        let source = format!("v = {}0{}", "[".repeat(300), "]".repeat(300));
        let error = parse_document_from_tokens(&source, 256, 1, 1, 1, 32, 64)
            .expect_err("expected nesting error");
        assert_eq!(error.code, "NESTING_DEPTH_EXCEEDED");
        assert!(error.message.contains("max_value_nesting_depth 256"));
    }

    #[test]
    fn honors_configured_generic_depth_limit() {
        let source = "v:tuple<tuple<number>> = ((1))\n";
        let bindings = parse_document_from_tokens(source, 256, 1, 1, 2, 32, 64)
            .expect("expected generic depth pass");
        assert_eq!(
            bindings[0].datatype.as_deref(),
            Some("tuple<tuple<number>>")
        );
    }

    #[test]
    fn reports_generic_depth_without_off_by_one_message() {
        let source = "v:tuple<tuple<tuple<number>>> = (((1)))\n";
        let error = parse_document_from_tokens(source, 256, 1, 1, 2, 32, 64)
            .expect_err("expected depth error");
        assert_eq!(error.code, "GENERIC_DEPTH_EXCEEDED");
        assert_eq!(error.message, "Generic depth 3 exceeds max_generic_depth 2");
    }

    #[test]
    fn rejects_trailing_garbage_when_no_later_binding_exists() {
        let error = parse("coords:sep[\"|\"] = ^1,2,3\n").expect_err("expected syntax error");
        assert_eq!(error.code, "SYNTAX_ERROR");
        assert_eq!(error.message, "Expected key");
    }

    #[test]
    fn rejects_late_shebang_when_no_later_binding_exists() {
        let error =
            parse("value:number = 1\n#!/usr/bin/env aeon\n").expect_err("expected syntax error");
        assert_eq!(error.code, "SYNTAX_ERROR");
        assert_eq!(error.message, "Expected key");
    }

    #[test]
    fn parses_empty_quoted_keys_in_binding_positions() {
        let bindings = parse("\"\" = 1\n").expect("empty property key");
        assert_eq!(bindings[0].key, "");
    }

    #[test]
    fn rejects_nested_attribute_heads_at_default_depth() {
        let error = parse("a@{b@{c=3}=2} = 1\n").expect_err("expected attribute depth error");
        assert_eq!(error.code, "ATTRIBUTE_DEPTH_EXCEEDED");
    }
}
