from pathlib import Path
import sys
import unittest
from unittest.mock import patch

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

    def assert_numeric_paths(self, source, policy, paths):
        doc = aeon.compile_source(source, aeon.CompileOptions(target="header-prose"))
        self.assertFalse(doc.errors)
        for result in (validate_events(doc.events, policy), aeon.validate_aeos_telex_records(aeon.project_aes(doc), policy)):
            self.assertEqual([(path, "numeric_form_violation") for path in paths],
                             [(e["path"], e["code"]) for e in result["errors"]])

    def test_only_selected_attribute_checks_replace_implicit_defaults(self):
        source = "n@{count:number=1.5}:int=0"
        override = {"attributes": {"count": {"integral": False}}}
        defaults = {"number": {"integral": True}}
        policy = schema(any_of=[override])
        policy["datatype_rules"] = defaults
        self.assert_numeric_paths(source, policy, [])
        implicit = {"rules": [], "datatype_rules": {**defaults, "int": override}}
        self.assert_numeric_paths(source, implicit, [])
        # A failed probe must not consume the default for the selected branch.
        rejected = {**override, "any_of": [{"kind": "StringLiteral"}]}
        self.assert_numeric_paths(source, {**schema(any_of=[rejected, {}]), "datatype_rules": defaults}, ["$.n.@.count"])
        # Common constraints remain independent from the successful branch.
        policy["rules"][0]["constraints"]["attributes"] = {"count": {"integral": True}}
        self.assert_numeric_paths(source, policy, ["$.n.@.count"])

    def test_resolved_owner_keeps_its_own_attribute_defaults(self):
        policy = schema(resolve_reference_form=True, attributes={"count": {}})
        policy["datatype_rules"] = {"number": {"integral": True}}
        for target in ("a=0", "a@{count:number=2}=0"):
            self.assert_numeric_paths(target + ",n@{count:number=1.5}=~a", policy, ["$.n.@.count"])

    def test_resolved_alias_inherits_terminal_defaults_and_its_own_override(self):
        for op, kind in (("~", "clone"), ("~>", "pointer")):
            source = f"n:number=1.5,x={op}n"
            alias = {"reference": "require", "reference_kind": kind, "resolve_reference_form": True}
            policy = schema(integral=False)
            policy["rules"].append({"path": "$.x", "constraints": alias})
            policy["datatype_rules"] = {"number": {"integral": True}}
            self.assert_numeric_paths(source, policy, ["$.x"])
            alias["integral"] = False
            self.assert_numeric_paths(source, policy, [])

    def test_selected_attribute_branches_are_checked_once_per_level(self):
        from aeon import aeos
        for depth in (4, 10):
            source = "n" + "@{a" * depth + "=1}" * depth + "=1"
            doc = aeon.compile_source(source, aeon.CompileOptions(target="header-prose", max_attribute_depth=depth))
            self.assertFalse(doc.errors)
            rule = {"integral": True}
            for _ in range(depth):
                rule = {"any_of": [{"attributes": {"a": rule}}]}
            with patch.object(aeos, "validate_attribute_entry", wraps=aeos.validate_attribute_entry) as calls:
                self.assertTrue(validate_events(doc.events, schema(**rule))["ok"])
                self.assertEqual(depth, calls.call_count)

    def test_recursive_datatype_defaults_check_each_child_rule_once(self):
        from aeon import aeos
        common = {"attributes": {"a": {}}, "any_of": [{"attributes": {"a": {}}}]}
        alternatives = [{"attributes": {"a": {}, "z": {"required": True}}} for _ in range(3)]
        alternatives.append({"attributes": {"a": {}}})
        for depth in (4, 10):
            source = "n" + "@{a" * depth + ":number=1}" * depth + ":number=1"
            doc = aeon.compile_source(source, aeon.CompileOptions(target="header-prose", max_attribute_depth=depth))
            self.assertFalse(doc.errors)
            for rule, width in ((common, 2), ({"any_of": alternatives}, 4)):
                policy = {"rules": [], "datatype_rules": {"number": rule},
                          "resource_policy": {"max_any_of_cases": len(rule["any_of"]), "max_schema_depth": 3}}
                with patch.object(aeos, "validate_attribute_entry", wraps=aeos.validate_attribute_entry) as calls:
                    result = validate_events(doc.events, policy)
                    self.assertTrue(result["ok"], result)
                    self.assertLessEqual(calls.call_count, width * depth)

    def test_rejected_attribute_probes_are_cached_only_for_the_current_owner(self):
        from aeon import aeos
        source = ",".join(f"n{i}@{{a=1}}=1" for i in range(128))
        doc = aeon.compile_source(source, aeon.CompileOptions(target="header-prose"))
        self.assertFalse(doc.errors)
        rejected = [{"attributes": {"a": {"datatype": "string"}}} for _ in range(63)]
        policy = {"rules": [{"selector": "$.*", "constraints": {"any_of": [*rejected, {}]}}]}
        validate_map = aeos.validate_attribute_map

        def observe(path, attrs, constraints, datatype_rules, ctx):
            nonlocal peak
            validate_map(path, attrs, constraints, datatype_rules, ctx)
            peak = max(peak, len(ctx.attribute_cache))

        for extra, limit in (({}, 0), ({"datatype_rules": {"number": {"integral": True}}}, len(rejected))):
            peak = 0
            with patch.object(aeos, "validate_attribute_map", observe):
                result = validate_events(doc.events, {**policy, **extra})
            self.assertTrue(result["ok"], result)
            self.assertLessEqual(peak, limit)

    def test_reused_attribute_checks_preserve_coverage_and_independent_errors(self):
        doc = aeon.compile_source("n@{a@{inner:number=1.5}=1}=1",
                                  aeon.CompileOptions(target="header-prose", max_attribute_depth=2))
        self.assertFalse(doc.errors)
        child = {"attributes": {"inner": {"integral": False}}}
        rejected = {"attributes": {"a": child, "z": {"required": True}}}
        selected = {"attributes": {"a": child}}
        policy = schema(any_of=[rejected, selected])
        policy["datatype_rules"] = {"number": {"integral": True}}
        self.assertTrue(validate_events(doc.events, policy)["ok"])

        child["attributes"]["inner"]["integral"] = True
        policy = schema(**selected)
        policy["rules"].append({"selector": "$.*", "constraints": {**selected, "find_at_least": 1}})
        result = validate_events(doc.events, policy)
        self.assertEqual([("$.n.@.a.@.inner", "numeric_form_violation")] * 2,
                         [(error["path"], error["code"]) for error in result["errors"]])

    def test_invalid_alternatives_fail_before_branch_selection(self):
        for constraints in ({"any_of": None}, {"any_of": [{"any_of": None}]}):
            result = validate_events(aeon.compile_source("n=1").events, schema(**constraints))
            self.assertEqual(["unknown_constraint_key"], codes(result))

    def test_schema_checks_predicate_literal_kind_after_cloning(self):
        for field, text in (("number_form", "integer"), ("kind", "NumberLiteral"), ("container_kind", "list")):
            for value in ("^" + text, "~flag"):
                source = f'flag=^{text}\naeos:schema={{id="s",version="1",rules={{"$.n"={{{field}={value} }}}}}}'
                with self.subTest(source=source), self.assertRaisesRegex(aeon.AeonLoadError, field + " must be a string"):
                    load_schema_text(source)
            load_schema_text(f'flag="{text}"\naeos:schema={{id="s",version="1",rules={{"$.n"={{{field}=~flag}}}}}}')
        with self.assertRaisesRegex(aeon.AeonLoadError, "number_form must be a string"):
            load_schema_text('defaults={number_form=^integer }\naeos:schema={id="s",version="1",rules=[],'
                             'datatype_rules={amount={any_of=[~defaults]}}}')
        # A constraint map can legitimately have the same name as a predicate.
        load_schema_text('aeos:schema={id="s",version="1",rules={"$.n"={attributes={number_form={required=true}}}}}')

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
