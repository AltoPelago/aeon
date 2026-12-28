from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import aeon
from aeon.aeos import validate, validate_events
from aeon.api import load_schema_text


def schema(**constraints):
    return {"rules": [{"path": "$.n", "constraints": constraints}]}


def codes(result):
    return [error["code"] for error in result["errors"]]


class NumberConstraintsTests(unittest.TestCase):
    def test_native_and_portable_form_integrality_and_guarantees(self):
        cases = (
            ("42", "integer", True),
            ("-1_000", "integer", True),
            ("42.0", "decimal", True),
            ("1_000.0_0", "decimal", True),
            (".5", "decimal", False),
            ("9007199254740993.0000000000000001", "decimal", False),
            ("1.0E+03", "exponent", True),
            ("4.2e1", "exponent", True),
            ("+4_200e-2", "exponent", True),
            ("4.2e0", "exponent", False),
            ("12e-1", "exponent", False),
            ("-0.0e-333", "exponent", True),
        )
        for raw, form, integral in cases:
            with self.subTest(raw=raw):
                doc = aeon.compile_source(f"n={raw}", aeon.CompileOptions(target="header-prose"))
                policy = schema(kind="NumberLiteral", number_form=form, integral=integral)
                self.assertFalse(doc.errors)
                for result in (
                    validate_events(doc.events, policy),
                    aeon.validate_aeos_stream(aeon.project_aes(doc), policy, projection="aeon.document.v1"),
                ):
                    self.assertTrue(result["ok"], result)
                    labels = result["guarantees"]["$.n"]
                    self.assertIn("float-representable", labels)
                    self.assertEqual(integral, "integer-representable" in labels)
                self.assertEqual(["numeric_form_violation"], codes(validate_events(doc.events, schema(integral=not integral))))

    def test_huge_exponents_use_exact_digit_comparison(self):
        huge = "9" * 5000
        for token, integral in (("1e" + huge, True), ("1e-" + huge, False), ("-0e-" + huge, True)):
            event = {"path": "$.n", "value": {"type": "NumberLiteral", "value": token}}
            result = validate_events([event], schema(number_form="exponent", integral=integral))
            self.assertTrue(result["ok"], result)

    def test_independent_failures_in_order(self):
        doc = aeon.compile_source("n = -4.2")
        constraints = schema(number_form="integer", integral=True, sign="unsigned")
        result = validate_events(doc.events, constraints)
        self.assertEqual(["numeric_form_violation"] * 3, codes(result))
        self.assertIn("number_form", result["errors"][0]["message"])
        self.assertIn("integral", result["errors"][1]["message"])
        self.assertIn("unsigned", result["errors"][2]["message"])
        self.assertEqual({}, result["guarantees"])

    def test_inapplicable_unless_kind_already_failed(self):
        for raw in ('"42"', "NaN", "Infinity"):
            with self.subTest(raw=raw):
                doc = aeon.compile_source(f"n={raw}")
                self.assertFalse(doc.errors)
                self.assertEqual(["constraint_inapplicable"], codes(validate_events(doc.events, schema(number_form="integer", integral=False))))
                self.assertEqual(["kind_mismatch"], codes(validate_events(doc.events, schema(kind="NumberLiteral", integral=False))))
        doc = aeon.compile_source("n=Infinity")
        self.assertTrue(validate_events(doc.events, schema(kind="NumberLiteral", allow_infinity=True))["ok"])
        self.assertEqual(["constraint_inapplicable"], codes(validate_events(doc.events, schema(kind="NumberLiteral", allow_infinity=True, integral=True))))

    def test_nested_alternatives_attributes_and_datatype_rules(self):
        doc = aeon.compile_source("n@{size:number=4.2e1} = 1.5")
        self.assertFalse(doc.errors)
        choices = [{"number_form": "integer"}, {"integral": False}]
        rejected = schema(any_of=choices, attributes={"size": {"any_of": choices}})
        errors = validate_events(doc.events, rejected)["errors"]
        self.assertEqual([("kind_mismatch", "$.n.@.size")], [(e["code"], e["path"]) for e in errors])
        accepted = schema(any_of=choices, attributes={"size": {"number_form": "exponent", "integral": True}})
        self.assertTrue(validate_events(doc.events, accepted)["ok"])
        policy = {"rules": [], "datatype_rules": {"number": {"integral": False}}}
        self.assertEqual(["numeric_form_violation"], codes(validate_events(doc.events, policy)))

    def test_nested_attribute_defaults_apply_once_and_can_be_overridden(self):
        doc = aeon.compile_source("n@{count:amount=1.5} = 0", aeon.CompileOptions(target="header-prose"))
        self.assertFalse(doc.errors)
        records = aeon.project_aes(doc)
        for override in ({}, {"integral": False}):
            policy = schema(attributes={"count": {"required": True, **override}})
            policy["datatype_rules"] = {"amount": {"kind": "NumberLiteral", "integral": True}}
            for result in (validate_events(doc.events, policy), aeon.validate_aeos_telex_records(records, policy)):
                expected = [] if override else [("$.n.@.count", "numeric_form_violation")]
                self.assertEqual(expected, [(e["path"], e["code"]) for e in result["errors"]])

    def test_supplemental_rule_respects_primary_override(self):
        doc = aeon.compile_source("n:number=1.5")
        policy = schema(integral=False)
        policy["rules"].append({"selector": "$.*", "constraints": {"find_at_least": 1}})
        policy["datatype_rules"] = {"number": {"integral": True}}
        self.assertTrue(validate_events(doc.events, policy)["ok"])
        policy["rules"].reverse()
        self.assertTrue(validate_events(doc.events, policy)["ok"])

    def test_aeon_toggles_are_not_boolean_constraints(self):
        for source in (
            'rules = { "$.n" = { integral=on } }',
            'rules = [{ path:sansa=$.n, constraints=~defaults }]',
            'rules = [{ path:sansa=$.n, constraints={ attributes={a={integral=yes}} } }]',
            'datatype_rules = { amount={ any_of=[{integral=off}] } }',
        ):
            with self.subTest(source=source), self.assertRaisesRegex(aeon.AeonLoadError, "integral must be boolean"):
                load_schema_text('defaults={integral=no}\naeos:schema = { id="sample", version="1", ' + source + ' }')

    def test_recursive_schema_rejection_and_legacy_keys(self):
        for constraint in ({"type": "NumberLiteral"}, {"type_is": "list"}):
            self.assertEqual(["unknown_constraint_key"], codes(validate([], schema(**constraint))))
        for constraint in (
            {"kind": "FloatLiteral"}, {"kind": "IntegerLiteral"}, {"kind": None}, {"kind": ""},
            {"container_kind": "array"}, {"number_form": "float"}, {"number_form": []}, {"number_form": None},
            {"integral": 0}, {"integral": 1}, {"integral": "true"}, {"integral": None},
        ):
            with self.subTest(constraint=constraint):
                for policy in (schema(**constraint), schema(attributes={"size": {"any_of": [constraint]}}),
                               {"rules": [], "datatype_rules": {"size": constraint}}):
                    self.assertEqual(["invalid_schema_policy"], codes(validate([], policy)))

    def test_json_and_aeon_schema_loading(self):
        for source in (
            '{"schema_id":"sample","schema_version":"1","rules":[{"path":"$.n","constraints":{"kind":"NumberLiteral","integral":false}}]}',
            'aeos:schema = { id="sample", version="1", rules = { "$.n" = {kind="NumberLiteral", integral=false} } }',
        ):
            with self.subTest(source=source):
                policy = load_schema_text(source)
                self.assertTrue(validate_events(aeon.compile_source("n=0.2").events, policy)["ok"])
                self.assertEqual(["numeric_form_violation"], codes(validate_events(aeon.compile_source("n=4.0").events, policy)))
