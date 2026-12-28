from __future__ import annotations

import json
import re
from collections.abc import Iterator
from dataclasses import field

from ._compat import dataclass
from ._radix import radix_digit_value, resolve_radix_base_from_datatype
from .sansa import parse_address as parse_sansa_address, resolve_consumer_address as resolve_sansa_address
from .sansa import render_address as render_sansa_address, resolve_address as resolve_property_address
from ._sansa_properties import valid_limit as valid_property_limit
from ._sansa_properties import SansaPropertyAccessError


KNOWN_CONSTRAINT_KEYS = {
    "required",
    "find_at_least",
    "find_at_most",
    "kind",
    "number_form",
    "integral",
    "any_of",
    "nullable",
    "allow_infinity",
    "allow_nan",
    "null_value",
    "null_values",
    "toggle_pair",
    "reference",
    "reference_kind",
    "reference_target_pattern",
    "resolve_reference_form",
    "container_kind",
    "length_exact",
    "min_children",
    "max_children",
    "sign",
    "min_digits",
    "max_digits",
    "radix",
    "allow_unspecified_radix",
    "min_value",
    "max_value",
    "min_length",
    "max_length",
    "temporal_max_second",
    "temporal_max_fraction_digits",
    "temporal_min_year",
    "temporal_max_year",
    "temporal_context_policy",
    "pattern",
    "datatype",
    "attributes",
    "closed_attributes",
}

SELECTOR_COUNT_MAX = 2_147_483_647
SELECTOR_COUNT_KEYS = ("find_at_least", "find_at_most")

MAX_SCHEMA_REGEX_LENGTH = 512
PORTABLE_REGEX_ESCAPES = set("0bBdDfnrsStvwW\\^$.|?*+()[]{}-")
RESOURCE_POLICY_KEYS = {
    "max_events",
    "max_rules",
    "max_any_of_cases",
    "max_schema_depth",
    "max_path_length",
    "max_reference_resolution_steps",
    "max_selector_expansions",
    "max_identity_inspections",
    "max_property_inspections",
    "max_string_length_default",
    "max_container_children_default",
}
DEFAULT_RESOURCE_POLICY = {
    "max_events": 100_000,
    "max_rules": 10_000,
    "max_any_of_cases": 64,
    "max_schema_depth": 64,
    "max_path_length": 4_096,
    "max_reference_resolution_steps": 64,
    "max_selector_expansions": 100_000,
    "max_identity_inspections": 10_000,
    "max_property_inspections": 10_000,
    "max_string_length_default": 10_000_000,
    "max_container_children_default": 1_000_000,
}

STRING_LIKE_VALUE_TYPES = {
    "StringLiteral",
    "ProseLiteral",
    "TrimtickLiteral",
    "SeparatorLiteral",
    "SymbolicLiteral",
    "HexLiteral",
    "EncodingLiteral",
    "NullLiteral",
    "DateLiteral",
    "TimeLiteral",
    "DateTimeLiteral",
    "WTCDateTimeLiteral",
}


def _is_regex_quantifier_start(pattern: str, index: int) -> bool:
    return index < len(pattern) and pattern[index] in "*+{"


def _has_nested_quantified_group(pattern: str) -> bool:
    stack: list[dict[str, bool]] = []
    escaped = False
    in_class = False

    for index, char in enumerate(pattern):
        if escaped:
            escaped = False
            continue
        if char == "\\":
            escaped = True
            continue
        if char == "[":
            in_class = True
            continue
        if char == "]" and in_class:
            in_class = False
            continue
        if in_class:
            continue
        if char == "(":
            stack.append({"inner": False})
            continue
        if char == ")":
            group = stack.pop() if stack else None
            if group is None:
                continue
            if group["inner"] and _is_regex_quantifier_start(pattern, index + 1):
                return True
            if stack and _is_regex_quantifier_start(pattern, index + 1):
                stack[-1]["inner"] = True
            continue
        if stack and _is_regex_quantifier_start(pattern, index):
            stack[-1]["inner"] = True

    return False


def _portable_pattern_problem(pattern: str) -> str | None:
    if len(pattern) > MAX_SCHEMA_REGEX_LENGTH:
        return f"regex exceeds {MAX_SCHEMA_REGEX_LENGTH} characters"

    stack: list[str] = []
    escaped = False
    in_class = False
    for index, char in enumerate(pattern):
        if escaped:
            if re.fullmatch(r"[1-9]", char):
                return "backreferences are not part of the AEOS portable pattern profile"
            if char in {"p", "P"} and index + 1 < len(pattern) and pattern[index + 1] == "{":
                return "Unicode property escapes are not part of the AEOS portable pattern profile"
            if char == "k" and index + 1 < len(pattern) and pattern[index + 1] == "<":
                return "named backreferences are not part of the AEOS portable pattern profile"
            if re.fullmatch(r"[A-Za-z0-9]", char) and char not in PORTABLE_REGEX_ESCAPES:
                return f"unsupported escape sequence \\{char}"
            escaped = False
            continue
        if char == "\\":
            escaped = True
            continue
        if in_class:
            if char == "]":
                in_class = False
            continue
        if char == "[":
            in_class = True
            continue
        if char == "(":
            if index + 1 < len(pattern) and pattern[index + 1] == "?":
                if index + 2 >= len(pattern) or pattern[index + 2] != ":":
                    return "lookaround, named groups, and inline regex flags are not part of the AEOS portable pattern profile"
            stack.append("(")
            continue
        if char == ")":
            if not stack:
                return "unmatched closing group"
            stack.pop()

    if escaped:
        return "trailing escape"
    if in_class:
        return "unterminated character class"
    if stack:
        return "unterminated group"
    if _has_nested_quantified_group(pattern):
        return "regex contains a nested quantified group"
    try:
        re.compile(pattern)
    except re.error:
        return "regex is not valid portable syntax"
    return None


ERROR_CODES = {
    "duplicate_binding": "duplicate_binding",
    "rule_missing_path": "rule_missing_path",
    "duplicate_rule_path": "duplicate_rule_path",
    "selector_cardinality_mismatch": "selector_cardinality_mismatch",
    "unknown_constraint_key": "unknown_constraint_key",
    "invalid_schema_policy": "invalid_schema_policy",
    "invalid_reference_constraint": "invalid_reference_constraint",
    "missing_required_field": "missing_required_field",
    "kind_mismatch": "kind_mismatch",
    "datatype_mismatch": "datatype_mismatch",
    "reference_required": "reference_required",
    "reference_forbidden": "reference_forbidden",
    "reference_kind_mismatch": "reference_kind_mismatch",
    "reference_target_mismatch": "reference_target_mismatch",
    "wrong_container_kind": "WRONG_CONTAINER_KIND",
    "tuple_arity_mismatch": "TUPLE_ARITY_MISMATCH",
    "tuple_element_kind_mismatch": "tuple_element_kind_mismatch",
    "container_cardinality_mismatch": "container_cardinality_mismatch",
    "null_value_mismatch": "null_value_mismatch",
    "toggle_pair_mismatch": "toggle_pair_mismatch",
    "invalid_index_format": "invalid_index_format",
    "numeric_form_violation": "numeric_form_violation",
    "string_length_violation": "string_length_violation",
    "pattern_mismatch": "pattern_mismatch",
    "temporal_field_constraint_mismatch": "temporal_field_constraint_mismatch",
    "temporal_context_conflict": "temporal_context_conflict",
    "constraint_inapplicable": "constraint_inapplicable",
    "datatype_allowlist_reject": "datatype_allowlist_reject",
    "trailing_separator_delimiter": "trailing_separator_delimiter",
    "unexpected_binding": "unexpected_binding",
    "unexpected_attribute_entry": "unexpected_attribute_entry",
}


@dataclass(slots=True)
class DiagContext:
    errors: list[dict[str, object]]
    warnings: list[dict[str, object]]
    # An alias and its resolved target may have distinct entries at the same path.
    checked_attributes: set[tuple[str, int]] = field(default_factory=set)
    # Datatype defaults can revisit the same entry and child rule through
    # multiple alternatives. Share pure results, even across rejected probes.
    attribute_cache: dict[
        tuple[str, int, int],
        tuple[list[dict[str, object]], list[dict[str, object]], set[tuple[str, int]]],
    ] = field(default_factory=dict)

    def attribute_probe(self) -> DiagContext:
        return DiagContext(errors=[], warnings=[], attribute_cache=self.attribute_cache)


def validate(aes: list[dict[str, object]], schema: dict[str, object], options: dict[str, object] | None = None) -> dict[str, object]:
    return _validate(aes, schema, options, False)


def _validate(aes, schema, options, property_topology, portable_records=None):
    opts = options or {}
    trailing_policy = str(opts.get("trailingSeparatorDelimiterPolicy", "off"))
    ctx = DiagContext(errors=[], warnings=[])
    resource_policy = resolve_resource_policy(schema.get("resource_policy"), opts.get("resourcePolicy"), ctx)
    if len(aes) > resource_policy["max_events"]:
        emit_resource_error(ctx, "$", f"AES event count {len(aes)} exceeds max_events {resource_policy['max_events']}")
    rules = schema.get("rules")
    if isinstance(rules, list) and len(rules) > resource_policy["max_rules"]:
        emit_resource_error(ctx, "$", f"Schema rule count {len(rules)} exceeds max_rules {resource_policy['max_rules']}")
    inspect_schema_resource_shape(schema, resource_policy, ctx)
    if ctx.errors:
        return {"ok": False, "errors": ctx.errors, "warnings": ctx.warnings, "guarantees": {}}

    seen: dict[str, object] = {}
    bound_paths: set[str] = set()
    events_by_path: dict[str, dict[str, object]] = {}
    container_arity: dict[str, int] = {}

    for event in aes:
        path_str = format_canonical_path(event.get("path"))
        if len(path_str) > resource_policy["max_path_length"]:
            emit_resource_error(ctx, path_str, f"Path length {len(path_str)} exceeds max_path_length {resource_policy['max_path_length']}", to_span_tuple(event.get("span")))
        for segment in event.get("path", {}).get("segments", []) if isinstance(event.get("path"), dict) else []:
            if isinstance(segment, dict) and segment.get("type") == "index":
                idx = segment.get("index")
                if not isinstance(idx, int) or idx < 0:
                    emit_error(ctx, create_diag(path_str, to_span_tuple(event.get("span")), f"Invalid index segment format at {path_str}", ERROR_CODES["invalid_index_format"]))

        if path_str in seen:
            emit_error(ctx, create_diag(path_str, to_span_tuple(event.get("span")), f"Duplicate binding: {path_str}", ERROR_CODES["duplicate_binding"]))
        else:
            seen[path_str] = event.get("span")
            bound_paths.add(path_str)
            value = event.get("value")
            if isinstance(value, dict) and isinstance(value.get("type"), str):
                info = {
                    "property_tag": value.get("tag") if value.get("type") == "NodeLiteral" else None,
                    "type": value.get("type"),
                    "raw": value.get("raw", "") if isinstance(value.get("raw", ""), str) else "",
                    "value": value.get("value", "") if isinstance(value.get("value", ""), str) else "",
                    "span": to_span_tuple(event.get("span")),
                    "datatype": event.get("datatype") if isinstance(event.get("datatype"), str) else None,
                    "structuralId": event.get("structuralId"),
                    "reference_path": value.get("path") if isinstance(value.get("path"), list) else None,
                    "attributes": build_attribute_info_map(event.get("annotations"), value),
                }
                events_by_path[path_str] = info
                hydrate_attribute_info_events(path_str, info.get("attributes"), events_by_path)
                if value.get("type") in {"TupleLiteral", "ListLiteral", "ListNode"} and isinstance(value.get("elements"), list):
                    elements = value.get("elements")
                    assert isinstance(elements, list)
                    container_arity[path_str] = len(elements)
                    if len(elements) > resource_policy["max_container_children_default"]:
                        emit_resource_error(ctx, path_str, f"Container child count {len(elements)} exceeds max_container_children_default {resource_policy['max_container_children_default']}", to_span_tuple(event.get("span")))
                    hydrate_indexed_fallback(path_str, value, to_span_tuple(event.get("span")), events_by_path)
                elif value.get("type") == "ObjectNode" and isinstance(value.get("bindings"), list):
                    bindings = value.get("bindings", [])
                    container_arity[path_str] = len(bindings)
                    if len(bindings) > resource_policy["max_container_children_default"]:
                        emit_resource_error(ctx, path_str, f"Container child count {len(bindings)} exceeds max_container_children_default {resource_policy['max_container_children_default']}", to_span_tuple(event.get("span")))
                elif value.get("type") == "NodeLiteral" and isinstance(value.get("children"), list):
                    children = value.get("children", [])
                    container_arity[path_str] = len(children)
                    if len(children) > resource_policy["max_container_children_default"]:
                        emit_resource_error(ctx, path_str, f"Container child count {len(children)} exceeds max_container_children_default {resource_policy['max_container_children_default']}", to_span_tuple(event.get("span")))

    bound_paths.update(events_by_path.keys())

    for path_str, info in events_by_path.items():
        enforce_string_length_resource_budget(info, path_str, resource_policy, ctx)

    if trailing_policy != "off":
        for event in aes:
            value = event.get("value")
            if not isinstance(value, dict) or value.get("type") != "SeparatorLiteral":
                continue
            payload = value.get("value")
            if not isinstance(payload, str) or not payload:
                continue
            separators = decode_separator_chars(event.get("datatype") if isinstance(event.get("datatype"), str) else None)
            if not separators:
                continue
            last_char = payload[-1]
            if last_char not in separators:
                continue
            diag = create_diag(format_canonical_path(event.get("path")), to_span_tuple(event.get("span")), f"Separator literal payload ends with declared separator '{last_char}'", ERROR_CODES["trailing_separator_delimiter"])
            if trailing_policy == "warn":
                emit_warning(ctx, diag)
            else:
                emit_error(ctx, diag)

    error_count_before_schema_index = len(ctx.errors)
    rule_index = build_rule_index(schema, ctx)
    if len(ctx.errors) > error_count_before_schema_index:
        return {"ok": False, "errors": ctx.errors, "warnings": ctx.warnings, "guarantees": {}}
    identity_state = {"limit": resource_policy["max_identity_inspections"], "counter": {"inspections": 0}, "cache": {}, "namespace": None,
                      "property_topology": property_topology,
                      "original_paths": frozenset(record["path"] for record in portable_records if isinstance(record.get("path"), str)) if portable_records is not None else None, "property_limit": resource_policy["max_property_inspections"],
                      "property_counter": {"inspections": 0}, "property_namespace": None,
                      "property_selectors": set(), "rule_batches": [{}],
                      "selector_check_errors": 0}
    expansion_budget = {"count": 0}
    planned_matches = {}
    expanded_rule_index = expand_selector_rules(rule_index, schema, events_by_path, ctx, resource_policy, expansion_budget, identity_state, planned_matches)
    if expansion_budget.get("incomplete_candidate"):
        return {"ok": False, "errors": ctx.errors, "warnings": ctx.warnings, "guarantees": {}}
    check_presence(expanded_rule_index, bound_paths, ctx)
    attribute_ctx = DiagContext(errors=[], warnings=[])
    checked_batches = prepare_rule_batches(
        identity_state.pop("rule_batches"), expanded_rule_index, schema, events_by_path, resource_policy, ctx, attribute_ctx,
    )
    for rules, events in checked_batches:
        check_datatypes(rules, events, ctx)
    for rules, events in checked_batches:
        check_kinds(rules, events, ctx, checked_batches[0][1])

    # Complete each phase across overlapping rules before advancing.
    for selected_rule_index, effective_events_by_path in checked_batches:
        for path, rule in selected_rule_index.items():
            constraints = rule.get("constraints", {})
            event = effective_events_by_path.get(path)
            expected_container = constraints.get("container_kind")
            if expected_container is not None and event is not None:
                actual_kind = event.get("type")
                ok = expected_container == "list" and actual_kind in {"ListLiteral", "ListNode"} or expected_container == "tuple" and actual_kind == "TupleLiteral"
                if not ok:
                    emit_error(ctx, create_diag(path, event.get("span"), f"Container kind mismatch: expected {expected_container}, got {actual_kind}", ERROR_CODES["wrong_container_kind"]))
    for selected_rule_index, _ in checked_batches:
        for path, rule in selected_rule_index.items():
            constraints = rule.get("constraints", {})
            expected_length = constraints.get("length_exact") if isinstance(constraints, dict) else None
            min_children = constraints.get("min_children") if isinstance(constraints, dict) else None
            max_children = constraints.get("max_children") if isinstance(constraints, dict) else None
            actual_length = container_arity.get(path)
            if isinstance(expected_length, int) and actual_length is not None and actual_length != expected_length:
                emit_error(ctx, create_diag(path, events_by_path.get(path, {}).get("span"), f"Tuple/List arity mismatch: expected {expected_length}, got {actual_length}", ERROR_CODES["tuple_arity_mismatch"]))
            if isinstance(min_children, int) and actual_length is not None and actual_length < min_children:
                emit_error(ctx, create_diag(path, events_by_path.get(path, {}).get("span"), f"Container cardinality mismatch: expected at least {min_children}, got {actual_length}", ERROR_CODES["container_cardinality_mismatch"]))
            if isinstance(max_children, int) and actual_length is not None and actual_length > max_children:
                emit_error(ctx, create_diag(path, events_by_path.get(path, {}).get("span"), f"Container cardinality mismatch: expected at most {max_children}, got {actual_length}", ERROR_CODES["container_cardinality_mismatch"]))

    for selected_rule_index, effective_events_by_path in checked_batches:
        check_literal_lexical_constraints(selected_rule_index, effective_events_by_path, ctx)
    for selected_rule_index, effective_events_by_path in checked_batches:
        check_numeric_form(selected_rule_index, effective_events_by_path, ctx)
    for selected_rule_index, effective_events_by_path in checked_batches:
        check_string_form(selected_rule_index, effective_events_by_path, ctx)
    for selected_rule_index, effective_events_by_path in checked_batches:
        check_patterns(selected_rule_index, effective_events_by_path, ctx)
    ctx.errors.extend(attribute_ctx.errors)
    check_world_policy(schema, aes, bound_paths, events_by_path, ctx, identity_state, planned_matches)

    if ctx.errors:
        return {
            "ok": False,
            "errors": ctx.errors,
            "warnings": ctx.warnings,
            "guarantees": {},
        }

    guarantees = build_guarantees(bound_paths, events_by_path)
    return {
        "ok": True,
        "errors": [],
        "warnings": ctx.warnings,
        "guarantees": guarantees,
    }


