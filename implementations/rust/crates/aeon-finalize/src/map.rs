use super::{
    FinalizeMapResult, FinalizeMeta, FinalizeMode, FinalizeOptions, FinalizeScope, FinalizedEntry,
    FinalizedMap, Projection, has_path_prefix, ordered_attributes, ordered_header_fields,
};
use aeon_core::{
    AssignmentEvent, AttributeValue, CanonicalPath, Diagnostic, PathSegment, SourcePlane, Span,
    Value, format_path, render_member_segment,
};
use std::collections::{BTreeMap, BTreeSet};

impl FinalizedMap {
    /// Exact lookup within the result, using the canonical source address.
    #[must_use]
    pub fn get(&self, path: &str) -> Option<&FinalizedEntry> {
        self.entries.iter().find(|entry| entry.path == path)
    }

    /// Iterate retained occurrences below or at a canonical source address.
    pub fn subtree<'a>(&'a self, path: &'a str) -> impl Iterator<Item = &'a FinalizedEntry> {
        self.entries
            .iter()
            .filter(move |entry| entry.path == path || has_path_prefix(&entry.path, path))
    }
}

#[must_use]
pub fn finalize_map(events: &[AssignmentEvent], options: FinalizeOptions) -> FinalizeMapResult {
    let mut map = MapBuilder {
        projection: Projection::new(options.materialization, options.include_paths),
        seen: BTreeSet::new(),
        diagnostics: Vec::new(),
        entries: Vec::new(),
    };
    // Prefer a complete header plane, including each field's own attributes.
    // Legacy compiles supply top-level fields separately and can also emit
    // some of their descendants. Walk those fields only once.
    let separate_header = options.scope != FinalizeScope::Payload
        && options.header.is_some()
        && !events.iter().any(|event| {
            event.source_plane == SourcePlane::Header
                && matches!(
                    event.path.segments.as_slice(),
                    [
                        PathSegment::Root,
                        PathSegment::Header,
                        PathSegment::Member(_)
                    ]
                )
        });
    if separate_header && let Some(header) = options.header.as_ref() {
        let root = if options.scope == FinalizeScope::Full {
            "$.header"
        } else {
            "$"
        };
        for (key, value) in ordered_header_fields(header) {
            let path = format!("{root}{}", render_member_segment(key));
            map.visit(
                &path,
                value,
                header.spans.get(key).copied().unwrap_or_else(Span::zero),
                header.datatypes.get(key),
                header.structural_ids.get(key),
                None,
                false,
            );
        }
    }
    let header_root = format_path(&CanonicalPath::header_root());
    for event in events {
        let root = match (event.source_plane, options.scope) {
            (SourcePlane::Body, FinalizeScope::Header)
            | (SourcePlane::Header, FinalizeScope::Payload) => continue,
            (SourcePlane::Header, _) if separate_header => continue,
            (SourcePlane::Header, FinalizeScope::Full) => "$.header",
            (SourcePlane::Body, FinalizeScope::Full) => "$.payload",
            _ => "$",
        };
        let mut path = format_path(&event.path);
        if event.source_plane == SourcePlane::Header && path.starts_with(&header_root) {
            path.replace_range(..header_root.len(), root);
        } else if root != "$" {
            path.replace_range(..1, root);
        }
        map.visit(
            &path,
            &event.value,
            event.span,
            event.datatype.as_ref(),
            event.structural_id.as_ref(),
            Some((&event.annotations, &event.annotation_order)),
            true,
        );
    }
    let (errors, warnings) = match options.mode {
        FinalizeMode::Strict => (map.diagnostics, vec![]),
        FinalizeMode::Loose => (vec![], map.diagnostics),
    };
    FinalizeMapResult {
        document: FinalizedMap {
            entries: map.entries,
        },
        meta: FinalizeMeta { errors, warnings },
    }
}

struct MapBuilder {
    projection: Projection,
    seen: BTreeSet<String>,
    diagnostics: Vec<Diagnostic>,
    entries: Vec<FinalizedEntry>,
}

type Attributes<'a> = (&'a BTreeMap<String, AttributeValue>, &'a [String]);

