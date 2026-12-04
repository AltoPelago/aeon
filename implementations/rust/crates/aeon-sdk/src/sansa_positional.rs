//! Standalone positional Resolve over an immutable AEON document.

use crate::sansa_document;

use sansa_document::{AeonSansaBinding, AeonSansaNamespace, runtime};

use runtime::address::{PositionalAddress, PositionalStep, parse_positional_address_with_options};
use runtime::positional_resolve::{
    self, OrderedChildren, PositionAdapterError, PositionAdapterResult, PositionCursor,
    PositionIndex, PositionMetadata, PositionTraversal, PositionalNamespace,
    PositionalResolveOptions,
};
use runtime::property::{
    PropertyAccess, PropertyAccessContext, PropertyAccessError, PropertyNodeKind, PropertyScopeRole,
};
use runtime::resolve::{Namespace, Navigation, ResolveOptions as OrdinaryOptions};
use runtime::{Diagnostic, DiagnosticPhase};

pub type ResolveOptions<'a> = PositionalResolveOptions<'a, AeonSansaBinding>;
pub type ResolveOutput = runtime::resolve::ResolveOutput<AeonSansaBinding>;

/// Parse and resolve a standalone positional expression against this snapshot.
#[must_use]
pub fn resolve_positional_address(
    source: &str,
    namespace: &AeonSansaNamespace,
    options: &ResolveOptions<'_>,
) -> ResolveOutput {
    match parse_positional_address_with_options(source, options.parse) {
        Ok(parsed) => resolve_parsed_positional_address(&parsed.address, namespace, options),
        Err(error) => {
            let mut diagnostic = Diagnostic::new(error.code, error.message);
            diagnostic.phase = Some(DiagnosticPhase::Parse);
            diagnostic.budget = error.limit_kind.map(str::to_owned);
            diagnostic.limit = error.limit;
            diagnostic.observed = error.observed;
            ResolveOutput {
                bindings: Vec::new(),
                errors: vec![diagnostic],
                diagnostics: Vec::new(),
            }
        }
    }
}

/// Resolve a validated positional address. A contextual root must belong to
/// this document, scope and materialization. A foreign root is unavailable.
#[must_use]
pub fn resolve_parsed_positional_address(
    address: &PositionalAddress,
    namespace: &AeonSansaNamespace,
    options: &ResolveOptions<'_>,
) -> ResolveOutput {
    let adapter = Adapter {
        namespace,
        contextual_root: options.resolve.contextual_root.as_ref(),
        ranked: address
            .steps()
            .iter()
            .any(|step| matches!(step, PositionalStep::LocalRank { .. })),
    };
    // Route contextual roots through the host so acquisition does the ownership
    // check after the runtime's validation and initial cancellation.
    let options = ResolveOptions {
        parse: options.parse,
        resolve: OrdinaryOptions {
            contextual_root: None,
            ..options.resolve.clone()
        },
        max_position_candidates: options.max_position_candidates,
        max_position_groups: options.max_position_groups,
        max_position_buffered_bindings: options.max_position_buffered_bindings,
        should_cancel: options.should_cancel,
    };
    positional_resolve::resolve_parsed_positional_address(address, &adapter, &options)
}

struct Adapter<'a> {
    namespace: &'a AeonSansaNamespace,
    contextual_root: Option<&'a AeonSansaBinding>,
    ranked: bool,
}

impl Namespace for Adapter<'_> {
    type Binding = AeonSansaBinding;

    fn root(&self) -> Option<Self::Binding> {
        Some(self.namespace.root())
    }

    fn contextual_root(&self) -> Option<Self::Binding> {
        self.contextual_root
            .filter(|root| self.namespace.owns_binding(root))
            .cloned()
    }

    fn children(&self, binding: &Self::Binding) -> Vec<Self::Binding> {
        self.namespace.children(binding)
    }

    fn properties(&self) -> Option<&dyn PropertyAccess<Binding = Self::Binding>> {
        if self.ranked {
            Some(self)
        } else {
            self.namespace.properties()
        }
    }

    fn supports_structural_identity(&self) -> bool {
        self.namespace.supports_structural_identity()
    }

    fn structural_identity_scope(&self, binding: &Self::Binding) -> bool {
        self.namespace.structural_identity_scope(binding)
    }

    fn structural_identity(&self, binding: &Self::Binding) -> Option<String> {
        self.namespace.structural_identity(binding)
    }

    fn identity_children<'a>(
        &'a self,
        binding: &'a Self::Binding,
    ) -> Box<dyn Iterator<Item = Self::Binding> + 'a> {
        self.namespace.identity_children(binding)
    }

    fn parent(&self, binding: &Self::Binding) -> Navigation<Self::Binding> {
        self.namespace.parent(binding)
    }

    fn attribute_space(&self, binding: &Self::Binding) -> Navigation<Self::Binding> {
        self.namespace.attribute_space(binding)
    }

    fn name(&self, binding: &Self::Binding) -> Option<String> {
        self.namespace.name(binding)
    }

    fn position(&self, binding: &Self::Binding) -> Option<usize> {
        self.namespace.position(binding)
    }

    fn semantic_type_matches(&self, binding: &Self::Binding, expected: &str) -> bool {
        if !self.ranked {
            return self.namespace.semantic_type_matches(binding, expected);
        }
        // A SANSA type filter names a base type. The graph already holds the
        // base, so a ranked visit need not clone and render a full descriptor.
        binding
            .semantic_type()
            .and_then(|actual| actual.trim_start().strip_prefix(expected))
            .is_some_and(|rest| {
                let rest = rest.trim_start();
                rest.is_empty() || rest.starts_with(['<', '['])
            })
    }

    fn representation_kind(&self, binding: &Self::Binding) -> Option<String> {
        self.namespace.representation_kind(binding)
    }
}

