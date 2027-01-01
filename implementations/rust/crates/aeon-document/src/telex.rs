use std::collections::HashSet;

use aeon_core::TelexEdition;
use aes_telex::{TelexLimits, TelexSyntaxError, ValidationResult};

use super::{
    AeonDocument, COMPLETE_AES_PROFILE, CapabilityState, DocumentBuilder, DocumentError,
    DocumentInput, Error, GraphEvent, NodeLineage, SansaSelector, TelexRecord, fmt,
    parse_event_address,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TelexGraphError {
    Syntax(TelexSyntaxError),
    UnsupportedProfile(String),
    HeaderEventOrder { expected: usize, found: usize },
    Validation(ValidationResult),
    Graph(DocumentError),
}

impl fmt::Display for TelexGraphError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Syntax(error) => error.fmt(formatter),
            Self::UnsupportedProfile(profile) => {
                write!(
                    formatter,
                    "expected AES profile {COMPLETE_AES_PROFILE}, found {profile}"
                )
            }
            Self::Validation(result) => write!(
                formatter,
                "complete AES validation failed with {} diagnostic(s)",
                result.diagnostics.len()
            ),
            Self::HeaderEventOrder { expected, found } => write!(
                formatter,
                "AEON header events must follow preorder: expected record {expected}, found record {found}"
            ),
            Self::Graph(error) => error.fmt(formatter),
        }
    }
}

impl Error for TelexGraphError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Syntax(error) => Some(error),
            Self::Graph(error) => Some(error),
            Self::UnsupportedProfile(_) | Self::HeaderEventOrder { .. } | Self::Validation(_) => {
                None
            }
        }
    }
}

impl AeonDocument {
    /// Load the known AES structure of a complete Telex stream. Fields outside
    /// the core contract are retained in the transport sidecar and limit the
    /// semantic fidelity claim. The codec and core AES validation use `limits`.
    pub fn from_telex_str(source: &str, limits: &TelexLimits) -> Result<Self, TelexGraphError> {
        Self::from_telex_str_with_edition(source, limits, TelexEdition::Revised)
    }

    /// Load a complete graph using exactly one selected wire edition.
    pub fn from_telex_str_with_edition(
        source: &str,
        limits: &TelexLimits,
        edition: TelexEdition,
    ) -> Result<Self, TelexGraphError> {
        let parsed = edition
            .parse(source, limits)
            .map_err(TelexGraphError::Syntax)?;
        if parsed.profile != COMPLETE_AES_PROFILE {
            return Err(TelexGraphError::UnsupportedProfile(parsed.profile));
        }

        let mut extensions = false;
        let mut unknown = false;
        let mut opaque = HashSet::new();
        for record in &parsed.records {
            for (name, _) in record.fields() {
                match name.as_str() {
                    "header" | "path" | "kind" | "tag" | "datatype" | "identity" | "value"
                    | "origin" | "span" => continue,
                    // The Telex parser has already validated identifier grammar.
                    name if name
                        .strip_prefix("x.")
                        .is_some_and(|suffix| suffix.contains('.')) =>
                    {
                        extensions = true;
                    }
                    _ => unknown = true,
                }
                opaque.insert(name.as_str());
            }
        }
        // Admit these names for structural validation. Their meanings remain
        // opaque, and their presence limits the semantic fidelity claim.
        let opaque_names = opaque.into_iter().collect::<Vec<_>>();
        let validation = edition.validate(
            &parsed.records,
            &parsed.profile,
            parsed.projection.as_deref(),
            &opaque_names,
            limits,
        );
        if !validation.valid {
            return Err(TelexGraphError::Validation(validation));
        }

        // Generic complete streams can deliver a parent after its children.
        // Put parents first for graph construction and keep the original
        // record ordinal for lineage. Position order belongs to the graph;
        // member siblings retain their stream order.
        let mut insertion_order = Vec::with_capacity(parsed.records.len());
        for (ordinal, record) in parsed.records.iter().enumerate() {
            let address = record
                .get("path")
                .or_else(|| record.get("header"))
                .expect("validated complete AES address");
            let path = parse_event_address(address).map_err(TelexGraphError::Graph)?;
            let position = match path.selectors.last() {
                Some(SansaSelector::Position { index }) => *index,
                _ => 0,
            };
            insertion_order.push((path.selectors.len(), position, ordinal));
        }
        insertion_order.sort_unstable();
        let mut builder = DocumentBuilder::new();
        for (_, _, ordinal) in insertion_order {
            let record = &parsed.records[ordinal];
            let event = GraphEvent::from(record)
                .with_address()
                .map_err(TelexGraphError::Graph)?;
            builder
                .push_addressed(ordinal, event, true)
                .map_err(TelexGraphError::Graph)?;
        }
        let mut document = builder.finish(&[], DocumentInput::CompleteTelex);
        document.validate_header_order()?;
        document.telex = Some(parsed.into());
        let capabilities = &mut document.capabilities;
        capabilities.source_bytes = CapabilityState::NotSupplied;
        capabilities.authored_lexemes = CapabilityState::NotSupplied;
        capabilities.portable_extensions = retained_fields(extensions);
        capabilities.unknown_telex_fields = retained_fields(unknown);
        capabilities.semantic_projection = if extensions || unknown {
            CapabilityState::Partial
        } else {
            CapabilityState::Complete
        };
        Ok(document)
    }

