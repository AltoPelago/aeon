from __future__ import annotations

from collections.abc import Mapping
from dataclasses import replace
import json
from pathlib import Path
import re

from ._compat import dataclass
from .aeos import (
    SELECTOR_COUNT_KEYS, SELECTOR_COUNT_MAX, invalid_json_selector_counts, is_selector_count_literal, selector_count,
    validate_events, validate_telex_records as validate_aeos_telex_records,
)
from .aes import project_aes
from .core import CompileOptions, CompileResult, compile_source
from .finalize import FinalizeOptions, finalize_json
from .inspection import compile_bytes
from .limits import (
    AeonicLimitsV1,
    EffectiveTelexConfiguration,
    aeon_compile_limits,
    effective_telex_configuration,
)
from .portable import export_telex
from .portable_finalize import PortableFinalizeOptions, finalize_portable_json
from .telex import (
    AEON_DOCUMENT_PROJECTION,
    ParsedTelex,
    TelexSyntaxError,
    encode_telex,
    normalize_telex_limits,
    parse_telex,
    validate_telex_records as validate_portable_telex_records,
)


@dataclass(slots=True)
class LoadOptions:
    compile: CompileOptions | None = None
    finalize: FinalizeOptions | None = None
    schema: dict[str, object] | None = None
    schema_file: str | Path | None = None
    validation_options: dict[str, object] | None = None
    datatype_policy: str | None = None


class AeonLoadError(Exception):
    pass


@dataclass(slots=True)
class TelexLoadOptions:
    finalize: PortableFinalizeOptions | None = None
    schema: dict[str, object] | None = None
    schema_file: str | Path | None = None
    validation_options: dict[str, object] | None = None
    limits: object = None
    registered_fields: tuple[str, ...] = ()
    aeonic_limits: AeonicLimitsV1 | None = None
    version: int = 1


@dataclass(slots=True)
class LoadedTelexDocument:
    source: str
    parsed: ParsedTelex | None
    portable_validation: dict[str, object] | None
    finalized: dict[str, object] | None
    effective_limits: EffectiveTelexConfiguration | None = None
    validation: dict[str, object] | None = None
    decode_error: dict[str, object] | None = None

    @property
    def ok(self) -> bool:
        return not self.errors

    @property
    def document(self) -> object | None:
        return self.finalized.get("document") if self.finalized is not None else None

    @property
    def errors(self) -> list[dict[str, object]]:
        errors: list[dict[str, object]] = []
        if self.decode_error is not None:
            errors.append(self.decode_error)
        if self.portable_validation is not None:
            diagnostics = self.portable_validation.get("diagnostics", [])
            if isinstance(diagnostics, list):
                errors.extend(item for item in diagnostics if isinstance(item, dict))
        if self.finalized is not None:
            meta = self.finalized.get("meta", {})
            if isinstance(meta, dict) and isinstance(meta.get("errors"), list):
                errors.extend(item for item in meta["errors"] if isinstance(item, dict))
        if self.validation is not None and isinstance(self.validation.get("errors"), list):
            errors.extend(item for item in self.validation["errors"] if isinstance(item, dict))
        return errors

    @property
    def warnings(self) -> list[dict[str, object]]:
        warnings: list[dict[str, object]] = []
        if self.finalized is not None:
            meta = self.finalized.get("meta", {})
            if isinstance(meta, dict) and isinstance(meta.get("warnings"), list):
                warnings.extend(item for item in meta["warnings"] if isinstance(item, dict))
        if self.validation is not None and isinstance(self.validation.get("warnings"), list):
            warnings.extend(item for item in self.validation["warnings"] if isinstance(item, dict))
        return warnings

    def require_ok(self) -> "LoadedTelexDocument":
        if self.ok:
            return self
        messages = [
            f"{error.get('code', 'ERROR')}: {error.get('message', 'Telex load failed')}"
            for error in self.errors
        ]
        raise AeonLoadError("\n".join(messages))


