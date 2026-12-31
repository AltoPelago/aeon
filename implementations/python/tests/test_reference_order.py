import json
from pathlib import Path
import unittest

from aeon.core import CompileOptions, compile_source
from aeon.finalize import FinalizeOptions, finalize_json
from aeon.portable import adapt_python_assignment_events_to_portable_aes


class ReferenceOrderTests(unittest.TestCase):
    def test_shared_header_address_space_contract(self):
        fixtures = Path(__file__).resolve().parents[3] / "test-fixtures/header-address-space.json"
        for fixture in json.loads(fixtures.read_text(encoding="utf-8")):
            with self.subTest(case=fixture["id"]):
                result = compile_source(fixture["source"], CompileOptions(target="legacy"))
                self.assertEqual(fixture["errors"], [error.code for error in result.errors])
                if "addresses" in fixture:
                    paths = [event["path"] for event in result.internal_events]
                    self.assertEqual(len(paths), len(set(paths)))
                    self.assertTrue(set(fixture["addresses"]).issubset(paths))

    def test_portable_projection_and_recovery_keep_the_header_separate(self):
        source = 'aeon:header={poem={title="header"}}\n"aeon:poem"={title="body"}\ncopy=~["aeon:poem"].title'
        result = compile_source(source, CompileOptions(target="legacy"))
        self.assertEqual([], result.errors)
        projection = adapt_python_assignment_events_to_portable_aes(
            result.events, header=result.header, include_headers=True,
        )
        address = '$.["aeon:poem"].title'
        self.assertIn({"header": address, "kind": "StringLiteral", "value": "header"}, projection["events"])
        self.assertIn({"path": address, "kind": "StringLiteral", "value": "body"}, projection["events"])
        self.assertTrue(any(
            change["code"] == "AES_COMPAT_HEADER_PROJECTED"
            and change["sourcePath"] == '$.<"aeon">.poem.title'
            and change["targetPath"] == address
            for change in projection["report"]["changes"]
        ))
        self.assertEqual("body", finalize_json(result)["document"]["copy"])

        invalid = compile_source('aeon:header={copy=~body}\nbody=4', CompileOptions(target="legacy", recovery=True))
        self.assertEqual(["MISSING_REFERENCE_TARGET"], [error.code for error in invalid.errors])
        recovered = finalize_json(invalid, FinalizeOptions(mode="loose", scope="full"))
        self.assertEqual(4, recovered["document"]["payload"]["body"])
        self.assertNotEqual(4, recovered["document"]["header"]["copy"])

    def test_retained_bindings_and_source_planes(self):
        cases = [
            ('header collision forward', 'aeon:version = 2.0\ncopy = ~["aeon:version"]\n"aeon:version" = 7', ['FORWARD_REFERENCE']),
            ('header collision backward', 'aeon:version = 2.0\n"aeon:version" = 7\ncopy = ~["aeon:version"]', []),
            ('header only', 'aeon:version = 2.0\ncopy = ~["aeon:version"]', ['MISSING_REFERENCE_TARGET']),
            ('body hides header attributes', 'aeon:header = {version@{z = 1} = 2.0}\n"aeon:version" = 7\ncopy = ~["aeon:version"].@.z', ['MISSING_REFERENCE_TARGET']),
            ('body attribute forward', 'aeon:header = {version@{z = 1} = 2.0}\ncopy = ~["aeon:version"].@.z\n"aeon:version"@{z = 2} = 7', ['FORWARD_REFERENCE']),
            ('header attribute only', 'aeon:header = {version@{z = 1} = 2.0}\ncopy = ~["aeon:version"].@.z', ['MISSING_REFERENCE_TARGET']),
            ('wrapper metadata to body', 'aeon:header@{clone=~body,pointer=~>body}={version=2}\nbody=4',
             ['MISSING_REFERENCE_TARGET', 'MISSING_REFERENCE_TARGET']),
            ('discarded duplicate target', 'a = {b = 1, b = {z = 2}}\ncopy = ~a.b.z', ['DUPLICATE_KEY', 'MISSING_REFERENCE_TARGET']),
            ('discarded duplicate claim', 'a = {b = 1, b = {z = ~missing}}', ['DUPLICATE_KEY']),
            ('retained first duplicate', 'a = {b = {z = 2}, b = 1}\ncopy = ~a.b.z', ['DUPLICATE_KEY']),
            ('discarded duplicate metadata', 'a = {b = 1, b@{z = 2} = 2}\ncopy = ~a.b.@.z', ['DUPLICATE_KEY', 'MISSING_REFERENCE_TARGET']),
        ]
        for name, source, expected in cases:
            with self.subTest(case=name):
                result = compile_source(source, CompileOptions(target="legacy", recovery=True))
                self.assertEqual(expected, [error.code for error in result.errors])

    def test_authored_reference_occurrences(self):
        fixtures = Path(__file__).resolve().parents[3] / 'test-fixtures/reference-authored-order.json'
        revised = {case["id"]: case for case in json.loads(fixtures.with_name("reference-authored-order-tagged-nodes.json").read_text())}
        for historical in json.loads(fixtures.read_text(encoding="utf-8")):
            fixture = revised.get(historical["id"], historical)
            with self.subTest(case=fixture['id']):
                options = CompileOptions(max_attribute_depth=fixture.get('maxAttributeDepth', 1))
                result = compile_source(fixture['source'], options)
                self.assertEqual(fixture['errors'], [error.code for error in result.errors])
                if fixture['errors']:
                    self.assertEqual([], result.events)
                    for error in result.errors:
                        self.assertTrue(fixture['source'][error.span.start.offset:error.span.end.offset].startswith('~'))
                    options.target = "legacy"
                    options.recovery = True
                    recovered = compile_source(fixture['source'], options)
                    self.assertTrue(recovered.events)
                    self.assertEqual(fixture['errors'], [error.code for error in recovered.errors])