def validate_events(events: list[dict[str, object]], schema: dict[str, object], options: dict[str, object] | None = None) -> dict[str, object]:
    normalized: list[dict[str, object]] = []
    for event in events:
        path = event.get("path")
        if not isinstance(path, str):
            continue
        normalized.append({**event, "path": canonical_path_to_json(path)})
    return validate(normalized, schema, options)


def validate_telex(
    source: str,
    schema: dict[str, object],
    options: dict[str, object] | None = None,
    *,
    limits: object = None,
    registered_fields: list[str] | None = None,
) -> dict[str, object]:
    """Decode portable Telex and apply an AEOS schema to its body plane."""

    from .telex import TelexSyntaxError, parse_telex, validate_telex_records as validate_portable

    try:
        parsed = parse_telex(source, limits)
    except TelexSyntaxError as error:
        return {
            "ok": False,
            "errors": [{"path": "$", "span": None, "message": str(error), "phase": "telex_decode", "code": error.code}],
            "warnings": [],
            "guarantees": {},
        }
    portable = validate_portable(
        parsed.records,
        profile=parsed.profile,
        projection=parsed.projection,
        limits=limits,
        registered_fields=registered_fields or [],
    )
    if not portable["valid"]:
        return {
            "ok": False,
            "errors": [
                {
                    "path": diagnostic.get("path") or "$",
                    "span": None,
                    "message": diagnostic["message"],
                    "phase": "aes_validation",
                    "code": diagnostic["code"],
                }
                for diagnostic in portable["diagnostics"]
            ],
            "warnings": [],
            "guarantees": {},
        }
    return validate_telex_records(parsed.records, schema, options)


def validate_telex_records(
    records: list[dict[str, object]],
    schema: dict[str, object],
    options: dict[str, object] | None = None,
) -> dict[str, object]:
    """Apply AEOS to decoded portable AES records without reparsing AEON."""

    return _validate(portable_records_to_aeos(records), schema, options, True, records)


def portable_records_to_aeos(records: list[dict[str, object]]) -> list[dict[str, object]]:
    """Restore portable records to the legacy event shape consumed by AEOS."""

    from .telex import parse_canonical_path

    body: list[tuple[str, dict[str, object]]] = []
    attributes = []
    children_by_parent = {}
    for record in records:
        address = record.get("path")
        if not isinstance(address, str):
            continue
        details = parse_canonical_path(address)
        if details.segments and details.segments[-1][0] == "attribute":
            attributes.append((address, record, details))
            continue
        event = _portable_aeos_event(record, details)
        body.append((address, event))
        if len(details.segments) > 1:
            children_by_parent.setdefault(details.prefixes[-2], []).append(
                (details.segments[-1], address, event["value"])
            )

    by_address = {address: event for address, event in body}
    attributes.sort(key=lambda item: len(item[0]))
    for address, record, details in attributes:
        owner = details.prefixes[-2]
        key = str(details.segments[-1][1])
        event = by_address.get(owner)
        if event is not None:
            # Index actual supplied attribute entries as owners too. A missing
            # intermediate owner must not hide a real descendant in a scaffold.
            entry = _portable_attribute_entry(record)
            event["annotations"][key] = entry
            by_address[address] = entry
            continue
        # Preserve actual partial-stream attributes without fabricating owner values.
        event = _portable_aeos_event(record, details)
        body.append((address, event))
        by_address[address] = event

    for address, event in by_address.items():
        value = event["value"]
        kind = value.get("type")
        children = children_by_parent.get(address, [])
        if kind == "ObjectNode":
            value["bindings"] = [{"path": child} for (role, _), child, _ in children if role == "member"]
        elif kind in {"ListNode", "TupleLiteral", "NodeLiteral"}:
            indexed = [(key, child) for (role, key), _, child in children if role == "index"]
            indexed.sort(key=lambda item: item[0])
            value["children" if kind == "NodeLiteral" else "elements"] = [child for _, child in indexed]
    return [event for _, event in body]


def _portable_aeos_event(record, details):
    return {
        "path": {"segments": [{"type": "root"}, *[_portable_aeos_segment(segment) for segment in details.segments]]},
        "key": str(details.segments[-1][1]) if details.segments else "",
        **_portable_attribute_entry(record),
        "span": _portable_span(record.get("span")),
    }


def _portable_aeos_segment(segment: tuple[str, str | int]) -> dict[str, object]:
    kind, value = segment
    if kind == "index":
        return {"type": "index", "index": int(value)}
    return {"type": "attribute" if kind == "attribute" else "member", "key": str(value)}


def _portable_aeos_value(record: dict[str, object]) -> dict[str, object]:
    kind = str(record.get("kind", ""))
    raw = record.get("value") if isinstance(record.get("value"), str) else ""
    value: object = raw
    if kind == "BooleanLiteral":
        value = raw == "true"
    elif kind == "NullLiteral":
        value = {"mode": "reserved" if raw in {"none", "notSet", "notApplicable", "tombstone"} else "reason", "value": raw}
    result: dict[str, object] = {"type": kind, "raw": raw, "value": value}
    if kind == "NodeLiteral":
        result["tag"] = record.get("tag")
    if kind in {"CloneReference", "PointerReference"}:
        from .telex import parse_canonical_path

        result["path"] = [
            int(segment[1]) if segment[0] == "index" else {"type": "attr", "key": segment[1]} if segment[0] == "attribute" else str(segment[1])
            for segment in parse_canonical_path(raw).segments
        ]
    return result


def _portable_attribute_entry(record):
    return {
        "structuralId": record.get("identity") if isinstance(record.get("identity"), str) else None,
        "datatype": _portable_datatype(record),
        "value": _portable_aeos_value(record),
        "annotations": {},
    }


def _portable_datatype(record: dict[str, object]) -> str | None:
    if not isinstance(record.get("datatype"), str):
        return None
    from .telex import format_datatype_descriptor

    descriptor = {
        key: record[key]
        for key in ("datatype", "generics", "clarifiers")
        if key in record
    }
    return format_datatype_descriptor(descriptor)


def _portable_span(value: object) -> list[int] | None:
    if not isinstance(value, str) or re.fullmatch(r"[0-9]+:[0-9]+", value) is None:
        return None
    start, end = value.split(":", 1)
    return [int(start), int(end)]


def emit_resource_error(ctx: DiagContext, path: str, message: str, span: tuple[int, int] | None = None) -> None:
    emit_error(ctx, create_diag(path, span, message, ERROR_CODES["invalid_schema_policy"]))


def string_like_payload_length(info: dict[str, object]) -> int | None:
    if info.get("type") not in STRING_LIKE_VALUE_TYPES:
        return None
    value = info.get("value")
    raw = info.get("raw")
    payload = value if isinstance(value, str) and value else raw
    return len(payload) if isinstance(payload, str) else 0


def enforce_string_length_resource_budget(info: dict[str, object], path: str, policy: dict[str, int], ctx: DiagContext) -> None:
    payload_length = string_like_payload_length(info)
    if payload_length is not None and payload_length > policy["max_string_length_default"]:
        emit_resource_error(
            ctx,
            path,
            f"String-like payload length {payload_length} exceeds max_string_length_default {policy['max_string_length_default']}",
            info.get("span") if isinstance(info.get("span"), tuple) else None,
        )
    attributes = info.get("attributes")
    if isinstance(attributes, dict):
        for key, attribute in attributes.items():
            if isinstance(attribute, dict):
                enforce_string_length_resource_budget(attribute, f"{path}.@.{key}", policy, ctx)


def normalize_resource_policy(policy: object, source: str, ctx: DiagContext) -> dict[str, int]:
    if policy is None:
        return {}
    if not isinstance(policy, dict):
        emit_resource_error(ctx, "$", f"{source} resource policy must be an object")
        return {}
    normalized: dict[str, int] = {}
    for key, value in policy.items():
        if key not in RESOURCE_POLICY_KEYS:
            emit_resource_error(ctx, "$", f"Unknown {source} resource policy key: {key}")
            continue
        if key == "max_property_inspections":
            if not valid_property_limit(value):
                emit_resource_error(ctx, "$", f"{source} resource policy max_property_inspections must be an integer in0..1000000")
                continue
            normalized[str(key)] = int(value)
            continue
        if not isinstance(value, int) or value < 0 or key == "max_identity_inspections" and (type(value) is not int or value > 9_007_199_254_740_991):
            emit_resource_error(ctx, "$", f"{source} resource policy {key} must be a non-negative integer")
            continue
        normalized[str(key)] = value
    return normalized


def resolve_resource_policy(schema_policy: object, option_policy: object, ctx: DiagContext) -> dict[str, int]:
    return {
        **DEFAULT_RESOURCE_POLICY,
        **normalize_resource_policy(schema_policy, "schema", ctx),
        **normalize_resource_policy(option_policy, "option", ctx),
    }


def inspect_schema_resource_shape(schema: dict[str, object], policy: dict[str, int], ctx: DiagContext) -> None:
    rules = schema.get("rules")
    if isinstance(rules, list):
        for rule in rules:
            if not isinstance(rule, dict):
                continue
            rule_path = rule.get("path") if isinstance(rule.get("path"), str) and rule.get("path") else rule.get("selector")
            path = rule_path if isinstance(rule_path, str) and rule_path else "$"
            if len(path) > policy["max_path_length"]:
                emit_resource_error(ctx, path, f"Rule path length {len(path)} exceeds max_path_length {policy['max_path_length']}")
            constraints = rule.get("constraints")
            if isinstance(constraints, dict):
                inspect_constraint_resource_shape(constraints, path, 1, policy, ctx)
    datatype_rules = schema.get("datatype_rules")
    if isinstance(datatype_rules, dict):
        for datatype, constraints in datatype_rules.items():
            if isinstance(constraints, dict):
                inspect_constraint_resource_shape(constraints, f"datatype_rules.{datatype}", 1, policy, ctx)


def inspect_constraint_resource_shape(constraints: dict[str, object], path: str, depth: int, policy: dict[str, int], ctx: DiagContext) -> None:
    if depth > policy["max_schema_depth"]:
        emit_resource_error(ctx, path, f"Schema constraint depth exceeds max_schema_depth {policy['max_schema_depth']}")
        return
    any_of = constraints.get("any_of")
    if isinstance(any_of, list):
        if len(any_of) > policy["max_any_of_cases"]:
            emit_resource_error(ctx, path, f"any_of case count {len(any_of)} exceeds max_any_of_cases {policy['max_any_of_cases']}")
        for index, branch in enumerate(any_of):
            if isinstance(branch, dict):
                inspect_constraint_resource_shape(branch, f"{path}.any_of[{index}]", depth + 1, policy, ctx)
    attributes = constraints.get("attributes")
    if isinstance(attributes, dict):
        for key, child in attributes.items():
            if isinstance(child, dict):
                inspect_constraint_resource_shape(child, f"{path}.@.{key}", depth + 1, policy, ctx)


