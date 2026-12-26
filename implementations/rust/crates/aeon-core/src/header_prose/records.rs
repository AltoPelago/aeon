//! Encoding-neutral document records. The optional descriptor is atomic.
use super::{PortableAesEvent, normalize_prose, validate_prose};
use crate::{
    Diagnostic, SansaRoot, SansaSelector, SourcePlane, parse_sansa_address, render_member_segment,
};
use aes_telex::{
    DatatypeDescriptor, TelexLimits, format_datatype_descriptor, parse_datatype_descriptor,
};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Record {
    pub plane: SourcePlane,
    pub address: String,
    pub kind: String,
    pub tag: Option<String>,
    pub identity: Option<String>,
    pub descriptor: Option<DatatypeDescriptor>,
    pub value: Option<String>,
}
impl Record {
    pub fn from_projection(plane: SourcePlane, event: PortableAesEvent) -> Self {
        Self {
            plane,
            address: event.path,
            kind: event.kind.into(),
            tag: event.tag,
            identity: event.identity,
            descriptor: event.datatype.map(|datatype| DatatypeDescriptor {
                datatype,
                generics: event.generics,
                clarifiers: event.clarifiers,
            }),
            value: event.value,
        }
    }
    #[must_use]
    pub fn prose(address: &str, decoded: &str) -> Self {
        Self {
            plane: SourcePlane::Body,
            address: address.into(),
            kind: "ProseLiteral".into(),
            value: Some(normalize_prose(decoded)),
            identity: None,
            tag: None,
            descriptor: None,
        }
    }
    pub fn convert_prose(&self) -> Result<Self, Diagnostic> {
        if self.kind != "StringLiteral" || self.descriptor.is_some() {
            return Err(self.error("AES_INVALID_VALUE"));
        }
        let value = self
            .value
            .as_deref()
            .ok_or_else(|| self.error("AES_MISSING_VALUE"))?;
        Ok(Self {
            kind: "ProseLiteral".into(),
            value: Some(normalize_prose(value)),
            ..self.clone()
        })
    }
    fn error(&self, code: &str) -> Diagnostic {
        Diagnostic::new(code, format!("Invalid portable event at {}", self.address))
            .at_path(&self.address)
    }
}

fn ancestry(path: &str) -> Option<(String, SansaSelector)> {
    let address = parse_sansa_address(path).ok()?;
    if address.root != SansaRoot::Absolute
        || !matches!(
            address.selectors.first(),
            Some(SansaSelector::Member { .. })
        )
    {
        return None;
    }
    let mut canonical = String::from("$");
    let mut parent = String::new();
    let mut last = None;
    for step in address.selectors {
        if !matches!(last, Some(SansaSelector::AttributeSpace)) {
            parent.clone_from(&canonical);
        }
        match &step {
            SansaSelector::Member { name, .. } => canonical.push_str(&render_member_segment(name)),
            SansaSelector::Position { index } => canonical.push_str(&format!("[{index}]")),
            SansaSelector::AttributeSpace => canonical.push_str(".@"),
            _ => return None,
        }
        last = Some(step);
    }
    if canonical != path || matches!(last, Some(SansaSelector::AttributeSpace)) {
        return None;
    }
    Some((parent, last?))
}

/// Validate portable values and plane ancestry, without applying AEON
/// declarations or header field constraints. Partiality is body-only.
pub fn validate_records(records: &[Record], partial_body: bool) -> Result<(), Diagnostic> {
    // Completeness is a property of the full plane. Forward references are
    // meaningful AES even when they are not reconstructible as AEON.
    let index = records
        .iter()
        .map(|r| ((r.plane, r.address.as_str()), r.kind.as_str()))
        .collect::<HashMap<_, _>>();
    let mut seen = HashSet::new();
    let mut identities = HashSet::new();
    let mut body = false;
    for record in records {
        let header = record.plane == SourcePlane::Header;
        let complete = header || !partial_body;
        let Some((parent, step)) = ancestry(&record.address) else {
            return Err(Diagnostic::new(
                if header {
                    "AES_INVALID_HEADER_PATH"
                } else {
                    "AES_INVALID_PATH"
                },
                "Invalid event address",
            ));
        };
        if header && body {
            return Err(record.error("AES_HEADER_ORDER"));
        }
        body = !header;
        match record.kind.as_str() {
            "ListNode" | "TupleLiteral" | "ObjectNode" | "NodeLiteral" => {
                if record.value.is_some() {
                    return Err(record.error("AES_UNEXPECTED_VALUE"));
                }
            }
            "ProseLiteral" => {
                let text = record
                    .value
                    .as_deref()
                    .ok_or_else(|| record.error("AES_MISSING_VALUE"))?;
                validate_prose(text).map_err(|d| d.at_path(&record.address))?;
            }
            "CloneReference" | "PointerReference" => {
                let target = record
                    .value
                    .as_deref()
                    .ok_or_else(|| record.error("AES_MISSING_VALUE"))?;
                if ancestry(target).is_none() {
                    return Err(record.error("AES_INVALID_REFERENCE"));
                }
                if !partial_body && !index.contains_key(&(SourcePlane::Body, target)) {
                    return Err(record.error("AES_MISSING_REFERENCE_TARGET"));
                }
            }
            "StringLiteral"
            | "NumberLiteral"
            | "SymbolicLiteral"
            | "SeparatorLiteral"
            | "InfinityLiteral"
            | "NaNLiteral"
            | "NullLiteral"
            | "BooleanLiteral"
            | "ToggleLiteral"
            | "HexLiteral"
            | "RadixLiteral"
            | "EncodingLiteral"
            | "SansaAddressLiteral"
            | "DateLiteral"
            | "TimeLiteral"
            | "DateTimeLiteral"
            | "WTCDateTimeLiteral" => {
                if record.value.is_none() {
                    return Err(record.error("AES_MISSING_VALUE"));
                }
            }
            _ => return Err(record.error("AES_UNKNOWN_KIND")),
        }
        if (record.kind == "NodeLiteral") != record.tag.is_some() {
            return Err(record.error("AES_INVALID_VALUE"));
        }
        if let Some(descriptor) = &record.descriptor {
            if descriptor.datatype.is_empty() {
                return Err(record.error("AES_EMPTY_FIELD"));
            }
            if parse_datatype_descriptor(
                &format_datatype_descriptor(descriptor),
                &TelexLimits::default(),
            )
            .as_ref()
            .ok()
                != Some(descriptor)
            {
                return Err(record.error("AES_INVALID_DATATYPE"));
            }
        }
        if let Some(id) = &record.identity {
            if id.is_empty() {
                return Err(record.error("AES_EMPTY_FIELD"));
            }
            if complete && !identities.insert(id) {
                return Err(record.error("AES_DUPLICATE_IDENTITY"));
            }
        }
        if complete && parent != "$" {
            match index.get(&(record.plane, parent.as_str())) {
                None if complete => return Err(record.error("AES_MISSING_PARENT")),
                Some(kind) if !record.address[parent.len()..].starts_with(".@.") => {
                    let valid = match step {
                        SansaSelector::Member { .. } => *kind == "ObjectNode",
                        _ => matches!(*kind, "ListNode" | "TupleLiteral" | "NodeLiteral"),
                    };
                    if !valid {
                        return Err(record.error("AES_INCOMPATIBLE_PARENT"));
                    }
                }
                _ => {}
            }
        }
        if complete && !seen.insert((record.plane, record.address.as_str())) {
            return Err(record.error("AES_DUPLICATE_PATH"));
        }
    }
    Ok(())
}
