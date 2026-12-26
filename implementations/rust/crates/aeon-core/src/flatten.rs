#![allow(clippy::too_many_arguments)]

use std::collections::{BTreeMap, HashSet};

use crate::pathing::{
    format_path, render_child_index_path, render_child_member_path, render_member_segment,
};
use crate::validation::{
    CompactDatatypeValue, CompactReferenceStep, append_compact_value_references,
};
use crate::{
    AssignmentEvent, AttributeValue, Binding, BindingProjection, CanonicalPath, SourcePlane, Span,
    Value,
};

#[derive(Debug, Clone)]
pub(crate) struct FlattenedDocument {
    pub(crate) events: Vec<AssignmentEvent>,
    pub(crate) rendered_event_paths: Vec<String>,
    pub(crate) bindings: Vec<BindingProjection>,
    pub(crate) reference_targets: HashSet<String>,
    pub(crate) reference_steps: Vec<CompactReferenceStep>,
}

impl FlattenedDocument {
    pub(crate) fn event_path(&self, index: usize) -> &str {
        if self.bindings.len() == self.events.len() {
            &self.bindings[index].path
        } else {
            &self.rendered_event_paths[index]
        }
    }

    pub(crate) fn paths_are_in_bindings(&self) -> bool {
        self.bindings.len() == self.events.len()
    }
}

#[derive(Debug, Clone)]
pub(crate) struct FlattenedValidationDocument<'a> {
    pub(crate) events: Vec<ValidationEvent<'a>>,
    pub(crate) reference_targets: HashSet<String>,
    pub(crate) reference_steps: Vec<CompactReferenceStep>,
}

#[derive(Debug)]
enum BorrowedFlattenTask<'a> {
    Bindings {
        bindings: std::slice::Iter<'a, Binding>,
        parent: CanonicalPath,
        source_plane: crate::SourcePlane,
    },
    Sequence {
        items: std::slice::Iter<'a, Value>,
        next_index: usize,
        parent: CanonicalPath,
        source_plane: crate::SourcePlane,
        span: Span,
    },
}

pub(crate) struct FlattenValidationItem<'a> {
    pub(crate) event: AssignmentEvent,
    pub(crate) reference_targets: HashSet<String>,
    pub(crate) reference_steps: Vec<ValidationReferenceStep<'a>>,
}

/// Walks a completed binding without retaining a flattened event vector.
/// Each yielded item carries only the reference-validation state introduced
/// by that event, allowing progressive validation to consume it immediately.
pub(crate) struct FlattenValidationCursor<'a> {
    tasks: Vec<BorrowedFlattenTask<'a>>,
    shallow_event_values: bool,
    include_event_annotations: bool,
}

impl<'a> FlattenValidationCursor<'a> {
    pub(crate) fn new(
        binding: &'a Binding,
        shallow_event_values: bool,
        include_event_annotations: bool,
    ) -> Self {
        Self {
            tasks: vec![BorrowedFlattenTask::Bindings {
                bindings: std::slice::from_ref(binding).iter(),
                parent: CanonicalPath::root(),
                source_plane: crate::SourcePlane::Body,
            }],
            shallow_event_values,
            include_event_annotations,
        }
    }

    fn push_children(
        &mut self,
        value: &'a Value,
        parent: CanonicalPath,
        source_plane: crate::SourcePlane,
        span: Span,
    ) {
        match unwrap_typed_value(value) {
            Value::ObjectNode { bindings } if !bindings.is_empty() => {
                self.tasks.push(BorrowedFlattenTask::Bindings {
                    bindings: bindings.iter(),
                    parent,
                    source_plane,
                });
            }
            Value::ListNode { items } | Value::TupleLiteral { items } if !items.is_empty() => {
                self.tasks.push(BorrowedFlattenTask::Sequence {
                    items: items.iter(),
                    next_index: 0,
                    parent,
                    source_plane,
                    span,
                });
            }
            Value::NodeLiteral { children, .. } if !children.is_empty() => {
                self.tasks.push(BorrowedFlattenTask::Sequence {
                    items: children.iter(),
                    next_index: 0,
                    parent,
                    source_plane,
                    span,
                });
            }
            _ => {}
        }
    }
}

impl<'a> Iterator for FlattenValidationCursor<'a> {
    type Item = FlattenValidationItem<'a>;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            let task = self.tasks.pop()?;
            match task {
                BorrowedFlattenTask::Bindings {
                    mut bindings,
                    parent,
                    source_plane: inherited_source_plane,
                } => {
                    let Some(binding) = bindings.next() else {
                        continue;
                    };
                    if !bindings.as_slice().is_empty() {
                        self.tasks.push(BorrowedFlattenTask::Bindings {
                            bindings,
                            parent: parent.clone(),
                            source_plane: inherited_source_plane,
                        });
                    }
                    let source_plane = if binding.is_header {
                        crate::SourcePlane::Header
                    } else {
                        inherited_source_plane
                    };
                    let path = parent.member(binding.key.clone());
                    let path_text = format_path(&path);
                    let mut reference_targets = HashSet::new();
                    let mut reference_steps = Vec::new();
                    track_reference_binding(
                        &mut reference_targets,
                        &mut reference_steps,
                        &format_path(&parent),
                        &binding.key,
                        &path_text,
                        &binding.attributes,
                        &binding.attribute_order,
                        &binding.value,
                    );
                    self.push_children(&binding.value, path.clone(), source_plane, binding.span);
                    if binding.is_header {
                        continue;
                    }
                    return Some(FlattenValidationItem {
                        event: AssignmentEvent {
                            path,
                            key: binding.key.clone(),
                            source_plane,
                            structural_id: binding
                                .structural_id
                                .clone()
                                .or_else(|| typed_structural_id(&binding.value)),
                            datatype: binding
                                .datatype
                                .clone()
                                .or_else(|| typed_datatype(&binding.value)),
                            annotations: if self.include_event_annotations {
                                binding.attributes.clone()
                            } else {
                                BTreeMap::new()
                            },
                            annotation_order: if self.include_event_annotations {
                                binding.attribute_order.clone()
                            } else {
                                Vec::new()
                            },
                            value: clone_event_value(&binding.value, self.shallow_event_values),
                            span: binding.span,
                        },
                        reference_targets,
                        reference_steps,
                    });
                }
                BorrowedFlattenTask::Sequence {
                    mut items,
                    next_index,
                    parent,
                    source_plane,
                    span,
                } => {
                    let Some(value) = items.next() else {
                        continue;
                    };
                    if !items.as_slice().is_empty() {
                        self.tasks.push(BorrowedFlattenTask::Sequence {
                            items,
                            next_index: next_index + 1,
                            parent: parent.clone(),
                            source_plane,
                            span,
                        });
                    }
                    let path = parent.index(next_index);
                    let mut reference_targets = HashSet::new();
                    let mut reference_steps = Vec::new();
                    track_reference_sequence_item(
                        &mut reference_targets,
                        &mut reference_steps,
                        &format_path(&parent),
                        next_index,
                        value,
                    );
                    self.push_children(value, path.clone(), source_plane, span);
                    return Some(FlattenValidationItem {
                        event: AssignmentEvent {
                            path,
                            key: next_index.to_string(),
                            source_plane,
                            structural_id: typed_structural_id(value),
                            datatype: typed_datatype(value),
                            annotations: typed_annotations(value),
                            annotation_order: typed_annotation_order(value),
                            value: clone_event_value(
                                unwrap_typed_value(value),
                                self.shallow_event_values,
                            ),
                            span,
                        },
                        reference_targets,
                        reference_steps,
                    });
                }
            }
        }
    }
}

#[derive(Debug)]
enum OwnedFlattenTask {
    Bindings {
        bindings: std::vec::IntoIter<Binding>,
        allocation_slots: usize,
        parent: CanonicalPath,
        source_plane: crate::SourcePlane,
    },
    Sequence {
        items: std::vec::IntoIter<Value>,
        allocation_slots: usize,
        next_index: usize,
        parent: CanonicalPath,
        source_plane: crate::SourcePlane,
        span: Span,
    },
}

/// Owns one completed binding and materializes its events one at a time.
/// Container iterators retain the unvisited AST without allocating one task or
/// event slot per child.
#[derive(Debug)]
pub(crate) struct FlattenEventCursor {
    tasks: Vec<OwnedFlattenTask>,
    shallow_event_values: bool,
    include_event_annotations: bool,
    remaining_events: usize,
}