def build_rule_index(schema: dict[str, object], ctx: DiagContext) -> dict[str, dict[str, object]]:
    index: dict[str, dict[str, object]] = {}
    reference_policy = schema.get("reference_policy")
    if reference_policy is not None and reference_policy not in {"allow", "forbid"}:
        emit_error(ctx, create_diag("$", None, f"Invalid schema reference_policy: {reference_policy}", ERROR_CODES["invalid_reference_constraint"]))
    datatype_allowlist = schema.get("datatype_allowlist")
    allowlist = datatype_allowlist if isinstance(datatype_allowlist, list) else None
    datatype_rules = schema.get("datatype_rules")
    if datatype_rules is not None and not isinstance(datatype_rules, dict):
        emit_error(ctx, create_diag("datatype_rules", None, "datatype_rules must be an object", ERROR_CODES["unknown_constraint_key"]))
    elif isinstance(datatype_rules, dict):
        for datatype, constraints in datatype_rules.items():
            rule_path = f"datatype_rules.{datatype}"
            if not isinstance(constraints, dict):
                emit_error(ctx, create_diag(rule_path, None, f"Invalid datatype rule for path: {rule_path}", ERROR_CODES["unknown_constraint_key"]))
                continue
            validate_constraint_tree(schema, rule_path, constraints, ctx)
    rules = schema.get("rules")
    if not isinstance(rules, list):
        return index
    for rule in rules:
        if not isinstance(rule, dict):
            continue
        path = rule.get("path")
        selector = rule.get("selector")
        constraints = rule.get("constraints")
        has_path = isinstance(path, str) and len(path) > 0
        has_selector = isinstance(selector, str) and len(selector) > 0
        if not has_path and not has_selector:
            emit_error(ctx, create_diag("<unknown>", None, 'Rule missing required "path" field', ERROR_CODES["rule_missing_path"]))
            continue
        if has_path and has_selector:
            emit_error(ctx, create_diag("<unknown>", None, 'Rule must provide either "path" or "selector", not both', ERROR_CODES["rule_missing_path"]))
            continue
        if has_path and "[*]" in path:
            emit_error(ctx, create_diag(path, None, f"Legacy indexed wildcard paths are not supported; use a SANSA selector with .* instead: {path}", ERROR_CODES["invalid_schema_policy"]))
            continue
        if has_selector and "[*]" in selector:
            emit_error(ctx, create_diag(selector, None, f"Legacy indexed wildcard selectors are not supported; use SANSA .* instead: {selector}", ERROR_CODES["invalid_schema_policy"]))
            continue
        if has_path and ("\\" in path or "&" in path):
            parsed_path = parse_sansa_address(path)
            if parsed_path.get("ok") and any(s.get("type") in {"childIdentity", "propertyFilter"} for s in parsed_path["address"]["selectors"]):
                emit_error(ctx, create_diag(path, None, "Non-structural selectors are not admitted in AEOS path rules", ERROR_CODES["invalid_schema_policy"]))
                continue
        if path in index:
            emit_error(ctx, create_diag(path, None, f"Duplicate rule for path: {path}", ERROR_CODES["duplicate_rule_path"]))
            continue
        if not isinstance(constraints, dict):
            constraints = {}
            rule["constraints"] = constraints
        rule_path = path if has_path else selector
        assert isinstance(rule_path, str)
        if not has_path:
            validate_constraint_tree(schema, rule_path, constraints, ctx, selector_rule=True)
            continue
        if not validate_constraint_tree(schema, path, constraints, ctx):
            continue
        datatype = constraints.get("datatype")
        if allowlist is not None and isinstance(datatype, str) and datatype not in allowlist:
            emit_error(ctx, create_diag(path, None, f"Datatype '{datatype}' not allowed by schema datatype_allowlist", ERROR_CODES["datatype_allowlist_reject"]))
        index[path] = rule
    return index


def selector_count(value: object) -> int | None:
    if type(value) in {int, float} and 0 <= value <= SELECTOR_COUNT_MAX and value == int(value):
        return int(value)
    return None


def is_selector_count_literal(raw: str) -> bool:
    raw = raw.replace("_", "")
    try:
        count = selector_count(float(raw))
    except ValueError:
        return False
    return count is not None and compare_decimal_literals(raw, str(count)) == 0


def invalid_json_selector_counts(source: str, schema: dict[str, object], *, envelope: bool = False):
    rules = schema.get("rules")
    if not isinstance(rules, list):
        return
    numbers = []
    for index, rule in enumerate(rules):
        constraints = rule.get("constraints") if isinstance(rule, dict) else None
        if isinstance(constraints, dict):
            for key in SELECTOR_COUNT_KEYS:
                value = constraints.get(key)
                if type(value) is float and selector_count(value) is not None:
                    numbers.append((index, key))
    if not numbers:
        return
    raw = json.loads(source, parse_float=str)
    raw_rules = (raw["schema"] if envelope else raw)["rules"]
    for index, key in numbers:
        if not is_selector_count_literal(raw_rules[index]["constraints"][key]):
            yield index, key


def required_selector_parts(selector: str) -> tuple[str, str, str] | None:
    parsed = parse_sansa_address(selector)
    if not parsed.get("ok") or parsed["address"]["root"]["kind"] != "absolute":
        return None
    address = parsed["address"]
    steps = address["selectors"]
    split = len(steps)
    while split and steps[split - 1]["type"] in {"member", "position", "attributeSpace"}:
        split -= 1
    if split == 0 or split == len(steps) or steps[-1]["type"] == "attributeSpace":
        return None
    prefix = render_sansa_address({**address, "selectors": steps[:split], "isExact": False})
    suffix = []
    for step in steps[split:]:
        if step["type"] == "member":
            suffix.append(format_sansa_member_selector(step["name"]))
        elif step["type"] == "position":
            suffix.append(f"[{step['index']}]")
        else:
            suffix.append(".@")
    return prefix, "".join(suffix), steps[split]["type"]


def admits_required_child(kind: object, child_space: str) -> bool:
    if child_space == "member":
        return kind == "ObjectNode"
    if child_space == "position":
        return kind in ("ListNode", "ListLiteral", "TupleLiteral", "NodeLiteral")
    return child_space == "attributeSpace"


def validate_constraint_tree(schema: dict[str, object], path: str, constraints: dict[str, object], ctx: DiagContext, *, selector_rule: bool = False) -> bool:
    each = selector_rule and is_per_parent_rule(constraints)
    if each or any(key in constraints for key in SELECTOR_COUNT_KEYS):
        bounds = [selector_count(constraints[key]) if key in constraints else default
                  for key, default in zip(SELECTOR_COUNT_KEYS, (0, SELECTOR_COUNT_MAX))]
        if (not selector_rule or None in bounds or bounds[0] > bounds[1]
                or (each and required_selector_parts(path) is None)):
            emit_error(ctx, create_diag(path, None, "Invalid selector required suffix or match bounds", ERROR_CODES["invalid_schema_policy"]))
            return False
    if any(key not in KNOWN_CONSTRAINT_KEYS for key in constraints.keys()):
        emit_error(ctx, create_diag(path, None, f"Unknown constraint key in rule for path: {path}", ERROR_CODES["unknown_constraint_key"]))
        return False
    kind = constraints.get("kind")
    if "kind" in constraints and (not isinstance(kind, str) or not kind or kind in ("IntegerLiteral", "FloatLiteral")):
        emit_error(ctx, create_diag(path, None, f"Invalid representation kind for path {path}", ERROR_CODES["invalid_schema_policy"]))
        return False
    for key, allowed in (("container_kind", ("list", "tuple")), ("number_form", ("integer", "decimal", "exponent"))):
        if key in constraints and constraints[key] not in allowed:
            emit_error(ctx, create_diag(path, None, f"Invalid {key} for path {path}", ERROR_CODES["invalid_schema_policy"]))
            return False
    if "integral" in constraints and not isinstance(constraints["integral"], bool):
        emit_error(ctx, create_diag(path, None, f"integral must be boolean for path {path}", ERROR_CODES["invalid_schema_policy"]))
        return False
    if not validate_reference_constraints(schema, path, constraints, ctx):
        return False
    pattern = constraints.get("pattern")
    if pattern is not None:
        if not isinstance(pattern, str):
            emit_error(ctx, create_diag(path, None, f"Invalid pattern constraint for path {path}: {pattern}", ERROR_CODES["unknown_constraint_key"]))
            return False
        problem = _portable_pattern_problem(pattern)
        if problem is not None:
            emit_error(ctx, create_diag(path, None, f"Invalid pattern regex for path {path}: {problem}", ERROR_CODES["unknown_constraint_key"]))
            return False
    allow_unspecified_radix = constraints.get("allow_unspecified_radix")
    if allow_unspecified_radix is not None and not isinstance(allow_unspecified_radix, bool):
        emit_error(ctx, create_diag(path, None, f"allow_unspecified_radix must be boolean for path {path}", ERROR_CODES["unknown_constraint_key"]))
        return False
    for key in ("required", "nullable", "allow_infinity", "allow_nan", "resolve_reference_form", "closed_attributes"):
        value = constraints.get(key)
        if value is not None and not isinstance(value, bool):
            emit_error(ctx, create_diag(path, None, f"{key} must be boolean for path {path}", ERROR_CODES["unknown_constraint_key"]))
            return False
    for key in ("null_value", "sign", "datatype", "temporal_context_policy"):
        value = constraints.get(key)
        if value is not None and not isinstance(value, str):
            emit_error(ctx, create_diag(path, None, f"{key} must be string for path {path}", ERROR_CODES["unknown_constraint_key"]))
            return False
    temporal_context_policy = constraints.get("temporal_context_policy")
    if temporal_context_policy is not None and temporal_context_policy != "aeon.gp.temporal.v1":
        emit_error(ctx, create_diag(path, None, f"Unsupported temporal_context_policy for path {path}", ERROR_CODES["unknown_constraint_key"]))
        return False
    if constraints.get("sign") is not None and constraints.get("sign") not in {"signed", "unsigned"}:
        emit_error(ctx, create_diag(path, None, f"Invalid sign constraint for path {path}", ERROR_CODES["unknown_constraint_key"]))
        return False
    for key in ("min_children", "max_children", "length_exact", "radix", "min_digits", "max_digits", "min_length", "max_length", "temporal_max_second", "temporal_max_fraction_digits", "temporal_min_year", "temporal_max_year"):
        value = constraints.get(key)
        if value is not None and (type(value) is not int or value < 0):
            emit_error(ctx, create_diag(path, None, f"Invalid {key} constraint for path {path}", ERROR_CODES["unknown_constraint_key"]))
            return False
    maximum_second = constraints.get("temporal_max_second")
    if isinstance(maximum_second, int) and maximum_second > 60:
        emit_error(ctx, create_diag(path, None, f"temporal_max_second must be between 0 and 60 for path {path}", ERROR_CODES["unknown_constraint_key"]))
        return False
    for key in ("temporal_min_year", "temporal_max_year"):
        value = constraints.get(key)
        if isinstance(value, int) and not 1 <= value <= 9999:
            emit_error(ctx, create_diag(path, None, f"{key} must be between 1 and 9999 for path {path}", ERROR_CODES["unknown_constraint_key"]))
            return False
    minimum_year = constraints.get("temporal_min_year")
    maximum_year = constraints.get("temporal_max_year")
    if isinstance(minimum_year, int) and isinstance(maximum_year, int) and minimum_year > maximum_year:
        emit_error(ctx, create_diag(path, None, f"temporal_min_year must be less than or equal to temporal_max_year for path {path}", ERROR_CODES["unknown_constraint_key"]))
        return False
    for key in ("min_value", "max_value"):
        value = constraints.get(key)
        if key in constraints and (not isinstance(value, str) or parse_exact_decimal(value) is None):
            emit_error(ctx, create_diag(path, None, f"{key} must be a canonical AEON number lexeme for path {path}", ERROR_CODES["unknown_constraint_key"]))
            return False
    minimum = constraints.get("min_value")
    maximum = constraints.get("max_value")
    if isinstance(minimum, str) and isinstance(maximum, str) and compare_decimal_literals(minimum, maximum) == 1:
        emit_error(ctx, create_diag(path, None, f"min_value must be less than or equal to max_value for path {path}", ERROR_CODES["unknown_constraint_key"]))
        return False
    any_of = constraints.get("any_of")
    if "any_of" in constraints:
        if not isinstance(any_of, list) or len(any_of) == 0:
            emit_error(ctx, create_diag(path, None, f"Invalid any_of constraint for path: {path}", ERROR_CODES["unknown_constraint_key"]))
            return False
        for index, branch in enumerate(any_of):
            branch_path = f"{path}.any_of[{index}]"
            if not isinstance(branch, dict):
                emit_error(ctx, create_diag(branch_path, None, f"Invalid any_of branch for path: {path}", ERROR_CODES["unknown_constraint_key"]))
                return False
            if not validate_constraint_tree(schema, branch_path, branch, ctx):
                return False
    nested = constraints.get("attributes")
    if nested is None:
        return True
    if not isinstance(nested, dict):
        emit_error(ctx, create_diag(path, None, f"Invalid attributes constraint for path: {path}", ERROR_CODES["unknown_constraint_key"]))
        return False
    for key, child in nested.items():
        child_path = f"{path}.@.{key}"
        if not isinstance(child, dict):
            emit_error(ctx, create_diag(child_path, None, f"Invalid attribute constraint for path: {child_path}", ERROR_CODES["unknown_constraint_key"]))
            return False
        if not validate_constraint_tree(schema, child_path, child, ctx):
            return False
    return True


