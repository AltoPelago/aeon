//! Source-only CPython access to AEON's experimental standalone positional host.

use std::cell::RefCell;

use aeon_sansa_positional::sansa_document::runtime::{
    Diagnostic, DiagnosticPhase,
    address::{
        ParseError, ParseOptions, PositionalAddress, PositionalStep, RankDirection,
        parse_positional_address_with_options, render_positional_address,
    },
};
use aeon_sansa_positional::sansa_document::{
    AeonNumericMaterialization, AeonSansaBinding, AeonSansaNamespace, AeonSansaScope,
    CompileOptions,
};
use aeon_sansa_positional::{ResolveOptions, ResolveOutput, resolve_parsed_positional_address};
use pyo3::exceptions::{PyTypeError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::{PyAny, PyBool, PyDict, PyInt, PyList, PyString};

const SOURCE_CODE_UNITS: usize = 131_072;
const MAX_POSITION_LIMIT: usize = 1_000_000;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[pyclass(frozen, module = "_aeon_sansa_positional")]
struct PreparedAddress(PositionalAddress);

#[pymethods]
impl PreparedAddress {
    #[getter]
    fn canonical(&self) -> &str {
        render_positional_address(&self.0)
    }

    #[getter]
    fn is_exact(&self) -> bool {
        self.0.is_exact()
    }

    #[getter]
    fn ranks(&self) -> Vec<(&'static str, usize)> {
        self.0
            .steps()
            .iter()
            .filter_map(|step| match step {
                PositionalStep::LocalRank { direction, rank } => Some((
                    match direction {
                        RankDirection::First => "first",
                        RankDirection::Last => "last",
                    },
                    *rank,
                )),
                PositionalStep::Selector(_) => None,
            })
            .collect()
    }
}

#[derive(PartialEq)]
#[pyclass(eq, frozen, module = "_aeon_sansa_positional")]
struct Binding(AeonSansaBinding);

#[pymethods]
impl Binding {
    #[getter]
    fn address(&self) -> String {
        self.0.address()
    }

    #[getter]
    fn name(&self) -> Option<&str> {
        self.0.name()
    }

    #[getter]
    fn index(&self) -> Option<usize> {
        self.0.index()
    }

    #[getter]
    fn node_tag(&self) -> Option<&str> {
        self.0.node_tag()
    }

    #[getter]
    fn representation_kind(&self) -> &str {
        self.0.representation_kind()
    }
}

#[pyclass(frozen, module = "_aeon_sansa_positional")]
struct Document(AeonSansaNamespace);

#[pymethods]
impl Document {
    #[new]
    #[pyo3(signature = (source, *, scope = None))]
    fn new(source: &Bound<'_, PyAny>, scope: Option<&Bound<'_, PyAny>>) -> PyResult<Self> {
        let scope = document_scope(scope)?;
        let text = source
            .cast_exact::<PyString>()
            .map_err(|_| PyTypeError::new_err("document source must be a string"))?;
        AeonSansaNamespace::compile(
            text.to_str()?,
            CompileOptions::default(),
            scope,
            AeonNumericMaterialization::Lossless,
        )
        .map(Self)
        .map_err(|error| PyValueError::new_err(error.to_string()))
    }

    #[getter]
    fn root(&self) -> Binding {
        Binding(self.0.root())
    }

    #[pyo3(signature = (address, *, contextual_root = None, limits = None, should_cancel = None))]
    fn resolve<'py>(
        &self,
        py: Python<'py>,
        address: &Bound<'py, PyAny>,
        contextual_root: Option<&Bound<'py, PyAny>>,
        limits: Option<&Bound<'py, PyAny>>,
        should_cancel: Option<&Bound<'py, PyAny>>,
    ) -> PyResult<Bound<'py, PyDict>> {
        let source;
        let address = if let Ok(prepared) = address.cast_exact::<PreparedAddress>() {
            &prepared.get().0
        } else {
            match prepare_source(address, ParseOptions::default()) {
                Ok(parsed) => {
                    source = parsed.address;
                    &source
                }
                Err(error) => return parse_failure(py, &error, true),
            }
        };

        let mut options = ResolveOptions::default();
        if let Some(issue) = configure_limits(limits, &mut options)? {
            return resolve_result(py, failure(issue));
        }
        if should_cancel.is_some_and(|callback| !callback.is_callable()) {
            return resolve_result(
                py,
                failure(Diagnostic::new(
                    "SANSA_RESOLVE_INVALID_POSITION_CANCELLATION",
                    "Expected a callable cancellation check",
                )),
            );
        }
        options.resolve.contextual_root = match contextual_root {
            Some(value) => {
                let root = value.cast_exact::<Binding>().map_err(|_| {
                    PyTypeError::new_err("contextual_root must be a native positional Binding")
                })?;
                Some(root.get().0.clone())
            }
            None => None,
        };

        let callback_error = RefCell::new(None);
        let check_cancel = || {
            let Some(callback) = should_cancel else {
                return false;
            };
            let result = callback.call0().and_then(|value| {
                value
                    .cast_exact::<PyBool>()
                    .map(|boolean| boolean.is_true())
                    .map_err(|_| PyTypeError::new_err("should_cancel must return a bool"))
            });
            match result {
                Ok(cancelled) => cancelled,
                Err(error) => {
                    callback_error.replace(Some(error));
                    true
                }
            }
        };
        if should_cancel.is_some() {
            options.should_cancel = Some(&check_cancel);
        }
        let output = resolve_parsed_positional_address(address, &self.0, &options);
        if let Some(error) = callback_error.into_inner() {
            return Err(error);
        }
        resolve_result(py, output)
    }
}

