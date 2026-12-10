#![allow(clippy::result_large_err)]

use std::collections::{BTreeMap, HashSet};

use crate::{
    AEON_GP_PROFILE_ID, BehaviorMode, Binding, Diagnostic, HeaderFields, Position,
    SET_TO_ELEVEN_PROFILE_ID, Span, Value,
};

fn combined_span(a: Span, b: Span) -> Span {
    Span {
        start: earlier_position(a.start, b.start),
        end: later_position(a.end, b.end),
    }
}

fn earlier_position(a: Position, b: Position) -> Position {
    if a.offset <= b.offset { a } else { b }
}

fn later_position(a: Position, b: Position) -> Position {
    if a.offset >= b.offset { a } else { b }
}

#[derive(Debug, Clone, Default)]
pub(crate) struct IncrementalHeaderState {
    first_structured_span: Option<Span>,
    first_shorthand_span: Option<Span>,
    first_layout_error: Option<Diagnostic>,
    declared_mode: Option<BehaviorMode>,
    declared_profile: Option<String>,
    uses_gp_profile: bool,
    observed_field_count: usize,
    seen_body: bool,
    shorthand_keys: HashSet<String>,
    shorthand_key_bytes: usize,
}

impl IncrementalHeaderState {
    pub(crate) fn observe(&mut self, binding: &Binding) {
        if binding.is_header && binding.key == "aeon:header" {
            if self.seen_body {
                self.first_layout_error.get_or_insert_with(|| {
                    Diagnostic::new(
                        "SYNTAX_ERROR",
                        "Structured headers must appear before body bindings",
                    )
                    .at_path("$")
                });
                return;
            }
            if self.first_structured_span.is_none() {
                self.first_structured_span = Some(binding.span);
                self.clear_shorthand_keys();
            }
            let Value::ObjectNode { bindings } = &binding.value else {
                if self.first_layout_error.is_none() {
                    self.first_layout_error = Some(
                        Diagnostic::new("SYNTAX_ERROR", "Structured header must be an object")
                            .at_path("$"),
                    );
                }
                return;
            };
            if bindings
                .iter()
                .any(|field| matches!(field.value, Value::NodeLiteral { .. }))
            {
                let mut seen = HashSet::new();
                for field in bindings {
                    let key = structured_header_key(field);
                    if !seen.insert(key) && self.first_layout_error.is_none() {
                        self.first_layout_error = Some(
                            Diagnostic::new(
                                "DUPLICATE_KEY",
                                format!("Duplicate header key: 'aeon:{key}'"),
                            )
                            .at_path(crate::format_path(
                                &crate::CanonicalPath::header_root().member(key),
                            ))
                            .with_span(field.span),
                        );
                        return;
                    }
                }
            }
            for field in bindings {
                let key = if field.key == "mode" {
                    "aeon:mode"
                } else if field.key == "profile" {
                    "aeon:profile"
                } else {
                    ""
                };
                self.observe_field(key, &field.value);
            }
            return;
        }

        if binding.is_header {
            self.first_shorthand_span.get_or_insert(binding.span);
            if self.first_structured_span.is_none() && self.first_layout_error.is_none() {
                if self.shorthand_keys.insert(binding.key.clone()) {
                    self.shorthand_key_bytes += binding.key.len();
                } else {
                    self.first_layout_error = Some(
                        Diagnostic::new(
                            "DUPLICATE_KEY",
                            format!("Duplicate header key: '{}'", binding.key),
                        )
                        .at_path(crate::format_path(
                            &crate::CanonicalPath::header_root()
                                .member(binding.key.strip_prefix("aeon:").unwrap_or(&binding.key)),
                        ))
                        .with_span(binding.span),
                    );
                    self.clear_shorthand_keys();
                }
            }
            self.observe_field(&binding.key, &binding.value);
        } else if !self.seen_body {
            self.seen_body = true;
            self.clear_shorthand_keys();
        }
    }

    fn clear_shorthand_keys(&mut self) {
        self.shorthand_keys = HashSet::new();
        self.shorthand_key_bytes = 0;
    }

    fn observe_field(&mut self, key: &str, value: &Value) {
        self.observed_field_count = self.observed_field_count.saturating_add(1);
        let Value::StringLiteral { value, .. } = value else {
            return;
        };
        if key == "aeon:mode" && self.declared_mode.is_none() {
            self.declared_mode = Some(match value.as_str() {
                "strict" => BehaviorMode::Strict,
                "custom" => BehaviorMode::Custom,
                _ => BehaviorMode::Transport,
            });
        } else if key == "aeon:profile" && self.declared_profile.is_none() {
            self.declared_profile = Some(value.clone());
        }
        if key == "aeon:profile" && value == AEON_GP_PROFILE_ID {
            self.uses_gp_profile = true;
        }
    }

    pub(crate) fn error(&self) -> Option<Diagnostic> {
        if let (Some(structured), Some(shorthand)) =
            (self.first_structured_span, self.first_shorthand_span)
        {
            return Some(
                Diagnostic::new(
                    "HEADER_CONFLICT",
                    "Header conflict: cannot use both structured header (aeon:header) and shorthand header fields",
                )
                .at_path("$")
                .with_span(combined_span(structured, shorthand)),
            );
        }
        self.first_layout_error.clone()
    }

    pub(crate) fn effective_mode(&self, override_mode: Option<BehaviorMode>) -> BehaviorMode {
        override_mode
            .or(self.declared_mode)
            .unwrap_or(BehaviorMode::Transport)
    }