    fn validate_header_order(&self) -> Result<(), TelexGraphError> {
        let mut pending = vec![self.header_root()];
        let mut expected = 0;
        while let Some(id) = pending.pop() {
            let node = &self.nodes[id.0];
            if let NodeLineage::PortableEvent { ordinal, .. } = node.lineage() {
                if *ordinal != expected {
                    return Err(TelexGraphError::HeaderEventOrder {
                        expected,
                        found: *ordinal,
                    });
                }
                expected += 1;
            }
            pending.extend(node.children().iter().rev().copied());
            pending.extend(node.attribute_space());
        }
        Ok(())
    }
}

fn retained_fields(present: bool) -> CapabilityState {
    if present {
        CapabilityState::Complete
    } else {
        CapabilityState::NotSupplied
    }
}

impl From<&TelexRecord> for GraphEvent {
    fn from(record: &TelexRecord) -> Self {
        let field = |name| record.get(name).map(str::to_owned);
        let datatype = record.datatype();
        Self {
            path: field("path"),
            header: field("header"),
            kind: field("kind").expect("validated complete AES record has a kind"),
            tag: field("tag"),
            identity: field("identity"),
            datatype: field("datatype"),
            generics: datatype.map_or_else(Vec::new, |value| value.generics.clone()),
            clarifiers: datatype.map_or_else(Vec::new, |value| value.clarifiers.clone()),
            value: field("value"),
            origin: field("origin"),
            span: field("span"),
        }
    }
}

#[cfg(test)]
mod tests {
    use aes_telex::v2::{Nodes, canonicalize_telex};

    use super::*;

    #[test]
    fn keeps_ordered_opaque_fields_and_records_without_fabricating_provenance() {
        let wire = concat!(
            "telex.aes=2\n",
            "\nfuture=opaque\\nvalue\npath=$.z\nvalue=2\nx.example.note=\nkind=NumberLiteral\n",
            "\npath=$.a\nkind=StringLiteral\nvalue=other\n",
        );
        let limits = TelexLimits::default();
        let document = AeonDocument::from_telex_str(wire, &limits).expect("load graph");
        let payload = document.payload();
        let children = payload.children().map(|view| view.id()).collect::<Vec<_>>();
        let z = payload.member("z").expect("z").id();
        let a = payload.member("a").expect("a").id();
        assert_eq!(children, [z, a]);
        assert!(document.telex_record(payload.id()).is_none());
        let transport = document.telex().expect("Telex sidecar");
        let record = document.telex_record(z).expect("record for z");
        assert_eq!(record, &transport.records[0]);
        assert_eq!(document.telex_record(a), transport.records.get(1));
        assert_eq!(
            record
                .fields()
                .iter()
                .map(|(name, value)| (name.as_str(), value.as_str()))
                .collect::<Vec<_>>(),
            [
                ("future", "opaque\nvalue"),
                ("path", "$.z"),
                ("value", "2"),
                ("x.example.note", ""),
                ("kind", "NumberLiteral"),
            ],
        );
        let replay = aes_telex::v2::write_telex_with_fields(
            &transport.into(),
            Nodes::Tagged,
            &["future", "x.example.note"],
            &limits,
        )
        .expect("replay sidecar");
        assert_eq!(
            replay,
            canonicalize_telex(wire, Nodes::Tagged, &["future", "x.example.note"], &limits)
                .expect("canonical wire")
        );
        assert!(document.source_bytes().is_empty());
        let capabilities = document.capabilities();
        assert_eq!(capabilities.source_bytes, CapabilityState::NotSupplied);
        assert_eq!(capabilities.authored_lexemes, CapabilityState::NotSupplied);
        assert_eq!(capabilities.origin, CapabilityState::NotSupplied);
        assert_eq!(capabilities.span, CapabilityState::NotSupplied);
        assert_eq!(capabilities.unknown_telex_fields, CapabilityState::Complete);
        assert_eq!(capabilities.portable_extensions, CapabilityState::Complete);
        assert_eq!(capabilities.event_order, CapabilityState::Complete);
        assert_eq!(capabilities.semantic_projection, CapabilityState::Partial);
    }

