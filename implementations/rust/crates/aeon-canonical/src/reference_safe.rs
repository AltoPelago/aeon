//! Authored-reference validation and deterministic dependency ordering.
//!
//! The default path parses through
//! Core without invoking datatype, profile, schema, or reference evaluation.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BinaryHeap, HashMap, HashSet};

use aeon_core::{AeonCompileLimits, AttributeValue, Diagnostic, ReferenceSegment, Span};

use super::{
    AttributeEntry, Binding, CanonicalResult, CanonicalWarning, NodeValue, NullMode, Value,
};

/// Identifies canonical source bytes; integrity event hashing is independent.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum CanonicalOrdering {
    /// Lexical sorting of all named scopes.
    LexicalV1,
    /// Unicode-scalar smallest-eligible ordering after authored Core validation.
    #[default]
    ReferenceSafeV1,
}

/// Source canonicalization options for the active AEON grammar.
#[derive(Debug, Clone)]
pub struct CanonicalizeOptions {
    pub ordering: CanonicalOrdering,
    /// Resource limits for the authored native parser (not semantic approval).
    pub limits: AeonCompileLimits,
    /// Maximum distinct projected dependency edges. Default: 1,000,000.
    pub max_ordering_edges: usize,
}

impl Default for CanonicalizeOptions {
    fn default() -> Self {
        Self {
            ordering: CanonicalOrdering::ReferenceSafeV1,
            limits: AeonCompileLimits::default(),
            max_ordering_edges: 1_000_000,
        }
    }
}

#[must_use]
pub fn canonicalize_with_options(source: &str, options: &CanonicalizeOptions) -> CanonicalResult {
    canonicalize_result(source, options, false).0
}

/// Canonicalize source and optionally return one advisory for a non-LF newline
/// in a decoded string. Failed canonicalization returns no advisory.
#[must_use]
pub fn canonicalize_with_newline_warnings(
    source: &str,
    options: &CanonicalizeOptions,
) -> (CanonicalResult, Option<CanonicalWarning>) {
    canonicalize_result(source, options, true)
}

fn canonicalize_result(
    source: &str,
    options: &CanonicalizeOptions,
    observe_newlines: bool,
) -> (CanonicalResult, Option<CanonicalWarning>) {
    match canonicalize_source(source, options, observe_newlines) {
        Ok((text, span)) => (CanonicalResult { text, errors: Vec::new() }, span.map(|span| CanonicalWarning {
            code: "CANONICAL_NON_LF_NEWLINE",
            message: "String value contains CRLF or bare CR. AEON recommends LF for portable text.",
            span,
        })),
        Err(errors) => (CanonicalResult { text: String::new(), errors }, None),
    }
}

fn canonicalize_source(
    source: &str,
    options: &CanonicalizeOptions,
    observe_newlines: bool,
) -> Result<(String, Option<Span>), Vec<Diagnostic>> {
    let ((mut header, mut body), newline_span) = {
        let (authored, span) = if observe_newlines {
            aeon_core::legacy::parse_document_with_newline_span(source, &options.limits)?
        } else {
            (
                aeon_core::legacy::parse_document(source, &options.limits)?,
                None,
            )
        };
        (
            convert_document(&authored).map_err(|error| vec![error])?,
            span,
        )
    };
    let lexical = options.ordering == CanonicalOrdering::LexicalV1;
    if let Some(header) = header.as_mut() {
        prepare_bindings(header, lexical).map_err(|error| vec![error])?;
    }
    prepare_bindings(&mut body, lexical).map_err(|error| vec![error])?;
    if lexical {
        return Ok((
            super::render_document::<false>(header.unwrap_or_else(super::default_header), body),
            newline_span,
        ));
    }
    {
        let orders = {
            let mut index = Index::build(header.as_deref().unwrap_or(&[]), &body);
            let errors = index.validate(options.limits.max_attribute_depth);
            if !errors.is_empty() {
                return Err(errors);
            }
            index
                .plan(options.max_ordering_edges)
                .map_err(|error| vec![error])?
        };
        if let Some(header) = header.as_mut() {
            apply_bindings(header, &orders).map_err(|error| vec![error])?;
        }
        apply_bindings(&mut body, &orders).map_err(|error| vec![error])?;
    }
    let text = super::render_document::<false>(header.unwrap_or_else(super::default_header), body);
    // Rendering is a separate trust boundary: no partial text or lexical
    // fallback if the emitted syntax or reference availability is invalid.
    let (header, body) = {
        let output = aeon_core::legacy::parse_document(&text, &options.limits)
            .map_err(|_| vec![conflict("Canonical output failed Core parsing")])?;
        convert_document(&output).map_err(|error| vec![error])?
    };
    if !Index::build(header.as_deref().unwrap_or(&[]), &body)
        .validate(options.limits.max_attribute_depth)
        .is_empty()
    {
        return Err(vec![conflict(
            "Canonical output failed Core reference validation",
        )]);
    }
    Ok((text, newline_span))
}

/// Header/prose bindings are already split from their wrapper and have
/// passed Core reference validation in authored order, before any GP cut.
pub(super) fn render_inspected(
    authored: &[aeon_core::Binding],
    max_ordering_edges: usize,
) -> Result<String, Diagnostic> {
    let (fields, payload) = authored.split_at(authored.partition_point(|b| b.is_header));
    let mut header = fields.iter().map(convert_binding).collect::<Vec<_>>();
    let mut body = payload.iter().map(convert_binding).collect::<Vec<_>>();
    for entries in [&mut header, &mut body] {
        prepare_bindings(entries, false)?;
    }
    let orders = Index::build(&header, &body).plan(max_ordering_edges)?;
    for entries in [&mut header, &mut body] {
        apply_bindings(entries, &orders)?;
    }
    Ok(super::render_document::<true>(header, body))
}

type DocumentParts = (Option<Vec<Binding>>, Vec<Binding>);

fn convert_document(authored: &[aeon_core::Binding]) -> Result<DocumentParts, Diagnostic> {
    let mut header = None;
    let mut body = Vec::new();
    for binding in authored {
        if !binding.is_header {
            body.push(convert_binding(binding));
        } else if binding.key == "aeon:header" {
            // The current header renderer has no envelope-head slot. Fail
            // closed instead of silently discarding authored metadata.
            if binding.structural_id.is_some()
                || binding.datatype.is_some()
                || !binding.attributes.is_empty()
            {
                return Err(
                    conflict("Canonical header envelopes cannot discard an authored head")
                        .with_span(binding.span),
                );
            }
            let aeon_core::Value::ObjectNode { bindings } = &binding.value else {
                return Err(conflict("Canonical header must contain an object"));
            };
            header = Some(bindings.iter().map(convert_binding).collect());
        } else {
            let mut converted = convert_binding(binding);
            converted.key = binding
                .key
                .strip_prefix("aeon:")
                .unwrap_or(&binding.key)
                .to_owned();
            header.get_or_insert_with(Vec::new).push(converted);
        }
    }
    Ok((header, body))
}

