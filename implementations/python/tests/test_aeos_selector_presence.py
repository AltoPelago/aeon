from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from aeon.aeos import validate_events, validate_telex, validate_telex_records
from aeon.api import AeonLoadError, load_schema_file, load_schema_text
from aeon.core import compile_source
from aeon.telex import encode_telex


SCHEMA = '''aeos:schema = {
    id = "example.contacts"
    version = "1"
    rules:list<object> = [{
        selector:sansa = $.contacts.*.email
        constraints = {required = true, selector_contract = "aeos.selector-required.v1", find_at_least = 1}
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

    def test_bounds_charge_contacts_in_selector_order(self):
        schema = load_schema_text(SCHEMA)
        schema["resource_policy"] = {"max_selector_expansions": 1}
        result = validate_events(compile_source(CONTACTS).events, schema)
        self.assertEqual([(d["code"], d["path"]) for d in result["errors"]],
                         [("invalid_schema_policy", "$.contacts.*.email")])

    def test_cloned_count_rejects_fraction_before_rounding(self):
        clone = SCHEMA.replace(
            'constraints = {required = true, selector_contract = "aeos.selector-required.v1", find_at_least = 1}',
            'constraints = ~defaults',
        )
        for raw in ("1e-400", "1.00000000000000000001", '"1"'):
            with self.subTest(raw=raw), self.assertRaisesRegex(AeonLoadError, "find_at_least"):
                load_schema_text(f"defaults = {{find_at_least = {raw}}}\n" + clone)
        schema = load_schema_text("defaults = {find_at_least = 1.0}\n" + clone)
        self.assertEqual(schema["rules"][0]["constraints"]["find_at_least"], 1.0)

    def test_mixed_rules_keep_legacy_matches_through_sparse_property_parents(self):
        selector = '$.items.*&key("parent").email'
        marked = {"selector": selector, "constraints": {"required": True, "selector_contract": "aeos.selector-required.v1"}}
        legacy = {"selector": selector, "constraints": {"type": "StringLiteral", "find_at_least": 1}}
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
                                 [("type_mismatch", "$.items.parent.email")])
