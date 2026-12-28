from __future__ import annotations

import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from aeon.aeos import validate, validate_cts_payload, validate_events
from aeon.core import compile_source


class AeosTests(unittest.TestCase):
    def test_empty_envelope(self) -> None:
        result = validate([], {"rules": []})
        self.assertTrue(result["ok"])
        self.assertEqual({}, result["guarantees"])

    def test_duplicate_rule_path(self) -> None:
        result = validate([], {"rules": [{"path": "$.a", "constraints": {}}, {"path": "$.a", "constraints": {}}]})
        self.assertEqual(["duplicate_rule_path"], [error["code"] for error in result["errors"]])

    def test_missing_required(self) -> None:
        result = validate([], {"rules": [{"path": "$.port", "constraints": {"required": True}}]})
        self.assertEqual(["missing_required_field"], [error["code"] for error in result["errors"]])

    def test_closed_world_does_not_exempt_aeon_prefixed_body_events(self) -> None:
        compiled = compile_source('"aeon:payload" = 1')
        result = validate_events(compiled.events, {"world": "closed", "rules": []})
        self.assertTrue(any(error["code"] == "unexpected_binding" for error in result["errors"]))

    def test_kind_mismatch(self) -> None:
        aes = [{"path": {"segments": [{"type": "root"}, {"type": "member", "key": "x"}]}, "key": "x", "value": {"type": "NumberLiteral", "raw": "1", "value": "1"}, "span": [0, 1]}]
        result = validate(aes, {"rules": [{"path": "$.x", "constraints": {"kind": "StringLiteral"}}]})
        self.assertEqual(["kind_mismatch"], [error["code"] for error in result["errors"]])

    def test_temporal_field_constraints(self) -> None:
        compiled = compile_source(
            "ordinary:datetime = 2027-01-31T23:59:59Z\n"
            "leap:datetime = 2016-12-31T23:59:60Z\n"
            "reduced:datetime = 2027-01-31T23:59Z\n"
            "earliest:date = 0001-01-01\n"
        )
        self.assertEqual([], compiled.errors)
        schema = {
            "datatype_rules": {
                "datetime": {
                    "temporal_max_second": 59,
                    "temporal_min_year": 1,
                    "temporal_max_year": 9999,
                },
                "date": {"temporal_min_year": 1, "temporal_max_year": 9999},
            },
            "rules": [],
        }

        result = validate_events(compiled.events, schema)

        self.assertFalse(result["ok"])
        self.assertEqual(
            ["temporal_field_constraint_mismatch"],
            [error["code"] for error in result["errors"]],
        )
        self.assertEqual("$.leap", result["errors"][0]["path"])

    def test_temporal_constraint_declarations_and_applicability(self) -> None:
        compiled = compile_source('value:string = "not temporal"')
        self.assertEqual([], compiled.errors)
        inapplicable = validate_events(compiled.events, {
            "rules": [{"path": "$.value", "constraints": {"temporal_max_second": 59}}],
        })
        self.assertEqual(["constraint_inapplicable"], [error["code"] for error in inapplicable["errors"]])

        invalid_constraints = (
            {"temporal_max_second": 61},
            {"temporal_max_second": 59.5},
            {"temporal_max_fraction_digits": -1},
            {"temporal_max_fraction_digits": 9.5},
            {"temporal_min_year": 0},
            {"temporal_max_year": 10000},
            {"temporal_min_year": 2027, "temporal_max_year": 2026},
        )
        for constraints in invalid_constraints:
            with self.subTest(constraints=constraints):
                result = validate([], {"rules": [{"path": "$.value", "constraints": constraints}]})
                self.assertEqual(["unknown_constraint_key"], [error["code"] for error in result["errors"]])

    def test_schema_wide_temporal_precision_applies_to_untyped_literals(self) -> None:
        compiled = compile_source(
            "allowed = 23:55:59.999999999\n"
            "too_precise = 23:55:59.1234567890\n"
            "leap = 23:55:60.5\n"
            "reduced = 23:55\n"
        )
        self.assertEqual([], compiled.errors)
        result = validate_events(compiled.events, {
            "rules": [{
                "selector": "$.**%timeLiteral",
                "constraints": {
                    "temporal_max_second": 59,
                    "temporal_max_fraction_digits": 9,
                },
            }],
        })

        self.assertCountEqual(
            ["$.too_precise", "$.leap"],
            [error["path"] for error in result["errors"]],
        )
        self.assertTrue(all(error["code"] == "temporal_field_constraint_mismatch" for error in result["errors"]))

    def test_datatype_constraint_requires_exact_label(self) -> None:
        aes = [{"path": {"segments": [{"type": "root"}, {"type": "member", "key": "x"}]}, "key": "x", "datatype": "user-id", "value": {"type": "StringLiteral", "raw": '"U-1"', "value": "U-1"}, "span": [0, 1]}]
        matching = validate(aes, {"rules": [{"path": "$.x", "constraints": {"datatype": "user-id"}}]})
        self.assertTrue(matching["ok"])

        mismatched = validate(aes, {"rules": [{"path": "$.x", "constraints": {"datatype": "product-id"}}]})
        self.assertEqual(["datatype_mismatch"], [error["code"] for error in mismatched["errors"]])

        missing = validate([{key: value for key, value in aes[0].items() if key != "datatype"}], {"rules": [{"path": "$.x", "constraints": {"datatype": "user-id"}}]})
        self.assertEqual(["datatype_mismatch"], [error["code"] for error in missing["errors"]])

    def test_radix_constraint_for_radix_literals(self) -> None:
        aes = [{"path": {"segments": [{"type": "root"}, {"type": "member", "key": "bits"}]}, "key": "bits", "value": {"type": "RadixLiteral", "raw": "%1050", "value": "1050"}, "span": [28, 33]}]
        result = validate(aes, {"rules": [{"path": "$.bits", "constraints": {"kind": "RadixLiteral", "radix": 2}}]})
        self.assertTrue(any(error["code"] == "numeric_form_violation" and error["path"] == "$.bits" for error in result["errors"]))

    def test_container_kind_and_representation_kind(self) -> None:
        events = compile_source("items = [1, 2]").events
        constraints = {"kind": "ListNode", "container_kind": "list"}
        policy = {"rules": [{"path": "$.items", "constraints": constraints}]}
        self.assertTrue(validate_events(events, policy)["ok"])
        constraints["container_kind"] = "tuple"
        self.assertEqual(["WRONG_CONTAINER_KIND"], [e["code"] for e in validate_events(events, policy)["errors"]])

    def test_multiple_null_values(self) -> None:
        aes = [{"path": {"segments": [{"type": "root"}, {"type": "member", "key": "reason"}]}, "key": "reason", "value": {"type": "NullLiteral", "raw": "!notApplicable", "value": "notApplicable"}, "span": [0, 14]}]
        passing = validate(aes, {"rules": [{"path": "$.reason", "constraints": {"kind": "StringLiteral", "nullable": True, "null_values": ["none", "notApplicable"]}}]})
        self.assertTrue(passing["ok"])
        failing = validate(aes, {"rules": [{"path": "$.reason", "constraints": {"kind": "StringLiteral", "nullable": True, "null_values": ["none", "tombstone"]}}]})
        self.assertTrue(any(error["code"] == "null_value_mismatch" and error["path"] == "$.reason" for error in failing["errors"]))

    def test_accepts_indexed_node_child_paths(self) -> None:
        compiled = compile_source("<page:node(:int32 = 3)>")
        self.assertEqual([], compiled.errors)
        result = validate_events(compiled.events, {"rules": [{"path": "$.page", "constraints": {"kind": "NodeLiteral"}}, {"path": "$.page[0]", "constraints": {"kind": "NumberLiteral"}}]})
        self.assertTrue(result["ok"])
        self.assertEqual([], result["errors"])

    def test_rejects_indexed_node_child_kind_mismatch(self) -> None:
        compiled = compile_source("<page:node(:int32 = 3)>")
        self.assertEqual([], compiled.errors)
        result = validate_events(compiled.events, {"rules": [{"path": "$.page[0]", "constraints": {"kind": "StringLiteral"}}]})
        self.assertEqual(["kind_mismatch"], [error["code"] for error in result["errors"]])

    def test_sansa_selector_rules_apply_to_indexed_children_without_requiring_placeholder(self) -> None:
        compiled = compile_source("contact:object = { measurements:list<number> = [3, 4, 5] }")
        self.assertEqual([], compiled.errors)
        result = validate_events(compiled.events, {"rules": [{"selector": "$.contact.measurements.*", "constraints": {"find_at_least": 1, "kind": "NumberLiteral"}}]})
        self.assertTrue(result["ok"])
        self.assertEqual([], result["errors"])

        failing = validate_events(compiled.events, {"rules": [{"selector": "$.contact.measurements.*", "constraints": {"find_at_least": 1, "kind": "StringLiteral"}}]})
        self.assertTrue(any(error["code"] == "kind_mismatch" and error["path"] == "$.contact.measurements[0]" for error in failing["errors"]))
        self.assertFalse(any(error["code"] == "missing_required_field" and error["path"] == "$.contact.measurements.*" for error in failing["errors"]))

    def test_legacy_bracket_wildcard_rule_address_is_rejected(self) -> None:
        compiled = compile_source("contact:object = { measurements:list<number> = [3] }")
        self.assertEqual([], compiled.errors)
        result = validate_events(compiled.events, {"rules": [{"path": "$.contact.measurements[*]", "constraints": {"required": True, "kind": "NumberLiteral"}}]})
        self.assertFalse(result["ok"])
        self.assertEqual(["invalid_schema_policy"], [error["code"] for error in result["errors"]])

    def test_sansa_selector_rules_accept_any_matching_constraint_branch(self) -> None:
        aes = [
            {"path": {"segments": [{"type": "root"}, {"type": "member", "key": "page"}, {"type": "index", "index": 0}]}, "key": "0", "value": {"type": "StringLiteral", "raw": '"Intro"', "value": "Intro"}, "span": [1, 2]},
            {"path": {"segments": [{"type": "root"}, {"type": "member", "key": "page"}, {"type": "index", "index": 1}]}, "key": "1", "value": {"type": "NodeLiteral", "tag": "section", "children": []}, "span": [3, 4]},
        ]
        result = validate(aes, {"rules": [{"selector": "$.page.*", "constraints": {"find_at_least": 1, "any_of": [{"kind": "StringLiteral"}, {"kind": "NodeLiteral"}]}}]})
        self.assertTrue(result["ok"])
        self.assertEqual([], result["errors"])

    def test_schema_expresses_generic_container_content_claims(self) -> None:
        aes = [
            {"path": {"segments": [{"type": "root"}, {"type": "member", "key": "numbers"}]}, "key": "numbers", "datatype": "list<number>", "value": {"type": "ListNode", "elements": []}, "span": [1, 2]},
            {"path": {"segments": [{"type": "root"}, {"type": "member", "key": "numbers"}, {"type": "index", "index": 0}]}, "key": "0", "datatype": "string", "value": {"type": "StringLiteral", "raw": '"bad"', "value": "bad"}, "span": [2, 3]},
            {"path": {"segments": [{"type": "root"}, {"type": "member", "key": "point"}]}, "key": "point", "datatype": "tuple<number>", "value": {"type": "TupleLiteral", "elements": []}, "span": [4, 5]},
            {"path": {"segments": [{"type": "root"}, {"type": "member", "key": "point"}, {"type": "index", "index": 1}]}, "key": "1", "datatype": "string", "value": {"type": "StringLiteral", "raw": '"bad"', "value": "bad"}, "span": [5, 6]},
            {"path": {"segments": [{"type": "root"}, {"type": "member", "key": "scores"}]}, "key": "scores", "datatype": "object<number>", "value": {"type": "ObjectNode", "bindings": []}, "span": [7, 8]},
            {"path": {"segments": [{"type": "root"}, {"type": "member", "key": "scores"}, {"type": "member", "key": "bob"}]}, "key": "bob", "datatype": "string", "value": {"type": "StringLiteral", "raw": '"bad"', "value": "bad"}, "span": [8, 9]},
            {"path": {"segments": [{"type": "root"}, {"type": "member", "key": "group"}]}, "key": "group", "datatype": "node", "value": {"type": "NodeLiteral", "tag": "group", "datatype": "node<node>", "children": []}, "span": [10, 11]},
            {"path": {"segments": [{"type": "root"}, {"type": "member", "key": "group"}, {"type": "index", "index": 1}]}, "key": "1", "value": {"type": "StringLiteral", "raw": '"bad"', "value": "bad"}, "span": [11, 12]},
        ]
        result = validate(aes, {"rules": [
            {"path": "$.numbers", "constraints": {"kind": "ListNode", "datatype": "list<number>"}},
            {"selector": "$.numbers.*", "constraints": {"kind": "NumberLiteral"}},
            {"path": "$.point", "constraints": {"kind": "TupleLiteral", "datatype": "tuple<number>"}},
            {"selector": "$.point.*", "constraints": {"kind": "NumberLiteral"}},
            {"path": "$.scores", "constraints": {"kind": "ObjectNode", "datatype": "object<number>"}},
            {"selector": "$.scores.*", "constraints": {"kind": "NumberLiteral"}},
            {"path": "$.group", "constraints": {"kind": "NodeLiteral"}},
            {"selector": "$.group.*", "constraints": {"kind": "NodeLiteral"}},
        ]})
        self.assertFalse(result["ok"])
        expected = {
            "$.numbers[0]": {"kind_mismatch"},
            "$.point[1]": {"tuple_element_kind_mismatch"},
            "$.scores.bob": {"kind_mismatch"},
            "$.group[1]": {"kind_mismatch"},
        }
        for path, codes in expected.items():
            self.assertTrue(any(error["code"] in codes and error["path"] == path for error in result["errors"]))

    def test_requires_attribute_entries_when_declared_in_schema(self) -> None:
        compiled = compile_source("value:number = 3")
        self.assertEqual([], compiled.errors)
        result = validate_events(compiled.events, {"rules": [{"path": "$.value", "constraints": {"kind": "NumberLiteral", "attributes": {"unit": {"required": True, "kind": "StringLiteral", "datatype": "string"}}}}]})
        self.assertEqual(["missing_required_field"], [error["code"] for error in result["errors"]])

    def test_checks_attribute_entry_kind_and_datatype(self) -> None:
        compiled = compile_source('value@{unit:symbol = |cm|}:number = 3')
        self.assertEqual([], compiled.errors)
        result = validate_events(compiled.events, {"rules": [{"path": "$.value", "constraints": {"attributes": {"unit": {"kind": "NumberLiteral", "datatype": "string"}}}}]})
        self.assertEqual([("datatype_mismatch", "$.value.@.unit"), ("kind_mismatch", "$.value.@.unit")],
                         [(error["code"], error["path"]) for error in result["errors"]])

    def test_rejects_unexpected_attribute_entries_when_closed_attributes_is_true(self) -> None:
        aes = [{
            "path": {"segments": [{"type": "root"}, {"type": "member", "key": "value"}]},
            "key": "value",
            "datatype": "number",
            "annotations": {
                "unit": {"value": {"type": "StringLiteral", "raw": '"cm"', "value": "cm"}, "datatype": "string"},
                "extra": {"value": {"type": "StringLiteral", "raw": '"x"', "value": "x"}, "datatype": "string"},
            },
            "value": {"type": "NumberLiteral", "raw": "3", "value": "3"},
            "span": [0, 1],
        }]
        result = validate(aes, {"rules": [{"path": "$.value", "constraints": {"attributes": {"unit": {"kind": "StringLiteral"}}, "closed_attributes": True}}]})
        self.assertTrue(any(error["code"] == "unexpected_attribute_entry" and error["path"] == "$.value.@.extra" for error in result["errors"]))

    def test_recurses_into_nested_attribute_entries(self) -> None:
        aes = [{
            "path": {"segments": [{"type": "root"}, {"type": "member", "key": "value"}]},
            "key": "value",
            "datatype": "number",
            "annotations": {
                "meta": {
                    "value": {"type": "ObjectNode", "bindings": [], "attributes": []},
                    "annotations": {
                        "label": {"value": {"type": "NumberLiteral", "raw": "7", "value": "7"}, "datatype": "n"},
                    },
                },
            },
            "value": {"type": "NumberLiteral", "raw": "3", "value": "3"},
            "span": [0, 1],
        }]
        result = validate(aes, {"rules": [{"path": "$.value", "constraints": {"attributes": {"meta": {"attributes": {"label": {"kind": "StringLiteral"}}}}}}]})
        self.assertTrue(any(error["code"] == "kind_mismatch" and error["path"] == "$.value.@.meta.@.label" for error in result["errors"]))

    def test_applies_datatype_rules_to_attribute_entries_automatically(self) -> None:
        aes = [{
            "path": {"segments": [{"type": "root"}, {"type": "member", "key": "value"}]},
            "key": "value",
            "datatype": "number",
            "annotations": {
                "unit": {"value": {"type": "NumberLiteral", "raw": "-7", "value": "-7"}, "datatype": "uint"},
            },
            "value": {"type": "NumberLiteral", "raw": "3", "value": "3"},
            "span": [0, 1],
        }]
        result = validate(aes, {"rules": [{"path": "$.value", "constraints": {"attributes": {"unit": {}}}}], "datatype_rules": {"uint": {"kind": "NumberLiteral", "sign": "unsigned"}}})
        self.assertTrue(any(error["code"] == "numeric_form_violation" and error["path"] == "$.value.@.unit" for error in result["errors"]))

    def test_literal_widening_and_cardinality_constraints(self) -> None:
        aes = [
            {
                "path": {"segments": [{"type": "root"}, {"type": "member", "key": "app"}]},
                "key": "app",
                "value": {
                    "type": "ObjectNode",
                    "bindings": [
                        {"type": "Binding", "key": "a", "value": {"type": "StringLiteral", "raw": '"a"', "value": "a"}},
                        {"type": "Binding", "key": "b", "value": {"type": "StringLiteral", "raw": '"b"', "value": "b"}},
                    ],
                },
                "span": [0, 13],
            },
            {
                "path": {"segments": [{"type": "root"}, {"type": "member", "key": "name"}]},
                "key": "name",
                "value": {"type": "NullLiteral", "raw": "!notApplicable", "value": "notApplicable"},
                "span": [14, 28],
            },
            {
                "path": {"segments": [{"type": "root"}, {"type": "member", "key": "visible"}]},
                "key": "visible",
                "value": {"type": "ToggleLiteral", "raw": "on", "value": "on"},
                "span": [29, 31],
            },
            {
                "path": {"segments": [{"type": "root"}, {"type": "member", "key": "score"}]},
                "key": "score",
                "value": {"type": "InfinityLiteral", "raw": "Infinity", "value": "Infinity"},
                "span": [32, 40],
            },
        ]
        result = validate(aes, {"rules": [
            {"path": "$.app", "constraints": {"kind": "ObjectNode", "max_children": 1}},
            {"path": "$.name", "constraints": {"kind": "StringLiteral", "nullable": True, "null_value": "none"}},
            {"path": "$.visible", "constraints": {"kind": "ToggleLiteral", "toggle_pair": "yes_no"}},
            {"path": "$.score", "constraints": {"kind": "NumberLiteral", "allow_infinity": True}},
        ]})
        self.assertEqual([
            "container_cardinality_mismatch",
            "null_value_mismatch",
            "toggle_pair_mismatch",
        ], [error["code"] for error in result["errors"]])

    def test_reference_policy_forbids_references(self) -> None:
        aes = [{"path": {"segments": [{"type": "root"}, {"type": "member", "key": "x"}]}, "key": "x", "value": {"type": "CloneReference"}, "span": [0, 1]}]
        result = validate(aes, {"rules": [], "reference_policy": "forbid"})
        self.assertEqual(["reference_forbidden"], [error["code"] for error in result["errors"]])

    def test_reference_kind_rejects_wrong_reference(self) -> None:
        aes = [{"path": {"segments": [{"type": "root"}, {"type": "member", "key": "x"}]}, "key": "x", "value": {"type": "PointerReference"}, "span": [0, 1]}]
        result = validate(aes, {"rules": [{"path": "$.x", "constraints": {"reference": "require", "reference_kind": "clone"}}]})
        self.assertEqual(["reference_kind_mismatch"], [error["code"] for error in result["errors"]])

    def test_invalid_reference_constraints_fail_schema_validation(self) -> None:
        result = validate([], {"rules": [{"path": "$.x", "constraints": {"reference_kind": "clone"}}]})
        self.assertEqual(["invalid_reference_constraint"], [error["code"] for error in result["errors"]])

    def test_reference_target_pattern_matches_canonicalized_target(self) -> None:
        aes = [{
            "path": {"segments": [{"type": "root"}, {"type": "member", "key": "postcode"}]},
            "key": "postcode",
            "value": {"type": "CloneReference", "path": ["safe keys", "postcode"]},
            "span": [0, 12],
        }]
        result = validate(aes, {"rules": [{"path": "$.postcode", "constraints": {"reference_target_pattern": '^\\$\\.\\["safe keys"\\]\\.postcode$'}}]})
        self.assertTrue(result["ok"])

    def test_reference_target_pattern_rejects_disallowed_target(self) -> None:
        aes = [{
            "path": {"segments": [{"type": "root"}, {"type": "member", "key": "postcode"}]},
            "key": "postcode",
            "value": {"type": "CloneReference", "path": ["ages", 3]},
            "span": [0, 18],
        }]
        result = validate(aes, {"rules": [{"path": "$.postcode", "constraints": {"reference": "require", "reference_kind": "clone", "reference_target_pattern": '^\\$\\.postcodes\\[\\d+\\]$'}}]})
        self.assertTrue(any(error["code"] == "reference_target_mismatch" for error in result["errors"]))

    def test_pattern_rejects_non_portable_syntax(self) -> None:
        for pattern in ["^(?=ABC).+$", "^(A)\\1$", "^(A+)+$"]:
            with self.subTest(pattern=pattern):
                result = validate([], {"rules": [{"path": "$.code", "constraints": {"kind": "StringLiteral", "pattern": pattern}}]})
                self.assertEqual(["unknown_constraint_key"], [error["code"] for error in result["errors"]])

    def test_datatype_rule_pattern_applies_to_separator_literals(self) -> None:
        aes = [
            {
                "path": {"segments": [{"type": "root"}, {"type": "member", "key": "ip"}]},
                "key": "ip",
                "datatype": "kadot",
                "value": {"type": "SeparatorLiteral", "raw": "^198.0.126.255", "value": "198.0.126.255"},
                "span": [0, 14],
            },
            {
                "path": {"segments": [{"type": "root"}, {"type": "member", "key": "dimensions"}]},
                "key": "dimensions",
                "datatype": "kadot",
                "value": {"type": "SeparatorLiteral", "raw": "^300x250", "value": "300x250"},
                "span": [15, 23],
            },
        ]
        result = validate(aes, {
            "rules": [{"path": "$.ip", "constraints": {}}, {"path": "$.dimensions", "constraints": {}}],
            "datatype_rules": {"kadot": {"kind": "SeparatorLiteral", "pattern": "^[0-9.]+$"}},
        })
        self.assertFalse(result["ok"])
        self.assertFalse(any(error["path"] == "$.ip" for error in result["errors"]))
        self.assertTrue(any(error["path"] == "$.dimensions" and error["code"] == "pattern_mismatch" for error in result["errors"]))

    def test_reference_target_pattern_rejects_non_portable_syntax(self) -> None:
        result = validate([], {"rules": [{"path": "$.postcode", "constraints": {"reference": "require", "reference_target_pattern": "^(\\$\\.postcodes)\\1$"}}]})
        self.assertEqual(["invalid_reference_constraint"], [error["code"] for error in result["errors"]])

    def test_resolve_reference_form_checks_terminal_literal(self) -> None:
        aes = [
            {"path": {"segments": [{"type": "root"}, {"type": "member", "key": "source"}]}, "key": "source", "value": {"type": "NumberLiteral", "raw": "2000", "value": "2000"}, "span": [0, 4]},
            {"path": {"segments": [{"type": "root"}, {"type": "member", "key": "postcode"}]}, "key": "postcode", "value": {"type": "CloneReference", "path": ["source"]}, "span": [5, 13]},
        ]
        result = validate(aes, {"rules": [{"path": "$.postcode", "constraints": {"kind": "NumberLiteral", "integral": True, "min_value": "1000", "max_value": "9999", "resolve_reference_form": True}}]})
        self.assertTrue(result["ok"])

    def test_resolve_reference_form_keeps_missing_targets_core_owned(self) -> None:
        aes = [{
            "path": {"segments": [{"type": "root"}, {"type": "member", "key": "postcode"}]},
            "key": "postcode",
            "value": {"type": "CloneReference", "path": ["missing"]},
            "span": [0, 9],
        }]
        result = validate(aes, {"rules": [{"path": "$.postcode", "constraints": {"kind": "NumberLiteral", "integral": True, "min_value": "1000", "max_value": "9999", "resolve_reference_form": True}}]})
        self.assertTrue(result["ok"])

    def test_decimal_bounds_are_compared_exactly(self) -> None:
        aes = [{
            "path": {"segments": [{"type": "root"}, {"type": "member", "key": "value"}]},
            "key": "value",
            "value": {
                "type": "NumberLiteral",
                "raw": "0.1000000000000000000000000000000001",
                "value": "0.1000000000000000000000000000000001",
            },
            "span": [0, 36],
        }]
        result = validate(aes, {"rules": [{"path": "$.value", "constraints": {"kind": "NumberLiteral", "number_form": "decimal", "max_value": "0.1"}}]})
        self.assertFalse(result["ok"])
        self.assertTrue(any(error["code"] == "numeric_form_violation" for error in result["errors"]))

    def test_invalid_and_reversed_bounds_fail_schema_validation(self) -> None:
        invalid = validate([], {"rules": [{"path": "$.value", "constraints": {"min_value": "not-a-number"}}]})
        self.assertFalse(invalid["ok"])
        reversed_bounds = validate([], {"rules": [{"path": "$.value", "constraints": {"min_value": "2", "max_value": "1"}}]})
        self.assertFalse(reversed_bounds["ok"])

    def test_invalid_and_reversed_datatype_rule_bounds_fail_schema_validation(self) -> None:
        result = validate([], {
            "rules": [],
            "datatype_rules": {
                "malformed": {"min_value": 1},
                "reversed": {"min_value": "2", "max_value": "1"},
            },
        })
        self.assertFalse(result["ok"])
        self.assertEqual(
            ["datatype_rules.malformed", "datatype_rules.reversed"],
            [error["path"] for error in result["errors"]],
        )

    def test_explicit_null_bounds_fail_schema_validation(self) -> None:
        rule_result = validate([], {
            "rules": [{"path": "$.value", "constraints": {"min_value": None}}],
        })
        datatype_result = validate([], {
            "rules": [],
            "datatype_rules": {"number": {"max_value": None}},
        })

        self.assertFalse(rule_result["ok"])
        self.assertFalse(datatype_result["ok"])
        self.assertTrue(all(
            error["code"] == "unknown_constraint_key"
            for result in (rule_result, datatype_result)
            for error in result["errors"]
        ))

    def test_numeric_bounds_accept_ascii_digits_only(self) -> None:
        result = validate([], {"rules": [{"path": "$.value", "constraints": {"min_value": "١"}}]})
        self.assertFalse(result["ok"])
        self.assertTrue(any(error["code"] == "unknown_constraint_key" for error in result["errors"]))

    def test_gp_temporal_context_policy_rejects_mixed_timescale_anchors(self) -> None:
        values = [
            "2026-01-01T09:10:10Z&TAI",
            "2026-01-01T09:10:10+01:00&GPS",
            "2026-01-01T09:10:10-00:00&TAI",
            "2026-01-01T09:10:10&TAI",
            "2026-01-01T09:10:10Z&UTC",
        ]
        aes = [{
            "path": {"segments": [{"type": "root"}, {"type": "member", "key": f"value{index}"}]},
            "key": f"value{index}",
            "value": {"type": "WTCDateTimeLiteral", "raw": f"@{value}", "value": value},
            "span": [index, index + 1],
        } for index, value in enumerate(values)]
        schema = {"rules": [{
            "path": f"$.value{index}",
            "constraints": {"temporal_context_policy": "aeon.gp.temporal.v1"},
        } for index in range(len(values))]}

        result = validate(aes, schema)

        self.assertEqual(
            [("$.value0", "temporal_context_conflict"), ("$.value1", "temporal_context_conflict")],
            [(error["path"], error["code"]) for error in result["errors"]],
        )

        invalid = validate([], {"rules": [{"path": "$.when", "constraints": {"temporal_context_policy": "document-selected"}}]})
        self.assertEqual(["unknown_constraint_key"], [error["code"] for error in invalid["errors"]])

    def test_cts_payload_adapter(self) -> None:
        payload = json.dumps({"aes": [], "schema": {"rules": []}, "options": {}})
        parsed = json.loads(validate_cts_payload(payload))
        self.assertTrue(parsed["ok"])


if __name__ == "__main__":
    unittest.main()
