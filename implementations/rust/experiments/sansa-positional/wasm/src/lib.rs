//! wasm-bindgen internals for the standalone JavaScript positional experiment.

use std::cell::RefCell;

use aeon_sansa_positional::sansa_document::runtime::{
    Diagnostic, DiagnosticPhase,
    address::{
        ParseError, ParseOptions, PositionalAddress, PositionalParseOutput, PositionalStep,
        RankDirection, parse_positional_address_with_options, render_positional_address,
    },
};
use aeon_sansa_positional::sansa_document::{
    AeonNumericMaterialization, AeonSansaBinding, AeonSansaNamespace, AeonSansaScope,
    CompileOptions,
};
use aeon_sansa_positional::{ResolveOptions, ResolveOutput, resolve_parsed_positional_address};
use js_sys::{Array, Function, TypeError};
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct RawDocument(AeonSansaNamespace);

#[wasm_bindgen]
impl RawDocument {
    #[wasm_bindgen(constructor)]
    pub fn new(source: &str, header: bool) -> Result<RawDocument, JsError> {
        let scope = if header {
            AeonSansaScope::Header
        } else {
            AeonSansaScope::Payload
        };
        AeonSansaNamespace::compile(
            source,
            CompileOptions::default(),
            scope,
            AeonNumericMaterialization::Lossless,
        )
        .map(Self)
        .map_err(|error| JsError::new(&error.to_string()))
    }

    pub fn root(&self) -> RawBinding {
        RawBinding(self.0.root())
    }

    pub fn resolve(
        &self,
        address: &RawPreparedAddress,
        options: &RawResolveOptions,
    ) -> Result<RawResolution, JsValue> {
        self.resolve_prepared(address, options, None)
    }

    pub fn resolve_context(
        &self,
        address: &RawPreparedAddress,
        options: &RawResolveOptions,
        contextual_root: &RawBinding,
    ) -> Result<RawResolution, JsValue> {
        self.resolve_prepared(address, options, Some(contextual_root.0.clone()))
    }
}

impl RawDocument {
    fn resolve_prepared(
        &self,
        address: &RawPreparedAddress,
        settings: &RawResolveOptions,
        contextual_root: Option<AeonSansaBinding>,
    ) -> Result<RawResolution, JsValue> {
        let callback_error = RefCell::new(None);
        let should_cancel = || {
            let Some(callback) = &settings.should_cancel else {
                return false;
            };
            let outcome = callback.call0(&JsValue::UNDEFINED).and_then(|value| {
                value
                    .as_bool()
                    .ok_or_else(|| TypeError::new("shouldCancel must return a boolean").into())
            });
            match outcome {
                Ok(cancelled) => cancelled,
                Err(error) => {
                    callback_error.replace(Some(error));
                    true
                }
            }
        };
        let mut options = ResolveOptions::default();
        options.resolve.contextual_root = contextual_root;
        options.resolve.max_bindings = settings.max_bindings.map(|value| value as usize);
        options.resolve.max_property_inspections = settings.property;
        options.resolve.max_identity_inspections = settings.identity as usize;
        options.max_position_candidates = settings.candidates as usize;
        options.max_position_groups = settings.groups as usize;
        options.max_position_buffered_bindings = settings.buffered as usize;
        if settings.should_cancel.is_some() {
            options.should_cancel = Some(&should_cancel);
        }
        let result = resolve_parsed_positional_address(&address.0, &self.0, &options);
        if let Some(error) = callback_error.into_inner() {
            return Err(error);
        }
        Ok(RawResolution(result))
    }
}

#[wasm_bindgen]
pub struct RawResolveOptions {
    candidates: u32,
    groups: u32,
    buffered: u32,
    max_bindings: Option<u32>,
    property: u32,
    identity: u32,
    should_cancel: Option<Function>,
}

#[wasm_bindgen]
impl RawResolveOptions {
    #[wasm_bindgen(constructor)]
    pub fn new(
        candidates: u32,
        groups: u32,
        buffered: u32,
        max_bindings: Option<u32>,
        property: u32,
        identity: u32,
        should_cancel: Option<Function>,
    ) -> Self {
        Self {
            candidates,
            groups,
            buffered,
            max_bindings,
            property,
            identity,
            should_cancel,
        }
    }
}

#[wasm_bindgen]
pub struct RawPreparedAddress(PositionalAddress);

#[wasm_bindgen]
impl RawPreparedAddress {
    pub fn canonical(&self) -> String {
        render_positional_address(&self.0).into()
    }

    pub fn is_exact(&self) -> bool {
        self.0.is_exact()
    }