impl PositionalNamespace for Adapter<'_> {
    fn position_traversal(
        &self,
    ) -> PositionAdapterResult<Option<PositionTraversal<'_, Self::Binding>>> {
        Ok(Some(PositionTraversal {
            children: Some(self),
            position: Some(self),
            metadata: Some(self),
            // Document member lookup is a scan. Let SANSA charge each offer.
            member: None,
        }))
    }
}

impl OrderedChildren<AeonSansaBinding> for Adapter<'_> {
    fn open(
        &self,
        parent: &AeonSansaBinding,
    ) -> PositionAdapterResult<PositionCursor<'_, AeonSansaBinding>> {
        let children = self
            .namespace
            .ordered_children(parent)
            .ok_or(PositionAdapterError)?;
        Ok(Box::new(children.map(Ok)))
    }
}

impl PositionIndex<AeonSansaBinding> for Adapter<'_> {
    fn position(
        &self,
        parent: &AeonSansaBinding,
        index: usize,
    ) -> PositionAdapterResult<Option<AeonSansaBinding>> {
        let mut children = self
            .namespace
            .ordered_children(parent)
            .ok_or(PositionAdapterError)?;
        // Document construction requires explicit indexes to be contiguous
        // ordinals. Named children have no explicit indexes.
        Ok(children
            .nth(index)
            .filter(|child| child.index() == Some(index)))
    }
}

impl PositionMetadata<AeonSansaBinding> for Adapter<'_> {
    fn name(&self, binding: &AeonSansaBinding) -> PositionAdapterResult<Option<String>> {
        if !self.namespace.owns_binding(binding) {
            return Err(PositionAdapterError);
        }
        Ok(binding.name().map(str::to_owned))
    }

    fn matches_name(
        &self,
        binding: &AeonSansaBinding,
        expected: &str,
    ) -> PositionAdapterResult<bool> {
        if !self.namespace.owns_binding(binding) {
            return Err(PositionAdapterError);
        }
        Ok(binding.name() == Some(expected))
    }

    fn index(&self, binding: &AeonSansaBinding) -> PositionAdapterResult<Option<usize>> {
        if !self.namespace.owns_binding(binding) {
            return Err(PositionAdapterError);
        }
        Ok(binding.index())
    }
}

impl PropertyAccess for Adapter<'_> {
    type Binding = AeonSansaBinding;

    fn supports_key(&self) -> bool {
        self.namespace.supports_key()
    }

    fn supports_nodes(&self) -> bool {
        self.namespace.supports_nodes()
    }

    fn scope(
        &self,
        binding: &Self::Binding,
        context: &PropertyAccessContext<'_, Self::Binding>,
    ) -> Result<PropertyScopeRole, PropertyAccessError> {
        // This private facet is used only for ranked traversal. Its root is
        // checked at acquisition. Each offer comes from an ordinary downward
        // edge, and filters and ranks preserve that provenance. Legacy
        // traversal, which can go upward, uses the SDK's ancestry checks.
        if context.scope_root != context.evaluation_root
            || !self.namespace.owns_binding(context.scope_root)
            || !self.namespace.owns_binding(binding)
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
        context: &PropertyAccessContext<'_, Self::Binding>,
    ) -> Result<Option<String>, PropertyAccessError> {
        self.namespace.key(binding, context)
    }

    fn matches_key(
        &self,
        binding: &Self::Binding,
        _context: &PropertyAccessContext<'_, Self::Binding>,
        expected: &str,
    ) -> Result<bool, PropertyAccessError> {
        if !self.namespace.owns_binding(binding) {
            return Err(PropertyAccessError::ScopeViolation);
        }
        Ok(binding.name() == Some(expected))
    }

    fn node_kind(
        &self,
        binding: &Self::Binding,
        context: &PropertyAccessContext<'_, Self::Binding>,
    ) -> Result<PropertyNodeKind, PropertyAccessError> {
        self.namespace.node_kind(binding, context)
    }

    fn node_tag(
        &self,
        binding: &Self::Binding,
        context: &PropertyAccessContext<'_, Self::Binding>,
    ) -> Result<Option<String>, PropertyAccessError> {
        self.namespace.node_tag(binding, context)
    }

    fn matches_node_tag(
        &self,
        binding: &Self::Binding,
        _context: &PropertyAccessContext<'_, Self::Binding>,
        expected: &str,
    ) -> Result<bool, PropertyAccessError> {
        if !self.namespace.owns_binding(binding) {
            return Err(PropertyAccessError::ScopeViolation);
        }
        let tag = binding
            .node_tag()
            .ok_or(PropertyAccessError::InvalidMetadata)?;
        Ok(tag == expected)
    }
}

#[cfg(test)]
#[path = "sansa_positional_tests.rs"]
mod tests;