impl FlattenEventCursor {
    pub(crate) fn new(
        binding: Binding,
        shallow_event_values: bool,
        include_event_annotations: bool,
        event_count: usize,
    ) -> Self {
        let bindings = vec![binding];
        let allocation_slots = bindings.capacity();
        Self {
            tasks: vec![OwnedFlattenTask::Bindings {
                bindings: bindings.into_iter(),
                allocation_slots,
                parent: CanonicalPath::root(),
                source_plane: crate::SourcePlane::Body,
            }],
            shallow_event_values,
            include_event_annotations,
            remaining_events: event_count,
        }
    }

    pub(crate) const fn remaining_events(&self) -> usize {
        self.remaining_events
    }

    pub(crate) fn retained_ast_slot_bytes(&self) -> usize {
        self.tasks
            .iter()
            .map(|task| match task {
                OwnedFlattenTask::Bindings {
                    allocation_slots, ..
                } => allocation_slots.saturating_mul(std::mem::size_of::<Binding>()),
                OwnedFlattenTask::Sequence {
                    allocation_slots, ..
                } => allocation_slots.saturating_mul(std::mem::size_of::<Value>()),
            })
            .sum()
    }

    fn push_children(
        &mut self,
        value: Value,
        parent: CanonicalPath,
        source_plane: crate::SourcePlane,
        span: Span,
    ) {
        match into_unwrapped_value(value) {
            Value::ObjectNode { bindings } if !bindings.is_empty() => {
                let allocation_slots = bindings.capacity();
                self.tasks.push(OwnedFlattenTask::Bindings {
                    bindings: bindings.into_iter(),
                    allocation_slots,
                    parent,
                    source_plane,
                });
            }
            Value::ListNode { items } | Value::TupleLiteral { items } if !items.is_empty() => {
                let allocation_slots = items.capacity();
                self.tasks.push(OwnedFlattenTask::Sequence {
                    items: items.into_iter(),
                    allocation_slots,
                    next_index: 0,
                    parent,
                    source_plane,
                    span,
                });
            }
            Value::NodeLiteral { children, .. } if !children.is_empty() => {
                let allocation_slots = children.capacity();
                self.tasks.push(OwnedFlattenTask::Sequence {
                    items: children.into_iter(),
                    allocation_slots,
                    next_index: 0,
                    parent,
                    source_plane,
                    span,
                });
            }
            _ => {}
        }
    }
}

impl Iterator for FlattenEventCursor {
    type Item = AssignmentEvent;

    fn next(&mut self) -> Option<Self::Item> {
        let task = self.tasks.pop()?;
        let (event, value, path, source_plane, span) = match task {
            OwnedFlattenTask::Bindings {
                mut bindings,
                allocation_slots,
                parent,
                source_plane,
            } => {
                let binding = bindings.next()?;
                if !bindings.as_slice().is_empty() {
                    self.tasks.push(OwnedFlattenTask::Bindings {
                        bindings,
                        allocation_slots,
                        parent: parent.clone(),
                        source_plane,
                    });
                }
                let path = parent.member(binding.key.clone());
                let event = AssignmentEvent {
                    path: path.clone(),
                    key: binding.key,
                    source_plane,
                    structural_id: binding
                        .structural_id
                        .or_else(|| typed_structural_id(&binding.value)),
                    datatype: binding.datatype.or_else(|| typed_datatype(&binding.value)),
                    annotations: if self.include_event_annotations {
                        binding.attributes
                    } else {
                        BTreeMap::new()
                    },
                    annotation_order: if self.include_event_annotations {
                        binding.attribute_order
                    } else {
                        Vec::new()
                    },
                    value: clone_event_value(&binding.value, self.shallow_event_values),
                    span: binding.span,
                };
                (event, binding.value, path, source_plane, binding.span)
            }
            OwnedFlattenTask::Sequence {
                mut items,
                allocation_slots,
                next_index,
                parent,
                source_plane,
                span,
            } => {
                let value = items.next()?;
                let index = next_index;
                if !items.as_slice().is_empty() {
                    self.tasks.push(OwnedFlattenTask::Sequence {
                        items,
                        allocation_slots,
                        next_index: next_index + 1,
                        parent: parent.clone(),
                        source_plane,
                        span,
                    });
                }
                let path = parent.index(index);
                let event = AssignmentEvent {
                    path: path.clone(),
                    key: index.to_string(),
                    source_plane,
                    structural_id: typed_structural_id(&value),
                    datatype: typed_datatype(&value),
                    annotations: typed_annotations(&value),
                    annotation_order: typed_annotation_order(&value),
                    value: clone_event_value(unwrap_typed_value(&value), self.shallow_event_values),
                    span,
                };
                (event, value, path, source_plane, span)
            }
        };
        self.push_children(value, path, source_plane, span);
        self.remaining_events = self.remaining_events.saturating_sub(1);
        Some(event)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        (self.remaining_events, Some(self.remaining_events))
    }
}

impl ExactSizeIterator for FlattenEventCursor {}

fn into_unwrapped_value(mut value: Value) -> Value {
    while let Value::TypedValue { value: nested, .. } = value {
        value = *nested;
    }
    value
}

#[derive(Debug, Clone)]
pub(crate) struct ValidationEvent<'a> {
    pub(crate) path: String,
    pub(crate) source_plane: SourcePlane,
    pub(crate) datatype: Option<String>,
    pub(crate) value: &'a Value,
    pub(crate) span: Span,
}

#[derive(Debug, Clone)]
pub(crate) enum ValidationReferenceStep<'a> {
    ValidateValue {
        path: String,
        owner_path: String,
        value: &'a Value,
    },
    DatatypeTarget {
        path: String,
        value: CompactDatatypeValue,
    },
    VisibleTarget(String),
}

fn typed_datatype(value: &Value) -> Option<String> {
    match value {
        Value::TypedValue { datatype, .. } | Value::NodeLiteral { datatype, .. } => {
            datatype.clone()
        }
        _ => None,
    }
}

fn typed_structural_id(value: &Value) -> Option<String> {
    match value {
        Value::TypedValue { structural_id, .. } | Value::NodeLiteral { structural_id, .. } => {
            structural_id.clone()
        }
        _ => None,
    }
}

fn typed_annotations(value: &Value) -> BTreeMap<String, AttributeValue> {
    match value {
        Value::TypedValue { attributes, .. } => attributes.clone(),
        _ => BTreeMap::new(),
    }
}

fn typed_annotation_order(value: &Value) -> Vec<String> {
    match value {
        Value::TypedValue {
            attribute_order, ..
        } => attribute_order.clone(),
        _ => Vec::new(),
    }
}

fn unwrap_typed_value(value: &Value) -> &Value {
    match value {
        Value::TypedValue { value, .. } => value,
        _ => value,
    }
}

fn is_container_value(value: &Value) -> bool {
    matches!(
        unwrap_typed_value(value),
        Value::ObjectNode { .. } | Value::ListNode { .. } | Value::TupleLiteral { .. }
    )
}

fn has_flattened_descendants(value: &Value) -> bool {
    matches!(
        unwrap_typed_value(value),
        Value::ObjectNode { .. }
            | Value::ListNode { .. }
            | Value::TupleLiteral { .. }
            | Value::NodeLiteral { .. }
    )
}

enum ReferenceScanTask<'a> {
    Bindings(std::slice::Iter<'a, Binding>),
    Attribute(&'a AttributeValue),
    Values(std::slice::Iter<'a, Value>),
}

fn queue_reference_scan_value<'a>(
    mut value: &'a Value,
    pending: &mut Vec<ReferenceScanTask<'a>>,
) -> bool {
    loop {
        match value {
            Value::TypedValue {
                attributes,
                value: nested,
                ..
            } => {
                pending.extend(attributes.values().map(ReferenceScanTask::Attribute));
                value = nested;
            }
            Value::ObjectNode { bindings } => {
                pending.push(ReferenceScanTask::Bindings(bindings.iter()));
                return false;
            }
            Value::ListNode { items } | Value::TupleLiteral { items } => {
                pending.push(ReferenceScanTask::Values(items.iter()));
                return false;
            }
            Value::NodeLiteral {
                attributes,
                children,
                ..
            } => {
                pending.push(ReferenceScanTask::Values(children.iter()));
                pending.extend(
                    attributes
                        .iter()
                        .flat_map(BTreeMap::values)
                        .map(ReferenceScanTask::Attribute),
                );
                return false;
            }
            Value::CloneReference { .. } | Value::PointerReference { .. } => return true,
            _ => return false,
        }
    }
}

fn queue_reference_scan_binding<'a>(
    binding: &'a Binding,
    pending: &mut Vec<ReferenceScanTask<'a>>,
) -> bool {
    pending.extend(
        binding
            .attributes
            .values()
            .map(ReferenceScanTask::Attribute),
    );
    queue_reference_scan_value(&binding.value, pending)
}