    #[test]
    fn still_rejects_invalid_complete_core_and_unsupported_streams() {
        let limits = TelexLimits::default();
        let partial = "telex.aes=2\nprofile=aes.partial.v1\n";
        assert!(matches!(
            AeonDocument::from_telex_str(partial, &limits),
            Err(TelexGraphError::UnsupportedProfile(_))
        ));
        for records in [
            "path=$.a.b\nkind=StringLiteral\nvalue=x\nfuture=1",
            "path=$.a\nkind=BooleanLiteral\nvalue=invalid\nfuture=1",
            "path=$.a\nkind=ObjectNode\n\npath=$.a\nkind=ObjectNode",
            "header=$.a\nkind=ObjectNode",
        ] {
            let wire = format!("telex.aes=2\n\n{records}\n");
            assert!(
                matches!(
                    AeonDocument::from_telex_str(&wire, &limits),
                    Err(TelexGraphError::Validation(_))
                ),
                "{wire}"
            );
        }
        let limited = TelexLimits {
            max_events: 0,
            ..limits
        };
        let wire = "telex.aes=2\n\npath=$.a\nkind=ObjectNode\n";
        assert!(matches!(
            AeonDocument::from_telex_str(wire, &limited),
            Err(TelexGraphError::Syntax(error)) if error.counter == Some("max_events")
        ));
    }

    #[test]
    fn canonical_escaped_members_parent_ordinary_and_attribute_children() {
        for (wire_key, key) in [
            (r#"\\b"#, "\u{8}"),
            (r#"\\f"#, "\u{c}"),
            (r#"\\u001f"#, "\u{1f}"),
            (r#"\\n"#, "\n"),
        ] {
            let wire = format!(
                "telex.aes=2\n\npath=$.[\"{wire_key}\"]\nkind=ObjectNode\n\npath=$.[\"{wire_key}\"].child\nkind=ObjectNode\n\npath=$.[\"{wire_key}\"].@.note\nkind=StringLiteral\nvalue=yes\n"
            );
            let graph = AeonDocument::from_telex_str(&wire, &TelexLimits::default())
                .expect("canonical escaped parent");
            let parent = graph.payload().member(key).expect("parent");
            assert!(parent.member("child").is_some());
            assert!(
                parent
                    .attribute_space()
                    .expect("attributes")
                    .member("note")
                    .is_some()
            );
        }
    }

    #[test]
    fn unordered_body_keeps_lineage_and_explicit_positions() {
        let wire = concat!(
            "telex.aes=2\n",
            "\npath=$.owner.items[2]\nkind=StringLiteral\nvalue=second supplied position\n",
            "\npath=$.owner.other\nkind=ObjectNode\n",
            "\npath=$.owner.items[0]\nkind=ObjectNode\n",
            "\npath=$.owner.items\nkind=ListNode\n",
            "\npath=$.owner\nkind=ObjectNode\n",
        );
        let graph = AeonDocument::from_telex_str(wire, &TelexLimits::default())
            .expect("complete streams may supply body children first");
        let owner = graph.payload().member("owner").expect("owner");
        assert_eq!(
            owner
                .children()
                .filter_map(|child| child.node().binding_name())
                .collect::<Vec<_>>(),
            ["other", "items"]
        );
        let items = owner.member("items").expect("items");
        assert_eq!(
            items
                .children()
                .filter_map(|child| child.node().position())
                .collect::<Vec<_>>(),
            [0, 2]
        );
        assert!(items.position(1).is_none());
        let late_position = items.position(2).expect("explicit sparse position");
        assert_eq!(
            graph.telex_record(late_position.id()),
            graph.telex().expect("sidecar").records.first()
        );
    }

    #[test]
    fn document_projection_checks_header_subtree_order() {
        let prefix = "telex.aes=2\nprojection=aeon.document.v1\n";
        let a = "\nheader=$.a\nkind=ObjectNode\n";
        let child = "\nheader=$.a.leaf\nkind=ObjectNode\n";
        let b = "\nheader=$.b\nkind=ObjectNode\n";
        let limits = TelexLimits::default();
        assert!(AeonDocument::from_telex_str(&format!("{prefix}{a}{child}{b}"), &limits).is_ok());
        assert!(matches!(
            AeonDocument::from_telex_str(&format!("{prefix}{a}{b}{child}"), &limits),
            Err(TelexGraphError::Validation(result)) if result.diagnostics[0].code == "AES_HEADER_ORDER"
        ));
    }
}
