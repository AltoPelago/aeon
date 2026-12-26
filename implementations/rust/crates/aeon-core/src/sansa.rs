pub use crate::sansa_path::MAX_POSITION_INDEX as SANSA_MAX_POSITION_INDEX;
use crate::sansa_path::{
    MemberContext, PositionIndexError, StructuralCursor, StructuralStep, parse_dot_step,
    parse_position_index, parse_position_step,
};
mod property_address;
pub use sansa_runtime::address::PropertyName as SansaPropertyName;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SansaAddress {
    pub root: SansaRoot,
    pub selectors: Vec<SansaSelector>,
    pub qualifier_expression: Option<QualifierExpression>,
    pub is_exact: bool,
    pub canonical: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SansaRoot {
    Absolute,
    Contextual,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SansaSelector {
    PropertyFilter {
        property: SansaPropertyName,
        value: String,
    },
    ChildIdentity {
        identity: String,
    },
    Member {
        name: String,
        quoted: bool,
    },
    Position {
        index: usize,
    },
    PositionRange {
        start: Option<usize>,
        end: Option<usize>,
    },
    Parent,
    AttributeSpace,
    LocalSpace {
        name: String,
    },
    DirectExpansion,
    DescendantExpansion,
    NamePattern {
        pattern: String,
    },
    SemanticTypeFilter {
        name: String,
    },
    RepresentationKindFilter {
        name: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QualifierExpression {
    pub terms: Vec<QualifierTerm>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct QualifierTerm {
    pub name: String,
    pub parameters: Vec<QualifierTerm>,
    pub parameter_groups: Vec<Vec<QualifierTerm>>,
    pub arguments: Vec<QualifierArgument>,
}

impl Clone for QualifierTerm {
    fn clone(&self) -> Self {
        let mut nodes = vec![(self, Vec::<usize>::new(), Vec::<Vec<usize>>::new())];
        let mut next = 0;
        while next < nodes.len() {
            let source = nodes[next].0;
            let mut parameters = Vec::new();
            for child in &source.parameters {
                parameters.push(nodes.len());
                nodes.push((child, Vec::new(), Vec::new()));
            }
            let mut groups = Vec::new();
            for group in &source.parameter_groups {
                let mut children = Vec::new();
                for child in group {
                    children.push(nodes.len());
                    nodes.push((child, Vec::new(), Vec::new()));
                }
                groups.push(children);
            }
            nodes[next].1 = parameters;
            nodes[next].2 = groups;
            next += 1;
        }
        let mut built: Vec<Option<Self>> = (0..nodes.len()).map(|_| None).collect();
        for (index, (source, parameters, groups)) in nodes.into_iter().enumerate().rev() {
            built[index] = Some(Self {
                name: source.name.clone(),
                parameters: parameters
                    .into_iter()
                    .map(|id| built[id].take().expect("cloned parameter"))
                    .collect(),
                parameter_groups: groups
                    .into_iter()
                    .map(|group| {
                        group
                            .into_iter()
                            .map(|id| built[id].take().expect("cloned child"))
                            .collect()
                    })
                    .collect(),
                arguments: source.arguments.clone(),
            });
        }
        built[0].take().expect("cloned root")
    }
}

// Property addresses can contain deeply nested, canonically bounded qualifiers.
// Release their owned edges iteratively, including the legacy parameters field.
impl Drop for QualifierTerm {
    fn drop(&mut self) {
        let mut pending = std::mem::take(&mut self.parameters);
        for group in std::mem::take(&mut self.parameter_groups) {
            pending.extend(group);
        }
        while let Some(mut term) = pending.pop() {
            pending.append(&mut term.parameters);
            for group in std::mem::take(&mut term.parameter_groups) {
                pending.extend(group);
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QualifierArgument {
    Token(String),
    Number(String),
    Quoted(String),
}

#[derive(Clone, PartialEq, Eq)]
pub struct SansaParseError {
    pub code: String,
    pub message: String,
    pub index: usize,
    pub limit_kind: Option<&'static str>,
    pub limit: Option<usize>,
    pub observed: Option<usize>,
}

impl std::fmt::Debug for SansaParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut fields = f.debug_struct("SansaParseError");
        fields
            .field("code", &self.code)
            .field("message", &self.message)
            .field("index", &self.index);
        if self.limit_kind.is_some() {
            fields.field("limit_kind", &self.limit_kind);
        }
        if self.limit.is_some() {
            fields.field("limit", &self.limit);
        }
        if self.observed.is_some() {
            fields.field("observed", &self.observed);
        }
        fields.finish()
    }
}

impl SansaParseError {
    fn new(message: impl Into<String>, index: usize, code: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            index,
            limit_kind: None,
            limit: None,
            observed: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SansaResolveBinding {
    pub address: Option<String>,
    /// Opaque structural occurrence identity supplied by the host namespace.
    pub identity: Option<String>,
    /// Structural identity metadata, distinct from opaque occurrence identity.
    pub structural_identity: Option<String>,
    pub name: Option<String>,
    pub key: Option<String>,
    pub index: Option<usize>,
    pub semantic_type: Option<String>,
    pub datatype: Option<String>,
    pub representation_kind: Option<String>,
    pub kind: Option<String>,
    pub value_type: Option<String>,
    pub children: Vec<SansaResolveBinding>,
    pub parent: Option<Box<SansaResolveBinding>>,
    pub attribute_space: Option<Box<SansaResolveBinding>>,
    pub attributes: Option<Box<SansaResolveBinding>>,
    pub local_spaces: Vec<(String, SansaResolveBinding)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SansaResolveNamespace {
    pub root: SansaResolveBinding,
    pub contextual_root: Option<SansaResolveBinding>,
    pub supports_attribute_space: bool,
    pub supports_structural_identity: bool,
    pub supports_parent_traversal: bool,
    pub supports_local_space: bool,
}

impl SansaResolveNamespace {
    #[must_use]
    pub fn new(root: SansaResolveBinding) -> Self {
        Self {
            root,
            contextual_root: None,
            supports_attribute_space: true,
            supports_structural_identity: false,
            supports_parent_traversal: false,
            supports_local_space: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SansaResolveOptions {
    pub contextual_root: Option<SansaResolveBinding>,
    pub max_identity_inspections: usize,
    pub max_bindings: Option<usize>,
}
impl Default for SansaResolveOptions {
    fn default() -> Self {
        Self {
            contextual_root: None,
            max_identity_inspections: 10_000,
            max_bindings: None,
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct SansaResolveDiagnostic {
    /// Selected structural identity for unsupported or ambiguous identity selection.
    pub identity: Option<String>,
    /// Configured identity inspection ceiling, when exceeded.
    pub limit: Option<usize>,
    /// First inspection beyond the identity ceiling (limit + 1).
    pub observed: Option<usize>,
    pub code: String,
    pub message: String,
    pub index: Option<usize>,
    pub selector_index: Option<usize>,
}

// Keep ordinary diagnostic Debug observations stable when optional identity context is absent.
impl std::fmt::Debug for SansaResolveDiagnostic {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut out = f.debug_struct("SansaResolveDiagnostic");
        out.field("code", &self.code);
        out.field("message", &self.message);
        out.field("index", &self.index);
        out.field("selector_index", &self.selector_index);
        if self.identity.is_some() {
            out.field("identity", &self.identity);
        }
        if self.limit.is_some() {
            out.field("limit", &self.limit);
        }
        if self.observed.is_some() {
            out.field("observed", &self.observed);
        }
        out.finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SansaResolveOutput {
    pub ok: bool,
    pub bindings: Vec<SansaResolveBinding>,
    pub errors: Vec<SansaResolveDiagnostic>,
    pub diagnostics: Vec<SansaResolveDiagnostic>,
}

#[must_use]
pub fn render_address(address: &SansaAddress) -> String {
    let mut output = match address.root {
        SansaRoot::Absolute => String::from("$"),
        SansaRoot::Contextual => String::from("?"),
    };

    for selector in &address.selectors {
        match selector {
            SansaSelector::PropertyFilter { property, value } => {
                output.push('&');
                output.push_str(property.as_str());
                output.push('(');
                output.push_str(&quote_payload(value));
                output.push(')');
            }
            SansaSelector::ChildIdentity { identity } => {
                output.push_str(".\\");
                output.push_str(identity);
                output.push('\\');
            }
            SansaSelector::Member { name, .. } if is_identifier(name) => {
                output.push('.');
                output.push_str(name);
            }
            SansaSelector::Member { name, .. } => {
                output.push_str(".[");
                output.push_str(&quote_payload(name));
                output.push(']');
            }
            SansaSelector::Position { index } => {
                output.push('[');
                output.push_str(&index.to_string());
                output.push(']');
            }
            SansaSelector::PositionRange { start, end } => {
                output.push('[');
                if let Some(start) = start {
                    output.push_str(&start.to_string());
                }
                output.push_str("..");
                if let Some(end) = end {
                    output.push_str(&end.to_string());
                }
                output.push(']');
            }
            SansaSelector::Parent => output.push_str(".^"),
            SansaSelector::AttributeSpace => output.push_str(".@"),
            SansaSelector::LocalSpace { name } => {
                output.push_str(".<");
                output.push_str(&quote_payload(name));
                output.push('>');
            }
            SansaSelector::DirectExpansion => output.push_str(".*"),
            SansaSelector::DescendantExpansion => output.push_str(".**"),
            SansaSelector::NamePattern { pattern } => {
                output.push_str(".(");
                output.push_str(&quote_payload(pattern));
                output.push(')');
            }
            SansaSelector::SemanticTypeFilter { name } => {
                output.push('#');
                output.push_str(name);
            }
            SansaSelector::RepresentationKindFilter { name } => {
                output.push('%');
                output.push_str(name);
            }
        }
    }

    if let Some(expression) = &address.qualifier_expression {
        output.push(':');
        output.push_str(&render_qualifier_expression(expression));
    }

    output
}

#[must_use]
pub fn render_qualifier_expression(expression: &QualifierExpression) -> String {
    expression
        .terms
        .iter()
        .map(render_qualifier_term)
        .collect::<Vec<_>>()
        .join("|")
}

#[must_use]
pub fn render_qualifier_term(term: &QualifierTerm) -> String {
    enum Part<'a> {
        Term(&'a QualifierTerm),
        Argument(&'a QualifierArgument),
        Text(&'static str),
    }
    let mut output = String::new();
    let mut pending = vec![Part::Term(term)];
    while let Some(part) = pending.pop() {
        match part {
            Part::Text(text) => output.push_str(text),
            Part::Argument(argument) => output.push_str(&render_qualifier_argument(argument)),
            Part::Term(term) => {
                output.push_str(&term.name);
                if !term.arguments.is_empty() {
                    pending.push(Part::Text("]"));
                    for (index, argument) in term.arguments.iter().enumerate().rev() {
                        pending.push(Part::Argument(argument));
                        if index > 0 {
                            pending.push(Part::Text(","));
                        }
                    }
                    pending.push(Part::Text("["));
                }
                for group in term.parameter_groups.iter().rev() {
                    pending.push(Part::Text(">"));
                    for (index, child) in group.iter().enumerate().rev() {
                        pending.push(Part::Term(child));
                        if index > 0 {
                            pending.push(Part::Text(","));
                        }
                    }
                    pending.push(Part::Text("<"));
                }
            }
        }
    }
    output
}

#[must_use]
pub fn render_qualifier_argument(argument: &QualifierArgument) -> String {
    match argument {
        QualifierArgument::Token(value) => value.clone(),
        QualifierArgument::Number(value) => value.clone(),
        QualifierArgument::Quoted(value) => quote_payload(value),
    }
}

pub fn parse_address(input: &str) -> Result<SansaAddress, SansaParseError> {
    if property_address::has_syntax(input) {
        return property_address::parse(input);
    }
    AddressParser::new(input).parse()
}

#[must_use]
pub fn resolve_address(
    input: &str,
    namespace: &SansaResolveNamespace,
    options: &SansaResolveOptions,
) -> SansaResolveOutput {
    match parse_address(input) {
        Ok(address) => resolve_valid_address(&address, namespace, options),
        Err(error) => SansaResolveOutput {
            ok: false,
            bindings: Vec::new(),
            errors: vec![SansaResolveDiagnostic {
                code: error.code,
                message: error.message,
                index: Some(error.index),
                selector_index: None,
                identity: None,
                limit: error.limit,
                observed: error.observed,
            }],
            diagnostics: Vec::new(),
        },
    }
}

#[must_use]
pub fn resolve_parsed_address(
    address: &SansaAddress,
    namespace: &SansaResolveNamespace,
    options: &SansaResolveOptions,
) -> SansaResolveOutput {
    if property_address::has_selector(address) {
        if !property_address::bounded(address) {
            return identity_failure(
                "SANSA_RESOLVE_INVALID_ADDRESS",
                "Invalid property address AST",
                None,
            );
        }
        let Ok(normalized) = parse_address(&render_address(address)) else {
            return identity_failure(
                "SANSA_RESOLVE_INVALID_ADDRESS",
                "Invalid property address AST",
                None,
            );
        };
        return resolve_valid_address(&normalized, namespace, options);
    }
    let normalized;
    let has_identity = address
        .selectors
        .iter()
        .any(|s| matches!(s, SansaSelector::ChildIdentity { .. }));
    let address = if has_identity {
        if !identity_ast_bounded(address) {
            return identity_failure(
                "SANSA_RESOLVE_INVALID_ADDRESS",
                "Invalid identity address AST",
                None,
            );
        }
        normalized = match parse_address(&render_address(address)) {
            Ok(a) => a,
            Err(_) => {
                return identity_failure(
                    "SANSA_RESOLVE_INVALID_ADDRESS",
                    "Invalid identity address AST",
                    None,
                );
            }
        };
        &normalized
    } else {
        address
    };
    resolve_valid_address(address, namespace, options)
}
fn resolve_valid_address(
    address: &SansaAddress,
    namespace: &SansaResolveNamespace,
    options: &SansaResolveOptions,
) -> SansaResolveOutput {
    if let Some(index) = address
        .selectors
        .iter()
        .position(|s| matches!(s, SansaSelector::PropertyFilter { .. }))
    {
        // This legacy reduced namespace has no authoritative facet. Check its
        // root without cloning the graph, then deny before any navigation.
        if address.root == SansaRoot::Contextual
            && options.contextual_root.is_none()
            && namespace.contextual_root.is_none()
        {
            return identity_failure(
                "SANSA_RESOLVE_UNSUPPORTED_CONTEXTUAL_ROOT",
                "Contextual root requires a contextualRoot binding",
                None,
            );
        }
        return identity_failure(
            "SANSA_RESOLVE_UNSUPPORTED_PROPERTY_SCOPE",
            "Legacy namespace does not expose authoritative properties",
            Some(index),
        );
    }
    let has_identity = address
        .selectors
        .iter()
        .any(|s| matches!(s, SansaSelector::ChildIdentity { .. }));
    let Some(root) = resolve_root(&address.root, namespace, options) else {
        return SansaResolveOutput {
            ok: false,
            bindings: Vec::new(),
            errors: vec![resolve_error(
                "SANSA_RESOLVE_UNSUPPORTED_CONTEXTUAL_ROOT",
                "Contextual root requires a contextualRoot binding",
                None,
            )],
            diagnostics: Vec::new(),
        };
    };

    if has_identity && !namespace.supports_structural_identity {
        let (index, identity) = address
            .selectors
            .iter()
            .enumerate()
            .find_map(|(index, selector)| {
                if let SansaSelector::ChildIdentity { identity } = selector {
                    Some((index, identity))
                } else {
                    None
                }
            })
            .expect("has_identity guarantees an identity selector");
        let mut output = identity_failure(
            "SANSA_RESOLVE_UNSUPPORTED_IDENTITY",
            "Namespace does not expose structural identity inspection",
            Some(index),
        );
        output.errors[0].identity = Some(identity.clone());
        return output;
    }
    let mut inspected = 0usize;
    if options.max_bindings == Some(0) && address.selectors.is_empty() {
        return identity_failure(
            "SANSA_RESOLVE_BINDING_LIMIT_EXCEEDED",
            "Resolve binding limit exceeded",
            None,
        );
    }
    let mut current = vec![root];
    for (selector_index, selector) in address.selectors.iter().enumerate() {
        match apply_resolve_selector(
            selector,
            &current,
            namespace,
            selector_index,
            options,
            &mut inspected,
        ) {
            Ok(selected) => {
                current = selected;
                if options
                    .max_bindings
                    .is_some_and(|limit| current.len() > limit)
                {
                    return identity_failure(
                        "SANSA_RESOLVE_BINDING_LIMIT_EXCEEDED",
                        "Resolve binding limit exceeded",
                        Some(selector_index),
                    );
                }
                if current.is_empty() {
                    break;
                }
            }
            Err(error) => {
                return SansaResolveOutput {
                    ok: false,
                    bindings: Vec::new(),
                    errors: vec![error],
                    diagnostics: Vec::new(),
                };
            }
        }
    }

    SansaResolveOutput {
        ok: true,
        bindings: current,
        errors: Vec::new(),
        diagnostics: Vec::new(),
    }
}

fn resolve_root(
    root: &SansaRoot,
    namespace: &SansaResolveNamespace,
    options: &SansaResolveOptions,
) -> Option<SansaResolveBinding> {
    match root {
        SansaRoot::Absolute => Some(namespace.root.clone()),
        SansaRoot::Contextual => options
            .contextual_root
            .clone()
            .or_else(|| namespace.contextual_root.clone()),
    }
}

fn apply_resolve_selector(
    selector: &SansaSelector,
    bindings: &[SansaResolveBinding],
    namespace: &SansaResolveNamespace,
    selector_index: usize,
    options: &SansaResolveOptions,
    inspected: &mut usize,
) -> Result<Vec<SansaResolveBinding>, SansaResolveDiagnostic> {
    match selector {
        SansaSelector::PropertyFilter { .. } => Err(resolve_error(
            "SANSA_RESOLVE_UNSUPPORTED_PROPERTY_SCOPE",
            "Legacy namespace has no property facet",
            Some(selector_index),
        )),
        SansaSelector::ChildIdentity { identity } => {
            let mut out = Vec::new();
            for parent in bindings {
                let mut selected = None;
                for child in &parent.children {
                    if *inspected >= options.max_identity_inspections {
                        let mut error = resolve_error(
                            "SANSA_RESOLVE_IDENTITY_LIMIT_EXCEEDED",
                            "Identity inspection limit exceeded",
                            Some(selector_index),
                        );
                        error.limit = Some(options.max_identity_inspections);
                        error.observed = Some(inspected.saturating_add(1));
                        return Err(error);
                    }
                    *inspected += 1;
                    if child
                        .structural_identity
                        .as_deref()
                        .is_some_and(|s| !valid_identity(s))
                    {
                        return Err(resolve_error(
                            "SANSA_RESOLVE_INVALID_IDENTITY",
                            "Adapter returned an invalid structural identity",
                            Some(selector_index),
                        ));
                    }
                    if child.structural_identity.as_deref() == Some(identity) {
                        if selected.is_some() {
                            let mut error = resolve_error(
                                "SANSA_RESOLVE_AMBIGUOUS_IDENTITY",
                                "Multiple children have the selected identity",
                                Some(selector_index),
                            );
                            error.identity = Some(identity.clone());
                            return Err(error);
                        }
                        selected = Some(child.clone());
                    }
                }
                if let Some(child) = selected {
                    out.push(child);
                }
                if options.max_bindings.is_some_and(|limit| out.len() > limit) {
                    return Err(resolve_error(
                        "SANSA_RESOLVE_BINDING_LIMIT_EXCEEDED",
                        "Resolve binding limit exceeded",
                        Some(selector_index),
                    ));
                }
            }
            Ok(out)
        }

        SansaSelector::Member { name, .. } => Ok(bindings
            .iter()
            .flat_map(|binding| select_member(binding, name))
            .collect()),
        SansaSelector::Position { index } => Ok(bindings
            .iter()
            .flat_map(|binding| select_position(binding, *index))
            .collect()),
        SansaSelector::PositionRange { start, end } => Ok(bindings
            .iter()
            .flat_map(|binding| select_position_range(binding, *start, *end))
            .collect()),
        SansaSelector::Parent => select_parents(bindings, namespace, selector_index),
        SansaSelector::DirectExpansion => Ok(bindings
            .iter()
            .flat_map(|binding| binding.children.clone())
            .collect()),
        SansaSelector::DescendantExpansion => {
            Ok(bindings.iter().flat_map(get_descendants).collect())
        }
        SansaSelector::NamePattern { pattern } => Ok(bindings
            .iter()
            .flat_map(|binding| {
                binding
                    .children
                    .iter()
                    .filter(|child| {
                        child
                            .name
                            .as_deref()
                            .or(child.key.as_deref())
                            .is_some_and(|name| glob_matches(pattern, name))
                    })
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .collect()),
        SansaSelector::SemanticTypeFilter { name } => Ok(bindings
            .iter()
            .filter(|binding| matches_semantic_type(binding, name))
            .cloned()
            .collect()),
        SansaSelector::RepresentationKindFilter { name } => Ok(bindings
            .iter()
            .filter(|binding| matches_representation_kind(binding, name))
            .cloned()
            .collect()),
        SansaSelector::AttributeSpace => {
            select_attribute_spaces(bindings, namespace, selector_index)
        }
        SansaSelector::LocalSpace { name } => {
            select_local_spaces(bindings, namespace, name, selector_index)
        }
    }
}

fn select_member(binding: &SansaResolveBinding, name: &str) -> Vec<SansaResolveBinding> {
    binding
        .children
        .iter()
        .filter(|child| child.name.as_deref().or(child.key.as_deref()) == Some(name))
        .cloned()
        .collect()
}

fn select_position(binding: &SansaResolveBinding, index: usize) -> Vec<SansaResolveBinding> {
    if let Some(indexed) = binding
        .children
        .iter()
        .find(|child| child.index == Some(index))
        .cloned()
    {
        return vec![indexed];
    }
    binding.children.get(index).cloned().into_iter().collect()
}

fn select_position_range(
    binding: &SansaResolveBinding,
    start: Option<usize>,
    end: Option<usize>,
) -> Vec<SansaResolveBinding> {
    let lower = start.unwrap_or(0);
    if matches!(end, Some(upper) if lower > upper) {
        return Vec::new();
    }
    binding
        .children
        .iter()
        .enumerate()
        .filter(|(ordinal, child)| {
            let position = child.index.unwrap_or(*ordinal);
            position >= lower
                && match end {
                    Some(upper) => position <= upper,
                    None => true,
                }
        })
        .map(|(_, child)| child.clone())
        .collect()
}

fn select_parents(
    bindings: &[SansaResolveBinding],
    namespace: &SansaResolveNamespace,
    selector_index: usize,
) -> Result<Vec<SansaResolveBinding>, SansaResolveDiagnostic> {
    if !namespace.supports_parent_traversal && !bindings.is_empty() {
        return Err(resolve_error(
            "SANSA_RESOLVE_UNSUPPORTED_PARENT",
            "The namespace does not expose parent traversal",
            Some(selector_index),
        ));
    }
    Ok(bindings
        .iter()
        .filter_map(|binding| binding.parent.as_deref().cloned())
        .collect())
}

fn get_descendants(binding: &SansaResolveBinding) -> Vec<SansaResolveBinding> {
    let mut output = Vec::new();
    for child in &binding.children {
        output.push(child.clone());
        output.extend(get_descendants(child));
    }
    output
}

fn select_attribute_spaces(
    bindings: &[SansaResolveBinding],
    namespace: &SansaResolveNamespace,
    selector_index: usize,
) -> Result<Vec<SansaResolveBinding>, SansaResolveDiagnostic> {
    if !namespace.supports_attribute_space && !bindings.is_empty() {
        return Err(resolve_error(
            "SANSA_RESOLVE_UNSUPPORTED_ATTRIBUTE_SPACE",
            "The namespace does not expose attribute address-space traversal",
            Some(selector_index),
        ));
    }
    Ok(bindings
        .iter()
        .filter_map(|binding| {
            binding
                .attribute_space
                .as_deref()
                .or(binding.attributes.as_deref())
                .cloned()
        })
        .collect())
}

fn select_local_spaces(
    bindings: &[SansaResolveBinding],
    namespace: &SansaResolveNamespace,
    name: &str,
    selector_index: usize,
) -> Result<Vec<SansaResolveBinding>, SansaResolveDiagnostic> {
    if !namespace.supports_local_space {
        return Err(resolve_error(
            "SANSA_RESOLVE_UNSUPPORTED_LOCAL_SPACE",
            format!("The namespace does not expose local address space '{name}'"),
            Some(selector_index),
        ));
    }
    Ok(bindings
        .iter()
        .filter_map(|binding| {
            binding
                .local_spaces
                .iter()
                .find(|(local_name, _)| local_name == name)
                .map(|(_, local_space)| local_space.clone())
        })
        .collect())
}

fn matches_semantic_type(binding: &SansaResolveBinding, expected: &str) -> bool {
    let actual = binding
        .semantic_type
        .as_deref()
        .or(binding.datatype.as_deref());
    actual.is_some_and(|actual| actual == expected || datatype_base_name(actual) == expected)
}

fn matches_representation_kind(binding: &SansaResolveBinding, expected: &str) -> bool {
    let actual = binding
        .representation_kind
        .as_deref()
        .or(binding.kind.as_deref())
        .or(binding.value_type.as_deref());
    actual.is_some_and(|actual| actual == expected || lower_first(actual) == expected)
}

fn resolve_error(
    code: impl Into<String>,
    message: impl Into<String>,
    selector_index: Option<usize>,
) -> SansaResolveDiagnostic {
    SansaResolveDiagnostic {
        code: code.into(),
        message: message.into(),
        index: None,
        selector_index,
        identity: None,
        limit: None,
        observed: None,
    }
}

fn datatype_base_name(datatype: &str) -> &str {
    let cut = [datatype.find('<'), datatype.find('[')]
        .into_iter()
        .flatten()
        .min()
        .unwrap_or(datatype.len());
    datatype[..cut].trim()
}

fn lower_first(value: &str) -> String {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    first.to_lowercase().chain(chars).collect()
}

fn glob_matches(pattern: &str, name: &str) -> bool {
    #[derive(Clone, Copy)]
    enum PatternToken {
        AnyMany,
        AnyOne,
        Literal(char),
    }

    let pattern_chars: Vec<char> = pattern.chars().collect();
    let mut pattern_tokens = Vec::new();
    let mut index = 0;
    while index < pattern_chars.len() {
        if pattern_chars[index] == '\\'
            && index + 1 < pattern_chars.len()
            && matches!(pattern_chars[index + 1], '*' | '?' | '\\')
        {
            pattern_tokens.push(PatternToken::Literal(pattern_chars[index + 1]));
            index += 2;
            continue;
        }
        pattern_tokens.push(match pattern_chars[index] {
            '*' => PatternToken::AnyMany,
            '?' => PatternToken::AnyOne,
            char => PatternToken::Literal(char),
        });
        index += 1;
    }

    let name_chars: Vec<char> = name.chars().collect();
    let mut dp = vec![vec![false; name_chars.len() + 1]; pattern_tokens.len() + 1];
    dp[0][0] = true;

    for p in 1..=pattern_tokens.len() {
        if matches!(pattern_tokens[p - 1], PatternToken::AnyMany) {
            dp[p][0] = dp[p - 1][0];
        }
    }

    for p in 1..=pattern_tokens.len() {
        for n in 1..=name_chars.len() {
            dp[p][n] = match pattern_tokens[p - 1] {
                PatternToken::AnyMany => dp[p - 1][n] || dp[p][n - 1],
                PatternToken::AnyOne => dp[p - 1][n - 1],
                PatternToken::Literal(char) => dp[p - 1][n - 1] && char == name_chars[n - 1],
            };
        }
    }

    dp[pattern_tokens.len()][name_chars.len()]
}

/// Parse only canonical AES data selectors. Never enter expression parsing.
/// Keep the parent as a prefix, without copying every intermediate path.
pub(crate) fn data_path_tail(path: &str) -> Option<(&str, SansaSelector)> {
    let mut parser = AddressParser::new(path);
    parser.consume('$').ok()?;
    let mut parent = parser.index;
    let mut last = None;
    while !parser.at_end() {
        let start = parser.index;
        let attribute = matches!(last, Some(SansaSelector::AttributeSpace));
        if !attribute {
            parent = start;
        }
        let step = match parser.peek()? {
            '.' => {
                parser.advance();
                structural_selector(parse_dot_step(&mut parser).ok()?)
            }
            '[' if last.is_some() && !attribute => parser.parse_position_selector().ok()?,
            _ => return None,
        };
        let segment = &path[start..parser.index];
        match &step {
            SansaSelector::Member { name, .. } if segment == crate::render_member_segment(name) => {
            }
            SansaSelector::Position { index } if segment == format!("[{index}]") => {}
            SansaSelector::AttributeSpace if last.is_some() && !attribute => {}
            _ => return None,
        }
        last = Some(step);
    }
    match last? {
        SansaSelector::AttributeSpace => None,
        step => Some((&path[..parent], step)),
    }
}

struct AddressParser<'a> {
    input: &'a str,
    index: usize,
}

fn structural_selector(step: StructuralStep) -> SansaSelector {
    match step {
        StructuralStep::Member { name, quoted } => SansaSelector::Member { name, quoted },
        StructuralStep::AttributeSpace => SansaSelector::AttributeSpace,
        StructuralStep::Position { index } => SansaSelector::Position { index },
        StructuralStep::PositionRange { start, end } => SansaSelector::PositionRange { start, end },
    }
}

impl StructuralCursor for AddressParser<'_> {
    type Error = SansaParseError;
    fn match_syntax(&mut self, ch: char) -> bool {
        self.match_char(ch)
    }
    fn member(&mut self, quoted: bool, _: MemberContext) -> Result<String, Self::Error> {
        if !quoted {
            return self.parse_identifier("member selector");
        }
        let name = self.parse_quoted_payload()?;
        Ok(name)
    }
    fn close_bracket(&mut self, _: MemberContext) -> Result<(), Self::Error> {
        self.consume(']')
    }
    fn optional_index(&mut self) -> Result<Option<usize>, Self::Error> {
        self.parse_optional_position_index()
    }
    fn match_range(&mut self) -> bool {
        if self.input[self.index..].starts_with("..") {
            self.index += 2;
            true
        } else {
            false
        }
    }
    fn missing_index(&self) -> Self::Error {
        SansaParseError::new(
            "Expected positional index",
            self.index,
            "SANSA_EXPECTED_INDEX",
        )
    }
    fn empty_range(&self) -> Self::Error {
        SansaParseError::new(
            "Position ranges must include a start or end index",
            self.index,
            "SANSA_EMPTY_POSITION_RANGE",
        )
    }
}

struct PositionCursor<'p, 'i> {
    parser: &'p mut AddressParser<'i>,
    selector_start: usize,
}
impl StructuralCursor for PositionCursor<'_, '_> {
    type Error = SansaParseError;
    fn match_syntax(&mut self, ch: char) -> bool {
        self.parser.match_syntax(ch)
    }
    fn member(&mut self, quoted: bool, context: MemberContext) -> Result<String, Self::Error> {
        self.parser.member(quoted, context)
    }
    fn close_bracket(&mut self, context: MemberContext) -> Result<(), Self::Error> {
        self.parser.close_bracket(context)
    }
    fn optional_index(&mut self) -> Result<Option<usize>, Self::Error> {
        self.parser.optional_index()
    }
    fn match_range(&mut self) -> bool {
        self.parser.match_range()
    }
    fn missing_index(&self) -> Self::Error {
        self.parser.missing_index()
    }
    fn empty_range(&self) -> Self::Error {
        SansaParseError::new(
            "Position ranges must include a start or end index",
            self.selector_start,
            "SANSA_EMPTY_POSITION_RANGE",
        )
    }
}

impl<'a> AddressParser<'a> {
    fn new(input: &'a str) -> Self {
        Self { input, index: 0 }
    }

    fn parse(&mut self) -> Result<SansaAddress, SansaParseError> {
        if self.input.is_empty() {
            self.fail("Expected SANSA address root", "SANSA_EMPTY_ADDRESS")?;
        }
        let root_char = self.peek();
        if root_char != Some('$') && root_char != Some('?') {
            self.fail(
                "Expected SANSA address root '$' or '?'",
                "SANSA_EXPECTED_ROOT",
            )?;
        }
        self.advance();

        let root = if root_char == Some('$') {
            SansaRoot::Absolute
        } else {
            SansaRoot::Contextual
        };
        let mut selectors = Vec::new();
        let mut qualifier_expression = None;

        while !self.at_end() {
            match self.peek() {
                Some(':') => {
                    self.advance();
                    if self.at_end() {
                        self.fail("Expected qualifier expression", "SANSA_EXPECTED_QUALIFIER")?;
                    }
                    qualifier_expression = Some(self.parse_qualifier_expression(None)?);
                    break;
                }
                Some('.') => selectors.push(self.parse_dot_selector()?),
                Some('[') => selectors.push(self.parse_position_selector()?),
                Some('#') => {
                    self.advance();
                    selectors.push(SansaSelector::SemanticTypeFilter {
                        name: self.parse_identifier("semantic type filter")?,
                    });
                }
                Some('%') => {
                    self.advance();
                    selectors.push(SansaSelector::RepresentationKindFilter {
                        name: self.parse_identifier("representation kind filter")?,
                    });
                }
                Some(ch) if is_layout(ch) => {
                    self.fail(
                        "Whitespace is not allowed inside a SANSA address",
                        "SANSA_UNEXPECTED_WHITESPACE",
                    )?;
                }
                Some(ch) => {
                    self.fail(
                        format!("Unexpected character '{ch}'"),
                        "SANSA_UNEXPECTED_CHARACTER",
                    )?;
                }
                None => break,
            }
        }

        self.expect_end()?;
        let is_exact = selectors.iter().all(is_exact_selector);
        let mut address = SansaAddress {
            root,
            selectors,
            qualifier_expression,
            is_exact,
            canonical: String::new(),
        };
        address.canonical = render_address(&address);
        Ok(address)
    }

    fn parse_dot_selector(&mut self) -> Result<SansaSelector, SansaParseError> {
        self.consume('.')?;
        if self.match_char('\\') {
            return self.parse_child_identity();
        }
        if self.match_char('^') {
            return Ok(SansaSelector::Parent);
        }
        if self.match_char('*') {
            if self.match_char('*') {
                return Ok(SansaSelector::DescendantExpansion);
            }
            return Ok(SansaSelector::DirectExpansion);
        }
        if self.match_char('<') {
            let name = self.parse_quoted_payload()?;
            if name.is_empty() {
                self.fail(
                    "Local address-space names must not be empty",
                    "SANSA_EMPTY_LOCAL_SPACE_NAME",
                )?;
            }
            self.consume('>')?;
            return Ok(SansaSelector::LocalSpace { name });
        }
        if self.match_char('(') {
            let pattern = self.parse_quoted_payload()?;
            self.consume(')')?;
            return Ok(SansaSelector::NamePattern { pattern });
        }
        Ok(structural_selector(parse_dot_step(self)?))
    }

    fn parse_child_identity(&mut self) -> Result<SansaSelector, SansaParseError> {
        let start = self.index;
        while let Some(ch) = self.peek() {
            if ch == '\\' {
                if self.index == start {
                    return Err(SansaParseError::new(
                        "Expected structural identity name",
                        self.index,
                        "SANSA_EXPECTED_IDENTITY",
                    ));
                }
                let identity = self.input[start..self.index].to_owned();
                self.advance();
                return Ok(SansaSelector::ChildIdentity { identity });
            }
            if !(ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-')) {
                return Err(SansaParseError::new(
                    "Expected structural identity name",
                    self.index,
                    "SANSA_EXPECTED_IDENTITY",
                ));
            }
            self.advance();
        }
        Err(SansaParseError::new(
            "Unterminated structural identity selector",
            self.index,
            "SANSA_UNTERMINATED_IDENTITY",
        ))
    }

    fn parse_position_selector(&mut self) -> Result<SansaSelector, SansaParseError> {
        self.consume('[')?;
        let selector_start = self.index;
        // A short-lived cursor records the range diagnostic's original offset.
        let mut cursor = PositionCursor {
            parser: self,
            selector_start,
        };
        Ok(structural_selector(parse_position_step(&mut cursor)?))
    }

    fn parse_optional_position_index(&mut self) -> Result<Option<usize>, SansaParseError> {
        let start = self.index;
        while self.peek().is_some_and(|ch| ch.is_ascii_digit()) {
            self.advance();
        }
        if self.index == start {
            return Ok(None);
        }
        let raw = &self.input[start..self.index];
        match parse_position_index(raw) {
            Ok(index) => Ok(Some(index)),
            Err(PositionIndexError::LeadingZero) => Err(SansaParseError::new(
                "Positional indexes must not contain leading zeroes",
                start,
                "SANSA_LEADING_ZERO_INDEX",
            )),
            Err(PositionIndexError::LimitExceeded) => Err(SansaParseError::new(
                format!(
                    "Position indexes must be less than or equal to {SANSA_MAX_POSITION_INDEX}"
                ),
                start,
                "SANSA_POSITION_INDEX_LIMIT_EXCEEDED",
            )),
            // The caller has already scanned a nonempty ASCII digit sequence.
            Err(PositionIndexError::InvalidSpelling) => unreachable!("digit scanner invariant"),
        }
    }

    fn parse_qualifier_expression(
        &mut self,
        stop_char: Option<char>,
    ) -> Result<QualifierExpression, SansaParseError> {
        let mut terms = vec![self.parse_qualifier_term(stop_char)?];
        while !self.at_end() && self.peek() == Some('|') {
            self.advance();
            terms.push(self.parse_qualifier_term(stop_char)?);
        }
        Ok(QualifierExpression { terms })
    }

    fn parse_qualifier_term(
        &mut self,
        stop_char: Option<char>,
    ) -> Result<QualifierTerm, SansaParseError> {
        let name = self.parse_identifier("qualifier type name")?;
        let mut parameters = Vec::new();
        let mut parameter_groups = Vec::new();
        let mut arguments = Vec::new();

        while self.match_char('<') {
            let mut group = Vec::new();
            group.push(self.parse_qualifier_term(Some('>'))?);
            if self.peek() == Some('|') {
                self.fail(
                    "Nested qualifier unions are not supported",
                    "SANSA_INVALID_QUALIFIER",
                )?;
            }
            while self.match_char(',') {
                group.push(self.parse_qualifier_term(Some('>'))?);
                if self.peek() == Some('|') {
                    self.fail(
                        "Nested qualifier unions are not supported",
                        "SANSA_INVALID_QUALIFIER",
                    )?;
                }
            }
            self.consume('>')?;
            parameters.extend(group.iter().cloned());
            parameter_groups.push(group);
        }

        if self.match_char('[') {
            arguments.push(self.parse_qualifier_argument()?);
            while self.match_char(',') {
                arguments.push(self.parse_qualifier_argument()?);
            }
            self.consume(']')?;
            if self.peek() == Some('[') {
                self.fail(
                    "Qualifier clarifiers must use a single bracketed list",
                    "SANSA_INVALID_QUALIFIER",
                )?;
            }
        }

        if let Some(next) = self.peek()
            && !matches!(next, '|' | ',' | '>')
            && Some(next) != stop_char
        {
            self.fail(
                format!("Unexpected character '{next}' in qualifier expression"),
                "SANSA_INVALID_QUALIFIER",
            )?;
        }

        Ok(QualifierTerm {
            name,
            parameters,
            parameter_groups,
            arguments,
        })
    }

    fn parse_qualifier_argument(&mut self) -> Result<QualifierArgument, SansaParseError> {
        if self.peek() == Some('"') {
            return Ok(QualifierArgument::Quoted(self.parse_quoted_payload()?));
        }

        let start = self.index;
        while !self.at_end() && self.peek() != Some(']') && self.peek() != Some(',') {
            self.advance();
        }
        if self.index == start {
            self.fail(
                "Expected qualifier argument",
                "SANSA_EXPECTED_QUALIFIER_ARGUMENT",
            )?;
        }
        let value = &self.input[start..self.index];
        if !is_number_literal(value) {
            self.fail(
                "Invalid qualifier argument",
                "SANSA_INVALID_QUALIFIER_ARGUMENT",
            )?;
        }
        Ok(QualifierArgument::Number(value.to_owned()))
    }

    fn parse_identifier(&mut self, context: &str) -> Result<String, SansaParseError> {
        let start = self.index;
        let Some(first) = self.peek() else {
            self.fail(format!("Expected {context}"), "SANSA_EXPECTED_IDENTIFIER")?;
            unreachable!();
        };
        if !is_identifier_start(first) {
            self.fail(format!("Expected {context}"), "SANSA_EXPECTED_IDENTIFIER")?;
        }
        self.advance();
        while self.peek().is_some_and(is_identifier_continue) {
            self.advance();
        }
        Ok(self.input[start..self.index].to_owned())
    }

    fn parse_quoted_payload(&mut self) -> Result<String, SansaParseError> {
        self.consume('"')?;
        let mut output = String::new();
        while !self.at_end() {
            let char = self.peek().unwrap_or_default();
            if char == '"' {
                self.advance();
                return Ok(output);
            }
            if matches!(char, '\n' | '\r') {
                self.fail(
                    "Quoted payloads must not contain raw newlines",
                    "SANSA_RAW_NEWLINE_IN_QUOTED_PAYLOAD",
                )?;
            }
            if char == '\\' {
                output.push(self.parse_escape()?);
                continue;
            }
            output.push(char);
            self.advance();
        }
        self.fail(
            "Unterminated quoted payload",
            "SANSA_UNTERMINATED_QUOTED_PAYLOAD",
        )
    }

    fn parse_escape(&mut self) -> Result<char, SansaParseError> {
        self.consume('\\')?;
        let Some(escape) = self.peek() else {
            self.fail("Unterminated escape sequence", "SANSA_UNTERMINATED_ESCAPE")?;
            unreachable!();
        };
        let escape_start = self.index;
        self.advance();
        match escape {
            '\\' => Ok('\\'),
            '"' => Ok('"'),
            '\'' => Ok('\''),
            '`' => Ok('`'),
            'n' => Ok('\n'),
            'r' => Ok('\r'),
            't' => Ok('\t'),
            'b' => Ok('\u{0008}'),
            'f' => Ok('\u{000c}'),
            'u' => self.parse_unicode_escape(escape_start),
            _ => Err(SansaParseError::new(
                format!("Invalid escape sequence \\{escape}"),
                escape_start.saturating_sub(1),
                "SANSA_INVALID_ESCAPE",
            )),
        }
    }

    fn parse_unicode_escape(&mut self, escape_start: usize) -> Result<char, SansaParseError> {
        if self.match_char('{') {
            let start = self.index;
            while !self.at_end() && self.peek() != Some('}') {
                self.advance();
            }
            if self.at_end() {
                self.fail(
                    "Unterminated Unicode escape",
                    "SANSA_UNTERMINATED_UNICODE_ESCAPE",
                )?;
            }
            let raw = &self.input[start..self.index];
            self.consume('}')?;
            if raw.is_empty() || raw.len() > 6 || !raw.chars().all(|ch| ch.is_ascii_hexdigit()) {
                return Err(SansaParseError::new(
                    "Invalid Unicode escape",
                    start,
                    "SANSA_INVALID_UNICODE_ESCAPE",
                ));
            }
            return code_point_to_char(u32::from_str_radix(raw, 16).unwrap_or(0x11_0000), start);
        }

        let start = self.index;
        let mut raw = String::new();
        for _ in 0..4 {
            let Some(ch) = self.peek() else {
                return Err(SansaParseError::new(
                    "Invalid Unicode escape",
                    start,
                    "SANSA_INVALID_UNICODE_ESCAPE",
                ));
            };
            raw.push(ch);
            self.advance();
        }
        if !raw.chars().all(|ch| ch.is_ascii_hexdigit()) {
            return Err(SansaParseError::new(
                "Invalid Unicode escape",
                start,
                "SANSA_INVALID_UNICODE_ESCAPE",
            ));
        }
        code_point_to_char(
            u32::from_str_radix(&raw, 16).unwrap_or(0x11_0000),
            escape_start,
        )
    }

    fn expect_end(&self) -> Result<(), SansaParseError> {
        if let Some(ch) = self.peek() {
            return Err(SansaParseError::new(
                format!("Unexpected trailing character '{ch}'"),
                self.index,
                "SANSA_TRAILING_INPUT",
            ));
        }
        Ok(())
    }

    fn consume(&mut self, char: char) -> Result<(), SansaParseError> {
        if self.peek() != Some(char) {
            self.fail(format!("Expected '{char}'"), "SANSA_EXPECTED_TOKEN")?;
        }
        self.advance();
        Ok(())
    }

    fn match_char(&mut self, char: char) -> bool {
        if self.peek() != Some(char) {
            return false;
        }
        self.advance();
        true
    }

    fn peek(&self) -> Option<char> {
        self.input[self.index..].chars().next()
    }

    fn advance(&mut self) -> Option<char> {
        let ch = self.peek()?;
        self.index += ch.len_utf8();
        Some(ch)
    }

    fn at_end(&self) -> bool {
        self.index >= self.input.len()
    }

    fn fail<T>(
        &self,
        message: impl Into<String>,
        code: impl Into<String>,
    ) -> Result<T, SansaParseError> {
        Err(SansaParseError::new(message, self.index, code))
    }
}

fn is_exact_selector(selector: &SansaSelector) -> bool {
    matches!(
        selector,
        SansaSelector::Member { .. }
            | SansaSelector::Position { .. }
            | SansaSelector::AttributeSpace
            | SansaSelector::LocalSpace { .. }
    )
}

fn is_identifier(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    is_identifier_start(first) && chars.all(is_identifier_continue)
}

fn is_identifier_start(char: char) -> bool {
    char.is_ascii_alphabetic() || char == '_'
}

fn is_identifier_continue(char: char) -> bool {
    char.is_ascii_alphanumeric() || char == '_'
}

fn is_layout(char: char) -> bool {
    matches!(char, ' ' | '\t' | '\n' | '\r')
}

fn is_number_literal(value: &str) -> bool {
    let rest = value.strip_prefix(['+', '-']).unwrap_or(value);
    if rest.is_empty() {
        return false;
    }
    if let Some(fraction) = rest.strip_prefix('.') {
        return !fraction.is_empty() && fraction.chars().all(|char| char.is_ascii_digit());
    }
    let mut parts = rest.split('.');
    let Some(integer) = parts.next() else {
        return false;
    };
    if integer.is_empty() || !integer.chars().all(|char| char.is_ascii_digit()) {
        return false;
    }
    if integer.len() > 1 && integer.starts_with('0') {
        return false;
    }
    match parts.next() {
        None => parts.next().is_none(),
        Some(fraction) => {
            !fraction.is_empty()
                && fraction.chars().all(|char| char.is_ascii_digit())
                && parts.next().is_none()
        }
    }
}

fn code_point_to_char(code_point: u32, index: usize) -> Result<char, SansaParseError> {
    char::from_u32(code_point).ok_or_else(|| {
        SansaParseError::new(
            "Unicode escape must decode to a scalar value",
            index,
            "SANSA_INVALID_UNICODE_SCALAR",
        )
    })
}

fn quote_payload(value: &str) -> String {
    let mut output = String::from("\"");
    for char in value.chars() {
        match char {
            '\\' => output.push_str("\\\\"),
            '"' => output.push_str("\\\""),
            '\n' => output.push_str("\\n"),
            '\r' => output.push_str("\\r"),
            '\t' => output.push_str("\\t"),
            '\u{0008}' => output.push_str("\\b"),
            '\u{000c}' => output.push_str("\\f"),
            _ => output.push(char),
        }
    }
    output.push('"');
    output
}

#[cfg(test)]
mod tests {
    use super::{
        SansaResolveBinding, SansaResolveNamespace, SansaResolveOptions, parse_address,
        resolve_address,
    };

    #[test]
    fn parses_absolute_and_contextual_addresses() {
        assert_eq!(
            parse_address("$.inventory.items[2].sku")
                .expect("parse")
                .canonical,
            "$.inventory.items[2].sku"
        );
        assert_eq!(parse_address("?.name").expect("parse").canonical, "?.name");
    }

    #[test]
    fn parses_quoted_comma_qualifier_argument() {
        assert_eq!(
            parse_address("$.inventory:csv[\",\"]")
                .expect("parse")
                .canonical,
            "$.inventory:csv[\",\"]"
        );
    }

    #[test]
    fn parses_multiple_and_numeric_qualifier_clarifiers() {
        assert_eq!(
            parse_address("$.inventory:string[\",\",\".\"]")
                .expect("parse")
                .canonical,
            "$.inventory:string[\",\",\".\"]"
        );
        assert_eq!(
            parse_address("$.bits:radix[16]").expect("parse").canonical,
            "$.bits:radix[16]"
        );
    }

    #[test]
    fn rejects_raw_comma_qualifier_argument() {
        assert!(parse_address("$.inventory:csv[,]").is_err());
    }

    #[test]
    fn rejects_unquoted_string_and_repeated_qualifier_clarifiers() {
        assert!(parse_address("$.version:sep[.]").is_err());
        assert!(parse_address("$.inventory:string[\",\"][\".\"]").is_err());
    }

    #[test]
    fn supports_chained_parameter_groups() {
        assert_eq!(
            parse_address("$.path:tuple<x><y>")
                .expect("parse")
                .canonical,
            "$.path:tuple<x><y>"
        );
    }

    #[test]
    fn parses_parent_and_position_range_selectors() {
        assert_eq!(
            parse_address("$.items[1].^.sku").expect("parse").canonical,
            "$.items[1].^.sku"
        );
        assert_eq!(
            parse_address("$.items[0..1]").expect("parse").canonical,
            "$.items[0..1]"
        );
        assert_eq!(
            parse_address("$.items[1..]").expect("parse").canonical,
            "$.items[1..]"
        );
        assert_eq!(
            parse_address("$.items[..1]").expect("parse").canonical,
            "$.items[..1]"
        );
    }

    #[test]
    fn rejects_position_indexes_above_local_configured_limit() {
        assert_eq!(
            parse_address("$.items[999999]").expect("parse").canonical,
            "$.items[999999]"
        );
        assert_eq!(
            parse_address("$.items[0..999999]")
                .expect("parse")
                .canonical,
            "$.items[0..999999]"
        );

        let too_high = parse_address("$.items[1000000]").expect_err("limit");
        assert_eq!(too_high.code, "SANSA_POSITION_INDEX_LIMIT_EXCEEDED");

        let huge =
            parse_address("$.items[999999999999999999999999999999999999999]").expect_err("limit");
        assert_eq!(huge.code, "SANSA_POSITION_INDEX_LIMIT_EXCEEDED");
    }

    #[test]
    fn resolves_exact_paths_and_no_match_cases() {
        let namespace = fixture_namespace();
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.items[1].sku",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.inventory.items[1].sku"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.items[2].sku",
                &namespace,
                &SansaResolveOptions::default()
            )),
            Vec::<String>::new()
        );
    }

    #[test]
    fn preserves_identity_as_metadata_without_using_it_for_paths() {
        let child = SansaResolveBinding {
            address: Some(String::from("$.item")),
            identity: Some(String::from("ITEM")),
            name: Some(String::from("item")),
            ..SansaResolveBinding::default()
        };
        let namespace = SansaResolveNamespace::new(SansaResolveBinding {
            address: Some(String::from("$")),
            children: vec![child],
            ..SansaResolveBinding::default()
        });

        let result = resolve_address("$.item", &namespace, &SansaResolveOptions::default());
        assert!(result.ok);
        assert_eq!(result.bindings[0].address.as_deref(), Some("$.item"));
        assert_eq!(result.bindings[0].identity.as_deref(), Some("ITEM"));
    }

    #[test]
    fn navigates_portable_node_heads_with_pascal_case_kind_filters() {
        assert_eq!(
            parse_address("$.document[0]%NodeHead")
                .expect("parse")
                .canonical,
            "$.document[0]%NodeHead"
        );

        let mut nested_text = binding(
            "$.document[0][1][0][0]",
            None,
            Some(0),
            None,
            Some("StringLiteral"),
            vec![],
        );
        nested_text.parent = Some(Box::new(binding(
            "$.document[0][1][0]",
            None,
            Some(0),
            None,
            Some("NodeHead"),
            vec![],
        )));
        let mut nested_head = binding(
            "$.document[0][1][0]",
            None,
            Some(0),
            None,
            Some("NodeHead"),
            vec![nested_text],
        );
        nested_head.parent = Some(Box::new(binding(
            "$.document[0][1]",
            None,
            Some(1),
            None,
            Some("NodeLiteral"),
            vec![],
        )));
        let mut nested_node = binding(
            "$.document[0][1]",
            None,
            Some(1),
            None,
            Some("NodeLiteral"),
            vec![nested_head],
        );
        nested_node.parent = Some(Box::new(binding(
            "$.document[0]",
            None,
            Some(0),
            None,
            Some("NodeHead"),
            vec![],
        )));
        let outer_head = binding(
            "$.document[0]",
            None,
            Some(0),
            None,
            Some("NodeHead"),
            vec![
                binding(
                    "$.document[0][0]",
                    None,
                    Some(0),
                    None,
                    Some("StringLiteral"),
                    vec![],
                ),
                nested_node,
            ],
        );
        let mut namespace = SansaResolveNamespace::new(binding(
            "$",
            None,
            None,
            None,
            Some("ObjectNode"),
            vec![binding(
                "$.document",
                Some("document"),
                None,
                None,
                Some("NodeLiteral"),
                vec![outer_head],
            )],
        ));
        namespace.supports_parent_traversal = true;

        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.document.**%NodeHead",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.document[0]", "$.document[0][1][0]"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.document[0][1].^%NodeHead",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.document[0]"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.document[1]",
                &namespace,
                &SansaResolveOptions::default()
            )),
            Vec::<String>::new()
        );
    }

    #[test]
    fn resolves_expansions_name_patterns_and_filters() {
        let namespace = fixture_namespace();
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.items.*",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.inventory.items[0]", "$.inventory.items[1]"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.items[0..1]",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.inventory.items[0]", "$.inventory.items[1]"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.items[1..]",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.inventory.items[1]"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.items[..0]",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.inventory.items[0]"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.items[2..1]",
                &namespace,
                &SansaResolveOptions::default()
            )),
            Vec::<String>::new()
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.**.sku",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.inventory.items[0].sku", "$.inventory.items[1].sku"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.**",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec![
                "$.inventory.items",
                "$.inventory.items[0]",
                "$.inventory.items[0].sku",
                "$.inventory.items[0].qty",
                "$.inventory.items[1]",
                "$.inventory.items[1].sku",
                "$.inventory.items[1].qty",
                "$.inventory.items[1].status",
                "$.inventory.itemA1",
                "$.inventory.itemB2",
                "$.inventory.[\"item*\"]",
                "$.inventory.[\"item?\"]",
                "$.inventory.archive"
            ]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.**.unit",
                &namespace,
                &SansaResolveOptions::default()
            )),
            Vec::<String>::new()
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.(\"item??\")",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.inventory.itemA1", "$.inventory.itemB2"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.(\"item\\\\*\")",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.inventory.[\"item*\"]"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.(\"item\\\\?\")",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.inventory.[\"item?\"]"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.reading#measurement",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.reading"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.items.*.sku%string",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.inventory.items[0].sku", "$.inventory.items[1].sku"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.items.*.qty#string",
                &namespace,
                &SansaResolveOptions::default()
            )),
            Vec::<String>::new()
        );
    }

    #[test]
    fn resolves_attribute_space_and_contextual_roots() {
        let namespace = fixture_namespace();
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.contact.status.@.role",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.contact.status.@.role"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.reading.@.*",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.reading.@.unit"]
        );

        let item0 = namespace.root.children[0].children[0].children[0].clone();
        assert_eq!(
            resolved_addresses(&resolve_address(
                "?.sku",
                &namespace,
                &SansaResolveOptions {
                    contextual_root: Some(item0),
                    ..SansaResolveOptions::default()
                }
            )),
            vec!["$.inventory.items[0].sku"]
        );

        let item1 = namespace.root.children[0].children[0].children[1].clone();
        assert_eq!(
            resolved_addresses(&resolve_address(
                "?.*",
                &namespace,
                &SansaResolveOptions {
                    contextual_root: Some(item1),
                    ..SansaResolveOptions::default()
                }
            )),
            vec![
                "$.inventory.items[1].sku",
                "$.inventory.items[1].qty",
                "$.inventory.items[1].status"
            ]
        );
    }

    #[test]
    fn reports_contextual_local_and_parse_errors() {
        let namespace = fixture_namespace();
        let missing_context = resolve_address("?.sku", &namespace, &SansaResolveOptions::default());
        assert!(!missing_context.ok);
        assert_eq!(
            missing_context.errors[0].code,
            "SANSA_RESOLVE_UNSUPPORTED_CONTEXTUAL_ROOT"
        );

        let local = resolve_address(
            "$.inventory.<\"catalog\">",
            &namespace,
            &SansaResolveOptions::default(),
        );
        assert!(!local.ok);
        assert_eq!(
            local.errors[0].code,
            "SANSA_RESOLVE_UNSUPPORTED_LOCAL_SPACE"
        );
        assert_eq!(local.errors[0].selector_index, Some(1));

        let parse = resolve_address(
            "$.inventory.items[01]",
            &namespace,
            &SansaResolveOptions::default(),
        );
        assert!(!parse.ok);
        assert_eq!(parse.errors[0].code, "SANSA_LEADING_ZERO_INDEX");
    }

    #[test]
    fn resolves_supported_local_spaces() {
        let namespace = local_fixture_namespace();
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.<\"catalog\">.skuIndex",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.inventory.<\"catalog\">.skuIndex"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.<\"missing\">",
                &namespace,
                &SansaResolveOptions::default()
            )),
            Vec::<String>::new()
        );
    }

    #[test]
    fn resolves_parent_traversal_when_namespace_exposes_parents() {
        let sku = binding(
            "$.inventory.items[0].sku",
            Some("sku"),
            None,
            Some("string"),
            Some("string"),
            vec![],
        );
        let mut item = binding(
            "$.inventory.items[0]",
            None,
            Some(0),
            None,
            Some("object"),
            vec![sku.clone()],
        );
        item.children[0].parent = Some(Box::new(item.clone()));
        let mut items = binding(
            "$.inventory.items",
            Some("items"),
            None,
            None,
            Some("list"),
            vec![item],
        );
        items.children[0].parent = Some(Box::new(items.clone()));
        let mut inventory = binding(
            "$.inventory",
            Some("inventory"),
            None,
            None,
            Some("object"),
            vec![items],
        );
        inventory.children[0].parent = Some(Box::new(inventory.clone()));
        let mut namespace = SansaResolveNamespace::new(binding(
            "$",
            None,
            None,
            None,
            Some("object"),
            vec![inventory],
        ));
        namespace.supports_parent_traversal = true;

        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.inventory.items[0].sku.^",
                &namespace,
                &SansaResolveOptions::default()
            )),
            vec!["$.inventory.items[0]"]
        );
        assert_eq!(
            resolved_addresses(&resolve_address(
                "$.^",
                &namespace,
                &SansaResolveOptions::default()
            )),
            Vec::<String>::new()
        );
    }

    fn resolved_addresses(output: &super::SansaResolveOutput) -> Vec<String> {
        assert!(output.ok, "{:?}", output.errors);
        output
            .bindings
            .iter()
            .filter_map(|binding| binding.address.clone())
            .collect()
    }

    fn fixture_namespace() -> SansaResolveNamespace {
        SansaResolveNamespace::new(binding(
            "$",
            None,
            None,
            None,
            Some("object"),
            vec![
                binding(
                    "$.inventory",
                    Some("inventory"),
                    None,
                    None,
                    Some("object"),
                    vec![
                        binding(
                            "$.inventory.items",
                            Some("items"),
                            None,
                            None,
                            Some("list"),
                            vec![
                                binding(
                                    "$.inventory.items[0]",
                                    None,
                                    Some(0),
                                    None,
                                    Some("object"),
                                    vec![
                                        binding(
                                            "$.inventory.items[0].sku",
                                            Some("sku"),
                                            None,
                                            Some("string"),
                                            Some("string"),
                                            vec![],
                                        ),
                                        binding(
                                            "$.inventory.items[0].qty",
                                            Some("qty"),
                                            None,
                                            Some("number"),
                                            Some("number"),
                                            vec![],
                                        ),
                                    ],
                                ),
                                binding(
                                    "$.inventory.items[1]",
                                    None,
                                    Some(1),
                                    None,
                                    Some("object"),
                                    vec![
                                        binding(
                                            "$.inventory.items[1].sku",
                                            Some("sku"),
                                            None,
                                            Some("string"),
                                            Some("string"),
                                            vec![],
                                        ),
                                        binding(
                                            "$.inventory.items[1].qty",
                                            Some("qty"),
                                            None,
                                            Some("number"),
                                            Some("number"),
                                            vec![],
                                        ),
                                        binding(
                                            "$.inventory.items[1].status",
                                            Some("status"),
                                            None,
                                            Some("boolean"),
                                            Some("boolean"),
                                            vec![],
                                        ),
                                    ],
                                ),
                            ],
                        ),
                        binding(
                            "$.inventory.itemA1",
                            Some("itemA1"),
                            None,
                            Some("string"),
                            Some("string"),
                            vec![],
                        ),
                        binding(
                            "$.inventory.itemB2",
                            Some("itemB2"),
                            None,
                            Some("string"),
                            Some("string"),
                            vec![],
                        ),
                        binding(
                            "$.inventory.[\"item*\"]",
                            Some("item*"),
                            None,
                            Some("string"),
                            Some("string"),
                            vec![],
                        ),
                        binding(
                            "$.inventory.[\"item?\"]",
                            Some("item?"),
                            None,
                            Some("string"),
                            Some("string"),
                            vec![],
                        ),
                        binding(
                            "$.inventory.archive",
                            Some("archive"),
                            None,
                            None,
                            Some("object"),
                            vec![],
                        ),
                    ],
                ),
                with_attribute_space(
                    binding(
                        "$.contact",
                        Some("contact"),
                        None,
                        None,
                        Some("object"),
                        vec![with_attribute_space(
                            binding(
                                "$.contact.status",
                                Some("status"),
                                None,
                                Some("boolean"),
                                Some("boolean"),
                                vec![],
                            ),
                            binding(
                                "$.contact.status.@",
                                None,
                                None,
                                None,
                                Some("object"),
                                vec![binding(
                                    "$.contact.status.@.role",
                                    Some("role"),
                                    None,
                                    Some("string"),
                                    Some("string"),
                                    vec![],
                                )],
                            ),
                        )],
                    ),
                    binding("$.contact.@", None, None, None, Some("object"), vec![]),
                ),
                with_attribute_space(
                    binding(
                        "$.reading",
                        Some("reading"),
                        None,
                        Some("measurement<number>"),
                        Some("number"),
                        vec![],
                    ),
                    binding(
                        "$.reading.@",
                        None,
                        None,
                        None,
                        Some("object"),
                        vec![binding(
                            "$.reading.@.unit",
                            Some("unit"),
                            None,
                            Some("string"),
                            Some("string"),
                            vec![],
                        )],
                    ),
                ),
            ],
        ))
    }

    fn local_fixture_namespace() -> SansaResolveNamespace {
        let mut namespace = SansaResolveNamespace::new(binding(
            "$",
            None,
            None,
            None,
            Some("object"),
            vec![with_local_space(
                binding(
                    "$.inventory",
                    Some("inventory"),
                    None,
                    None,
                    Some("object"),
                    vec![],
                ),
                "catalog",
                binding(
                    "$.inventory.<\"catalog\">",
                    None,
                    None,
                    None,
                    Some("object"),
                    vec![binding(
                        "$.inventory.<\"catalog\">.skuIndex",
                        Some("skuIndex"),
                        None,
                        Some("index"),
                        Some("object"),
                        vec![],
                    )],
                ),
            )],
        ));
        namespace.supports_local_space = true;
        namespace
    }

    fn binding(
        address: &str,
        name: Option<&str>,
        index: Option<usize>,
        semantic_type: Option<&str>,
        representation_kind: Option<&str>,
        children: Vec<SansaResolveBinding>,
    ) -> SansaResolveBinding {
        SansaResolveBinding {
            address: Some(address.to_owned()),
            name: name.map(str::to_owned),
            index,
            semantic_type: semantic_type.map(str::to_owned),
            representation_kind: representation_kind.map(str::to_owned),
            children,
            ..SansaResolveBinding::default()
        }
    }

    fn with_attribute_space(
        mut binding: SansaResolveBinding,
        attribute_space: SansaResolveBinding,
    ) -> SansaResolveBinding {
        binding.attribute_space = Some(Box::new(attribute_space));
        binding
    }

    fn with_local_space(
        mut binding: SansaResolveBinding,
        name: &str,
        local_space: SansaResolveBinding,
    ) -> SansaResolveBinding {
        binding.local_spaces.push((name.to_owned(), local_space));
        binding
    }
}

fn valid_identity(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}
fn identity_ast_bounded(address: &SansaAddress) -> bool {
    if address.selectors.len() > 1024 {
        return false;
    }
    let mut bytes = 0usize;
    for selector in &address.selectors {
        let s = match selector {
            SansaSelector::ChildIdentity { identity } => {
                if !valid_identity(identity) {
                    return false;
                }
                identity
            }
            SansaSelector::SemanticTypeFilter { name }
            | SansaSelector::RepresentationKindFilter { name } => {
                if !is_identifier(name) {
                    return false;
                }
                name
            }
            SansaSelector::Member { name, .. } | SansaSelector::LocalSpace { name } => name,
            SansaSelector::NamePattern { pattern } => pattern,
            _ => continue,
        };
        bytes = bytes.saturating_add(s.len());
        if bytes > 65536 {
            return false;
        }
    }
    let mut stack = Vec::new();
    if let Some(q) = &address.qualifier_expression {
        if q.terms.len() > 1024 {
            return false;
        }
        for t in &q.terms {
            stack.push((t, 0));
        }
    }
    let mut count = 0usize;
    while let Some((term, depth)) = stack.pop() {
        count = count
            .saturating_add(1)
            .saturating_add(term.arguments.len())
            .saturating_add(term.parameter_groups.len());
        if count > 1024 || depth > 64 {
            return false;
        }
        if term.arguments.len() > 1024 || term.parameter_groups.len() > 1024 {
            return false;
        }
        if !is_identifier(&term.name) {
            return false;
        }
        bytes = bytes.saturating_add(term.name.len());
        for a in &term.arguments {
            if matches!(a, QualifierArgument::Number(s) | QualifierArgument::Token(s) if !is_number_literal(s))
            {
                return false;
            }
            bytes = bytes.saturating_add(match a {
                QualifierArgument::Number(s)
                | QualifierArgument::Quoted(s)
                | QualifierArgument::Token(s) => s.len(),
            });
        }
        if bytes > 65536 {
            return false;
        }
        if stack.len().saturating_add(term.parameters.len()) > 1024 {
            return false;
        }
        for t in &term.parameters {
            stack.push((t, depth + 1));
        }
        for group in &term.parameter_groups {
            if stack.len().saturating_add(group.len()) > 1024 {
                return false;
            }
            for t in group {
                stack.push((t, depth + 1));
            }
        }
    }
    true
}

fn identity_failure(code: &str, message: &str, index: Option<usize>) -> SansaResolveOutput {
    SansaResolveOutput {
        ok: false,
        bindings: Vec::new(),
        errors: vec![resolve_error(code, message, index)],
        diagnostics: Vec::new(),
    }
}

#[cfg(test)]
mod identity_ast_payload_regressions {
    use super::*;
    #[test]
    fn malformed_filter_and_qualifier_data_cannot_become_selectors() {
        let namespace = SansaResolveNamespace::new(SansaResolveBinding::default());
        for selector in [
            SansaSelector::SemanticTypeFilter { name: "T.*".into() },
            SansaSelector::RepresentationKindFilter {
                name: "ObjectLiteral.*".into(),
            },
        ] {
            let mut address = parse_address("$.\\target\\").expect("valid regression fixture");
            address.selectors.push(selector);
            let result =
                resolve_parsed_address(&address, &namespace, &SansaResolveOptions::default());
            assert_eq!(result.errors[0].code, "SANSA_RESOLVE_INVALID_ADDRESS");
        }
        let mut address = parse_address("$.\\target\\:Q[1]").expect("valid regression fixture");
        address
            .qualifier_expression
            .as_mut()
            .expect("valid regression fixture")
            .terms[0]
            .name = "Q|Other".into();
        assert!(!identity_ast_bounded(&address));
        address
            .qualifier_expression
            .as_mut()
            .expect("valid regression fixture")
            .terms[0]
            .name = "Q".into();
        address
            .qualifier_expression
            .as_mut()
            .expect("valid regression fixture")
            .terms[0]
            .arguments[0] = QualifierArgument::Number("1]|Other[2".into());
        assert!(!identity_ast_bounded(&address));
    }
}