fn queue_reference_scan_attribute<'a>(
    attribute: &'a AttributeValue,
    pending: &mut Vec<ReferenceScanTask<'a>>,
) -> bool {
    pending.extend(
        attribute
            .nested_attrs
            .values()
            .map(ReferenceScanTask::Attribute),
    );
    pending.extend(
        attribute
            .object_members
            .values()
            .map(ReferenceScanTask::Attribute),
    );
    attribute
        .value
        .as_ref()
        .is_some_and(|value| queue_reference_scan_value(value, pending))
}

fn bindings_contain_references(bindings: &[Binding]) -> bool {
    let mut pending = Vec::new();
    for binding in bindings {
        if queue_reference_scan_binding(binding, &mut pending) {
            return true;
        }
        while let Some(task) = pending.pop() {
            let found = match task {
                ReferenceScanTask::Bindings(mut bindings) => {
                    let Some(binding) = bindings.next() else {
                        continue;
                    };
                    if !bindings.as_slice().is_empty() {
                        pending.push(ReferenceScanTask::Bindings(bindings));
                    }
                    queue_reference_scan_binding(binding, &mut pending)
                }
                ReferenceScanTask::Attribute(attribute) => {
                    queue_reference_scan_attribute(attribute, &mut pending)
                }
                ReferenceScanTask::Values(mut values) => {
                    let Some(value) = values.next() else {
                        continue;
                    };
                    if !values.as_slice().is_empty() {
                        pending.push(ReferenceScanTask::Values(values));
                    }
                    queue_reference_scan_value(value, &mut pending)
                }
            };
            if found {
                return true;
            }
        }
    }
    false
}

pub(crate) fn flatten_document(
    bindings: &[Binding],
    root: &CanonicalPath,
    shallow_event_values: bool,
    emit_binding_projections: bool,
    include_event_annotations: bool,
) -> FlattenedDocument {
    flatten_projection(
        bindings,
        root,
        shallow_event_values,
        emit_binding_projections,
        include_event_annotations,
        false,
    )
}

pub(crate) fn flatten_projection(
    bindings: &[Binding],
    root: &CanonicalPath,
    shallow_event_values: bool,
    emit_binding_projections: bool,
    include_event_annotations: bool,
    complete_header: bool,
) -> FlattenedDocument {
    let mut references = CompactReferences::new(bindings);
    references.complete_header = complete_header;
    let mut events = Vec::new();
    let mut rendered_event_paths = Vec::new();
    let mut projections = Vec::new();
    flatten_bindings(
        bindings,
        root,
        crate::SourcePlane::Body,
        shallow_event_values,
        emit_binding_projections,
        include_event_annotations,
        &mut events,
        &mut rendered_event_paths,
        &mut projections,
        &mut references,
    );
    FlattenedDocument {
        events,
        rendered_event_paths,
        bindings: projections,
        reference_targets: references.targets,
        reference_steps: references.steps,
    }
}

pub(crate) fn flatten_validation_document<'a>(
    bindings: &'a [Binding],
    root: &CanonicalPath,
    shallow_event_values: bool,
) -> FlattenedValidationDocument<'a> {
    let mut references = CompactReferences::new(bindings);
    let mut events = Vec::new();
    flatten_validation_bindings(
        bindings,
        root,
        SourcePlane::Body,
        shallow_event_values,
        &mut events,
        &mut references,
    );
    FlattenedValidationDocument {
        events,
        reference_targets: references.targets,
        reference_steps: references.steps,
    }
}

fn ordered_node_attributes(
    value: &Value,
) -> impl Iterator<Item = (&BTreeMap<String, AttributeValue>, &[String])> {
    let (blocks, order) = match unwrap_typed_value(value) {
        Value::NodeLiteral {
            attributes,
            attribute_order,
            ..
        } => (attributes.as_slice(), attribute_order.as_slice()),
        _ => (&[][..], &[][..]),
    };
    blocks
        .iter()
        .enumerate()
        .map(move |(index, block)| (block, if index == 0 { order } else { &[] }))
}

fn track_node_attributes<'a>(
    value: &'a Value,
    path: &str,
    targets: &mut HashSet<String>,
    steps: &mut Vec<ValidationReferenceStep<'a>>,
) {
    for (attributes, order) in ordered_node_attributes(value) {
        collect_attribute_targets(path, attributes, order, targets, String::new());
        collect_attribute_reference_steps(path, attributes, order, steps, String::new());
    }
}

fn track_reference_binding<'a>(
    reference_targets: &mut HashSet<String>,
    reference_steps: &mut Vec<ValidationReferenceStep<'a>>,
    parent_path: &str,
    key: &str,
    path_text: &str,
    attributes: &'a BTreeMap<String, AttributeValue>,
    attribute_order: &[String],
    value: &'a Value,
) {
    let _ = reference_targets.insert(render_child_member_path(parent_path, key));
    collect_attribute_targets(
        path_text,
        attributes,
        attribute_order,
        reference_targets,
        String::new(),
    );
    reference_steps.push(ValidationReferenceStep::VisibleTarget(String::from(
        path_text,
    )));
    collect_attribute_reference_steps(
        path_text,
        attributes,
        attribute_order,
        reference_steps,
        String::new(),
    );
    track_node_attributes(value, path_text, reference_targets, reference_steps);
    reference_steps.push(ValidationReferenceStep::ValidateValue {
        path: String::from(path_text),
        owner_path: String::from(path_text),
        value: unwrap_typed_value(value),
    });
}

fn track_reference_sequence_item<'a>(
    reference_targets: &mut HashSet<String>,
    reference_steps: &mut Vec<ValidationReferenceStep<'a>>,
    parent_path: &str,
    index: usize,
    value: &'a Value,
) {
    let item_target = render_child_index_path(parent_path, index);
    if let Value::TypedValue {
        attributes,
        attribute_order,
        ..
    } = value
    {
        collect_attribute_targets(
            &item_target,
            attributes,
            attribute_order,
            reference_targets,
            String::new(),
        );
        collect_attribute_reference_steps(
            &item_target,
            attributes,
            attribute_order,
            reference_steps,
            String::new(),
        );
    }
    track_node_attributes(value, &item_target, reference_targets, reference_steps);
    reference_steps.push(ValidationReferenceStep::ValidateValue {
        path: item_target.clone(),
        owner_path: String::from(parent_path),
        value: unwrap_typed_value(value),
    });
    let _ = reference_targets.insert(item_target.clone());
    reference_steps.push(ValidationReferenceStep::VisibleTarget(item_target));
}

struct CompactReferences {
    complete_header: bool,
    enabled: bool,
    targets: HashSet<String>,
    steps: Vec<CompactReferenceStep>,
}

impl CompactReferences {
    fn new(bindings: &[Binding]) -> Self {
        Self {
            complete_header: false,
            enabled: bindings_contain_references(bindings),
            targets: HashSet::new(),
            steps: Vec::new(),
        }
    }

    fn binding(
        &mut self,
        path_text: &str,
        source_plane: SourcePlane,
        binding: &Binding,
        shallow_event_values: bool,
    ) {
        let visible = source_plane == SourcePlane::Body;
        if visible {
            self.targets.insert(path_text.to_owned());
            self.steps
                .push(CompactReferenceStep::VisibleTarget(path_text.to_owned()));
        }
        self.metadata(
            path_text,
            visible,
            &binding.attributes,
            &binding.attribute_order,
        );
        for (attributes, order) in ordered_node_attributes(&binding.value) {
            self.metadata(path_text, visible, attributes, order);
        }
        append_compact_value_references(
            unwrap_typed_value(&binding.value),
            path_text,
            path_text,
            shallow_event_values,
            &mut self.steps,
        );
    }