def validate_reference_constraints(
    schema: dict[str, object],
    path: str,
    constraints: dict[str, object],
    ctx: DiagContext,
) -> bool:
    reference = constraints.get("reference")
    reference_kind = constraints.get("reference_kind")
    reference_target_pattern = constraints.get("reference_target_pattern")
    resolve_reference_form = constraints.get("resolve_reference_form")
    expected_kind = constraints.get("kind")
    schema_reference_policy = schema.get("reference_policy")

    if reference is not None and reference not in {"allow", "forbid", "require"}:
        emit_error(ctx, create_diag(path, None, f"Invalid reference constraint for path {path}: {reference}", ERROR_CODES["invalid_reference_constraint"]))
        return False

    if reference_kind is not None and reference_kind not in {"clone", "pointer", "either"}:
        emit_error(ctx, create_diag(path, None, f"Invalid reference_kind constraint for path {path}: {reference_kind}", ERROR_CODES["invalid_reference_constraint"]))
        return False

    if reference_kind is not None and reference != "require":
        emit_error(ctx, create_diag(path, None, f"reference_kind requires reference='require' for path {path}", ERROR_CODES["invalid_reference_constraint"]))
        return False

    if reference_target_pattern is not None:
        if not isinstance(reference_target_pattern, str):
            emit_error(ctx, create_diag(path, None, f"Invalid reference_target_pattern constraint for path {path}: {reference_target_pattern}", ERROR_CODES["invalid_reference_constraint"]))
            return False
        problem = _portable_pattern_problem(reference_target_pattern)
        if problem is not None:
            emit_error(ctx, create_diag(path, None, f"Invalid reference_target_pattern regex for path {path}: {problem}", ERROR_CODES["invalid_reference_constraint"]))
            return False
        if reference == "forbid":
            emit_error(ctx, create_diag(path, None, f"reference_target_pattern conflicts with reference='forbid' for path {path}", ERROR_CODES["invalid_reference_constraint"]))
            return False

    if resolve_reference_form is not None and not isinstance(resolve_reference_form, bool):
        emit_error(ctx, create_diag(path, None, f"resolve_reference_form must be boolean for path {path}", ERROR_CODES["invalid_reference_constraint"]))
        return False

    if reference == "forbid" and is_reference_kind(expected_kind):
        emit_error(ctx, create_diag(path, None, f"reference='forbid' conflicts with kind='{expected_kind}' for path {path}", ERROR_CODES["invalid_reference_constraint"]))
        return False

    if reference == "require" and isinstance(expected_kind, str) and not is_reference_kind(expected_kind):
        emit_error(ctx, create_diag(path, None, f"reference='require' conflicts with non-reference kind='{expected_kind}' for path {path}", ERROR_CODES["invalid_reference_constraint"]))
        return False

    if reference_kind == "clone" and expected_kind == "PointerReference":
        emit_error(ctx, create_diag(path, None, f"reference_kind='clone' conflicts with kind='PointerReference' for path {path}", ERROR_CODES["invalid_reference_constraint"]))
        return False

    if reference_kind == "pointer" and expected_kind == "CloneReference":
        emit_error(ctx, create_diag(path, None, f"reference_kind='pointer' conflicts with kind='CloneReference' for path {path}", ERROR_CODES["invalid_reference_constraint"]))
        return False

    if schema_reference_policy == "forbid" and (reference == "require" or is_reference_kind(expected_kind)):
        emit_error(ctx, create_diag(path, None, f"schema reference_policy='forbid' conflicts with rule for path {path}", ERROR_CODES["invalid_reference_constraint"]))
        return False

    return True


def check_presence(rule_index: dict[str, dict[str, object]], bound_paths: set[str], ctx: DiagContext) -> None:
    for path, rule in rule_index.items():
        constraints = rule.get("constraints")
        if isinstance(constraints, dict) and constraints.get("required") is True and path not in bound_paths:
            emit_error(ctx, create_diag(path, None, f"Missing required field: {path}", ERROR_CODES["missing_required_field"]))


def check_datatypes(rule_index: dict[str, dict[str, object]], events: dict[str, dict[str, object]], ctx: DiagContext) -> None:
    for path, rule in rule_index.items():
        expected_datatype = rule.get("constraints", {}).get("datatype")
        event = events.get(path)
        if event is None:
            continue
        if isinstance(expected_datatype, str) and event.get("datatype") != expected_datatype:
            actual_datatype = event.get("datatype")
            emit_error(ctx, create_diag(path, event.get("span"), f"Datatype mismatch: expected {expected_datatype}, got {actual_datatype if isinstance(actual_datatype, str) else 'none'}", ERROR_CODES["datatype_mismatch"]))


def check_kinds(rule_index: dict[str, dict[str, object]], events: dict[str, dict[str, object]], ctx: DiagContext, parent_context=None) -> None:
    parent_context = events if parent_context is None else parent_context
    for path, rule in rule_index.items():
        constraints = rule.get("constraints")
        if not isinstance(constraints, dict):
            continue
        expected_kind = constraints.get("kind")
        if expected_kind is None:
            continue
        event = events.get(path)
        if event is None:
            continue
        actual_kind = event.get("type")
        if not isinstance(actual_kind, str):
            continue
        if isinstance(expected_kind, str):
            if not kind_matches(expected_kind, actual_kind, constraints):
                code = ERROR_CODES["tuple_element_kind_mismatch"] if is_tuple_element_path(path, parent_context) else ERROR_CODES["kind_mismatch"]
                emit_error(ctx, create_diag(path, event.get("span"), f"Kind mismatch: expected {expected_kind}, got {actual_kind}", code))


def kind_matches(expected_kind: str, actual_kind: str, constraints: dict[str, object]) -> bool:
    if constraints.get("nullable") is True and actual_kind == "NullLiteral":
        return True
    if constraints.get("allow_infinity") is True and actual_kind == "InfinityLiteral" and expected_kind == "NumberLiteral":
        return True
    if constraints.get("allow_nan") is True and actual_kind == "NaNLiteral" and expected_kind == "NumberLiteral":
        return True
    return expected_kind == actual_kind or (expected_kind == "ListNode" and actual_kind == "ListLiteral")


def is_tuple_element_path(path: str, events: dict[str, dict[str, object]]) -> bool:
    if not re.search(r"\[\d+\]$", path):
        return False
    parent_path = path[:path.rfind("[")]
    parent = events.get(parent_path)
    return isinstance(parent, dict) and parent.get("type") == "TupleLiteral"


def check_reference_forms(
    schema: dict[str, object],
    rule_index: dict[str, dict[str, object]],
    events: dict[str, dict[str, object]],
    ctx: DiagContext,
) -> None:
    if schema.get("reference_policy", "allow") == "forbid":
        for path, event in events.items():
            if not is_reference_kind(event.get("type")):
                continue
            emit_error(ctx, create_diag(path, event.get("span"), f"References are forbidden by schema reference_policy, got {event.get('type')}", ERROR_CODES["reference_forbidden"]))

    for path, rule in rule_index.items():
        constraints = rule.get("constraints")
        if not isinstance(constraints, dict):
            continue
        reference = constraints.get("reference")
        reference_kind = constraints.get("reference_kind")
        event = events.get(path)
        if event is None:
            continue
        actual_kind = event.get("type")

        if reference == "forbid":
            if is_reference_kind(actual_kind):
                emit_error(ctx, create_diag(path, event.get("span"), f"Reference not allowed at {path}, got {actual_kind}", ERROR_CODES["reference_forbidden"]))
            continue

        if reference == "require":
            if not is_reference_kind(actual_kind):
                emit_error(ctx, create_diag(path, event.get("span"), f"Reference required at {path}, got {actual_kind}", ERROR_CODES["reference_required"]))
                continue

            if reference_kind not in {None, "either"}:
                expected_kind = "CloneReference" if reference_kind == "clone" else "PointerReference"
                if actual_kind != expected_kind:
                    emit_error(ctx, create_diag(path, event.get("span"), f"Reference kind mismatch at {path}: expected {expected_kind}, got {actual_kind}", ERROR_CODES["reference_kind_mismatch"]))
                    continue

        target_pattern = constraints.get("reference_target_pattern")
        if isinstance(target_pattern, str) and is_reference_kind(actual_kind):
            reference_path = event.get("reference_path")
            if isinstance(reference_path, list) and not matches_portable_pattern(target_pattern, format_reference_target_path(reference_path)):
                emit_error(ctx, create_diag(path, event.get("span"), f"Reference target path does not satisfy reference_target_pattern at {path}", ERROR_CODES["reference_target_mismatch"]))


def _number_properties(event: dict[str, object]) -> tuple[str, bool]:
    """Classify an established finite NumberLiteral without expanding the exponent."""
    text = str(event.get("raw") or event.get("value") or "").replace("_", "").lstrip("+-")
    mantissa, marker, exponent = text.replace("E", "e").partition("e")
    whole, point, fraction = mantissa.partition(".")
    form = "exponent" if marker else "decimal" if point else "integer"
    coefficient = whole + fraction
    significant = coefficient.rstrip("0")
    if not significant:
        return form, bool(coefficient)

    # Moving the decimal point must remove every fractional nonzero digit.
    # Compare as signed digit strings, including exponents too large for int().
    required = len(fraction) - (len(coefficient) - len(significant))
    power = _parse_signed_decimal(exponent if marker else "0")
    return form, power is not None and _compare_signed_decimal(power, (required < 0, str(abs(required)))) >= 0


def _number_violations(event: dict[str, object], constraints: dict[str, object]) -> Iterator[tuple[str, str]]:
    if "number_form" not in constraints and "integral" not in constraints:
        return
    kind = event.get("type")
    if kind != "NumberLiteral":
        expected = constraints.get("kind")
        if not isinstance(expected, str) or kind_matches(expected, str(kind), constraints):
            yield "constraint_inapplicable", f"Finite number constraint is inapplicable to {kind}"
        return
    form, integral = _number_properties(event)
    if "number_form" in constraints and constraints["number_form"] != form:
        yield "numeric_form_violation", f"Expected number_form {constraints['number_form']}, got {form}"
    if "integral" in constraints and constraints["integral"] != integral:
        yield "numeric_form_violation", f"Expected integral={constraints['integral']}, got {integral}"


def check_numeric_form(rule_index: dict[str, dict[str, object]], events: dict[str, dict[str, object]], ctx: DiagContext) -> None:
    for path, rule in rule_index.items():
        constraints = rule.get("constraints")
        if not isinstance(constraints, dict):
            continue
        event = events.get(path)
        if event is None:
            continue
        for code, message in _number_violations(event, constraints):
            emit_error(ctx, create_diag(path, event.get("span"), message, ERROR_CODES[code]))
        sign = constraints.get("sign")
        min_digits = constraints.get("min_digits")
        max_digits = constraints.get("max_digits")
        radix = constraints.get("radix")
        min_value = constraints.get("min_value")
        max_value = constraints.get("max_value")
        if sign is None and min_digits is None and max_digits is None and radix is None and min_value is None and max_value is None:
            continue
        if not is_digit_form_literal(str(event.get("type", ""))):
            continue
        raw = str(event.get("raw", ""))
        event_type = str(event.get("type", ""))
        if sign == "unsigned" and event_type in {"NumberLiteral", "RadixLiteral"} and is_form_negative(raw):
            emit_error(ctx, create_diag(path, event.get("span"), "Numeric form violation: expected unsigned, got negative", ERROR_CODES["numeric_form_violation"]))
            continue
        digit_count = count_form_digits(event_type, raw)
        if isinstance(min_digits, int) and digit_count < min_digits:
            emit_error(ctx, create_diag(path, event.get("span"), f"Numeric form violation: expected min {min_digits} digits, got {digit_count}", ERROR_CODES["numeric_form_violation"]))
            continue
        if isinstance(max_digits, int) and digit_count > max_digits:
            emit_error(ctx, create_diag(path, event.get("span"), f"Numeric form violation: expected max {max_digits} digits, got {digit_count}", ERROR_CODES["numeric_form_violation"]))
            continue
        if event_type == "RadixLiteral" and isinstance(radix, int):
            resolved_radix = resolve_radix_base_from_datatype(event.get("datatype") if isinstance(event.get("datatype"), str) else None)
            declared_radix = resolved_radix.base
            if resolved_radix.invalid or (declared_radix is None and constraints.get("allow_unspecified_radix") is not True):
                emit_error(ctx, create_diag(path, event.get("span"), f"Numeric form violation: radix literal requires declared radix {radix}", ERROR_CODES["numeric_form_violation"]))
                continue
            if declared_radix is not None and declared_radix != radix:
                emit_error(ctx, create_diag(path, event.get("span"), f"Numeric form violation: expected radix {radix}, got declared radix {declared_radix}", ERROR_CODES["numeric_form_violation"]))
                continue
            invalid_digit = first_invalid_radix_digit(raw, radix)
            if invalid_digit is not None:
                emit_error(ctx, create_diag(path, event.get("span"), f"Numeric form violation: radix literal digit '{invalid_digit}' is outside radix {radix}", ERROR_CODES["numeric_form_violation"]))
                continue
        if min_value is not None or max_value is not None:
            normalized = raw.replace("_", "")
            if parse_exact_decimal(normalized) is None:
                emit_error(ctx, create_diag(path, event.get("span"), "Numeric form violation: range constraints require numeric literal form", ERROR_CODES["numeric_form_violation"]))
                continue
            if isinstance(min_value, str) and compare_decimal_literals(normalized, min_value) == -1:
                emit_error(ctx, create_diag(path, event.get("span"), f"Numeric form violation: expected value >= {min_value}, got {normalized}", ERROR_CODES["numeric_form_violation"]))
                continue
            if isinstance(max_value, str) and compare_decimal_literals(normalized, max_value) == 1:
                emit_error(ctx, create_diag(path, event.get("span"), f"Numeric form violation: expected value <= {max_value}, got {normalized}", ERROR_CODES["numeric_form_violation"]))


def check_literal_lexical_constraints(rule_index: dict[str, dict[str, object]], events: dict[str, dict[str, object]], ctx: DiagContext) -> None:
    for path, rule in rule_index.items():
        constraints = rule.get("constraints")
        if not isinstance(constraints, dict):
            continue
        event = events.get(path)
        if event is None:
            continue
        actual_kind = event.get("type")
        if actual_kind == "NullLiteral" and not null_value_matches(str(event.get("value", "")), constraints):
            emit_error(ctx, create_diag(path, event.get("span"), f"Null value mismatch: expected {format_expected_null_values(constraints)}, got {event.get('value')}", ERROR_CODES["null_value_mismatch"]))
        if actual_kind == "ToggleLiteral" and isinstance(constraints.get("toggle_pair"), str) and constraints.get("toggle_pair") != "any":
            raw = str(event.get("raw", "")).lower()
            pair = constraints.get("toggle_pair")
            allowed = raw in {"yes", "no"} if pair == "yes_no" else raw in {"on", "off"} if pair == "on_off" else True
            if not allowed:
                emit_error(ctx, create_diag(path, event.get("span"), f"Toggle pair mismatch: expected {pair}, got {raw}", ERROR_CODES["toggle_pair_mismatch"]))
        check_temporal_field_constraints(path, event, constraints, ctx)
        check_temporal_context_policy(path, event, constraints, ctx)


