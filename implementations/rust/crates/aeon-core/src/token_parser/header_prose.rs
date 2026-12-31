//! The revised document root is a distinct production. All inner bindings,
//! containers, attribute entries, literals and references use TokenParser.
use super::*;
use crate::header_prose::SourceLocation;
use crate::pathing::{HEADER_ROOT, render_member_segment};
use crate::resource_limits::{check_key, exhausted};

pub(super) struct Trace<'a> {
    options: &'a CompileOptions,
    depth: usize,
    pub(super) path: String,
    non_lf: std::cell::Cell<Option<Span>>,
    pub(super) locations: BTreeMap<String, SourceLocation>,
}

impl Trace<'_> {
    // Budget failure identifies the cursor before the next occurrence.
    // Its key, selector and literal are outside the admitted prefix.
    pub(super) fn check_event(&self, span: Span) -> Result<(), Diagnostic> {
        if let Some(max) = self.options.max_events
            && self.locations.len() >= max
        {
            let start = span.start;
            let mut error = crate::event_count_exceeded_error(self.locations.len() + 1, max);
            error.path = None;
            return Err(error.with_span(Span { start, end: start }));
        }
        if self.depth >= self.options.max_path_depth {
            let start = span.start;
            let mut error = exhausted(
                "max_path_depth",
                self.depth + 1,
                self.options.max_path_depth,
                Span { start, end: start },
            );
            error.path = None;
            return Err(error);
        }
        Ok(())
    }

    pub(super) fn check_key(&self, key: &str, span: Span) -> Result<(), Diagnostic> {
        if let Some(mut error) = check_key(key, self.options, span) {
            error.path = None;
            return Err(error);
        }
        Ok(())
    }

    pub(super) fn enter(
        &mut self,
        key: &str,
        key_span: Span,
        attribute: bool,
    ) -> Result<(), Diagnostic> {
        self.check_key(key, key_span)?;
        let member = render_member_segment(key);
        let prefix = if attribute { ".@" } else { "" };
        self.admit(prefix, &member, key_span)?;
        if self.locations.contains_key(&self.path) {
            return Err(
                Diagnostic::new("DUPLICATE_KEY", format!("Duplicate member {key}"))
                    .at_path(&self.path)
                    .with_span(key_span),
            );
        }
        self.locations.insert(
            self.path.clone(),
            SourceLocation {
                key: Some(key_span),
                ..Default::default()
            },
        );
        Ok(())
    }
    pub(super) fn item(
        &mut self,
        index: usize,
        container: TokenKind,
        span: Span,
    ) -> Result<(), Diagnostic> {
        self.check_event(span)?;
        let bound = match container {
            TokenKind::LeftBracket => Some(("max_list_items", self.options.max_list_items)),
            TokenKind::LeftParen => Some(("max_tuple_items", self.options.max_tuple_items)),
            _ => None,
        };
        if let Some((counter, limit)) = bound
            && index >= limit
        {
            let start = span.start;
            let mut error = exhausted(counter, index + 1, limit, Span { start, end: start });
            error.path = None;
            return Err(error);
        }
        let start = span.start;
        self.admit("", &format!("[{index}]"), Span { start, end: start })?;
        self.locations
            .insert(self.path.clone(), SourceLocation::default());
        Ok(())
    }

    // Reserve one native AES occurrence before parsing its annotations or
    // descendants. An attribute selector is a single address step.
    fn admit(&mut self, prefix: &str, segment: &str, span: Span) -> Result<(), Diagnostic> {
        let limit = self.options.max_path_characters;
        // UTF-8 bytes give a cheap upper bound. Count scalars when necessary,
        // before constructing a path that might exceed the limit.
        if self.path.len() + prefix.len() + segment.len() > limit {
            let length = self.path.chars().count() + prefix.len() + segment.chars().count();
            if length > limit {
                let mut error = exhausted("max_path_characters", length, limit, span);
                error.path = None;
                return Err(error);
            }
        }
        self.path.push_str(prefix);
        self.path.push_str(segment);
        self.depth += 1;
        Ok(())
    }

    pub(super) fn check_number(&self, raw: &str, span: Span) -> Result<(), Diagnostic> {
        // Valid numeric spellings are ASCII, including separators and exponent signs.
        let limit = self.options.max_numeric_literal_characters;
        if raw.len() > limit {
            let mut error = exhausted("max_numeric_literal_characters", raw.len(), limit, span);
            error.path = None;
            return Err(error);
        }
        Ok(())
    }

    // The decoded text determines the budget. Retain the entire authored literal.
    pub(super) fn check_string(
        &self,
        text: &str,
        span: Span,
        is_string: bool,
    ) -> Result<(), Diagnostic> {
        if is_string && self.non_lf.get().is_none() && text.contains('\r') {
            self.non_lf.set(Some(span));
        }
        let limit = self.options.max_string_codepoints;
        if text.len() > limit {
            let observed = text.chars().count();
            if observed > limit {
                let mut error = exhausted("max_string_codepoints", observed, limit, span);
                error.path = None;
                return Err(error);
            }
        }
        Ok(())
    }

    pub(super) fn literal(&mut self, token: &Token) {
        let record = self
            .locations
            .get_mut(&self.path)
            .expect("admitted occurrence");
        record.literal.start = token.span.start;
        record.literal_token = token.kind;
    }
    pub(super) fn leave(&mut self, parent_len: usize, span: Span) {
        let record = self
            .locations
            .get_mut(&self.path)
            .expect("admitted occurrence");
        record.binding = span;
        record.literal.end = span.end;
        self.depth -= 1;
        self.path.truncate(parent_len);
    }
}