    fn item(
        &mut self,
        parent_path: &str,
        index: usize,
        source_plane: SourcePlane,
        value: &Value,
        shallow_event_values: bool,
    ) {
        let item_target = render_child_index_path(parent_path, index);
        let visible = source_plane == SourcePlane::Body;
        if let Value::TypedValue {
            attributes,
            attribute_order,
            ..
        } = value
        {
            self.metadata(&item_target, visible, attributes, attribute_order);
        }
        for (attributes, order) in ordered_node_attributes(value) {
            self.metadata(&item_target, visible, attributes, order);
        }
        append_compact_value_references(
            unwrap_typed_value(value),
            &item_target,
            parent_path,
            shallow_event_values,
            &mut self.steps,
        );
        if visible {
            self.targets.insert(item_target.clone());
            self.steps
                .push(CompactReferenceStep::VisibleTarget(item_target));
        }
    }

    fn metadata(
        &mut self,
        path_text: &str,
        visible: bool,
        attributes: &BTreeMap<String, AttributeValue>,
        attribute_order: &[String],
    ) {
        if attribute_order.is_empty() {
            return;
        }
        if visible {
            collect_attribute_targets(
                path_text,
                attributes,
                attribute_order,
                &mut self.targets,
                String::new(),
            );
        }
        collect_compact_attribute_reference_steps(
            path_text,
            attributes,
            attribute_order,
            &mut self.steps,
            visible,
            String::new(),
        );
    }

    fn reserve(&mut self, additional: usize) {
        if self.enabled {
            self.targets.reserve(additional);
            self.steps.reserve_exact(additional);
        }
    }
}

fn flatten_validation_bindings<'a>(
    bindings: &'a [Binding],
    parent: &CanonicalPath,
    inherited_source_plane: SourcePlane,
    shallow_event_values: bool,
    events: &mut Vec<ValidationEvent<'a>>,
    references: &mut CompactReferences,
) {
    events.reserve(bindings.iter().filter(|binding| !binding.is_header).count());
    let parent_path = format_path(parent);
    for binding in bindings {
        let source_plane = if binding.is_header {
            SourcePlane::Header
        } else {
            inherited_source_plane
        };
        let (path, path_text) = if binding.is_header {
            let key = binding.key.strip_prefix("aeon:").unwrap_or(&binding.key);
            (
                CanonicalPath::header_root().member(key),
                render_child_member_path(crate::pathing::HEADER_ROOT, key),
            )
        } else {
            (
                parent.member(binding.key.clone()),
                render_child_member_path(&parent_path, &binding.key),
            )
        };
        if references.enabled {
            references.binding(&path_text, source_plane, binding, shallow_event_values);
        }
        if !binding.is_header {
            events.push(ValidationEvent {
                path: path_text.clone(),
                source_plane,
                datatype: binding
                    .datatype
                    .clone()
                    .or_else(|| typed_datatype(&binding.value)),
                value: unwrap_typed_value(&binding.value),
                span: binding.span,
            });
        }

        match unwrap_typed_value(&binding.value) {
            Value::ListNode { items } => {
                reserve_validation_sequence_events(items, events);
                for (index, item) in items.iter().enumerate() {
                    let item_path = path.index(index);
                    if references.enabled {
                        references.item(
                            &path_text,
                            index,
                            source_plane,
                            item,
                            shallow_event_values,
                        );
                    }
                    if !is_container_value(item) {
                        events.push(ValidationEvent {
                            path: render_child_index_path(&path_text, index),
                            source_plane,
                            datatype: typed_datatype(item),
                            value: unwrap_typed_value(item),
                            span: binding.span,
                        });
                    }
                    flatten_validation_value(
                        unwrap_typed_value(item),
                        &item_path,
                        binding.span,
                        source_plane,
                        shallow_event_values,
                        events,
                        references,
                    );
                }
            }
            Value::TupleLiteral { items } => {
                reserve_validation_sequence_events(items, events);
                for (index, item) in items.iter().enumerate() {
                    let item_path = path.index(index);
                    if references.enabled {
                        references.item(
                            &path_text,
                            index,
                            source_plane,
                            item,
                            shallow_event_values,
                        );
                    }
                    if !is_container_value(item) {
                        events.push(ValidationEvent {
                            path: render_child_index_path(&path_text, index),
                            source_plane,
                            datatype: typed_datatype(item),
                            value: unwrap_typed_value(item),
                            span: binding.span,
                        });
                    }
                    flatten_validation_value(
                        unwrap_typed_value(item),
                        &item_path,
                        binding.span,
                        source_plane,
                        shallow_event_values,
                        events,
                        references,
                    );
                }
            }
            Value::ObjectNode { bindings: nested } => {
                flatten_validation_bindings(
                    nested,
                    &path,
                    source_plane,
                    shallow_event_values,
                    events,
                    references,
                );
            }
            Value::NodeLiteral { children, .. } => {
                events.reserve(children.len());
                for (index, child) in children.iter().enumerate() {
                    let child_path = path.index(index);
                    if references.enabled {
                        references.item(
                            &path_text,
                            index,
                            source_plane,
                            child,
                            shallow_event_values,
                        );
                    }
                    events.push(ValidationEvent {
                        path: render_child_index_path(&path_text, index),
                        source_plane,
                        datatype: typed_datatype(child),
                        value: unwrap_typed_value(child),
                        span: binding.span,
                    });
                    flatten_validation_value(
                        unwrap_typed_value(child),
                        &child_path,
                        binding.span,
                        source_plane,
                        shallow_event_values,
                        events,
                        references,
                    );
                }
            }
            _ => {}
        }
    }
}

fn flatten_validation_value<'a>(
    value: &'a Value,
    parent: &CanonicalPath,
    owner_span: Span,
    source_plane: SourcePlane,
    shallow_event_values: bool,
    events: &mut Vec<ValidationEvent<'a>>,
    references: &mut CompactReferences,
) {
    match unwrap_typed_value(value) {
        Value::ObjectNode { bindings } => flatten_validation_bindings(
            bindings,
            parent,
            source_plane,
            shallow_event_values,
            events,
            references,
        ),
        Value::ListNode { items } => {
            reserve_validation_sequence_events(items, events);
            let parent_path = format_path(parent);
            for (index, item) in items.iter().enumerate() {
                let item_path = parent.index(index);
                if references.enabled {
                    references.item(
                        &parent_path,
                        index,
                        source_plane,
                        item,
                        shallow_event_values,
                    );
                }
                if !is_container_value(item) {
                    events.push(ValidationEvent {
                        path: render_child_index_path(&parent_path, index),
                        source_plane,
                        datatype: typed_datatype(item),
                        value: unwrap_typed_value(item),
                        span: owner_span,
                    });
                }
                flatten_validation_value(
                    unwrap_typed_value(item),
                    &item_path,
                    owner_span,
                    source_plane,
                    shallow_event_values,
                    events,
                    references,
                );
            }
        }
        Value::NodeLiteral { children, .. } => {
            events.reserve(children.len());
            let parent_path = format_path(parent);
            for (index, child) in children.iter().enumerate() {
                let child_path = parent.index(index);
                if references.enabled {
                    references.item(
                        &parent_path,
                        index,
                        source_plane,
                        child,
                        shallow_event_values,
                    );
                }
                events.push(ValidationEvent {
                    path: render_child_index_path(&parent_path, index),
                    source_plane,
                    datatype: typed_datatype(child),
                    value: unwrap_typed_value(child),
                    span: owner_span,
                });
                flatten_validation_value(
                    unwrap_typed_value(child),
                    &child_path,
                    owner_span,
                    source_plane,
                    shallow_event_values,
                    events,
                    references,
                );
            }
        }
        Value::TupleLiteral { items } => {
            reserve_validation_sequence_events(items, events);
            let parent_path = format_path(parent);
            for (index, item) in items.iter().enumerate() {
                let item_path = parent.index(index);
                if references.enabled {
                    references.item(
                        &parent_path,
                        index,
                        source_plane,
                        item,
                        shallow_event_values,
                    );
                }
                if !is_container_value(item) {
                    events.push(ValidationEvent {
                        path: render_child_index_path(&parent_path, index),
                        source_plane,
                        datatype: typed_datatype(item),
                        value: unwrap_typed_value(item),
                        span: owner_span,
                    });
                }
                flatten_validation_value(
                    unwrap_typed_value(item),
                    &item_path,
                    owner_span,
                    source_plane,
                    shallow_event_values,
                    events,
                    references,
                );
            }
        }
        _ => {}
    }
}