def check_temporal_field_constraints(path: str, event: dict[str, object], constraints: dict[str, object], ctx: DiagContext) -> None:
    has_second_constraint = isinstance(constraints.get("temporal_max_second"), int)
    has_fraction_constraint = isinstance(constraints.get("temporal_max_fraction_digits"), int)
    has_year_constraint = isinstance(constraints.get("temporal_min_year"), int) or isinstance(constraints.get("temporal_max_year"), int)
    if not has_second_constraint and not has_fraction_constraint and not has_year_constraint:
        return
    if event.get("type") == "NullLiteral" and constraints.get("nullable") is True:
        return

    actual_kind = str(event.get("type", ""))
    carries_seconds = actual_kind in {"TimeLiteral", "DateTimeLiteral", "WTCDateTimeLiteral"}
    carries_year = actual_kind in {"DateLiteral", "DateTimeLiteral", "WTCDateTimeLiteral"}
    if (has_second_constraint or has_fraction_constraint) and not carries_seconds or has_year_constraint and not carries_year:
        emit_error(ctx, create_diag(path, event.get("span"), f"Temporal field constraint is inapplicable to {actual_kind}", ERROR_CODES["constraint_inapplicable"]))
        return

    value = str(event.get("value", "")).removeprefix("@")
    if has_second_constraint or has_fraction_constraint:
        clock = value if actual_kind == "TimeLiteral" else value.partition("T")[2]
        match = re.match(r"^\d{2}:\d{2}:(\d{2})(?:\.(\d+))?", clock)
        if match is not None:
            second = int(match.group(1))
            if has_second_constraint:
                maximum_second = int(constraints["temporal_max_second"])
                if second > maximum_second:
                    emit_error(ctx, create_diag(path, event.get("span"), f"Temporal field constraint mismatch: second {second} exceeds maximum {maximum_second}", ERROR_CODES["temporal_field_constraint_mismatch"]))
            fraction = match.group(2)
            if has_fraction_constraint and fraction is not None:
                maximum_fraction_digits = int(constraints["temporal_max_fraction_digits"])
                if len(fraction) > maximum_fraction_digits:
                    emit_error(ctx, create_diag(path, event.get("span"), f"Temporal field constraint mismatch: fractional precision {len(fraction)} digits exceeds maximum {maximum_fraction_digits}", ERROR_CODES["temporal_field_constraint_mismatch"]))

    if has_year_constraint:
        match = re.match(r"^(\d{4})-", value)
        if match is not None:
            year = int(match.group(1))
            minimum_year = constraints.get("temporal_min_year")
            maximum_year = constraints.get("temporal_max_year")
            if isinstance(minimum_year, int) and year < minimum_year:
                emit_error(ctx, create_diag(path, event.get("span"), f"Temporal field constraint mismatch: year {year} is below minimum {minimum_year}", ERROR_CODES["temporal_field_constraint_mismatch"]))
            if isinstance(maximum_year, int) and year > maximum_year:
                emit_error(ctx, create_diag(path, event.get("span"), f"Temporal field constraint mismatch: year {year} exceeds maximum {maximum_year}", ERROR_CODES["temporal_field_constraint_mismatch"]))


def check_temporal_context_policy(path: str, event: dict[str, object], constraints: dict[str, object], ctx: DiagContext) -> None:
    if constraints.get("temporal_context_policy") is None:
        return
    if event.get("type") == "NullLiteral" and constraints.get("nullable") is True:
        return
    actual_kind = str(event.get("type", ""))
    if actual_kind != "WTCDateTimeLiteral":
        emit_error(ctx, create_diag(path, event.get("span"), f"Temporal context policy is inapplicable to {actual_kind}", ERROR_CODES["constraint_inapplicable"]))
        return
    value = str(event.get("value", "")).removeprefix("@")
    temporal, separator, context = value.rpartition("&")
    if not separator:
        return
    anchor_match = re.search(r"(Z|[+-]\d{2}:\d{2})$", temporal)
    anchor = anchor_match.group(1) if anchor_match is not None else None
    if context in {"TAI", "UT1", "TT", "GPS"} and anchor is not None and anchor != "-00:00":
        emit_error(ctx, create_diag(path, event.get("span"), f"Temporal context conflict: UTC-relative anchor {anchor} conflicts with timescale {context}", ERROR_CODES["temporal_context_conflict"]))


def check_string_form(rule_index: dict[str, dict[str, object]], events: dict[str, dict[str, object]], ctx: DiagContext) -> None:
    for path, rule in rule_index.items():
        constraints = rule.get("constraints")
        if not isinstance(constraints, dict):
            continue
        min_length = constraints.get("min_length")
        max_length = constraints.get("max_length")
        if min_length is None and max_length is None:
            continue
        event = events.get(path)
        if event is None or not is_string_like_literal(str(event.get("type", ""))):
            continue
        value = str(event.get("value", ""))
        length = len(value.encode("utf-16-le")) // 2
        if isinstance(min_length, int) and length < min_length:
            emit_error(ctx, create_diag(path, event.get("span"), f"String form violation: expected min length {min_length}, got {length}", ERROR_CODES["string_length_violation"]))
            continue
        if isinstance(max_length, int) and length > max_length:
            emit_error(ctx, create_diag(path, event.get("span"), f"String form violation: expected max length {max_length}, got {length}", ERROR_CODES["string_length_violation"]))


def check_patterns(rule_index: dict[str, dict[str, object]], events: dict[str, dict[str, object]], ctx: DiagContext) -> None:
    for path, rule in rule_index.items():
        constraints = rule.get("constraints")
        if not isinstance(constraints, dict):
            continue
        pattern = constraints.get("pattern")
        if not isinstance(pattern, str):
            continue
        event = events.get(path)
        if event is None or not is_string_like_literal(str(event.get("type", ""))):
            continue
        if not matches_portable_pattern(pattern, str(event.get("value", ""))):
            emit_error(ctx, create_diag(path, event.get("span"), f"Pattern mismatch: value does not match pattern \"{pattern}\"", ERROR_CODES["pattern_mismatch"]))


def validate_attribute_map(base_path: str, attributes: object, constraints: dict[str, object], datatype_rules: object, ctx: DiagContext) -> None:
    attribute_map = attributes if isinstance(attributes, dict) else {}
    nested_rules = constraints.get("attributes")
    if isinstance(nested_rules, dict):
        for key, child_constraints in nested_rules.items():
            child_path = format_attribute_path(base_path, key)
            if not isinstance(child_constraints, dict):
                continue
            entry = attribute_map.get(key) if isinstance(attribute_map, dict) else None
            if child_constraints.get("required") is True and not isinstance(entry, dict):
                emit_error(ctx, create_diag(child_path, None, f"Missing required field: {child_path}", ERROR_CODES["missing_required_field"]))
                continue
            if not isinstance(entry, dict):
                continue
            ctx.checked_attributes.add((child_path, id(entry)))
            if not datatype_rules:
                validate_attribute_entry(child_path, entry, child_constraints, datatype_rules, ctx)
                continue
            cache_key = (child_path, id(entry), id(child_constraints))
            result = ctx.attribute_cache.get(cache_key)
            if result is None:
                probe = ctx.attribute_probe()
                validate_attribute_entry(child_path, entry, child_constraints, datatype_rules, probe)
                result = probe.errors, probe.warnings, probe.checked_attributes
                ctx.attribute_cache[cache_key] = result
            errors, warnings, descendants = result
            ctx.errors.extend(error.copy() for error in errors)
            ctx.warnings.extend(warning.copy() for warning in warnings)
            ctx.checked_attributes.update(descendants)

    if constraints.get("closed_attributes") is True and isinstance(attribute_map, dict):
        allowed = set(nested_rules.keys()) if isinstance(nested_rules, dict) else set()
        for key, entry in attribute_map.items():
            if key in allowed:
                continue
            span = entry.get("span") if isinstance(entry, dict) else None
            child_path = format_attribute_path(base_path, key)
            emit_error(ctx, create_diag(child_path, span, f"Unexpected attribute entry: {child_path}", ERROR_CODES["unexpected_attribute_entry"]))


def validate_attribute_entry(path: str, entry: dict[str, object], constraints: dict[str, object], datatype_rules: object, ctx: DiagContext) -> None:
    effective_constraints = merge_datatype_rule_constraints(constraints, entry.get("datatype"), datatype_rules)
    if "any_of" in effective_constraints:
        effective_constraints = select_any_of_constraints(path, entry, effective_constraints, ctx, datatype_rules)
    actual_kind = entry.get("type")
    span = entry.get("span")
    raw = entry.get("raw", "") if isinstance(entry.get("raw", ""), str) else ""
    value = entry.get("value", "") if isinstance(entry.get("value", ""), str) else ""
    datatype = entry.get("datatype") if isinstance(entry.get("datatype"), str) else None

    expected_datatype = effective_constraints.get("datatype")
    if isinstance(expected_datatype, str) and datatype != expected_datatype:
        emit_error(ctx, create_diag(path, span, f"Datatype mismatch: expected {expected_datatype}, got {datatype}", ERROR_CODES["datatype_mismatch"]))

    expected_kind = effective_constraints.get("kind")
    if isinstance(expected_kind, str) and isinstance(actual_kind, str) and not kind_matches(expected_kind, actual_kind, effective_constraints):
        emit_error(ctx, create_diag(path, span, f"Kind mismatch: expected {expected_kind}, got {actual_kind}", ERROR_CODES["kind_mismatch"]))

    expected_container = effective_constraints.get("container_kind")
    if expected_container is not None and isinstance(actual_kind, str):
        ok = expected_container == "list" and actual_kind in {"ListLiteral", "ListNode"} or expected_container == "tuple" and actual_kind == "TupleLiteral"
        if not ok:
            emit_error(ctx, create_diag(path, span, f"Container kind mismatch: expected {expected_container}, got {actual_kind}", ERROR_CODES["wrong_container_kind"]))

    check_attribute_lexical_constraints(path, entry, effective_constraints, ctx)

    reference = effective_constraints.get("reference")
    if reference == "forbid" and is_reference_kind(actual_kind):
        emit_error(ctx, create_diag(path, span, f"Reference not allowed at {path}, got {actual_kind}", ERROR_CODES["reference_forbidden"]))
    if reference == "require" and not is_reference_kind(actual_kind):
        emit_error(ctx, create_diag(path, span, f"Reference required at {path}, got {actual_kind}", ERROR_CODES["reference_required"]))

    if reference == "require":
        reference_kind = effective_constraints.get("reference_kind")
        expected_reference_kind = "CloneReference" if reference_kind == "clone" else "PointerReference" if reference_kind == "pointer" else None
        if expected_reference_kind is not None and actual_kind != expected_reference_kind:
            emit_error(ctx, create_diag(path, span, f"Reference kind mismatch at {path}: expected {expected_reference_kind}, got {actual_kind}", ERROR_CODES["reference_kind_mismatch"]))

    for code, message in _number_violations(entry, effective_constraints):
        emit_error(ctx, create_diag(path, span, message, ERROR_CODES[code]))
    if is_digit_form_literal(actual_kind):
        digit_count = count_form_digits(actual_kind, raw)
        if effective_constraints.get("sign") == "unsigned" and actual_kind in {"NumberLiteral", "RadixLiteral"} and is_form_negative(raw):
            emit_error(ctx, create_diag(path, span, "Numeric form violation: expected unsigned, got negative", ERROR_CODES["numeric_form_violation"]))
        min_digits = effective_constraints.get("min_digits")
        max_digits = effective_constraints.get("max_digits")
        radix = effective_constraints.get("radix")
        min_value = effective_constraints.get("min_value")
        max_value = effective_constraints.get("max_value")
        if isinstance(min_digits, int) and digit_count < min_digits:
            emit_error(ctx, create_diag(path, span, f"Numeric form violation: expected min {min_digits} digits, got {digit_count}", ERROR_CODES["numeric_form_violation"]))
        if isinstance(max_digits, int) and digit_count > max_digits:
            emit_error(ctx, create_diag(path, span, f"Numeric form violation: expected max {max_digits} digits, got {digit_count}", ERROR_CODES["numeric_form_violation"]))
        if actual_kind == "RadixLiteral" and isinstance(radix, int):
            resolved_radix = resolve_radix_base_from_datatype(datatype if isinstance(datatype, str) else None)
            declared_radix = resolved_radix.base
            if resolved_radix.invalid or (declared_radix is None and effective_constraints.get("allow_unspecified_radix") is not True):
                emit_error(ctx, create_diag(path, span, f"Numeric form violation: radix literal requires declared radix {radix}", ERROR_CODES["numeric_form_violation"]))
            if declared_radix is not None and declared_radix != radix:
                emit_error(ctx, create_diag(path, span, f"Numeric form violation: expected radix {radix}, got declared radix {declared_radix}", ERROR_CODES["numeric_form_violation"]))
            invalid_digit = first_invalid_radix_digit(raw, radix)
            if invalid_digit is not None:
                emit_error(ctx, create_diag(path, span, f"Numeric form violation: radix literal digit '{invalid_digit}' is outside radix {radix}", ERROR_CODES["numeric_form_violation"]))
        if min_value is not None or max_value is not None:
            normalized = raw.replace("_", "")
            if parse_exact_decimal(normalized) is None:
                emit_error(ctx, create_diag(path, span, "Numeric form violation: range constraints require numeric literal form", ERROR_CODES["numeric_form_violation"]))
            else:
                if isinstance(min_value, str) and compare_decimal_literals(normalized, min_value) == -1:
                    emit_error(ctx, create_diag(path, span, f"Numeric form violation: expected value >= {min_value}, got {normalized}", ERROR_CODES["numeric_form_violation"]))
                if isinstance(max_value, str) and compare_decimal_literals(normalized, max_value) == 1:
                    emit_error(ctx, create_diag(path, span, f"Numeric form violation: expected value <= {max_value}, got {normalized}", ERROR_CODES["numeric_form_violation"]))

    if is_string_like_literal(str(actual_kind)):
        min_length = effective_constraints.get("min_length")
        max_length = effective_constraints.get("max_length")
        pattern = effective_constraints.get("pattern")
        length = len(value.encode("utf-16-le")) // 2
        if isinstance(min_length, int) and length < min_length:
            emit_error(ctx, create_diag(path, span, f"String form violation: expected min length {min_length}, got {length}", ERROR_CODES["string_length_violation"]))
        if isinstance(max_length, int) and length > max_length:
            emit_error(ctx, create_diag(path, span, f"String form violation: expected max length {max_length}, got {length}", ERROR_CODES["string_length_violation"]))
        if isinstance(pattern, str):
            regex = pattern
            if not regex.startswith("^"):
                regex = "^" + regex
            if not regex.endswith("$"):
                regex = regex + "$"
            if not re.search(regex, value):
                emit_error(ctx, create_diag(path, span, f"Pattern mismatch: value does not match pattern \"{pattern}\"", ERROR_CODES["pattern_mismatch"]))

    if "attributes" in effective_constraints or effective_constraints.get("closed_attributes") is True:
        validate_attribute_map(path, entry.get("attributes"), effective_constraints, datatype_rules, ctx)


def check_attribute_lexical_constraints(path: str, entry: dict[str, object], constraints: dict[str, object], ctx: DiagContext) -> None:
    actual_kind = entry.get("type")
    if actual_kind == "NullLiteral" and not null_value_matches(str(entry.get("value", "")), constraints):
        emit_error(ctx, create_diag(path, entry.get("span"), f"Null value mismatch: expected {format_expected_null_values(constraints)}, got {entry.get('value')}", ERROR_CODES["null_value_mismatch"]))
    if actual_kind == "ToggleLiteral" and isinstance(constraints.get("toggle_pair"), str) and constraints.get("toggle_pair") != "any":
        raw = str(entry.get("raw", "")).lower()
        pair = constraints.get("toggle_pair")
        allowed = raw in {"yes", "no"} if pair == "yes_no" else raw in {"on", "off"} if pair == "on_off" else True
        if not allowed:
            emit_error(ctx, create_diag(path, entry.get("span"), f"Toggle pair mismatch: expected {pair}, got {raw}", ERROR_CODES["toggle_pair_mismatch"]))


