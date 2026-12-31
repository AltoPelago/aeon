from __future__ import annotations

from pathlib import Path
import json
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))


class CliTests(unittest.TestCase):
    def test_fmt_newline_advisory_has_no_effect_when_stderr_cannot_be_written(self) -> None:
        command = [str(ROOT / "bin" / "aeon-python"), "fmt"]
        source = br'payload = "hello\r\nthere"'
        enabled = subprocess.run(
            [*command, "--warn-newlines"], input=source, capture_output=True
        )
        self.assertIn(b"CANONICAL_NON_LF_NEWLINE", enabled.stderr)
        with tempfile.TemporaryDirectory() as tmpdir:
            stderr_path = Path(tmpdir) / "read-only-stderr"
            stderr_path.touch()
            with stderr_path.open("rb") as stderr:
                disabled = subprocess.run(command, input=source, stdout=subprocess.PIPE, stderr=stderr)
                unavailable = subprocess.run(
                    [*command, "--warn-newlines"], input=source, stdout=subprocess.PIPE, stderr=stderr
                )
        self.assertEqual(disabled.returncode, 0)
        self.assertEqual(enabled.returncode, disabled.returncode)
        self.assertEqual(unavailable.returncode, disabled.returncode)
        self.assertEqual(unavailable.stdout, enabled.stdout)
        self.assertEqual(unavailable.stdout, disabled.stdout)

    def test_fmt_rejects_invalid_value_nesting_limit(self) -> None:
        result = subprocess.run(
            [str(ROOT / "bin" / "aeon-python"), "fmt", "--max-value-nesting-depth", "²"],
            input="x = 0",
            capture_output=True,
            text=True,
        )
        self.assertEqual(2, result.returncode)
        self.assertEqual("", result.stdout)
        self.assertIn("Invalid value for --max-value-nesting-depth", result.stderr)

    def test_property_address_json_export_is_bounded_and_portable_output_remains_available(self) -> None:
        from contextlib import redirect_stdout, redirect_stderr
        from io import StringIO
        from aeon.cli import main
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "properties.aeon"
            for depth in (32, 64):
                address = '$&key("x"):' + 'a<' * depth + 'b' + '>' * depth
                fixture.write_text('p:sansa=' + address, encoding="utf-8")
                # Only the historical AST contains recursively aliased property selectors.
                out, err = StringIO(), StringIO()
                with redirect_stdout(out), redirect_stderr(err):
                    status = main(["inspect", str(fixture), "--json", "--target", "legacy"])
                self.assertEqual(status, 2)
                self.assertEqual(out.getvalue(), "")
                self.assertIn("Detailed JSON export", err.getvalue())
                for flags in (["--json"], ["--json", "--portable-aes"], ["--telex"], ["--json", "--annotations-only"]):
                    result = subprocess.run(
                        [str(ROOT / "bin" / "aeon-python"), "inspect", str(fixture), *flags],
                        capture_output=True, text=True, timeout=10,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertTrue(result.stdout)
                    self.assertLess(len(result.stdout), 4096)
                    if flags == ["--json"]:
                        self.assertEqual(json.loads(result.stdout)["events"][0]["value"], address)

    def test_inspect_exports_telex_with_opt_in_headers(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "document.aeon"
            fixture.write_text(':mode = |strict|\nanswer:number = 42\n', encoding="utf-8")
            body = subprocess.run(
                [str(ROOT / "bin" / "aeon-python"), "inspect", str(fixture), "--telex"],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )
            full = subprocess.run(
                [str(ROOT / "bin" / "aeon-python"), "inspect", str(fixture), "--telex", "--include-headers"],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )
            portable = subprocess.run(
                [str(ROOT / "bin" / "aeon-python"), "inspect", str(fixture), "--json", "--portable-aes", "--include-headers"],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )
            source_backed = subprocess.run(
                [str(ROOT / "bin" / "aeon-python"), "inspect", str(fixture), "--telex", "--source-provenance"],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )

        self.assertEqual(0, body.returncode, body.stderr)
        self.assertNotIn("header=", body.stdout)
        self.assertNotIn("projection=", body.stdout)
        self.assertEqual(0, full.returncode, full.stderr)
        self.assertIn("projection=aeon.document.v1", full.stdout)
        self.assertIn('header=$.mode', full.stdout)
        self.assertEqual(0, portable.returncode, portable.stderr)
        self.assertEqual('$.mode', json.loads(portable.stdout)["events"][0]["header"])
        self.assertEqual(0, source_backed.returncode, source_backed.stderr)
        self.assertRegex(source_backed.stdout, r"origin=sha256:[0-9a-f]{64}")
        self.assertIn("span=17:35", source_backed.stdout)

    def test_telex_header_planes_without_revision_flags(self) -> None:
        wire = ROOT.parents[1] / "test-fixtures" / "cli-header-planes.telex"

        def run(action: str, *args: str) -> str:
            result = subprocess.run(
                [str(ROOT / "bin" / "aeon-python"), "telex", action, str(wire), *args],
                capture_output=True, text=True,
            )
            self.assertEqual(0, result.returncode, result.stderr)
            return result.stdout

        self.assertTrue(json.loads(run("decode"))["validation"]["valid"])
        self.assertEqual(wire.read_text(encoding="utf-8"), run("canonicalize"))
        self.assertEqual(
            {"header": {"version": "1", "aeon:version": "2"}, "payload": {"version": "body"}},
            json.loads(run("materialize", "--scope", "full"))["document"],
        )

    def test_telex_canonicalization_rejects_header_without_projection(self) -> None:
        invalid = ROOT.parents[1] / "test-fixtures" / "cli-header-without-projection.telex"
        result = subprocess.run(
            [str(ROOT / "bin" / "aeon-python"), "telex", "canonicalize", str(invalid)],
            capture_output=True, text=True,
        )
        self.assertEqual(1, result.returncode)
        self.assertEqual("", result.stdout)
        self.assertIn("AES_HEADER_REQUIRES_PROJECTION", result.stderr)

    def test_telex_preserves_physical_input_for_validation(self) -> None:
        wire = b"telex.aes=1\nprojection=aeon.document.v1\n\nheader=$.label\nkind=StringLiteral\nvalue=ok\n"
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "document.telex"
            command = [str(ROOT / "bin" / "aeon-python"), "telex"]
            for invalid, code in [
                (wire.replace(b"\nkind=", b"\rkind="), "TELEX_BARE_CR"),
                (wire.replace(b"ok", b"\xff"), "TELEX_INVALID_UTF8"),
            ]:
                source.write_bytes(invalid)
                for action in ("decode", "canonicalize", "materialize"):
                    result = subprocess.run([*command, action, str(source)], capture_output=True, text=True)
                    self.assertEqual(1, result.returncode)
                    self.assertEqual("", result.stdout)
                    self.assertIn(code, result.stderr)
            source.write_bytes(wire.replace(b"\n", b"\r\n"))
            ok = subprocess.run([*command, "canonicalize", str(source)], capture_output=True, text=True)
            self.assertEqual(0, ok.returncode, ok.stderr)
            self.assertEqual(wire.decode(), ok.stdout)

    def test_telex_decode_canonicalize_and_materialize(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "stream.telex.aes"
            fixture.write_text(
                "telex.aes=1\r\n\r\nvalue=\\u{000041}\r\nkind=StringLiteral\r\npath=$.answer\r\n",
                encoding="utf-8",
            )
            decoded = subprocess.run(
                [str(ROOT / "bin" / "aeon-python"), "telex", "decode", str(fixture)],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )
            canonical = subprocess.run(
                [str(ROOT / "bin" / "aeon-python"), "telex", "canonicalize", str(fixture)],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )
            materialized = subprocess.run(
                [str(ROOT / "bin" / "aeon-python"), "telex", "materialize", str(fixture)],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )

        self.assertEqual(0, decoded.returncode, decoded.stderr)
        self.assertTrue(json.loads(decoded.stdout)["validation"]["valid"])
        self.assertEqual(
            "telex.aes=1\n\npath=$.answer\nkind=StringLiteral\nvalue=A\n",
            canonical.stdout,
        )
        self.assertEqual({"answer": "A"}, json.loads(materialized.stdout)["document"])

    def test_inspect_emits_portable_expanded_node_projection_on_explicit_request(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "portable-node.aeon"
            fixture.write_text(r'<a\ROOT\(\CHILD\ = "value")>' + "\n", encoding="utf-8")
            result = subprocess.run(
                [
                    str(ROOT / "bin" / "aeon-python"),
                    "inspect",
                    str(fixture),
                    "--json",
                    "--portable-aes",
                    "--transport",
                ],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )

        self.assertEqual(0, result.returncode)
        self.assertEqual("", result.stderr)
        events = json.loads(result.stdout)["events"]
        self.assertEqual(
            [
                {"path": "$.a", "kind": "NodeLiteral", "identity": "ROOT", "tag": "a", "value": None},
                {"path": "$.a[0]", "kind": "StringLiteral", "identity": "CHILD", "tag": None, "value": "value"},
            ],
            [
                {
                    "path": event["path"],
                    "kind": event["kind"],
                    "identity": event.get("identity"),
                    "tag": event.get("tag"),
                    "value": event.get("value"),
                }
                for event in events
            ],
        )

    def test_inspect_portable_aes_requires_json(self) -> None:
        result = subprocess.run(
            [
                str(ROOT / "bin" / "aeon-python"),
                "inspect",
                "--portable-aes",
            ],
            capture_output=True,
            text=True,
            cwd=str(ROOT),
        )
        self.assertEqual(2, result.returncode)
        self.assertIn("--portable-aes requires --json", result.stderr)

    def test_inspect_json_returns_deterministic_shape_for_valid_fixture(self) -> None:
        fixture = ROOT / ".." / "typescript" / "packages" / "cli" / "tests" / "fixtures" / "valid.aeon"
        result = subprocess.run(
            [
                str(ROOT / "bin" / "aeon-python"),
                "inspect",
                str(fixture),
                "--json",
            ],
            capture_output=True,
            text=True,
            cwd=str(ROOT),
        )

        self.assertEqual(0, result.returncode)
        self.assertEqual("", result.stderr)
        self.assertIn('"errors": []', result.stdout)
        self.assertIn('"path": "$.a"', result.stdout)
        self.assertIn('"datatype": "int32"', result.stdout)
        payload = json.loads(result.stdout)
        self.assertFalse(payload["inspection"]["header_present"])
        self.assertEqual(payload["events"][1]["kind"], "CloneReference")
        self.assertEqual(payload["events"][1]["value"], "$.a")

    def test_inspect_allows_custom_datatypes_by_default_in_custom_mode(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "custom-mode.aeon"
            fixture.write_text(':mode = |custom|\ncolor:stroke = #ff00ff\n', encoding="utf-8")

            result = subprocess.run(
                [
                    str(ROOT / "bin" / "aeon-python"),
                    "inspect",
                    str(fixture),
                    "--json",
                ],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )

        self.assertEqual(0, result.returncode)
        self.assertIn('"errors": []', result.stdout)
        self.assertIn('"datatype": "stroke"', result.stdout)

    def test_inspect_max_input_bytes_fails_with_input_size_exceeded(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "oversized.aeon"
            fixture.write_text('value:string = "' + ("x" * 4096) + '"', encoding="utf-8")

            result = subprocess.run(
                [
                    str(ROOT / "bin" / "aeon-python"),
                    "inspect",
                    str(fixture),
                    "--json",
                    "--max-input-bytes",
                    "128",
                ],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )

        self.assertEqual(1, result.returncode)
        self.assertIn("INPUT_SIZE_EXCEEDED", result.stdout)
        self.assertIn('"events": []', result.stdout)

    def test_inspect_rejects_invalid_max_input_bytes_value(self) -> None:
        result = subprocess.run(
            [
                str(ROOT / "bin" / "aeon-python"),
                "inspect",
                "missing.aeon",
                "--max-input-bytes",
                "abc",
            ],
            capture_output=True,
            text=True,
            cwd=str(ROOT),
        )

        self.assertEqual(2, result.returncode)
        self.assertIn("Invalid value for --max-input-bytes", result.stderr)

    def test_inspect_rejects_invalid_datatype_policy_value(self) -> None:
        result = subprocess.run(
            [
                str(ROOT / "bin" / "aeon-python"),
                "inspect",
                "missing.aeon",
                "--datatype-policy",
                "invalid",
            ],
            capture_output=True,
            text=True,
            cwd=str(ROOT),
        )

        self.assertEqual(2, result.returncode)
        self.assertIn("Invalid value for --datatype-policy", result.stderr)

    def test_inspect_rejects_missing_datatype_policy_value(self) -> None:
        result = subprocess.run(
            [
                str(ROOT / "bin" / "aeon-python"),
                "inspect",
                "missing.aeon",
                "--datatype-policy",
            ],
            capture_output=True,
            text=True,
            cwd=str(ROOT),
        )

        self.assertEqual(2, result.returncode)
        self.assertIn("Invalid value for --datatype-policy", result.stderr)

    def test_fmt_outputs_expected_canonical_text_for_valid_fixture(self) -> None:
        fixture = ROOT / ".." / "typescript" / "packages" / "cli" / "tests" / "fixtures" / "valid.aeon"
        result = subprocess.run(
            [
                str(ROOT / "bin" / "aeon-python"),
                "fmt",
                str(fixture),
            ],
            capture_output=True,
            text=True,
            cwd=str(ROOT),
        )

        self.assertEqual(0, result.returncode)
        self.assertEqual("", result.stderr)
        expected = "a:int32 = 1\nb = ~a\n"
        self.assertEqual(expected, result.stdout)

    def test_fmt_max_input_bytes_fails_with_input_size_exceeded(self) -> None:
        result = subprocess.run(
            [
                str(ROOT / "bin" / "aeon-python"),
                "fmt",
                "--max-input-bytes",
                "4",
            ],
            input="b = 1\n",
            capture_output=True,
            text=True,
            cwd=str(ROOT),
        )

        self.assertEqual(1, result.returncode)
        self.assertEqual("", result.stdout)
        self.assertIn("exceeds configured limit", result.stderr)

    def test_fmt_rejects_invalid_max_input_bytes_value(self) -> None:
        result = subprocess.run(
            [
                str(ROOT / "bin" / "aeon-python"),
                "fmt",
                "missing.aeon",
                "--max-input-bytes",
                "abc",
            ],
            capture_output=True,
            text=True,
            cwd=str(ROOT),
        )

        self.assertEqual(2, result.returncode)
        self.assertIn("Invalid value for --max-input-bytes", result.stderr)

    def test_inspect_requires_file_argument(self) -> None:
        result = subprocess.run(
            [
                str(ROOT / "bin" / "aeon-python"),
                "inspect",
                "--json",
            ],
            capture_output=True,
            text=True,
            cwd=str(ROOT),
        )

        self.assertEqual(2, result.returncode)
        self.assertIn("No file specified", result.stderr)

    def test_finalize_json_emits_document_and_finalize_error_meta(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "unsafe-number.aeon"
            fixture.write_text("n = 9007199254740993.0\n", encoding="utf-8")

            result = subprocess.run(
                [
                    str(ROOT / "bin" / "aeon-python"),
                    "finalize",
                    str(fixture),
                    "--json",
                ],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )

        self.assertEqual(1, result.returncode)
        payload = json.loads(result.stdout)
        self.assertEqual({"n": "9007199254740993.0"}, payload["document"])
        self.assertEqual("FINALIZE_UNSAFE_NUMBER", payload["meta"]["errors"][0]["code"])

    def test_finalize_defaults_to_envelope_output_without_json_flag(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "simple.aeon"
            fixture.write_text('name = "AEON"\n', encoding="utf-8")

            result = subprocess.run(
                [
                    str(ROOT / "bin" / "aeon-python"),
                    "finalize",
                    str(fixture),
                ],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )

        self.assertEqual(0, result.returncode)
        payload = json.loads(result.stdout)
        self.assertEqual({"name": "AEON"}, payload["document"])
        self.assertFalse(payload.get("meta"))

    def test_finalize_json_reports_infinity_as_strict_json_profile_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "infinity.aeon"
            fixture.write_text("limit:infinity = Infinity\n", encoding="utf-8")

            result = subprocess.run(
                [
                    str(ROOT / "bin" / "aeon-python"),
                    "finalize",
                    str(fixture),
                    "--json",
                ],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )

        self.assertEqual(1, result.returncode)
        payload = json.loads(result.stdout)
        self.assertEqual({"limit": "Infinity"}, payload["document"])
        self.assertEqual("FINALIZE_JSON_PROFILE_INFINITY", payload["meta"]["errors"][0]["code"])

    def test_finalize_json_reports_nan_as_strict_json_profile_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "nan.aeon"
            fixture.write_text("limit:nan = NaN\n", encoding="utf-8")

            result = subprocess.run(
                [
                    str(ROOT / "bin" / "aeon-python"),
                    "finalize",
                    str(fixture),
                    "--json",
                ],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )

        self.assertEqual(1, result.returncode)
        payload = json.loads(result.stdout)
        self.assertEqual({"limit": "NaN"}, payload["document"])
        self.assertEqual("FINALIZE_JSON_PROFILE_NAN", payload["meta"]["errors"][0]["code"])

    def test_finalize_json_materializes_none_null_literal(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "null.aeon"
            fixture.write_text("limit:null = !none\n", encoding="utf-8")

            result = subprocess.run(
                [
                    str(ROOT / "bin" / "aeon-python"),
                    "finalize",
                    str(fixture),
                    "--json",
                ],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )

        self.assertEqual(0, result.returncode)
        payload = json.loads(result.stdout)
        self.assertEqual({"limit": None}, payload["document"])

    def test_finalize_json_reports_non_none_null_literal_as_profile_sensitive(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "null-reason.aeon"
            fixture.write_text('limit:null = !"postponed"\n', encoding="utf-8")

            result = subprocess.run(
                [
                    str(ROOT / "bin" / "aeon-python"),
                    "finalize",
                    str(fixture),
                    "--json",
                ],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )

        self.assertEqual(1, result.returncode)
        payload = json.loads(result.stdout)
        self.assertEqual({"limit": '!"postponed"'}, payload["document"])
        self.assertEqual("FINALIZE_JSON_PROFILE_NULL", payload["meta"]["errors"][0]["code"])

    def test_finalize_json_supports_projected_payload_scope(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "projection.aeon"
            fixture.write_text('"a.b" = 1\nplain = 2\n', encoding="utf-8")

            result = subprocess.run(
                [
                    str(ROOT / "bin" / "aeon-python"),
                    "finalize",
                    str(fixture),
                    "--json",
                    "--projected",
                    "--include-path",
                    '$.["a.b"]',
                ],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )

        self.assertEqual(0, result.returncode)
        payload = json.loads(result.stdout)
        self.assertEqual({"a.b": 1}, payload["document"])

    def test_finalize_respects_max_materialized_weight(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "clone-budget.aeon"
            fixture.write_text("big = { a = 1, b = 2, c = 3 }\ncopy1 = ~big\ncopy2 = ~big\n", encoding="utf-8")

            result = subprocess.run(
                [
                    str(ROOT / "bin" / "aeon-python"),
                    "finalize",
                    str(fixture),
                    "--json",
                    "--max-materialized-weight",
                    "4",
                ],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )

        self.assertEqual(1, result.returncode)
        payload = json.loads(result.stdout)
        self.assertEqual({"a": 1, "b": 2, "c": 3}, payload["document"]["copy1"])
        self.assertEqual("~big", payload["document"]["copy2"])
        self.assertTrue(any(error["code"] == "FINALIZE_REFERENCE_BUDGET_EXCEEDED" for error in payload["meta"]["errors"]))

    def test_finalize_rejects_invalid_max_materialized_weight_value(self) -> None:
        result = subprocess.run(
            [
                str(ROOT / "bin" / "aeon-python"),
                "finalize",
                "missing.aeon",
                "--max-materialized-weight",
                "abc",
            ],
            capture_output=True,
            text=True,
            cwd=str(ROOT),
        )

        self.assertEqual(2, result.returncode)
        self.assertIn("Invalid value for --max-materialized-weight", result.stderr)

    def test_finalize_respects_max_reference_depth(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "clone-depth.aeon"
            fixture.write_text("base = { a = 1, b = 2 }\ncopy1 = ~base\ncopy2 = ~copy1\n", encoding="utf-8")

            result = subprocess.run(
                [
                    str(ROOT / "bin" / "aeon-python"),
                    "finalize",
                    str(fixture),
                    "--json",
                    "--max-reference-depth",
                    "1",
                ],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )

        self.assertEqual(1, result.returncode)
        payload = json.loads(result.stdout)
        self.assertEqual({"a": 1, "b": 2}, payload["document"]["copy1"])
        self.assertEqual("~base", payload["document"]["copy2"])
        self.assertTrue(any(error["code"] == "FINALIZE_REFERENCE_DEPTH_EXCEEDED" for error in payload["meta"]["errors"]))

    def test_finalize_map_rejects_invalid_unselected_input(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "map-invalid.aeon"
            fixture.write_text('ok=1\nother:number="invalid"', encoding="utf-8")
            result = subprocess.run(
                [str(ROOT / "bin" / "aeon-python"), "finalize", str(fixture), "--map", "--include-path", "$.ok"],
                capture_output=True, text=True, cwd=str(ROOT),
            )
        self.assertEqual(result.returncode, 1)
        payload = json.loads(result.stdout)
        self.assertIsNone(payload["document"])
        self.assertEqual(payload["meta"]["errors"][0]["code"], "DATATYPE_LITERAL_MISMATCH")

    def test_finalize_map_selects_attributes_without_owners(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = Path(tmpdir) / "map-projection.aeon"
            fixture.write_text(
                'title@{lang = "en", meta = { keep = 2 }} = "Hello"\n'
                'card = { label@{meta = { keep = 3, "x.y" = 4 }} = "Hi" }\n'
                '<rich@{id = "main", meta = { keep = 5 }}("new")>\n',
                encoding="utf-8",
            )

            result = subprocess.run(
                [
                    str(ROOT / "bin" / "aeon-python"),
                    "finalize",
                    str(fixture),
                    "--map",
                    "--projected",
                    "--include-path",
                    "$.card.label.@.meta.keep",
                    "--include-path",
                    '$.card.label.@.meta.["x.y"]',
                ],
                capture_output=True,
                text=True,
                cwd=str(ROOT),
            )

        self.assertEqual(0, result.returncode)
        payload = json.loads(result.stdout)
        self.assertEqual(
            ['$.card.label.@.meta.keep', '$.card.label.@.meta.["x.y"]'],
            [entry["path"] for entry in payload["document"]["entries"]],
        )


if __name__ == "__main__":
    unittest.main()