fn reserve_validation_sequence_events(items: &[Value], events: &mut Vec<ValidationEvent<'_>>) {
    if events.capacity() - events.len() < items.len() {
        events.reserve(
            items
                .iter()
                .filter(|item| !is_container_value(item))
                .count(),
        );
    }
}

fn flatten_bindings(
    bindings: &[Binding],
    parent: &CanonicalPath,
    inherited_source_plane: crate::SourcePlane,
    shallow_event_values: bool,
    emit_binding_projections: bool,
    include_event_annotations: bool,
    events: &mut Vec<AssignmentEvent>,
    rendered_event_paths: &mut Vec<String>,
    bindings_out: &mut Vec<BindingProjection>,
    references: &mut CompactReferences,
) {
    reserve_flatten_output(
        bindings.len(),
        emit_binding_projections,
        events,
        rendered_event_paths,
        bindings_out,
        references,
    );
    let parent_path = format_path(parent);
    for binding in bindings {
        let source_plane = if binding.is_header {
            crate::SourcePlane::Header
        } else {
            inherited_source_plane
        };
        let (path, path_text) = if binding.is_header {
            let key = binding.key.strip_prefix("aeon:").unwrap_or(&binding.key);
            (
                CanonicalPath::header_root().member(key),
                render_child_member_path(crate::pathing::HEADER_ROOT, key),
            )
        } else {
            (
                parent.member(binding.key.clone()),
                render_child_member_path(&parent_path, &binding.key),
            )
        };
        if references.enabled {
            references.binding(&path_text, source_plane, binding, shallow_event_values);
        }
        let visible = !binding.is_header || references.complete_header;
        if visible {
            events.push(AssignmentEvent {
                path: path.clone(),
                key: binding.key.clone(),
                source_plane,
                structural_id: binding
                    .structural_id
                    .clone()
                    .or_else(|| typed_structural_id(&binding.value)),
                datatype: binding
                    .datatype
                    .clone()
                    .or_else(|| typed_datatype(&binding.value)),
                annotations: if include_event_annotations {
                    binding.attributes.clone()
                } else {
                    BTreeMap::new()
                },
                annotation_order: if include_event_annotations {
                    binding.attribute_order.clone()
                } else {
                    Vec::new()
                },
                value: clone_event_value(&binding.value, shallow_event_values),
                span: binding.span,
            });
            rendered_event_paths.push(path_text.clone());
            if emit_binding_projections {
                bindings_out.push(BindingProjection {
                    path: String::new(),
                    datatype: binding
                        .datatype
                        .clone()
                        .or_else(|| typed_datatype(&binding.value)),
                    kind: "binding",
                });
            }
        }

        match unwrap_typed_value(&binding.value) {
            Value::ListNode { items } => {
                reserve_flatten_output(
                    items.len(),
                    emit_binding_projections,
                    events,
                    rendered_event_paths,
                    bindings_out,
                    references,
                );
                for (index, item) in items.iter().enumerate() {
                    let item_path = path.index(index);
                    let nested_parent = has_flattened_descendants(item).then(|| item_path.clone());
                    let item_text = render_child_index_path(&path_text, index);
                    if references.enabled {
                        references.item(
                            &path_text,
                            index,
                            source_plane,
                            item,
                            shallow_event_values,
                        );
                    }
                    events.push(AssignmentEvent {
                        path: item_path,
                        key: index.to_string(),
                        source_plane,
                        structural_id: typed_structural_id(item),
                        datatype: typed_datatype(item),
                        annotations: typed_annotations(item),
                        annotation_order: typed_annotation_order(item),
                        value: clone_event_value(unwrap_typed_value(item), shallow_event_values),
                        span: binding.span,
                    });
                    rendered_event_paths.push(item_text);
                    if emit_binding_projections {
                        bindings_out.push(BindingProjection {
                            path: String::new(),
                            datatype: typed_datatype(item),
                            kind: "binding",
                        });
                    }
                    if let Some(nested_parent) = nested_parent.as_ref() {
                        flatten_container_item(
                            unwrap_typed_value(item),
                            nested_parent,
                            source_plane,
                            shallow_event_values,
                            emit_binding_projections,
                            include_event_annotations,
                            events,
                            rendered_event_paths,
                            bindings_out,
                            references,
                            binding.span,
                        );
                    }
                }
            }
            Value::TupleLiteral { items } => {
                reserve_flatten_output(
                    items.len(),
                    emit_binding_projections,
                    events,
                    rendered_event_paths,
                    bindings_out,
                    references,
                );
                for (index, item) in items.iter().enumerate() {
                    let item_path = path.index(index);
                    let nested_parent = has_flattened_descendants(item).then(|| item_path.clone());
                    let item_text = render_child_index_path(&path_text, index);
                    if references.enabled {
                        references.item(
                            &path_text,
                            index,
                            source_plane,
                            item,
                            shallow_event_values,
                        );
                    }
                    events.push(AssignmentEvent {
                        path: item_path,
                        key: index.to_string(),
                        source_plane,
                        structural_id: typed_structural_id(item),
                        datatype: typed_datatype(item),
                        annotations: typed_annotations(item),
                        annotation_order: typed_annotation_order(item),
                        value: clone_event_value(unwrap_typed_value(item), shallow_event_values),
                        span: binding.span,
                    });
                    rendered_event_paths.push(item_text);
                    if emit_binding_projections {
                        bindings_out.push(BindingProjection {
                            path: String::new(),
                            datatype: typed_datatype(item),
                            kind: "binding",
                        });
                    }
                    if let Some(nested_parent) = nested_parent.as_ref() {
                        flatten_container_item(
                            unwrap_typed_value(item),
                            nested_parent,
                            source_plane,
                            shallow_event_values,
                            emit_binding_projections,
                            include_event_annotations,
                            events,
                            rendered_event_paths,
                            bindings_out,
                            references,
                            binding.span,
                        );
                    }
                }
            }
            Value::ObjectNode { bindings: nested } => {
                flatten_bindings(
                    nested,
                    &path,
                    source_plane,
                    shallow_event_values,
                    emit_binding_projections,
                    include_event_annotations,
                    events,
                    rendered_event_paths,
                    bindings_out,
                    references,
                );
            }
            Value::NodeLiteral { children, .. } => {
                reserve_flatten_output(
                    children.len(),
                    emit_binding_projections,
                    events,
                    rendered_event_paths,
                    bindings_out,
                    references,
                );
                for (index, child) in children.iter().enumerate() {
                    let child_path = path.index(index);
                    let nested_parent =
                        has_flattened_descendants(child).then(|| child_path.clone());
                    let child_text = render_child_index_path(&path_text, index);
                    if references.enabled {
                        references.item(
                            &path_text,
                            index,
                            source_plane,
                            child,
                            shallow_event_values,
                        );
                    }
                    events.push(AssignmentEvent {
                        path: child_path,
                        key: index.to_string(),
                        source_plane,
                        structural_id: typed_structural_id(child),
                        datatype: typed_datatype(child),
                        annotations: typed_annotations(child),
                        annotation_order: typed_annotation_order(child),
                        value: clone_event_value(unwrap_typed_value(child), shallow_event_values),
                        span: binding.span,
                    });
                    rendered_event_paths.push(child_text);
                    if emit_binding_projections {
                        bindings_out.push(BindingProjection {
                            path: String::new(),
                            datatype: typed_datatype(child),
                            kind: "binding",
                        });
                    }
                    if let Some(nested_parent) = nested_parent.as_ref() {
                        flatten_container_item(
                            unwrap_typed_value(child),
                            nested_parent,
                            source_plane,
                            shallow_event_values,
                            emit_binding_projections,
                            include_event_annotations,
                            events,
                            rendered_event_paths,
                            bindings_out,
                            references,
                            binding.span,
                        );
                    }
                }
            }
            _ => {}
        }
    }
}