def merge_datatype_rule_constraints(
    constraints: dict[str, object], datatype: object, datatype_rules: object,
    primary_overrides: dict[str, object] | None = None,
) -> dict[str, object]:
    if not isinstance(datatype, str) or not isinstance(datatype_rules, dict):
        return constraints
    rule = datatype_rules.get(datatype_base(datatype).lower())
    if not isinstance(rule, dict):
        return constraints
    if primary_overrides:
        # Supplemental selectors cannot reapply defaults overridden on the primary rule.
        rule = {key: value for key, value in rule.items() if key not in primary_overrides}
    return {**rule, **constraints}


def prepare_rule_batches(
    batches: list[dict[str, dict[str, object]]],
    primary_rules: dict[str, dict[str, object]],
    schema: dict[str, object],
    events: dict[str, dict[str, object]],
    resource_policy: dict[str, int],
    ctx: DiagContext,
    attribute_ctx: DiagContext,
) -> list[tuple[dict[str, dict[str, object]], dict[str, dict[str, object]]]]:
    """Resolve each rule, retaining phase order when nested checks consume implicit defaults."""
    datatype_rules = schema.get("datatype_rules")
    implicit = {}
    if isinstance(datatype_rules, dict) and datatype_rules:
        # Hydration inserts each owner before its attribute entries. An implicit
        # owner can therefore consume defaults just like an explicit one.
        implicit = {
            path: {"constraints": {}} for path, event in events.items()
            if path not in primary_rules and isinstance(event.get("datatype"), str)
            and datatype_base(event["datatype"]).lower() in datatype_rules
        }
        if implicit:
            batches.append(implicit)

    resolution_ctx = DiagContext(errors=[], warnings=[])
    selection_ctx = attribute_ctx.attribute_probe()
    selection_ctx.checked_attributes = attribute_ctx.checked_attributes
    checked = []
    for index, batch in enumerate(batches):
        original_rules = {}
        selected = {}
        # The first batch also supplies parent kinds for tuple diagnostics.
        resolved = dict(events) if index == 0 else {}
        for path, rule in batch.items():
            event = events.get(path)
            if event is None or (batch is implicit and (path, id(event)) in attribute_ctx.checked_attributes):
                continue
            primary = primary_rules.get(path)
            overrides = primary["constraints"] if primary is not None and primary is not rule else {}
            constraints = merge_datatype_rule_constraints(rule["constraints"], event.get("datatype"), datatype_rules, overrides)
            original_rules[path] = {"constraints": constraints}
            if constraints.get("resolve_reference_form") is True and is_reference_kind(event.get("type")):
                event = resolve_reference_form_event(path, event, events, resource_policy, resolution_ctx)
                if event is None:
                    resolved.pop(path, None)
                    continue
                # Reference checks use the original occurrence. Literal defaults
                # come from the endpoint, without importing its path rules.
                constraints = merge_datatype_rule_constraints(rule["constraints"], event.get("datatype"), datatype_rules, overrides)
            resolved[path] = event
            if "any_of" in constraints:
                constraints = select_any_of_constraints(path, event, constraints, selection_ctx, datatype_rules)
            if "attributes" in constraints or constraints.get("closed_attributes"):
                validate_attribute_map(path, event.get("attributes"), constraints, datatype_rules, attribute_ctx)
            # Only this owner's alternatives and common constraints share
            # cached results. Keep coverage for later implicit defaults.
            attribute_ctx.attribute_cache.clear()
            selected[path] = {"constraints": constraints}
        check_reference_forms(schema if index == 0 else {}, original_rules, events, ctx)
        checked.append((selected, resolved))

    ctx.errors.extend(resolution_ctx.errors)
    ctx.errors.extend(selection_ctx.errors)
    return checked


def check_world_policy(
    schema: dict[str, object],
    aes: list[dict[str, object]],
    bound_paths: set[str],
    events_by_path: dict[str, dict[str, object]],
    ctx: DiagContext,
    identity_state: dict,
    planned_matches: dict[int, dict[str, None]],
) -> None:
    if str(schema.get("world", "open")) != "closed":
        return

    rules = schema.get("rules")
    if not isinstance(rules, list):
        return

    allowed_paths = set()
    resolved_selectors = set()
    for index, rule in enumerate(rules):
        if not isinstance(rule, dict):
            continue
        path = rule.get("path")
        selector = rule.get("selector")
        if isinstance(path, str) and path:
            allowed_paths.add(path)
        elif isinstance(selector, str) and selector:
            if index in planned_matches:
                allowed_paths.update(planned_matches[index])
            elif selector not in resolved_selectors:
                resolved_selectors.add(selector)
                matches = resolve_sansa_selector_path_set(selector, events_by_path, ctx, identity_state)
                if matches:
                    allowed_paths.update(matches)

    for event in aes:
        key = event.get("key")
        source_plane = event.get("sourcePlane")
        if source_plane == "header" or (
            source_plane is None and isinstance(key, str) and key.startswith("aeon:")
        ):
            continue
        path = format_canonical_path(event.get("path"))
        if path not in bound_paths:
            continue
        if path in allowed_paths:
            continue
        emit_error(
            ctx,
            create_diag(
                path,
                to_span_tuple(event.get("span")),
                f"Binding '{path}' is not allowed by closed-world schema",
                ERROR_CODES["unexpected_binding"],
            ),
        )


def build_guarantees(bound_paths: set[str], events: dict[str, dict[str, object]]) -> dict[str, list[str]]:
    guarantees: dict[str, list[str]] = {}

    def add(path: str, tag: str) -> None:
        guarantees.setdefault(path, [])
        if tag not in guarantees[path]:
            guarantees[path].append(tag)

    int_re = re.compile(r"^[+-]?\d+$")
    float_re = re.compile(r"^[+-]?(?:\d+\.\d*|\d*\.\d+|\d+)(?:[eE][+-]?\d+)?$")

    for path in sorted(bound_paths):
        add(path, "present")
    for path, info in events.items():
        typ = info.get("type")
        value = str(info.get("value", ""))
        if typ == "NumberLiteral":
            _, integral = _number_properties(info)
            if integral:
                add(path, "integer-representable")
            add(path, "float-representable")
        elif typ in {"StringLiteral", "ProseLiteral"}:
            if int_re.match(value):
                add(path, "integer-representable")
            if float_re.match(value):
                add(path, "float-representable")
            if value in {"true", "false"}:
                add(path, "boolean-representable")
            if value:
                add(path, "non-empty-string")
        elif typ == "BooleanLiteral":
            add(path, "boolean-representable")
    return guarantees


def resolve_reference_form_event(
    path: str, event: dict[str, object], events: dict[str, dict[str, object]],
    resource_policy: dict[str, int], ctx: DiagContext,
) -> dict[str, object] | None:
    state = {"exhausted": False}
    limit = resource_policy["max_reference_resolution_steps"]
    terminal = resolve_terminal_reference_event(event, events, set(), limit, state)
    if terminal is None:
        if state["exhausted"]:
            emit_resource_error(ctx, path, f"Reference resolution exceeded max_reference_resolution_steps {limit}", event.get("span"))
        return None
    return {**terminal, "span": event.get("span")}


def expand_selector_rules(
    rule_index: dict[str, dict[str, object]],
    schema: dict[str, object],
    events: dict[str, dict[str, object]],
    ctx: DiagContext,
    resource_policy: dict[str, int],
    expansion_budget: dict[str, int],
    identity_state: dict,
    planned_matches: dict[int, dict[str, None]],
) -> dict[str, dict[str, object]]:
    expanded = dict(rule_index)
    rules = schema.get("rules")
    if not isinstance(rules, list):
        return expanded
    parts_by_selector = {}
    for rule in rules:
        if not isinstance(rule, dict) or not isinstance(rule.get("selector"), str):
            continue
        selector = rule["selector"]
        constraints = rule.get("constraints", {})
        if selector not in parts_by_selector and is_per_parent_rule(constraints):
            parts = required_selector_parts(selector)
            if parts is not None:
                parts_by_selector[selector] = parts
    prefixes = {}
    ordinary_matches = {}
    candidate_reads = {}
    primary_candidates = set()

    def schedule(path: str, rule: dict[str, object]) -> None:
        # Only split at a repeated target. Restarting at the first batch
        # for later targets would reorder an overlapping selector.
        batches = identity_state["rule_batches"]
        if path in batches[-1]:
            batches.append({})
        batches[-1][path] = rule

    for index, rule in enumerate(rules):
        if not isinstance(rule, dict):
            continue
        selector = rule.get("selector")
        if rule.get("path"):
            path = rule["path"]
            schedule(path, rule_index[path])
            continue
        if not isinstance(selector, str) or not selector:
            continue
        constraints = rule.get("constraints", {})
        each = is_per_parent_rule(constraints)
        counted = any(key in constraints for key in SELECTOR_COUNT_KEYS)
        candidate = counted or each
        parts = parts_by_selector.get(selector)
        selection = parts[0] if parts else selector
        cached_fields = ordinary_matches.get((selector, candidate)) if parts and not each else None
        if cached_fields is not None:
            resolved_paths = cached_fields
        elif parts and selection in prefixes:
            resolved_paths = prefixes[selection]
        elif not parts and candidate and selection in candidate_reads:
            resolved_paths = candidate_reads[selection]
        else:
            resolved_paths = resolve_sansa_selector_path_set(
                selection, events, ctx, identity_state, diagnostic_path=selector, include_scaffolds=parts is not None,
            )
            if parts:
                prefixes[selection] = resolved_paths
            elif candidate:
                candidate_reads[selection] = resolved_paths
        fields = cached_fields if cached_fields is not None else {}
        if parts or candidate:
            planned_matches[index] = fields
        if resolved_paths is None:
            continue
        property_selector = selection in identity_state["property_selectors"]
        original_paths = identity_state["original_paths"] if candidate or property_selector else None

        def field_exists(path: str) -> bool:
            return path in events and (original_paths is None or path in original_paths)
        count = 0
        for parent in resolved_paths:
            parent_info = events.get(parent) if each and parts else None
            require_field = (parent_info is not None and not parent_info.get("fallback")
                             and field_exists(parent) and admits_required_child(parent_info["type"], parts[2]))
            actual_path = parent + parts[1] if parts and cached_fields is None else parent
            if not require_field and (candidate or (parts and cached_fields is None)) and not field_exists(actual_path):
                continue
            expansion_budget["count"] += 1
            if expansion_budget["count"] > resource_policy["max_selector_expansions"]:
                emit_resource_error(ctx, selector, f"Selector expansion count exceeds max_selector_expansions {resource_policy['max_selector_expansions']}")
                expansion_budget["incomplete_candidate"] = parts is not None or candidate
                return expanded
            if require_field and not field_exists(actual_path):
                emit_error(ctx, create_diag(actual_path, None, f"Missing required field: {actual_path}", ERROR_CODES["missing_required_field"]))
                identity_state["selector_check_errors"] += 1
                continue
            count += 1
            if (parts or candidate) and cached_fields is None:
                fields[actual_path] = None
            actual_rule = {**rule, "path": actual_path}
            if actual_path not in expanded:
                expanded[actual_path] = actual_rule
                if candidate:
                    primary_candidates.add(actual_path)
            elif not candidate and actual_path in primary_candidates:
                expanded[actual_path] = actual_rule
                primary_candidates.remove(actual_path)
            elif not (candidate or property_selector):
                continue
            schedule(actual_path, actual_rule)
        if parts and not each:
            ordinary_matches[(selector, candidate)] = fields
        if counted:
            lower = constraints.get("find_at_least", 0)
            upper = constraints.get("find_at_most", SELECTOR_COUNT_MAX)
            if not lower <= count <= upper:
                emit_error(ctx, create_diag(selector, None, f"Selector found {count} matches outside {lower} through {upper}", ERROR_CODES["selector_cardinality_mismatch"]))
                identity_state["selector_check_errors"] += 1
    return expanded


def is_per_parent_rule(constraints: dict[str, object]) -> bool:
    return constraints.get("required") is True


def resolve_sansa_selector_path_set(
    selector: str, events: dict[str, dict[str, object]], ctx: DiagContext, identity_state: dict,
    *, diagnostic_path: str | None = None, include_scaffolds: bool = False,
) -> tuple[str, ...] | None:
    diagnostic_path = diagnostic_path if diagnostic_path is not None else selector
    parsed = parse_sansa_address(selector) if "\\" in selector or "&" in selector else {}
    has_property = parsed.get("ok") and any(s.get("type") == "propertyFilter" for s in parsed["address"]["selectors"])
    if has_property:
        identity_state["property_selectors"].add(selector)
    if has_property and not identity_state["property_topology"]:
        emit_error(ctx, create_diag(diagnostic_path, None, "Property selectors require the portable AES/Telex validation entry point", ERROR_CODES["invalid_schema_policy"]))
        return None
    has_identity = parsed.get("ok") and any(s.get("type") == "childIdentity" for s in parsed["address"]["selectors"])
    cached = has_identity or has_property
    if cached and selector in identity_state["cache"]:
        matches = identity_state["cache"][selector]
        return matches[include_scaffolds] if matches is not None else None
    # Field and count diagnostics do not prevent independent selectors from resolving.
    if has_property and len(ctx.errors) > identity_state["selector_check_errors"]:
        return None
    if has_property:
        if identity_state["property_namespace"] is None:
            identity_state["property_namespace"] = create_aeos_sansa_resolve_namespace(events, identity_state, True)
        namespace = identity_state["property_namespace"]
    elif has_identity:
        if identity_state["namespace"] is None:
            identity_state["namespace"] = create_aeos_sansa_resolve_namespace(events, identity_state)
        namespace = identity_state["namespace"]
    else:
        namespace = create_aeos_sansa_resolve_namespace(events)
    options = {"maxIdentityInspections": max(0, identity_state["limit"] - identity_state["counter"]["inspections"]),
               "maxPropertyInspections": max(0, identity_state["property_limit"] - identity_state["property_counter"]["inspections"])} if cached else None
    resolver = resolve_property_address if has_property else resolve_sansa_address
    result = resolver(selector, namespace, options)
    if not result.get("ok"):
        errors = result.get("errors")
        first = errors[0] if isinstance(errors, list) and errors and isinstance(errors[0], dict) else None
        message = first.get("message") if isinstance(first, dict) else None
        detail = f"Invalid or unsupported SANSA selector: {message}" if isinstance(message, str) else f"Invalid or unsupported SANSA selector: {selector}"
        emit_error(ctx, create_diag(diagnostic_path, None, detail, ERROR_CODES["invalid_schema_policy"]))
        if cached:
            identity_state["cache"][selector] = None
        return None
    bindings = result.get("bindings")
    if not isinstance(bindings, list):
        return ()
    paths = dict.fromkeys(
        path
        for binding in bindings
        if isinstance(binding, dict)
        for path in [binding.get("path") or binding.get("address")]
        if isinstance(path, str)
    )

    actual = tuple(path for path in paths if path in events
                   and (not has_property or path in identity_state["original_paths"]))
    # Presence checks charge candidates in resolver order, including misses.
    scaffolds = tuple(paths) if cached or include_scaffolds else ()
    if cached:
        identity_state["cache"][selector] = (actual, scaffolds)
    return scaffolds if include_scaffolds else actual