    pub fn ranks_json(&self) -> String {
        let ranks = self.0.steps().iter().filter_map(|step| match step {
            PositionalStep::LocalRank { direction, rank } => Some(json!([
                match direction {
                    RankDirection::First => "first",
                    RankDirection::Last => "last",
                },
                rank,
            ])),
            PositionalStep::Selector(_) => None,
        });
        Value::Array(ranks.collect()).to_string()
    }
}

#[wasm_bindgen]
pub struct RawBinding(AeonSansaBinding);

#[wasm_bindgen]
impl RawBinding {
    pub fn address(&self) -> String {
        self.0.address()
    }

    pub fn name(&self) -> Option<String> {
        self.0.name().map(str::to_owned)
    }

    pub fn index(&self) -> Option<usize> {
        self.0.index()
    }

    pub fn node_tag(&self) -> Option<String> {
        self.0.node_tag().map(str::to_owned)
    }

    pub fn representation_kind(&self) -> String {
        self.0.representation_kind().into()
    }

    pub fn same_occurrence(&self, other: &RawBinding) -> bool {
        self.0 == other.0
    }
}

#[wasm_bindgen]
pub struct RawParse(Result<PositionalParseOutput, ParseError>);

#[wasm_bindgen]
impl RawParse {
    pub fn warnings_json(&self) -> String {
        let warnings = self.0.as_ref().ok().map(|parsed| {
            parsed.warnings.iter().map(|warning| {
                json!({ "code": warning.code, "message": warning.message, "index": warning.index })
            })
        });
        Value::Array(warnings.into_iter().flatten().collect()).to_string()
    }

    pub fn error_json(&self) -> Option<String> {
        let error = self.0.as_ref().err()?;
        let mut issue = json!({
            "code": error.code,
            "message": error.message,
            "index": error.index,
        });
        if let Some(kind) = error.limit_kind {
            issue["limitKind"] = json!(kind);
        }
        if let Some(limit) = error.limit {
            issue["limit"] = json!(limit);
        }
        if let Some(observed) = error.observed {
            issue["observed"] = json!(observed);
        }
        Some(issue.to_string())
    }

    pub fn into_address(self) -> Option<RawPreparedAddress> {
        self.0.ok().map(|parsed| RawPreparedAddress(parsed.address))
    }
}

#[wasm_bindgen]
pub fn raw_parse_positional_address(source: &str, max_position_index: Option<u32>) -> RawParse {
    let mut options = ParseOptions::default();
    if let Some(maximum) = max_position_index {
        options.max_position_index = maximum as usize;
    }
    RawParse(parse_positional_address_with_options(source, options))
}

#[wasm_bindgen]
pub struct RawResolution(ResolveOutput);

#[wasm_bindgen]
impl RawResolution {
    pub fn is_ok(&self) -> bool {
        self.0.is_ok()
    }

    pub fn errors_json(&self) -> String {
        diagnostics_json(&self.0.errors)
    }

    pub fn diagnostics_json(&self) -> String {
        diagnostics_json(&self.0.diagnostics)
    }

    pub fn into_bindings(self) -> Array {
        self.0
            .bindings
            .into_iter()
            .map(|binding| JsValue::from(RawBinding(binding)))
            .collect()
    }
}

fn diagnostics_json(issues: &[Diagnostic]) -> String {
    Value::Array(
        issues
            .iter()
            .map(|issue| {
                let mut result = json!({ "code": issue.code, "message": issue.message });
                if let Some(phase) = issue.phase {
                    result["phase"] = json!(match phase {
                        DiagnosticPhase::Parse => "parse",
                        DiagnosticPhase::Resolve => "resolve",
                        DiagnosticPhase::Policy => "policy",
                        DiagnosticPhase::From => "from",
                        DiagnosticPhase::Where => "where",
                        DiagnosticPhase::Order => "order",
                        DiagnosticPhase::Select => "select",
                    });
                }
                if let Some(index) = issue.selector_index {
                    result["selectorIndex"] = json!(index);
                }
                if let Some(identity) = &issue.identity {
                    result["identity"] = json!(identity);
                }
                if let Some(property) = &issue.property {
                    result["property"] = json!(property);
                }
                if let Some(budget) = &issue.budget {
                    result["budget"] = json!(budget);
                }
                if let Some(limit) = issue.limit {
                    result["limit"] = json!(limit);
                }
                if let Some(observed) = issue.observed {
                    result["observed"] = json!(observed);
                }
                result
            })
            .collect(),
    )
    .to_string()
}