fn flatten_container_item(
    value: &Value,
    parent: &CanonicalPath,
    source_plane: crate::SourcePlane,
    shallow_event_values: bool,
    emit_binding_projections: bool,
    include_event_annotations: bool,
    events: &mut Vec<AssignmentEvent>,
    rendered_event_paths: &mut Vec<String>,
    bindings_out: &mut Vec<BindingProjection>,
    references: &mut CompactReferences,
    span: Span,
) {
    match unwrap_typed_value(value) {
        Value::ObjectNode { bindings } => flatten_bindings(
            bindings,
            parent,
            source_plane,
            shallow_event_values,
            emit_binding_projections,
            include_event_annotations,
            events,
            rendered_event_paths,
            bindings_out,
            references,
        ),
        Value::ListNode { items } | Value::TupleLiteral { items } => {
            reserve_flatten_output(
                items.len(),
                emit_binding_projections,
                events,
                rendered_event_paths,
                bindings_out,
                references,
            );
            let parent_path = format_path(parent);
            for (index, item) in items.iter().enumerate() {
                let item_path = parent.index(index);
                let nested_parent = has_flattened_descendants(item).then(|| item_path.clone());
                let item_text = render_child_index_path(&parent_path, index);
                if references.enabled {
                    references.item(
                        &parent_path,
                        index,
                        source_plane,
                        item,
                        shallow_event_values,
                    );
                }
                events.push(AssignmentEvent {
                    path: item_path,
                    key: index.to_string(),
                    source_plane,
                    structural_id: typed_structural_id(item),
                    datatype: typed_datatype(item),
                    annotations: typed_annotations(item),
                    annotation_order: typed_annotation_order(item),
                    value: clone_event_value(unwrap_typed_value(item), shallow_event_values),
                    span,
                });
                rendered_event_paths.push(item_text);
                if emit_binding_projections {
                    bindings_out.push(BindingProjection {
                        path: String::new(),
                        datatype: typed_datatype(item),
                        kind: "binding",
                    });
                }
                if let Some(nested_parent) = nested_parent.as_ref() {
                    flatten_container_item(
                        unwrap_typed_value(item),
                        nested_parent,
                        source_plane,
                        shallow_event_values,
                        emit_binding_projections,
                        include_event_annotations,
                        events,
                        rendered_event_paths,
                        bindings_out,
                        references,
                        span,
                    );
                }
            }
        }
        Value::NodeLiteral { children, .. } => {
            reserve_flatten_output(
                children.len(),
                emit_binding_projections,
                events,
                rendered_event_paths,
                bindings_out,
                references,
            );
            let parent_path = format_path(parent);
            for (index, child) in children.iter().enumerate() {
                let child_path = parent.index(index);
                let nested_parent = has_flattened_descendants(child).then(|| child_path.clone());
                let child_text = render_child_index_path(&parent_path, index);
                if references.enabled {
                    references.item(
                        &parent_path,
                        index,
                        source_plane,
                        child,
                        shallow_event_values,
                    );
                }
                events.push(AssignmentEvent {
                    path: child_path,
                    key: index.to_string(),
                    source_plane,
                    structural_id: typed_structural_id(child),
                    datatype: typed_datatype(child),
                    annotations: typed_annotations(child),
                    annotation_order: typed_annotation_order(child),
                    value: clone_event_value(unwrap_typed_value(child), shallow_event_values),
                    span,
                });
                rendered_event_paths.push(child_text);
                if emit_binding_projections {
                    bindings_out.push(BindingProjection {
                        path: String::new(),
                        datatype: typed_datatype(child),
                        kind: "binding",
                    });
                }
                if let Some(nested_parent) = nested_parent.as_ref() {
                    flatten_container_item(
                        unwrap_typed_value(child),
                        nested_parent,
                        source_plane,
                        shallow_event_values,
                        emit_binding_projections,
                        include_event_annotations,
                        events,
                        rendered_event_paths,
                        bindings_out,
                        references,
                        span,
                    );
                }
            }
        }
        _ => {}
    }
}

#[allow(clippy::too_many_arguments)]
fn reserve_flatten_output(
    additional: usize,
    emit_binding_projections: bool,
    events: &mut Vec<AssignmentEvent>,
    rendered_event_paths: &mut Vec<String>,
    bindings_out: &mut Vec<BindingProjection>,
    references: &mut CompactReferences,
) {
    events.reserve_exact(additional);
    rendered_event_paths.reserve_exact(additional);
    if emit_binding_projections {
        bindings_out.reserve_exact(additional);
    }
    references.reserve(additional);
}

fn clone_event_value(value: &Value, shallow_event_values: bool) -> Value {
    if !shallow_event_values {
        return unwrap_typed_value(value).clone();
    }
    match unwrap_typed_value(value) {
        Value::ObjectNode { .. } => Value::ObjectNode {
            bindings: Vec::new(),
        },
        Value::ListNode { .. } => Value::ListNode { items: Vec::new() },
        Value::TupleLiteral { .. } => Value::TupleLiteral { items: Vec::new() },
        Value::NodeLiteral {
            raw,
            tag,
            structural_id,
            attributes,
            attribute_order,
            datatype,
            head_span,
            span,
            ..
        } => Value::NodeLiteral {
            raw: raw.clone(),
            tag: tag.clone(),
            structural_id: structural_id.clone(),
            attributes: attributes.clone(),
            attribute_order: attribute_order.clone(),
            datatype: datatype.clone(),
            children: Vec::new(),
            head_span: *head_span,
            span: *span,
        },
        _ => value.clone(),
    }
}

fn collect_attribute_targets(
    base: &str,
    attributes: &BTreeMap<String, AttributeValue>,
    attribute_order: &[String],
    targets: &mut HashSet<String>,
    prefix: String,
) {
    for key in attribute_order {
        let Some(value) = attributes.get(key) else {
            continue;
        };
        let attr_segment = format!(".@{}", render_member_segment(key));
        let next_prefix = if prefix.is_empty() {
            attr_segment
        } else {
            format!("{prefix}{attr_segment}")
        };
        let current_path = format!("{base}{next_prefix}");
        let _ = targets.insert(current_path.clone());
        if let Some(entry_value) = &value.value {
            collect_value_target_paths(entry_value, &current_path, &mut |path| {
                let _ = targets.insert(path);
            });
        }
        collect_attribute_targets(
            base,
            &value.nested_attrs,
            &value.nested_attr_order,
            targets,
            next_prefix.clone(),
        );
        collect_attribute_object_targets(
            base,
            &value.object_members,
            &value.object_member_order,
            targets,
            next_prefix,
        );
    }
}

fn collect_attribute_object_targets(
    base: &str,
    members: &BTreeMap<String, AttributeValue>,
    member_order: &[String],
    targets: &mut HashSet<String>,
    prefix: String,
) {
    for key in member_order {
        let Some(value) = members.get(key) else {
            continue;
        };
        let member_segment = render_member_segment(key);
        let next_prefix = format!("{prefix}{member_segment}");
        let member_path = format!("{base}{next_prefix}");
        let _ = targets.insert(member_path.clone());
        if let Some(entry_value) = &value.value {
            collect_value_target_paths(entry_value, &member_path, &mut |path| {
                let _ = targets.insert(path);
            });
        }
        collect_attribute_object_targets(
            base,
            &value.object_members,
            &value.object_member_order,
            targets,
            next_prefix.clone(),
        );
        collect_attribute_targets(
            base,
            &value.nested_attrs,
            &value.nested_attr_order,
            targets,
            next_prefix,
        );
    }
}

fn collect_attribute_reference_steps<'a>(
    base: &str,
    attributes: &'a BTreeMap<String, AttributeValue>,
    attribute_order: &[String],
    steps: &mut Vec<ValidationReferenceStep<'a>>,
    prefix: String,
) {
    for key in attribute_order {
        let Some(value) = attributes.get(key) else {
            continue;
        };
        let attr_segment = format!(".@{}", render_member_segment(key));
        let next_prefix = if prefix.is_empty() {
            attr_segment
        } else {
            format!("{prefix}{attr_segment}")
        };
        let current_path = format!("{base}{next_prefix}");
        collect_attribute_reference_steps(
            base,
            &value.nested_attrs,
            &value.nested_attr_order,
            steps,
            next_prefix.clone(),
        );
        if !value.object_members.is_empty() {
            steps.push(ValidationReferenceStep::VisibleTarget(current_path.clone()));
        }
        if let Some(entry_value) = &value.value {
            append_ordered_validation_value_steps(entry_value, &current_path, &current_path, steps);
        } else {
            steps.push(ValidationReferenceStep::DatatypeTarget {
                path: current_path.clone(),
                value: CompactDatatypeValue::Object,
            });
        }
        collect_attribute_object_reference_steps(
            base,
            &value.object_members,
            &value.object_member_order,
            steps,
            next_prefix.clone(),
        );
        steps.push(ValidationReferenceStep::VisibleTarget(current_path));
    }
}