impl MapBuilder {
    fn visit(
        &mut self,
        path: &str,
        value: &Value,
        span: Span,
        datatype: Option<&String>,
        identity: Option<&String>,
        annotations: Option<Attributes<'_>>,
        flat: bool,
    ) {
        if !self.projection.includes(path) {
            return;
        }
        if let Value::TypedValue {
            value,
            datatype,
            structural_id,
            attributes,
            attribute_order,
        } = value
        {
            self.visit(
                path,
                value,
                span,
                datatype.as_ref(),
                structural_id.as_ref(),
                Some((attributes, attribute_order)),
                flat,
            );
            return;
        }
        if self.projection.selected(path) {
            if self.seen.insert(path.to_owned()) {
                let (datatype, identity) = match value {
                    Value::NodeLiteral {
                        datatype: dt,
                        structural_id,
                        ..
                    } => (
                        datatype.or(dt.as_ref()),
                        identity.or(structural_id.as_ref()),
                    ),
                    _ => (datatype, identity),
                };
                self.entries.push(FinalizedEntry {
                    path: path.to_owned(),
                    value: own_value(value),
                    span,
                    datatype: datatype.cloned(),
                    structural_id: identity.cloned(),
                });
            } else {
                self.diagnostics.push(
                    Diagnostic::new(
                        "FINALIZE_DUPLICATE_PATH",
                        format!("Duplicate path during finalization: {path}"),
                    )
                    .at_path(path),
                );
            }
        }
        if let Some((entries, order)) = annotations
            && !entries.is_empty()
        {
            self.fields(&format!("{path}.@"), entries, order);
        }
        if let Value::NodeLiteral {
            attributes,
            attribute_order,
            ..
        } = value
        {
            for entries in attributes {
                self.fields(&format!("{path}.@"), entries, attribute_order);
            }
        }
        // Payload children have their own assignment events. Only embedded
        // attributes and separately supplied header values require traversal.
        if flat {
            return;
        }
        match value {
            Value::ObjectNode { bindings } => {
                for binding in bindings {
                    let child = format!("{path}{}", render_member_segment(&binding.key));
                    self.visit(
                        &child,
                        &binding.value,
                        binding.span,
                        binding.datatype.as_ref(),
                        binding.structural_id.as_ref(),
                        Some((&binding.attributes, &binding.attribute_order)),
                        false,
                    );
                }
            }
            Value::ListNode { items }
            | Value::TupleLiteral { items }
            | Value::NodeLiteral {
                children: items, ..
            } => {
                for (index, item) in items.iter().enumerate() {
                    self.visit(
                        &format!("{path}[{index}]"),
                        item,
                        span,
                        None,
                        None,
                        None,
                        false,
                    );
                }
            }
            _ => {}
        }
    }

    fn fields(
        &mut self,
        parent: &str,
        entries: &BTreeMap<String, AttributeValue>,
        order: &[String],
    ) {
        for (key, entry) in ordered_attributes(entries, order) {
            let path = format!("{parent}{}", render_member_segment(key));
            // Bare attribute objects store members separately, including
            // the empty-object case. Nested attributes have their own axis.
            self.visit(
                &path,
                entry
                    .value
                    .as_ref()
                    .unwrap_or(&Value::ObjectNode { bindings: vec![] }),
                entry.span.unwrap_or_else(Span::zero),
                entry.datatype.as_ref(),
                entry.structural_id.as_ref(),
                Some((&entry.nested_attrs, &entry.nested_attr_order)),
                false,
            );
            if entry.value.is_none()
                && !entry.object_members.is_empty()
                && self.projection.includes(&path)
            {
                self.fields(&path, &entry.object_members, &entry.object_member_order);
            }
        }
    }
}

fn own_value(value: &Value) -> Value {
    match value {
        Value::ObjectNode { .. } => Value::ObjectNode { bindings: vec![] },
        Value::ListNode { .. } => Value::ListNode { items: vec![] },
        Value::TupleLiteral { .. } => Value::TupleLiteral { items: vec![] },
        Value::NodeLiteral {
            tag,
            structural_id,
            datatype,
            head_span,
            span,
            ..
        } => Value::NodeLiteral {
            raw: String::new(),
            tag: tag.clone(),
            structural_id: structural_id.clone(),
            datatype: datatype.clone(),
            attributes: vec![],
            attribute_order: vec![],
            children: vec![],
            head_span: *head_span,
            span: *span,
        },
        _ => value.clone(),
    }
}
