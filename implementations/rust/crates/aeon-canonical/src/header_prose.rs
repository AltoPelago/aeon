//! Canonical UTF-8 output for the default header/prose contract. All operations
//! return a complete byte vector (possibly empty), or a diagnostic.
use aeon_core::{
    BehaviorMode, CompileOptions, Diagnostic, SansaSelector, SourcePlane, Value,
    header_prose::{Failure, Inspection, Record, inspect, inspect_bytes, validate_records},
};
use std::collections::HashMap;

use super::{
    escape_string, format_compact_trimtick, format_symbol, reference_safe::render_inspected,
};

/// Byte-oriented entry point shared by native and WebAssembly bindings.
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum Output {
    Canonical,
    GpCovered,
}

impl Output {
    /// Decode UTF-8 strictly and optionally override the effective mode.
    pub fn render(
        self,
        source: &[u8],
        mode: Option<&str>,
        max_value_nesting_depth: Option<usize>,
    ) -> Result<Vec<u8>, Failure> {
        let mode = match mode {
            None => None,
            Some("transport") => Some(BehaviorMode::Transport),
            Some("strict") => Some(BehaviorMode::Strict),
            Some("custom") => Some(BehaviorMode::Custom),
            _ => {
                return Err(Failure {
                    stage: "input",
                    diagnostic: Diagnostic::new("INVALID_MODE", "Unknown external mode"),
                });
            }
        };
        let document = inspect_bytes(
            source,
            CompileOptions {
                mode,
                max_value_nesting_depth,
                ..Default::default()
            },
        );
        self.render_inspection(&document)
    }

    pub fn render_inspection(self, document: &Inspection) -> Result<Vec<u8>, Failure> {
        match self {
            Self::Canonical => canonical_bytes(document),
            Self::GpCovered => gp_covered_bytes(document),
        }
    }
}

fn emit(bindings: &[aeon_core::Binding]) -> Result<Vec<u8>, Failure> {
    render_inspected(
        bindings,
        super::CanonicalizeOptions::default().max_ordering_edges,
    )
    .map(String::into_bytes)
    .map_err(|diagnostic| Failure {
        stage: "canonical",
        diagnostic,
    })
}

/// Check both effective policy and the original declaration before rendering.
pub fn canonical_bytes(document: &Inspection) -> Result<Vec<u8>, Failure> {
    emit(document.verified_bindings().map_err(Clone::clone)?)
}

/// Return the exact input for GP document hashing. The original inspection
/// includes the envelope. Exclusion precedes ordering and document layout.
pub fn gp_covered_bytes(document: &Inspection) -> Result<Vec<u8>, Failure> {
    let bindings = document.verified_bindings().map_err(Clone::clone)?;
    let Some(position) = bindings.iter().position(|binding| {
        !binding.is_header
            && binding.key == "aeon:envelope"
            && binding.datatype.as_deref().is_some_and(|name| {
                name.split(['<', '[']).next().map(str::trim) == Some("securityEnvelope")
            })
    }) else {
        return emit(bindings);
    };
    if position + 1 != bindings.len()
        || document.has_trailing_comma()
        || !matches!(bindings[position].value, Value::ObjectNode { .. })
    {
        return Err(Failure {
            stage: "envelope",
            diagnostic: Diagnostic::new("INVALID_ENVELOPE", "Expected a final GP envelope object"),
        });
    }
    emit(&bindings[..position])
}

#[derive(Default)]
struct Members {
    attrs: Vec<String>,
    body: Vec<String>,
}

fn join(mut items: Vec<String>) -> String {
    items.reverse();
    items.join(", ")
}

fn loss() -> Failure {
    Failure {
        stage: "aes",
        diagnostic: Diagnostic::new("LOSSY_RECONSTRUCTION", "No exact AEON representation"),
    }
}

/// Compile a candidate spelling of a complete document projection and require
/// exact re-projection, including descriptor omission and both address planes.
pub fn reconstruct_document(records: &[Record]) -> Result<Inspection, Failure> {
    reconstruct_document_with_mode(records, None)
}

/// Reconstruct under an external mode without changing the original claim.
/// GP uses transport for inspection and still verifies declared policy.
pub fn reconstruct_document_with_mode(
    records: &[Record],
    mode: Option<BehaviorMode>,
) -> Result<Inspection, Failure> {
    reconstruct_document_checked(
        records,
        CompileOptions {
            mode,
            ..Default::default()
        },
        |_| Ok(()),
    )
}