def create_aeos_sansa_resolve_namespace(events: dict[str, dict[str, object]], identity_state: dict | None = None, with_properties=False) -> dict[str, object]:
    counter = identity_state["counter"] if identity_state is not None else None
    def identity(binding):
        if counter is not None:
            counter["inspections"] += 1
        return binding.get("info", {}).get("structuralId")
    namespace = {
        **({"identity": identity} if identity_state is not None else {}),
        "root": build_aeos_sansa_resolve_tree(events, with_properties, identity_state["original_paths"] if with_properties else None),
        "children": lambda binding: binding.get("children", []) if isinstance(binding, dict) else [],
        "member": lambda binding, name: next(
            (
                child
                for child in (binding.get("children", []) if isinstance(binding, dict) else [])
                if isinstance(child, dict) and child.get("name") == name
            ),
            None,
        ),
        "position": lambda binding, index: next(
            (
                child
                for child in (binding.get("children", []) if isinstance(binding, dict) else [])
                if isinstance(child, dict) and child.get("index") == index
            ),
            None,
        ),
        "attributeSpace": lambda binding: binding.get("attributeSpace") if isinstance(binding, dict) else None,
        "name": lambda binding: binding.get("name") if isinstance(binding, dict) else None,
        "index": lambda binding: binding.get("index") if isinstance(binding, dict) else None,
        "semanticType": lambda binding: (binding.get("info") or {}).get("datatype") if isinstance(binding, dict) else None,
        "representationKind": lambda binding: (binding.get("info") or {}).get("type") if isinstance(binding, dict) else None,
    }
    if with_properties:
        parents = {id(namespace["root"]): None}
        pending = [namespace["root"]]
        while pending:
            binding = pending.pop()
            children = binding.get("children", [])
            if children and all(type(child.get("index")) is int for child in children):
                children.sort(key=lambda child: child["index"])
            for child in children:
                parents[id(child)] = binding
                pending.append(child)
            attributes = binding.get("attributeSpace")
            if attributes is not None:
                parents[id(attributes)] = binding
                pending.append(attributes)

        def inside(binding, boundary):
            if id(binding) not in parents or id(boundary) not in parents:
                return False
            while binding is not None:
                if binding is boundary:
                    return True
                binding = parents[id(binding)]
            return False

        def scope(binding, context):
            identity_state["property_counter"]["inspections"] += 1
            boundary = context["scopeRoot"]
            if not inside(binding, boundary) or not inside(context["evaluationRoot"], boundary):
                return "outside"
            return "root" if binding is boundary else "inside"

        def tag(binding, context):
            value = (binding.get("info") or {}).get("property_tag")
            if value is not None and type(value) is not str:
                raise SansaPropertyAccessError("invalidMetadata")
            return value

        namespace["properties"] = {
            "scope": scope,
            "key": lambda binding, context: binding.get("name"),
            "nodeKind": lambda binding, context: "NodeLiteral" if (binding.get("info") or {}).get("type") == "NodeLiteral" else "Other",
            "nodeTag": tag,
        }
    return namespace


def build_aeos_sansa_resolve_tree(events: dict[str, dict[str, object]], portable=False, original_paths=None) -> dict[str, object]:
    root: dict[str, object] = {"path": "$", "children": []}
    # First encounter fixes sibling order even if an ancestor arrives later.
    for path, info in events.items():
        if original_paths is None or path in original_paths:
            insert_aeos_sansa_resolve_path(root, path, info, portable)
    return root


def insert_aeos_sansa_resolve_path(root: dict[str, object], path: str, info: dict[str, object], portable=False) -> None:
    if portable:
        # Reuse the owning source-path parser, whose index range differs from
        # the default range for SANSA selector literals. No dense allocation.
        from .telex import parse_canonical_path
        selectors = []
        for kind, value in parse_canonical_path(path).segments:
            if kind == "index":
                selectors.append({"type": "position", "index": value})
            else:
                if kind == "attribute":
                    selectors.append({"type": "attributeSpace"})
                selectors.append({"type": "member", "name": value})
        parsed = {"ok": True, "address": {"root": {"kind": "absolute"}, "selectors": selectors}}
    else:
        parsed = parse_sansa_address(path)
    if not parsed.get("ok"):
        return
    address = parsed.get("address")
    if not isinstance(address, dict) or not isinstance(address.get("root"), dict) or address["root"].get("kind") != "absolute":
        return

    current = root
    current_path = "$"
    selectors = address.get("selectors")
    if not isinstance(selectors, list):
        selectors = []
    for selector in selectors:
        if not isinstance(selector, dict):
            return
        selector_type = selector.get("type")
        if selector_type == "member":
            name = str(selector.get("name", ""))
            current_path += format_sansa_member_selector(name)
            current = get_or_create_sansa_child_binding(current, current_path, {"name": name})
        elif selector_type == "position":
            index = int(selector.get("index", 0))
            current_path += f"[{index}]"
            current = get_or_create_sansa_child_binding(current, current_path, {"index": index})
        elif selector_type == "attributeSpace":
            current_path += ".@"
            attribute_space = current.get("attributeSpace")
            if not isinstance(attribute_space, dict):
                attribute_space = {"path": current_path, "children": []}
                current["attributeSpace"] = attribute_space
            current = attribute_space
        else:
            return
    # Preserve the actual indexed event path, including literal Unicode spelling.
    # Constructed intermediate spellings are navigation details, not event keys.
    current["path"] = path
    current["info"] = info


def get_or_create_sansa_child_binding(parent: dict[str, object], path: str, identity: dict[str, object]) -> dict[str, object]:
    children = parent.get("children")
    if not isinstance(children, list):
        children = []
        parent["children"] = children
    for child in children:
        if not isinstance(child, dict):
            continue
        if "name" in identity and child.get("name") == identity["name"]:
            return child
        if "index" in identity and child.get("index") == identity["index"]:
            return child
    child = {"path": path, "children": [], **identity}
    children.append(child)
    return child


def format_sansa_member_selector(name: str) -> str:
    return f".{name}" if is_identifier_safe(name) else f".[{json.dumps(name, ensure_ascii=False)}]"


def select_any_of_constraints(
    path: str, event: dict[str, object], constraints: dict[str, object], ctx: DiagContext, datatype_rules: object,
) -> dict[str, object]:
    outer = {key: value for key, value in constraints.items() if key != "any_of"}

    def matches(candidate: dict[str, object], parent: DiagContext) -> bool:
        if not constraint_branch_matches_event(candidate, event):
            return False
        probe = parent.attribute_probe()
        if "attributes" in candidate or candidate.get("closed_attributes"):
            validate_attribute_map(path, event.get("attributes"), candidate, datatype_rules, probe)
            if probe.errors:
                return False
        if "any_of" in candidate and not any(matches(child, probe) for child in candidate["any_of"]):
            return False
        parent.checked_attributes.update(probe.checked_attributes)
        return True

    for branch in constraints["any_of"]:
        if matches(branch, ctx):
            # The winning probe already validated its entire attribute subtree.
            # Keep common attribute requirements independent of that choice.
            remaining = {key: value for key, value in branch.items()
                         if key not in {"any_of", "attributes", "closed_attributes"}}
            return {**remaining, **outer}
    emit_error(ctx, create_diag(path, event.get("span"), f"Value does not match any allowed constraint branch at {path}", ERROR_CODES["kind_mismatch"]))
    return outer


def constraint_branch_matches_event(constraints: dict[str, object], event: dict[str, object]) -> bool:
    actual_kind = event.get("type")
    if not isinstance(actual_kind, str):
        return False
    expected_container = constraints.get("container_kind")
    if expected_container is not None:
        ok = expected_container == "list" and actual_kind in {"ListLiteral", "ListNode"} or expected_container == "tuple" and actual_kind == "TupleLiteral"
        if not ok:
            return False
    expected_kind = constraints.get("kind")
    if isinstance(expected_kind, str) and not kind_matches(expected_kind, actual_kind, constraints):
        return False
    expected_datatype = constraints.get("datatype")
    if isinstance(expected_datatype, str) and event.get("datatype") != expected_datatype:
        return False
    if actual_kind == "NullLiteral" and not null_value_matches(str(event.get("value", "")), constraints):
        return False
    if actual_kind == "ToggleLiteral" and isinstance(constraints.get("toggle_pair"), str) and constraints.get("toggle_pair") != "any":
        raw = str(event.get("raw", "")).lower()
        pair = constraints.get("toggle_pair")
        if not (raw in {"yes", "no"} if pair == "yes_no" else raw in {"on", "off"} if pair == "on_off" else True):
            return False
    if is_string_like_literal(str(actual_kind)):
        value = str(event.get("value", ""))
        length = len(value.encode("utf-16-le")) // 2
        if isinstance(constraints.get("min_length"), int) and length < constraints["min_length"]:
            return False
        if isinstance(constraints.get("max_length"), int) and length > constraints["max_length"]:
            return False
        if isinstance(constraints.get("pattern"), str) and re.search(str(constraints["pattern"]), value) is None:
            return False
    if any(_number_violations(event, constraints)):
        return False
    if has_digit_form_constraints(constraints) and is_digit_form_literal(actual_kind):
        raw = str(event.get("raw", ""))
        digit_count = count_form_digits(actual_kind, raw)
        if constraints.get("sign") == "unsigned" and is_form_negative(raw):
            return False
        if isinstance(constraints.get("min_digits"), int) and digit_count < constraints["min_digits"]:
            return False
        if isinstance(constraints.get("max_digits"), int) and digit_count > constraints["max_digits"]:
            return False
        radix = constraints.get("radix")
        if actual_kind == "RadixLiteral" and isinstance(radix, int):
            resolved_radix = resolve_radix_base_from_datatype(event.get("datatype") if isinstance(event.get("datatype"), str) else None)
            declared_radix = resolved_radix.base
            if resolved_radix.invalid or (declared_radix is None and constraints.get("allow_unspecified_radix") is not True):
                return False
            if declared_radix is not None and declared_radix != radix:
                return False
            if first_invalid_radix_digit(raw, radix) is not None:
                return False
        if constraints.get("min_value") is not None or constraints.get("max_value") is not None:
            normalized = raw.replace("_", "")
            if parse_exact_decimal(normalized) is None:
                return False
            minimum = constraints.get("min_value")
            maximum = constraints.get("max_value")
            if isinstance(minimum, str) and compare_decimal_literals(normalized, minimum) == -1:
                return False
            if isinstance(maximum, str) and compare_decimal_literals(normalized, maximum) == 1:
                return False
    return True


def resolve_terminal_reference_event(event: dict[str, object], events: dict[str, dict[str, object]], active_paths: set[str], remaining_steps: int, state: dict[str, bool]) -> dict[str, object] | None:
    if not is_reference_kind(event.get("type")):
        return event
    if remaining_steps <= 0:
        state["exhausted"] = True
        return None
    reference_path = event.get("reference_path")
    if not isinstance(reference_path, list):
        return None
    target_path = format_reference_target_path(reference_path)
    if target_path in active_paths:
        return None
    target = events.get(target_path)
    if not isinstance(target, dict):
        return None
    active_paths.add(target_path)
    resolved = resolve_terminal_reference_event(target, events, active_paths, remaining_steps - 1, state) if is_reference_kind(target.get("type")) else target
    active_paths.discard(target_path)
    return resolved


def create_diag(path: str, span: object, message: str, code: str) -> dict[str, object]:
    return {
        "path": path,
        "span": span,
        "message": message,
        "phase": "schema_validation",
        "code": code,
    }


def emit_error(ctx: DiagContext, diag: dict[str, object]) -> None:
    ctx.errors.append(diag)


def emit_warning(ctx: DiagContext, diag: dict[str, object]) -> None:
    ctx.warnings.append(diag)


def format_canonical_path(path: object) -> str:
    if not isinstance(path, dict):
        return "$"
    segments = path.get("segments")
    if not isinstance(segments, list):
        return "$"
    result = ""
    for segment in segments:
        if not isinstance(segment, dict):
            continue
        seg_type = segment.get("type")
        if seg_type == "root":
            result = "$"
        elif seg_type == "header":
            result += '.<"aeon">'
        elif seg_type == "member":
            key = str(segment.get("key", ""))
            if is_identifier_safe(key):
                result += f".{key}"
            else:
                escaped_key = json.dumps(key, ensure_ascii=False)[1:-1]
                result += f'.["{escaped_key}"]'
        elif seg_type == "index":
            result += f"[{segment.get('index')}]"
        elif seg_type in {"attribute", "attr"}:
            key = str(segment.get("key", ""))
            result = format_attribute_path(result or "$", key)
    return result or "$"


def format_reference_target_path(segments: list[object]) -> str:
    if not segments:
        return "$"
    out = "$"
    for segment in segments:
        if isinstance(segment, int):
            out += f"[{segment}]"
        elif isinstance(segment, str):
            if is_identifier_safe(segment):
                out += f".{segment}"
            else:
                escaped_key = json.dumps(segment, ensure_ascii=False)[1:-1]
                out += f'.["{escaped_key}"]'
        elif isinstance(segment, dict) and segment.get("type") == "attr":
            key = str(segment.get("key", ""))
            if is_identifier_safe(key):
                out += f".@.{key}"
            else:
                escaped_key = json.dumps(key, ensure_ascii=False)[1:-1]
                out += f'.@.["{escaped_key}"]'
    return out


def format_attribute_path(owner_path: str, key: str) -> str:
    if is_identifier_safe(key):
        return f"{owner_path}.@.{key}"
    escaped_key = json.dumps(key, ensure_ascii=False)[1:-1]
    return f'{owner_path}.@.["{escaped_key}"]'


def is_reference_kind(value_type: object) -> bool:
    return value_type in {"CloneReference", "PointerReference"}


ExactDecimal = tuple[int, str, tuple[bool, str]]


def parse_exact_decimal(raw: str) -> ExactDecimal | None:
    if len(raw) > 65_536:
        return None
    match = re.fullmatch(r"([+-]?)(?:([0-9]+)(?:\.([0-9]+))?|\.([0-9]+))(?:[eE]([+-]?[0-9]+))?", raw)
    if match is None:
        return None
    integer = match.group(2) or ""
    fraction = match.group(3) or match.group(4) or ""
    if len(integer) > 1 and integer.startswith("0"):
        return None
    digits = f"{integer}{fraction}".lstrip("0")
    if not digits:
        return (0, "0", (False, "0"))
    exponent = _parse_signed_decimal(match.group(5) or "0")
    if exponent is None:
        return None
    order = _signed_decimal_add_small(exponent, len(digits) - len(fraction))
    return (-1 if match.group(1) == "-" else 1, digits, order)