fn document_scope(value: Option<&Bound<'_, PyAny>>) -> PyResult<AeonSansaScope> {
    let Some(value) = value else {
        return Ok(AeonSansaScope::Payload);
    };
    let text = value
        .cast_exact::<PyString>()
        .map_err(|_| PyTypeError::new_err("scope must be a string"))?;
    // Check the length before obtaining a UTF-8 view of caller-owned text.
    if matches!(text.len()?, 6 | 7) {
        match text.to_str().ok() {
            Some("payload") => return Ok(AeonSansaScope::Payload),
            Some("header") => return Ok(AeonSansaScope::Header),
            _ => {}
        }
    }
    Err(PyValueError::new_err("scope must be 'payload' or 'header'"))
}

#[pyfunction]
#[pyo3(signature = (source, *, max_position_index = None))]
fn parse_positional_address<'py>(
    py: Python<'py>,
    source: &Bound<'py, PyAny>,
    max_position_index: Option<&Bound<'py, PyAny>>,
) -> PyResult<Bound<'py, PyDict>> {
    let mut options = ParseOptions::default();
    if let Some(value) = max_position_index {
        options.max_position_index = unsigned(value, MAX_SAFE_INTEGER).ok_or_else(|| {
            PyValueError::new_err("max_position_index must be a nonnegative safe integer")
        })?;
    }
    let parsed = match prepare_source(source, options) {
        Ok(parsed) => parsed,
        Err(error) => return parse_failure(py, &error, false),
    };
    let warnings = PyList::empty(py);
    for warning in parsed.warnings {
        let row = PyDict::new(py);
        row.set_item("code", warning.code)?;
        row.set_item("message", warning.message)?;
        row.set_item("index", warning.index)?;
        warnings.append(row)?;
    }
    let result = PyDict::new(py);
    result.set_item("ok", true)?;
    result.set_item("address", Py::new(py, PreparedAddress(parsed.address))?)?;
    result.set_item("warnings", warnings)?;
    Ok(result)
}

fn source_error(code: &str, message: &str) -> ParseError {
    ParseError {
        code: code.into(),
        message: message.into(),
        index: 0,
        limit_kind: None,
        limit: None,
        observed: None,
    }
}

fn prepare_source(
    source: &Bound<'_, PyAny>,
    options: ParseOptions,
) -> Result<
    aeon_sansa_positional::sansa_document::runtime::address::PositionalParseOutput,
    ParseError,