/// Reconstruct with caller-selected Core limits. Run the caller's source
/// budget check on the actual generated spelling before Core expands paths.
/// The candidate is unverified until inspection and exact re-projection pass.
pub fn reconstruct_document_checked<E: From<Failure>>(
    records: &[Record],
    options: CompileOptions,
    preflight: impl FnOnce(&str) -> Result<(), E>,
) -> Result<Inspection, E> {
    validate_records(records, false).map_err(|diagnostic| Failure {
        stage: "aes",
        diagnostic,
    })?;
    // Fold children into their parents in reverse projection order. Record
    // input can be deeply nested before it reaches the Core parser limits.
    let mut groups = HashMap::<(SourcePlane, &str), Members>::new();
    for row in records.iter().rev() {
        let children = groups
            .remove(&(row.plane, &row.address))
            .unwrap_or_default();
        let (parent, selector) = row.address_tail().ok_or_else(loss)?;
        let attribute = row.address[parent.len()..].starts_with(".@.");
        let group = groups.entry((row.plane, parent)).or_default();
        let items = if attribute {
            &mut group.attrs
        } else {
            &mut group.body
        };
        items.push(spelling(row, selector, children)?);
    }
    let mut source = String::new();
    if let Some(header) = groups.remove(&(SourcePlane::Header, "$")) {
        source = format!(":aeon = {{ {} }}\n", join(header.body));
    }
    if let Some(body) = groups.remove(&(SourcePlane::Body, "$")) {
        source.push_str(&join(body.body));
    }
    if !groups.is_empty() {
        return Err(loss().into());
    }
    preflight(&source)?;
    let doc = inspect(&source, options);
    doc.aeos_gate().map_err(|error| {
        let mut error = error.clone();
        // Generated spans are not locations in a portable record stream.
        error.diagnostic.span = None;
        error
    })?;
    if doc.project_document().map_err(Clone::clone)? != records {
        return Err(loss().into());
    }
    Ok(doc)
}

/// Emit canonical bytes only after a lossless reconstruction.
pub fn reconstruct_bytes(records: &[Record]) -> Result<Vec<u8>, Failure> {
    canonical_bytes(&reconstruct_document(records)?)
}

fn spelling(row: &Record, selector: SansaSelector, children: Members) -> Result<String, Failure> {
    let quoted = |text: &str| format!("\"{}\"", escape_string(text));
    let mut head = match (&row.tag, selector) {
        (Some(tag), _) => quoted(tag),
        (_, SansaSelector::Member { name, .. }) => quoted(&name),
        (_, SansaSelector::Position { .. }) => String::new(),
        _ => return Err(loss()),
    };
    if let Some(id) = &row.identity {
        head.push_str(&format!("\\{id}\\"));
    }
    if !children.attrs.is_empty() {
        head.push_str(&format!("@{{{}}}", join(children.attrs)));
    }
    if let Some(descriptor) = &row.descriptor {
        head.push(':');
        head.push_str(&aes_telex::format_datatype_descriptor(descriptor));
    }
    let body = join(children.body);
    let value = row.value.as_deref().unwrap_or_default();
    let literal = match row.kind.as_str() {
        "NodeLiteral" if body.is_empty() => return Ok(format!("<{head}>")),
        "NodeLiteral" => return Ok(format!("<{head}({body})>")),
        "ObjectNode" => format!("{{{body}}}"),
        "ListNode" => format!("[{body}]"),
        "TupleLiteral" => format!("({body})"),
        "ProseLiteral" => format_compact_trimtick::<true>(value),
        "StringLiteral" => quoted(value),
        "SymbolicLiteral" => format_symbol(value),
        "SeparatorLiteral" => format!("^{value}"),
        "HexLiteral" => format!("#{value}"),
        "RadixLiteral" => format!("%{value}"),
        "EncodingLiteral" => format!("&{value}"),
        "CloneReference" => format!("~{value}"),
        "PointerReference" => format!("~>{value}"),
        "NullLiteral" => match value {
            "none" | "notSet" | "notApplicable" | "tombstone" => format!("!{value}"),
            _ => format!("!{}", quoted(value)),
        },
        "NumberLiteral"
        | "BooleanLiteral"
        | "ToggleLiteral"
        | "InfinityLiteral"
        | "NaNLiteral"
        | "SansaAddressLiteral"
        | "DateLiteral"
        | "TimeLiteral"
        | "DateTimeLiteral"
        | "WTCDateTimeLiteral" => value.to_owned(),
        _ => return Err(loss()),
    };
    if head.is_empty() {
        Ok(literal)
    } else {
        Ok(format!("{head} = {literal}"))
    }
}
