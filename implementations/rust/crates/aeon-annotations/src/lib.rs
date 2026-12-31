use aeon_core::{Position, Span};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AnnotationTarget {
    Path { path: String },
    Unbound { reason: &'static str },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnnotationRecord {
    pub kind: String,
    pub form: String,
    pub raw: String,
    pub span: Span,
    pub target: AnnotationTarget,
    pub placement: Option<AnnotationPlacement>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnnotationPlacement {
    pub after: Option<AnnotationPlacementPart>,
    pub before: Option<AnnotationPlacementPart>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnnotationPlacementPart {
    Key,
    Attributes,
    AttributeMarker,
    AttributeOpen,
    AttributeKey,
    AttributeDatatypeColon,
    AttributeDatatype,
    AttributeEquals,
    AttributeValue,
    AttributeSeparator,
    AttributeClose,
    DatatypeColon,
    Datatype,
    Equals,
    Value,
    NodeOpen,
    NodeTag,
    NodeDatatypeColon,
    NodeDatatype,
    NodeChildrenOpen,
    NodeChildValue,
    NodeChildSeparator,
    NodeChildrenClose,
    NodeClose,
}

impl AnnotationPlacementPart {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Key => "key",
            Self::Attributes => "attributes",
            Self::AttributeMarker => "attribute-marker",
            Self::AttributeOpen => "attribute-open",
            Self::AttributeKey => "attribute-key",
            Self::AttributeDatatypeColon => "attribute-datatype-colon",
            Self::AttributeDatatype => "attribute-datatype",
            Self::AttributeEquals => "attribute-equals",
            Self::AttributeValue => "attribute-value",
            Self::AttributeSeparator => "attribute-separator",
            Self::AttributeClose => "attribute-close",
            Self::DatatypeColon => "datatype-colon",
            Self::Datatype => "datatype",
            Self::Equals => "equals",
            Self::Value => "value",
            Self::NodeOpen => "node-open",
            Self::NodeTag => "node-tag",
            Self::NodeDatatypeColon => "node-datatype-colon",
            Self::NodeDatatype => "node-datatype",
            Self::NodeChildrenOpen => "node-children-open",
            Self::NodeChildValue => "node-child-value",
            Self::NodeChildSeparator => "node-child-separator",
            Self::NodeChildrenClose => "node-children-close",
            Self::NodeClose => "node-close",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Bindable {
    path: String,
    span: Span,
    value_start: Position,
    value_kind: BindableValueKind,
    kind: BindableKind,
    landmarks: Vec<PlacementLandmark>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BindableValueKind {
    Node,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BindableKind {
    Binding,
    Attribute,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PlacementLandmark {
    part: AnnotationPlacementPart,
    span: Span,
}

fn anonymous_value_landmarks(start: Position, end: Position) -> Vec<PlacementLandmark> {
    vec![
        PlacementLandmark {
            part: AnnotationPlacementPart::Key,
            span: Span { start, end },
        },
        PlacementLandmark {
            part: AnnotationPlacementPart::Value,
            span: Span { start, end },
        },
    ]
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct NodeValueToken {
    kind: NodeValueTokenKind,
    span: Span,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NodeValueTokenKind {
    LeftAngle,
    RightAngle,
    LeftParen,
    RightParen,
    Comma,
    Colon,
    Semantic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NodeValueState {
    Open,
    Tag,
    Datatype,
    Children,
    Done,
}

struct DatatypeSpan {
    start: Position,
    colon_end: Position,
    datatype_start: Position,
    end: Position,
}

struct AttributeScan {
    landmarks: Vec<PlacementLandmark>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CommentRecord {
    kind: String,
    form: String,
    raw: String,
    span: Span,
}

#[must_use]
pub fn extract_annotations(source: &str) -> Vec<AnnotationRecord> {
    let source = strip_preamble_and_bom(source);
    let comments = scan_structured_comments(&source);
    if comments.is_empty() {
        return Vec::new();
    }

    let bindables = collect_bindables(&source);
    comments
        .into_iter()
        .map(|comment| {
            let target = resolve_target(comment.span, &bindables, true);
            let placement = resolve_placement(comment.span, &target, &bindables);
            AnnotationRecord {
                kind: comment.kind,
                form: comment.form,
                raw: comment.raw,
                span: comment.span,
                target,
                placement,
            }
        })
        .collect()
}

#[must_use]
pub fn sort_annotations(mut records: Vec<AnnotationRecord>) -> Vec<AnnotationRecord> {
    records.sort_by(|left, right| {
        (
            left.span.start.offset,
            left.span.end.offset,
            &left.kind,
            &left.form,
            &left.raw,
        )
            .cmp(&(
                right.span.start.offset,
                right.span.end.offset,
                &right.kind,
                &right.form,
                &right.raw,
            ))
    });
    records
}

fn strip_preamble_and_bom(source: &str) -> String {
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
    let mut lines = source.lines();
    let mut kept = Vec::new();
    if let Some(first) = lines.next()
        && !first.starts_with("#!")
    {
        kept.push(first);
    }
    if let Some(second) = lines.next()
        && !(kept.is_empty() && second.starts_with("//! format:"))
    {
        kept.push(second);
    }
    kept.extend(lines);
    kept.join("\n")
}

fn resolve_target(
    comment_span: Span,
    bindables: &[Bindable],
    legacy_header: bool,
) -> AnnotationTarget {
    if bindables.is_empty() {
        return AnnotationTarget::Unbound {
            reason: "no_bindable",
        };
    }

    let mut infix_containing = bindables
        .iter()
        .filter(|bindable| span_contains(bindable.span, comment_span))
        .collect::<Vec<_>>();
    infix_containing.sort_by_key(|bindable| span_length(bindable.span));

    for container in &infix_containing {
        if container.kind == BindableKind::Attribute
            && comment_span.end.offset <= container.value_start.offset
            && container.landmarks.iter().any(|landmark| {
                landmark.part == AnnotationPlacementPart::AttributeEquals
                    && landmark.span.end.offset <= comment_span.start.offset
            })
        {
            return AnnotationTarget::Path {
                path: container.path.clone(),
            };
        }
        let descendants = bindables
            .iter()
            .filter(|candidate| bindable_descends_from(container, candidate))
            .collect::<Vec<_>>();
        if let Some(nearest) = resolve_nearest_by_offset(comment_span, &descendants) {
            if container.kind == BindableKind::Binding
                && nearest.kind == BindableKind::Attribute
                && !descendants.iter().any(|candidate| {
                    candidate.kind == BindableKind::Attribute
                        && span_contains(candidate.span, comment_span)
                })
            {
                continue;
            }
            if should_keep_comment_on_container_before_descendant(
                comment_span,
                container,
                nearest,
                &descendants,
            ) {
                continue;
            }
            return AnnotationTarget::Path {
                path: nearest.path.clone(),
            };
        }
    }

    if let Some(container) = infix_containing.first() {
        return AnnotationTarget::Path {
            path: container.path.clone(),
        };
    }

    let mut trailing = bindables
        .iter()
        .filter(|bindable| {
            bindable.span.end.line == comment_span.start.line
                && bindable.span.end.offset <= comment_span.start.offset
        })
        .collect::<Vec<_>>();
    trailing.sort_by_key(|bindable| usize::MAX - bindable.span.end.offset);
    if let Some(hit) = trailing.first() {
        return AnnotationTarget::Path {
            path: hit.path.clone(),
        };
    }

    let mut forward = bindables
        .iter()
        .filter(|bindable| bindable.span.start.offset >= comment_span.end.offset)
        .collect::<Vec<_>>();
    forward.sort_by_key(|bindable| bindable.span.start.offset);
    if let Some(hit) = forward.first() {
        if legacy_header && hit.path == AEON_HEADER_ROOT {
            let descendants = bindables
                .iter()
                .filter(|candidate| bindable_descends_from(hit, candidate))
                .collect::<Vec<_>>();
            if let Some(descendant) = resolve_nearest_by_offset(comment_span, &descendants) {
                return AnnotationTarget::Path {
                    path: descendant.path.clone(),
                };
            }
        }
        return AnnotationTarget::Path {
            path: hit.path.clone(),
        };
    }

    AnnotationTarget::Unbound { reason: "eof" }
}

fn should_keep_comment_on_container_before_descendant(
    comment_span: Span,
    container: &Bindable,
    nearest: &Bindable,
    descendants: &[&Bindable],
) -> bool {
    if container.path == AEON_HEADER_ROOT {
        return false;
    }
    if descendants
        .iter()
        .any(|descendant| descendant.span.end.offset <= comment_span.start.offset)
    {
        return false;
    }
    if nearest.span.start.offset < comment_span.end.offset {
        return false;
    }
    if comment_span.end.offset <= container.value_start.offset {
        return true;
    }
    container.value_kind == BindableValueKind::Node
        && comment_span.start.offset >= container.value_start.offset
        && comment_span.end.offset <= nearest.span.start.offset
}

fn resolve_nearest_by_offset<'a>(
    comment_span: Span,
    bindables: &'a [&'a Bindable],
) -> Option<&'a Bindable> {
    let containing = bindables
        .iter()
        .filter(|bindable| span_contains(bindable.span, comment_span))
        .min_by_key(|bindable| span_length(bindable.span))
        .copied();
    if containing.is_some() {
        return containing;
    }

    let trailing = bindables
        .iter()
        .filter(|bindable| bindable.span.end.offset <= comment_span.start.offset)
        .max_by_key(|bindable| bindable.span.end.offset)
        .copied();
    let forward = bindables
        .iter()
        .filter(|bindable| bindable.span.start.offset >= comment_span.end.offset)
        .min_by_key(|bindable| bindable.span.start.offset)
        .copied();
    match (trailing, forward) {
        (Some(left), Some(right)) => {
            let left_distance = comment_span.start.offset - left.span.end.offset;
            let right_distance = right.span.start.offset - comment_span.end.offset;
            if right_distance <= left_distance {
                Some(right)
            } else {
                Some(left)
            }
        }
        (Some(left), None) => Some(left),
        (None, Some(right)) => Some(right),
        (None, None) => None,
    }
}

fn span_contains(outer: Span, inner: Span) -> bool {
    outer.start.offset <= inner.start.offset && outer.end.offset >= inner.end.offset
}

fn span_length(span: Span) -> usize {
    span.end.offset.saturating_sub(span.start.offset)
}

fn resolve_placement(
    comment_span: Span,
    target: &AnnotationTarget,
    bindables: &[Bindable],
) -> Option<AnnotationPlacement> {
    let AnnotationTarget::Path { path } = target else {
        return None;
    };
    let bindable = bindables.iter().find(|candidate| &candidate.path == path)?;
    if bindable.landmarks.is_empty() {
        return None;
    }
    if bindable
        .landmarks
        .iter()
        .any(|landmark| spans_overlap(landmark.span, comment_span))
    {
        return None;
    }

    let previous = bindable
        .landmarks
        .iter()
        .rfind(|landmark| landmark.span.end.offset <= comment_span.start.offset);
    let next = bindable
        .landmarks
        .iter()
        .find(|landmark| landmark.span.start.offset >= comment_span.end.offset);

    if previous.is_none() && next.is_none() {
        return None;
    }

    Some(AnnotationPlacement {
        after: previous.map(|landmark| landmark.part),
        before: next.map(|landmark| landmark.part),
    })
}

fn spans_overlap(left: Span, right: Span) -> bool {
    left.start.offset < right.end.offset && right.start.offset < left.end.offset
}

fn compare_landmarks(left: &PlacementLandmark, right: &PlacementLandmark) -> std::cmp::Ordering {
    left.span
        .start
        .offset
        .cmp(&right.span.start.offset)
        .then_with(|| landmark_specificity(left.part).cmp(&landmark_specificity(right.part)))
}

fn landmark_specificity(part: AnnotationPlacementPart) -> usize {
    if matches!(
        part,
        AnnotationPlacementPart::Value | AnnotationPlacementPart::Attributes
    ) {
        1
    } else {
        0
    }
}

fn is_descendant_path(parent: &str, candidate: &str) -> bool {
    candidate.len() > parent.len()
        && (candidate.starts_with(&format!("{parent}."))
            || candidate.starts_with(&format!("{parent}["))
            || candidate.starts_with(&format!("{parent}@")))
}

fn bindable_descends_from(container: &Bindable, candidate: &Bindable) -> bool {
    candidate.path != container.path
        && span_contains(container.span, candidate.span)
        && is_descendant_path(&container.path, &candidate.path)
}

fn scan_structured_comments(source: &str) -> Vec<CommentRecord> {
    let bytes = source.as_bytes();
    let mut scanner = Scanner::new(source);
    let mut records = Vec::new();
    while !scanner.is_eof() {
        match scanner.peek() {
            Some('"') | Some('\'') | Some('`') => {
                scanner.read_string();
            }
            Some('/') if scanner.peek_n(1) == Some('/') => {
                let start = scanner.position();
                scanner.bump();
                scanner.bump();
                let marker = scanner.peek();
                if let Some(marker) = marker.filter(|candidate| is_structured_marker(*candidate)) {
                    scanner.bump();
                    while !scanner.is_eof() && scanner.peek() != Some('\n') {
                        scanner.bump();
                    }
                    let end = scanner.position();
                    records.push(CommentRecord {
                        kind: annotation_kind(marker).to_owned(),
                        form: "line".to_owned(),
                        raw: source[start.offset..end.offset].to_owned(),
                        span: Span { start, end },
                    });
                } else {
                    while !scanner.is_eof() && scanner.peek() != Some('\n') {
                        scanner.bump();
                    }
                }
            }
            Some('/') if scanner.peek_n(1).is_some_and(is_structured_marker) => {
                let start = scanner.position();
                scanner.bump();
                let marker = scanner.bump().expect("marker present");
                let closing = structured_block_closer(marker);
                while !scanner.is_eof() {
                    if scanner.peek() == Some(closing) && scanner.peek_n(1) == Some('/') {
                        scanner.bump();
                        scanner.bump();
                        break;
                    }
                    scanner.bump();
                }
                let end = scanner.position();
                records.push(CommentRecord {
                    kind: annotation_kind(marker).to_owned(),
                    form: "block".to_owned(),
                    raw: source[start.offset..end.offset].to_owned(),
                    span: Span { start, end },
                });
            }
            Some('/') if scanner.peek_n(1) == Some('*') => {
                scanner.bump();
                scanner.bump();
                while !scanner.is_eof() {
                    if scanner.peek() == Some('*') && scanner.peek_n(1) == Some('/') {
                        scanner.bump();
                        scanner.bump();
                        break;
                    }
                    scanner.bump();
                }
            }
            _ => {
                scanner.bump();
            }
        }
    }
    let _ = bytes;
    records
}

fn is_structured_marker(marker: char) -> bool {
    matches!(marker, '#' | '@' | '?' | '{' | '[' | '(')
}

fn structured_block_closer(marker: char) -> char {
    match marker {
        '{' => '}',
        '[' => ']',
        '(' => ')',
        _ => marker,
    }
}

fn annotation_kind(marker: char) -> &'static str {
    match marker {
        '#' => "doc",
        '@' => "annotation",
        '?' => "hint",
        '{' => "structure",
        '[' => "profile",
        '(' => "instructions",
        _ => unreachable!("expected a structured comment marker"),
    }
}

fn collect_bindables(source: &str) -> Vec<Bindable> {
    let positions = SourcePositions::new(source);
    let mut parser = AnnotationParser::new(source, &positions);
    let mut bindables = parser.parse_document();
    let attribute_bindables = collect_attribute_bindables(source, &bindables, &positions);
    bindables.extend(attribute_bindables);
    bindables
}

fn collect_attribute_bindables(
    source: &str,
    bindables: &[Bindable],
    positions: &SourcePositions,
) -> Vec<Bindable> {
    let mut out = Vec::new();
    let mut order = bindables.len() + 1;
    let mut index = 0;
    while let Some(bindable) = bindables.get(index).or_else(|| {
        index
            .checked_sub(bindables.len())
            .and_then(|index| out.get(index))
    }) {
        let mut attributes = Vec::new();
        if bindable.span.start.offset < bindable.value_start.offset {
            attributes.extend(attribute_bindables_in_range(
                source,
                &bindable.path,
                bindable.span.start.offset,
                bindable.value_start.offset,
                &mut order,
                positions,
            ));
        }
        if bindable.value_kind == BindableValueKind::Node {
            attributes.extend(node_head_attribute_bindables(
                source,
                &bindable.path,
                bindable.value_start.offset,
                bindable.span.end.offset,
                &mut order,
                positions,
            ));
        }
        out.extend(attributes);
        index += 1;
    }
    out
}

fn node_head_attribute_bindables(
    source: &str,
    owner_path: &str,
    start: usize,
    end: usize,
    order: &mut usize,
    positions: &SourcePositions,
) -> Vec<Bindable> {
    if source.get(start..start + 1) != Some("<") {
        return Vec::new();
    }
    let mut offset = skip_source_trivia(source, start + 1, end);
    offset = scan_source_key_end(source, offset, end);
    let mut out = Vec::new();
    while offset < end {
        offset = skip_source_trivia(source, offset, end);
        match source_char(source, offset) {
            Some('(' | '>') | None => break,
            Some('@') => {
                let (entries, next) =
                    scan_attribute_bindables_at(source, offset, end, owner_path, order, positions);
                out.extend(entries);
                offset = next.max(offset + 1);
            }
            Some(ch) => offset += ch.len_utf8(),
        }
    }
    out
}

fn attribute_bindables_in_range(
    source: &str,
    owner_path: &str,
    start: usize,
    end: usize,
    order: &mut usize,
    positions: &SourcePositions,
) -> Vec<Bindable> {
    let mut out = Vec::new();
    let mut offset = start;
    while offset < end {
        if let Some(at) = find_top_level_source_char(source, '@', offset, end) {
            let (entries, next) =
                scan_attribute_bindables_at(source, at, end, owner_path, order, positions);
            out.extend(entries);
            offset = next.max(at + 1);
        } else {
            break;
        }
    }
    out
}

fn scan_attribute_bindables_at(
    source: &str,
    at: usize,
    end: usize,
    owner_path: &str,
    order: &mut usize,
    positions: &SourcePositions,
) -> (Vec<Bindable>, usize) {
    let mut entries = Vec::new();
    let open = skip_source_trivia(source, at + 1, end);
    if source_char(source, open) != Some('{') {
        return (entries, open);
    }
    let mut offset = open + 1;
    while offset < end {
        offset = skip_source_trivia(source, offset, end);
        if source_char(source, offset) == Some('}') {
            return (entries, offset + 1);
        }
        if source_char(source, offset) == Some('<') {
            let start = positions.position_at(offset);
            let mut parser = AnnotationParser {
                scanner: Scanner::new_at(&source[..end], start),
                positions,
            };
            if let Some(mut node) = parser.parse_node_binding(&format!("{owner_path}.@"), start) {
                node[0].kind = BindableKind::Attribute;
                offset = skip_source_trivia(source, node[0].span.end.offset, end);
                if source_char(source, offset) == Some(',') {
                    offset += 1;
                }
                *order += node.len();
                entries.extend(node);
                continue;
            }
        }
        let key_start = offset;
        let key_end = scan_source_key_end(source, key_start, end);
        if key_end <= key_start {
            offset += 1;
            continue;
        }
        let key = source_key(source, key_start, key_end);
        let entry_end = scan_attribute_entry_end(source, key_end, end);
        let landmarks = attribute_entry_landmarks(source, key_start, entry_end, positions);
        let value_start = landmarks
            .iter()
            .find(|landmark| landmark.part == AnnotationPlacementPart::AttributeValue)
            .map_or_else(
                || positions.position_at(key_start),
                |landmark| landmark.span.start,
            );
        let span = Span {
            start: positions.position_at(key_start),
            end: positions.position_at(entry_end),
        };
        entries.push(Bindable {
            path: format_attribute_path(owner_path, &key),
            span,
            value_start,
            value_kind: BindableValueKind::Other,
            kind: BindableKind::Attribute,
            landmarks,
        });
        *order += 1;
        offset = skip_source_trivia(source, entry_end, end);
        if source_char(source, offset) == Some(',') {
            offset += 1;
        }
    }
    (entries, offset)
}

fn attribute_landmarks_in_span(
    source: &str,
    start: Position,
    end: Position,
    positions: &SourcePositions,
) -> Vec<PlacementLandmark> {
    let mut landmarks = Vec::new();
    let mut offset = start.offset;
    while offset < end.offset {
        if let Some(at) = find_top_level_source_char(source, '@', offset, end.offset) {
            let (marks, next) = scan_attribute_landmarks_at(source, at, end.offset, positions);
            landmarks.extend(marks);
            offset = next.max(at + 1);
        } else {
            break;
        }
    }
    landmarks
}

fn scan_attribute_landmarks_at(
    source: &str,
    at: usize,
    end: usize,
    positions: &SourcePositions,
) -> (Vec<PlacementLandmark>, usize) {
    let mut landmarks = vec![PlacementLandmark {
        part: AnnotationPlacementPart::AttributeMarker,
        span: Span {
            start: positions.position_at(at),
            end: positions.position_at(at + 1),
        },
    }];
    let open = skip_source_trivia(source, at + 1, end);
    if source_char(source, open) != Some('{') {
        return (landmarks, open);
    }
    landmarks.push(PlacementLandmark {
        part: AnnotationPlacementPart::AttributeOpen,
        span: Span {
            start: positions.position_at(open),
            end: positions.position_at(open + 1),
        },
    });
    let mut offset = open + 1;
    while offset < end {
        offset = skip_source_trivia(source, offset, end);
        if source_char(source, offset) == Some('}') {
            landmarks.push(PlacementLandmark {
                part: AnnotationPlacementPart::AttributeClose,
                span: Span {
                    start: positions.position_at(offset),
                    end: positions.position_at(offset + 1),
                },
            });
            return (landmarks, offset + 1);
        }
        let key_start = offset;
        let key_end = scan_source_key_end(source, key_start, end);
        if key_end <= key_start {
            offset += 1;
            continue;
        }
        let entry_end = scan_attribute_entry_end(source, key_end, end);
        landmarks.extend(attribute_entry_landmarks(
            source, key_start, entry_end, positions,
        ));
        offset = skip_source_trivia(source, entry_end, end);
        if source_char(source, offset) == Some(',') {
            landmarks.push(PlacementLandmark {
                part: AnnotationPlacementPart::AttributeSeparator,
                span: Span {
                    start: positions.position_at(offset),
                    end: positions.position_at(offset + 1),
                },
            });
            offset += 1;
        }
    }
    (landmarks, offset)
}

fn attribute_entry_landmarks(
    source: &str,
    start: usize,
    end: usize,
    positions: &SourcePositions,
) -> Vec<PlacementLandmark> {
    let mut landmarks = Vec::new();
    let key_end = scan_source_key_end(source, start, end);
    if key_end <= start {
        return landmarks;
    }
    landmarks.push(PlacementLandmark {
        part: AnnotationPlacementPart::AttributeKey,
        span: Span {
            start: positions.position_at(start),
            end: positions.position_at(key_end),
        },
    });
    let equals = find_top_level_source_char(source, '=', key_end, end);
    let head_end = equals.unwrap_or(end);
    if let Some(colon) = find_top_level_source_char(source, ':', key_end, head_end) {
        landmarks.push(PlacementLandmark {
            part: AnnotationPlacementPart::AttributeDatatypeColon,
            span: Span {
                start: positions.position_at(colon),
                end: positions.position_at(colon + 1),
            },
        });
        let datatype_start = skip_source_trivia(source, colon + 1, head_end);
        let datatype_end = scan_source_datatype_end(source, datatype_start, head_end);
        if datatype_start < datatype_end {
            landmarks.push(PlacementLandmark {
                part: AnnotationPlacementPart::AttributeDatatype,
                span: Span {
                    start: positions.position_at(datatype_start),
                    end: positions.position_at(datatype_end),
                },
            });
        }
    }
    if let Some(equals) = equals {
        landmarks.push(PlacementLandmark {
            part: AnnotationPlacementPart::AttributeEquals,
            span: Span {
                start: positions.position_at(equals),
                end: positions.position_at(equals + 1),
            },
        });
        if let Some(span) = attribute_entry_value_span(source, equals + 1, end, positions) {
            landmarks.push(PlacementLandmark {
                part: AnnotationPlacementPart::AttributeValue,
                span,
            });
        }
    }
    landmarks
}

fn attribute_entry_value_span(
    source: &str,
    start: usize,
    end: usize,
    positions: &SourcePositions,
) -> Option<Span> {
    let value_start = skip_source_trivia(source, start, end);
    let value_end = scan_source_value_end(source, value_start, end);
    (value_start < value_end).then(|| Span {
        start: positions.position_at(value_start),
        end: positions.position_at(value_end),
    })
}

fn scan_attribute_entry_end(source: &str, start: usize, end: usize) -> usize {
    let mut offset = start;
    let mut depth = 0usize;
    while offset < end {
        if starts_source_comment(source, offset) {
            offset = skip_source_comment(source, offset, end);
            continue;
        }
        match source_char(source, offset) {
            Some(ch @ ('"' | '\'' | '`')) => offset = skip_source_string(source, offset, ch, end),
            Some('{') | Some('[') | Some('(') => {
                depth += 1;
                offset += 1;
            }
            Some('}' | ']' | ')') if depth > 0 => {
                depth -= 1;
                offset += 1;
            }
            Some('}' | ',') if depth == 0 => break,
            Some(ch) => offset += ch.len_utf8(),
            None => break,
        }
    }
    offset
}

fn scan_source_value_end(source: &str, start: usize, end: usize) -> usize {
    let mut offset = start;
    let mut depth = 0usize;
    while offset < end {
        if starts_source_comment(source, offset) {
            break;
        }
        match source_char(source, offset) {
            Some(ch @ ('"' | '\'' | '`')) => offset = skip_source_string(source, offset, ch, end),
            Some('{') | Some('[') | Some('(') => {
                depth += 1;
                offset += 1;
            }
            Some('}' | ']' | ')') if depth > 0 => {
                depth -= 1;
                offset += 1;
            }
            Some('}' | ',' | ' ' | '\t' | '\n' | '\r') if depth == 0 => break,
            Some(ch) => offset += ch.len_utf8(),
            None => break,
        }
    }
    offset
}

fn scan_source_key_end(source: &str, start: usize, end: usize) -> usize {
    match source_char(source, start) {
        Some(ch @ ('"' | '\'')) => skip_source_string(source, start, ch, end),
        Some('`') => start,
        Some(_) => {
            let mut offset = start;
            while offset < end {
                if starts_source_comment(source, offset) {
                    break;
                }
                match source_char(source, offset) {
                    Some(
                        ':' | '@' | '=' | ' ' | '\t' | '\n' | '\r' | ',' | '}' | ']' | '(' | '>',
                    )
                    | None => break,
                    Some(ch) => offset += ch.len_utf8(),
                }
            }
            offset
        }
        None => start,
    }
}

fn scan_source_datatype_end(source: &str, start: usize, end: usize) -> usize {
    let mut offset = start;
    let mut brackets = 0usize;
    let mut angles = 0usize;
    while offset < end {
        if starts_source_comment(source, offset) {
            break;
        }
        match source_char(source, offset) {
            Some('[') => brackets += 1,
            Some(']') => brackets = brackets.saturating_sub(1),
            Some('<') => angles += 1,
            Some('>') => angles = angles.saturating_sub(1),
            Some('@' | '=' | ' ' | '\t' | '\n' | '\r' | ',' | '}')
                if brackets == 0 && angles == 0 =>
            {
                break;
            }
            Some(_) => {}
            None => break,
        }
        offset += source_char(source, offset).map_or(1, char::len_utf8);
    }
    offset
}

fn find_top_level_source_char(
    source: &str,
    needle: char,
    start: usize,
    end: usize,
) -> Option<usize> {
    let mut offset = start;
    let mut depth = 0usize;
    while offset < end {
        if starts_source_comment(source, offset) {
            offset = skip_source_comment(source, offset, end);
            continue;
        }
        match source_char(source, offset) {
            Some(ch @ ('"' | '\'' | '`')) => offset = skip_source_string(source, offset, ch, end),
            Some('{') | Some('[') | Some('(') => {
                depth += 1;
                offset += 1;
            }
            Some('}' | ']' | ')') if depth > 0 => {
                depth -= 1;
                offset += 1;
            }
            Some(ch) if ch == needle && depth == 0 => return Some(offset),
            Some(ch) => offset += ch.len_utf8(),
            None => break,
        }
    }
    None
}

fn skip_source_trivia(source: &str, mut offset: usize, end: usize) -> usize {
    loop {
        while offset < end && matches!(source_char(source, offset), Some(' ' | '\t' | '\n' | '\r'))
        {
            offset += source_char(source, offset).map_or(1, char::len_utf8);
        }
        if starts_source_comment(source, offset) {
            offset = skip_source_comment(source, offset, end);
            continue;
        }
        break;
    }
    offset
}

fn starts_source_comment(source: &str, offset: usize) -> bool {
    source.get(offset..offset + 2).is_some_and(|prefix| {
        let bytes = prefix.as_bytes();
        bytes.first() == Some(&b'/')
            && (bytes.get(1) == Some(&b'/')
                || bytes.get(1) == Some(&b'*')
                || source_char(source, offset + 1).is_some_and(is_structured_marker))
    })
}

fn skip_source_comment(source: &str, offset: usize, end: usize) -> usize {
    if source.get(offset..offset + 2) == Some("//") {
        let mut next = offset + 2;
        while next < end && source_char(source, next) != Some('\n') {
            next += source_char(source, next).map_or(1, char::len_utf8);
        }
        return next;
    }
    let marker = source_char(source, offset + 1).unwrap_or('*');
    let closing = structured_block_closer(marker);
    let mut next = offset + 2;
    while next + 1 < end {
        if source_char(source, next) == Some(closing) && source_char(source, next + 1) == Some('/')
        {
            return next + 2;
        }
        next += source_char(source, next).map_or(1, char::len_utf8);
    }
    end
}

fn skip_source_string(source: &str, offset: usize, delimiter: char, end: usize) -> usize {
    let mut next = offset + delimiter.len_utf8();
    while next < end {
        match source_char(source, next) {
            Some('\\') if delimiter != '`' => {
                next += 1;
                if next < end {
                    next += source_char(source, next).map_or(1, char::len_utf8);
                }
            }
            Some(ch) if ch == delimiter => return next + ch.len_utf8(),
            Some('\n') if delimiter != '`' => return next,
            Some(ch) => next += ch.len_utf8(),
            None => return end,
        }
    }
    end
}

fn source_key(source: &str, start: usize, end: usize) -> String {
    let raw = &source[start..end];
    if raw.len() >= 2 && (raw.starts_with('"') || raw.starts_with('\'')) {
        raw[1..raw.len() - 1].to_owned()
    } else {
        raw.to_owned()
    }
}

fn format_attribute_path(owner_path: &str, key: &str) -> String {
    if is_identifier(key) {
        format!("{owner_path}.@.{key}")
    } else {
        format!("{owner_path}.@.[\"{}\"]", escape_key(key))
    }
}

fn source_char(source: &str, offset: usize) -> Option<char> {
    source.get(offset..)?.chars().next()
}

struct SourcePositions {
    source_len: usize,
    line_starts: Vec<usize>,
    line_start_chars: Vec<usize>,
    char_offsets: Vec<usize>,
}

impl SourcePositions {
    fn new(source: &str) -> Self {
        let mut line_starts = vec![0];
        let mut line_start_chars = vec![0];
        let mut char_offsets = Vec::new();
        for (char_index, (byte_index, ch)) in source.char_indices().enumerate() {
            char_offsets.push(byte_index);
            if ch == '\n' {
                line_starts.push(byte_index + 1);
                line_start_chars.push(char_index + 1);
            }
        }
        Self {
            source_len: source.len(),
            line_starts,
            line_start_chars,
            char_offsets,
        }
    }

    fn position_at(&self, offset: usize) -> Position {
        let bounded = offset.min(self.source_len);
        let line_index = match self.line_starts.binary_search(&bounded) {
            Ok(index) => index,
            Err(index) => index.saturating_sub(1),
        };
        let char_index = match self.char_offsets.binary_search(&bounded) {
            Ok(index) | Err(index) => index,
        };
        let column = char_index - self.line_start_chars[line_index] + 1;
        Position {
            line: line_index + 1,
            column,
            offset,
        }
    }
}

struct AnnotationParser<'a, 'positions> {
    scanner: Scanner<'a>,
    positions: &'positions SourcePositions,
}

const AEON_HEADER_ROOT: &str = "$.<\"aeon\">";

impl<'a, 'positions> AnnotationParser<'a, 'positions> {
    fn new(source: &'a str, positions: &'positions SourcePositions) -> Self {
        Self {
            scanner: Scanner::new(source),
            positions,
        }
    }

    fn parse_document(&mut self) -> Vec<Bindable> {
        let mut bindables = Vec::new();
        self.skip_trivia(true);
        let mut header_block = true;
        while !self.scanner.is_eof() {
            if let Some(binding) = self.parse_binding("$", header_block) {
                header_block &= binding
                    .first()
                    .is_some_and(|entry| entry.path.starts_with(AEON_HEADER_ROOT));
                bindables.extend(binding);
            } else {
                break;
            }
            self.skip_trivia(true);
        }
        bindables
    }

    fn parse_binding(&mut self, parent_path: &str, allow_header: bool) -> Option<Vec<Bindable>> {
        self.skip_trivia(false);
        let start = self.scanner.position();
        if self.scanner.peek() == Some('<') {
            return self.parse_node_binding(parent_path, start);
        }
        let (key, key_span, is_header) = self.parse_key_with_span(allow_header)?;
        let mut landmarks = vec![PlacementLandmark {
            part: AnnotationPlacementPart::Key,
            span: key_span,
        }];
        self.skip_trivia(false);
        if let Some(datatype) = self.skip_type_annotation() {
            landmarks.push(PlacementLandmark {
                part: AnnotationPlacementPart::DatatypeColon,
                span: Span {
                    start: datatype.start,
                    end: datatype.colon_end,
                },
            });
            if datatype.datatype_start.offset < datatype.end.offset {
                landmarks.push(PlacementLandmark {
                    part: AnnotationPlacementPart::Datatype,
                    span: Span {
                        start: datatype.datatype_start,
                        end: datatype.end,
                    },
                });
            }
        }
        self.skip_trivia(false);
        if let Some(scan) = self.skip_attributes() {
            landmarks.extend(scan.landmarks);
        }
        self.skip_trivia(false);
        if self.scanner.peek() != Some('=') {
            return None;
        }
        let equals_start = self.scanner.position();
        self.scanner.bump();
        let equals_end = self.scanner.position();
        landmarks.push(PlacementLandmark {
            part: AnnotationPlacementPart::Equals,
            span: Span {
                start: equals_start,
                end: equals_end,
            },
        });
        self.skip_trivia(false);
        let value_start = self.scanner.position();
        let path = match (is_header, key.as_str()) {
            (true, "header") => AEON_HEADER_ROOT.to_owned(),
            (true, field) => format_path(AEON_HEADER_ROOT, field),
            (false, _) => format_path(parent_path, &key),
        };
        let mut bindables = Vec::new();
        let (end, value_kind) = match self.scanner.peek()? {
            '{' => (
                self.capture_object(&path, &mut bindables),
                BindableValueKind::Other,
            ),
            '[' => (
                self.capture_sequence('[', ']', &path, &mut bindables),
                BindableValueKind::Other,
            ),
            '(' => (
                self.capture_sequence('(', ')', &path, &mut bindables),
                BindableValueKind::Other,
            ),
            '<' => (
                self.capture_node(&path, &mut bindables),
                BindableValueKind::Node,
            ),
            _ => (self.capture_scalar(), BindableValueKind::Other),
        };
        if value_kind == BindableValueKind::Node {
            landmarks.extend(self.node_value_landmarks(value_start, end));
        } else {
            landmarks.push(PlacementLandmark {
                part: AnnotationPlacementPart::Value,
                span: Span {
                    start: value_start,
                    end,
                },
            });
        }
        landmarks.sort_by(compare_landmarks);
        bindables.insert(
            0,
            Bindable {
                path,
                span: Span { start, end },
                value_start,
                value_kind,
                kind: BindableKind::Binding,
                landmarks,
            },
        );
        Some(bindables)
    }

    fn parse_node_binding(&mut self, parent_path: &str, start: Position) -> Option<Vec<Bindable>> {
        self.scanner.bump();
        self.skip_trivia(true);
        let tag_start = self.scanner.index;
        if matches!(self.scanner.peek(), Some('"' | '\'')) {
            self.scanner.read_string();
        } else {
            while self
                .scanner
                .peek()
                .is_some_and(|ch| ch == '_' || ch.is_ascii_alphanumeric())
            {
                self.scanner.bump();
            }
        }
        let fragment = format!("<{}>", &self.scanner.source[tag_start..self.scanner.index]);
        let mut parsed = aeon_core::legacy::parse_document(&fragment, &Default::default()).ok()?;
        let tag = parsed.pop()?.key;
        let path = format_path(parent_path, &tag);
        self.scanner = Scanner::new_at(self.scanner.source, start);
        let mut bindables = Vec::new();
        let end = self.capture_node(&path, &mut bindables);
        bindables.insert(
            0,
            Bindable {
                path,
                span: Span { start, end },
                value_start: start,
                value_kind: BindableValueKind::Node,
                kind: BindableKind::Binding,
                landmarks: self.node_value_landmarks(start, end),
            },
        );
        Some(bindables)
    }

    fn capture_object(&mut self, parent_path: &str, bindables: &mut Vec<Bindable>) -> Position {
        self.scanner.bump();
        self.skip_trivia(true);
        while !self.scanner.is_eof() && self.scanner.peek() != Some('}') {
            let before = self.scanner.index;
            if let Some(children) = self.parse_binding(parent_path, false) {
                bindables.extend(children);
            } else {
                self.capture_scalar();
                if self.scanner.index == before {
                    self.scanner.bump();
                }
            }
            self.skip_trivia(true);
            if self.scanner.peek() == Some(',') {
                self.scanner.bump();
                self.skip_trivia(true);
            }
        }
        if self.scanner.peek() == Some('}') {
            self.scanner.bump();
        }
        self.scanner.position()
    }

    fn capture_sequence(
        &mut self,
        open: char,
        close: char,
        parent_path: &str,
        bindables: &mut Vec<Bindable>,
    ) -> Position {
        self.scanner.bump();
        self.skip_trivia(true);
        let mut index = 0usize;
        while !self.scanner.is_eof() && self.scanner.peek() != Some(close) {
            let start = self.scanner.position();
            let item_path = format!("{parent_path}[{index}]");
            match self.scanner.peek() {
                Some('@') | Some(':') => {
                    let (value_start, value_kind, end) =
                        self.capture_anonymous_headed_value(&item_path, bindables);
                    let landmarks = if value_kind == BindableValueKind::Node {
                        self.node_value_landmarks(value_start, end)
                    } else {
                        anonymous_value_landmarks(start, end)
                    };
                    bindables.push(Bindable {
                        path: item_path,
                        span: Span { start, end },
                        value_start,
                        value_kind,
                        kind: BindableKind::Binding,
                        landmarks,
                    });
                }
                Some('{') => {
                    let end = self.capture_object(&item_path, bindables);
                    bindables.push(Bindable {
                        path: item_path.clone(),
                        span: Span { start, end },
                        value_start: start,
                        value_kind: BindableValueKind::Other,
                        kind: BindableKind::Binding,
                        landmarks: anonymous_value_landmarks(start, end),
                    });
                }
                Some('[') => {
                    let end = self.capture_sequence('[', ']', &item_path, bindables);
                    bindables.push(Bindable {
                        path: item_path.clone(),
                        span: Span { start, end },
                        value_start: start,
                        value_kind: BindableValueKind::Other,
                        kind: BindableKind::Binding,
                        landmarks: anonymous_value_landmarks(start, end),
                    });
                }
                Some('(') => {
                    let end = self.capture_sequence('(', ')', &item_path, bindables);
                    bindables.push(Bindable {
                        path: item_path.clone(),
                        span: Span { start, end },
                        value_start: start,
                        value_kind: BindableValueKind::Other,
                        kind: BindableKind::Binding,
                        landmarks: anonymous_value_landmarks(start, end),
                    });
                }
                Some('<') => {
                    let end = self.capture_node(&item_path, bindables);
                    let landmarks = self.node_value_landmarks(start, end);
                    bindables.push(Bindable {
                        path: item_path.clone(),
                        span: Span { start, end },
                        value_start: start,
                        value_kind: BindableValueKind::Node,
                        kind: BindableKind::Binding,
                        landmarks,
                    });
                }
                Some(_) => {
                    let end = self.capture_scalar();
                    if end.offset == start.offset {
                        break;
                    }
                    bindables.push(Bindable {
                        path: item_path,
                        span: Span { start, end },
                        value_start: start,
                        value_kind: BindableValueKind::Other,
                        kind: BindableKind::Binding,
                        landmarks: anonymous_value_landmarks(start, end),
                    });
                }
                None => break,
            }
            self.skip_trivia(true);
            if self.scanner.peek() == Some(',') {
                self.scanner.bump();
                self.skip_trivia(true);
            }
            index += 1;
        }
        if self.scanner.peek() == Some(close) {
            self.scanner.bump();
        }
        let _ = open;
        self.scanner.position()
    }

    fn capture_anonymous_headed_value(
        &mut self,
        item_path: &str,
        bindables: &mut Vec<Bindable>,
    ) -> (Position, BindableValueKind, Position) {
        if self.scanner.peek() == Some('@') {
            let _ = self.skip_attributes();
            self.skip_trivia(true);
        }
        if self.scanner.peek() == Some(':') {
            let _ = self.skip_type_annotation();
            self.skip_trivia(true);
        }
        if self.scanner.peek() == Some('=') {
            self.scanner.bump();
            self.skip_trivia(true);
        }
        let value_start = self.scanner.position();
        match self.scanner.peek() {
            Some('{') => (
                value_start,
                BindableValueKind::Other,
                self.capture_object(item_path, bindables),
            ),
            Some('[') => (
                value_start,
                BindableValueKind::Other,
                self.capture_sequence('[', ']', item_path, bindables),
            ),
            Some('(') => (
                value_start,
                BindableValueKind::Other,
                self.capture_sequence('(', ')', item_path, bindables),
            ),
            Some('<') => (
                value_start,
                BindableValueKind::Node,
                self.capture_node(item_path, bindables),
            ),
            Some(_) => (value_start, BindableValueKind::Other, self.capture_scalar()),
            None => (
                value_start,
                BindableValueKind::Other,
                self.scanner.position(),
            ),
        }
    }

    fn capture_balanced(&mut self, open: char, close: char) -> Position {
        let mut depth = 0usize;
        while !self.scanner.is_eof() {
            match self.scanner.peek() {
                Some(ch) if ch == open => {
                    depth += 1;
                    self.scanner.bump();
                }
                Some(ch) if ch == close => {
                    self.scanner.bump();
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        break;
                    }
                }
                Some('"') | Some('\'') | Some('`') => self.scanner.read_string(),
                Some('/')
                    if self.scanner.peek_n(1) == Some('/')
                        || self.scanner.peek_n(1) == Some('*') =>
                {
                    self.skip_trivia(true);
                }
                Some(_) => {
                    self.scanner.bump();
                }
                None => break,
            }
        }
        self.scanner.position()
    }

    fn capture_node(&mut self, parent_path: &str, bindables: &mut Vec<Bindable>) -> Position {
        if self.scanner.peek() != Some('<') {
            return self.scanner.position();
        }
        self.scanner.bump();
        let mut generics = 0usize;
        while !self.scanner.is_eof() {
            match self.scanner.peek() {
                Some('>') if generics == 0 => {
                    self.scanner.bump();
                    return self.scanner.position();
                }
                Some('<') => {
                    generics += 1;
                    self.scanner.bump();
                }
                Some('>') => {
                    generics -= 1;
                    self.scanner.bump();
                }
                Some('(') if generics == 0 => {
                    let _ = self.capture_sequence('(', ')', parent_path, bindables);
                    self.skip_trivia(true);
                    if self.scanner.peek() == Some('>') {
                        self.scanner.bump();
                    }
                    return self.scanner.position();
                }
                Some('{') => {
                    self.capture_balanced('{', '}');
                }
                Some('[') => {
                    self.capture_balanced('[', ']');
                }
                Some('"') | Some('\'') | Some('`') => self.scanner.read_string(),
                Some('/')
                    if self.scanner.peek_n(1) == Some('/')
                        || self.scanner.peek_n(1) == Some('*')
                        || self.scanner.peek_n(1).is_some_and(is_structured_marker) =>
                {
                    self.skip_trivia(true);
                }
                Some(_) => {
                    self.scanner.bump();
                }
                None => break,
            }
        }
        self.scanner.position()
    }

    fn node_value_landmarks(&self, value_start: Position, end: Position) -> Vec<PlacementLandmark> {
        let tokens = self.node_value_tokens(value_start, end);
        let mut landmarks = Vec::new();
        let mut angle_depth = 0usize;
        let mut paren_depth = 0usize;
        let mut state = NodeValueState::Open;

        for token in tokens {
            match token.kind {
                NodeValueTokenKind::LeftAngle if angle_depth == 0 => {
                    landmarks.push(PlacementLandmark {
                        part: AnnotationPlacementPart::NodeOpen,
                        span: token.span,
                    });
                    angle_depth = 1;
                    state = NodeValueState::Tag;
                }
                NodeValueTokenKind::LeftAngle if paren_depth == 0 => {
                    angle_depth += 1;
                }
                NodeValueTokenKind::RightAngle if angle_depth > 1 && paren_depth == 0 => {
                    angle_depth -= 1;
                }
                NodeValueTokenKind::RightAngle if angle_depth == 1 && paren_depth == 0 => {
                    landmarks.push(PlacementLandmark {
                        part: AnnotationPlacementPart::NodeClose,
                        span: token.span,
                    });
                    state = NodeValueState::Done;
                }
                NodeValueTokenKind::Semantic if state == NodeValueState::Tag => {
                    landmarks.push(PlacementLandmark {
                        part: AnnotationPlacementPart::NodeTag,
                        span: token.span,
                    });
                    state = NodeValueState::Open;
                }
                NodeValueTokenKind::Colon if angle_depth == 1 && paren_depth == 0 => {
                    landmarks.push(PlacementLandmark {
                        part: AnnotationPlacementPart::NodeDatatypeColon,
                        span: token.span,
                    });
                    state = NodeValueState::Datatype;
                }
                NodeValueTokenKind::Semantic if state == NodeValueState::Datatype => {
                    landmarks.push(PlacementLandmark {
                        part: AnnotationPlacementPart::NodeDatatype,
                        span: token.span,
                    });
                }
                NodeValueTokenKind::LeftParen if angle_depth == 1 => {
                    paren_depth += 1;
                    landmarks.push(PlacementLandmark {
                        part: if paren_depth == 1 {
                            AnnotationPlacementPart::NodeChildrenOpen
                        } else {
                            AnnotationPlacementPart::Value
                        },
                        span: token.span,
                    });
                    state = NodeValueState::Children;
                }
                NodeValueTokenKind::RightParen if angle_depth == 1 => {
                    if paren_depth == 1 {
                        landmarks.push(PlacementLandmark {
                            part: AnnotationPlacementPart::NodeChildrenClose,
                            span: token.span,
                        });
                    }
                    paren_depth = paren_depth.saturating_sub(1);
                }
                NodeValueTokenKind::Comma if angle_depth == 1 && paren_depth == 1 => {
                    landmarks.push(PlacementLandmark {
                        part: AnnotationPlacementPart::NodeChildSeparator,
                        span: token.span,
                    });
                }
                NodeValueTokenKind::Semantic if angle_depth == 1 && paren_depth == 1 => {
                    landmarks.push(PlacementLandmark {
                        part: AnnotationPlacementPart::NodeChildValue,
                        span: token.span,
                    });
                }
                _ => {}
            }
        }

        if landmarks.is_empty() {
            vec![PlacementLandmark {
                part: AnnotationPlacementPart::Value,
                span: Span {
                    start: value_start,
                    end,
                },
            }]
        } else {
            landmarks
        }
    }

    fn node_value_tokens(&self, value_start: Position, end: Position) -> Vec<NodeValueToken> {
        let mut scanner = Scanner::new_at(self.scanner.source, value_start);
        let mut tokens = Vec::new();
        while scanner.position().offset < end.offset && !scanner.is_eof() {
            match scanner.peek() {
                Some(' ' | '\t' | '\n' | '\r') => {
                    scanner.bump();
                }
                Some('/') if scanner.peek_n(1) == Some('/') => {
                    while !scanner.is_eof()
                        && scanner.position().offset < end.offset
                        && scanner.peek() != Some('\n')
                    {
                        scanner.bump();
                    }
                }
                Some('/') if scanner.peek_n(1) == Some('*') => {
                    scanner.bump();
                    scanner.bump();
                    while !scanner.is_eof() && scanner.position().offset < end.offset {
                        if scanner.peek() == Some('*') && scanner.peek_n(1) == Some('/') {
                            scanner.bump();
                            scanner.bump();
                            break;
                        }
                        scanner.bump();
                    }
                }
                Some('/') if scanner.peek_n(1).is_some_and(is_structured_marker) => {
                    let closing =
                        structured_block_closer(scanner.peek_n(1).expect("marker exists"));
                    scanner.bump();
                    scanner.bump();
                    while !scanner.is_eof() && scanner.position().offset < end.offset {
                        if scanner.peek() == Some(closing) && scanner.peek_n(1) == Some('/') {
                            scanner.bump();
                            scanner.bump();
                            break;
                        }
                        scanner.bump();
                    }
                }
                Some(ch @ ('"' | '\'' | '`')) => {
                    let start = scanner.position();
                    scanner.read_string_with_delimiter(ch);
                    tokens.push(NodeValueToken {
                        kind: NodeValueTokenKind::Semantic,
                        span: Span {
                            start,
                            end: scanner.position(),
                        },
                    });
                }
                Some('<' | '>' | '(' | ')' | ',' | ':') => {
                    let start = scanner.position();
                    let kind = match scanner.bump().expect("delimiter present") {
                        '<' => NodeValueTokenKind::LeftAngle,
                        '>' => NodeValueTokenKind::RightAngle,
                        '(' => NodeValueTokenKind::LeftParen,
                        ')' => NodeValueTokenKind::RightParen,
                        ',' => NodeValueTokenKind::Comma,
                        ':' => NodeValueTokenKind::Colon,
                        _ => unreachable!(),
                    };
                    tokens.push(NodeValueToken {
                        kind,
                        span: Span {
                            start,
                            end: scanner.position(),
                        },
                    });
                }
                Some(_) => {
                    let start = scanner.position();
                    while !scanner.is_eof() && scanner.position().offset < end.offset {
                        match scanner.peek() {
                            Some(' ' | '\t' | '\n' | '\r' | '<' | '>' | '(' | ')' | ',' | ':') => {
                                break;
                            }
                            Some('/')
                                if scanner.peek_n(1) == Some('/')
                                    || scanner.peek_n(1) == Some('*')
                                    || scanner.peek_n(1).is_some_and(is_structured_marker) =>
                            {
                                break;
                            }
                            Some(_) => {
                                scanner.bump();
                            }
                            None => break,
                        }
                    }
                    tokens.push(NodeValueToken {
                        kind: NodeValueTokenKind::Semantic,
                        span: Span {
                            start,
                            end: scanner.position(),
                        },
                    });
                }
                None => break,
            }
        }
        tokens
    }

    fn capture_scalar(&mut self) -> Position {
        match self.scanner.peek() {
            Some('"') | Some('\'') | Some('`') => self.scanner.read_string(),
            Some('$' | '?') => {
                while let Some(ch) = self.scanner.peek() {
                    match ch {
                        ' ' | '\t' | '\n' | '\r' | ',' | '/' | '}' | ']' | ')' => break,
                        '[' => {
                            self.capture_balanced('[', ']');
                        }
                        '(' => {
                            self.capture_balanced('(', ')');
                        }
                        '<' => {
                            self.capture_balanced('<', '>');
                        }
                        '"' => self.scanner.read_string(),
                        _ => {
                            self.scanner.bump();
                        }
                    }
                }
            }
            Some('~') => {
                self.scanner.bump();
                self.skip_trivia(true);
                let mut bracket_depth = 0usize;
                while !self.scanner.is_eof() {
                    match self.scanner.peek() {
                        Some('[') => {
                            bracket_depth += 1;
                            self.scanner.bump();
                        }
                        Some(']') if bracket_depth > 0 => {
                            bracket_depth = bracket_depth.saturating_sub(1);
                            self.scanner.bump();
                        }
                        Some(' ' | '\t' | '\n' | '\r' | ',' | '}' | ']' | ')')
                            if bracket_depth == 0 =>
                        {
                            break;
                        }
                        Some('/') if self.scanner.peek_n(1) == Some('?') => {
                            self.skip_trivia(true);
                        }
                        Some(_) => {
                            self.scanner.bump();
                        }
                        None => break,
                    }
                }
            }
            Some(_) => {
                while !self.scanner.is_eof() {
                    match self.scanner.peek() {
                        Some(' ' | '\t' | '\n' | '\r' | ',' | ']' | '}' | ')') => {
                            break;
                        }
                        Some('/')
                            if self.scanner.peek_n(1) == Some('/')
                                || self.scanner.peek_n(1).is_some_and(is_structured_marker) =>
                        {
                            break;
                        }
                        Some(_) => {
                            self.scanner.bump();
                        }
                        None => break,
                    }
                }
            }
            None => {}
        }
        self.scanner.position()
    }

    fn parse_key_with_span(&mut self, allow_header: bool) -> Option<(String, Span, bool)> {
        self.skip_trivia(false);
        let start_position = self.scanner.position();
        match self.scanner.peek()? {
            '"' => {
                let key = self.scanner.read_quoted()?;
                let end = self.scanner.position();
                Some((
                    key,
                    Span {
                        start: start_position,
                        end,
                    },
                    false,
                ))
            }
            _ => {
                let start = self.scanner.index;
                while let Some(ch) = self.scanner.peek() {
                    if ch == '/'
                        && (self.scanner.peek_n(1).is_some_and(is_structured_marker)
                            || self.scanner.peek_n(1) == Some('/'))
                    {
                        break;
                    }
                    if matches!(
                        ch,
                        ':' | '@' | '=' | ' ' | '\t' | '\n' | '\r' | ',' | '}' | ']'
                    ) {
                        break;
                    }
                    self.scanner.bump();
                }
                if self.scanner.index == start {
                    None
                } else {
                    let key = self.scanner.source[start..self.scanner.index].to_owned();
                    if allow_header && key == "aeon" {
                        let saved_index = self.scanner.index;
                        let saved_line = self.scanner.line;
                        let saved_column = self.scanner.column;
                        self.skip_trivia(true);
                        if self.scanner.peek() == Some(':') {
                            self.scanner.bump();
                            self.skip_trivia(true);
                            let suffix_start = self.scanner.index;
                            while let Some(ch) = self.scanner.peek() {
                                if ch == '/'
                                    && (self.scanner.peek_n(1).is_some_and(is_structured_marker)
                                        || self.scanner.peek_n(1) == Some('/'))
                                {
                                    break;
                                }
                                if matches!(
                                    ch,
                                    ':' | '@' | '=' | ' ' | '\t' | '\n' | '\r' | ',' | '}' | ']'
                                ) {
                                    break;
                                }
                                self.scanner.bump();
                            }
                            if self.scanner.index > suffix_start {
                                let suffix = self.scanner.source[suffix_start..self.scanner.index]
                                    .to_owned();
                                let end = self.scanner.position();
                                return Some((
                                    suffix,
                                    Span {
                                        start: start_position,
                                        end,
                                    },
                                    true,
                                ));
                            }
                        }
                        self.scanner.index = saved_index;
                        self.scanner.line = saved_line;
                        self.scanner.column = saved_column;
                    }
                    let end = self.scanner.position();
                    Some((
                        key,
                        Span {
                            start: start_position,
                            end,
                        },
                        false,
                    ))
                }
            }
        }
    }

    fn skip_type_annotation(&mut self) -> Option<DatatypeSpan> {
        if self.scanner.peek() != Some(':') {
            return None;
        }
        let start = self.scanner.position();
        self.scanner.bump();
        let colon_end = self.scanner.position();
        self.skip_trivia(true);
        let datatype_start = self.scanner.position();
        let mut brackets = 0usize;
        let mut angles = 0usize;
        while let Some(ch) = self.scanner.peek() {
            match ch {
                '[' => {
                    brackets += 1;
                    self.scanner.bump();
                }
                ']' => {
                    brackets = brackets.saturating_sub(1);
                    self.scanner.bump();
                }
                '<' => {
                    angles += 1;
                    self.scanner.bump();
                }
                '>' => {
                    angles = angles.saturating_sub(1);
                    self.scanner.bump();
                }
                '@' | '=' if brackets == 0 && angles == 0 => break,
                ' ' | '\t' | '\n' | '\r' if brackets == 0 && angles == 0 => break,
                '/' if brackets == 0
                    && angles == 0
                    && (self.scanner.peek_n(1) == Some('/')
                        || self.scanner.peek_n(1) == Some('*')
                        || self.scanner.peek_n(1).is_some_and(is_structured_marker)) =>
                {
                    break;
                }
                _ => {
                    self.scanner.bump();
                }
            }
        }
        Some(DatatypeSpan {
            start,
            colon_end,
            datatype_start,
            end: self.scanner.position(),
        })
    }

    fn skip_attributes(&mut self) -> Option<AttributeScan> {
        let mut start = None;
        let mut end = None;
        let mut landmarks = Vec::new();
        while self.scanner.peek() == Some('@') {
            let attr_start = self.scanner.position();
            start.get_or_insert(attr_start);
            self.scanner.bump();
            if self.scanner.peek() != Some('{') {
                end = Some(self.scanner.position());
                break;
            }
            self.capture_balanced('{', '}');
            let attr_end = self.scanner.position();
            landmarks.extend(attribute_landmarks_in_span(
                self.scanner.source,
                attr_start,
                attr_end,
                self.positions,
            ));
            end = Some(attr_end);
            self.skip_trivia(false);
        }
        match (start, end) {
            (Some(_start), Some(_end)) => Some(AttributeScan { landmarks }),
            _ => None,
        }
    }

    fn skip_trivia(&mut self, include_newlines: bool) {
        loop {
            let mut progressed = false;
            while let Some(ch) = self.scanner.peek() {
                if ch == ' ' || ch == '\t' || (include_newlines && (ch == '\n' || ch == '\r')) {
                    self.scanner.bump();
                    progressed = true;
                } else {
                    break;
                }
            }
            match (self.scanner.peek(), self.scanner.peek_n(1)) {
                (Some('/'), Some('/')) => {
                    while !self.scanner.is_eof() && self.scanner.peek() != Some('\n') {
                        self.scanner.bump();
                    }
                    progressed = true;
                }
                (Some('/'), Some(marker)) if is_structured_marker(marker) => {
                    let closing =
                        structured_block_closer(self.scanner.peek_n(1).expect("marker exists"));
                    self.scanner.bump();
                    self.scanner.bump();
                    while !self.scanner.is_eof() {
                        if self.scanner.peek() == Some(closing)
                            && self.scanner.peek_n(1) == Some('/')
                        {
                            self.scanner.bump();
                            self.scanner.bump();
                            break;
                        }
                        self.scanner.bump();
                    }
                    progressed = true;
                }
                (Some('/'), Some('*')) => {
                    self.scanner.bump();
                    self.scanner.bump();
                    while !self.scanner.is_eof() {
                        if self.scanner.peek() == Some('*') && self.scanner.peek_n(1) == Some('/') {
                            self.scanner.bump();
                            self.scanner.bump();
                            break;
                        }
                        self.scanner.bump();
                    }
                    progressed = true;
                }
                _ => {}
            }
            if !progressed {
                break;
            }
        }
    }
}

struct Scanner<'a> {
    source: &'a str,
    index: usize,
    line: usize,
    column: usize,
}

impl<'a> Scanner<'a> {
    fn new(source: &'a str) -> Self {
        Self {
            source,
            index: 0,
            line: 1,
            column: 1,
        }
    }

    fn new_at(source: &'a str, position: Position) -> Self {
        Self {
            source,
            index: position.offset,
            line: position.line,
            column: position.column,
        }
    }

    fn is_eof(&self) -> bool {
        self.index >= self.source.len()
    }

    fn peek(&self) -> Option<char> {
        self.source[self.index..].chars().next()
    }

    fn peek_n(&self, n: usize) -> Option<char> {
        self.source[self.index..].chars().nth(n)
    }

    fn position(&self) -> Position {
        Position {
            line: self.line,
            column: self.column,
            offset: self.index,
        }
    }

    fn bump(&mut self) -> Option<char> {
        let ch = self.peek()?;
        self.index += ch.len_utf8();
        if ch == '\n' {
            self.line += 1;
            self.column = 1;
        } else {
            self.column += 1;
        }
        Some(ch)
    }

    fn read_string(&mut self) {
        let delimiter = match self.peek() {
            Some(ch @ ('"' | '\'' | '`')) => ch,
            _ => return,
        };
        self.read_string_with_delimiter(delimiter);
    }

    fn read_string_with_delimiter(&mut self, delimiter: char) {
        self.bump();
        while let Some(ch) = self.peek() {
            self.bump();
            if ch == '\\' && delimiter != '`' {
                let _ = self.bump();
                continue;
            }
            if ch == delimiter {
                break;
            }
            if ch == '\n' && delimiter != '`' {
                break;
            }
        }
    }

    fn read_quoted(&mut self) -> Option<String> {
        if self.peek() != Some('"') {
            return None;
        }
        self.bump();
        let mut out = String::new();
        while let Some(ch) = self.peek() {
            self.bump();
            match ch {
                '"' => return Some(out),
                '\\' => {
                    if let Some(next) = self.peek() {
                        self.bump();
                        out.push(next);
                    }
                }
                _ => out.push(ch),
            }
        }
        Some(out)
    }
}

fn format_path(parent: &str, key: &str) -> String {
    if parent == "$" {
        if is_identifier(key) {
            format!("$.{key}")
        } else {
            format!("$.[\"{}\"]", escape_key(key))
        }
    } else if is_identifier(key) {
        format!("{parent}.{key}")
    } else {
        format!("{parent}.[\"{}\"]", escape_key(key))
    }
}

fn is_identifier(value: &str) -> bool {
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first == '_' || first.is_ascii_alphabetic() => {}
        _ => return false,
    }
    chars.all(|ch| ch == '_' || ch.is_ascii_alphanumeric())
}

fn escape_key(value: &str) -> String {
    use std::fmt::Write;

    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            '\u{08}' => escaped.push_str("\\b"),
            '\u{0c}' => escaped.push_str("\\f"),
            ch if ch < '\u{20}' => {
                write!(&mut escaped, "\\u{:04x}", u32::from(ch)).expect("write to a String");
            }
            ch => escaped.push(ch),
        }
    }
    escaped
}

/// Attach comments to the parser's native locations. Keep the original BOM,
/// preamble and line endings in the source coordinate system.
#[must_use]
pub fn extract_header_prose(
    document: &aeon_core::header_prose::Inspection,
) -> Vec<AnnotationRecord> {
    if document.error.is_some() {
        return Vec::new();
    }
    let source = &document.source;
    let mut bindables: Vec<_> = document
        .locations
        .iter()
        .map(|(path, loc)| Bindable {
            path: path.clone(),
            span: loc.binding,
            value_start: loc.literal.start,
            value_kind: if source.as_bytes().get(loc.literal.start.offset) == Some(&b'<') {
                BindableValueKind::Node
            } else {
                BindableValueKind::Other
            },
            kind: if path.contains(".@.") {
                BindableKind::Attribute
            } else {
                BindableKind::Binding
            },
            landmarks: vec![PlacementLandmark {
                part: AnnotationPlacementPart::Value,
                span: loc.literal,
            }],
        })
        .collect();
    if let Some(span) = document.wrapper_span {
        bindables.push(Bindable {
            path: AEON_HEADER_ROOT.into(),
            span,
            value_start: span.start,
            value_kind: BindableValueKind::Other,
            kind: BindableKind::Binding,
            landmarks: Vec::new(),
        });
    }
    bindables.sort_by_key(|b| b.span.start.offset);
    // Parser spans form a tree. As comments arrive in source order, only
    // enclosing spans, the nearest completed occurrence and the next start
    // can affect attachment. Advance each start once, including in a run of
    // comments before a large group of header fields.
    let mut pending = bindables.iter().peekable();
    let mut enclosing: Vec<&Bindable> = Vec::new();
    let mut previous: Option<&Bindable> = None;
    let mut candidates = Vec::new();
    let lexed = aeon_core::header_prose::tokenize(
        source,
        aeon_core::LexerOptions {
            include_comments: true,
            include_newlines: false,
        },
    );
    lexed
        .tokens
        .into_iter()
        .filter_map(|token| {
            let comment = token.comment?;
            let span = token.span;
            let line = comment.form == aeon_core::CommentForm::Line;
            let raw = &source[span.start.offset..span.end.offset];
            let marker = raw.chars().nth(if line { 2 } else { 1 })?;
            if !is_structured_marker(marker) {
                return None;
            }
            // The revised lexer already excludes the LF or CRLF terminator.
            // A preceding bare CR belongs to the comment.
            let mut closed = None;
            while enclosing
                .last()
                .is_some_and(|b| b.span.end.offset <= span.start.offset)
            {
                closed = enclosing.pop();
            }
            if let Some(binding) = closed {
                previous = Some(binding);
            }
            while pending
                .peek()
                .is_some_and(|b| b.span.start.offset < span.end.offset)
            {
                let binding = pending.next()?;
                if binding.span.end.offset <= span.start.offset {
                    if previous.is_none_or(|p| p.span.end.offset < binding.span.end.offset) {
                        previous = Some(binding);
                    }
                } else {
                    enclosing.push(binding);
                }
            }
            candidates.clear();
            candidates.extend(enclosing.iter().copied().cloned());
            candidates.extend(previous.cloned());
            candidates.extend(pending.peek().copied().cloned());
            let target = resolve_target(span, &candidates, false);
            let placement = resolve_placement(span, &target, &candidates);
            Some(AnnotationRecord {
                kind: annotation_kind(marker).into(),
                raw: raw.into(),
                form: if line { "line" } else { "block" }.into(),
                span,
                target,
                placement,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_structured_comments_returns_no_annotations() {
        let records = extract_annotations("a = 1\n// plain\nb = 2");
        assert!(records.is_empty());
    }

    #[test]
    fn extracts_forward_doc_comment() {
        let records = extract_annotations("//# docs\na = 1");
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].kind, "doc");
        assert!(matches!(records[0].target, AnnotationTarget::Path { ref path } if path == "$.a"));
    }

    #[test]
    fn binds_in_list_to_nearest_index() {
        let records = extract_annotations("a = [1, /? in-list ?/ 2]");
        assert_eq!(records.len(), 1);
        assert!(
            matches!(records[0].target, AnnotationTarget::Path { ref path } if path == "$.a[1]")
        );
    }

    #[test]
    fn binds_block_comment_between_equals_and_value_to_current_field() {
        let records = extract_annotations(
            "app:object = {\n  name:string = \"alignment playground\"\n  enabled:boolean = /# h #/ true\n  port:number = 8080\n}\n",
        );
        assert_eq!(records.len(), 1);
        assert_eq!(
            records[0].target,
            AnnotationTarget::Path {
                path: String::from("$.app.enabled")
            }
        );
        assert_eq!(
            records[0].placement,
            Some(AnnotationPlacement {
                after: Some(AnnotationPlacementPart::Equals),
                before: Some(AnnotationPlacementPart::Value),
            })
        );
    }

    #[test]
    fn reports_forward_and_trailing_annotation_placement() {
        let records = extract_annotations("//# docs\na = 1 //? required\n");
        assert_eq!(records.len(), 2);
        assert_eq!(
            records[0].placement,
            Some(AnnotationPlacement {
                after: None,
                before: Some(AnnotationPlacementPart::Key),
            })
        );
        assert_eq!(
            records[1].placement,
            Some(AnnotationPlacement {
                after: Some(AnnotationPlacementPart::Value),
                before: None,
            })
        );
    }

    #[test]
    fn reports_binding_head_gap_annotation_placement() {
        let records = extract_annotations(
            "aname/#A#/ :string = \"alignment playground\"\n\
             bname:/#B#/ string = \"alignment playground\"\n\
             cname: string /#C#/ = \"alignment playground\"\n\
             cnameCompact:string/#CC#/= \"alignment playground\"\n\
             dname: string = /#D#/ \"alignment playground\"\n",
        );
        assert_eq!(records.len(), 5);
        assert_eq!(
            records[0].target,
            AnnotationTarget::Path {
                path: String::from("$.aname")
            }
        );
        assert_eq!(
            records[0].placement,
            Some(AnnotationPlacement {
                after: Some(AnnotationPlacementPart::Key),
                before: Some(AnnotationPlacementPart::DatatypeColon),
            })
        );
        assert_eq!(
            records[1].placement,
            Some(AnnotationPlacement {
                after: Some(AnnotationPlacementPart::DatatypeColon),
                before: Some(AnnotationPlacementPart::Datatype),
            })
        );
        assert_eq!(
            records[2].placement,
            Some(AnnotationPlacement {
                after: Some(AnnotationPlacementPart::Datatype),
                before: Some(AnnotationPlacementPart::Equals),
            })
        );
        assert_eq!(
            records[3].placement,
            Some(AnnotationPlacement {
                after: Some(AnnotationPlacementPart::Datatype),
                before: Some(AnnotationPlacementPart::Equals),
            })
        );
        assert_eq!(
            records[4].placement,
            Some(AnnotationPlacement {
                after: Some(AnnotationPlacementPart::Equals),
                before: Some(AnnotationPlacementPart::Value),
            })
        );
    }

    #[test]
    fn binds_comments_on_named_nodes_and_following_bindings() {
        let records = extract_annotations(
            "//# root\n<page:node<string>(1, /? child ?/ 2)>\n//# later\nlater=3",
        );
        let paths: Vec<_> = records
            .iter()
            .map(|record| match &record.target {
                AnnotationTarget::Path { path } => path.as_str(),
                target => panic!("unbound annotation: {target:?}"),
            })
            .collect();
        assert_eq!(paths, ["$.page", "$.page[1]", "$.later"]);
    }

    #[test]
    fn literal_prefix_header_node_comment_keeps_its_decoded_target() {
        let records = extract_annotations(
            "aeon:header = {\n  //# ordinary\n  <extra>\n  //# literal\n  <\"aeon:extra\">\n}",
        );
        let paths: Vec<_> = records
            .iter()
            .map(|record| match &record.target {
                AnnotationTarget::Path { path } => path.as_str(),
                target => panic!("unbound annotation: {target:?}"),
            })
            .collect();
        assert_eq!(
            paths,
            [r#"$.<"aeon">.extra"#, r#"$.<"aeon">.["aeon:extra"]"#]
        );
    }

    #[test]
    fn binds_comments_inside_standalone_nodes_in_attributes() {
        let records = extract_annotations(
            r#"host@{<"line\nbreak"@{badge=/? badge ?/ 1}(1, /? child ?/ 2)>}=0"#,
        );
        let paths: Vec<_> = records
            .iter()
            .map(|record| match &record.target {
                AnnotationTarget::Path { path } => path.as_str(),
                target => panic!("unbound annotation: {target:?}"),
            })
            .collect();
        assert_eq!(
            paths,
            [
                r#"$.host.@.["line\nbreak"].@.badge"#,
                r#"$.host.@.["line\nbreak"][1]"#
            ]
        );
    }

    #[test]
    fn binds_comments_after_a_structured_scalar_inside_an_attribute_node() {
        for members in [
            "<glyph($.items[0], /? child ?/ 2)>",
            "flag=1, <glyph($.items[0], /? child ?/ 2)>",
            "<glyph($.items[0], /? child ?/ 2)>, flag=1",
        ] {
            let source = format!("host@{{group@{{{members}}}=1}}=0");
            let records = extract_annotations(&source);
            assert_eq!(
                records[0].target,
                AnnotationTarget::Path {
                    path: "$.host.@.group.@.glyph[1]".to_owned(),
                },
                "{source}"
            );
        }
    }

    #[test]
    fn keeps_hints_after_the_assignment_on_the_enclosing_attribute() {
        for members in [
            "flag=1, <glyph(2)>",
            "<glyph(2)>, flag=1",
            "flag=1",
            r#"<"glyph=a">"#,
            r#"<"glyph:a">"#,
        ] {
            let source = format!("host@{{group@{{{members}}}=/? group ?/ 1}}=0");
            let records = extract_annotations(&source);
            assert_eq!(
                records[0].target,
                AnnotationTarget::Path {
                    path: "$.host.@.group".to_owned()
                },
                "{source}"
            );
            assert_eq!(
                records[0].placement,
                Some(AnnotationPlacement {
                    after: Some(AnnotationPlacementPart::AttributeEquals),
                    before: Some(AnnotationPlacementPart::AttributeValue),
                }),
                "{source}"
            );
        }
    }

    #[test]
    fn binds_node_internal_comments_to_descendant_paths() {
        let records = extract_annotations(
            "/# #/title/# #/:/# #/string/# #/=/# #/ \"AEON Design Board\"/# #/\n\
             activePage/# #/:/# #/string /# #/= /# #/\"design-board\"/# #/\n\
             /# #/\n\
             page/# #/:/# #/node/# #/ =/# #/ <page(/# #/\n\
               /# #/<section/# #/ @{/# #/type/# #/:/# #/string /# #/= /# #/\"feature\", /# #/level/# #/:/# #/string /# #/=/# #/ \"1\"/# #/} (\n\
                 <kicker/# #/(\"Design Board\")>/# #/\n\
                 <title(\"Keep the recurring blocks visible in one place.\"/# #/)>/# #/\n\
               )>/# #/\n\
             )/# #/>",
        );
        assert_eq!(records.len(), 36);
        assert_eq!(
            records[12].target,
            AnnotationTarget::Path {
                path: String::from("$.page")
            }
        );
        assert_eq!(
            records[12].placement,
            Some(AnnotationPlacement {
                after: Some(AnnotationPlacementPart::Key),
                before: Some(AnnotationPlacementPart::DatatypeColon),
            })
        );
        assert_eq!(
            records[18].target,
            AnnotationTarget::Path {
                path: String::from("$.page[0]")
            }
        );
        assert_eq!(
            records[18].placement,
            Some(AnnotationPlacement {
                after: Some(AnnotationPlacementPart::NodeTag),
                before: Some(AnnotationPlacementPart::NodeDatatypeColon),
            })
        );
        assert_eq!(
            records[30].target,
            AnnotationTarget::Path {
                path: String::from("$.page[0][0]")
            }
        );
        assert_eq!(
            records[32].target,
            AnnotationTarget::Path {
                path: String::from("$.page[0][1][0]")
            }
        );
        assert_eq!(
            records[34].target,
            AnnotationTarget::Path {
                path: String::from("$.page[0]")
            }
        );
        assert_eq!(
            records[34].placement,
            Some(AnnotationPlacement {
                after: Some(AnnotationPlacementPart::NodeClose),
                before: None,
            })
        );
    }

    #[test]
    fn captures_direct_annotation_kinds() {
        let records =
            extract_annotations("//{ structure\n/[ profile ]/\n/( instructions )/\na = 1");
        assert_eq!(records.len(), 3);
        assert_eq!(records[0].kind, "structure");
        assert_eq!(records[1].kind, "profile");
        assert_eq!(records[2].kind, "instructions");
        assert!(records.iter().all(
            |record| matches!(record.target, AnnotationTarget::Path { ref path } if path == "$.a")
        ));
    }

    #[test]
    fn anonymous_attributed_children_do_not_hang_annotation_extraction() {
        let records = extract_annotations("width:list = [@{unit:string = \"cm\"} = 3]\n");
        assert!(records.is_empty());
    }

    #[test]
    fn malformed_object_attribute_blocks_do_not_hang_annotation_extraction() {
        let records = extract_annotations("x = { @{meta=1} k = 2 }\n");
        assert!(records.is_empty());
    }

    #[test]
    fn header_and_empty_container_comments_bind_deterministically() {
        let source = "//!/bin/aeon --profile=ts.object.v1\n\n/# Comment Stress (r5 target forms) #/\naeon:header = {\n  version = \"2.1\"\n  mode = \"transport\"\n  profile = \"ts.object.v1\"\n}\n\nemptyList:list<int32> = [ /# container fallback #/ ]\n";
        let records = extract_annotations(source);
        assert_eq!(
            records[0].target,
            AnnotationTarget::Path {
                path: String::from("$.<\"aeon\">.version")
            }
        );
        assert!(matches!(
            records[1].target,
            AnnotationTarget::Path { ref path } if path == "$.emptyList"
        ));
    }

    #[test]
    fn structured_header_key_trivia_targets_header_fields() {
        let records = extract_annotations(
            "aeon/#ns#/\n:/#field#/\nheader/#eq#/ = {\n  version = \"2.1\"\n}\n",
        );
        assert_eq!(records.len(), 3);
        assert!(records.iter().all(
            |record| matches!(record.target, AnnotationTarget::Path { ref path } if path == "$.<\"aeon\">.version")
        ));
    }

    #[test]
    fn tokenized_structured_header_trivia_targets_typed_header_fields() {
        let records = extract_annotations(
            "aeon\n:\nheader /# gap #/= {\n  mode:\nstring = \"strict\"\n  encoding:string = \"utf-8\"\n}\napp:string = \"ok\"",
        );
        assert_eq!(records.len(), 1);
        assert!(matches!(
            records[0].target,
            AnnotationTarget::Path { ref path } if path == "$.<\"aeon\">.mode"
        ));
    }

    #[test]
    fn header_annotations_follow_the_authored_binding_position() {
        let source = "aeon:envelope = 1 //@header\naeon:poem:string = \"title\" //@typed\nfirst = 1\naeon:string = \"body\" //@body";
        let paths: Vec<_> = extract_annotations(source)
            .into_iter()
            .map(|record| record.target)
            .collect();
        let expected = [r#"$.<"aeon">.envelope"#, r#"$.<"aeon">.poem"#, "$.aeon"];
        assert_eq!(
            paths,
            expected.map(|path| AnnotationTarget::Path {
                path: String::from(path)
            })
        );
    }
}

#[cfg(test)]
mod revised_annotation_tests {
    use super::*;

    #[test]
    fn raw_line_terminators_and_attachment_survive_indexing() {
        for (ending, expected) in [("\r\n", "//@ a"), ("\r\r\n", "//@ a\r"), ("\r", "//@ a\r")] {
            let source = format!("x=3 //@ a{ending}");
            let doc = aeon_core::header_prose::inspect(&source, Default::default());
            let entries = extract_header_prose(&doc);
            assert_eq!(entries[0].raw, expected);
            assert_eq!(entries[0].span.end.offset, 4 + expected.len());
        }
        for n in [8, 32] {
            let source = "//# lead\n".repeat(n)
                + &(0..n).map(|i| format!(":k{i}=1\n")).collect::<String>()
                + "x={a=1 //@ prev\n//# next\nb=2} //@ outside";
            let doc = aeon_core::header_prose::inspect(&source, Default::default());
            let entries = extract_header_prose(&doc);
            assert_eq!(entries.len(), n + 3);
            for row in &entries[..n] {
                assert_eq!(
                    row.target,
                    AnnotationTarget::Path {
                        path: r#"$.<"aeon">.k0"#.into()
                    }
                );
            }
            for (row, path) in entries[n..].iter().zip(["$.x.a", "$.x.b", "$.x"]) {
                assert_eq!(row.target, AnnotationTarget::Path { path: path.into() });
            }
        }
    }
}
