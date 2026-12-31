import json
from pathlib import Path
import unittest
from aeon.api import aeon_to_telex, load_telex_text, TelexLoadOptions
from aeon.core import compile_source
from aeon.canonical import canonicalize
from aeon.sansa import resolve_address
from aeon.sansa_document import namespace_from_portable_records
from aeon.telex import parse_canonical_path

CASES = json.loads((Path(__file__).resolve().parents[3] / "test-fixtures/empty-keys.json").read_text())

class EmptyKeysTests(unittest.TestCase):
    def test_shared_vectors(self):
        for fixture in CASES:
            with self.subTest(fixture=fixture["id"]):
                result = compile_source(fixture["source"])
                if "error" in fixture:
                    self.assertIn(fixture["error"], [error.code for error in result.errors])
                else:
                    self.assertEqual([], result.errors)
                    self.assertEqual(fixture["paths"], [event["path"] for event in result.events])
                    for path in fixture["paths"]:
                        parse_canonical_path(path)

    def test_canonical_round_trips(self):
        for fixture in CASES:
            if "error" in fixture:
                continue
            with self.subTest(fixture=fixture["id"]):
                first = canonicalize(fixture["source"])
                self.assertEqual([], first.errors)
                second = canonicalize(first.text)
                self.assertEqual([], second.errors)
                self.assertEqual(first.text, second.text)
                self.assertEqual([], compile_source(first.text).errors)

    def test_explicit_key_before_node_remains_invalid(self):
        for source in ['value = <"">', "value = <''>"]:
            with self.subTest(source=source):
                result = compile_source(source)
                self.assertIn("SYNTAX_ERROR", [error.code for error in result.errors])

    def test_empty_node_tags_survive_canonicalization_telex_and_sansa(self):
        source = "<''(\"root\")>\nhost@{<\"\">}=1\nitems=[<\"\">,<\" \">]\ncopy=~$.[\"\"][0]"
        canonical = canonicalize(source)
        self.assertEqual([], canonical.errors)
        self.assertEqual(canonical.text, canonicalize(canonical.text).text)
        self.assertNotIn("<''", canonical.text)

        wire = aeon_to_telex(canonical.text)
        self.assertIn('path=$.[""]\nkind=NodeLiteral\ntag=\n', wire)
        result = load_telex_text(wire, TelexLoadOptions(version=2)).require_ok()
        self.assertEqual({"$node": "", "$children": ["root"]}, result.document[""])
        self.assertEqual("root", result.document["copy"])
        namespace = namespace_from_portable_records(result.parsed.records)
        for address, paths in [
            ('$.*&tag("")', ['$.[""]']),
            ('$.host.@.*&tag("")', ['$.host.@.[""]']),
            ('$.items.*&tag("")', ['$.items[0]']),
            ('$.items.*&key("")', []),
        ]:
            selected = resolve_address(address, namespace)
            self.assertTrue(selected["ok"], selected)
            self.assertEqual(paths, [binding["path"] for binding in selected["bindings"]])
