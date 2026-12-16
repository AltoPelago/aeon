use aes_telex::{
    TelexLimits, TelexSyntaxError, ValidationResult, parse_telex_with_limits,
    validate_telex_records_with_projection_and_limits,
};

use super::{
    AeonDocument, COMPLETE_AES_PROFILE, CapabilityState, DocumentBuilder, DocumentError,
    DocumentInput, Error, GraphEvent, TelexRecord, fmt,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TelexGraphError {
    Syntax(TelexSyntaxError),
    UnsupportedProfile(String),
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
            Self::Graph(error) => error.fmt(formatter),
        }
    }
}

impl Error for TelexGraphError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Syntax(error) => Some(error),
            Self::Graph(error) => Some(error),
            Self::UnsupportedProfile(_) | Self::Validation(_) => None,
        }
    }
}

impl AeonDocument {
    /// Load the known AES structure of a complete Telex stream. Fields outside
    /// the core contract are retained in the transport sidecar and limit the
    /// semantic fidelity claim. The codec and core AES validation use `limits`.
    pub fn from_telex_str(source: &str, limits: &TelexLimits) -> Result<Self, TelexGraphError> {
        let parsed = parse_telex_with_limits(source, limits).map_err(TelexGraphError::Syntax)?;
        if parsed.profile != COMPLETE_AES_PROFILE {
            return Err(TelexGraphError::UnsupportedProfile(parsed.profile));
        }

        let mut validation = validate_telex_records_with_projection_and_limits(
            &parsed.records,
            &parsed.profile,
            parsed.projection.as_deref(),
            &[],
            limits,
        );
        let mut extensions = false;
        let mut unknown = false;
        validation.diagnostics.retain(|diagnostic| {
            if diagnostic.code != "AES_UNKNOWN_FIELD" {
                return true;
            }
            // The Telex parser has already validated the identifier grammar.
            // AES extension identifiers have an x prefix, owner, and name.
            if diagnostic
                .field
                .as_deref()
                .and_then(|field| field.strip_prefix("x."))
                .is_some_and(|suffix| suffix.contains('.'))
            {
                extensions = true;
            } else {
                unknown = true;
            }
            false
        });
        if !validation.diagnostics.is_empty() {
            return Err(TelexGraphError::Validation(validation));
        }

        let mut builder = DocumentBuilder::new();
        for (ordinal, record) in parsed.records.iter().enumerate() {
            builder
                .push_event(ordinal, GraphEvent::from(record))
                .map_err(TelexGraphError::Graph)?;
        }
        let mut document = builder.finish(&[], DocumentInput::CompleteTelex);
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
    use aes_telex::canonicalize_telex;

    use super::*;

    #[test]
    fn keeps_ordered_opaque_fields_and_records_without_fabricating_provenance() {
        let wire = concat!(
            "telex.aes=1\n",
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
        let replay = aes_telex::encode_telex_with_projection_and_limits(
            &transport.records,
            transport
                .profile_explicit
                .then_some(transport.profile.as_str()),
            transport.projection.as_deref(),
            &limits,
        )
        .expect("replay sidecar");
        assert_eq!(replay, canonicalize_telex(wire).expect("canonical wire"));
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
        let partial = "telex.aes=1\nprofile=aes.partial.v1\n";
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
            let wire = format!("telex.aes=1\n\n{records}\n");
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
        let wire = "telex.aes=1\n\npath=$.a\nkind=ObjectNode\n";
        assert!(matches!(
            AeonDocument::from_telex_str(wire, &limited),
            Err(TelexGraphError::Syntax(error)) if error.counter == Some("max_events")
        ));
    }
}