fn collect_attribute_object_reference_steps<'a>(
    base: &str,
    members: &'a BTreeMap<String, AttributeValue>,
    member_order: &[String],
    steps: &mut Vec<ValidationReferenceStep<'a>>,
    prefix: String,
) {
    for key in member_order {
        let Some(value) = members.get(key) else {
            continue;
        };
        let next_prefix = format!("{prefix}{}", render_member_segment(key));
        let current_path = format!("{base}{next_prefix}");
        collect_attribute_reference_steps(
            base,
            &value.nested_attrs,
            &value.nested_attr_order,
            steps,
            next_prefix.clone(),
        );
        if !value.object_members.is_empty() {
            steps.push(ValidationReferenceStep::VisibleTarget(current_path.clone()));
        }
        if let Some(entry_value) = &value.value {
            append_ordered_validation_value_steps(entry_value, &current_path, &current_path, steps);
        } else {
            steps.push(ValidationReferenceStep::DatatypeTarget {
                path: current_path.clone(),
                value: CompactDatatypeValue::Object,
            });
        }
        collect_attribute_object_reference_steps(
            base,
            &value.object_members,
            &value.object_member_order,
            steps,
            next_prefix.clone(),
        );
        steps.push(ValidationReferenceStep::VisibleTarget(current_path));
    }
}

fn collect_compact_attribute_reference_steps(
    base: &str,
    attributes: &BTreeMap<String, AttributeValue>,
    attribute_order: &[String],
    steps: &mut Vec<CompactReferenceStep>,
    publish_targets: bool,
    prefix: String,
) {
    for key in attribute_order {
        let Some(value) = attributes.get(key) else {
            continue;
        };
        let attr_segment = format!(".@{}", render_member_segment(key));
        let next_prefix = if prefix.is_empty() {
            attr_segment
        } else {
            format!("{prefix}{attr_segment}")
        };
        let current_path = format!("{base}{next_prefix}");
        collect_compact_attribute_reference_steps(
            base,
            &value.nested_attrs,
            &value.nested_attr_order,
            steps,
            publish_targets,
            next_prefix.clone(),
        );
        if publish_targets && !value.object_members.is_empty() {
            steps.push(CompactReferenceStep::VisibleTarget(current_path.clone()));
        }
        if let Some(entry_value) = &value.value {
            append_ordered_compact_value_steps(
                entry_value,
                &current_path,
                &current_path,
                publish_targets,
                steps,
            );
        }
        collect_compact_attribute_object_reference_steps(
            base,
            &value.object_members,
            &value.object_member_order,
            steps,
            publish_targets,
            next_prefix.clone(),
        );
        if publish_targets {
            steps.push(CompactReferenceStep::VisibleTarget(current_path));
        }
    }
}

fn collect_compact_attribute_object_reference_steps(
    base: &str,
    members: &BTreeMap<String, AttributeValue>,
    member_order: &[String],
    steps: &mut Vec<CompactReferenceStep>,
    publish_targets: bool,
    prefix: String,
) {
    for key in member_order {
        let Some(value) = members.get(key) else {
            continue;
        };
        let next_prefix = format!("{prefix}{}", render_member_segment(key));
        let current_path = format!("{base}{next_prefix}");
        collect_compact_attribute_reference_steps(
            base,
            &value.nested_attrs,
            &value.nested_attr_order,
            steps,
            publish_targets,
            next_prefix.clone(),
        );
        if publish_targets && !value.object_members.is_empty() {
            steps.push(CompactReferenceStep::VisibleTarget(current_path.clone()));
        }
        if let Some(entry_value) = &value.value {
            append_ordered_compact_value_steps(
                entry_value,
                &current_path,
                &current_path,
                publish_targets,
                steps,
            );
        }
        collect_compact_attribute_object_reference_steps(
            base,
            &value.object_members,
            &value.object_member_order,
            steps,
            publish_targets,
            next_prefix.clone(),
        );
        if publish_targets {
            steps.push(CompactReferenceStep::VisibleTarget(current_path));
        }
    }
}

fn append_ordered_validation_value_steps<'a>(
    raw_value: &'a Value,
    current_path: &str,
    owner_path: &str,
    steps: &mut Vec<ValidationReferenceStep<'a>>,
) {
    if let Value::TypedValue {
        attributes,
        attribute_order,
        ..
    } = raw_value
    {
        collect_attribute_reference_steps(
            current_path,
            attributes,
            attribute_order,
            steps,
            String::new(),
        );
    }
    let value = unwrap_typed_value(raw_value);
    if has_flattened_descendants(value) {
        steps.push(ValidationReferenceStep::VisibleTarget(
            current_path.to_owned(),
        ));
    }
    match value {
        Value::NodeLiteral { children, .. } => {
            for (attributes, order) in ordered_node_attributes(value) {
                collect_attribute_reference_steps(
                    current_path,
                    attributes,
                    order,
                    steps,
                    String::new(),
                );
            }
            steps.push(ValidationReferenceStep::ValidateValue {
                path: current_path.to_owned(),
                owner_path: owner_path.to_owned(),
                value,
            });
            for (index, child) in children.iter().enumerate() {
                let child_path = format!("{current_path}[{index}]");
                append_ordered_validation_value_steps(child, &child_path, current_path, steps);
                steps.push(ValidationReferenceStep::VisibleTarget(child_path));
            }
        }
        Value::ListNode { items } | Value::TupleLiteral { items } => {
            steps.push(ValidationReferenceStep::DatatypeTarget {
                path: current_path.to_owned(),
                value: CompactDatatypeValue::from_value(value),
            });
            for (index, item) in items.iter().enumerate() {
                let item_path = format!("{current_path}[{index}]");
                append_ordered_validation_value_steps(item, &item_path, current_path, steps);
                steps.push(ValidationReferenceStep::VisibleTarget(item_path));
            }
        }
        Value::ObjectNode { bindings } => {
            steps.push(ValidationReferenceStep::DatatypeTarget {
                path: current_path.to_owned(),
                value: CompactDatatypeValue::Object,
            });
            for binding in bindings {
                let binding_path = format!("{current_path}{}", render_member_segment(&binding.key));
                steps.push(ValidationReferenceStep::VisibleTarget(binding_path.clone()));
                collect_attribute_reference_steps(
                    &binding_path,
                    &binding.attributes,
                    &binding.attribute_order,
                    steps,
                    String::new(),
                );
                append_ordered_validation_value_steps(
                    &binding.value,
                    &binding_path,
                    &binding_path,
                    steps,
                );
            }
        }
        _ => steps.push(ValidationReferenceStep::ValidateValue {
            path: current_path.to_owned(),
            owner_path: owner_path.to_owned(),
            value,
        }),
    }
}