> {
    let text = source.cast_exact::<PyString>().map_err(|_| {
        source_error(
            "SANSA_RESOLVE_INVALID_ADDRESS",
            "Expected positional source text or a prepared native address",
        )
    })?;
    // The intrinsic Python length is a lower bound on UTF-16 units. Reject
    // clearly oversized strings before asking CPython to form its UTF-8 view.
    if text.len().is_ok_and(|count| count > SOURCE_CODE_UNITS) {
        let mut issue = source_error(
            "SANSA_PROPERTY_LIMIT_EXCEEDED",
            "Positional source limit exceeded",
        );
        issue.limit_kind = Some("addressCodeUnits");
        issue.limit = Some(SOURCE_CODE_UNITS);
        issue.observed = Some(SOURCE_CODE_UNITS + 1);
        return Err(issue);
    }
    let text = text.to_str().map_err(|_| {
        source_error(
            "SANSA_RESOLVE_INVALID_ADDRESS",
            "Expected Unicode scalar values in positional source",
        )
    })?;
    parse_positional_address_with_options(text, options)
}

fn unsigned(value: &Bound<'_, PyAny>, maximum: u64) -> Option<usize> {
    let value = value.cast_exact::<PyInt>().ok()?.extract::<u64>().ok()?;
    (value <= maximum)
        .then(|| usize::try_from(value).ok())
        .flatten()
}

const LIMIT_FIELDS: [(&str, u64, &str); 6] = [
    (
        "maxPositionCandidates",
        MAX_POSITION_LIMIT as u64,
        "SANSA_RESOLVE_INVALID_POSITION_LIMIT",
    ),
    (
        "maxPositionGroups",
        MAX_POSITION_LIMIT as u64,
        "SANSA_RESOLVE_INVALID_POSITION_LIMIT",
    ),
    (
        "maxPositionBufferedBindings",
        MAX_POSITION_LIMIT as u64,
        "SANSA_RESOLVE_INVALID_POSITION_LIMIT",
    ),
    (
        "maxBindings",
        MAX_SAFE_INTEGER,
        "SANSA_RESOLVE_INVALID_BINDING_LIMIT",
    ),
    (
        "maxPropertyInspections",
        MAX_POSITION_LIMIT as u64,
        "SANSA_RESOLVE_INVALID_PROPERTY_LIMIT",
    ),
    (
        "maxIdentityInspections",
        MAX_SAFE_INTEGER,
        "SANSA_RESOLVE_INVALID_IDENTITY_LIMIT",
    ),
];

fn configure_limits(
    limits: Option<&Bound<'_, PyAny>>,
    options: &mut ResolveOptions<'_>,
) -> PyResult<Option<Diagnostic>> {
    let Some(limits) = limits else {
        return Ok(None);
    };
    let limits = limits.cast_exact::<PyDict>().map_err(|_| {
        PyTypeError::new_err("limits must be a dictionary of standalone Resolve allowances")
    })?;
    if limits.len() > LIMIT_FIELDS.len() {
        return Err(PyTypeError::new_err("too many Resolve limit fields"));
    }
    // Check native keys before named lookup can dispatch to custom equality.
    for (key, _) in limits.iter() {
        let key = key
            .cast_exact::<PyString>()
            .map_err(|_| PyTypeError::new_err("Resolve limit names must be strings"))?;
        if key.len()? > "maxPositionBufferedBindings".len() {
            return Err(PyTypeError::new_err("unknown standalone Resolve limit"));
        }
        let key = key.to_str().map_err(|_| {
            PyTypeError::new_err("Resolve limit names must use Unicode scalar values")
        })?;
        if !LIMIT_FIELDS.iter().any(|entry| entry.0 == key) {
            return Err(PyTypeError::new_err("unknown standalone Resolve limit"));
        }
    }
    for (key, maximum, code) in LIMIT_FIELDS {
        let Some(value) = limits.get_item(key)? else {
            continue;
        };
        let Some(value) = unsigned(&value, maximum) else {
            let mut issue = Diagnostic::new(code, "Invalid standalone Resolve allowance");
            issue.budget = Some(key.into());
            return Ok(Some(issue));
        };
        match key {
            "maxPositionCandidates" => options.max_position_candidates = value,
            "maxPositionGroups" => options.max_position_groups = value,
            "maxPositionBufferedBindings" => options.max_position_buffered_bindings = value,
            "maxBindings" => options.resolve.max_bindings = Some(value),
            "maxPropertyInspections" => options.resolve.max_property_inspections = value as u32,
            "maxIdentityInspections" => options.resolve.max_identity_inspections = value,
            _ => unreachable!("all Resolve limit fields are mapped"),
        }
    }
    Ok(None)
}