@dataclass(slots=True)
class LoadedDocument:
    source: str
    compile: CompileResult
    finalized: dict[str, object] | None
    validation: dict[str, object] | None = None

    @property
    def ok(self) -> bool:
        return not self.compile.conformance_errors() and not self.validation_errors

    @property
    def document(self) -> object | None:
        if self.finalized is None:
            return None
        return self.finalized.get("document")

    @property
    def compile_errors(self) -> list[object]:
        return list(self.compile.errors)

    @property
    def validation_errors(self) -> list[dict[str, object]]:
        if self.validation is None:
            return []
        errors = self.validation.get("errors", [])
        return list(errors) if isinstance(errors, list) else []

    @property
    def warnings(self) -> list[dict[str, object]]:
        warnings = list(self.compile.warnings)
        if self.validation:
            warnings.extend(self.validation.get("warnings", []))
        return warnings

    def require_ok(self) -> "LoadedDocument":
        if self.ok:
            return self

        messages: list[str] = []
        for error in self.compile.conformance_errors():
            code = getattr(error, "code", "ERROR")
            message = getattr(error, "message", str(error))
            messages.append(f"{code}: {message}")
        for error in self.validation_errors:
            if error.get("stage") == "claim" and self.compile.inspection and self.compile.inspection.claim_error:
                continue
            code = str(error.get("code", "ERROR"))
            path = str(error.get("path", "$"))
            message = str(error.get("message", "validation failed"))
            messages.append(f"{code} at {path}: {message}")
        raise AeonLoadError("\n".join(messages))

    def get(self, path: str, default: object | None = None) -> object | None:
        document = self.document
        if document is None:
            return default
        current: object = document
        for segment in parse_document_path(path):
            if isinstance(segment, int):
                if not isinstance(current, list) or segment >= len(current):
                    return default
                current = current[segment]
                continue
            if not isinstance(current, dict) or segment not in current:
                return default
            current = current[segment]
        return current

    def require(self, path: str) -> object:
        value = self.get(path, default=None)
        if value is None:
            raise AeonLoadError(f"Missing required value at {path}")
        return value


def load_text(source: str, options: LoadOptions | None = None) -> LoadedDocument:
    opts = options or LoadOptions()
    compile_options = materialize_compile_options(opts)
    return _load_compiled(source, compile_source(source, compile_options), opts)


def load_bytes(data: bytes, options: LoadOptions | None = None) -> LoadedDocument:
    opts = options or LoadOptions()
    compiled = compile_bytes(data, materialize_compile_options(opts))
    source = compiled.inspection.source if compiled.inspection else data.decode("utf-8")
    return _load_compiled(source, compiled, opts)


def _load_compiled(source: str, compile_result: CompileResult, opts: LoadOptions) -> LoadedDocument:
    finalized: dict[str, object] | None = None
    validation: dict[str, object] | None = None

    if not compile_result.errors:
        if (opts.schema is not None or opts.schema_file is not None) and compile_result.conformance_errors():
            errors = compile_result.conformance_errors()
            return LoadedDocument(source, compile_result, None, {
                "valid": False, "errors": [dict(error.to_json(), stage=error.stage) for error in errors],
            })
        final_opts = opts.finalize
        if compile_result.inspection:
            final_opts = replace(final_opts or FinalizeOptions(), header=compile_result.header)
        finalized = finalize_json(compile_result.events, final_opts)
        schema = opts.schema
        if schema is None and opts.schema_file is not None:
            schema = load_schema_file(opts.schema_file)
        if schema is not None:
            validation = validate_events(compile_result.events, schema, opts.validation_options)

    return LoadedDocument(
        source=source,
        compile=compile_result,
        finalized=finalized,
        validation=validation,
    )


def load_file(file_path: str | Path, options: LoadOptions | None = None) -> LoadedDocument:
    if options and options.compile and options.compile.target == "legacy":
        return load_text(Path(file_path).read_text(encoding="utf-8"), options)
    return load_bytes(Path(file_path).read_bytes(), options)