fn append_ordered_compact_value_steps(
    raw_value: &Value,
    current_path: &str,
    owner_path: &str,
    publish_targets: bool,
    steps: &mut Vec<CompactReferenceStep>,
) {
    if let Value::TypedValue {
        attributes,
        attribute_order,
        ..
    } = raw_value
    {
        collect_compact_attribute_reference_steps(
            current_path,
            attributes,
            attribute_order,
            steps,
            publish_targets,
            String::new(),
        );
    }
    let value = unwrap_typed_value(raw_value);
    if publish_targets && has_flattened_descendants(value) {
        steps.push(CompactReferenceStep::VisibleTarget(current_path.to_owned()));
    }
    match value {
        Value::NodeLiteral { children, .. } => {
            for (attributes, order) in ordered_node_attributes(value) {
                collect_compact_attribute_reference_steps(
                    current_path,
                    attributes,
                    order,
                    steps,
                    publish_targets,
                    String::new(),
                );
            }
            for (index, child) in children.iter().enumerate() {
                if !publish_targets && !may_contain_reference(child) {
                    continue;
                }
                let child_path = format!("{current_path}[{index}]");
                append_ordered_compact_value_steps(
                    child,
                    &child_path,
                    current_path,
                    publish_targets,
                    steps,
                );
                if publish_targets {
                    steps.push(CompactReferenceStep::VisibleTarget(child_path));
                }
            }
        }
        Value::ListNode { items } | Value::TupleLiteral { items } => {
            for (index, item) in items.iter().enumerate() {
                if !publish_targets && !may_contain_reference(item) {
                    continue;
                }
                let item_path = format!("{current_path}[{index}]");
                append_ordered_compact_value_steps(
                    item,
                    &item_path,
                    current_path,
                    publish_targets,
                    steps,
                );
                if publish_targets {
                    steps.push(CompactReferenceStep::VisibleTarget(item_path));
                }
            }
        }
        Value::ObjectNode { bindings } => {
            for binding in bindings {
                if !publish_targets
                    && binding.attributes.is_empty()
                    && !may_contain_reference(&binding.value)
                {
                    continue;
                }
                let binding_path = format!("{current_path}{}", render_member_segment(&binding.key));
                if publish_targets {
                    steps.push(CompactReferenceStep::VisibleTarget(binding_path.clone()));
                }
                collect_compact_attribute_reference_steps(
                    &binding_path,
                    &binding.attributes,
                    &binding.attribute_order,
                    steps,
                    publish_targets,
                    String::new(),
                );
                append_ordered_compact_value_steps(
                    &binding.value,
                    &binding_path,
                    &binding_path,
                    publish_targets,
                    steps,
                );
            }
        }
        _ => append_compact_value_references(value, current_path, owner_path, false, steps),
    }
}

fn may_contain_reference(value: &Value) -> bool {
    matches!(
        value,
        Value::CloneReference { .. }
            | Value::PointerReference { .. }
            | Value::TypedValue { .. }
            | Value::ObjectNode { .. }
            | Value::ListNode { .. }
            | Value::TupleLiteral { .. }
            | Value::NodeLiteral { .. }
    )
}

pub(crate) fn append_structured_header_head_references(
    binding: &Binding,
    steps: &mut Vec<CompactReferenceStep>,
) {
    collect_compact_attribute_reference_steps(
        crate::pathing::HEADER_ROOT,
        &binding.attributes,
        &binding.attribute_order,
        steps,
        false,
        String::new(),
    );
}

/// Collect authored header claims without publishing targets or producing provisional events.
pub(crate) fn append_header_reference_steps(
    binding: &Binding,
    steps: &mut Vec<CompactReferenceStep>,
) {
    fn field(binding: &Binding, key: &str, steps: &mut Vec<CompactReferenceStep>) {
        if binding.attributes.is_empty() && !may_contain_reference(&binding.value) {
            return;
        }
        let path = render_child_member_path(crate::pathing::HEADER_ROOT, key);
        collect_compact_attribute_reference_steps(
            &path,
            &binding.attributes,
            &binding.attribute_order,
            steps,
            false,
            String::new(),
        );
        append_ordered_compact_value_steps(&binding.value, &path, &path, false, steps);
    }
    if binding.key == "aeon:header" {
        if let Value::ObjectNode { bindings } = &binding.value {
            append_structured_header_head_references(binding, steps);
            for binding in bindings {
                field(
                    binding,
                    crate::header::structured_header_key(binding),
                    steps,
                );
            }
        }
    } else if let Some(key) = binding.key.strip_prefix("aeon:") {
        field(binding, key, steps);
    }
}

fn collect_value_target_paths(raw_value: &Value, base: &str, emit: &mut impl FnMut(String)) {
    if let Value::TypedValue {
        attributes,
        attribute_order,
        ..
    } = raw_value
    {
        let mut targets = HashSet::new();
        collect_attribute_targets(
            base,
            attributes,
            attribute_order,
            &mut targets,
            String::new(),
        );
        for target in targets {
            emit(target);
        }
    }
    for (attributes, order) in ordered_node_attributes(raw_value) {
        let mut targets = HashSet::new();
        collect_attribute_targets(base, attributes, order, &mut targets, String::new());
        for target in targets {
            emit(target);
        }
    }
    match unwrap_typed_value(raw_value) {
        Value::ObjectNode { bindings } => {
            for binding in bindings {
                let path = format!("{base}{}", render_member_segment(&binding.key));
                emit(path.clone());
                collect_value_target_paths(&binding.value, &path, emit);
            }
        }
        Value::ListNode { items } | Value::TupleLiteral { items } => {
            for (index, item) in items.iter().enumerate() {
                let path = format!("{base}[{index}]");
                emit(path.clone());
                collect_value_target_paths(item, &path, emit);
            }
        }
        Value::NodeLiteral { children, .. } => {
            for (index, child) in children.iter().enumerate() {
                let path = format!("{base}[{index}]");
                emit(path.clone());
                collect_value_target_paths(child, &path, emit);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::token_parser::parse_document_from_tokens;
    use crate::validation::compact_reference_steps;

    fn parse_test_document(source: &str) -> Vec<Binding> {
        parse_document_from_tokens(source, 256, 256, 256, 256, 256, 256)
            .expect("test document should parse")
    }

    #[test]
    fn reference_scan_finds_references_in_nested_metadata() {
        let bindings = parse_test_document(
            "anchor = 1\n\
             payload@{nested = {leaf = ~anchor}}:wrapper = 2\n",
        );

        assert!(bindings_contain_references(&bindings));
    }

    #[test]
    fn reference_free_documents_skip_reference_tracking_state() {
        let bindings = parse_test_document(
            "payload@{nested = {leaf = 1}}:wrapper = {items = [1, 2, 3]}\n\
             <widget@{label = \"ready\"}:node>\n",
        );

        assert!(!bindings_contain_references(&bindings));

        let root = CanonicalPath::root();
        let flattened = flatten_document(&bindings, &root, false, true, true);
        assert!(flattened.reference_targets.is_empty());
        assert!(flattened.reference_steps.is_empty());

        let validation = flatten_validation_document(&bindings, &root, false);
        assert!(validation.reference_targets.is_empty());
        assert!(validation.reference_steps.is_empty());
    }

    #[test]
    fn direct_compact_reference_tracking_matches_legacy_compaction() {
        let bindings = parse_test_document(
            "anchor = 1\n\
             payload@{back = ~anchor, nested = { leaf = ~anchor }} = ~anchor\n\
             items = [~anchor, ~items[0]]\n\
             <widget@{ \"a.b\":lookup = ~$.widget }:node>\n",
        );

        let flattened = flatten_document(&bindings, &CanonicalPath::root(), false, true, true);
        assert!(
            flattened
                .reference_steps
                .iter()
                .any(CompactReferenceStep::is_claim)
        );

        for shallow_event_values in [false, true] {
            for binding in &bindings {
                let parent_path = "$";
                let path_text = render_child_member_path(parent_path, &binding.key);
                let mut legacy_targets = HashSet::new();
                let mut legacy_steps = Vec::new();
                track_reference_binding(
                    &mut legacy_targets,
                    &mut legacy_steps,
                    parent_path,
                    &binding.key,
                    &path_text,
                    &binding.attributes,
                    &binding.attribute_order,
                    &binding.value,
                );

                let mut compact = CompactReferences::new(&bindings);
                compact.binding(&path_text, SourcePlane::Body, binding, shallow_event_values);

                assert_eq!(compact.targets, legacy_targets);
                assert_eq!(compact.steps, compact_reference_steps(&legacy_steps));

                if let Value::ListNode { items } = unwrap_typed_value(&binding.value) {
                    for (index, item) in items.iter().enumerate() {
                        let mut legacy_targets = HashSet::new();
                        let mut legacy_steps = Vec::new();
                        track_reference_sequence_item(
                            &mut legacy_targets,
                            &mut legacy_steps,
                            &path_text,
                            index,
                            item,
                        );

                        let mut compact = CompactReferences::new(&bindings);
                        compact.item(
                            &path_text,
                            index,
                            SourcePlane::Body,
                            item,
                            shallow_event_values,
                        );

                        assert_eq!(compact.targets, legacy_targets);
                        assert_eq!(compact.steps, compact_reference_steps(&legacy_steps));
                    }
                }
            }
        }
    }
}