    pub(crate) const fn declared_mode(&self) -> Option<BehaviorMode> {
        self.declared_mode
    }

    pub(crate) fn declared_profile(&self) -> Option<&str> {
        self.declared_profile.as_deref()
    }

    pub(crate) fn uses_gp_profile(&self, option_profile: Option<&str>) -> bool {
        match option_profile {
            Some(AEON_GP_PROFILE_ID) => true,
            Some(SET_TO_ELEVEN_PROFILE_ID) => false,
            _ => self.uses_gp_profile,
        }
    }

    pub(crate) const fn observed_field_count(&self) -> usize {
        self.observed_field_count
    }

    pub(crate) fn retained_string_bytes(&self) -> usize {
        self.declared_profile
            .as_ref()
            .map_or(0, String::capacity)
            .saturating_add(self.shorthand_key_bytes)
    }
}

pub(crate) fn extract_header_fields(bindings: &[Binding]) -> HeaderFields {
    let mut fields = BTreeMap::new();
    let mut order = Vec::new();
    let mut spans = BTreeMap::new();
    let mut datatypes = BTreeMap::new();
    let mut structural_ids = BTreeMap::new();
    for binding in bindings {
        if binding.is_header
            && let Some(key) = binding.key.strip_prefix("aeon:")
        {
            order.push(key.to_owned());
            let _ = fields.insert(String::from(key), binding.value.clone());
            let _ = spans.insert(String::from(key), binding.span);
            if let Some(identity) = &binding.structural_id {
                let _ = structural_ids.insert(String::from(key), identity.clone());
            }
            if let Some(datatype) = &binding.datatype {
                let _ = datatypes.insert(String::from(key), datatype.clone());
            }
        }
    }
    HeaderFields {
        fields,
        order,
        spans,
        datatypes,
        structural_ids,
    }
}

pub(crate) fn structured_header_key(field: &Binding) -> &str {
    if matches!(field.value, Value::NodeLiteral { .. }) {
        field
            .key
            .strip_prefix("aeon:")
            .filter(|suffix| !suffix.is_empty())
            .unwrap_or(&field.key)
    } else {
        &field.key
    }
}

pub(crate) fn lower_header(bindings: Vec<Binding>) -> Result<Vec<Binding>, Diagnostic> {
    let mut header_state = IncrementalHeaderState::default();
    for binding in &bindings {
        header_state.observe(binding);
    }
    if let Some(error) = header_state.error() {
        return Err(error);
    }
    let mut lowered = Vec::new();
    let mut seen_body = false;
    for binding in bindings {
        if binding.is_header && binding.key == "aeon:header" {
            debug_assert!(!seen_body);
            let Value::ObjectNode {
                bindings: header_bindings,
            } = binding.value
            else {
                unreachable!("validated structured header must contain an object");
            };
            for mut header in header_bindings {
                let mapped_key = format!("aeon:{}", structured_header_key(&header));
                if let Value::NodeLiteral { tag, .. } = &mut header.value {
                    // Header fields lower into the AEON namespace. The intrinsic node
                    // tag follows the lowered binding key in that plane.
                    *tag = mapped_key.clone();
                }
                header.key = mapped_key;
                header.is_header = true;
                lowered.push(header);
            }
        } else {
            seen_body = true;
            lowered.push(binding);
        }
    }
    Ok(lowered)
}

#[must_use]
pub fn strip_leading_bom(input: &str) -> String {
    input.strip_prefix('\u{feff}').unwrap_or(input).to_owned()
}

pub(crate) fn strip_preamble(input: &str) -> String {
    let mut lines = input.lines();
    let mut output = Vec::new();

    if let Some(first) = lines.next()
        && !first.starts_with("#!")
    {
        output.push(first);
    }
    if let Some(second) = lines.next()
        && !(output.is_empty() && second.starts_with("//! format:"))
    {
        output.push(second);
    }
    output.extend(lines);
    output.join("\n")
}

fn is_blank_trimtick_line(line: &str) -> bool {
    line.chars().all(|ch| matches!(ch, ' ' | '\t'))
}

pub(crate) fn apply_trimticks(raw: &str) -> String {
    if !raw.contains('\n') {
        return String::from(raw);
    }

    let mut lines: Vec<&str> = raw.split('\n').collect();
    if !lines.is_empty() && is_blank_trimtick_line(lines[0]) {
        lines.remove(0);
    }
    while !lines.is_empty() && is_blank_trimtick_line(lines[lines.len() - 1]) {
        lines.pop();
    }
    if lines.is_empty() {
        return String::new();
    }

    let normalized: Vec<String> = lines
        .into_iter()
        .map(|line| {
            if is_blank_trimtick_line(line) {
                String::new()
            } else {
                String::from(line)
            }
        })
        .collect();

    let gutter = normalized
        .iter()
        .find(|line| !line.is_empty())
        .and_then(|line| line.chars().next())
        .filter(|ch| *ch == '\t')
        .unwrap_or(' ');

    let common_indent = normalized
        .iter()
        .filter(|line| !line.is_empty())
        .map(|line| line.chars().take_while(|ch| *ch == gutter).count())
        .min()
        .unwrap_or(0);

    normalized
        .into_iter()
        .map(|line| {
            if line.is_empty() {
                line
            } else {
                line.chars().skip(common_indent).collect::<String>()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}