pub(crate) struct Parsed {
    pub bindings: Vec<Binding>,
    pub wrapper: Option<Span>,
    pub non_lf_string_span: Option<Span>,
    pub locations: BTreeMap<String, SourceLocation>,
}

pub(crate) fn parse(tokens: &[Token], options: &CompileOptions) -> Result<Parsed, Diagnostic> {
    let limits = ParserLimits::new(
        options
            .max_value_nesting_depth
            .unwrap_or(options.max_nesting_depth),
        options.max_attribute_depth,
        options.effective_max_clarifier_values(),
        options.max_generic_depth,
        options.max_generic_arguments,
        options.max_datatype_components,
    );
    let mut parser = TokenParser::new(tokens, limits);
    parser.trace = Some(Trace {
        options,
        depth: 0,
        path: String::new(),
        non_lf: std::cell::Cell::new(None),
        locations: BTreeMap::new(),
    });
    parser.parse_revised_root().map_err(|mut error| {
        if error.code == "INVALID_ESCAPE"
            && let Some(span) = error.span
            && let Some(token) = tokens.iter().find(|token| token.span == span)
        {
            error.span = Some(escape_span(token));
        }
        if error.code == "SYNTAX_ERROR"
            && parser.is_at_end()
            && let Some(token) = tokens
                .iter()
                .rev()
                .find(|t| !matches!(t.kind, TokenKind::Newline | TokenKind::Eof))
            && matches!(
                token.kind,
                TokenKind::LeftBrace | TokenKind::LeftBracket | TokenKind::LeftParen
            )
        {
            error.span = Some(token.span);
        }
        if crate::header_prose::is_descriptor_limit(&error.code)
            || matches!(
                error.code.as_str(),
                "SYNTAX_ERROR"
                    | "INVALID_ESCAPE"
                    | "UNTERMINATED_STRING"
                    | "ATTRIBUTE_DEPTH_EXCEEDED"
            )
        {
            error.path = None;
        } else if error.path.as_deref() == Some("$") {
            error.path = parser
                .trace
                .map(|trace| trace.path)
                .filter(|s| s != "$" && !s.is_empty());
        }
        error
    })
}