fn failure(issue: Diagnostic) -> ResolveOutput {
    ResolveOutput {
        bindings: Vec::new(),
        errors: vec![issue],
        diagnostics: Vec::new(),
    }
}

fn parse_failure<'py>(
    py: Python<'py>,
    error: &ParseError,
    resolving: bool,
) -> PyResult<Bound<'py, PyDict>> {
    let row = PyDict::new(py);
    row.set_item("code", &error.code)?;
    row.set_item("message", &error.message)?;
    row.set_item("index", error.index)?;
    if let Some(kind) = error.limit_kind {
        row.set_item("limitKind", kind)?;
        if resolving {
            row.set_item("budget", kind)?;
        }
    }
    if let Some(limit) = error.limit {
        row.set_item("limit", limit)?;
    }
    if let Some(observed) = error.observed {
        row.set_item("observed", observed)?;
    }
    let result = PyDict::new(py);
    result.set_item("ok", false)?;
    if resolving {
        row.set_item("phase", "parse")?;
        result.set_item("bindings", PyList::empty(py))?;
    }
    result.set_item("errors", PyList::new(py, [row])?)?;
    Ok(result)
}

fn diagnostic_rows<'py>(py: Python<'py>, issues: Vec<Diagnostic>) -> PyResult<Bound<'py, PyList>> {
    let rows = PyList::empty(py);
    for issue in issues {
        let row = PyDict::new(py);
        row.set_item("code", issue.code)?;
        row.set_item("message", issue.message)?;
        if let Some(phase) = issue.phase {
            row.set_item(
                "phase",
                match phase {
                    DiagnosticPhase::Parse => "parse",
                    DiagnosticPhase::Resolve => "resolve",
                    DiagnosticPhase::Policy => "policy",
                    DiagnosticPhase::From => "from",
                    DiagnosticPhase::Where => "where",
                    DiagnosticPhase::Order => "order",
                    DiagnosticPhase::Select => "select",
                },
            )?;
        }
        if let Some(index) = issue.selector_index {
            row.set_item("selectorIndex", index)?;
        }
        if let Some(identity) = issue.identity {
            row.set_item("identity", identity)?;
        }
        if let Some(property) = issue.property {
            row.set_item("property", property)?;
        }
        if let Some(budget) = issue.budget {
            row.set_item("budget", budget)?;
        }
        if let Some(limit) = issue.limit {
            row.set_item("limit", limit)?;
        }
        if let Some(observed) = issue.observed {
            row.set_item("observed", observed)?;
        }
        rows.append(row)?;
    }
    Ok(rows)
}

fn resolve_result(py: Python<'_>, output: ResolveOutput) -> PyResult<Bound<'_, PyDict>> {
    let result = PyDict::new(py);
    result.set_item("ok", output.is_ok())?;
    let bindings = PyList::empty(py);
    for binding in output.bindings {
        bindings.append(Py::new(py, Binding(binding))?)?;
    }
    result.set_item("bindings", bindings)?;
    if output.errors.is_empty() {
        result.set_item("diagnostics", diagnostic_rows(py, output.diagnostics)?)?;
    } else {
        result.set_item("errors", diagnostic_rows(py, output.errors)?)?;
    }
    Ok(result)
}

#[pymodule(gil_used = true)]
fn _aeon_sansa_positional(module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_class::<PreparedAddress>()?;
    module.add_class::<Binding>()?;
    module.add_class::<Document>()?;
    module.add_function(wrap_pyfunction!(parse_positional_address, module)?)?;
    Ok(())
}