def load_telex_text(source: str, options: TelexLoadOptions | None = None) -> LoadedTelexDocument:
    opts = options or TelexLoadOptions()
    finalize_options = opts.finalize or PortableFinalizeOptions()
    codec_limits = opts.limits
    effective_limits = (
        effective_telex_configuration(opts.aeonic_limits)
        if opts.aeonic_limits is not None
        else None
    )
    if effective_limits is not None:
        if codec_limits is None:
            codec_limits = effective_limits.telex
        else:
            normalized = normalize_telex_limits(codec_limits)
            actual = {
                name: getattr(normalized, name)
                for name in normalized.__dataclass_fields__
            }
            if actual != effective_limits.telex:
                effective_limits.telex = actual
                effective_limits.overrides_applied = True
        finalization_values = dict(effective_limits.finalization)
        for name in ("max_reference_depth", "max_materialized_weight"):
            explicit = getattr(finalize_options, name)
            if explicit is not None and finalization_values.get(name) != explicit:
                finalization_values[name] = explicit
                effective_limits.overrides_applied = True
        effective_limits.finalization = finalization_values
        finalize_options = replace(
            finalize_options,
            max_reference_depth=(
                finalize_options.max_reference_depth
                if finalize_options.max_reference_depth is not None
                else finalization_values.get("max_reference_depth")
            ),
            max_materialized_weight=(
                finalize_options.max_materialized_weight
                if finalize_options.max_materialized_weight is not None
                else finalization_values.get("max_materialized_weight")
            ),
        )
    try:
        parsed = parse_telex(source, codec_limits, version=opts.version, registered_fields=opts.registered_fields)
    except TelexSyntaxError as error:
        return LoadedTelexDocument(
            source=source,
            parsed=None,
            portable_validation=None,
            finalized=None,
            effective_limits=effective_limits,
            decode_error={
                "code": error.code,
                "message": str(error),
                **({"line": error.line} if error.line is not None else {}),
            },
        )

    portable_validation = validate_portable_telex_records(
        parsed.records,
        profile=parsed.profile,
        projection=parsed.projection,
        limits=codec_limits,
        registered_fields=opts.registered_fields, version=opts.version,
    )
    finalized: dict[str, object] | None = None
    validation: dict[str, object] | None = None
    if portable_validation["valid"]:
        finalized = finalize_portable_json(
            parsed.records,
            replace(
                finalize_options,
                profile=parsed.profile, version=opts.version,
                projection=parsed.projection,
                registered_fields=list(opts.registered_fields),
                limits=codec_limits if codec_limits is not None else finalize_options.limits,
            ),
        )
        schema = opts.schema
        if schema is None and opts.schema_file is not None:
            schema = load_schema_file(opts.schema_file)
        if schema is not None:
            validation = validate_aeos_telex_records(parsed.records, schema, opts.validation_options)
    return LoadedTelexDocument(
        source=source,
        parsed=parsed,
        portable_validation=portable_validation,
        finalized=finalized,
        effective_limits=effective_limits,
        validation=validation,
    )


def load_telex_file(file_path: str | Path, options: TelexLoadOptions | None = None) -> LoadedTelexDocument:
    with Path(file_path).open("r", encoding="utf-8", newline="") as stream:
        return load_telex_text(stream.read(), options)


def aeon_to_telex(
    source: str,
    compile_options: CompileOptions | None = None,
    *,
    aeonic_limits: AeonicLimitsV1 | None = None,
    include_headers: bool = False,
    profile: str | None = None,
    limits: object = None,
    source_bytes: bytes | bytearray | memoryview | None = None,
) -> str:
    if aeonic_limits is not None:
        if compile_options is None:
            compile_options = CompileOptions(**aeon_compile_limits(aeonic_limits))
        if limits is None:
            limits = effective_telex_configuration(aeonic_limits).telex
    compiled = compile_source(source, compile_options)
    if errors := compiled.conformance_errors():
        messages = [f"{error.code}: {error.message}" for error in errors]
        raise AeonLoadError("\n".join(messages))
    if compiled.inspection is not None:
        if source_bytes is not None and bytes(source_bytes) != source.encode("utf-8"):
            raise AeonLoadError("Source provenance requires the original UTF-8 bytes")
        records = project_aes(compiled, include_headers=include_headers, source_provenance=source_bytes is not None)
        # Explicit carrier controls override the source defaults, including aliases.
        if limits is None or isinstance(limits, Mapping):
            limits = {**compiled._datatype_limits, **(limits or {})}
        return encode_telex(
            records, version=2, profile=profile, limits=limits,
            projection=AEON_DOCUMENT_PROJECTION if include_headers else None,
        )
    return export_telex(
        compiled.events,
        header=compiled.header,
        include_headers=include_headers,
        profile=profile,
        limits=limits,
        source_bytes=source_bytes,
    )


