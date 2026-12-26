from __future__ import annotations

from copy import deepcopy
from hashlib import sha256
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT / "tools"))

import aeon
from aeon.telex import parse_canonical_path
from cts_header_prose import execute

OPTIONS = aeon.CompileOptions(target="header-prose")
PROJECTION = aeon.AEON_DOCUMENT_PROJECTION
ENVELOPE = '"aeon:envelope":securityEnvelope={}'
SOURCE = ':n=>` hello`\nn=>` world`'
EXPECTED = b':aeon = {\n  n = >`hello`\n}\n\nn = >`world`\n'


class HeaderProseOutputTests(unittest.TestCase):
    def test_canonical_and_reconstruction(self):
        self.assertEqual(aeon.canonical_bytes(SOURCE), EXPECTED)
        for source in (
            ':summary=>`Hello`\nx=!none,y=!"missing"',
            SOURCE, ':n\\one\\=1\nn\\two\\=2', 'x:list<string>=["aa"]',
            'x:description["custom"]=>`  ok`', 'a=>`ok`\nx=~a',
            'x=[:prose=>`a`, >`  b\\n  c`]', 'x=' + '[' * 256 + '>`a`' + ']' * 256,
        ):
            with self.subTest(source=source[:60]):
                doc = aeon.compile_source(source, OPTIONS)
                events = aeon.project_aes(doc)
                self.assertEqual(aeon.reconstruct_bytes(events), aeon.canonical_bytes(doc))
                self.assertEqual(aeon.canonical_bytes(aeon.canonical_bytes(doc).decode()), aeon.canonical_bytes(doc))

    def test_mutated_prose_is_rejected_without_repair(self):
        doc = aeon.compile_source(SOURCE, OPTIONS)
        prose = doc.document.bindings[0].value
        prose.value = "  invalid"
        for emit in (aeon.canonical_bytes, aeon.gp_covered_bytes):
            with self.assertRaises(aeon.OutputError):
                emit(doc)
        self.assertEqual(prose.value, "  invalid")

    def test_output_rechecks_original_document_before_envelope_exclusion(self):
        cases = [
            ("x=1", lambda result: setattr(result.document.bindings[0], "key", "y")),
            ("z=1,a=~z", lambda result: result.document.bindings.reverse()),
            (":mode=|strict|,x:number=1", lambda result: setattr(result.document.bindings[0], "datatype", None)),
            ("x=1\n" + ENVELOPE[:-1] + "p=>`ok`}",
             lambda result: setattr(result.document.bindings[-1].value.bindings[0].value, "value", "  bad")),
            ("x=1", lambda result: setattr(result.inspection, "source", "x=2")),
            ("x=1", lambda result: result.events.clear()),
            (":mode=|strict|,x=1", lambda result: setattr(result.inspection, "claim_error", None)),
            ("x=~missing", lambda result: result.errors.clear()),
        ]
        for source, mutate in cases:
            doc = aeon.compile_source(source, aeon.CompileOptions(target="header-prose", mode="transport"))
            mutate(doc)
            for emit in (aeon.canonical_bytes, aeon.gp_covered_bytes):
                with self.subTest(source=source, emit=emit), self.assertRaises(aeon.OutputError):
                    emit(doc)

    def test_reconstruction_at_value_depth_limit_with_attribute_edges(self):
        source = "x=" + "{x@{a=" * 256 + ">`a`" + "}=1}" * 256
        events = aeon.project_aes(aeon.compile_source(source, OPTIONS))
        self.assertEqual(aeon.reconstruct_bytes(events), aeon.canonical_bytes(source))

    def test_gp_coverage_and_placement(self):
        source = ':profile = "core"\n:summary = >`  First\\n    Second`\nn=^1'
        covered = aeon.gp_covered_bytes(source)
        self.assertEqual(len(covered), 88)
        self.assertEqual(sha256(covered).hexdigest(),
                         "093c2746330fcb606779617867c046a86775419c7f97abffd9873d2d0c911b53")
        self.assertEqual(aeon.gp_covered_bytes(source + "\n" + ENVELOPE + " /*,*/"), covered)
        self.assertEqual(aeon.gp_covered_bytes(ENVELOPE), b"")
        for invalid in (ENVELOPE + ",", ENVELOPE + "\nx=1", ENVELOPE[:-2] + "1", ':mode=|strict|\nx:label=1'):
            with self.subTest(invalid=invalid), self.assertRaises(aeon.OutputError):
                aeon.gp_covered_bytes(invalid)

    def test_gp_stream_checks_authored_placement_before_ordering(self):
        doc = aeon.compile_source("z=1\n" + ENVELOPE, OPTIONS)
        events = aeon.project_aes(doc)
        self.assertEqual(aeon.reconstruct_bytes(events, gp=True), b"z = 1\n")
        with self.assertRaises(aeon.OutputError):
            aeon.reconstruct_bytes(events[::-1], gp=True)
        with self.assertRaises(aeon.OutputError):
            aeon.reconstruct_bytes(events, gp=True, projection=None)
        with self.assertRaises(aeon.OutputError):
            aeon.reconstruct_bytes(events, gp=True, profile=aeon.PARTIAL_AES_PROFILE)

    def test_malformed_gp_stream_never_calls_digest(self):
        events = aeon.project_aes(aeon.compile_source("z=1\n" + ENVELOPE, OPTIONS))
        for stream in (
            {"events": events[::-1], "context": {"projection": PROJECTION}},
            {"events": events, "context": {}},
            {"events": events, "context": {"projection": PROJECTION, "profile": aeon.PARTIAL_AES_PROFILE}},
            {"events": events, "context": {"projection": PROJECTION}, "extra": "invalid"},
        ):
            with self.subTest(stream=stream), patch("cts_header_prose.hashlib.sha256") as digest:
                result, errors, _ = execute("gp", {"stream": stream}, "integrity.gp")
                self.assertTrue(errors)
                self.assertEqual(result, {"inputs_hex": []})
                digest.assert_not_called()

    def test_portable_round_trip_and_independent_planes(self):
        records = aeon.project_aes(aeon.compile_source(SOURCE, OPTIONS))
        native = aeon.import_aes(records, projection=PROJECTION)
        self.assertEqual([r["path"] for r in native], ['$.<"aeon">.n', "$.n"])
        self.assertEqual(aeon.export_aes(native, projection=PROJECTION), records)
        with self.assertRaises(aeon.AesError):
            aeon.export_aes(native)
        native[0]["value"] = "  Invalid"
        with self.assertRaises(aeon.AesError):
            aeon.export_aes(native, projection=PROJECTION)
        self.assertEqual(records[0]["value"], "hello")

    def test_telex_version_selection_and_incremental_utf8(self):
        source = ':n=>` hello`\nn:description=>`  😀\\n  world`'
        wire = aeon.aeon_to_telex(source, OPTIONS, include_headers=True)
        self.assertTrue(wire.startswith("telex.aes=2\nprojection=aeon.document.v1\n"))
        with self.assertRaises(aeon.TelexSyntaxError):
            aeon.parse_telex(wire)
        with self.assertRaises(aeon.TelexSyntaxError):
            aeon.parse_telex(wire.replace("telex.aes=2", "telex.aes=1"), version=2)
        records = aeon.project_aes(aeon.compile_source(source, OPTIONS))
        with self.assertRaises(aeon.TelexSyntaxError):
            aeon.encode_telex(records, projection=PROJECTION)
        self.assertEqual(aeon.canonicalize_telex(wire, version=2), wire)
        loaded = aeon.load_telex_text(wire, aeon.TelexLoadOptions(version=2)).require_ok()
        self.assertEqual(loaded.document, {"n": "😀\nworld"})
        reader = aeon.TelexReader(version=2)
        data = wire.encode()
        for i in range(len(data) + 1):
            reader.feed(data[:i])
            reader.feed(data[i:])
            self.assertEqual(reader.finish().records, records)
        for malformed in (b"telex.aes=2\n\xf0", data.replace(b"value=hello", b"value= hello"),
                          data.replace(b"value=hello", b"value=x\nvalue=y"), b"telex.aes=3\n"):
            reader.feed(malformed)
            with self.assertRaises(aeon.TelexSyntaxError):
                reader.finish()
        reader.feed(b"telex.aes=2\n")
        self.assertEqual(reader.finish().records, [])

    def test_indexed_and_tagged_models_are_independent(self):
        node = {"path": "$.n", "kind": "NodeLiteral"}
        heads = [node, {"path": "$.n[0]", "kind": "NodeHead", "value": "title"},
                 {"path": "$.n[0][0]", "kind": "ProseLiteral", "value": "hello"}]
        for records in ([node], heads):
            wire = aeon.encode_telex(records, version=2, nodes="indexed")
            self.assertEqual(aeon.parse_telex(wire, version=2, nodes="indexed").records, records)
            with self.assertRaises(aeon.TelexSyntaxError):
                aeon.parse_telex(wire, version=2, nodes="tagged")
        with self.assertRaises(aeon.TelexSyntaxError):
            aeon.encode_telex([dict(node, tag="n")], version=2, nodes="indexed")

    def test_partial_indexed_heads_still_require_an_index(self):
        for path in ("$.x", "$.x.attr", "$.x.@.attr", "$.x[0]"):
            row = dict(path=path, kind="NodeHead", value="abc")
            wire = f"telex.aes=2\nprofile=aes.partial.v1\n\npath={path}\nkind=NodeHead\nvalue=abc\n"
            opts = dict(version=2, nodes="indexed")
            if path == "$.x[0]":
                self.assertEqual(aeon.encode_telex([row], profile=aeon.PARTIAL_AES_PROFILE, **opts), wire)
                self.assertEqual(aeon.parse_telex(wire, **opts).records, [row])
                continue
            with self.subTest(path=path), self.assertRaises(aeon.TelexSyntaxError) as captured:
                aeon.encode_telex([row], profile=aeon.PARTIAL_AES_PROFILE, **opts)
            self.assertEqual(captured.exception.code, "AES_INVALID_NODE_HEAD")
            with self.assertRaises(aeon.TelexSyntaxError):
                aeon.parse_telex(wire, **opts)

    def test_registered_fields_during_telex_load(self):
        for version in (1, 2):
            wire = f"telex.aes={version}\n\npath=$.x\nkind=StringLiteral\nvalue=ok\nx.example.note=hi\n"
            opts = aeon.TelexLoadOptions(version=version, registered_fields=("x.example.note",))
            self.assertEqual(aeon.load_telex_text(wire, opts).require_ok().document, {"x": "ok"})
            failed = aeon.load_telex_text(wire, aeon.TelexLoadOptions(version=version))
            self.assertEqual(failed.errors[0]["code"], "AES_UNKNOWN_FIELD")

    def test_over_limit_addresses_skip_prefix_allocation(self):
        address = "$" + ".a" * 64
        wire = f"telex.aes=2\nprofile=aes.partial.v1\n\npath={address}\nkind=ListNode\n"
        for counter, observed in (("max_path_depth", 64), ("max_path_characters", len(address))):
            limits = aeon.TelexLimits(**{counter: 1})
            self.assertEqual(parse_canonical_path(address, limits=limits).prefixes, [])
            result = aeon.validate_telex(wire, version=2, limits=limits)
            self.assertEqual(result["diagnostics"][0]["observed"], observed)
            with self.assertRaises(aeon.TelexSyntaxError):
                aeon.parse_telex(wire, version=2, limits=limits)

    def test_unicode_validation_precedes_scope_selection(self):
        for extra in ({"value": "\ud800"}, {"identity": "\udfff"}, {"x.note": "\ud800"},
                      dict(datatype="label", generics=[], clarifiers=[dict(kind="StringLiteral", value="\ud800")])):
            row = {"header": "$.x", "kind": "StringLiteral", "value": "ok", **extra}
            for scope in ("aes.scope.document.v1", "aes.scope.body.v1"):
                with self.subTest(scope=scope, extra=extra), self.assertRaises(aeon.AesError):
                    aeon.aes_integrity_bytes([row], scope=scope, projection=PROJECTION, registered_fields=("x.note",),
                                             ordering="aes.order.exact.v1", provenance="aes.provenance.excluded.v1")

    def test_structural_integrity(self):
        records = [
            {"header": "$.z", "kind": "ProseLiteral", "value": "Hello"},
            {"header": "$.a", "kind": "ProseLiteral", "value": "😀"},
            {"path": "$.x", "kind": "StringLiteral", "value": "Hello"},
        ]
        opts = dict(scope="aes.scope.body.v1", projection=PROJECTION,
                    ordering="aes.order.exact.v1", provenance="aes.provenance.excluded.v1")
        data = aeon.aes_integrity_bytes(records, **opts)
        self.assertEqual(sha256(data).hexdigest(),
                         "445331cebbab25fffff76ef8e8d0915bb9f5aabcaa759bb1383d356f53224b0e")
        records[0]["value"] = " Hello"
        with self.assertRaises(aeon.AesError):
            aeon.aes_integrity_bytes(records, **opts)
        rows = [records[-1]] * 2
        opts.update(profile="aes.partial.v1")
        before = deepcopy(rows)
        self.assertIn(b"l2:", aeon.aes_integrity_bytes(rows, **opts))
        opts.update(ordering="aes.order.canonical-semantic.v1")
        with self.assertRaises(aeon.AesError) as err:
            aeon.aes_integrity_bytes(rows, **opts)
        self.assertEqual(err.exception.code, "AES_INTEGRITY_AMBIGUOUS_CANONICAL_ORDER")
        self.assertEqual(rows, before)

    def test_cli_bytes_and_no_output_on_failure(self):
        def run(command, *args, data=b""):
            return subprocess.run([ROOT / "bin/aeon-python", command, "--target", "header-prose", *args],
                                  input=data, capture_output=True)

        self.assertEqual(run("fmt", data=SOURCE.encode()).stdout, EXPECTED)
        self.assertEqual(run("fmt", "--gp-covered", data=(SOURCE + "\n" + ENVELOPE).encode()).stdout, EXPECTED)
        for bad in (b"a={", b"x=\xff", (ENVELOPE + ",").encode(), b":mode=|strict|\nx:custom=1"):
            result = run("fmt", "--gp-covered", data=bad)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(result.stdout, b"")
            self.assertTrue(result.stderr)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "sample.aeon"
            path.write_bytes(SOURCE.encode())
            wire = run("inspect", "--telex", "--include-headers", path)
            self.assertEqual(wire.returncode, 0, wire.stderr)
            self.assertEqual(wire.stdout, aeon.aeon_to_telex(SOURCE, OPTIONS, include_headers=True).encode())
            path.write_bytes(wire.stdout)
            self.assertEqual(run("telex", "canonicalize", path).stdout, wire.stdout)
            path.write_bytes(b"a={")
            self.assertEqual(run("fmt", "--write", path).returncode, 1)
            self.assertEqual(path.read_bytes(), b"a={")
            self.assertEqual(run("fmt", "--gp-covered", "--write", path).returncode, 2)
