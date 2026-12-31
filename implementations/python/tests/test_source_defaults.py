"""Unflagged Python entry points must agree with explicit header-prose selection."""
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import json
from pathlib import Path
import tempfile
import unittest

import aeon
from aeon.canonical import CanonicalizeOptions, canonicalize
from aeon.cli import main


SOURCE = ':version=^2.0\r\n:title=>` A`\r\ntitle=>` B`'
FULL = {"header": {"version": "2.0", "title": "A"}, "payload": {"title": "B"}}


class SourceDefaultsTests(unittest.TestCase):
    def test_generic_depth_over_host_stack_rejects_without_output(self):
        import sys
        depth = sys.getrecursionlimit() // 2 + 10
        source = 'x:' + 'a<' * depth + 'a' + '>' * depth + '=1'
        limits = dict(max_generic_depth=depth + 1, max_datatype_components=depth + 2)
        result = canonicalize(source, CanonicalizeOptions(**limits))
        self.assertEqual(result.text, '')
        self.assertEqual([e.code for e in result.errors], ['UNSAFE_MAX_NESTING_DEPTH'])
        compiled = aeon.compile_source(source, aeon.CompileOptions(**limits))
        self.assertFalse(compiled.events)
        self.assertEqual([e.code for e in compiled.errors], ['UNSAFE_MAX_NESTING_DEPTH'])
        self.assertEqual(canonicalize(source).errors[0].code, 'GENERIC_DEPTH_EXCEEDED')
        self.assertFalse(canonicalize('x:list<number>=[1]', CanonicalizeOptions(**limits)).errors)

    def test_core_and_canonical_defaults(self):
        expected = aeon.compile_source(SOURCE, aeon.CompileOptions(target="header-prose"))
        reader = aeon.ByteReader()
        for byte in SOURCE.encode():
            reader.feed(bytes([byte]))
        for result in (reader.finish(), aeon.compile_source(SOURCE), aeon.compile_bytes(SOURCE.encode()),
                       aeon.compile_utf16(map(ord, SOURCE))):
            self.assertEqual(result, expected)
            self.assertTrue(result.inspection.header_present)
            self.assertEqual(aeon.project_aes(result)[1]["kind"], "ProseLiteral")
            self.assertEqual(aeon.finalize_json(result, aeon.FinalizeOptions(scope="full"))["document"], FULL)
        self.assertIsNone(aeon.inspect_file_preamble("//! format: aeon").format)
        self.assertEqual(aeon.inspect_file_preamble("//! format: aeon", target="legacy").format, "aeon")
        rendered = canonicalize(SOURCE)
        self.assertEqual(rendered, canonicalize(SOURCE, CanonicalizeOptions(target="header-prose")))
        self.assertEqual(rendered.text.encode(), aeon.canonical_bytes(expected))
        self.assertEqual([w.code for w in rendered.warnings], ["UNSUPPORTED_VERSION"])
        self.assertEqual(canonicalize("x=1").text, "x = 1\n")
        self.assertTrue(canonicalize("x=1", CanonicalizeOptions(ordering="lexical-v1")).errors)
        with self.assertRaises(ValueError):
            canonicalize("x=1", CanonicalizeOptions(target="auto"))

    def test_sdk_preserves_input_and_selects_matching_writer(self):
        opts = aeon.LoadOptions(finalize=aeon.FinalizeOptions(scope="full"))
        data = SOURCE.encode()
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "source.aeon"
            path.write_bytes(data)
            self.assertEqual(aeon.load_file(path).source, SOURCE)
            for loaded in (aeon.load_file(path, opts), aeon.load_bytes(data, opts), aeon.load_text(SOURCE, opts)):
                self.assertEqual(loaded.require_ok().source, SOURCE)
                self.assertEqual(loaded.document, FULL)
                self.assertEqual(loaded.warnings[0]["code"], "UNSUPPORTED_VERSION")
            path.write_bytes(b"x=\xff")
            self.assertEqual(aeon.load_file(path).compile_errors[0].code, "INVALID_UTF8")
        wire = aeon.aeon_to_telex(SOURCE, include_headers=True)
        self.assertEqual(wire, aeon.aeon_to_telex(SOURCE, aeon.CompileOptions(target="header-prose"), include_headers=True))
        self.assertEqual(aeon.parse_telex(wire, version=2).records, aeon.project_aes(aeon.compile_source(SOURCE)))

    def test_no_implicit_replay_or_recovery(self):
        source = 'aeon:header={mode="strict"}\nx=1'
        loaded = aeon.load_text(source).require_ok()
        self.assertFalse(loaded.compile.inspection.header_present)
        self.assertIsNone(loaded.compile.header)
        self.assertEqual(loaded.document, {"aeon": {"mode": "strict"}, "x": 1})
        historical = aeon.load_text(source, aeon.LoadOptions(compile=aeon.CompileOptions(target="legacy")))
        self.assertFalse(historical.ok)
        failed = aeon.compile_source("x=1\nx=2", aeon.CompileOptions(recovery=True))
        self.assertTrue(failed.errors)
        self.assertEqual(failed.events, [])

    def test_external_mode_retains_inspection_but_cannot_waive_claim(self):
        source = ":mode=|strict|\nx=1"
        compiled = aeon.CompileOptions(mode="transport")
        loaded = aeon.load_text(source, aeon.LoadOptions(compile=compiled))
        self.assertEqual(loaded.document, {"x": 1})
        self.assertEqual(loaded.compile.inspection.claim, "failed")
        self.assertFalse(loaded.ok)
        with self.assertRaisesRegex(aeon.AeonLoadError, "UNTYPED_VALUE_IN_STRICT_MODE"):
            loaded.require_ok()
        for finalize in (aeon.finalize_json, aeon.finalize_map):
            rejected = finalize(loaded.compile)
            self.assertIsNone(rejected["document"])
            self.assertEqual(rejected["meta"]["errors"][0]["stage"], "claim")
        with self.assertRaises(aeon.AeonLoadError):
            aeon.aeon_to_telex(source, compiled)

    def test_finalize_cli(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "example.aeon"

            def run(*flags):
                stdout, stderr = StringIO(), StringIO()
                with redirect_stdout(stdout), redirect_stderr(stderr):
                    code = main(["finalize", str(path), *flags])
                return code, json.loads(stdout.getvalue()) if stdout.getvalue() else None, stderr.getvalue()

            path.write_bytes(SOURCE.encode())
            for flags in ([], ["--map"]):
                status, result, stderr = run("--scope", "full", *flags)
                self.assertEqual((status, result, stderr), run("--target", "header-prose", "--scope", "full", *flags))
                self.assertEqual((status, stderr), (0, ""))
                self.assertEqual(result["meta"]["warnings"][0]["code"], "UNSUPPORTED_VERSION")
                if flags:
                    self.assertEqual([e["path"] for e in result["document"]["entries"]],
                                     ["$.header.version", "$.header.title", "$.payload.title"])
                else:
                    self.assertEqual(result["document"], FULL)
            self.assertEqual(run("--scope", "header")[1]["document"], FULL["header"])
            self.assertEqual(run()[1]["document"], FULL["payload"])
            for flags, empty in (([], {}), (["--map"], {"entries": []})):
                status, result, _ = run(*flags, "--projected")
                self.assertEqual(status, 0)
                self.assertEqual(result["document"], empty)
                self.assertEqual(run(*flags, "--projected", "--target", "legacy")[0], 2)
                for args in ([], ["--scope", "full"], [""], ["not-a-path"], ["$.title", "--include-path"]):
                    self.assertEqual(run(*flags, "--projected", "--include-path", *args)[0], 2)
            self.assertEqual(run("--recovery")[0], 2)
            self.assertEqual(run("--target", "auto")[0], 2)
            self.assertEqual(run("--strict", "--transport")[0], 2)
            for data, args, code in (
                (SOURCE.encode(), ["--max-input-bytes", str(len(SOURCE.encode()) - 1)], "INPUT_SIZE_EXCEEDED"),
                (b"x=\xff", [], "INVALID_UTF8"),
                (b":mode=|strict|\nx=1", ["--transport"], "UNTYPED_VALUE_IN_STRICT_MODE"),
            ):
                path.write_bytes(data)
                for flags in ([], ["--map"]):
                    status, result, _ = run(*args, *flags)
                    self.assertEqual(status, 1)
                    self.assertIsNone(result["document"])
                    self.assertEqual(result["meta"]["errors"][0]["code"], code)
            path.write_bytes(b'aeon:mode="transport"\nx=1')
            self.assertEqual(run("--target", "legacy", "--scope", "header")[1]["document"], {"mode": "transport"})
            self.assertEqual(run("--scope", "header")[1]["document"], {})