fn convert_binding(binding: &aeon_core::Binding) -> Binding {
    Binding {
        rank: Some(0),
        canonical_key: true,
        key: binding.key.clone(),
        structural_id: binding.structural_id.clone(),
        datatype: binding.datatype.clone(),
        attributes: convert_attributes(&binding.attributes, &binding.attribute_order),
        value: convert_value(&binding.value),
    }
}

fn convert_attributes(
    entries: &BTreeMap<String, AttributeValue>,
    order: &[String],
) -> BTreeMap<String, AttributeEntry> {
    let positions: HashMap<_, _> = order
        .iter()
        .enumerate()
        .map(|(index, key)| (key.as_str(), index))
        .collect();
    entries
        .iter()
        .map(|(key, entry)| {
            (
                key.clone(),
                AttributeEntry {
                    rank: Some(positions[key.as_str()]),
                    structural_id: entry.structural_id.clone(),
                    datatype: entry.datatype.clone(),
                    attributes: convert_attributes(&entry.nested_attrs, &entry.nested_attr_order),
                    value: entry
                        .value
                        .as_ref()
                        .map(convert_value)
                        .unwrap_or_else(|| convert_attribute_object(entry)),
                },
            )
        })
        .collect()
}

fn convert_attribute_object(entry: &AttributeValue) -> Value {
    Value::Object(
        entry
            .object_member_order
            .iter()
            .map(|key| {
                let member = &entry.object_members[key];
                Binding {
                    rank: Some(0),
                    canonical_key: true,
                    key: key.clone(),
                    structural_id: member.structural_id.clone(),
                    datatype: member.datatype.clone(),
                    attributes: convert_attributes(&member.nested_attrs, &member.nested_attr_order),
                    value: member
                        .value
                        .as_ref()
                        .map(convert_value)
                        .unwrap_or_else(|| convert_attribute_object(member)),
                }
            })
            .collect(),
    )
}