def write_telex_file(
    file_path: str | Path,
    records: list[dict[str, object]],
    *,
    profile: str | None = None,
    projection: str | None = None,
    limits: object = None,
    version: int = 1,
    nodes: str = "tagged",
) -> None:
    Path(file_path).write_text(
        encode_telex(records, profile=profile, projection=projection, limits=limits, version=version, nodes=nodes),
        encoding="utf-8",
    )


def _load_legacy_schema_json(source: str, file_label: str) -> dict[str, object]:
    schema = normalize_legacy_schema_contract_doc(json.loads(source), file_label)
    for _, key in invalid_json_selector_counts(source, schema):
        raise AeonLoadError(f"{key} must be an integer from 0 through {SELECTOR_COUNT_MAX}: {file_label}")
    return schema


def load_schema_text(source: str, file_label: str = "<memory>") -> dict[str, object]:
    stripped = source.lstrip()
    if stripped.startswith("{"):
        return _load_legacy_schema_json(source, file_label)

    compile_result = compile_source(
        source,
        CompileOptions(datatype_policy="allow_custom"),
    )
    if compile_result.conformance_errors():
        raise AeonLoadError(f"Schema contract AEON file failed to parse: {file_label}")

    root_event = find_aeos_schema_root_event(compile_result.events)
    root = r"\$\.aeos" if root_event is not None else r"\$"
    count_path = re.compile(root + r"\.rules\[\d+\]\.constraints\.(find_at_least|find_at_most)")

    # Check the receiving path after clone resolution, before JSON coercion.
    # Attribute and datatype names may themselves name a constraint object.
    rule_path = re.compile(root + r"\.(?:rules|datatype_rules)(?:\.|\[)")

    def check_kind(path: str, kind: str) -> None:
        if kind == "ObjectNode" or not rule_path.match(path):
            return
        field = path.rsplit(".", 1)[-1]
        if field == "integral" and kind != "BooleanLiteral":
            raise AeonLoadError(f"integral must be boolean at {path}: {file_label}")
        if field in {"number_form", "kind", "container_kind"} and kind != "StringLiteral":
            raise AeonLoadError(f"{field} must be a string at {path}: {file_label}")

    def check_number(path: str, raw: str) -> None:
        match = count_path.fullmatch(path)
        if match is not None and not is_selector_count_literal(raw):
            raise AeonLoadError(f"{match[1]} must be an integer from 0 through {SELECTOR_COUNT_MAX}: {file_label}")

    finalized = finalize_json(
        compile_result.events, FinalizeOptions(mode="strict"), observe_number=check_number, observe_value_kind=check_kind,
    )
    errors = finalized.get("meta", {}).get("errors", [])
    if isinstance(errors, list) and errors:
        raise AeonLoadError(f"Schema contract AEON file failed to finalize: {file_label}")

    document = finalized.get("document")
    if not isinstance(document, dict):
        raise AeonLoadError(f"Schema file must materialize to an object document: {file_label}")
    if root_event is None:
        return normalize_legacy_schema_contract_doc(document, file_label)
    aeos_root = document.get("aeos")
    if not isinstance(aeos_root, dict):
        raise AeonLoadError(f"Schema document missing required '$.aeos' object: {file_label}")
    return normalize_aeos_schema_doc(aeos_root, file_label)


def load_schema_file(file_path: str | Path) -> dict[str, object]:
    path = Path(file_path)
    source = path.read_bytes().decode("utf-8")
    if path.suffix.lower() == ".json":
        return _load_legacy_schema_json(source, str(path))
    return load_schema_text(source, str(path))


def materialize_compile_options(options: LoadOptions) -> CompileOptions:
    compile_options = options.compile or CompileOptions()
    if options.datatype_policy is None:
        return compile_options
    return replace(compile_options, datatype_policy=options.datatype_policy)


def find_aeos_schema_root_event(events: list[dict[str, object]]) -> dict[str, object] | None:
    for event in events:
        if event.get("key") != "aeos":
            continue
        if event.get("datatype") != "schema":
            continue
        path = event.get("path")
        if path == "$.aeos":
            return event
    return None


