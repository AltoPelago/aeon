//! Encoding-neutral document records. The optional descriptor is atomic.
use super::{PortableAesEvent, normalize_prose, validate_prose};
use crate::{Diagnostic, SansaSelector, SourcePlane, sansa::data_path_tail as ancestry};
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
    /// Parent address and final selector, with attribute-space traversal
    /// included in the selector suffix of the original address.
    #[must_use]
    pub fn address_tail(&self) -> Option<(&str, SansaSelector)> {
        ancestry(&self.address)
    }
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

// Validate exact spellings without converting through floating point.
fn canonical_number(value: &str) -> bool {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let unsigned = value.strip_prefix('-').unwrap_or(value);
    let mantissa = if let Some((m, e)) = unsigned.split_once('e') {
        if !digits(e.strip_prefix('-').unwrap_or(e)) {
            return false;
        }
        m
    } else {
        unsigned
    };
    if mantissa.starts_with('0') && mantissa.as_bytes().get(1).is_some_and(u8::is_ascii_digit) {
        return false;
    }
    let valid = mantissa.split_once('.').map_or_else(
        || digits(mantissa),
        |(integer, fraction)| digits(integer) && digits(fraction),
    );
    valid && crate::normalize_number_literal(value) == value
}

fn valid_scalar(kind: &str, text: &str) -> bool {
    match kind {
        "NumberLiteral" => canonical_number(text),
        "SymbolicLiteral" => !text.is_empty(),
        "InfinityLiteral" => matches!(text, "Infinity" | "-Infinity"),
        "NaNLiteral" => matches!(text, "NaN" | "-NaN"),
        "BooleanLiteral" => matches!(text, "true" | "false"),
        "ToggleLiteral" => matches!(text, "yes" | "no" | "on" | "off"),
        "HexLiteral" => {
            !text.is_empty()
                && text
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        }
        "WTCDateTimeLiteral" => text
            .rsplit_once('&')
            .is_none_or(|(_, zone)| !zone.eq_ignore_ascii_case("local") || zone == "local"),
        _ => true,
    }
}

/// Validate portable values and plane ancestry, without applying AEON
/// declarations or header field constraints. Partiality is body-only.
pub fn validate_records(records: &[Record], partial_body: bool) -> Result<(), Diagnostic> {
    validate_records_with_limits(records, partial_body, &TelexLimits::default())
}

pub(super) fn validate_records_with_limits(
    records: &[Record],
    partial_body: bool,
    limits: &TelexLimits,
) -> Result<(), Diagnostic> {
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
        let Some((parent, step)) = record.address_tail() else {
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
                let text = record
                    .value
                    .as_deref()
                    .ok_or_else(|| record.error("AES_MISSING_VALUE"))?;
                if !valid_scalar(&record.kind, text) {
                    return Err(record.error("AES_INVALID_VALUE"));
                }
            }
            _ => return Err(record.error("AES_UNKNOWN_KIND")),
        }
        if record.kind == "NodeLiteral" {
            let tag = record
                .tag
                .as_deref()
                .ok_or_else(|| record.error("AES_INVALID_TAG"))?;
            if let SansaSelector::Member { name, .. } = &step
                && name != tag
            {
                return Err(record.error("AES_INVALID_TAG"));
            }
        } else if record.tag.is_some() {
            return Err(record.error("AES_UNEXPECTED_TAG"));
        }
        if let Some(descriptor) = &record.descriptor {
            if descriptor.datatype.is_empty() {
                return Err(record.error("AES_EMPTY_FIELD"));
            }
            if parse_datatype_descriptor(&format_datatype_descriptor(descriptor), limits)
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
            match index.get(&(record.plane, parent)) {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn structural_paths_borrow_the_parent_boundary() {
        for path in [
            "$",
            "$[1]",
            "$.@.x",
            "$.x.@",
            "$.x.@[1]",
            "$.x.@.@.z",
            "$.x:f(g(1))",
            "$.x.*",
            "$.x[1..2]",
            "$.x[01]",
        ] {
            assert!(ancestry(path).is_none(), "{path}");
        }
        assert_eq!(
            ancestry(r#"$.x.@.["a:b"]"#).expect("quoted attribute").0,
            "$.x"
        );
        for width in [32, 128] {
            let path = String::from("$") + &".a".repeat(width);
            let parent = ancestry(&path).expect("valid path").0;
            assert_eq!(parent.len(), path.len() - 2);
            assert_eq!(parent.as_ptr(), path.as_ptr());
        }
    }

    #[test]
    fn intrinsic_values_are_checked_in_both_planes() {
        for plane in [SourcePlane::Body, SourcePlane::Header] {
            for partial in [true, false] {
                for (kind, invalid, good) in [
                    ("NumberLiteral", "abc", "9007199254740993"),
                    ("NumberLiteral", "1.00", "1.0"),
                    ("NumberLiteral", "00", "-0"),
                    ("NumberLiteral", "-00.0", "-0.0"),
                    ("NumberLiteral", "001", "1"),
                    ("NumberLiteral", "00e1", "0e0"),
                    ("NumberLiteral", "1e+1", "-1e-1"),
                    ("SymbolicLiteral", "", "x"),
                    ("BooleanLiteral", "0", "false"),
                    ("NaNLiteral", "nan", "NaN"),
                    ("InfinityLiteral", "inf", "-Infinity"),
                    ("ToggleLiteral", "true", "on"),
                    ("HexLiteral", "AF", "af"),
                ] {
                    let mut record = Record::prose("$.n", "ok");
                    record.plane = plane;
                    record.kind = kind.into();
                    record.value = Some(invalid.into());
                    assert_eq!(
                        validate_records(std::slice::from_ref(&record), partial)
                            .expect_err("invalid scalar")
                            .code,
                        "AES_INVALID_VALUE"
                    );
                    record.value = Some(good.into());
                    validate_records(&[record], partial).expect("valid scalar");
                }
            }
        }
    }
}