fn convert_value(value: &aeon_core::Value) -> Value {
    use aeon_core::Value as Native;
    match value {
        Native::TypedValue {
            structural_id,
            datatype,
            attributes,
            value,
            ..
        } if structural_id.is_none() && datatype.is_none() && attributes.is_empty() => {
            // Empty anonymous heads carry no metadata. Removing their wrapper
            // also removes its `=`, rather than emitting an invalid bare one.
            convert_value(value)
        }
        Native::TypedValue {
            structural_id,
            datatype,
            attributes,
            attribute_order,
            value,
        } => Value::Attributed {
            canonical_head: true,
            structural_id: structural_id.clone(),
            datatype: datatype.clone(),
            attributes: convert_attributes(attributes, attribute_order),
            value: Box::new(convert_value(value)),
        },
        Native::ProseLiteral { value } => Value::String {
            value: value.clone(),
            trimticks: true,
        },
        Native::StringLiteral {
            value, trimticks, ..
        } => Value::String {
            value: value.clone(),
            trimticks: trimticks.is_some(),
        },
        Native::SymbolicLiteral { value, .. } => Value::Symbol(value.clone()),
        Native::NumberLiteral { raw } => Value::Number(raw.clone()),
        Native::NullLiteral { mode, value, .. } => Value::Null {
            mode: match mode {
                aeon_core::NullLiteralMode::Reserved => NullMode::Reserved,
                aeon_core::NullLiteralMode::Reason => NullMode::Reason,
            },
            value: value.clone(),
        },
        Native::ObjectNode { bindings } => {
            Value::Object(bindings.iter().map(convert_binding).collect())
        }
        Native::ListNode { items } => Value::List(items.iter().map(convert_value).collect()),
        Native::TupleLiteral { items } => Value::Tuple(items.iter().map(convert_value).collect()),
        Native::NodeLiteral {
            tag,
            structural_id,
            datatype,
            attributes,
            attribute_order,
            children,
            ..
        } => Value::Node(NodeValue {
            canonical_key: true,
            tag: tag.clone(),
            structural_id: structural_id.clone(),
            datatype: datatype.clone(),
            attributes: attributes
                .first()
                .map(|entries| convert_attributes(entries, attribute_order))
                .unwrap_or_default(),
            children: children.iter().map(convert_value).collect(),
        }),
        Native::CloneReference { segments, span } | Native::PointerReference { segments, span } => {
            Value::Reference {
                segments: segments.iter().map(Segment::from).collect(),
                pointer: matches!(value, Native::PointerReference { .. }),
                span: *span,
            }
        }
        Native::SeparatorLiteral { raw } => Value::Separator(raw.clone()),
        Native::SansaAddressLiteral { canonical, .. } => Value::Raw(canonical.clone()),
        Native::InfinityLiteral { raw, .. }
        | Native::NaNLiteral { raw, .. }
        | Native::ToggleLiteral { raw }
        | Native::BooleanLiteral { raw }
        | Native::HexLiteral { raw, .. }
        | Native::EncodingLiteral { raw }
        | Native::RadixLiteral { raw }
        | Native::DateLiteral { raw }
        | Native::DateTimeLiteral { raw }
        | Native::TimeLiteral { raw } => Value::Raw(raw.clone()),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) enum Segment {
    Header,
    Key(String),
    Index(usize),
    Attr(String),
}

impl From<&ReferenceSegment> for Segment {
    fn from(segment: &ReferenceSegment) -> Self {
        match segment {
            ReferenceSegment::Key(key) => Self::Key(key.clone()),
            ReferenceSegment::Index(index) => Self::Index(*index),
            ReferenceSegment::Attr(key) => Self::Attr(key.clone()),
        }
    }
}

pub(super) fn render_path(path: &[Segment]) -> String {
    let mut result = String::new();
    for (index, segment) in path.iter().enumerate() {
        match segment {
            Segment::Header => result.push_str("<\"aeon\">"),
            Segment::Index(index) => result.push_str(&format!("[{index}]")),
            Segment::Key(key) | Segment::Attr(key) => {
                if matches!(segment, Segment::Attr(_)) {
                    result.push_str(".@.");
                } else if index > 0 {
                    result.push('.');
                }
                if super::is_identifier(key) {
                    result.push_str(key);
                } else {
                    result.push_str(&format!("[\"{}\"]", super::escape_string(key)));
                }
            }
        }
    }
    result
}

fn diagnostic_path(path: &[Segment]) -> String {
    let rendered = render_path(path);
    if rendered.starts_with('[') {
        format!("${rendered}")
    } else {
        format!("$.{rendered}")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum ScopeIdentity {
    Bindings(usize),
    Attributes(usize),
}

type Orders = HashMap<ScopeIdentity, Vec<usize>>;

#[derive(Debug)]
struct Scope {
    identity: ScopeIdentity,
    keys: Vec<String>,
    successors: Vec<HashSet<usize>>,
    indegree: Vec<usize>,
}
#[derive(Debug)]
struct Membership {
    scope: usize,
    entry: usize,
    parent: Option<usize>,
}
#[derive(Debug)]
struct Candidate {
    owner: usize,
    ordinal: usize,
    membership: Option<usize>,
}
#[derive(Debug)]
struct Claim {
    target: Vec<Segment>,
    source: Vec<Segment>,
    ordinal: usize,
    membership: Option<usize>,
    span: Span,
}

#[derive(Clone, Copy)]
struct Context {
    membership: Option<usize>,
    header: bool,
    targetable: bool,
    owner: usize,
    actual: bool,
}

#[derive(Default)]
struct Index {
    scopes: Vec<Scope>,
    memberships: Vec<Membership>,
    candidates: HashMap<(bool, Vec<Segment>), Candidate>,
    claims: Vec<Claim>,
    payloads: HashMap<Vec<Segment>, (bool, usize)>,
    targets: HashMap<Vec<Segment>, Candidate>,
    ordinal: usize,
    next_owner: usize,
}

// Scope identities are addresses only, never dereferenced. The converted tree
// stays immobile until planning completes; plans are applied bottom-up before
// rendering clones it. Empty scopes need no identity or ordering plan. The
// namespace matters: a struct's first field can share its address, so an
// attribute-map address must never alias a binding-slice identity.
fn attribute_identity<T>(value: &T) -> ScopeIdentity {
    ScopeIdentity::Attributes(std::ptr::from_ref(value) as usize)
}

impl Index {
    fn build(header: &[Binding], body: &[Binding]) -> Self {
        let mut index = Self::default();
        // Slice identity is its first entry; body/object use that same rule.
        let context = Context {
            membership: None,
            header: true,
            targetable: true,
            owner: 0,
            actual: true,
        };
        index.bindings(header, &[Segment::Header], context, &[Segment::Header]);
        index.bindings(
            body,
            &[],
            Context {
                header: false,
                targetable: true,
                ..context
            },
            &[],
        );
        let payloads = std::mem::take(&mut index.payloads);
        for ((plane, path), candidate) in std::mem::take(&mut index.candidates) {
            // The nearest payload selects a single plane and owner for this path.
            for length in (1..=path.len()).rev() {
                if let Some(&payload) = payloads.get(&path[..length]) {
                    if payload == (plane, candidate.owner) {
                        index.targets.insert(path, candidate);
                    }
                    break;
                }
            }
        }
        index
    }

    fn scope(&mut self, identity: ScopeIdentity, keys: Vec<String>) -> usize {
        let size = keys.len();
        let index = self.scopes.len();
        self.scopes.push(Scope {
            identity,
            keys,
            successors: vec![HashSet::new(); size],
            indegree: vec![0; size],
        });
        index
    }

    fn member(&mut self, scope: usize, entry: usize, parent: Option<usize>) -> Option<usize> {
        let index = self.memberships.len();
        self.memberships.push(Membership {
            scope,
            entry,
            parent,
        });
        Some(index)
    }

    fn owner(&mut self, path: &[Segment], plane: bool) -> usize {
        let owner = self.next_owner;
        self.next_owner += 1;
        self.payloads.entry(path.to_vec()).or_insert((plane, owner));
        owner
    }

    fn bindings(
        &mut self,
        entries: &[Binding],
        path: &[Segment],
        context: Context,
        diagnostic_owner: &[Segment],
    ) {
        if entries.is_empty() {
            return;
        }
        let scope = self.scope(
            ScopeIdentity::Bindings(entries.as_ptr() as usize),
            entries.iter().map(|entry| entry.key.clone()).collect(),
        );
        for (position, entry) in entries.iter().enumerate() {
            let member = self.member(scope, position, context.membership);
            let mut child = path.to_vec();
            child.push(Segment::Key(entry.key.clone()));
            let owner = if context.actual {
                self.owner(&child, context.header)
            } else {
                context.owner
            };
            let context = Context {
                membership: member,
                owner,
                ..context
            };
            let source = if context.targetable {
                child.as_slice()
            } else {
                diagnostic_owner
            };
            self.attributes(&entry.attributes, &child, context, source);
            self.value(&entry.value, &child, context, source);
        }
    }

    fn attributes(
        &mut self,
        attributes: &BTreeMap<String, AttributeEntry>,
        path: &[Segment],
        context: Context,
        diagnostic_owner: &[Segment],
    ) {
        if attributes.is_empty() {
            return;
        }
        let mut entries: Vec<_> = attributes.iter().collect();
        entries.sort_by_key(|(_, entry)| entry.rank);
        let scope = self.scope(
            attribute_identity(attributes),
            entries.iter().map(|(key, _)| (*key).clone()).collect(),
        );
        for (position, (key, entry)) in entries.into_iter().enumerate() {
            let member = self.member(scope, position, context.membership);
            let mut child = path.to_vec();
            child.push(Segment::Attr(key.clone()));
            let source = if context.targetable {
                child.as_slice()
            } else {
                diagnostic_owner
            };
            let context = Context {
                membership: member,
                actual: false,
                ..context
            };
            self.attributes(&entry.attributes, &child, context, source);
            self.value(&entry.value, &child, context, source);
        }
    }

    fn value(
        &mut self,
        value: &Value,
        path: &[Segment],
        context: Context,
        diagnostic_owner: &[Segment],
    ) {
        if let Value::Attributed {
            attributes, value, ..
        } = value
        {
            self.attributes(attributes, path, context, diagnostic_owner);
            self.value(value, path, context, diagnostic_owner);
            return;
        }
        if let Value::Node(node) = value {
            self.attributes(
                &node.attributes,
                path,
                Context {
                    actual: false,
                    ..context
                },
                diagnostic_owner,
            );
        }
        if let Value::Reference { segments, span, .. } = value {
            self.claims.push(Claim {
                target: segments.clone(),
                source: diagnostic_owner.to_vec(),
                ordinal: self.ordinal,
                membership: context.membership,
                span: *span,
            });
            self.ordinal += 1;
        }
        if context.targetable && !context.header {
            self.candidates
                .entry((context.header, path.to_vec()))
                .or_insert(Candidate {
                    owner: context.owner,
                    ordinal: self.ordinal,
                    membership: context.membership,
                });
        }
        self.ordinal += 1;
        match value {
            Value::Object(entries) => self.bindings(entries, path, context, diagnostic_owner),
            Value::List(items)
            | Value::Tuple(items)
            | Value::Node(NodeValue {
                children: items, ..
            }) => {
                for (position, value) in items.iter().enumerate() {
                    let mut child = path.to_vec();
                    child.push(Segment::Index(position));
                    let child_owner = if context.actual {
                        self.owner(&child, context.header)
                    } else {
                        context.owner
                    };
                    let source = if context.targetable {
                        child.as_slice()
                    } else {
                        diagnostic_owner
                    };
                    self.value(
                        value,
                        &child,
                        Context {
                            owner: child_owner,
                            ..context
                        },
                        source,
                    );
                }
            }
            _ => {}
        }
    }

    fn validate(&self, max_attribute_depth: usize) -> Vec<Diagnostic> {
        self.claims
            .iter()
            .filter_map(|claim| {
                let target = if matches!(claim.source.first(), Some(Segment::Header)) {
                    None
                } else {
                    self.targets.get(&claim.target)
                };
                let code = if claim
                    .target
                    .iter()
                    .filter(|segment| matches!(segment, Segment::Attr(_)))
                    .count()
                    > max_attribute_depth
                {
                    "ATTRIBUTE_DEPTH_EXCEEDED"
                } else if is_self(&claim.source, &claim.target) {
                    "SELF_REFERENCE"
                } else if target.is_none() {
                    "MISSING_REFERENCE_TARGET"
                } else if target.is_some_and(|target| target.ordinal > claim.ordinal) {
                    "FORWARD_REFERENCE"
                } else {
                    return None;
                };
                Some(
                    Diagnostic::new(
                        code,
                        format!("Invalid reference to {}", diagnostic_path(&claim.target)),
                    )
                    .at_path(diagnostic_path(&claim.source))
                    .with_span(claim.span),
                )
            })
            .collect()
    }

    fn plan(&mut self, max_edges: usize) -> Result<Orders, Diagnostic> {
        let mut edges = 0;
        for claim in &self.claims {
            let target = self
                .targets
                .get(&claim.target)
                .ok_or_else(|| conflict("A validated reference has no ordering target"))?;
            let mut source_entries = HashMap::new();
            let mut source = claim.membership;
            while let Some(index) = source {
                let member = &self.memberships[index];
                source_entries.insert(member.scope, member.entry);
                source = member.parent;
            }
            let mut target_member = target.membership;
            while let Some(index) = target_member {
                let member = &self.memberships[index];
                target_member = member.parent;
                if let Some(&source) = source_entries.get(&member.scope) {
                    if source == member.entry {
                        continue;
                    }
                    let scope = &mut self.scopes[member.scope];
                    if scope.successors[member.entry].contains(&source) {
                        continue;
                    }
                    if edges >= max_edges {
                        return Err(Diagnostic::new(
                            "CANONICAL_ORDERING_LIMIT_EXCEEDED",
                            format!("Canonical ordering exceeds {max_edges} dependency edges"),
                        ));
                    }
                    edges += 1;
                    scope.successors[member.entry].insert(source);
                    scope.indegree[source] += 1;
                }
            }
        }
        self.scopes
            .iter_mut()
            .map(|scope| {
                let mut heap = BinaryHeap::new();
                for (entry, &degree) in scope.indegree.iter().enumerate() {
                    if degree == 0 {
                        heap.push(Reverse((scope.keys[entry].as_str(), entry)));
                    }
                }
                let mut order = Vec::with_capacity(scope.keys.len());
                while let Some(Reverse((_, entry))) = heap.pop() {
                    order.push(entry);
                    for &successor in &scope.successors[entry] {
                        scope.indegree[successor] -= 1;
                        if scope.indegree[successor] == 0 {
                            heap.push(Reverse((scope.keys[successor].as_str(), successor)));
                        }
                    }
                }
                if order.len() != scope.keys.len() {
                    return Err(conflict("Canonical ordering dependencies form a cycle"));
                }
                Ok((scope.identity, order))
            })
            .collect()
    }
}

fn is_self(source: &[Segment], target: &[Segment]) -> bool {
    if source == target {
        return true;
    }
    let first_attribute = source
        .iter()
        .position(|segment| matches!(segment, Segment::Attr(_)));
    for (index, segment) in source.iter().enumerate() {
        if matches!(segment, Segment::Attr(_)) && &source[..index] == target {
            return true;
        }
    }
    let payload = &source[..first_attribute.unwrap_or(source.len())];
    if first_attribute.is_some() && payload == target {
        return true;
    }
    let mut owner = payload.len();
    while owner > 0 && matches!(payload[owner - 1], Segment::Index(_)) {
        owner -= 1;
    }
    owner < payload.len() && &payload[..owner] == target
}

fn conflict(message: &str) -> Diagnostic {
    Diagnostic::new("CANONICAL_ORDERING_CONFLICT", message)
}

// Token boundaries matter: commas and whitespace inside a quoted clarifier
// are payload, not datatype punctuation. Decode strings through the existing
// literal decoder, propagating failures instead of emitting altered data.
fn format_datatype(raw: &str) -> Result<String, Diagnostic> {
    let lexed = aeon_core::tokenize(raw, aeon_core::LexerOptions::default());
    if let Some(error) = lexed.errors.first() {
        return Err(Diagnostic::new(&error.code, &error.message));
    }
    let mut output = String::new();
    let mut bracket_depth = 0usize;
    for token in lexed.tokens {
        match token.kind {
            aeon_core::TokenKind::Eof => {}
            aeon_core::TokenKind::Comma => output.push_str(", "),
            aeon_core::TokenKind::LeftBracket => {
                bracket_depth += 1;
                output.push_str(&token.text);
            }
            aeon_core::TokenKind::RightBracket => {
                bracket_depth = bracket_depth.saturating_sub(1);
                output.push_str(&token.text);
            }
            aeon_core::TokenKind::Number if bracket_depth > 0 => {
                output.push_str(&super::normalize_number(&token.text));
            }
            aeon_core::TokenKind::String => {
                let source = format!("value={}", token.text);
                let mut bindings =
                    aeon_core::parse_document(&source, &AeonCompileLimits::default()).map_err(
                        |errors| {
                            errors
                                .into_iter()
                                .next()
                                .unwrap_or_else(|| conflict("Cannot decode datatype clarifier"))
                        },
                    )?;
                let Some(aeon_core::Value::StringLiteral { value: decoded, .. }) =
                    bindings.pop().map(|binding| binding.value)
                else {
                    return Err(conflict("Cannot decode datatype clarifier"));
                };
                output.push_str(
                    &serde_json::to_string(&decoded)
                        .map_err(|_| conflict("Cannot render datatype clarifier"))?,
                );
            }
            _ => output.push_str(&token.text),
        }
    }
    Ok(output)
}

fn prepare_datatype(datatype: &mut Option<String>) -> Result<(), Diagnostic> {
    if let Some(raw) = datatype {
        *raw = format_datatype(raw)?;
    }
    Ok(())
}

fn prepare_bindings(entries: &mut [Binding], lexical: bool) -> Result<(), Diagnostic> {
    for entry in entries {
        if lexical {
            entry.rank = None;
        }
        prepare_datatype(&mut entry.datatype)?;
        prepare_attributes(&mut entry.attributes, lexical)?;
        prepare_value(&mut entry.value, lexical)?;
    }
    Ok(())
}

fn prepare_attributes(
    entries: &mut BTreeMap<String, AttributeEntry>,
    lexical: bool,
) -> Result<(), Diagnostic> {
    for (index, entry) in entries.values_mut().enumerate() {
        if lexical {
            entry.rank = Some(index);
        }
        prepare_datatype(&mut entry.datatype)?;
        prepare_attributes(&mut entry.attributes, lexical)?;
        prepare_value(&mut entry.value, lexical)?;
    }
    Ok(())
}

fn prepare_value(value: &mut Value, lexical: bool) -> Result<(), Diagnostic> {
    match value {
        Value::Attributed {
            attributes,
            datatype,
            value,
            ..
        } => {
            prepare_datatype(datatype)?;
            prepare_attributes(attributes, lexical)?;
            prepare_value(value, lexical)?;
        }
        Value::Object(entries) => prepare_bindings(entries, lexical)?,
        Value::List(items) | Value::Tuple(items) => {
            for item in items {
                prepare_value(item, lexical)?;
            }
        }
        Value::Node(node) => {
            prepare_datatype(&mut node.datatype)?;
            prepare_attributes(&mut node.attributes, lexical)?;
            for child in &mut node.children {
                prepare_value(child, lexical)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn order_for(orders: &Orders, identity: ScopeIdentity) -> Result<&[usize], Diagnostic> {
    orders
        .get(&identity)
        .map(Vec::as_slice)
        .ok_or_else(|| conflict("A sortable scope has no canonical ordering plan"))
}

fn apply_bindings(entries: &mut [Binding], orders: &Orders) -> Result<(), Diagnostic> {
    if entries.is_empty() {
        return Ok(());
    }
    let order = order_for(orders, ScopeIdentity::Bindings(entries.as_ptr() as usize))?;
    for entry in entries.iter_mut() {
        apply_attributes(&mut entry.attributes, orders)?;
        apply_value(&mut entry.value, orders)?;
    }
    for (rank, &index) in order.iter().enumerate() {
        entries[index].rank = Some(rank);
    }
    Ok(())
}

fn apply_attributes(
    entries: &mut BTreeMap<String, AttributeEntry>,
    orders: &Orders,
) -> Result<(), Diagnostic> {
    if entries.is_empty() {
        return Ok(());
    }
    let order = order_for(orders, attribute_identity(entries))?;
    let mut keys: Vec<_> = entries
        .iter()
        .map(|(key, entry)| (entry.rank, key.clone()))
        .collect();
    keys.sort();
    for entry in entries.values_mut() {
        apply_attributes(&mut entry.attributes, orders)?;
        apply_value(&mut entry.value, orders)?;
    }
    for (rank, &index) in order.iter().enumerate() {
        entries.get_mut(&keys[index].1).expect("scope entry").rank = Some(rank);
    }
    Ok(())
}

fn apply_value(value: &mut Value, orders: &Orders) -> Result<(), Diagnostic> {
    match value {
        Value::Attributed {
            attributes, value, ..
        } => {
            apply_attributes(attributes, orders)?;
            apply_value(value, orders)?;
        }
        Value::Object(entries) => apply_bindings(entries, orders)?,
        Value::List(items) | Value::Tuple(items) => {
            for item in items {
                apply_value(item, orders)?;
            }
        }
        Value::Node(node) => {
            apply_attributes(&mut node.attributes, orders)?;
            for child in &mut node.children {
                apply_value(child, orders)?;
            }
        }
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newline_warnings_preserve_canonical_results_and_point_to_the_first_decoded_string() {
        let options = CanonicalizeOptions::default();
        let samples = [
            ("z=1\r\npayload=\"a\\nb\"\r\n", None),
            (r#"payload="a\\r\\nb""#, None),
            (r#"payload="a\nb\r\nc\rd""#, Some(r#""a\nb\r\nc\rd""#)),
            ("payload=`a\r\nb`", Some("`a\r\nb`")),
            ("payload=>`\n    a\n    b\n`", None),
            (
                "payload=>`\r\n    a\r\n    b\r\n`",
                Some(">`\r\n    a\r\n    b\r\n`"),
            ),
            (r#"field:list<sep["a\rb"]> = [^a.b]"#, Some(r#""a\rb""#)),
            (
                "\u{feff}a@{note=\"é\\rvalue\"}=[<tag(\"child\\rvalue\")>]",
                Some(r#""é\rvalue""#),
            ),
            (r#""key\r" = "payload""#, None),
        ];
        for (source, expected) in samples {
            let (result, warning) = canonicalize_with_newline_warnings(source, &options);
            assert_eq!(result, canonicalize_with_options(source, &options));
            assert!(result.errors.is_empty(), "{source:?}: {:?}", result.errors);
            assert_eq!(
                warning.as_ref().map(|warning| {
                    assert_eq!(warning.code, "CANONICAL_NON_LF_NEWLINE");
                    &source[warning.span.start.offset..warning.span.end.offset]
                }),
                expected,
                "{source:?}"
            );
            assert_eq!(
                canonicalize_with_newline_warnings(&result.text, &options)
                    .0
                    .text,
                result.text
            );
        }
        for source in ["payload=\"a\r\nb\"", "payload=\"a\\rb\"\nmissing=~unknown"] {
            let (result, warning) = canonicalize_with_newline_warnings(source, &options);
            assert_eq!(result, canonicalize_with_options(source, &options));
            assert!(!result.errors.is_empty());
            assert!(warning.is_none());
        }
    }

    fn legacy(source: &str) -> CanonicalResult {
        canonicalize_with_options(
            source,
            &CanonicalizeOptions {
                ordering: CanonicalOrdering::LexicalV1,
                ..CanonicalizeOptions::default()
            },
        )
    }

    fn options() -> CanonicalizeOptions {
        CanonicalizeOptions {
            ordering: CanonicalOrdering::ReferenceSafeV1,
            limits: AeonCompileLimits {
                max_attribute_depth: 2,
                ..AeonCompileLimits::default()
            },
            ..CanonicalizeOptions::default()
        }
    }

    fn canonical(source: &str) -> String {
        let result = canonicalize_with_options(source, &options());
        assert!(result.errors.is_empty(), "{source}: {:?}", result.errors);
        let repeated = canonicalize_with_options(&result.text, &options());
        assert!(repeated.errors.is_empty(), "{:?}", repeated.errors);
        assert_eq!(repeated.text, result.text);
        result.text
    }

    #[test]
    fn default_contract_is_reference_safe_and_explicit_lexical_sorts_keys() {
        let source = "z=1\na=~z";
        assert_eq!(
            canonicalize_with_options(source, &CanonicalizeOptions::default()),
            super::super::legacy::canonicalize(source)
        );
        assert_eq!(
            super::super::legacy::canonicalize(source).text,
            canonical(source)
        );
        assert!(canonical(source).ends_with("z = 1\na = ~z\n"));
        assert!(legacy(source).text.ends_with("a = ~z\nz = 1\n"));
    }

    #[test]
    fn both_orderings_render_compact_empty_objects_and_named_nodes() {
        for source in ["a@{m={}}=0", "a@{m=[{}]}=0", "a@{<tag({})>}=0"] {
            let reference_safe = canonical(source);
            assert!(reference_safe.contains("{  }"), "{reference_safe}");
            let lexically_ordered = legacy(source);
            assert!(
                lexically_ordered.errors.is_empty(),
                "{:?}",
                lexically_ordered.errors
            );
            assert_eq!(lexically_ordered.text, reference_safe);
        }
        for ordering in [
            CanonicalOrdering::ReferenceSafeV1,
            CanonicalOrdering::LexicalV1,
        ] {
            let options = CanonicalizeOptions {
                ordering,
                ..options()
            };
            let retired = canonicalize_with_options("a=<tag>", &options);
            assert_eq!(retired.errors[0].code, "SYNTAX_ERROR");
        }
    }

    #[test]
    fn rendering_boundaries_preserve_native_graph_and_fixed_points() {
        fn attributes(entries: &mut BTreeMap<String, AttributeEntry>) {
            for entry in entries.values_mut() {
                entry.rank = None;
                attributes(&mut entry.attributes);
                value(&mut entry.value);
            }
        }
        fn bindings(entries: &mut [Binding]) {
            entries.sort_by(|a, b| a.key.cmp(&b.key));
            for entry in entries {
                entry.rank = None;
                attributes(&mut entry.attributes);
                value(&mut entry.value);
            }
        }
        fn value(payload: &mut Value) {
            match payload {
                Value::Attributed {
                    attributes: entries,
                    value: inner,
                    ..
                } => {
                    attributes(entries);
                    value(inner);
                }
                Value::Object(entries) => bindings(entries),
                Value::List(items) | Value::Tuple(items) => {
                    for item in items {
                        value(item);
                    }
                }
                Value::Node(node) => {
                    attributes(&mut node.attributes);
                    for child in &mut node.children {
                        value(child);
                    }
                }
                Value::Reference { span, .. } => {
                    let point = aeon_core::Position {
                        line: 1,
                        column: 1,
                        offset: 0,
                    };
                    *span = Span {
                        start: point,
                        end: point,
                    };
                }
                _ => {}
            }
        }
        fn graph(source: &str) -> DocumentParts {
            let parsed =
                aeon_core::legacy::parse_document(source, &options().limits).expect("native parse");
            let (mut header, mut body) = convert_document(&parsed).expect("native document");
            if let Some(header) = header.as_mut() {
                bindings(header);
            }
            bindings(&mut body);
            (header, body)
        }
        let fixtures: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../../test-fixtures/canonical-rendering-boundaries-tagged-nodes.json"
        ))
        .expect("shared fixtures");
        for fixture in fixtures.as_array().expect("fixture array") {
            let source = fixture["source"].as_str().expect("source");
            let authored = if source.starts_with("aeon:header=") {
                source.to_owned()
            } else {
                format!("aeon:header={{}}\n{source}")
            };
            let output = canonical(&authored);
            assert!(
                output.contains(fixture["fragment"].as_str().expect("fragment")),
                "{}: {output}",
                fixture["id"]
            );
            assert_eq!(graph(&authored), graph(&output), "{}", fixture["id"]);
        }
    }

    #[test]
    fn generic_arguments_are_types_not_numeric_or_string_literals() {
        let fixtures: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../../test-fixtures/datatype-generic-arguments.json"
        ))
        .expect("generic fixtures");
        let node_bindings: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../../test-fixtures/node-binding-generics-tagged-nodes.json"
        ))
        .expect("node-binding fixtures");
        for (fixture, historical) in fixtures
            .as_array()
            .expect("fixture array")
            .iter()
            .map(|fixture| (fixture, true))
            .chain(
                node_bindings
                    .as_array()
                    .expect("fixture array")
                    .iter()
                    .map(|fixture| (fixture, false)),
            )
        {
            let source = fixture["source"].as_str().expect("source");
            let valid = fixture["ok"].as_bool().expect("ok");
            assert_eq!(
                aeon_core::legacy::parse_document(source, &options().limits).is_ok(),
                valid,
                "{source}"
            );
            for parsed in [
                aeon_core::compile(source, aeon_core::CompileOptions::default()),
                aeon_core::compile_sofia(source, aeon_core::CompileOptions::default()),
            ] {
                assert_eq!(
                    parsed.errors.is_empty(),
                    valid,
                    "{source}: {:?}",
                    parsed.errors
                );
                if !valid {
                    assert!(
                        parsed
                            .errors
                            .iter()
                            .any(|error| error.code == "SYNTAX_ERROR")
                    );
                }
            }
            let mut results = vec![
                super::super::legacy::canonicalize(source),
                canonicalize_with_options(source, &options()),
            ];
            if historical {
                results.push(legacy(source));
            }
            for result in results {
                assert_eq!(
                    result.errors.is_empty(),
                    valid,
                    "{source}: {:?}",
                    result.errors
                );
                if valid {
                    assert!(
                        result
                            .text
                            .contains(fixture["fragment"].as_str().expect("fragment")),
                        "{}",
                        result.text
                    );
                    assert_eq!(
                        super::super::legacy::canonicalize(&result.text).text,
                        result.text
                    );
                    assert_eq!(
                        canonicalize_with_options(&result.text, &options()).text,
                        result.text
                    );
                } else {
                    assert!(
                        result
                            .errors
                            .iter()
                            .any(|error| error.code == "SYNTAX_ERROR")
                    );
                    assert!(result.text.is_empty());
                }
            }
        }
        // Type-only transport descriptors retain numeric clarifiers on each
        // valid nested type; canonicalization normalizes those numeric values.
        assert_eq!(
            super::super::normalize_datatype("custom<child[1.00]>[1.00]"),
            "custom<child[1.0]>[1.0]"
        );
        assert_eq!(
            format_datatype("custom<child[1.00]>[1.00]").expect("format"),
            "custom<child[1.0]>[1.0]"
        );
    }

    #[test]
    fn native_parsers_project_numeric_clarifiers_exactly_like_value_numbers() {
        let fixtures: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../../test-fixtures/numeric-clarifiers.json"
        ))
        .expect("fixtures");
        for fixture in fixtures.as_array().expect("fixture array") {
            let raw = fixture["raw"].as_str().expect("raw");
            let normalized = fixture["normalized"].as_str().expect("normalized");
            let source = format!("x:custom[{raw}]={raw}");
            for result in [
                aeon_core::compile(&source, aeon_core::CompileOptions::default()),
                aeon_core::compile_sofia(&source, aeon_core::CompileOptions::default()),
            ] {
                assert!(result.errors.is_empty(), "{raw}: {:?}", result.errors);
                let events = aeon_core::project_portable_events(&result.events);
                assert_eq!(events[0].value.as_deref(), Some(normalized));
                assert_eq!(events[0].clarifiers.len(), 1);
                assert_eq!(events[0].clarifiers[0].value, normalized);
                assert_eq!(
                    events[0].clarifiers[0].kind,
                    aes_telex::ClarifierKind::NumberLiteral
                );
            }
        }
    }

    #[test]
    fn numeric_clarifiers_use_value_number_rules_in_every_head_context() {
        let fixtures: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../../test-fixtures/numeric-clarifiers.json"
        ))
        .expect("numeric clarifier fixtures");
        for fixture in fixtures.as_array().expect("fixture array") {
            let raw = fixture["raw"].as_str().expect("raw");
            let normalized = fixture["normalized"].as_str().expect("normalized");
            for source in [
                format!("x:custom[{raw}]={raw}"),
                format!("x={{n:custom[{raw}]={raw}}}"),
                format!("x@{{n:custom[{raw}]={raw}}}=0"),
                format!("x=[:custom[{raw}]={raw}]"),
                format!("x=(:custom[{raw}]={raw})"),
                format!("<x(:custom[{raw}]={raw})>"),
                format!("x:list<custom[{raw}]>=[{raw}]"),
                format!("aeon:header={{x:custom[{raw}]={raw}}}"),
            ] {
                let output = canonical(&source);
                assert!(
                    output.contains(&format!("custom[{normalized}]")),
                    "{output}"
                );
                let historical = legacy(&source);
                assert!(historical.errors.is_empty(), "{:?}", historical.errors);
                assert!(
                    historical.text.contains(&format!("custom[{normalized}]")),
                    "{}",
                    historical.text
                );
                assert_eq!(legacy(&historical.text).text, historical.text);
            }
        }
        let mut limits = options();
        limits.limits.max_clarifier_values = 3;
        let result = canonicalize_with_options(
            r#"x:custom["9007199254740993",9007199254740993,1.00]=0"#,
            &limits,
        );
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert!(
            result
                .text
                .contains(r#"custom["9007199254740993", 9007199254740993, 1.0]"#)
        );
    }

    #[test]
    fn lexical_ordering_preserves_head_and_separator_literal_kinds() {
        for (source, suffix) in [
            (r#""aeon":custom=1"#, "\"aeon\":custom = 1\n"),
            (r#"a@{"aeon":custom=1}=0"#, "a@{\"aeon\":custom = 1} = 0\n"),
            (r#"<"aeon":custom>"#, "<\"aeon\":custom>\n"),
            (r#"v=^'a.["foo"]'"#, "v = ^'a.[\"foo\"]'\n"),
        ] {
            let legacy = legacy(source);
            assert!(legacy.errors.is_empty(), "{:?}", legacy.errors);
            assert!(legacy.text.ends_with(suffix), "{}", legacy.text);
            assert_eq!(legacy.text, canonical(source));
        }
    }

    #[test]
    fn scope_identity_is_namespaced_and_missing_plans_fail_closed() {
        assert_ne!(ScopeIdentity::Bindings(7), ScopeIdentity::Attributes(7));
        let authored =
            aeon_core::legacy::parse_document("a@{z=1,b=~a.@.z}={x=1}", &options().limits)
                .expect("authored");
        let (_, mut body) = convert_document(&authored).expect("converted");
        let mut index = Index::build(&[], &body);
        let mut orders = index.plan(100).expect("plan");
        orders.remove(&attribute_identity(&body[0].attributes));
        assert_eq!(
            apply_bindings(&mut body, &orders)
                .expect_err("missing metadata scope")
                .code,
            "CANONICAL_ORDERING_CONFLICT"
        );
    }

    #[test]
    fn cyclic_scope_has_no_successful_order() {
        let mut index = Index::default();
        let scope = index.scope(ScopeIdentity::Bindings(1), vec!["a".into(), "b".into()]);
        index.scopes[scope].successors = vec![HashSet::from([1]), HashSet::from([0])];
        index.scopes[scope].indegree = vec![1, 1];
        assert_eq!(
            index.plan(100).expect_err("cycle").code,
            "CANONICAL_ORDERING_CONFLICT"
        );
    }

    #[test]
    fn metadata_availability_and_external_targets_do_not_create_artificial_cycles() {
        for source in [
            "a@{z=1,b=~a.@.z}=~>a.@.b",
            "a@{z@{x=1}=~a.@.z.@.x,b=~a.@.z}=0",
            "z={leaf=1}\ny={z={leaf=2},b={d={copy=~y.z.leaf},c={copy=~z.leaf}}}\na=~y.b.d.copy",
            "z={leaf=1}\ny={z={leaf=2},b={d={copy=~y},c={copy=~y.b}}}\na=~y.b.d.copy",
            "z=1\na@{z=0,b=~z,a=0}=0",
            "a=[@{z={leaf=1}}=~a[0].@.z.leaf,2]\nb=~a[1]",
            "a=(@{z=1}=~>a[0].@.z,2)\nb=~a[1]",
            "<a(@{z=1}=~a[0].@.z,2)>\nb=~a[1]",
        ] {
            canonical(source);
        }
    }

    #[test]
    fn reference_rejection_is_authored_not_repaired_by_sorting_or_default_header() {
        for (source, code) in [
            ("z=~a\na=7", "FORWARD_REFERENCE"),
            ("a={b=~a.z,z=1}", "FORWARD_REFERENCE"),
            ("a@{b=~a.@.z,z=1}=0", "FORWARD_REFERENCE"),
            ("a=~missing", "MISSING_REFERENCE_TARGET"),
            ("a=~a", "SELF_REFERENCE"),
            ("a@{x=~a}=0", "SELF_REFERENCE"),
            ("a=~[\"aeon:version\"]", "MISSING_REFERENCE_TARGET"),
            ("<a@{b=~a.@.z,z=1}>", "FORWARD_REFERENCE"),
            ("<a@{meta={copy=~a}}>", "SELF_REFERENCE"),
            ("a=[~a]", "SELF_REFERENCE"),
            (
                "aeon:version=1\na=~[\"aeon:version\"]\n\"aeon:version\"=2",
                "FORWARD_REFERENCE",
            ),
            (
                "aeon:header={x@{hidden=1}={leaf=2}}\n\"aeon:x\"=0\na=~[\"aeon:x\"].@.hidden",
                "MISSING_REFERENCE_TARGET",
            ),
        ] {
            let result = canonicalize_with_options(source, &options());
            assert_eq!(result.text, "", "{source}");
            assert_eq!(
                result
                    .errors
                    .iter()
                    .map(|error| error.code.as_str())
                    .collect::<Vec<_>>(),
                [code],
                "{source}"
            );
        }
    }

    #[test]
    fn header_only_targets_are_unavailable_to_canonical_ordering() {
        for source in [
            "aeon:header={x={leaf=1}}\n\"aeon:x\"=2\ncopy=~[\"aeon:x\"].leaf",
            "aeon:header={x={leaf@{meta=1}=2}}\n\"aeon:x\"=0\na=~[\"aeon:x\"].leaf.@.meta",
            "aeon:header={x=[@{meta=1}=2]}\n\"aeon:x\"=0\na=~[\"aeon:x\"][0].@.meta",
            "aeon:header={z={leaf=1},b=~[\"aeon:z\"].leaf}\n\"aeon:z\"=2",
        ] {
            let result = canonicalize_with_options(source, &self::options());
            assert!(result.text.is_empty());
            assert_eq!(
                result.errors[0].code, "MISSING_REFERENCE_TARGET",
                "{source}"
            );
        }
        canonical(
            "aeon:header={x={leaf@{meta=1}=2}}\n\"aeon:x\"={leaf@{meta=3}=4}\na=~[\"aeon:x\"].leaf.@.meta",
        );
    }

    #[test]
    fn literal_families_identities_and_nonreference_payloads_are_retained() {
        let output = canonical(
            "aeon:header={}\na:custom=|~missing|\nb:prose=>`line\nnext`\nc=2024-02-29T23:59:60.1234567890123\nd=`ordinary`\ne=^~missing\nf=$.missing\n<z\\TARGET\\@{meta\\META\\=1, x=2}>\ny\\REF\\=~>z.@.meta",
        );
        assert!(output.contains("a:custom = |~missing|"));
        assert!(output.contains("b:prose = >`"));
        assert!(output.contains("d = \"ordinary\""));
        assert!(output.contains("<z\\TARGET\\@{meta\\META\\ = 1, x = 2}>"));
        // Node heads rendered inside inline metadata also retain identity.
        assert!(canonical("a@{<m\\HEAD\\>}=0").contains("<m\\HEAD\\>"));
        canonical("aeon:profile=\"aeon.gp.profile.v1\"\na=23:59:60.123456789012345\nb:custom=|x|");
    }

    #[test]
    fn unicode_scalars_and_control_selector_escaping_are_exact() {
        let output = canonical("\"😀\"=0\n\"\u{e000}\"=0\n\"é\"=0\n\"é\"=0\naa=0\na=0\nA=0");
        let parsed = aeon_core::legacy::parse_document(&output, &options().limits)
            .expect("canonical source");
        assert_eq!(
            parsed
                .iter()
                .filter(|entry| !entry.is_header)
                .map(|entry| entry.key.as_str())
                .collect::<Vec<_>>(),
            ["A", "a", "aa", "é", "é", "\u{e000}", "😀"]
        );
        for character in ["\n", "\r", "\t", "\0", "\u{b}", "\u{1f}", "\"", "\\", "😀"] {
            let key = format!(
                "\"{}\"",
                super::super::escape_string(&format!("z{character}key"))
            );
            for source in [
                format!("{key}=1\na=~[{key}]"),
                format!("holder@{{{key}=1}}=0\na=~>holder.@.[{key}]"),
                format!("holder@{{meta={{{key}=1,a=~holder.@.meta.[{key}]}}}}=0"),
            ] {
                canonical(&source);
            }
        }
    }

    #[test]
    fn edge_budget_deduplicates_and_fails_closed() {
        let mut options = options();
        options.max_ordering_edges = 1;
        assert!(
            canonicalize_with_options("z=1\na={b=~z,c=~>z}", &options)
                .errors
                .is_empty()
        );
        options.max_ordering_edges = 0;
        assert!(
            canonicalize_with_options("z=1\na=0", &options)
                .errors
                .is_empty()
        );
        for source in ["z=1\na=~z", "outer={z=1,b=~outer.z}"] {
            let result = canonicalize_with_options(source, &options);
            assert_eq!(result.text, "");
            assert_eq!(result.errors[0].code, "CANONICAL_ORDERING_LIMIT_EXCEEDED");
        }
    }

    #[test]
    fn parse_limits_and_unrepresentable_header_heads_fail_closed() {
        let mut options = options();
        options.limits.max_input_bytes = Some(2);
        let result = canonicalize_with_options("z=1", &options);
        assert!(result.text.is_empty() && !result.errors.is_empty());
        let result = canonicalize_with_options(
            "a@{z@{x=1}=1}=0",
            &CanonicalizeOptions {
                ordering: CanonicalOrdering::ReferenceSafeV1,
                ..CanonicalizeOptions::default()
            },
        );
        assert!(result.text.is_empty() && !result.errors.is_empty());
        let result = canonicalize_with_options("aeon:header@{meta=1}={}", &self::options());
        assert_eq!(result.text, "");
        assert_eq!(result.errors[0].code, "CANONICAL_ORDERING_CONFLICT");
        for source in [
            "aeon:header={}\naeon:version=1\na=0",
            "a=0\naeon:header={}",
            "a@{m=[{z=1,z=2}]}=0",
            "a=23::59",
        ] {
            let result = canonicalize_with_options(source, &self::options());
            assert!(
                result.text.is_empty() && !result.errors.is_empty(),
                "{source}: {result:?}"
            );
        }
    }

    #[test]
    fn canonical_ordering_keeps_late_aeon_binding_in_body() {
        let source = "aeon:header={}\nz=0\naeon:version=1";
        let expected = "aeon:header = {\n}\n\"aeon\":version = 1\nz = 0\n";

        assert_eq!(canonical(source), expected);
        let lexical = legacy(source);
        assert!(lexical.errors.is_empty(), "{:?}", lexical.errors);
        assert_eq!(lexical.text, expected);
    }

    #[test]
    fn every_four_entry_dag_converges_to_independent_lexical_minimum() {
        fn permutations(values: &mut [usize], start: usize, result: &mut Vec<Vec<usize>>) {
            if start == values.len() {
                result.push(values.to_vec());
                return;
            }
            for index in start..values.len() {
                values.swap(start, index);
                permutations(values, start + 1, result);
                values.swap(start, index);
            }
        }
        let mut all = Vec::new();
        permutations(&mut [0, 1, 2, 3], 0, &mut all);
        let pairs = [(0, 1), (0, 2), (0, 3), (1, 2), (1, 3), (2, 3)];
        let keys = ["a", "b", "c", "d"];
        let mut checked = 0;
        for mask in 0..64 {
            let edges: Vec<_> = pairs
                .iter()
                .enumerate()
                .filter(|(index, _)| mask & (1 << index) != 0)
                .map(|(_, edge)| *edge)
                .collect();
            let legal: Vec<_> = all
                .iter()
                .filter(|order| {
                    edges.iter().all(|(a, b)| {
                        order.iter().position(|x| x == a) < order.iter().position(|x| x == b)
                    })
                })
                .collect();
            let minimum = legal.iter().min().expect("acyclic");
            let expected: Vec<_> = minimum.iter().map(|&index| keys[index]).collect();
            for authored in legal {
                let source = authored
                    .iter()
                    .map(|&index| {
                        let refs = edges
                            .iter()
                            .filter(|(_, to)| *to == index)
                            .map(|(from, _)| format!("~{}", keys[*from]))
                            .collect::<Vec<_>>();
                        format!(
                            "{}={}",
                            keys[index],
                            if refs.is_empty() {
                                "0".to_owned()
                            } else {
                                format!("[{}]", refs.join(","))
                            }
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                let output = canonical(&source);
                let parsed = aeon_core::legacy::parse_document(&output, &options().limits)
                    .expect("canonical syntax");
                assert_eq!(
                    parsed
                        .iter()
                        .filter(|binding| !binding.is_header)
                        .map(|binding| binding.key.as_str())
                        .collect::<Vec<_>>(),
                    expected,
                    "{source}"
                );
                checked += 1;
            }
        }
        assert_eq!(checked, 315);
    }
}