def compare_decimal_literals(left: str, right: str) -> int | None:
    left_value = parse_exact_decimal(left)
    right_value = parse_exact_decimal(right)
    if left_value is None or right_value is None:
        return None
    left_sign, left_digits, left_order = left_value
    right_sign, right_digits, right_order = right_value
    if left_sign != right_sign:
        return -1 if left_sign < right_sign else 1
    if left_sign == 0:
        return 0
    comparison = _compare_signed_decimal(left_order, right_order)
    if comparison == 0:
        width = max(len(left_digits), len(right_digits))
        padded_left = left_digits.ljust(width, "0")
        padded_right = right_digits.ljust(width, "0")
        comparison = -1 if padded_left < padded_right else 1 if padded_left > padded_right else 0
    return -comparison if left_sign < 0 else comparison


def _parse_signed_decimal(value: str) -> tuple[bool, str] | None:
    negative = value.startswith("-")
    unsigned = value[1:] if value[:1] in {"+", "-"} else value
    if not unsigned or not unsigned.isascii() or not unsigned.isdigit():
        return None
    digits = unsigned.lstrip("0") or "0"
    return (negative and digits != "0", digits)


def _signed_decimal_add_small(value: tuple[bool, str], addition: int) -> tuple[bool, str]:
    negative, digits = value
    if addition == 0:
        return value
    addition_negative = addition < 0
    addition_digits = str(abs(addition))
    if digits == "0":
        return (addition_negative, addition_digits)
    if negative == addition_negative:
        return (negative, _add_unsigned_decimal(digits, addition_digits))
    comparison = _compare_unsigned_decimal(digits, addition_digits)
    if comparison == 0:
        return (False, "0")
    if comparison > 0:
        return (negative, _subtract_unsigned_decimal(digits, addition_digits))
    return (addition_negative, _subtract_unsigned_decimal(addition_digits, digits))


def _compare_signed_decimal(left: tuple[bool, str], right: tuple[bool, str]) -> int:
    if left[0] != right[0]:
        return -1 if left[0] else 1
    comparison = _compare_unsigned_decimal(left[1], right[1])
    return -comparison if left[0] else comparison


def _compare_unsigned_decimal(left: str, right: str) -> int:
    if len(left) != len(right):
        return -1 if len(left) < len(right) else 1
    return -1 if left < right else 1 if left > right else 0


def _add_unsigned_decimal(left: str, right: str) -> str:
    carry = 0
    output: list[str] = []
    left_index = len(left) - 1
    right_index = len(right) - 1
    while left_index >= 0 or right_index >= 0 or carry:
        total = (ord(left[left_index]) - 48 if left_index >= 0 else 0) + (ord(right[right_index]) - 48 if right_index >= 0 else 0) + carry
        output.append(str(total % 10))
        carry = total // 10
        left_index -= 1
        right_index -= 1
    return "".join(reversed(output))


def _subtract_unsigned_decimal(left: str, right: str) -> str:
    borrow = 0
    output: list[str] = []
    right_index = len(right) - 1
    for left_index in range(len(left) - 1, -1, -1):
        difference = ord(left[left_index]) - 48 - borrow - (ord(right[right_index]) - 48 if right_index >= 0 else 0)
        if difference < 0:
            difference += 10
            borrow = 1
        else:
            borrow = 0
        output.append(str(difference))
        right_index -= 1
    return "".join(reversed(output)).lstrip("0") or "0"


def canonical_path_to_json(path: str) -> dict[str, object]:
    segments: list[dict[str, object]] = [{"type": "root"}]
    index = 1 if path.startswith("$") else 0
    while index < len(path):
        if path[index] == ".":
            if path.startswith(".@.", index):
                member_start = index + 3
                if path.startswith('["', member_start):
                    key, index = parse_quoted_member(path, member_start + 2)
                else:
                    end = member_start
                    while end < len(path) and path[end] not in ".[":
                        end += 1
                    key = path[member_start:end]
                    index = end
                segments.append({"type": "attribute", "key": key})
                continue
            if path.startswith('.["', index):
                key, index = parse_quoted_member(path, index + 3)
                segments.append({"type": "member", "key": key})
            else:
                start = index + 1
                end = start
                while end < len(path) and path[end] not in ".[":
                    end += 1
                segments.append({"type": "member", "key": path[start:end]})
                index = end
                continue
        elif path[index] == "[":
            end = path.index("]", index)
            segments.append({"type": "index", "index": int(path[index + 1:end], 10)})
            index = end + 1
            continue
        index += 1
    return {"segments": segments}


def parse_quoted_member(path: str, start: int) -> tuple[str, int]:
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
    raise ValueError(f"Invalid canonical path: {path}")


def to_span_tuple(span: object) -> list[int] | None:
    if span is None:
        return None
    if isinstance(span, list) and len(span) == 2 and all(isinstance(item, int) for item in span):
        return [int(span[0]), int(span[1])]
    if isinstance(span, dict):
        start = span.get("start")
        end = span.get("end")
        if isinstance(start, dict) and isinstance(end, dict) and isinstance(start.get("offset"), int) and isinstance(end.get("offset"), int):
            return [int(start["offset"]), int(end["offset"])]
    return None


def hydrate_indexed_fallback(base_path: str, value: dict[str, object], fallback_span: list[int] | None, events_by_path: dict[str, dict[str, object]]) -> None:
    elements = value.get("elements")
    if not isinstance(elements, list):
        return
    for index, element in enumerate(elements):
        element_path = f"{base_path}[{index}]"
        if element_path in events_by_path:
            continue
        if not isinstance(element, dict):
            continue
        events_by_path[element_path] = {
            "fallback": True,
            "type": str(element.get("type", "Unknown")),
            "structuralId": element.get("structuralId"),
            "raw": str(element.get("raw", "")) if isinstance(element.get("raw", ""), str) else "",
            "value": str(element.get("value", "")) if isinstance(element.get("value", ""), str) else "",
            "span": to_span_tuple(element.get("span")) or fallback_span,
            "reference_path": element.get("path") if isinstance(element.get("path"), list) else None,
            "attributes": build_attribute_info_map(element.get("attributes")),
        }
        hydrate_attribute_info_events(element_path, events_by_path[element_path].get("attributes"), events_by_path, fallback=True)


def hydrate_attribute_info_events(base_path: str, attributes: object, events_by_path: dict[str, dict[str, object]], *, fallback: bool = False) -> None:
    if not isinstance(attributes, dict):
        return
    for key, info in attributes.items():
        if not isinstance(info, dict):
            continue
        attribute_path = format_attribute_path(base_path, str(key))
        if fallback and attribute_path in events_by_path and not events_by_path[attribute_path].get("fallback"):
            continue
        events_by_path[attribute_path] = {**info, "fallback": True} if fallback else info
        hydrate_attribute_info_events(attribute_path, info.get("attributes"), events_by_path, fallback=fallback)


def build_attribute_info_map(
    attributes: object,
    owner: dict[str, object] | None = None,
    parser_attributes: object = None,
) -> dict[str, dict[str, object]] | None:
    from .portable import format_datatype

    entries = dict(attributes) if isinstance(attributes, dict) else {}
    owned = owner.get("attributes") if owner is not None and owner.get("type") == "NodeLiteral" else None
    for blocks in (parser_attributes, owned):
        if isinstance(blocks, list):
            for block in blocks:
                if isinstance(block, dict) and isinstance(block.get("entries"), dict):
                    entries.update(block["entries"])
    mapped: dict[str, dict[str, object]] = {}
    for key, entry in entries.items():
        if not isinstance(entry, dict):
            continue
        value = entry.get("value")
        if not isinstance(value, dict):
            continue
        is_node = value.get("type") == "NodeLiteral"
        mapped[str(key)] = {
            "type": value.get("type"),
            "property_tag": value.get("tag") if is_node else None,
            "raw": value.get("raw", "") if isinstance(value.get("raw", ""), str) else "",
            "value": value.get("value", "") if isinstance(value.get("value", ""), str) else "",
            "span": to_span_tuple(value.get("span")),
            "datatype": (format_datatype(value.get("datatype")) if is_node else None) or format_datatype(entry.get("datatype")),
            "structuralId": (value.get("structuralId") if is_node else None) or entry.get("structuralId"),
            "attributes": build_attribute_info_map(entry.get("annotations"), value, entry.get("attributes")),
        }
    return mapped or None


def decode_separator_chars(datatype: str | None) -> list[str]:
    if not datatype:
        return []
    if datatype_base(datatype) != "sep":
        return []
    match = re.fullmatch(r"sep\[(.*)\]", datatype.strip())
    if match is None:
        return []
    payload = match.group(1)
    if not payload:
        return []
    try:
        values = json.loads(f"[{payload}]")
    except json.JSONDecodeError:
        return []
    if not isinstance(values, list):
        return []
    return [value for value in values if isinstance(value, str) and len(value) == 1]


def count_integer_digits(raw: str) -> int:
    text = raw[1:] if raw.startswith(("+", "-")) else raw
    decimal_index = text.find(".")
    exp_index_e = text.find("e")
    exp_index_E = text.find("E")
    exp_index = min(index for index in [decimal_index if decimal_index != -1 else len(text), exp_index_e if exp_index_e != -1 else len(text), exp_index_E if exp_index_E != -1 else len(text), len(text)])
    return sum(1 for char in text[:exp_index] if char.isdigit())


def is_digit_form_literal(value_type: str) -> bool:
    return value_type in {"NumberLiteral", "HexLiteral", "RadixLiteral"}


def is_string_like_literal(value_type: str) -> bool:
    return value_type in {
        "StringLiteral",
        "ProseLiteral",
        "TrimtickLiteral",
        "TrimtickStringLiteral",
        "SeparatorLiteral",
        "SymbolicLiteral",
        "NullLiteral",
        "EncodingLiteral",
        "DateLiteral",
        "TimeLiteral",
        "DateTimeLiteral",
        "WTCDateTimeLiteral",
    }


def matches_portable_pattern(pattern: str | None, value: str) -> bool:
    if pattern is None:
        return True
    regex = pattern
    if not regex.startswith("^"):
        regex = "^" + regex
    if not regex.endswith("$"):
        regex = regex + "$"
    try:
        return re.search(regex, value) is not None
    except re.error:
        return False


def has_digit_form_constraints(constraints: dict[str, object]) -> bool:
    return any(constraints.get(key) is not None for key in ("sign", "min_digits", "max_digits", "radix", "min_value", "max_value"))


def count_form_digits(value_type: str, raw: str) -> int:
    if value_type == "NumberLiteral":
        return count_integer_digits(raw)
    body = raw.lstrip("#%^").lstrip("+-").replace("_", "")
    return sum(1 for char in body if char.isdigit() or char.isalpha() or char in {"&", "!"})


def is_form_negative(raw: str) -> bool:
    return raw.startswith("-") or (len(raw) > 1 and raw[0] in "$#%^" and raw[1] == "-")


def declared_radix_from_datatype(datatype: str | None) -> int | None:
    return resolve_radix_base_from_datatype(datatype).base


def first_invalid_radix_digit(raw: str, radix: int) -> str | None:
    body = raw.removeprefix("%").lstrip("+-").replace("_", "")
    for char in body:
        value = radix_digit_value(char)
        if value is not None and value >= radix:
            return char
    return None


def expected_null_values(constraints: dict[str, object]) -> list[str]:
    values = []
    null_value = constraints.get("null_value")
    if isinstance(null_value, str):
        values.append(null_value)
    null_values = constraints.get("null_values")
    if isinstance(null_values, list):
        values.extend(value for value in null_values if isinstance(value, str))
    return values


def null_value_matches(value: str, constraints: dict[str, object]) -> bool:
    values = expected_null_values(constraints)
    return not values or value in values


def format_expected_null_values(constraints: dict[str, object]) -> str:
    values = expected_null_values(constraints)
    return " | ".join(values) if values else "<any>"


def datatype_base(datatype: str) -> str:
    generic_index = datatype.find("<")
    separator_index = datatype.find("[")
    end_index = min(index for index in [generic_index if generic_index != -1 else len(datatype), separator_index if separator_index != -1 else len(datatype), len(datatype)])
    return datatype[:end_index]


def is_negative(raw: str) -> bool:
    return raw.startswith("-")


def is_identifier_safe(value: str) -> bool:
    if not value or not value.isascii():
        return False
    if not (value[0].isalpha() or value[0] == "_"):
        return False
    return all(char.isalnum() or char == "_" for char in value[1:])


def validate_cts_payload(payload_text: str) -> str:
    payload = json.loads(payload_text)
    aes = payload.get("aes")
    schema = payload.get("schema")
    options = payload.get("options")
    if not isinstance(aes, list):
        raise ValueError('Missing or invalid "aes" field')
    if not isinstance(schema, dict):
        raise ValueError('Missing or invalid "schema" field')
    for index, key in invalid_json_selector_counts(payload_text, schema, envelope=True):
        schema["rules"][index]["constraints"][key] = None
    result = validate(aes, schema, options if isinstance(options, dict) else None)
    return json.dumps(result)


def add_alternative(rule: dict, alternative: dict) -> dict:
    """Build an independent branch. Keep explicit shared requirements on the owner."""
    common = dict(rule["constraints"])
    branches = common.pop("any_of", None)
    if branches is None:
        shared = {"required", "find_at_least", "find_at_most", "attributes", "closed_attributes"}
        branches = [{k: common.pop(k) for k in list(common) if k not in shared}]
    return {**rule, "constraints": {**common, "any_of": [*branches, alternative]}}


def validate_schema_stream(events: list[dict], schema: dict, options: dict | None = None, *,
                           profile: str = "aes.complete.v1", projection: str | None = None) -> dict:
    """Admit established AES first. Scope the header independently of the body."""
    from .aes import validate_events as admit
    admit(events, profile=profile, projection=projection)
    header = portable_records_to_aeos([{**r, "path": r["header"]} for r in events if "header" in r])
    for event in header:
        event["path"]["segments"].insert(1, {"type": "header"})
        event["sourcePlane"] = "header"
    body = portable_records_to_aeos(events)
    for event in body:
        event["sourcePlane"] = "body"
    return _validate(header + body, schema, options, True, events)


def validate_document(source: str, schema: dict, options: dict | None = None, *, mode: str | None = None) -> dict:
    """Check effective policy and the document's claim before any schema evaluation."""
    from .aes import project_aes
    from .core import CompileOptions, compile_source
    doc = compile_source(source, CompileOptions(target="header-prose", mode=mode))
    errors = doc.conformance_errors()
    if errors:
        return {"schema_checked": False, "diagnostic": doc.inspection.diagnostic(errors[0])}
    result = validate_schema_stream(project_aes(doc), schema, options, projection="aeon.document.v1")
    return {"schema_checked": True, "validation": result}