def normalize_legacy_schema_contract_doc(doc: object, file_label: str) -> dict[str, object]:
    if not isinstance(doc, dict):
        raise AeonLoadError(f"Schema file must be a JSON object: {file_label}")

    schema_id = doc.get("schema_id")
    schema_version = doc.get("schema_version")
    rules_raw = doc.get("rules")
    world = doc.get("world")
    reference_policy = doc.get("reference_policy")
    datatype_allowlist = doc.get("datatype_allowlist")
    datatype_rules = doc.get("datatype_rules")
    allowed_top_level = {
        "schema_id",
        "schema_version",
        "rules",
        "world",
        "reference_policy",
        "datatype_allowlist",
        "datatype_rules",
    }
    for key in doc:
        if key not in allowed_top_level:
            raise AeonLoadError(f"Unknown schema contract key '{key}' in {file_label}")

    if not isinstance(schema_id, str) or not schema_id:
        raise AeonLoadError(f"Schema contract missing required string field 'schema_id': {file_label}")
    if not isinstance(schema_version, str) or not schema_version:
        raise AeonLoadError(f"Schema contract missing required string field 'schema_version': {file_label}")
    if not isinstance(rules_raw, list):
        raise AeonLoadError(f"Schema contract missing required array field 'rules': {file_label}")
    return materialize_schema_v1(
        rules_raw,
        world,
        reference_policy,
        datatype_allowlist,
        datatype_rules,
        file_label,
        allow_object_rules=False,
    )


def normalize_aeos_schema_doc(doc: dict[str, object], file_label: str) -> dict[str, object]:
    schema_id = doc.get("id")
    schema_version = doc.get("version")
    rules_raw = doc.get("rules")
    world = doc.get("world")
    reference_policy = doc.get("reference_policy")
    datatype_allowlist = doc.get("datatype_allowlist")
    datatype_rules = doc.get("datatype_rules")
    allowed_top_level = {
        "id",
        "version",
        "rules",
        "world",
        "reference_policy",
        "datatype_allowlist",
        "datatype_rules",
        "patterns",
        "charsets",
    }
    for key in doc:
        if key not in allowed_top_level:
            raise AeonLoadError(f"Unknown schema document key '{key}' in {file_label}")

    if not isinstance(schema_id, str) or not schema_id:
        raise AeonLoadError(f"Schema document missing required string field 'id': {file_label}")
    if not isinstance(schema_version, str) or not schema_version:
        raise AeonLoadError(f"Schema document missing required string field 'version': {file_label}")
    if rules_raw is None:
        raise AeonLoadError(f"Schema document missing required field 'rules': {file_label}")
    return materialize_schema_v1(
        rules_raw,
        world,
        reference_policy,
        datatype_allowlist,
        datatype_rules,
        file_label,
        allow_object_rules=True,
    )


def materialize_schema_v1(
    rules_raw: object,
    world: object,
    reference_policy: object,
    datatype_allowlist: object,
    datatype_rules: object,
    file_label: str,
    *,
    allow_object_rules: bool,
) -> dict[str, object]:
    if world is not None and world not in ("open", "closed"):
        raise AeonLoadError(f"Schema contract field 'world' must be 'open' or 'closed': {file_label}")
    if reference_policy is not None and reference_policy not in ("allow", "forbid"):
        raise AeonLoadError(f"Schema contract field 'reference_policy' must be 'allow' or 'forbid': {file_label}")
    if datatype_allowlist is not None:
        if not isinstance(datatype_allowlist, list) or any(not isinstance(v, str) for v in datatype_allowlist):
            raise AeonLoadError(f"Schema contract field 'datatype_allowlist' must be array<string>: {file_label}")
    normalized_rules: list[dict[str, object]]
    if allow_object_rules and isinstance(rules_raw, dict):
        normalized_rules = []
        for path, constraints in rules_raw.items():
            if not isinstance(path, str) or not path:
                raise AeonLoadError(f"Schema rule key must be a non-empty canonical path: {file_label}")
            if not isinstance(constraints, dict):
                raise AeonLoadError(f"Schema rule '{path}' must be an object of constraints: {file_label}")
            normalized_rules.append({"path": path, "constraints": project_constraints(constraints, file_label, path)})
    elif isinstance(rules_raw, list):
        normalized_rules = []
        for index, rule in enumerate(rules_raw):
            if not isinstance(rule, dict):
                raise AeonLoadError(f"Schema contract rule at index {index} is not an object: {file_label}")
            path = rule.get("path")
            selector = rule.get("selector")
            constraints = rule.get("constraints")
            has_path = isinstance(path, str) and bool(path)
            has_selector = isinstance(selector, str) and bool(selector)
            if not has_path and not has_selector:
                raise AeonLoadError(f"Schema contract rule at index {index} missing string 'path' or 'selector': {file_label}")
            if has_path and has_selector:
                raise AeonLoadError(f"Schema contract rule at index {index} must use either 'path' or 'selector': {file_label}")
            if not isinstance(constraints, dict):
                raise AeonLoadError(f"Schema contract rule at index {index} missing object 'constraints': {file_label}")
            owner = path if has_path else selector
            assert isinstance(owner, str)
            target = {"path": path} if has_path else {"selector": selector}
            normalized_rules.append({**target, "constraints": project_constraints(constraints, file_label, owner)})
    else:
        kind = "object or array" if allow_object_rules else "array"
        raise AeonLoadError(f"Schema contract field 'rules' must be {kind}: {file_label}")

    projected_datatype_rules: dict[str, object] | None = None
    if datatype_rules is not None:
        if not isinstance(datatype_rules, dict):
            raise AeonLoadError(f"Schema contract field 'datatype_rules' must be object<string, constraints>: {file_label}")
        projected_datatype_rules = {}
        for key, value in datatype_rules.items():
            if not isinstance(value, dict):
                raise AeonLoadError(f"Schema datatype rule '{key}' must be an object of constraints: {file_label}")
            projected_datatype_rules[key] = project_constraints(value, file_label, f"datatype_rules.{key}")

    result: dict[str, object] = {"rules": normalized_rules}
    if world is not None:
        result["world"] = world
    if reference_policy is not None:
        result["reference_policy"] = reference_policy
    if datatype_allowlist is not None:
        result["datatype_allowlist"] = datatype_allowlist
    if projected_datatype_rules is not None:
        result["datatype_rules"] = projected_datatype_rules
    return result