impl TokenParser<'_> {
    fn parse_revised_root(&mut self) -> Result<Parsed, Diagnostic> {
        let mut bindings = Vec::new();
        let mut wrapper = None;
        let mut body = false;
        self.skip_newlines();
        while !self.is_at_end() {
            let mark = self.peek().span;
            let header = self.match_kind(TokenKind::Colon);
            if body && header {
                return Err(Diagnostic::new("SYNTAX_ERROR", "Header after body").with_span(mark));
            }
            body = !header;
            self.skip_newlines();
            let trace = self.trace.as_mut().expect("revised parser trace");
            trace.depth = usize::from(header);
            trace.path = if header { HEADER_ROOT } else { "$" }.to_owned();
            let expanded =
                header && self.check(TokenKind::Identifier) && self.peek().text == "aeon";
            if header && (wrapper.is_some() || expanded && !bindings.is_empty()) {
                return Err(Diagnostic::new(
                    "HEADER_CONFLICT",
                    "Mixed or repeated document header",
                )
                .with_span(mark));
            }
            if expanded {
                self.advance();
                self.skip_newlines();
                if self.check(TokenKind::StructuralIdentity) {
                    let start = self.peek().span.start;
                    let end = crate::Position {
                        offset: start.offset + 1,
                        column: start.column + 1,
                        ..start
                    };
                    return Err(Diagnostic::new(
                        "SYNTAX_ERROR",
                        "The namespace cannot carry an identity",
                    )
                    .with_span(Span { start, end }));
                }
                self.consume(TokenKind::Equals, "Expected '=' after :aeon")?;
                self.skip_newlines();
                self.consume(TokenKind::LeftBrace, "Expected a nonempty :aeon namespace")?;
                self.skip_newlines();
                if self.check(TokenKind::RightBrace) {
                    return Err(self.error_at_current("Empty :aeon namespace"));
                }
                bindings = self.parse_delimited_bindings(
                    TokenKind::RightBrace,
                    "Expected header member delimiter",
                )?;
                for field in &mut bindings {
                    field.is_header = true;
                }
                let end = self
                    .consume(TokenKind::RightBrace, "Unclosed header")?
                    .span
                    .end;
                wrapper = Some(Span {
                    start: mark.start,
                    end,
                });
            } else {
                // Shorthand starts at the colon, before the ordinary binding head.
                if header {
                    self.trace
                        .as_ref()
                        .expect("revised parser trace")
                        .check_event(mark)?;
                    if self.is_at_end() {
                        return Err(self.error_at_current("Expected a header field"));
                    }
                }
                let mut binding = self.parse_binding(BindingPosition::Nested)?;
                if header {
                    binding.is_header = true;
                    binding.span.start = mark.start;
                    let path = format!("{HEADER_ROOT}{}", render_member_segment(&binding.key));
                    if let Some(entry) =
                        self.trace.as_mut().and_then(|t| t.locations.get_mut(&path))
                    {
                        entry.binding.start = mark.start;
                        entry.intrinsic = binding.datatype.is_none()
                            && crate::header_prose::standard(&binding.key).is_some();
                    }
                    if binding.datatype.is_none() {
                        binding.datatype = crate::header_prose::standard(&binding.key)
                            .map(|(name, _)| name.to_owned());
                    }
                }
                bindings.push(binding);
            }
            self.consume_separator()?;
            self.skip_newlines();
        }
        Ok(Parsed {
            bindings,
            wrapper,
            non_lf_string_span: self.trace.as_ref().and_then(|trace| trace.non_lf.get()),
            locations: self.trace.take().expect("revised parser trace").locations,
        })
    }
}

fn escape_span(token: &Token) -> Span {
    let mut offset = 0;
    let _ = decode_quoted_with_offset(&token.text, false, &mut offset);
    if offset == 0 {
        return token.span;
    }
    let mut start = token.span.start;
    for ch in token.text[..offset].chars() {
        if ch == '\n' {
            start.line += 1;
            start.column = 1;
        } else {
            start.column += 1;
        }
    }
    start.offset += offset;
    let mut end = start;
    let escape = &token.text[offset..token.text.len() - 1];
    let width = if escape.starts_with("\\u{") {
        escape.chars().take_while(|c| *c != '}').count() + 1
    } else if escape.starts_with("\\u") {
        6
    } else {
        2
    };
    for ch in escape.chars().take(width) {
        end.offset += ch.len_utf8();
        end.column += 1;
    }
    Span { start, end }
}
