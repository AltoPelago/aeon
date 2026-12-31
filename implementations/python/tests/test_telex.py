from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

sys.path.insert(0, str(ROOT / "tools"))
from frozen_cts import read_frozen_suite

from aeon.telex import (
    TelexSyntaxError,
    canonicalize_telex,
    encode_telex,
    format_datatype_descriptor,
    parse_datatype_descriptor,
    parse_telex,
    validate_telex,
    validate_telex_records,
)
from aeon.aeos import portable_records_to_aeos, validate_telex as validate_aeos_telex
from aeon.core import CompileOptions, compile_source
from aeon.portable import export_telex, project_telex_records
from aeon.finalize import FinalizeOptions, finalize_json
from aeon.portable_finalize import PortableFinalizeOptions, finalize_portable_json
from aeon.api import TelexLoadOptions, aeon_to_telex, load_telex_file, load_telex_text, write_telex_file


CTS_ROOT = Path(
    os.environ.get(
        "AEONITE_CTS_ROOT",
        ROOT.parents[3] / "aeonite-org" / "aeonite-cts" / "cts",
    )
)
AES_ROOT = Path(
    os.environ.get(
        "AES_ROOT",
        ROOT.parents[2] / "aes",
    )
)


class TelexConformanceTests(unittest.TestCase):
    def test_telex_generic_depth(self) -> None:
        limits = {"max_generic_depth": 0}
        self.assertEqual(format_datatype_descriptor(parse_datatype_descriptor("int", limits), limits), "int")
        with self.assertRaises(ValueError):
            parse_datatype_descriptor("list<int>", limits)
        descriptor = parse_datatype_descriptor("list<list<int>>")
        self.assertEqual(format_datatype_descriptor(descriptor), "list<list<int>>")
        with self.assertRaises(ValueError):
            format_datatype_descriptor(descriptor, {"max_generic_depth": 1})

    def test_transport_generic_boundaries(self) -> None:
        fixtures = json.loads((ROOT.parents[1] / "test-fixtures/transport-generic-arguments.json").read_text())
        for datatype in fixtures["invalid_datatypes"]:
            source = f"telex.aes=1\n\npath=$.a\nkind=NumberLiteral\ndatatype={datatype}\nvalue=0\n"
            with self.subTest(datatype=datatype):
                with self.assertRaises(ValueError):
                    parse_datatype_descriptor(datatype)
                for operation in (parse_telex, canonicalize_telex, validate_telex):
                    with self.assertRaises(TelexSyntaxError) as raised:
                        operation(source)
                    self.assertEqual("TELEX_INVALID_DATATYPE", raised.exception.code)
                    self.assertEqual(5, raised.exception.line)
                loaded = load_telex_text(source)
                self.assertFalse(loaded.ok)
        for literal in fixtures["literal_arguments"]:
            for generics in ([literal], [{"datatype": "nested", "generics": [literal], "clarifiers": []}]):
                descriptor = {"datatype": "custom", "generics": generics, "clarifiers": []}
                record = {"path": "$.a", "kind": "NumberLiteral", **descriptor, "value": "0"}
                with self.subTest(generics=generics):
                    with self.assertRaises(ValueError):
                        format_datatype_descriptor(descriptor)
                    self.assertFalse(validate_telex_records([record])["valid"])
                    with self.assertRaises(ValueError):
                        encode_telex([record])
        descriptor = parse_datatype_descriptor(fixtures["valid_datatype"])
        self.assertEqual(fixtures["valid_datatype"], format_datatype_descriptor(descriptor))
        record = {"path": "$.a", "kind": "NumberLiteral", **descriptor, "value": "0"}
        self.assertTrue(validate_telex_records([record])["valid"])
        encoded = encode_telex([record])
        self.assertEqual([record], parse_telex(encoded).records)
        self.assertEqual(encoded, canonicalize_telex(encoded))

    def test_encoder_enforces_shared_structural_limits(self) -> None:
        with self.assertRaises(TelexSyntaxError) as raised:
            encode_telex(
                [{"path": "$.a.@.x.@.y", "kind": "NumberLiteral", "value": "1"}],
                profile="aes.partial.v1",
                limits={"max_attribute_depth": 1},
            )
        self.assertEqual("TELEX_LIMIT_EXCEEDED", raised.exception.code)
        self.assertEqual("max_attribute_depth", raised.exception.counter)

    def test_core_projection_round_trips_through_telex_and_materializes(self) -> None:
        source = 'a\\ROOT\\:list<int> = [2, 3]\ncopy = ~a'
        compiled = compile_source(source, CompileOptions(datatype_policy="allow_custom"))
        self.assertEqual([], compiled.errors)

        encoded = export_telex(compiled.events)
        parsed = parse_telex(encoded)
        self.assertTrue(validate_telex(encoded)["valid"])
        self.assertEqual("list", parsed.records[0]["datatype"])
        self.assertEqual("int", parsed.records[0]["generics"][0]["datatype"])
        self.assertEqual("ROOT", parsed.records[0]["identity"])
        self.assertIn("datatype=list<int>\n", encoded)
        self.assertEqual(
            {"a": [2, 3], "copy": [2, 3]},
            finalize_portable_json(parsed.records)["document"],
        )

    def test_header_preorder_is_independent_of_body_profile(self) -> None:
        for profile in ("aes.complete.v1", "aes.partial.v1"):
            for paths, valid in [
                (["$.a", "$.b", "$.a.child"], False),
                (["$.a.child", "$.a"], False),
                (["$.a", "$.a.child", "$.a.@.meta"], False),
                (["$.items", "$.items[1]", "$.items[0]"], False),
                (["$.a", "$.a.@.meta", "$.a.child", "$.b"], True),
            ]:
                records = [{"header": path, "kind": "ListNode" if path == "$.items" else "ObjectNode"} for path in paths]
                result = validate_telex_records(records, profile=profile, projection="aeon.document.v1")
                self.assertEqual(result["valid"], valid, (profile, paths))
                if not valid:
                    self.assertIn("AES_HEADER_ORDER", [item["code"] for item in result["diagnostics"]])

    def test_header_projection_is_explicit_and_preserves_order(self) -> None:
        source = 'aeon:mode = "strict"\naeon:encoding = "utf-8"\nvalue:number = 1'
        compiled = compile_source(source, CompileOptions(target="legacy"))
        self.assertEqual([], compiled.errors)

        without_headers = parse_telex(export_telex(compiled.events, header=compiled.header))
        self.assertIsNone(without_headers.projection)
        self.assertFalse(any("header" in record for record in without_headers.records))

        encoded = export_telex(compiled.events, header=compiled.header, include_headers=True)
        parsed = parse_telex(encoded)
        self.assertEqual("aeon.document.v1", parsed.projection)
        self.assertEqual(
            ['$.mode', '$.encoding'],
            [record["header"] for record in parsed.records if "header" in record],
        )
        full = finalize_portable_json(
            parsed.records,
            PortableFinalizeOptions(scope="full", projection=parsed.projection),
        )
        self.assertEqual(
            {"header": {"mode": "strict", "encoding": "utf-8"}, "payload": {"value": 1}},
            full["document"],
        )

    def test_revised_header_addresses_distinguish_shortcut_literal_and_body(self) -> None:
        cases = [
            ('aeon:mode = "strict"\n"aeon:mode":string = "body"', '$.mode', 'mode'),
            ('aeon:header = { mode = "strict" }\n"aeon:mode":string = "body"', '$.mode', 'mode'),
            ('aeon:header = { "aeon:mode" = "strict" }\n"aeon:mode":string = "body"', '$.["aeon:mode"]', 'aeon:mode'),
        ]
        for source, header_address, header_key in cases:
            with self.subTest(source=source):
                compiled = compile_source(source, CompileOptions(target="legacy"))
                self.assertEqual([], compiled.errors)
                wire = export_telex(compiled.events, header=compiled.header, include_headers=True)
                self.assertTrue(validate_telex(wire)["valid"])
                parsed = parse_telex(wire)
                self.assertEqual(
                    [header_address, '$.["aeon:mode"]'],
                    [record.get("header") or record.get("path") for record in parsed.records],
                )
                full = finalize_portable_json(
                    parsed.records, PortableFinalizeOptions(scope="full", projection=parsed.projection),
                )
                self.assertEqual(
                    {"header": {header_key: "strict"}, "payload": {"aeon:mode": "body"}},
                    full["document"],
                )

        invalid = validate_telex_records(
            [{"header": "$[0]", "kind": "StringLiteral", "value": "wrong root"}],
            projection="aeon.document.v1",
        )
        self.assertIn("AES_INVALID_HEADER_PATH", [item["code"] for item in invalid["diagnostics"]])

    def test_indexed_attributes_follow_nested_values_and_clones_within_budget(self):
        source = 'rows = [[@{x=1} = 2], <tag@{id=2}(@{x=1} = 3)>]\ncopy=~rows'
        doc = compile_source(source)
        self.assertEqual(doc.errors, [])
        records = parse_telex(export_telex(doc.events)).records
        attributes = {"@items": {key: {"@items": {"0": {"x": 1}}} for key in ("0", "1")}}
        for budget in (7, 8):
            native = finalize_json(doc, FinalizeOptions(max_materialized_weight=budget))
            portable = finalize_portable_json(records, PortableFinalizeOptions(max_materialized_weight=budget))
            self.assertEqual(native["document"], portable["document"])
            for result in (native, portable):
                if budget == 7:
                    self.assertEqual(result["document"]["copy"], "~rows")
                    self.assertEqual(result["meta"]["errors"][0]["code"], "FINALIZE_REFERENCE_BUDGET_EXCEEDED")
                    self.assertEqual(result["document"]["@"], {"rows": attributes})
                else:
                    self.assertNotIn("meta", result)
                    self.assertEqual(result["document"]["@"], {"rows": attributes, "copy": attributes})

    def test_materialized_weight_counts_expanded_records_once_at_each_destination(self):
        for source, budget, rejected_at in [
            ("a=1,b=~a,c=~b", 2, "$.c"),
            ("a=1,b=[~a,~a],c=[~b,~b]", 8, "$.c[1]"),
            ("a=[{}, [], (1,2)], b=~a", 6, "$.b"),
            ('<pill@{id="primary"}("Go")>\ncopy@{id="secondary"}=~pill', 2, "$.copy"),
            ('a=3\n<pill@{id="primary"}("Go")>\ncopy@{id=~a}=~pill', 3, "$.copy.@.id"),
            ('buttons=[<pill@{id="primary"}("Go")>]\ncopy=~buttons', 4, "$.copy"),
            ('buttons=[<pill@{id="primary"}("Go")>]\ncopy=[@{id="secondary"}=~buttons[0]]', 2, "$.copy[0]"),
        ]:
            doc = compile_source(source, CompileOptions(target="header-prose"))
            self.assertFalse(doc.conformance_errors())
            records = parse_telex(export_telex(doc.events)).records
            for limit in (budget, budget - 1):
                with self.subTest(source=source, limit=limit):
                    native = finalize_json(doc, FinalizeOptions(max_materialized_weight=limit))
                    portable = finalize_portable_json(records, PortableFinalizeOptions(max_materialized_weight=limit))
                    self.assertEqual(native["document"], portable["document"])
                    for result in (native, portable):
                        if limit == budget:
                            self.assertNotIn("meta", result)
                            if 'id="secondary"' in source:
                                copy = result["document"]["copy"]
                                node = copy[0] if isinstance(copy, list) else copy
                                self.assertEqual(node, {"$node": "pill", "$children": ["Go"], "@": {"id": "secondary"}})
                                self.assertNotIn("@", result["document"])
                        else:
                            self.assertEqual([(issue["code"], issue["path"]) for issue in result["meta"]["errors"]],
                                             [("FINALIZE_REFERENCE_BUDGET_EXCEEDED", rejected_at)])

    def test_rejected_reservations_do_not_spend_weight_or_reset_depth(self):
        source = "items=[1,2], a=3, b=~items, c=~a, d=~c"
        doc = compile_source(source)
        records = parse_telex(export_telex(doc.events)).records
        for weight, token, error in (
            (1, "~c", "FINALIZE_REFERENCE_BUDGET_EXCEEDED"),
            (2, "~a", "FINALIZE_REFERENCE_DEPTH_EXCEEDED"),
        ):
            limits = {"max_materialized_weight": weight, "max_reference_depth": 1}
            for result in (finalize_json(doc, FinalizeOptions(**limits)),
                           finalize_portable_json(records, PortableFinalizeOptions(**limits))):
                self.assertEqual(result["document"], {"items": [1, 2], "a": 3, "b": "~items", "c": 3, "d": token})
                self.assertEqual([(issue["path"], issue["code"]) for issue in result["meta"]["errors"]],
                                 [("$.b", "FINALIZE_REFERENCE_BUDGET_EXCEEDED"), ("$.d", error)])

    def test_nested_node_metadata_at_portable_depth(self):
        depth = 256
        records = [
            {"path": "$.x" + "[0]" * i, "kind": "NodeLiteral", "tag": "x"} for i in range(depth)
        ]
        records.extend([
            {"path": "$.x" + "[0]" * depth, "kind": "NumberLiteral", "value": "1"},
            {"path": "$.x" + "[0]" * depth + ".@.id", "kind": "NumberLiteral", "value": "2"},
            {"path": "$.copy", "kind": "CloneReference", "value": "$.x"},
        ])
        result = finalize_portable_json(records, PortableFinalizeOptions(max_materialized_weight=depth + 2))
        self.assertNotIn("meta", result)
        for key in ("x", "copy"):
            attrs = result["document"]["@"][key]
            for _ in range(depth):
                attrs = attrs["@items"]["0"]
            self.assertEqual(attrs, {"id": 2})

    def test_nodes_and_nested_attributes_keep_portable_structure(self) -> None:
        source = '<a@{x=2}(@{z=3}=0, <kid>)>\nb@{a={x=1, y@{deep=yes}=2}}=0'
        compiled = compile_source(source)
        records = project_telex_records(compiled.events)
        paths = [record["path"] for record in records]
        self.assertIn("$.a[0]", paths)
        self.assertIn("$.a[1]", paths)
        self.assertIn("$.a[0].@.z", paths)
        self.assertIn("$.b.@.a.y.@.deep", paths)
        document = finalize_portable_json(records)["document"]
        self.assertEqual("a", document["a"]["$node"])
        self.assertEqual(3, document["@"]["a"]["@items"]["0"]["z"])
        self.assertEqual(2, document["@"]["b"]["a"]["y"])

    def test_aeos_validates_telex_attributes_and_keeps_identity_as_metadata(self) -> None:
        source = 'a\\VALUE\\@{unit\\UNIT\\="ms"}:number = 1'
        compiled = compile_source(source)
        encoded = export_telex(compiled.events)
        schema = {
            "rules": [
                {
                    "path": "$.a",
                    "constraints": {
                        "kind": "NumberLiteral",
                        "datatype": "number",
                        "attributes": {"unit": {"required": True, "kind": "StringLiteral"}},
                    },
                }
            ]
        }
        result = validate_aeos_telex(encoded, schema)
        self.assertTrue(result["ok"], result["errors"])
        adapted = portable_records_to_aeos(parse_telex(encoded).records)
        self.assertEqual("VALUE", adapted[0]["structuralId"])
        self.assertEqual("UNIT", adapted[0]["annotations"]["unit"]["structuralId"])

    def test_aeos_recombines_telex_datatype_components(self) -> None:
        wire = (
            "telex.aes=1\n\n"
            "path=$.items\nkind=ListNode\ndatatype=list<int>\n\n"
            "path=$.items[0]\nkind=NumberLiteral\ndatatype=int\nvalue=2\n"
        )
        schema = {
            "rules": [
                {"path": "$.items", "constraints": {"kind": "ListNode", "datatype": "list<int>"}},
                {"path": "$.items[0]", "constraints": {"kind": "NumberLiteral", "datatype": "int"}},
            ]
        }
        result = validate_aeos_telex(wire, schema)
        self.assertTrue(result["ok"], result["errors"])

    def test_aeos_counts_direct_node_children(self) -> None:
        wire = (
            "telex.aes=1\n\n"
            "path=$.node\nkind=NodeLiteral\ntag=node\n\n"
            "path=$.node[0]\nkind=StringLiteral\nvalue=one\n\n"
            "path=$.node[1]\nkind=StringLiteral\nvalue=two\n"
        )
        passing = validate_aeos_telex(wire, {
            "rules": [{"path": "$.node", "constraints": {"kind": "NodeLiteral", "min_children": 2, "max_children": 2}}]
        })
        self.assertTrue(passing["ok"], passing["errors"])

        failing = validate_aeos_telex(wire, {
            "rules": [{"path": "$.node", "constraints": {"kind": "NodeLiteral", "max_children": 1}}]
        })
        self.assertFalse(failing["ok"])
        self.assertIn("container_cardinality_mismatch", [error["code"] for error in failing["errors"]])

    def test_aeos_telex_preserves_wtc_kind_and_checks_lowercase_local(self) -> None:
        valid = validate_aeos_telex(
            "telex.aes=1\n\npath=$.when\nkind=WTCDateTimeLiteral\ndatatype=wtc\nvalue=2025-01-01T09:30&local\n",
            {"rules": [{"path": "$.when", "constraints": {"kind": "WTCDateTimeLiteral", "datatype": "wtc"}}]},
        )
        self.assertTrue(valid["ok"], valid["errors"])

        invalid = validate_aeos_telex(
            "telex.aes=1\n\npath=$.when\nkind=WTCDateTimeLiteral\ndatatype=wtc\nvalue=2025-01-01T09:30&LOCAL\n",
            {"rules": []},
        )
        self.assertFalse(invalid["ok"])
        self.assertIn("AES_INVALID_VALUE", [error["code"] for error in invalid["errors"]])

    def test_sdk_loads_and_writes_telex_without_aeon_reparse(self) -> None:
        encoded = aeon_to_telex("answer:number = 42")
        loaded = load_telex_text(encoded, TelexLoadOptions(version=2))
        self.assertTrue(loaded.ok, loaded.errors)
        self.assertEqual(42, loaded.document["answer"])

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "answer.telex.aes"
            assert loaded.parsed is not None
            write_telex_file(path, loaded.parsed.records)
            reread = load_telex_file(path, TelexLoadOptions())
            self.assertTrue(reread.ok, reread.errors)
            self.assertEqual(loaded.document, reread.document)

    def test_sdk_exports_exact_source_backed_provenance(self) -> None:
        source = "\ufeffanswer = \"😀\""
        source_bytes = source.encode("utf-8")
        encoded = aeon_to_telex(source, source_bytes=source_bytes)
        parsed = parse_telex(encoded, version=2)

        self.assertEqual(1, len(parsed.records))
        self.assertEqual(
            "sha256:c1c6f9dfcbb991dadfd099abb19a091d85e5f1e2b722634dfb83e56f73f57a18",
            parsed.records[0]["origin"],
        )
        self.assertEqual(f"3:{len(source_bytes)}", parsed.records[0]["span"])
        self.assertIn("origin=sha256:", encoded)
        self.assertIn(f"span=3:{len(source_bytes)}", encoded)

    def test_portable_materializer_rejects_sparse_indexes_and_unsafe_numbers(self) -> None:
        sparse = [
            {"path": "$.values", "kind": "ListNode"},
            {"path": "$.values[4]", "kind": "StringLiteral", "value": "far"},
        ]
        sparse_result = finalize_portable_json(sparse)
        self.assertEqual({"values": []}, sparse_result["document"])
        self.assertEqual("FINALIZE_NON_CONTIGUOUS_INDEX", sparse_result["meta"]["errors"][0]["code"])

        unsafe = [{"path": "$.value", "kind": "NumberLiteral", "value": "9007199254740993"}]
        unsafe_result = finalize_portable_json(unsafe)
        self.assertEqual({"value": "9007199254740993"}, unsafe_result["document"])
        self.assertEqual("FINALIZE_UNSAFE_NUMBER", unsafe_result["meta"]["errors"][0]["code"])

    def test_portable_materializer_rejects_retired_node_head(self) -> None:
        records = [
            {"path": "$.value", "kind": "NodeLiteral", "tag": "value"},
            {"path": "$.value[0]", "kind": "NodeHead", "value": "first"},
        ]
        result = finalize_portable_json(records)
        self.assertEqual({}, result["document"])
        self.assertEqual("AES_UNKNOWN_KIND", result["meta"]["errors"][0]["code"])

    def test_intrinsic_tag_validation_and_wire_limits(self) -> None:
        node = {"path": '$.["é"]', "kind": "NodeLiteral", "tag": "é"}
        encoded = encode_telex([node])
        self.assertIn("kind=NodeLiteral\ntag=é\n", encoded)
        self.assertEqual([node], parse_telex(encoded).records)
        for profile in ("aes.complete.v1", "aes.partial.v1"):
            for record, code in (
                ({"path": node["path"], "kind": "NodeLiteral"}, "AES_INVALID_TAG"),
                ({**node, "tag": ""}, "AES_INVALID_TAG"),
                ({**node, "tag": "e"}, "AES_INVALID_TAG"),
                ({**node, "tag": "\ud800"}, "AES_INVALID_TAG"),
                ({**node, "kind": "StringLiteral", "value": "é"}, "AES_UNEXPECTED_TAG"),
                ({**node, "value": "é"}, "AES_UNEXPECTED_VALUE"),
            ):
                with self.subTest(profile=profile, record=repr(record)):
                    result = validate_telex_records([record], profile=profile)
                    self.assertEqual([code], [item["code"] for item in result["diagnostics"]])
        positional = [
            {"path": "$.l", "kind": "ListNode"},
            {"path": "$.l[0]", "kind": "NodeLiteral", "tag": "é😀"},
        ]
        result = validate_telex_records(positional, limits={"max_key_segment_codepoints": 1})
        self.assertEqual(
            [("AES_LIMIT_EXCEEDED", "tag", 2)],
            [(item["code"], item["field"], item["observed"]) for item in result["diagnostics"]],
        )
        payload_bytes = sum(len(value.encode()) for record in positional for value in record.values())
        wire = encode_telex(positional, limits={"max_decoded_payload_bytes": payload_bytes})
        self.assertEqual(positional, parse_telex(wire, {"max_decoded_payload_bytes": payload_bytes}).records)
        with self.assertRaises(TelexSyntaxError) as error:
            parse_telex(wire, {"max_decoded_payload_bytes": payload_bytes - 1})
        self.assertEqual("max_decoded_payload_bytes", error.exception.counter)

    def test_shared_portable_aes_event_snapshot(self) -> None:
        manifest_path = CTS_ROOT / "aes" / "v1" / "aes-events-cts.v1.snapshot-0.2.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        observed = 0
        for suite_ref in manifest["suites"]:
            suite = json.loads((manifest_path.parent / suite_ref["file"]).read_text(encoding="utf-8"))
            for vector in suite["tests"]:
                if vector["id"] in suite_ref.get("exclude_tests", []):
                    continue
                observed += 1
                with self.subTest(vector=vector["id"]):
                    payload = vector["input"]
                    expected = vector["expected"]
                    if any(record.get("kind") in {"NodeLiteral", "NodeHead"} for record in payload["records"]):
                        # The historical snapshot runs against the pre-revision Python checkout in CI.
                        continue
                    result = validate_telex_records(
                        payload["records"],
                        profile=payload.get("profile", "aes.complete.v1"),
                        projection=payload.get("projection"),
                        registered_fields=payload.get("registered_fields", []),
                    )
                    self.assertEqual(expected["valid"], result["valid"])
                    self.assertEqual(expected["profile"], result["profile"])
                    self.assertEqual(
                        expected["diagnostic_codes"],
                        [item["code"] for item in result["diagnostics"]],
                    )
        self.assertEqual(48, observed)

    def test_shared_telex_snapshot(self) -> None:
        manifest_path = CTS_ROOT / "telex" / "v1" / "telex-cts.v1.snapshot-0.2.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        observed = 0
        for suite_ref in manifest["suites"]:
            suite = json.loads((manifest_path.parent / suite_ref["file"]).read_text(encoding="utf-8"))
            for vector in suite["tests"]:
                if vector["id"] in suite_ref.get("exclude_tests", []):
                    continue
                observed += 1
                with self.subTest(vector=vector["id"]):
                    self.assert_vector(vector, legacy_depth=True)
        self.assertEqual(61, observed)

    def test_tagged_node_carrier_cts(self) -> None:
        for directory, stem in (
            ("aes", "aes-events-tagged-node-carrier"),
            ("telex", "telex-tagged-node-carrier"),
        ):
            manifest_path = CTS_ROOT / directory / "v1" / f"{stem}-cts.v1.snapshot-0.2.json"
            for vector in read_frozen_suite(manifest_path, stem)["tests"]:
                with self.subTest(vector=vector["id"]):
                    if directory == "telex":
                        self.assert_vector(vector)
                        continue
                    payload = vector["input"]
                    result = validate_telex_records(
                        payload["records"], profile=payload.get("profile", "aes.complete.v1"),
                        projection=payload.get("projection"), limits=payload.get("limits"),
                        registered_fields=payload.get("registered_fields", []),
                    )
                    self.assertEqual(vector["expected"], {
                        "valid": result["valid"], "profile": result["profile"],
                        "diagnostic_codes": [item["code"] for item in result["diagnostics"]],
                    })

    def test_draft_telex_resource_limit_vectors(self) -> None:
        manifest_path = AES_ROOT / "conformance" / "telex" / "v1" / "telex-cts.v1.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        suite_ref = next(item for item in manifest["suites"] if item["id"] == "resource-limits")
        suite_path = AES_ROOT / "conformance" / "telex" / "v1" / "suites" / "03-resource-limits.json"
        suite = json.loads(suite_path.read_text(encoding="utf-8"))
        # The draft provider checkout can still use the old depth scale.
        boundary = next(row for row in suite["tests"] if row["id"] == "telex-limit-015-generic-depth-at-limit")
        depth = boundary["input"]["limits"]["max_generic_depth"]
        self.assertIn(depth, (1, 2))
        observed = 0
        for vector in suite["tests"]:
            if vector["id"] in suite_ref.get("exclude_tests", []):
                continue
            observed += 1
            with self.subTest(vector=vector["id"]):
                self.assert_vector(vector, legacy_depth=depth == 1)
        self.assertEqual(32, observed)

    def assert_vector(self, vector: dict[str, object], *, legacy_depth: bool = False) -> None:
        payload = vector["input"]
        expected = vector["expected"]
        assert isinstance(payload, dict) and isinstance(expected, dict)
        source = payload["telex"]
        limits = payload.get("limits")
        # Frozen Telex 0.2 numbered the outer list zero. Translate only the
        # explicit budgets in historical vectors and leave the inputs intact.
        if legacy_depth and isinstance(limits, dict) and "max_generic_depth" in limits:
            limits = {**limits, "max_generic_depth": limits["max_generic_depth"] + 1}
        operation = vector["operation"]
        if expected.get("ok") is False:
            with self.assertRaises(TelexSyntaxError) as raised:
                if operation == "canonicalize":
                    canonicalize_telex(source, limits)
                else:
                    parse_telex(source, limits)
            error = expected["error"]
            assert isinstance(error, dict)
            self.assertEqual(error["code"], raised.exception.code)
            self.assertEqual(error.get("line"), raised.exception.line)
            return
        if operation == "parse":
            actual = {"ok": True, **parse_telex(source, limits).to_dict()}
            self.assertEqual(expected, actual)
        elif operation == "canonicalize":
            self.assertEqual(expected, {"ok": True, "telex": canonicalize_telex(source, limits)})
        elif operation == "validate":
            result = validate_telex(source, limits=limits)
            self.assertEqual(expected["valid"], result["valid"])
            self.assertEqual(expected["profile"], result["profile"])
            self.assertEqual(expected["diagnostic_codes"], [item["code"] for item in result["diagnostics"]])
        else:
            self.fail(f"unsupported operation {operation}")


if __name__ == "__main__":
    unittest.main()
