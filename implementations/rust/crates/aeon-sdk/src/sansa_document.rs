//! SANSA namespace projection over the immutable AEON document graph.
//!
//! This module always supplies host bindings and exact graph navigation. With
//! the optional `sansa` feature it also adapts those handles to the independent
//! `altopelago-sansa-runtime` crate for Address, Resolve, Query, and experimental
//! immutable mutation planning and target validation.

use std::sync::Arc;

#[cfg(all(test, feature = "sansa"))]
mod mutate_tests;

#[cfg(all(test, feature = "sansa"))]
mod property_tests;

pub use aeon_core::CompileOptions;
pub use aeon_document::{AeonDocument, DocumentError};
use aeon_document::{
    DocumentInput, DocumentNode, DocumentScope, DocumentSourcePlane, NodeId, NodeLineage,
};
#[cfg(feature = "sansa")]
use aes_telex::format_datatype_descriptor;
use aes_telex::{ClarifierKind, DatatypeClarifier, DatatypeDescriptor, GenericArgument};

#[cfg(feature = "sansa")]
pub use sansa_runtime as runtime;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AeonSansaScope {
    Payload,
    Header,
    Full,
}

impl From<AeonSansaScope> for DocumentScope {
    fn from(value: AeonSansaScope) -> Self {
        match value {
            AeonSansaScope::Payload => Self::Payload,
            AeonSansaScope::Header => Self::Header,
            AeonSansaScope::Full => Self::Full,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum AeonNumericMaterialization {
    #[default]
    Lossless,
    Native,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AeonSansaCapabilityState {
    Complete,
    Experimental,
    NotExposed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AeonSansaCapabilities {
    pub namespace_projection: AeonSansaCapabilityState,
    pub exact_address_lookup: AeonSansaCapabilityState,
    pub address_parsing: AeonSansaCapabilityState,
    pub child_identity_selectors: AeonSansaCapabilityState,
    pub resolve: AeonSansaCapabilityState,
    pub query: AeonSansaCapabilityState,
    pub mutate_plan: AeonSansaCapabilityState,
    pub mutate_target_validation: AeonSansaCapabilityState,
    pub mutate_apply: AeonSansaCapabilityState,
    pub local_spaces: AeonSansaCapabilityState,
}

impl Default for AeonSansaCapabilities {
    fn default() -> Self {
        Self {
            namespace_projection: AeonSansaCapabilityState::Complete,
            exact_address_lookup: AeonSansaCapabilityState::Complete,
            address_parsing: SANSA_RUNTIME_CAPABILITY,
            child_identity_selectors: SANSA_MUTATE_CAPABILITY,
            resolve: SANSA_RUNTIME_CAPABILITY,
            query: SANSA_RUNTIME_CAPABILITY,
            mutate_plan: SANSA_MUTATE_CAPABILITY,
            mutate_target_validation: SANSA_MUTATE_CAPABILITY,
            mutate_apply: AeonSansaCapabilityState::NotExposed,
            local_spaces: AeonSansaCapabilityState::NotExposed,
        }
    }
}

#[cfg(feature = "sansa")]
const SANSA_RUNTIME_CAPABILITY: AeonSansaCapabilityState = AeonSansaCapabilityState::Complete;
#[cfg(not(feature = "sansa"))]
const SANSA_RUNTIME_CAPABILITY: AeonSansaCapabilityState = AeonSansaCapabilityState::NotExposed;

#[cfg(feature = "sansa")]
const SANSA_MUTATE_CAPABILITY: AeonSansaCapabilityState = AeonSansaCapabilityState::Experimental;
#[cfg(not(feature = "sansa"))]
const SANSA_MUTATE_CAPABILITY: AeonSansaCapabilityState = AeonSansaCapabilityState::NotExposed;

/// Immutable plan retaining its originating document namespace, even when empty.
#[cfg(feature = "sansa")]
#[derive(Debug, Clone)]
pub struct AeonMutationPlan {
    namespace: AeonSansaNamespace,
    plan: runtime::mutate::MutationPlan<AeonSansaBinding>,
}

#[cfg(feature = "sansa")]
impl AeonMutationPlan {
    #[must_use]
    pub const fn namespace(&self) -> &AeonSansaNamespace {
        &self.namespace
    }

    /// Borrow the current-process plan. Its storage remains immutable.
    #[must_use]
    pub const fn plan(&self) -> &runtime::mutate::MutationPlan<AeonSansaBinding> {
        &self.plan
    }

    /// Check representability independently of planning, schema, and authority.
    #[must_use]
    pub fn validate_target(
        &self,
        target: &str,
    ) -> runtime::mutate_target::ValidateMutationPlanTargetResult {
        runtime::mutate_target::validate_mutation_plan_target(&self.plan, target)
    }
}

#[cfg(feature = "sansa")]
#[derive(Debug, Clone)]
pub enum AeonMutationPlanResult {
    Planned(AeonMutationPlan),
    Rejected(Vec<runtime::mutate::MutationDiagnostic>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AeonSansaNonFinite {
    NaN,
    PositiveInfinity,
    NegativeInfinity,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AeonSansaReferenceKind {
    Clone,
    Pointer,
}

#[derive(Debug, Clone, PartialEq)]
pub enum AeonSansaValue {
    Text(String),
    NumberLexeme(String),
    NativeNumber(f64),
    Boolean(bool),
    Null,
    NonFinite(AeonSansaNonFinite),
    Address {
        address: String,
        canonical: String,
    },
    Reference {
        kind: AeonSansaReferenceKind,
        path: String,
        canonical: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AeonSansaDatatypeDescriptor {
    pub datatype: String,
    pub generics: Vec<AeonSansaGenericArgument>,
    pub clarifiers: Vec<AeonSansaClarifier>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AeonSansaGenericArgument {
    Datatype(AeonSansaDatatypeDescriptor),
    NumberLiteral(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AeonSansaClarifierKind {
    StringLiteral,
    NumberLiteral,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AeonSansaClarifier {
    pub kind: AeonSansaClarifierKind,
    pub value: String,
}

#[derive(Debug, Clone)]
pub struct AeonSansaNamespace {
    document: Arc<AeonDocument>,
    scope: DocumentScope,
    numeric_materialization: AeonNumericMaterialization,
}

impl AeonSansaNamespace {
    /// Compile AEON source directly into a SANSA-capable document namespace.
    pub fn compile(
        source: &str,
        options: CompileOptions,
        scope: AeonSansaScope,
        numeric_materialization: AeonNumericMaterialization,
    ) -> Result<Self, DocumentError> {
        AeonDocument::compile(source, options)
            .map(|document| Self::new(document, scope, numeric_materialization))
    }

    #[must_use]
    pub fn new(
        document: AeonDocument,
        scope: AeonSansaScope,
        numeric_materialization: AeonNumericMaterialization,
    ) -> Self {
        Self::from_shared(Arc::new(document), scope, numeric_materialization)
    }

    #[must_use]
    pub fn from_shared(
        document: Arc<AeonDocument>,
        scope: AeonSansaScope,
        numeric_materialization: AeonNumericMaterialization,
    ) -> Self {
        Self {
            document,
            scope: scope.into(),
            numeric_materialization,
        }
    }

    #[must_use]
    pub const fn capabilities(&self) -> AeonSansaCapabilities {
        AeonSansaCapabilities {
            namespace_projection: AeonSansaCapabilityState::Complete,
            exact_address_lookup: AeonSansaCapabilityState::Complete,
            address_parsing: SANSA_RUNTIME_CAPABILITY,
            child_identity_selectors: SANSA_MUTATE_CAPABILITY,
            resolve: SANSA_RUNTIME_CAPABILITY,
            query: SANSA_RUNTIME_CAPABILITY,
            mutate_plan: SANSA_MUTATE_CAPABILITY,
            mutate_target_validation: SANSA_MUTATE_CAPABILITY,
            mutate_apply: AeonSansaCapabilityState::NotExposed,
            local_spaces: AeonSansaCapabilityState::NotExposed,
        }
    }

    /// Resolve a SANSA address against this document namespace.
    #[cfg(feature = "sansa")]
    #[must_use]
    pub fn resolve_address(
        &self,
        address: &str,
        options: &runtime::resolve::ResolveOptions<AeonSansaBinding>,
    ) -> runtime::resolve::ResolveOutput<AeonSansaBinding> {
        runtime::resolve::resolve_address(address, self, options)
    }

    /// Parse and evaluate a stable SANSA Query against this document namespace.
    #[cfg(feature = "sansa")]
    #[must_use]
    pub fn evaluate_query(
        &self,
        query: &str,
        options: &runtime::evaluate::EvaluateOptions<AeonSansaBinding>,
    ) -> runtime::evaluate::QueryOutput<AeonSansaBinding> {
        runtime::evaluate::evaluate_query(query, self, options)
    }

    /// Build experimental change intent against this immutable document.
    #[cfg(feature = "sansa")]
    #[must_use]
    pub fn plan_mutation(
        &self,
        request: &runtime::mutate::MutationRequest,
        options: &runtime::mutate::PlanMutationOptions<AeonSansaBinding>,
    ) -> AeonMutationPlanResult {
        if let Some(binding) = &options.resolve.contextual_root
            && (!Arc::ptr_eq(&binding.document, &self.document) || binding.scope != self.scope)
        {
            return AeonMutationPlanResult::Rejected(vec![
                runtime::mutate::MutationDiagnostic::new(
                    "SANSA_MUTATE_INVALID_TARGET",
                    "Contextual target belongs to another document snapshot or scope",
                    runtime::mutate::MutationPhase::Plan,
                ),
            ]);
        }
        match runtime::mutate::plan_mutation(request, self, options) {
            runtime::mutate::PlanMutationResult::Planned(plan) => {
                AeonMutationPlanResult::Planned(AeonMutationPlan {
                    namespace: self.clone(),
                    plan,
                })
            }
            runtime::mutate::PlanMutationResult::Rejected(errors) => {
                AeonMutationPlanResult::Rejected(errors)
            }
        }
    }

    #[must_use]
    pub fn root(&self) -> AeonSansaBinding {
        let id = match self.scope {
            DocumentScope::Payload => self.document.payload_root(),
            DocumentScope::Header => self.document.header_root(),
            DocumentScope::Full => self.document.full_root(),
        };
        self.binding(id)
    }

    /// Look up one exact document address.
    ///
    /// This is graph indexing, not SANSA.Resolve. Expanded selectors and
    /// contextual roots are intentionally not accepted by this method.
    #[must_use]
    pub fn at_exact(&self, address: &str) -> Option<AeonSansaBinding> {
        self.document
            .at(self.scope, address)
            .map(|id| self.binding(id))
    }

    #[must_use]
    pub fn bindings_with_identity(&self, identity: &str) -> Vec<AeonSansaBinding> {
        self.document
            .nodes_with_identity(identity)
            .iter()
            .filter(|id| self.document.view(self.scope, **id).is_some())
            .map(|id| self.binding(*id))
            .collect()
    }

    /// Check document snapshot, selected scope, and materialization identity.
    #[must_use]
    pub fn owns_binding(&self, binding: &AeonSansaBinding) -> bool {
        Arc::ptr_eq(&binding.document, &self.document)
            && binding.scope == self.scope
            && binding.numeric_materialization == self.numeric_materialization
    }

    /// Borrow this parent's ordinary children in structural order. Returns no
    /// cursor for a parent from a different snapshot, scope, or materialization.
    ///
    /// The cursor constructs one handle per offer. Skipping to an ordinal with
    /// `nth` indexes the stored child slice without visiting earlier children.
    pub fn ordered_children<'a>(
        &'a self,
        parent: &AeonSansaBinding,
    ) -> Option<impl ExactSizeIterator<Item = AeonSansaBinding> + use<'a>> {
        if !self.owns_binding(parent) {
            return None;
        }
        // Document construction puts each ordinary edge in the parent's plane.
        // Only the full synthetic root can own both plane roots, and that root
        // has a binding only in Full scope. No per-offer address is needed.
        let children = self.document.node(parent.id)?.children();
        Some(children.iter().map(|id| self.binding(*id)))
    }

    fn binding(&self, id: NodeId) -> AeonSansaBinding {
        AeonSansaBinding {
            document: Arc::clone(&self.document),
            scope: self.scope,
            id,
            numeric_materialization: self.numeric_materialization,
        }
    }
}

#[cfg(feature = "sansa")]
impl runtime::resolve::Namespace for AeonSansaNamespace {
    type Binding = AeonSansaBinding;

    fn properties(
        &self,
    ) -> Option<&dyn runtime::property::PropertyAccess<Binding = Self::Binding>> {
        Some(self)
    }

    fn root(&self) -> Option<Self::Binding> {
        Some(AeonSansaNamespace::root(self))
    }

    fn children(&self, binding: &Self::Binding) -> Vec<Self::Binding> {
        binding.children()
    }

    fn supports_structural_identity(&self) -> bool {
        true
    }
    fn structural_identity_scope(&self, binding: &Self::Binding) -> bool {
        self.owns_binding(binding)
    }
    fn structural_identity(&self, binding: &Self::Binding) -> Option<String> {
        binding.identity().map(str::to_owned)
    }
    fn identity_children<'a>(
        &'a self,
        binding: &'a Self::Binding,
    ) -> Box<dyn Iterator<Item = Self::Binding> + 'a> {
        Box::new(
            binding
                .node()
                .children()
                .iter()
                .filter(|id| binding.document.view(binding.scope, **id).is_some())
                .map(|id| binding.with_id(*id)),
        )
    }

    fn parent(&self, binding: &Self::Binding) -> runtime::resolve::Navigation<Self::Binding> {
        binding.parent().map_or(
            runtime::resolve::Navigation::Missing,
            runtime::resolve::Navigation::Binding,
        )
    }

    fn attribute_space(
        &self,
        binding: &Self::Binding,
    ) -> runtime::resolve::Navigation<Self::Binding> {
        binding.attribute_space().map_or(
            runtime::resolve::Navigation::Missing,
            runtime::resolve::Navigation::Binding,
        )
    }

    fn name(&self, binding: &Self::Binding) -> Option<String> {
        binding.name().map(str::to_owned)
    }

    fn position(&self, binding: &Self::Binding) -> Option<usize> {
        binding.index()
    }

    fn positional_child(&self, binding: &Self::Binding, index: usize) -> Option<Self::Binding> {
        let children = binding.node().children();
        if binding
            .document
            .node(*children.first()?)?
            .position()
            .is_some()
        {
            return binding.position(index);
        }
        let id = *children.get(index)?;
        binding.document.view(binding.scope, id)?;
        Some(binding.with_id(id))
    }

    fn semantic_type(&self, binding: &Self::Binding) -> Option<String> {
        binding.runtime_semantic_type()
    }

    fn representation_kind(&self, binding: &Self::Binding) -> Option<String> {
        Some(binding.representation_kind().to_owned())
    }

    fn value(&self, binding: &Self::Binding) -> Option<runtime::value_semantics::Value> {
        binding.runtime_value()
    }

    fn binding_address(&self, binding: &Self::Binding) -> Option<String> {
        Some(binding.address())
    }
}

#[cfg(feature = "sansa")]
impl AeonSansaNamespace {
    // Authorize by immutable graph ancestry, never by a path prefix or display name.
    fn property_descendant(&self, binding: &AeonSansaBinding, root: &AeonSansaBinding) -> bool {
        if !self.owns_binding(binding) || !self.owns_binding(root) {
            return false;
        }
        let mut current = Some(binding.id);
        while let Some(id) = current {
            if id == root.id {
                return true;
            }
            current = self.document.node(id).and_then(DocumentNode::parent);
        }
        false
    }
}

#[cfg(feature = "sansa")]
impl runtime::property::PropertyAccess for AeonSansaNamespace {
    type Binding = AeonSansaBinding;

    fn supports_key(&self) -> bool {
        true
    }

    fn supports_nodes(&self) -> bool {
        true
    }

    fn scope(
        &self,
        binding: &Self::Binding,
        context: &runtime::property::PropertyAccessContext<'_, Self::Binding>,
    ) -> Result<runtime::property::PropertyScopeRole, runtime::property::PropertyAccessError> {
        use runtime::property::PropertyScopeRole;
        if !self.property_descendant(binding, context.scope_root)
            || !self.property_descendant(context.evaluation_root, context.scope_root)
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
        binding: &Self::Binding,
        _context: &runtime::property::PropertyAccessContext<'_, Self::Binding>,
    ) -> Result<Option<String>, runtime::property::PropertyAccessError> {
        if !self.owns_binding(binding) {
            return Err(runtime::property::PropertyAccessError::ScopeViolation);
        }
        Ok(binding.node().binding_name().map(str::to_owned))
    }

    fn node_kind(
        &self,
        binding: &Self::Binding,
        _context: &runtime::property::PropertyAccessContext<'_, Self::Binding>,
    ) -> Result<runtime::property::PropertyNodeKind, runtime::property::PropertyAccessError> {
        use runtime::property::PropertyNodeKind;
        if !self.owns_binding(binding) {
            return Err(runtime::property::PropertyAccessError::ScopeViolation);
        }
        Ok(match binding.node().representation_kind() {
            "NodeLiteral" => PropertyNodeKind::NodeLiteral,
            _ => PropertyNodeKind::Other,
        })
    }

    fn node_tag(
        &self,
        binding: &Self::Binding,
        _context: &runtime::property::PropertyAccessContext<'_, Self::Binding>,
    ) -> Result<Option<String>, runtime::property::PropertyAccessError> {
        if !self.owns_binding(binding) {
            return Err(runtime::property::PropertyAccessError::ScopeViolation);
        }
        if binding.node().representation_kind() != "NodeLiteral" {
            return Err(runtime::property::PropertyAccessError::InvalidMetadata);
        }
        Ok(binding.node().tag().map(str::to_owned))
    }
}

#[derive(Debug, Clone)]
pub struct AeonSansaBinding {
    document: Arc<AeonDocument>,
    scope: DocumentScope,
    id: NodeId,
    numeric_materialization: AeonNumericMaterialization,
}

impl PartialEq for AeonSansaBinding {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.document, &other.document)
            && self.scope == other.scope
            && self.id == other.id
            && self.numeric_materialization == other.numeric_materialization
    }
}

impl Eq for AeonSansaBinding {}

impl AeonSansaBinding {
    #[must_use]
    pub fn address(&self) -> String {
        self.document
            .address(self.scope, self.id)
            .expect("a SANSA binding is always visible in its selected scope")
    }

    #[must_use]
    pub fn parent(&self) -> Option<Self> {
        let id = self.node().parent()?;
        self.document.view(self.scope, id)?;
        Some(self.with_id(id))
    }

    #[must_use]
    pub fn children(&self) -> Vec<Self> {
        self.node()
            .children()
            .iter()
            .filter(|id| self.document.view(self.scope, **id).is_some())
            .map(|id| self.with_id(*id))
            .collect()
    }

    #[must_use]
    pub fn member(&self, name: &str) -> Option<Self> {
        self.view().member(name).map(|view| self.with_id(view.id()))
    }

    #[must_use]
    pub fn position(&self, index: usize) -> Option<Self> {
        self.view()
            .position(index)
            .map(|view| self.with_id(view.id()))
    }

    #[must_use]
    pub fn attribute_space(&self) -> Option<Self> {
        self.view()
            .attribute_space()
            .map(|view| self.with_id(view.id()))
    }

    #[must_use]
    pub fn name(&self) -> Option<&str> {
        (!self.is_selected_root())
            .then(|| self.node().binding_name())
            .flatten()
    }

    #[must_use]
    pub fn index(&self) -> Option<usize> {
        self.node().position()
    }

    #[must_use]
    pub fn identity(&self) -> Option<&str> {
        self.node().identity()
    }

    #[must_use]
    pub fn semantic_type(&self) -> Option<&str> {
        self.node()
            .datatype()
            .or_else(|| semantic_type(self.node().representation_kind()))
    }

    #[cfg(feature = "sansa")]
    fn runtime_semantic_type(&self) -> Option<String> {
        let node = self.node();
        if let Some(datatype) = node.datatype() {
            return Some(format_datatype_descriptor(&DatatypeDescriptor {
                datatype: datatype.to_owned(),
                generics: node.generics().to_vec(),
                clarifiers: node.clarifiers().to_vec(),
            }));
        }
        semantic_type(node.representation_kind()).map(str::to_owned)
    }

    #[must_use]
    pub fn datatype(&self) -> Option<&str> {
        self.node().datatype()
    }

    #[must_use]
    pub fn generics(&self) -> Vec<AeonSansaGenericArgument> {
        self.node()
            .generics()
            .iter()
            .map(generic_argument)
            .collect()
    }

    #[must_use]
    pub fn clarifiers(&self) -> Vec<AeonSansaClarifier> {
        self.node().clarifiers().iter().map(clarifier).collect()
    }

    #[must_use]
    pub fn representation_kind(&self) -> &str {
        self.node().representation_kind()
    }

    #[must_use]
    pub fn scalar_kind(&self) -> Option<&'static str> {
        scalar_kind(self.node().representation_kind())
    }

    #[must_use]
    pub fn null_reason(&self) -> Option<&str> {
        (self.node().representation_kind() == "NullLiteral")
            .then(|| self.node().value())
            .flatten()
    }

    #[must_use]
    pub fn numeric_lexeme(&self) -> Option<&str> {
        (self.node().representation_kind() == "NumberLiteral")
            .then(|| self.node().value())
            .flatten()
    }

    #[must_use]
    pub fn radix_base(&self) -> Option<u32> {
        if self.node().representation_kind() != "RadixLiteral" {
            return None;
        }
        aeon_core::resolve_radix_base_from_components(
            self.node().datatype(),
            self.node().clarifiers(),
        )
        .base()
        .map(|base| base as u32)
    }

    #[must_use]
    pub fn radix_scale(&self) -> Option<usize> {
        if self.node().representation_kind() != "RadixLiteral" {
            return None;
        }
        radix_scale(self.node().value()?, self.radix_base())
    }

    #[must_use]
    pub fn value(&self) -> Option<AeonSansaValue> {
        let node = self.node();
        let value = node.value();
        match node.representation_kind() {
            "StringLiteral" | "ProseLiteral" | "DateLiteral" | "DateTimeLiteral"
            | "TimeLiteral" | "WTCDateTimeLiteral" | "HexLiteral" | "RadixLiteral"
            | "EncodingLiteral" | "SeparatorLiteral" | "SymbolicLiteral" | "ToggleLiteral" => {
                value.map(|value| AeonSansaValue::Text(value.to_owned()))
            }
            "NumberLiteral" => match self.numeric_materialization {
                AeonNumericMaterialization::Lossless => {
                    value.map(|value| AeonSansaValue::NumberLexeme(value.to_owned()))
                }
                AeonNumericMaterialization::Native => value
                    .and_then(|value| value.parse::<f64>().ok())
                    .map(AeonSansaValue::NativeNumber),
            },
            "InfinityLiteral" => Some(AeonSansaValue::NonFinite(if value == Some("-Infinity") {
                AeonSansaNonFinite::NegativeInfinity
            } else {
                AeonSansaNonFinite::PositiveInfinity
            })),
            "NaNLiteral" => Some(AeonSansaValue::NonFinite(AeonSansaNonFinite::NaN)),
            "BooleanLiteral" => value.map(|value| AeonSansaValue::Boolean(value == "true")),
            "NullLiteral" => Some(AeonSansaValue::Null),
            "SansaAddressLiteral" => value.map(|value| AeonSansaValue::Address {
                address: value.to_owned(),
                canonical: value.to_owned(),
            }),
            "CloneReference" | "PointerReference" => value.map(|value| {
                let path = self.reference_target(value);
                let kind = if node.representation_kind() == "PointerReference" {
                    AeonSansaReferenceKind::Pointer
                } else {
                    AeonSansaReferenceKind::Clone
                };
                let sigil = if kind == AeonSansaReferenceKind::Pointer {
                    "~>"
                } else {
                    "~"
                };
                AeonSansaValue::Reference {
                    kind,
                    canonical: format!("{sigil}{path}"),
                    path,
                }
            }),
            _ => None,
        }
    }

    fn reference_target(&self, address: &str) -> String {
        if self.scope == DocumentScope::Full
            && let Some(suffix) = address.strip_prefix('$')
        {
            // Complete Telex targets are body-relative. The graph's existing
            // source and decoded-event routes use the containing plane.
            let plane = if self.document.input() != DocumentInput::CompleteTelex
                && self.node().source_plane() == Some(DocumentSourcePlane::Header)
            {
                "header"
            } else {
                "body"
            };
            return format!("$.{plane}{suffix}");
        }
        address.to_owned()
    }

    #[cfg(feature = "sansa")]
    fn runtime_value(&self) -> Option<runtime::value_semantics::Value> {
        use runtime::value_semantics::{FiniteNumber, Value};

        let node = self.node();
        if node.representation_kind() == "NodeLiteral" {
            return Some(Value::Container {
                kind: String::from("NodeLiteral"),
                payload: self.runtime_node_payload(),
            });
        }
        if is_container_kind(node.representation_kind()) {
            return Some(Value::Container {
                kind: node.representation_kind().to_owned(),
                payload: self.runtime_container_payload(),
            });
        }

        let payload = node.value();
        Some(match node.representation_kind() {
            "StringLiteral" => Value::String(payload?.to_owned()),
            "NumberLiteral" => Value::FiniteNumber(FiniteNumber::parse(payload?).ok()?),
            "InfinityLiteral" if payload == Some("-Infinity") => Value::NegativeInfinity,
            "InfinityLiteral" => Value::PositiveInfinity,
            "NaNLiteral" => Value::Nan,
            "BooleanLiteral" => Value::Boolean(payload? == "true"),
            "ToggleLiteral" => Value::Toggle(payload?.to_owned()),
            "HexLiteral" => Value::Hex(payload?.to_owned()),
            "RadixLiteral" => Value::Radix {
                payload: payload?.to_owned(),
                semantic_type: self
                    .runtime_semantic_type()
                    .unwrap_or_else(|| String::from("radix")),
            },
            "EncodingLiteral" => Value::Encoding(payload?.to_owned()),
            "SeparatorLiteral" => Value::Separator(payload?.to_owned()),
            "SymbolicLiteral" => Value::Symbol(payload?.to_owned()),
            "SansaAddressLiteral" => Value::SansaAddress(payload?.to_owned()),
            "DateLiteral" => Value::Temporal {
                payload: payload?.to_owned(),
                semantic_type: self
                    .runtime_semantic_type()
                    .unwrap_or_else(|| String::from("date")),
            },
            "TimeLiteral" => Value::Temporal {
                payload: payload?.to_owned(),
                semantic_type: self
                    .runtime_semantic_type()
                    .unwrap_or_else(|| String::from("time")),
            },
            "DateTimeLiteral" => Value::Temporal {
                payload: payload?.to_owned(),
                semantic_type: self
                    .runtime_semantic_type()
                    .unwrap_or_else(|| String::from("datetime")),
            },
            "WTCDateTimeLiteral" => Value::Temporal {
                payload: payload?.to_owned(),
                semantic_type: self
                    .runtime_semantic_type()
                    .unwrap_or_else(|| String::from("wtc")),
            },
            "NullLiteral" => Value::ExplicitNull {
                reason: payload.unwrap_or_default().to_owned(),
            },
            "CloneReference" | "PointerReference" => Value::ReferenceForm {
                kind: node.representation_kind().to_owned(),
                target: self.reference_target(payload?),
            },
            _ => Value::String(payload?.to_owned()),
        })
    }

    #[cfg(feature = "sansa")]
    fn runtime_node_payload(&self) -> runtime::value_semantics::ContainerValue {
        use std::collections::BTreeMap;

        use runtime::value_semantics::{ContainerValue, Value};

        let mut node = BTreeMap::new();
        if let Some(tag) = self.node_tag() {
            node.insert(
                String::from("tag"),
                ContainerValue::Scalar(Box::new(Value::String(tag.to_owned()))),
            );
        }
        if let Some(attributes) = self.attribute_space() {
            node.insert(
                String::from("attributes"),
                attributes.runtime_container_payload(),
            );
        }
        let children = self.children();
        node.insert(
            String::from("children"),
            Self::runtime_sequence_payload(&children),
        );
        ContainerValue::Object(node)
    }

    #[cfg(feature = "sansa")]
    fn runtime_container_payload(&self) -> runtime::value_semantics::ContainerValue {
        use std::collections::BTreeMap;

        use runtime::value_semantics::ContainerValue;

        let children = self.children();
        let sequence = is_sequence_kind(self.representation_kind())
            || (!children.is_empty() && children.iter().all(|child| child.index().is_some()));
        if sequence {
            return Self::runtime_sequence_payload(&children);
        }

        let mut entries = BTreeMap::new();
        for child in children {
            if let Some(name) = child.name() {
                entries.insert(name.to_owned(), child.runtime_container_entry());
            }
        }
        ContainerValue::Object(entries)
    }

    #[cfg(feature = "sansa")]
    fn runtime_sequence_payload(children: &[Self]) -> runtime::value_semantics::ContainerValue {
        use runtime::value_semantics::ContainerValue;

        if children
            .iter()
            .enumerate()
            .all(|(ordinal, child)| child.index() == Some(ordinal))
        {
            return ContainerValue::Sequence(
                children.iter().map(Self::runtime_container_entry).collect(),
            );
        }
        // Preserve sparse positions for equality without allocating entries
        // for the missing positions.
        ContainerValue::Object(
            children
                .iter()
                .filter_map(|child| {
                    Some((child.index()?.to_string(), child.runtime_container_entry()))
                })
                .collect(),
        )
    }

    #[cfg(feature = "sansa")]
    fn runtime_container_entry(&self) -> runtime::value_semantics::ContainerValue {
        use runtime::value_semantics::{ContainerValue, Value};

        let kind = self.representation_kind();
        if kind == "NodeLiteral" {
            self.runtime_node_payload()
        } else if is_container_kind(kind) {
            let payload = self.runtime_container_payload();
            if is_sequence_kind(kind) && matches!(payload, ContainerValue::Object(_)) {
                // Within another container, distinguish a sparse sequence
                // from a named object with the same numeric keys.
                return ContainerValue::Scalar(Box::new(Value::Container {
                    kind: kind.to_owned(),
                    payload,
                }));
            }
            payload
        } else {
            self.runtime_value()
                .map(|value| ContainerValue::Scalar(Box::new(value)))
                .unwrap_or(ContainerValue::Null)
        }
    }

    #[must_use]
    pub fn node_tag(&self) -> Option<&str> {
        self.node().tag()
    }

    #[must_use]
    pub fn source_plane(&self) -> Option<&'static str> {
        if self.is_selected_root() || self.node().representation_kind() == "attributeSpace" {
            return None;
        }
        self.node().source_plane().map(|plane| match plane {
            DocumentSourcePlane::Header => "header",
            DocumentSourcePlane::Body => "body",
        })
    }

    #[must_use]
    pub fn origin(&self) -> Option<&str> {
        self.node().origin()
    }

    #[must_use]
    pub fn span(&self) -> Option<&str> {
        self.node().span()
    }

    #[must_use]
    pub fn lineage(&self) -> &'static str {
        match self.node().lineage() {
            NodeLineage::Synthetic => "synthetic",
            NodeLineage::PortableEvent { .. } => "portable_event",
        }
    }

    fn node(&self) -> &DocumentNode {
        self.document
            .node(self.id)
            .expect("a SANSA binding always references a document node")
    }

    fn view(&self) -> aeon_document::DocumentView<'_> {
        self.document
            .view(self.scope, self.id)
            .expect("a SANSA binding is always visible in its selected scope")
    }

    fn with_id(&self, id: NodeId) -> Self {
        Self {
            document: Arc::clone(&self.document),
            scope: self.scope,
            id,
            numeric_materialization: self.numeric_materialization,
        }
    }

    fn is_selected_root(&self) -> bool {
        self.id
            == match self.scope {
                DocumentScope::Payload => self.document.payload_root(),
                DocumentScope::Header => self.document.header_root(),
                DocumentScope::Full => self.document.full_root(),
            }
    }
}

fn generic_argument(argument: &GenericArgument) -> AeonSansaGenericArgument {
    match argument {
        GenericArgument::Datatype(descriptor) => {
            AeonSansaGenericArgument::Datatype(datatype_descriptor(descriptor))
        }
        GenericArgument::NumberLiteral(value) => {
            AeonSansaGenericArgument::NumberLiteral(value.clone())
        }
    }
}

fn datatype_descriptor(descriptor: &DatatypeDescriptor) -> AeonSansaDatatypeDescriptor {
    AeonSansaDatatypeDescriptor {
        datatype: descriptor.datatype.clone(),
        generics: descriptor.generics.iter().map(generic_argument).collect(),
        clarifiers: descriptor.clarifiers.iter().map(clarifier).collect(),
    }
}

fn clarifier(value: &DatatypeClarifier) -> AeonSansaClarifier {
    AeonSansaClarifier {
        kind: match value.kind {
            ClarifierKind::StringLiteral => AeonSansaClarifierKind::StringLiteral,
            ClarifierKind::NumberLiteral => AeonSansaClarifierKind::NumberLiteral,
        },
        value: value.value.clone(),
    }
}

fn semantic_type(kind: &str) -> Option<&'static str> {
    match kind {
        "StringLiteral" => Some("string"),
        "NumberLiteral" => Some("number"),
        "InfinityLiteral" => Some("infinity"),
        "NaNLiteral" => Some("nan"),
        "NullLiteral" => Some("null"),
        "BooleanLiteral" => Some("boolean"),
        "ToggleLiteral" => Some("toggle"),
        "HexLiteral" => Some("hex"),
        "RadixLiteral" => Some("radix"),
        "EncodingLiteral" => Some("encoding"),
        "SeparatorLiteral" => Some("sep"),
        "SymbolicLiteral" => Some("symbol"),
        "SansaAddressLiteral" => Some("sansa"),
        "DateLiteral" => Some("date"),
        "TimeLiteral" => Some("time"),
        "DateTimeLiteral" => Some("datetime"),
        "WTCDateTimeLiteral" => Some("wtc"),
        _ => None,
    }
}

fn scalar_kind(kind: &str) -> Option<&'static str> {
    match kind {
        "ProseLiteral" => Some("string"),
        "NumberLiteral" => Some("number"),
        "NullLiteral" => Some("null"),
        "InfinityLiteral" => Some("infinity"),
        "NaNLiteral" => Some("nan"),
        "ToggleLiteral" => Some("toggle"),
        "HexLiteral" => Some("hex"),
        "RadixLiteral" => Some("radix"),
        "EncodingLiteral" => Some("encoding"),
        "SeparatorLiteral" => Some("separator"),
        "SymbolicLiteral" => Some("symbol"),
        "SansaAddressLiteral" => Some("sansaAddress"),
        "DateLiteral" => Some("date"),
        "TimeLiteral" => Some("time"),
        "DateTimeLiteral" => Some("datetime"),
        "WTCDateTimeLiteral" => Some("wtc"),
        "CloneReference" | "PointerReference" => Some("referenceForm"),
        _ => None,
    }
}

#[cfg(feature = "sansa")]
fn is_container_kind(kind: &str) -> bool {
    matches!(
        kind,
        "ObjectNode" | "ListNode" | "TupleLiteral" | "attributeSpace"
    )
}

#[cfg(feature = "sansa")]
fn is_sequence_kind(kind: &str) -> bool {
    matches!(kind, "ListNode" | "TupleLiteral")
}

fn radix_scale(value: &str, base: Option<u32>) -> Option<usize> {
    let mut saw_digit = false;
    let mut saw_point = false;
    let mut scale = 0;
    let mut characters = value.chars().peekable();
    if matches!(characters.peek(), Some('+' | '-')) {
        characters.next();
    }
    for character in characters {
        if character == '.' {
            if saw_point {
                return None;
            }
            saw_point = true;
            continue;
        }
        if character == '_' {
            continue;
        }
        let digit = radix_digit_value(character)?;
        if base.is_some_and(|base| digit >= base) {
            return None;
        }
        saw_digit = true;
        if saw_point {
            scale += 1;
        }
    }
    (saw_digit && (!saw_point || scale > 0)).then_some(scale)
}

fn radix_digit_value(character: char) -> Option<u32> {
    match character {
        '0'..='9' => Some(character as u32 - '0' as u32),
        'A'..='Z' => Some(character as u32 - 'A' as u32 + 10),
        'a'..='z' => Some(character as u32 - 'a' as u32 + 36),
        '&' => Some(62),
        '!' => Some(63),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use aeon_core::{CompileOptions, DatatypePolicy};
    use serde_json::{Map, Value, json};

    use super::*;
    use crate::{
        CapabilityState, CompileToTelexOptions, TelexLimits, aeon_to_telex, load_telex_graph_str,
    };

    #[test]
    fn prose_keeps_its_text_and_declared_type_across_source_and_telex() {
        let source = ":x=>`  H`\nx=>`  body`\ny:prose=>`  text`";
        let mut opts = CompileToTelexOptions::default();
        opts.telex.include_headers = true;
        let wire = aeon_to_telex(source, opts).telex.expect("Telex 2");
        let compiled = AeonDocument::compile(source, CompileOptions::default()).expect("document");
        let decoded = load_telex_graph_str(&wire, &TelexLimits::default()).expect("graph");
        for doc in [compiled, decoded] {
            let ns = AeonSansaNamespace::new(doc, AeonSansaScope::Full, Default::default());
            for (path, text, datatype) in [
                ("$.header.x", "H", None),
                ("$.body.x", "body", None),
                ("$.body.y", "text", Some("prose")),
            ] {
                let binding = ns.at_exact(path).expect("binding");
                assert_eq!(binding.value(), Some(AeonSansaValue::Text(text.into())));
                assert_eq!(binding.representation_kind(), "ProseLiteral");
                assert_eq!(binding.scalar_kind(), Some("string"));
                assert_eq!(binding.datatype(), datatype);
                assert_eq!(binding.semantic_type(), datatype);
            }
        }
    }

    #[test]
    fn full_telex_namespace_resolves_reference_forms_in_the_body_plane() {
        let wire = concat!(
            "telex.aes=2\nprojection=aeon.document.v1\n",
            "\nheader=$.[\"aeon:link\"]\nkind=PointerReference\nvalue=$.target\n",
            "\nheader=$.[\"aeon:copy\"]\nkind=CloneReference\nvalue=$.target\n",
            "\npath=$.target\nkind=StringLiteral\nvalue=body\n",
        );
        let graph = load_telex_graph_str(wire, &TelexLimits::default()).expect("Telex graph");
        let namespace = AeonSansaNamespace::new(
            graph,
            AeonSansaScope::Full,
            AeonNumericMaterialization::Lossless,
        );
        assert!(namespace.at_exact("$.body.target").is_some());
        for (member, kind, sigil) in [
            ("aeon:link", AeonSansaReferenceKind::Pointer, "~>"),
            ("aeon:copy", AeonSansaReferenceKind::Clone, "~"),
        ] {
            let binding = namespace
                .at_exact(&format!("$.header.[\"{member}\"]"))
                .expect("header reference");
            assert_eq!(
                binding.value(),
                Some(AeonSansaValue::Reference {
                    kind,
                    path: "$.body.target".to_owned(),
                    canonical: format!("{sigil}$.body.target"),
                }),
            );
            #[cfg(feature = "sansa")]
            assert!(matches!(
                binding.runtime_value(),
                Some(runtime::value_semantics::Value::ReferenceForm { target, .. })
                    if target == "$.body.target"
            ));
        }
    }

    #[test]
    fn header_reference_from_decoded_events_keeps_its_containing_plane() {
        use aeon_core::PortableAesCompatibilityEvent;

        let target = PortableAesCompatibilityEvent {
            path: None,
            header: Some(r#"$.["aeon:target"]"#.to_owned()),
            kind: "StringLiteral",
            tag: None,
            identity: None,
            datatype: None,
            generics: Vec::new(),
            clarifiers: Vec::new(),
            value: Some("header".to_owned()),
            origin: None,
            span: None,
        };
        let reference = PortableAesCompatibilityEvent {
            header: Some(r#"$.["aeon:link"]"#.to_owned()),
            kind: "PointerReference",
            value: target.header.clone(),
            ..target.clone()
        };
        let graph = AeonDocument::from_portable_events(b"", vec![target, reference])
            .expect("decoded events graph");
        let namespace = AeonSansaNamespace::new(
            graph,
            AeonSansaScope::Full,
            AeonNumericMaterialization::Lossless,
        );
        assert!(matches!(
            namespace.at_exact(r#"$.header.["aeon:link"]"#).expect("header link").value(),
            Some(AeonSansaValue::Reference { path, .. }) if path == r#"$.header.["aeon:target"]"#
        ));
    }

    #[test]
    #[cfg(feature = "sansa")]
    fn telex_query_equality_keeps_sparse_indexes_inside_nested_containers() {
        let mut wire = String::from("telex.aes=2\n");
        for (name, kind, child) in [
            ("left", "ListNode", "[2]"),
            ("equal", "ListNode", "[2]"),
            ("dense", "ListNode", "[0]"),
            ("otherGap", "ListNode", "[3]"),
            ("named", "ObjectNode", ".[\"2\"]"),
        ] {
            use std::fmt::Write as _;
            write!(
                wire,
                "\npath=$.{name}\nkind=ObjectNode\n\npath=$.{name}.items\nkind={kind}\n\npath=$.{name}.items{child}\nkind=StringLiteral\nvalue=same\n"
            ).expect("write Telex");
        }
        let graph = load_telex_graph_str(&wire, &TelexLimits::default()).expect("Telex graph");
        let namespace = AeonSansaNamespace::new(
            graph,
            AeonSansaScope::Payload,
            AeonNumericMaterialization::Lossless,
        );
        for (right, expected) in [("equal", 1), ("dense", 0), ("otherGap", 0), ("named", 0)] {
            for suffix in ["", ".items"] {
                let result = namespace.evaluate_query(
                    &format!("from $.left{suffix}\nwhere . == $.{right}{suffix}\nselect ."),
                    &Default::default(),
                );
                if right == "named" && suffix == ".items" {
                    assert_eq!(
                        result.errors[0].code,
                        "SANSA_QUERY_EVALUATE_INVALID_COMPARISON"
                    );
                } else {
                    assert!(result.is_ok(), "{right}{suffix}: {:?}", result.errors);
                }
                assert_eq!(result.results.len(), expected, "{right}{suffix}");
            }
        }
    }

    #[test]
    fn source_and_complete_telex_match_shared_namespace_projection() {
        let contract: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../../test-fixtures/document-projection/aeon-document-projection.v1.json"
        )))
        .expect("parse document projection contract");

        for fixture in contract["fixtures"].as_array().expect("fixtures") {
            let options = &fixture["compileOptions"];
            let mut compile_options = CompileOptions::legacy();
            if let Some(depth) = options["maxAttributeDepth"].as_u64() {
                compile_options.max_attribute_depth = depth as usize;
            }
            compile_options.datatype_policy = match options["datatypePolicy"].as_str() {
                Some("allow_custom") => Some(DatatypePolicy::AllowCustom),
                Some("reserved_only") => Some(DatatypePolicy::ReservedOnly),
                None => None,
                Some(value) => panic!("unknown datatype policy {value}"),
            };
            let historical_source = fixture["source"].as_str().expect("fixture source");
            let original = "nodeValue:node = <tag(\"hello\")>";
            let revised = "<tag:node(\"hello\")>";
            let source = historical_source.replace(original, revised);
            let document = AeonDocument::compile(&source, compile_options.clone())
                .expect("compile fixture document");
            let limits = TelexLimits {
                max_attribute_depth: compile_options.max_attribute_depth,
                ..TelexLimits::default()
            };
            let mut export_options = CompileToTelexOptions {
                compile: compile_options,
                ..CompileToTelexOptions::default()
            };
            export_options.telex.include_headers = true;
            export_options.telex.source_bytes = Some(source.as_bytes().to_vec());
            export_options.telex.limits = limits;
            let export = aeon_to_telex(&source, export_options);
            let wire = export.telex.unwrap_or_else(|| {
                panic!(
                    "export fixture {}: {:?}",
                    fixture["id"], export.encode_error
                )
            });
            let telex_document =
                crate::load_telex_graph_str_legacy(&wire, &limits).expect("load fixture graph");
            assert_eq!(document.input(), DocumentInput::AeonSource);
            assert_eq!(telex_document.input(), DocumentInput::CompleteTelex);
            assert_eq!(telex_document.profile(), document.profile());
            assert_eq!(telex_document.projection(), document.projection());
            let source_capabilities = document.capabilities();
            let telex_capabilities = telex_document.capabilities();
            assert_eq!(source_capabilities.source_bytes, CapabilityState::Complete);
            assert_eq!(
                telex_capabilities.source_bytes,
                CapabilityState::NotSupplied
            );
            assert_eq!(
                source_capabilities.authored_lexemes,
                CapabilityState::NotCollected
            );
            assert_eq!(
                telex_capabilities.authored_lexemes,
                CapabilityState::NotSupplied
            );
            assert_eq!(source_capabilities.origin, telex_capabilities.origin);
            assert_eq!(source_capabilities.span, telex_capabilities.span);
            assert_eq!(
                source_capabilities.portable_extensions,
                CapabilityState::NotCollected
            );
            assert_eq!(
                telex_capabilities.portable_extensions,
                CapabilityState::NotSupplied
            );
            assert_eq!(
                source_capabilities.unknown_telex_fields,
                CapabilityState::NotApplicable
            );
            assert_eq!(
                telex_capabilities.unknown_telex_fields,
                CapabilityState::NotSupplied
            );
            assert_eq!(telex_capabilities.event_order, CapabilityState::Complete);
            assert_eq!(
                telex_capabilities.semantic_projection,
                CapabilityState::Complete
            );

            for (scope_name, expected) in fixture["scopes"].as_object().expect("scopes") {
                let scope = match scope_name.as_str() {
                    "payload" => AeonSansaScope::Payload,
                    "header" => AeonSansaScope::Header,
                    "full" => AeonSansaScope::Full,
                    value => panic!("unknown scope {value}"),
                };
                let namespace = AeonSansaNamespace::new(
                    document.clone(),
                    scope,
                    AeonNumericMaterialization::Lossless,
                );
                let mut actual = snapshot_namespace(&namespace);
                let telex_namespace = AeonSansaNamespace::new(
                    telex_document.clone(),
                    scope,
                    AeonNumericMaterialization::Lossless,
                );
                assert_eq!(
                    actual,
                    snapshot_namespace(&telex_namespace),
                    "source and Telex fixture {} ({scope_name})",
                    fixture["id"]
                );
                let mut expected = expected.clone();
                if fixture["id"] == "document-plane-scopes" && scope_name != "payload" {
                    // This shared fixture still records the historical source
                    // adapter spelling. Rust's document/Telex surfaces now use
                    // the revised v1 header address for the same member.
                    let (old, new) = if scope_name == "header" {
                        (r#"$.["aeon:mode"]"#, "$.mode")
                    } else {
                        (r#"$.header.["aeon:mode"]"#, "$.header.mode")
                    };
                    for row in expected.as_array_mut().expect("scope rows") {
                        for field in ["address", "parent"] {
                            if row[field].as_str() == Some(old) {
                                row[field] = Value::String(new.to_owned());
                            }
                        }
                        if let Some(children) = row["children"].as_array_mut() {
                            for child in children {
                                if child.as_str() == Some(old) {
                                    *child = Value::String(new.to_owned());
                                }
                            }
                        }
                        if row["sourcePlane"] == "header" && row["name"] == "aeon:mode" {
                            row["name"] = Value::String("mode".to_owned());
                        }
                    }
                }
                if let Some(start) = historical_source.find(original) {
                    revise_fixture_node_rows(
                        &mut expected,
                        &source,
                        start,
                        original.len() - revised.len(),
                    );
                }
                omit_partial_sequence_spans(&mut actual);
                omit_partial_sequence_spans(&mut expected);
                assert_eq!(
                    actual,
                    expected,
                    "{} ({scope_name})",
                    fixture["id"].as_str().expect("fixture id")
                );
            }
        }
    }

    #[test]
    fn exposes_only_exact_rust_source_spans() {
        let document = AeonDocument::compile(
            "named = 1\nsequence = [2]\n<node:node(\"value\")>",
            CompileOptions::default(),
        )
        .expect("compile document");
        let namespace = AeonSansaNamespace::new(
            document,
            AeonSansaScope::Payload,
            AeonNumericMaterialization::Lossless,
        );

        assert_eq!(
            namespace
                .at_exact("$.named")
                .and_then(|binding| binding.span().map(str::to_owned))
                .as_deref(),
            Some("0:9")
        );
        assert_eq!(
            namespace
                .at_exact("$.sequence[0]")
                .and_then(|binding| binding.span().map(str::to_owned)),
            None
        );
        assert!(
            namespace
                .at_exact("$.node")
                .and_then(|binding| binding.span().map(str::to_owned))
                .is_some()
        );
        assert_eq!(
            namespace
                .at_exact("$.node[0]")
                .and_then(|binding| binding.span().map(str::to_owned)),
            None
        );
    }

    #[test]
    fn handle_navigation_supports_parent_then_sibling_without_recursive_copies() {
        let document = AeonDocument::compile(
            "inventory = { items = [{ sku = \"A1\", qty = 2 }] }",
            CompileOptions::default(),
        )
        .expect("compile document");
        let namespace = AeonSansaNamespace::new(
            document,
            AeonSansaScope::Payload,
            AeonNumericMaterialization::Lossless,
        );
        let sku = namespace
            .root()
            .member("inventory")
            .and_then(|binding| binding.member("items"))
            .and_then(|binding| binding.position(0))
            .and_then(|binding| binding.member("sku"))
            .expect("sku binding");
        let item = sku.parent().expect("item parent");
        let quantity = item.member("qty").expect("quantity sibling");

        assert_eq!(item.address(), "$.inventory.items[0]");
        assert_eq!(quantity.address(), "$.inventory.items[0].qty");
        assert_eq!(quantity.numeric_lexeme(), Some("2"));
    }

    #[cfg(not(feature = "sansa"))]
    #[test]
    fn advertises_projection_without_claiming_resolve_or_query() {
        let document = AeonDocument::compile("value = 1", CompileOptions::default())
            .expect("compile document");
        let namespace = AeonSansaNamespace::new(
            document,
            AeonSansaScope::Payload,
            AeonNumericMaterialization::Lossless,
        );

        assert_eq!(
            namespace.capabilities(),
            AeonSansaCapabilities {
                namespace_projection: AeonSansaCapabilityState::Complete,
                exact_address_lookup: AeonSansaCapabilityState::Complete,
                address_parsing: AeonSansaCapabilityState::NotExposed,
                child_identity_selectors: AeonSansaCapabilityState::NotExposed,
                resolve: AeonSansaCapabilityState::NotExposed,
                query: AeonSansaCapabilityState::NotExposed,
                mutate_plan: AeonSansaCapabilityState::NotExposed,
                mutate_target_validation: AeonSansaCapabilityState::NotExposed,
                mutate_apply: AeonSansaCapabilityState::NotExposed,
                local_spaces: AeonSansaCapabilityState::NotExposed,
            }
        );
        assert!(namespace.at_exact("$.value").is_some());
        assert!(namespace.at_exact("$.*").is_none());
    }

    #[cfg(feature = "sansa")]
    #[test]
    fn maps_every_scalar_literal_family_to_exact_runtime_values() {
        use runtime::value_semantics::{FiniteNumber, Value};

        let namespace = AeonSansaNamespace::compile(
            r#"
text = "hello"
number = 1.20
positive = Infinity
negative = -Infinity
not_number = NaN
boolean = true
toggle:toggle = on
hex:hex = #ff_ff
radix:radix[16] = %ff
encoded:encoding = &QmFzZTY0IQ==
separator:sep["."] = ^1.2
symbol:symbol = |approved|
address:sansa = $.text
date:date = 2024-02-29
time:time = 10:11:12.123Z
datetime:datetime = 2024-02-29T10:11:12Z
wtc:wtc = 2024-02-29T10:11:12Z&Europe/Brussels
nothing:null = !"postponed"
copy = ~text
pointer = ~>text
"#,
            CompileOptions::default(),
            AeonSansaScope::Payload,
            AeonNumericMaterialization::Lossless,
        )
        .expect("compile literal namespace");

        let expected = [
            ("$.text", Value::String(String::from("hello"))),
            (
                "$.number",
                Value::FiniteNumber(FiniteNumber::parse("1.2").expect("finite number")),
            ),
            ("$.positive", Value::PositiveInfinity),
            ("$.negative", Value::NegativeInfinity),
            ("$.not_number", Value::Nan),
            ("$.boolean", Value::Boolean(true)),
            ("$.toggle", Value::Toggle(String::from("on"))),
            ("$.hex", Value::Hex(String::from("ffff"))),
            (
                "$.radix",
                Value::Radix {
                    payload: String::from("ff"),
                    semantic_type: String::from("radix[16]"),
                },
            ),
            ("$.encoded", Value::Encoding(String::from("QmFzZTY0IQ=="))),
            ("$.separator", Value::Separator(String::from("1.2"))),
            ("$.symbol", Value::Symbol(String::from("approved"))),
            ("$.address", Value::SansaAddress(String::from("$.text"))),
            (
                "$.date",
                Value::Temporal {
                    payload: String::from("2024-02-29"),
                    semantic_type: String::from("date"),
                },
            ),
            (
                "$.time",
                Value::Temporal {
                    payload: String::from("10:11:12.123Z"),
                    semantic_type: String::from("time"),
                },
            ),
            (
                "$.datetime",
                Value::Temporal {
                    payload: String::from("2024-02-29T10:11:12Z"),
                    semantic_type: String::from("datetime"),
                },
            ),
            (
                "$.wtc",
                Value::Temporal {
                    payload: String::from("2024-02-29T10:11:12Z&Europe/Brussels"),
                    semantic_type: String::from("wtc"),
                },
            ),
            (
                "$.nothing",
                Value::ExplicitNull {
                    reason: String::from("postponed"),
                },
            ),
            (
                "$.copy",
                Value::ReferenceForm {
                    kind: String::from("CloneReference"),
                    target: String::from("$.text"),
                },
            ),
            (
                "$.pointer",
                Value::ReferenceForm {
                    kind: String::from("PointerReference"),
                    target: String::from("$.text"),
                },
            ),
        ];

        for (address, value) in expected {
            let binding = namespace.at_exact(address).expect("binding should exist");
            assert_eq!(binding.runtime_value(), Some(value), "{address}");
        }

        for (address, semantic_type) in [("$.radix", "radix[16]"), ("$.separator", "sep[\".\"]")] {
            let binding = namespace.at_exact(address).expect("binding should exist");
            assert_eq!(
                runtime::resolve::Namespace::semantic_type(&namespace, &binding).as_deref(),
                Some(semantic_type),
                "{address}"
            );
        }
    }

    #[cfg(feature = "sansa")]
    #[test]
    fn node_equality_includes_tags_attributes_and_ordered_content() {
        use runtime::evaluate::EvaluateOptions;

        let namespace = AeonSansaNamespace::compile(
            r#"
left:list = [<alpha@{tone = "warm"}("x", "y")>]
same:list = [<alpha@{tone = "warm"}("x", "y")>]
different_tag:list = [<beta@{tone = "warm"}("x", "y")>]
different_attribute:list = [<alpha@{tone = "cool"}("x", "y")>]
different_child_order:list = [<alpha@{tone = "warm"}("y", "x")>]
"#,
            CompileOptions::default(),
            AeonSansaScope::Payload,
            AeonNumericMaterialization::Lossless,
        )
        .expect("compile node namespace");

        for (target, expected_matches) in [
            ("same", 1),
            ("different_tag", 0),
            ("different_attribute", 0),
            ("different_child_order", 0),
        ] {
            let query = format!("from $.left[0]\nwhere . == $.{target}[0]\nselect .");
            let output = namespace.evaluate_query(&query, &EvaluateOptions::default());
            assert!(output.is_ok(), "{target}: {:?}", output.errors);
            assert_eq!(output.results.len(), expected_matches, "{target}");
        }

        let node = namespace.at_exact("$.left[0]").expect("node");
        assert_eq!(node.node_tag(), Some("alpha"));
        let child = namespace.at_exact("$.left[0][0]").expect("direct child");
        assert_eq!(
            child.runtime_value(),
            Some(runtime::value_semantics::Value::String("x".to_owned()))
        );
    }

    #[cfg(feature = "sansa")]
    #[test]
    fn resolves_and_queries_the_document_through_the_shared_runtime() {
        use runtime::evaluate::{EvaluateOptions, EvaluatedValue};
        use runtime::resolve::ResolveOptions;

        let document = AeonDocument::compile(
            r#"
inventory = {
  items = [
    { sku = "A-100", qty = 2, stage = |approved| },
    { sku = "B-200", qty = 0, stage = |held| }
  ]
}
left = { code = "same", stage = |approved|, counts = [1, 2] }
right = { code = "same", stage = |approved|, counts = [1, 2] }
"#,
            CompileOptions::default(),
        )
        .expect("compile document");
        let namespace = AeonSansaNamespace::new(
            document,
            AeonSansaScope::Payload,
            AeonNumericMaterialization::Lossless,
        );

        assert_eq!(
            namespace.capabilities(),
            AeonSansaCapabilities {
                namespace_projection: AeonSansaCapabilityState::Complete,
                exact_address_lookup: AeonSansaCapabilityState::Complete,
                address_parsing: AeonSansaCapabilityState::Complete,
                child_identity_selectors: AeonSansaCapabilityState::Experimental,
                resolve: AeonSansaCapabilityState::Complete,
                query: AeonSansaCapabilityState::Complete,
                mutate_plan: AeonSansaCapabilityState::Experimental,
                mutate_target_validation: AeonSansaCapabilityState::Experimental,
                mutate_apply: AeonSansaCapabilityState::NotExposed,
                local_spaces: AeonSansaCapabilityState::NotExposed,
            }
        );

        let resolved =
            namespace.resolve_address("$.inventory.items.*.sku", &ResolveOptions::default());
        assert!(resolved.is_ok(), "{:?}", resolved.errors);
        assert_eq!(
            resolved
                .bindings
                .iter()
                .map(AeonSansaBinding::address)
                .collect::<Vec<_>>(),
            ["$.inventory.items[0].sku", "$.inventory.items[1].sku"]
        );

        let queried = namespace.evaluate_query(
            "from $.inventory.items.*\n\
             where .qty >= 2 and .stage == |approved|\n\
             select { sku = .sku qty = .qty }",
            &EvaluateOptions::default(),
        );
        assert!(queried.is_ok(), "{:?}", queried.errors);
        assert_eq!(queried.results.len(), 1);
        assert_eq!(
            queried.results[0].candidate.address(),
            "$.inventory.items[0]"
        );
        let EvaluatedValue::Object(fields) = &queried.results[0].value else {
            panic!("query projection should produce an object")
        };
        let EvaluatedValue::Bindings(sku) = &fields[0].1 else {
            panic!("sku projection should preserve its binding")
        };
        assert_eq!(sku[0].address(), "$.inventory.items[0].sku");

        let structural = namespace.evaluate_query(
            "from $.left\nwhere . == $.right\nselect .",
            &EvaluateOptions::default(),
        );
        assert!(structural.is_ok(), "{:?}", structural.errors);
        assert_eq!(structural.results.len(), 1);
    }

    fn snapshot_namespace(namespace: &AeonSansaNamespace) -> Value {
        let mut output = Vec::new();
        visit(&namespace.root(), None, &mut output);
        Value::Array(output)
    }

    fn visit(binding: &AeonSansaBinding, parent: Option<&str>, output: &mut Vec<Value>) {
        let address = binding.address();
        let mut value = Map::new();
        value.insert(String::from("address"), json!(address));
        if let Some(parent) = parent {
            value.insert(String::from("parent"), json!(parent));
        }
        insert(&mut value, "name", binding.name().map(str::to_owned));
        insert(&mut value, "index", binding.index());
        insert(
            &mut value,
            "identity",
            binding.identity().map(str::to_owned),
        );
        insert(
            &mut value,
            "semanticType",
            binding.semantic_type().map(str::to_owned),
        );
        insert(
            &mut value,
            "datatype",
            binding.datatype().map(str::to_owned),
        );
        let generics = binding.generics();
        if !generics.is_empty() {
            value.insert(
                String::from("generics"),
                Value::Array(generics.iter().map(generic_json).collect()),
            );
        } else if binding.datatype().is_some() {
            value.insert(String::from("generics"), json!([]));
        }
        let clarifiers = binding.clarifiers();
        if !clarifiers.is_empty() {
            value.insert(
                String::from("clarifiers"),
                Value::Array(clarifiers.iter().map(clarifier_json).collect()),
            );
        } else if binding.datatype().is_some() {
            value.insert(String::from("clarifiers"), json!([]));
        }
        value.insert(
            String::from("representationKind"),
            json!(binding.representation_kind()),
        );
        insert(&mut value, "scalarKind", binding.scalar_kind());
        insert(&mut value, "nullReason", binding.null_reason());
        insert(&mut value, "numericLexeme", binding.numeric_lexeme());
        insert(&mut value, "radixBase", binding.radix_base());
        insert(&mut value, "radixScale", binding.radix_scale());
        if let Some(binding_value) = binding.value() {
            value.insert(String::from("value"), sansa_value_json(&binding_value));
        }
        insert(&mut value, "nodeTag", binding.node_tag());
        insert(&mut value, "sourcePlane", binding.source_plane());
        insert(&mut value, "origin", binding.origin());
        insert(&mut value, "span", binding.span());
        let children = binding.children();
        value.insert(
            String::from("children"),
            Value::Array(
                children
                    .iter()
                    .map(|child| json!(child.address()))
                    .collect(),
            ),
        );
        let attribute_space = binding.attribute_space();
        if let Some(attribute_space) = &attribute_space {
            value.insert(
                String::from("attributeSpace"),
                json!(attribute_space.address()),
            );
        }
        output.push(Value::Object(value));

        for child in children {
            visit(&child, Some(&address), output);
        }
        if let Some(attribute_space) = attribute_space {
            visit(&attribute_space, Some(&address), output);
        }
    }

    fn insert<T: serde::Serialize>(target: &mut Map<String, Value>, name: &str, value: Option<T>) {
        if let Some(value) = value {
            target.insert(
                name.to_owned(),
                serde_json::to_value(value).expect("serialize snapshot value"),
            );
        }
    }

    fn revise_fixture_node_rows(snapshot: &mut Value, source: &str, start: usize, removed: usize) {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(source.as_bytes());
        let origin = format!(
            "sha256:{}",
            digest
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>()
        );
        let bindings = snapshot.as_array_mut().expect("scope rows");
        bindings.retain(|row| row["address"] != "$.containers.nodeValue[0]");
        for row in bindings {
            match row["address"].as_str().expect("address") {
                "$.containers" => {
                    row["children"] = json!([
                        "$.containers.series",
                        "$.containers.pair",
                        "$.containers.tag"
                    ])
                }
                "$.containers.nodeValue" => {
                    row["address"] = json!("$.containers.tag");
                    row["name"] = json!("tag");
                    row["children"] = json!(["$.containers.tag[0]"]);
                }
                "$.containers.nodeValue[0][0]" => {
                    row["address"] = json!("$.containers.tag[0]");
                    row["parent"] = json!("$.containers.tag");
                }
                _ => {}
            }
            if let Some(span) = row["span"].as_str() {
                let (from, to) = span.split_once(':').expect("span coordinates");
                let shift = |number: &str| {
                    let offset: usize = number.parse().expect("offset");
                    if offset > start {
                        offset - removed
                    } else {
                        offset
                    }
                };
                row["span"] = json!(format!("{}:{}", shift(from), shift(to)));
                row["origin"] = json!(origin);
            }
        }
    }

    fn omit_partial_sequence_spans(snapshot: &mut Value) {
        let Some(bindings) = snapshot.as_array_mut() else {
            return;
        };
        for binding in bindings {
            let Some(binding) = binding.as_object_mut() else {
                continue;
            };
            if binding.contains_key("index")
                && binding.get("representationKind").and_then(Value::as_str) != Some("NodeLiteral")
            {
                binding.remove("span");
            }
        }
    }

    fn generic_json(argument: &AeonSansaGenericArgument) -> Value {
        match argument {
            AeonSansaGenericArgument::Datatype(descriptor) => json!({
                "datatype": descriptor.datatype,
                "generics": descriptor.generics.iter().map(generic_json).collect::<Vec<_>>(),
                "clarifiers": descriptor.clarifiers.iter().map(clarifier_json).collect::<Vec<_>>(),
            }),
            AeonSansaGenericArgument::NumberLiteral(value) => {
                json!({"kind": "NumberLiteral", "value": value})
            }
        }
    }

    fn clarifier_json(clarifier: &AeonSansaClarifier) -> Value {
        json!({
            "kind": match clarifier.kind {
                AeonSansaClarifierKind::StringLiteral => "StringLiteral",
                AeonSansaClarifierKind::NumberLiteral => "NumberLiteral",
            },
            "value": clarifier.value,
        })
    }

    fn sansa_value_json(value: &AeonSansaValue) -> Value {
        match value {
            AeonSansaValue::Text(value) | AeonSansaValue::NumberLexeme(value) => json!(value),
            AeonSansaValue::NativeNumber(value) => json!(value),
            AeonSansaValue::Boolean(value) => json!(value),
            AeonSansaValue::Null => Value::Null,
            AeonSansaValue::NonFinite(value) => json!({
                "$nonFinite": match value {
                    AeonSansaNonFinite::NaN => "nan",
                    AeonSansaNonFinite::PositiveInfinity => "positive-infinity",
                    AeonSansaNonFinite::NegativeInfinity => "negative-infinity",
                }
            }),
            AeonSansaValue::Address { address, canonical } => json!({
                "type": "SansaAddressLiteral",
                "address": address,
                "canonical": canonical,
            }),
            AeonSansaValue::Reference {
                kind,
                path,
                canonical,
            } => json!({
                "type": match kind {
                    AeonSansaReferenceKind::Clone => "CloneReference",
                    AeonSansaReferenceKind::Pointer => "PointerReference",
                },
                "path": path,
                "canonical": canonical,
            }),
        }
    }
}

#[cfg(all(test, feature = "sansa"))]
mod child_identity_tests {
    use super::*;
    #[test]
    fn identity_selects_same_scoped_occurrence_and_keeps_structural_address() {
        let ns = AeonSansaNamespace::compile(
            "group\\g\\={child\\c\\=1}\nitems=[2]",
            CompileOptions::default(),
            AeonSansaScope::Payload,
            AeonNumericMaterialization::Lossless,
        )
        .expect("valid regression fixture");
        let got = ns.resolve_address(
            "$.\\g\\.\\c\\",
            &runtime::resolve::ResolveOptions::default(),
        );
        assert!(got.is_ok(), "{:?}", got.errors);
        assert_eq!(got.bindings.len(), 1);
        assert_eq!(
            got.bindings[0],
            ns.root()
                .member("group")
                .expect("valid regression fixture")
                .member("child")
                .expect("valid regression fixture")
        );
        assert_eq!(got.bindings[0].address(), "$.group.child");
        let root_match =
            ns.resolve_address("$.\\absent\\", &runtime::resolve::ResolveOptions::default());
        assert!(root_match.is_ok() && root_match.bindings.is_empty());
        let selected = ns.evaluate_query(
            "from $.\\g\\\nselect .",
            &runtime::evaluate::EvaluateOptions::default(),
        );
        assert!(selected.is_ok(), "{:?}", selected.errors);
        assert_eq!(
            selected.results[0].candidate,
            ns.root().member("group").expect("valid regression fixture")
        );
        assert_eq!(selected.results[0].candidate.address(), "$.group");
    }
    #[test]
    fn contextual_identity_selection_is_bound_to_snapshot_scope_and_child_boundary() {
        let ns = AeonSansaNamespace::compile(
            "group\\g\\={child\\c\\=1}",
            CompileOptions::default(),
            AeonSansaScope::Payload,
            AeonNumericMaterialization::Lossless,
        )
        .expect("valid regression fixture");
        let group = ns.root().member("group").expect("valid regression fixture");
        let opts = runtime::resolve::ResolveOptions {
            contextual_root: Some(group.clone()),
            ..runtime::resolve::ResolveOptions::default()
        };
        assert!(ns.resolve_address("?.\\g\\", &opts).bindings.is_empty());
        let got = ns.resolve_address("?.\\c\\", &opts);
        assert!(got.is_ok());
        assert_eq!(
            got.bindings[0],
            group.member("child").expect("valid regression fixture")
        );
        let foreign = AeonSansaNamespace::compile(
            "group\\g\\={child\\c\\=1}",
            CompileOptions::default(),
            AeonSansaScope::Payload,
            AeonNumericMaterialization::Lossless,
        )
        .expect("valid regression fixture");
        let header = AeonSansaNamespace::from_shared(
            ns.document.clone(),
            AeonSansaScope::Header,
            AeonNumericMaterialization::Lossless,
        );
        for contextual_root in [foreign.root(), header.root()] {
            let o = runtime::resolve::ResolveOptions {
                contextual_root: Some(contextual_root),
                ..runtime::resolve::ResolveOptions::default()
            };
            let got = runtime::resolve::resolve_address("?.\\c\\", &ns, &o);
            assert_eq!(got.errors[0].code, "SANSA_RESOLVE_IDENTITY_SCOPE_MISMATCH");
            assert!(got.bindings.is_empty());
        }
    }

    #[test]
    fn compiled_header_field_identities_stay_in_their_document_plane() {
        let document = Arc::new(
            AeonDocument::compile(
                ":aeon={value\\head\\=1}\n\"aeon:value\"\\body\\=2",
                CompileOptions::default(),
            )
            .expect("valid regression fixture"),
        );
        let header = AeonSansaNamespace::from_shared(
            document.clone(),
            AeonSansaScope::Header,
            AeonNumericMaterialization::Lossless,
        );
        let payload = AeonSansaNamespace::from_shared(
            document,
            AeonSansaScope::Payload,
            AeonNumericMaterialization::Lossless,
        );
        let options = runtime::resolve::ResolveOptions::default();
        let selected = header.resolve_address("$.\\head\\", &options);
        assert!(selected.is_ok(), "{:?}", selected.errors);
        assert_eq!(selected.bindings.len(), 1);
        assert_eq!(selected.bindings[0].address(), "$.value");
        assert_eq!(selected.bindings[0].identity(), Some("head"));
        assert!(
            header
                .resolve_address("$.\\body\\", &options)
                .bindings
                .is_empty()
        );
        assert!(
            payload
                .resolve_address("$.\\head\\", &options)
                .bindings
                .is_empty()
        );
        assert_eq!(
            payload
                .resolve_address("$.\\body\\", &options)
                .bindings
                .len(),
            1
        );
        let foreign_scope = runtime::resolve::ResolveOptions {
            contextual_root: Some(payload.root()),
            ..options
        };
        let denied = header.resolve_address("?.\\head\\", &foreign_scope);
        assert!(denied.bindings.is_empty());
        assert_eq!(
            denied.errors[0].code,
            "SANSA_RESOLVE_IDENTITY_SCOPE_MISMATCH"
        );
    }
    #[test]
    fn actual_aeon_sequence_and_metadata_occurrences_expose_declared_ids() {
        for (source, path, address) in [
            ("items=[\\i\\=2]", "$.items.\\i\\", "$.items[0]"),
            ("items=(\\t\\=2)", "$.items.\\t\\", "$.items[0]"),
            ("<node(\\n\\=2)>", "$.node.\\n\\", "$.node[0]"),
            ("a@{unit\\u\\=\"cm\"}=1", "$.a.@.\\u\\", "$.a.@.unit"),
        ] {
            let ns = AeonSansaNamespace::compile(
                source,
                CompileOptions::default(),
                AeonSansaScope::Payload,
                AeonNumericMaterialization::Lossless,
            )
            .expect("valid regression fixture");
            let got = ns.resolve_address(path, &runtime::resolve::ResolveOptions::default());
            assert!(got.is_ok(), "{source}: {:?}", got.errors);
            assert_eq!(got.bindings.len(), 1, "{source}");
            assert_eq!(got.bindings[0].address(), address);
        }
    }
}
