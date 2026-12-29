import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from aeon.aeos import validate_cts_payload, validate_events, validate_telex, validate_telex_records
from aeon.api import AeonLoadError, load_schema_file, load_schema_text
from aeon.core import compile_source
from aeon.telex import encode_telex


SCHEMA = '''aeos:schema = {
    id = "example.contacts"
    version = "1"
    rules:list<object> = [{
        selector:sansa = $.contacts.*.email
        constraints = {required = true, find_at_least = 1}
    }]
}'''
CONTACTS = 'contacts = [{email = "alice@example.com"}, {name = "Bob"}]'


class AeosSelectorPresenceTests(unittest.TestCase):
    def test_schema_file_reports_bobs_missing_email(self):
        with TemporaryDirectory() as directory:
            path = Path(directory, "contacts.aeos")
            path.write_text(SCHEMA, encoding="utf-8")
            schema = load_schema_file(path)
        compiled = compile_source(CONTACTS)
        self.assertEqual(compiled.errors, [])
        result = validate_events(compiled.events, schema)
        self.assertEqual([(d["code"], d["path"], d["span"]) for d in result["errors"]],
                         [("missing_required_field", "$.contacts[1].email", None)])

    def test_named_siblings_charge_expansions_in_resolver_order(self):
        schema = {"rules": [{"selector": "$.*.contact", "constraints": {"required": True}}],
                  "resource_policy": {"max_selector_expansions": 1}}
        events = compile_source("profile = {}\na = {}").events
        result = validate_events(events, schema)
        self.assertEqual([(d["code"], d["path"]) for d in result["errors"]],
                         [("missing_required_field", "$.profile.contact"),
                          ("invalid_schema_policy", "$.*.contact")])

    def test_overlapping_rules_share_phase_order(self):
        schema = {"world": "closed", "rules": [
            {"path": "$.a", "constraints": {"min_length": 3}},
            {"selector": "$.a", "constraints": {"find_at_least": 1, "kind": "NumberLiteral"}},
        ]}
        events = compile_source('a = "x"\nb = "y"').events
        result = validate_events(events, schema)
        self.assertEqual([d["code"] for d in result["errors"]],
                         ["kind_mismatch", "string_length_violation", "unexpected_binding"])

    def test_independent_families_preserve_rule_and_match_order(self):
        events = compile_source('area = "y"\nzone = "x"').events
        wildcard = {"selector": "$.*", "constraints": {"find_at_least": 1, "kind": "NumberLiteral"}}
        zone = {"path": "$.zone", "constraints": {"pattern": "^[A-Z]+$", "min_length": 3}}
        area = {"path": "$.area", "constraints": {"min_length": 3, "pattern": "^[A-Z]+$"}}
        for rules in ([zone, area, wildcard], [area, wildcard]):
            result = validate_events(events, {"rules": rules})
            exact = [rule["path"] for rule in rules[:-1]]
            self.assertEqual([(d["code"], d["path"]) for d in result["errors"]],
                             [("kind_mismatch", "$.area"), ("kind_mismatch", "$.zone")]
                             + [(code, path) for code in ("string_length_violation", "pattern_mismatch")
                                for path in exact])

    def test_bounds_charge_contacts_in_selector_order(self):
        schema = load_schema_text(SCHEMA)
        schema["resource_policy"] = {"max_selector_expansions": 1}
        result = validate_events(compile_source(CONTACTS).events, schema)
        self.assertEqual([(d["code"], d["path"]) for d in result["errors"]],
                         [("invalid_schema_policy", "$.contacts.*.email")])

    def test_cloned_count_rejects_fraction_before_rounding(self):
        clone = SCHEMA.replace(
            'constraints = {required = true, find_at_least = 1}',
            'constraints = ~defaults',
        )
        for raw in ("1e-400", "1.00000000000000000001", '"1"'):
            with self.subTest(raw=raw), self.assertRaisesRegex(AeonLoadError, "find_at_least"):
                load_schema_text(f"defaults = {{find_at_least = {raw}}}\n" + clone)
        schema = load_schema_text("defaults = {find_at_least = 1.0}\n" + clone)
        self.assertEqual(schema["rules"][0]["constraints"]["find_at_least"], 1.0)

    def test_mixed_rules_keep_legacy_matches_through_sparse_property_parents(self):
        selector = '$.items.*&key("parent").email'
        marked = {"selector": selector, "constraints": {"required": True}}
        legacy = {"selector": selector, "constraints": {"kind": "StringLiteral", "find_at_least": 1}}
        records = [
            {"path": "$.items", "kind": "ObjectNode"},
            {"path": "$.items.parent.email", "kind": "NumberLiteral", "value": "1"},
        ]
        wire = encode_telex(records, profile="aes.partial.v1")
        for rules in ([marked, legacy], [legacy, marked]):
            schema = {"rules": [{"path": "$.items", "constraints": {}}, *rules],
                      "world": "closed", "resource_policy": {"max_property_inspections": 1}}
            for result in (validate_telex_records(records, schema), validate_telex(wire, schema)):
                self.assertEqual([(d["code"], d["path"]) for d in result["errors"]],
                                 [("kind_mismatch", "$.items.parent.email")])

    def test_sparse_portable_contact_list_counts_only_original_positions(self):
        records = [
            {"path": "$.contacts", "kind": "ListNode"},
            {"path": "$.contacts[2]", "kind": "ObjectNode"},
            {"path": "$.contacts[2].email", "kind": "StringLiteral", "value": "present"},
        ]
        schema = load_schema_text(SCHEMA)
        schema["rules"].append({"selector": "$.contacts.*", "constraints": {"find_at_least": 1, "find_at_most": 1}})
        wire = encode_telex(records, profile="aes.partial.v1")
        for result in (validate_telex_records(records, schema), validate_telex(wire, schema)):
            self.assertTrue(result["ok"], result["errors"])

    def test_exact_and_legacy_rules_do_not_mask_marked_value_constraints(self):
        marked = load_schema_text(SCHEMA)["rules"][0]
        marked["constraints"]["kind"] = "StringLiteral"
        exact = {"path": "$.contacts[0].email", "constraints": {}}
        legacy = {"selector": "$.contacts.*.email", "constraints": {"required": True}}
        events = compile_source("contacts = [{email = 12}]").events
        for rules in ([exact, marked], [legacy, marked], [marked, legacy]):
            result = validate_events(events, {"rules": rules})
            self.assertEqual([(d["code"], d["path"]) for d in result["errors"]],
                             [("kind_mismatch", "$.contacts[0].email")])

    def test_missing_required_field_keeps_independent_closed_world_property_matches(self):
        records = [
            {"path": "$.items", "kind": "ObjectNode"},
            {"path": "$.items.alice", "kind": "ObjectNode"},
            {"path": "$.items.bob", "kind": "ObjectNode"},
            {"path": "$.items.bob.email", "kind": "NumberLiteral", "value": "12"},
        ]
        containers = [{"path": record["path"], "constraints": {}} for record in records[:-1]]
        required = {"selector": '$.items.*&key("alice").email',
                    "constraints": {"required": True}}
        ordinary = {"selector": '$.items.*&key("bob").email', "constraints": {"kind": "StringLiteral"}}
        for fields in ([required, ordinary], [ordinary, required]):
            result = validate_telex_records(records, {"world": "closed", "rules": [*containers, *fields]})
            self.assertEqual({(d["code"], d["path"]) for d in result["errors"]}, {
                ("missing_required_field", "$.items.alice.email"), ("kind_mismatch", "$.items.bob.email"),
            })

    def test_raw_json_counts_reject_fraction_before_rounding(self):
        source = '{"schema_id":"contacts","schema_version":"1","rules":[{"selector":"$.contacts.*","constraints":{"find_at_least":BOUND}}]}'
        for bound in ("1e-400", "1.00000000000000000001"):
            with self.assertRaisesRegex(AeonLoadError, "find_at_least"):
                load_schema_text(source.replace("BOUND", bound))
        schema = load_schema_text(source.replace("BOUND", "1.0"))
        self.assertEqual(schema["rules"][0]["constraints"]["find_at_least"], 1.0)

    def test_marked_rule_counts_and_validates_existing_leaf_under_scaffold(self):
        records = [
            {"path": "$.contacts", "kind": "ListNode"},
            {"path": "$.contacts[2].email", "kind": "NumberLiteral", "value": "12"},
        ]
        schema = load_schema_text(SCHEMA)
        schema["rules"][0]["constraints"]["kind"] = "StringLiteral"
        wire = encode_telex(records, profile="aes.partial.v1")
        marked = schema["rules"][0]
        count = {"selector": "$.contacts.*", "constraints": {"find_at_most": 0}}
        for rules in ([marked], [count, marked], [marked, count]):
            for result in (validate_telex_records(records, {"rules": rules}), validate_telex(wire, {"rules": rules})):
                self.assertEqual([(d["code"], d["path"]) for d in result["errors"]],
                                 [("kind_mismatch", "$.contacts[2].email")])

    def test_cts_payload_rejects_raw_fractional_counts(self):
        source = '{"aes":[],"schema":{"rules":[{"selector":"$.contacts.*","constraints":{"find_at_least":BOUND}}]}}'
        for bound in ("1e-400", "1.00000000000000000001"):
            result = json.loads(validate_cts_payload(source.replace("BOUND", bound)))
            self.assertEqual([(d["code"], d["path"]) for d in result["errors"]],
                             [("invalid_schema_policy", "$.contacts.*")])