def project_constraints(constraints: dict[str, object], file_label: str, owner: str) -> dict[str, object]:
    projected = dict(constraints)
    for key in SELECTOR_COUNT_KEYS:
        if key in projected and selector_count(projected[key]) is None:
            raise AeonLoadError(f"{key} must be an integer from 0 through {SELECTOR_COUNT_MAX}: {file_label}")
    path_selector = projected.pop("reference_target_path", None)
    if path_selector is not None:
        if "reference_target_pattern" in projected:
            raise AeonLoadError(
                f"Schema rule '{owner}' cannot declare both 'reference_target_path' and 'reference_target_pattern': {file_label}"
            )
        if not isinstance(path_selector, str) or not path_selector:
            raise AeonLoadError(
                f"Schema rule '{owner}' field 'reference_target_path' must be a non-empty string: {file_label}"
            )
        projected["reference_target_pattern"] = reference_target_path_to_pattern(path_selector)
    return projected


def reference_target_path_to_pattern(selector: str) -> str:
    if "*" in selector:
        raise AeonLoadError(f"Unsupported reference_target_path selector: {selector}")
    return "^" + re.escape(selector) + "$"


def parse_document_path(path: str) -> list[str | int]:
    if not path.startswith("$."):
        raise ValueError(f"Unsupported document path: {path}")

    segments: list[str | int] = []
    index = 1
    while index < len(path):
        if path[index] == ".":
            if path.startswith('.["', index):
                segment, index = parse_quoted_segment(path, index + 3)
                segments.append(segment)
                continue
            match = re.match(r"\.([A-Za-z_][A-Za-z0-9_]*)", path[index:])
            if match is None:
                raise ValueError(f"Unsupported document path: {path}")
            segments.append(match.group(1))
            index += len(match.group(0))
            continue
        if path[index] == "[":
            end = path.find("]", index)
            if end == -1:
                raise ValueError(f"Unsupported document path: {path}")
            segments.append(int(path[index + 1:end], 10))
            index = end + 1
            continue
        raise ValueError(f"Unsupported document path: {path}")
    return segments


def parse_quoted_segment(path: str, start: int) -> tuple[str, int]:
    value_chars: list[str] = []
    index = start
    while index < len(path):
        char = path[index]
        if char == "\\":
            index += 1
            if index >= len(path):
                break
            value_chars.append(path[index])
            index += 1
            continue
        if char == '"' and index + 1 < len(path) and path[index + 1] == "]":
            return "".join(value_chars), index + 2
        value_chars.append(char)
        index += 1
    raise ValueError(f"Unsupported document path: {path}")
