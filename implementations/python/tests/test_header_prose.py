from __future__ import annotations

from copy import deepcopy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

import aeon
from aeon.ast import ProseLiteral
from aeon.lexer import tokenize

OPTIONS = aeon.CompileOptions(target="header-prose")


class HeaderProseTests(unittest.TestCase):
    def compile(self, source, **kwargs):
        return aeon.compile_source(source, aeon.CompileOptions(target="header-prose", **kwargs))

    def test_eof_does_not_consume_an_occurrence(self):
        for source, count in (("x@{", 1), ("x@{p=1,", 2), ("<x(", 1), ("<x(1,", 2),
                              ("x={p=1,", 2), ("x=[1,", 2), ("x=(1,", 2)):
            with self.subTest(source=source):
                error = self.compile(source, max_events=count).errors[0]
                self.assertEqual(error.code, "SYNTAX_ERROR")
                if count == 1:
                    self.assertEqual(self.compile(source, max_path_depth=1).errors[0].code, "SYNTAX_ERROR")
        for source in ("x@{p=1}=2", "<x(1)>"):
            self.assertEqual(self.compile(source, max_events=1).errors[0].code, "EVENT_COUNT_EXCEEDED")
            self.assertEqual(self.compile(source, max_path_depth=1).errors[0].code, "MAX_PATH_DEPTH_EXCEEDED")

    def test_hex_payload_and_original_spelling(self):
        result = self.compile("a:hex = #00_Ff_0A\nb:hex = #00ff0a\nc:hex = #ff0a")
        self.assertEqual(result.errors, [])
        literal = result.document.bindings[0].value
        self.assertEqual((literal.raw, literal.value), ("#00_Ff_0A", "00ff0a"))
        for rows in (aeon.native_aes(result), aeon.project_aes(result)):
            self.assertEqual([row["value"] for row in rows], ["00ff0a", "00ff0a", "ff0a"])

    def test_attribute_depth_precedes_mode_and_target_legality(self):
        head = self.compile("a@{b@{c=3}=2}=1").errors[0]
        self.assertEqual((head.stage, head.code, head.path), ("structure", "ATTRIBUTE_DEPTH_EXCEEDED", None))
        self.assertEqual((head.span.start.offset, head.span.end.offset), (4, 5))
        for op in ("~", "~>"):
            source = f"v={op}a.@.b.@.c"
            depth = self.compile(source, mode="strict").errors[0]
            self.assertEqual((depth.stage, depth.code, depth.path), ("structure", "ATTRIBUTE_DEPTH_EXCEEDED", "$.v"))
            self.assertEqual((depth.span.start.offset, depth.span.end.offset), (2, len(source)))
            missing = self.compile(source, max_attribute_depth=2).errors[0]
            self.assertEqual((missing.stage, missing.code), ("reference", "MISSING_REFERENCE_TARGET"))

    def test_source_datatype_limits_reach_projection_and_export_only(self):
        datatype = 'grid<a<b<c>>' + ',t' * 63 + '>["|",">"]'
        source = f":h:{datatype}=^1|2>3\nx:{datatype}=^1|2>3\ny@{{z:{datatype}=^1|2>3}}=1"
        options = aeon.CompileOptions(
            target="header-prose", max_generic_depth=3, max_generic_arguments=64,
            max_clarifier_values=2, max_datatype_components=69,
        )
        result = aeon.compile_source(source, options)
        self.assertEqual(result.errors, [])
        for rows in (aeon.native_aes(result), aeon.project_aes(result)):
            self.assertEqual(len(rows), 4)
            for index in (0, 1, 3):
                self.assertEqual(len(rows[index]["generics"]), 64)
                self.assertEqual([c["value"] for c in rows[index]["clarifiers"]], ["|", ">"])
        self.assertEqual(len(aeon.project_aes(result, include_headers=False)), 3)
        self.assertTrue(aeon.aeon_to_telex(source, options, include_headers=True))
        with self.assertRaisesRegex(aeon.TelexSyntaxError, "max_clarifier_values"):
            aeon.aeon_to_telex(source, options, limits={"max_clarifier_values": 1})
        with self.assertRaisesRegex(ValueError, "max_generic_depth"):
            aeon.project_portable_events(result.events)

    def test_explicit_target_keeps_legacy_selection_separate(self):
        source = 'aeon:mode = "strict"\nx=1'
        legacy = aeon.CompileOptions(target="legacy")
        self.assertTrue(aeon.compile_source(source, legacy).errors)
        result = aeon.compile_source(source)
        self.assertEqual(result, self.compile(source))
        self.assertEqual([e["path"] for e in aeon.project_aes(result)], ["$.aeon", "$.x"])
        self.assertIsNone(result.inspection.declared_mode)
        self.assertIsNone(result.header)
        self.assertTrue(aeon.compile_source(":x=1", legacy).errors)
        with self.assertRaises(ValueError):
            aeon.compile_source("x=1", aeon.CompileOptions(target="unknown"))

    def test_unterminated_literal_span_excludes_raw_line_break(self):
        for quote in ('"', "'", "|"):
            for end in ("\n", "\r", "\r\n", ""):
                with self.subTest(quote=quote, end=end):
                    prefix = "v = " + quote + "café"
                    error = tokenize(prefix + end, header_prose=True).errors[0]
                    code = "UNTERMINATED_SYMBOLIC_LITERAL" if quote == "|" else "UNTERMINATED_STRING"
                    self.assertEqual(error.code, code)
                    self.assertEqual((error.span.start.offset, error.span.end.offset), (4, len(prefix)))
                    self.assertEqual(error.span.end.line, 1)

    def test_malformed_datetime_span_stops_at_structural_or_comment_boundary(self):
        for literal, boundary in (
            ("2025-01-01t09:30z", ","),
            ("2025-01-01T09:30z", "// comment"),
            ("2025-01-01t09Z&Area/City", "]"),
            ("2025-01-01T09:30Z&Area/City!", "\r\n"),
            ("2025-01-01T09Z&Area!/City", ")"),
        ):
            with self.subTest(literal=literal):
                result = tokenize("dt = " + literal + boundary, header_prose=True)
                self.assertEqual([error.code for error in result.errors], ["SYNTAX_ERROR"])
                span = result.errors[0].span
                self.assertEqual((span.start.offset, span.end.offset), (5, 5 + len(literal)))
        self.assertFalse(tokenize("2025-01-01T09Z&Area/City,", header_prose=True).errors)

    def test_initial_root_and_key_tag_grammar(self):
        source = ':\n/*a*/ "aeon"=1/*\n*/:<"aeon:a">\n"aeon:a"=3'
        result = self.compile(source)
        self.assertEqual(aeon.project_aes(result), [
            {"header": "$.aeon", "kind": "NumberLiteral", "value": "1"},
            {"header": '$.["aeon:a"]', "kind": "NodeLiteral", "tag": "aeon:a"},
            {"path": '$.["aeon:a"]', "kind": "NumberLiteral", "value": "3"},
        ])
        for source in (':aeon={}', ':aeon:object={x=1}', ':aeon=1', ':x=1, :aeon={a=1}',
                       ':x=1 y=2', 'x=1\n:y=2', 'x={:y=2}', ',:x=1', ':x=,1', 'a=1,,b=2',
                       ':<a>, :"\\u0061"=1', ':a\\i\\=1\na\\i\\=2'):
            with self.subTest(source=source):
                self.assertTrue(self.compile(source).errors)
        self.assertFalse(self.compile(':n=[:n=3]').errors)

    def test_claim_is_independent_and_gates_schema_loading(self):
        source = ':mode=|strict|\nx:label=>`  A`'
        opts = aeon.CompileOptions(target="header-prose", mode="transport", datatype_policy="allow_custom")
        compiled = aeon.compile_source(source, opts)
        self.assertFalse(compiled.errors)
        self.assertEqual(compiled.inspection.declared_mode, "strict")
        self.assertEqual(compiled.inspection.effective_mode, "transport")
        self.assertEqual(compiled.inspection.claim, "failed")
        self.assertEqual(compiled.conformance_errors()[0].stage, "claim")
        self.assertEqual(aeon.project_aes(compiled)[0]["value"], "strict")
        loaded = aeon.load_text(source, aeon.LoadOptions(compile=opts, schema_file="never-read"))
        self.assertFalse(loaded.ok)
        self.assertEqual(loaded.validation_errors[0]["code"], "CUSTOM_DATATYPE_NOT_ALLOWED")
        self.assertIsNone(loaded.document)
        for mode in ('"strict"', '|STRICT|', '| strict |'):
            invalid = self.compile(':mode=' + mode, mode="transport")
            self.assertEqual(invalid.errors[0].stage, "declaration")
            self.assertEqual(invalid.inspection.claim, "absent")
            self.assertIsNone(invalid.inspection.effective_mode)

    def test_profile_never_activates_itself(self):
        profile = "aeon.gp.profile.v1"
        source = f':profile="{profile}"\nx:n[3]=1'
        self.assertFalse(self.compile(source).errors)
        self.assertEqual(self.compile(source, profile=profile).errors[0].code,
                         "PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED")

    def test_intrinsic_and_omitted_descriptors(self):
        short = self.compile(':version=^1.0\n:profile="core"\n:p=>`  A`')
        expanded = self.compile(':aeon={version=^1.0, profile="core", p=>`  A`}')
        self.assertIsInstance(short.header["fields"]["p"], ProseLiteral)
        self.assertTrue(short.header["bindings"][0]["datatype"]["intrinsic"])
        self.assertEqual(aeon.project_aes(short)[0]["datatype"], "kadot")
        for row in aeon.project_aes(expanded):
            self.assertFalse({"datatype", "generics", "clarifiers"}.intersection(row))
        self.assertEqual(aeon.project_aes(expanded, include_headers=False), [])
        self.assertEqual(self.compile(':version=^01.0').inspection.version_support, "unsupported")
        self.assertEqual(self.compile(':version=^1..0').errors[0].code, "INVALID_VERSION")
        self.assertEqual(self.compile(':aeon={version=^1..0,mode:symbol=|strict|}').errors[0].stage, "presence")
        self.assertEqual(self.compile(':profile=>`Hello`').errors[0].stage, "family")
        self.assertEqual(self.compile(':profile="\u0085\u3000"').errors[0].stage, "value")
        self.assertFalse(self.compile(':profile="\\u001c"').errors)

    def test_reference_operator_layout_is_outside_the_address(self):
        head = 'a@{lang="en"}=1\nv='
        for operator in ("~", "~>"):
            for gap in (" ", "\t", "\n", "\r\n", "/* gap */", "/*\n*/"):
                with self.subTest(operator=operator, gap=gap):
                    self.assertFalse(self.compile(head + operator + gap + "$.a.@.lang").errors)
                    prefix = head + operator + "a.@"
                    error = self.compile(prefix + gap + ".lang").errors[0]
                    self.assertEqual(error.code, "SYNTAX_ERROR")
                    self.assertEqual((error.span.start.offset, error.span.end.offset),
                                     (len(prefix), len(prefix + gap)))

    def test_nested_types_and_references(self):
        for source, expected in [
            ('x@{p=>`  text`}=3', '$.x'),
            (':x@{y=1}:n=1\n:mode=|strict|', '$.<"aeon">.x.@.y'),
            ('x@{y:object={z=1}}:n=1', '$.x.@.y.z'),
            ('x:list=[:prose="hi"]', '$.x[0]'),
        ]:
            self.assertEqual(self.compile(source, mode="strict").errors[0].path, expected)
        self.assertEqual(self.compile(':x@{y=~n}=1\nn=1').errors[0].path, '$.<"aeon">.x.@.y')
        self.assertEqual(self.compile(':x=1\ny=~x').errors[0].code, 'MISSING_REFERENCE_TARGET')
        self.assertFalse(self.compile(':x=1\nx=2\ny=~x').errors)
        self.assertFalse(self.compile('x:trimtick="text"', mode="custom").errors)
        self.assertEqual(self.compile('x:trimtick=>`x`', mode="strict").errors[0].stage, "policy")

    def test_byte_boundaries_and_reader_reset(self):
        raw = '\ufeff#!/aeon\r\n//! format:Other\r\n:mode=|strict|\r\np:prose=>`  🌊\r\n  café`'.encode()
        reader = aeon.ByteReader(OPTIONS)
        for octet in raw:
            reader.feed(bytes([octet]))
        first = reader.finish()
        self.assertEqual(first.inspection.format_id, "Other")
        self.assertEqual(first.inspection.claim, "verified")
        last = aeon.native_aes(first, with_spans=True)[-1]
        self.assertEqual(last["value"], "🌊\ncafé")
        self.assertEqual(last["literal_span"], [raw.index(b">`"), len(raw)])
        for malformed in (b'\xf0\x9f', b'\xc0\xaf', b'\xed\xa0\x80', b'\x80'):
            reader.feed(b"x=")
            for octet in malformed:
                reader.feed(bytes([octet]))
            bad = reader.finish()
            self.assertEqual(bad.errors[0].code, "INVALID_UTF8")
            self.assertEqual(bad.inspection.diagnostic(bad.errors[0])["span"], [2, 2 + len(malformed)])
        reader.feed('\ufeffx="�"'.encode())
        last = reader.finish()
        self.assertEqual(last.inspection.effective_mode, "transport")
        self.assertIsNone(last.inspection.format_id)
        self.assertFalse(last.inspection.header_present)
        self.assertEqual(aeon.native_aes(last, with_spans=True)[0]["binding_span"], [3, 10])
        self.assertEqual(self.compile('x="\ud800"').errors[0].code, "INVALID_UNICODE_SCALAR")
        self.assertEqual(aeon.compile_utf16([0xd83c, 0xdf0a, 0xd800], OPTIONS).errors[0].span.start.offset, 2)

    def test_public_limits_cover_header_and_prose(self):
        for prefix, end in [(':x=', ''), (':aeon={x=', '}'), ('x=', '')]:
            for depth in (256, 257):
                source = prefix + '[' * depth + '>`x`' + ']' * depth + end
                result = aeon.compile_bytes(source.encode(), OPTIONS)
                self.assertEqual([e.code for e in result.errors], [] if depth == 256 else ["NESTING_DEPTH_EXCEEDED"])
        unsafe = self.compile("x=" + "[" * 350 + "0" + "]" * 350, max_value_nesting_depth=512)
        self.assertEqual(unsafe.errors[0].code, "UNSAFE_MAX_NESTING_DEPTH")
        source = ':x=>`  🌊é`'
        raw = source.encode()
        self.assertFalse(self.compile(source, max_string_codepoints=2).errors)
        self.assertEqual(self.compile(source, max_string_codepoints=1).errors[0].code, "MAX_STRING_CODEPOINTS_EXCEEDED")
        opts = aeon.CompileOptions(target="header-prose", max_input_bytes=len(raw))
        reader = aeon.ByteReader(opts)
        reader.feed(raw)
        reader.feed(b' ')
        self.assertEqual(reader.finish().errors[0].code, "INPUT_SIZE_EXCEEDED")
        reader.feed(raw)
        self.assertFalse(reader.finish().errors)
        self.assertEqual(self.compile(':x@{a=1}=1', max_events=1).errors[0].code, "EVENT_COUNT_EXCEEDED")

    def test_input_budget_has_no_source_location(self):
        source = 'x = "é"'
        raw = source.encode()
        opts = aeon.CompileOptions(target="header-prose", max_input_bytes=6)
        reader = aeon.ByteReader(opts)
        reader.feed(raw[:6])
        reader.feed(raw[6:])
        for result in (reader.finish(), self.compile(source, max_input_bytes=6)):
            error = result.errors[0]
            self.assertEqual(result.inspection.diagnostic(error), {
                "stage": "input", "code": "INPUT_SIZE_EXCEEDED", "path": None, "span": None,
            })
            self.assertIsNone(error.to_json()["span"])
            self.assertIsNone(error.to_json()["path"])
            self.assertFalse(result.events)

    def test_construction_conversion_and_established_records(self):
        text = "\r  \tA  \r\n \t\n  \t B\r "
        expected = "A  \n\n B"
        self.assertEqual(aeon.normalize_prose(text), expected)
        self.assertTrue(aeon.is_valid_prose(expected))
        self.assertFalse(aeon.is_valid_prose(text))
        original = {"path": "$.p", "kind": "StringLiteral", "value": text}
        converted = aeon.convert_prose(original)
        self.assertEqual(converted, aeon.construct_prose(text, path="$.p"))
        self.assertEqual(original["value"], text)
        for field, partial, code in [("path", False, "AES_MISSING_PARENT"), ("header", True, "AES_MISSING_PARENT"),
                                     ("path", True, None)]:
            events = [{field: "$.x.p", "kind": "ProseLiteral", "value": expected}]
            before = deepcopy(events)
            if code:
                with self.assertRaises(aeon.AesError) as error:
                    aeon.validate_aes(events, partial=partial)
                self.assertEqual(error.exception.code, code)
            else:
                aeon.validate_aes(events, partial=partial)
            self.assertEqual(events, before)
        bad = {**converted, "value": text}
        for partial in (True, False):
            with self.assertRaises(aeon.AesError) as error:
                aeon.validate_aes([bad], partial=partial)
            self.assertEqual(error.exception.code, "AES_INVALID_VALUE")
            self.assertEqual(bad["value"], text)
        aeon.validate_aes([{"header": "$.profile", "kind": "ProseLiteral", "value": "x"}])
        self.assertFalse(aeon.validate_telex_records([converted])["valid"])

    def test_spans_annotations_and_escaped_backtick(self):
        source = '//! format:aeon\r\n//# Root\r\n:aeon={x@{p=>`a\\`//# text`}=1} //? tail'
        compiled = self.compile(source)
        annotations = aeon.inspect_annotations(compiled)
        self.assertEqual([a["raw"] for a in annotations], ["//# Root", "//? tail"])
        self.assertTrue(all(a["target"]["path"] == '$.<"aeon">' for a in annotations))
        attr = aeon.native_aes(compiled, with_spans=True)[-1]
        self.assertEqual(attr["literal_span"][0], source.index(">`"))
        self.assertEqual(aeon.native_aes(self.compile(':<a>'), with_spans=True)[0]["binding_span"], [0, 4])

    def test_cli_and_sdk_read_original_bytes(self):
        data = b':mode=|strict|\r\nx=>`  X`'
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "example.aeon"
            path.write_bytes(data)
            opts = aeon.LoadOptions(compile=aeon.CompileOptions(target="header-prose", mode="transport"))
            loaded = aeon.load_file(path, opts)
            self.assertEqual(loaded.source.encode(), data)
            self.assertEqual(loaded.document, {"x": "X"})
            args = [str(ROOT / "bin/aeon-python"), "inspect", "--target", "header-prose", "--transport", "--json", str(path)]
            output = json.loads(subprocess.check_output(args))
            self.assertEqual(output["inspection"]["claim"], "failed")
            self.assertEqual(output["events"][-1]["literal_span"], [data.index(b">`"), len(data)])
            path.write_bytes(b'x=\xff')
            invalid = subprocess.run(args, capture_output=True)
            self.assertEqual(invalid.returncode, 1)
            self.assertEqual(json.loads(invalid.stdout)["errors"][0]["code"], "INVALID_UTF8")

    def test_metadata_names_and_native_limits(self):
        for prefix, root in [(":", '$.<"aeon">'), ("", "$")]:
            for duplicate in ("a", r'"\u0061"'):
                source = prefix + 'p@{q={a=1,' + duplicate + '=>` x`}}=1'
                error = self.compile(source).errors[0]
                self.assertEqual((error.code, error.path), ("DUPLICATE_KEY", root + ".p.@.q.a"))
                self.assertEqual(source[error.span.start.offset:error.span.end.offset], duplicate)
            source = prefix + 'p@{q={a=1,b=>` x`}}=1'
            aeon.validate_aes(aeon.project_aes(self.compile(source)))
            path = root + ".p.@.q.b"
            depth = 4 if prefix else 3
            for counter, limit in (("max_path_depth", depth), ("max_path_characters", len(path))):
                self.assertFalse(self.compile(source, **{counter: limit}).errors)
                error = self.compile(source, **{counter: limit - 1}).errors[0]
                self.assertEqual(error.code, counter.upper() + "_EXCEEDED")
                self.assertIsNone(error.path)
                start = source.index("a=1")
                end = start if counter == "max_path_depth" else start + 1
                self.assertEqual((error.span.start.offset, error.span.end.offset), (start, end))

    def test_nested_metadata_at_portable_depth(self):
        for opening, closing in [("{a@{k=", "}=1}"), ("[@{k=", "}=1]")]:
            for n in (208, 256, 257):
                source = ":x=" + opening * n + ">`x`" + closing * n
                result = self.compile(source, max_events=2 * n + 1)
                if n == 257:
                    self.assertEqual(result.errors[0].code, "NESTING_DEPTH_EXCEEDED")
                    continue
                self.assertEqual(len(aeon.project_aes(result)), 2 * n + 1)
                self.assertEqual(aeon.native_aes(result, with_spans=True)[-1]["value"], "x")
                self.assertEqual(self.compile(source, max_events=1).errors[0].code, "EVENT_COUNT_EXCEEDED")

        source = ":x=" + "{a@{k@{v=" * 256 + ">`x`" + "}=1}=1}" * 256
        result = self.compile(source, max_attribute_depth=2)
        self.assertEqual(len(aeon.project_aes(result)), 769)

    def test_two_attribute_levels_per_list_item(self):
        options = aeon.CompileOptions(target="header-prose", max_attribute_depth=2, mode="transport")
        for depth in (128, 256, 257):
            tree = "[@{k@{k=" * depth + ">`x`" + "}=1}=1]" * depth
            for prefix in (":x=", "x="):
                loaded = aeon.load_text(prefix + tree, aeon.LoadOptions(
                    compile=options, finalize=aeon.FinalizeOptions(scope="full"),
                ))
                if depth == 257:
                    self.assertEqual(loaded.compile.errors[0].code, "NESTING_DEPTH_EXCEEDED")
                    continue
                self.assertTrue(loaded.ok)
                plane = "header" if prefix.startswith(":") else "payload"
                # Indexed metadata is preserved throughout the full portable
                # depth. Walk iteratively so the check has no host stack limit.
                self.assertEqual(loaded.document[plane]["x"], [1])
                owner = loaded.document[plane]["@"]["x"]
                for level in range(depth):
                    item = owner["@items"]["0"]
                    self.assertEqual(item["k"], 1)
                    nested = item["@"]["k"]
                    if level == depth - 1:
                        self.assertEqual(nested, {"k": "x"})
                    else:
                        self.assertEqual(nested["k"], [1])
                        owner = nested["@"]["k"]
                events = aeon.project_aes(loaded.compile)
                self.assertEqual(len(events), 3 * depth + 1)
                self.assertEqual(events[-1]["value"], "x")
        source = ":mode=|strict|,:x:list=" + "[@{k@{k=" * 256 + ">`x`" + "}=1}=1]" * 256
        result = aeon.compile_source(source, options)
        self.assertFalse(result.errors)
        self.assertEqual(result.inspection.claim, "failed")
        self.assertEqual(result.conformance_errors()[0].code, "UNTYPED_VALUE_IN_STRICT_MODE")

    def test_depth_diagnostics_include_all_selectors(self):
        for source, depth, path in [
            (':x=[{y=[1]}]', 2, '$.<"aeon">.x[0].y'),
            (':x@{a=[1]}=1', 0, '$.<"aeon">.x.@.a'),
            (':aeon={x@{"a.b"=(1,[1])}=1}', 1, '$.<"aeon">.x.@.["a.b"][1]'),
            ('<x(1,<y>)>', 1, '$.x[1]'),
        ]:
            error = self.compile(source, max_value_nesting_depth=depth).errors[0]
            self.assertEqual((error.code, error.path), ("NESTING_DEPTH_EXCEEDED", path))

    def test_header_references_do_not_consult_the_body(self):
        for ref in ("~n", "~>n"):
            for source, path in [
                (':x:prose=' + ref, ".x"), (':mode:symbol=' + ref, ".mode"),
                (':aeon={x@{p:prose=' + ref + '}=1}', ".x.@.p"),
                (':x@{p:list=[:prose=' + ref + ']}=1', ".x.@.p[0]"),
            ]:
                for body in ("", "\nn=1", "\nn=>`ok`"):
                    error = self.compile(source + body).errors[0]
                    self.assertEqual((error.code, error.path), ("MISSING_REFERENCE_TARGET", '$.<"aeon">' + path))
                    self.assertEqual(source[error.span.start.offset:error.span.end.offset], ref)
        self.assertFalse(self.compile('n=>`a`\nx@{p:prose=~n}=1').errors)

    def test_reference_order_retains_earlier_presence_and_family_errors(self):
        for source, code in [
            (":version=^1.0\np=~>version", "UNTYPED_VALUE_IN_STRICT_MODE"),
            ('x:prose="bad"\np:prose=~n', "DATATYPE_LITERAL_MISMATCH"),
            ("p:prose=~n\nx=1", "MISSING_REFERENCE_TARGET"),
        ]:
            self.assertEqual(self.compile(source, mode="strict").errors[0].code, code)

    def test_body_reference_legality_precedes_datatype_following(self):
        for operator in ("~", "~>"):
            for head, tail, path in [("x:prose=", "", "$.x"), ("x@{p:prose=", "}=1", "$.x.@.p")]:
                source = head + operator + "n" + tail
                for case, code in [
                    (source, "MISSING_REFERENCE_TARGET"),
                    (source + ",n=1", "FORWARD_REFERENCE"),
                    (source + ",n=>`later`", "FORWARD_REFERENCE"),
                    ("n=1," + source, "DATATYPE_LITERAL_MISMATCH"),
                    (head + operator + "x" + tail, "SELF_REFERENCE"),
                ]:
                    error = self.compile(case).errors[0]
                    self.assertEqual((error.code, error.path), (code, path))
                self.assertFalse(self.compile("n=>`earlier`," + source).errors)

    def test_recursive_generic_policy(self):
        for source in ('x:list<list<page>>=[]', '<chapter:node<page>>',
                       'x@{p:list<page>=[]}:n=1', 'x:list=[:list<page>=[]]'):
            error = self.compile(source, mode="strict").errors[0]
            self.assertEqual(error.code, "CUSTOM_DATATYPE_NOT_ALLOWED")
            self.assertEqual(source[error.span.start.offset:error.span.end.offset], "page")
            self.assertFalse(self.compile(source, mode="strict", datatype_policy="allow_custom").errors)
        result = self.compile(':mode=|strict|,x:list<page>=[]', mode="transport")
        self.assertFalse(result.errors)
        self.assertEqual(result.inspection.claim, "failed")

    def test_metadata_family_policy_and_claim(self):
        for source in (':x@{p:q=on}:n=1', 'x@{p:list=[:trimtick=yes]}:n=1'):
            self.assertFalse(self.compile(source, mode="strict", datatype_policy="allow_custom").errors)
            error = self.compile(source, mode="transport", datatype_policy="reserved_only").errors[0]
            self.assertEqual(error.code, "CUSTOM_DATATYPE_NOT_ALLOWED")
            self.assertFalse(self.compile(source, mode="custom").errors)
        self.assertFalse(self.compile(':x@{p:toggle=on}:n=1', mode="strict").errors)
        for items in ("list=[:prose=\"x\"]", "tuple=(:prose=\"x\",)", "list=[{n:prose=\"x\"}]"):
            error = self.compile(':x@{a:' + items + '}:n=1').errors[0]
            self.assertEqual(error.code, "DATATYPE_LITERAL_MISMATCH")
        for item, code in [("yes", "UNTYPED_TOGGLE_LITERAL"), (":copy=>`x`", "CUSTOM_DATATYPE_NOT_ALLOWED")]:
            source = ':mode=|strict|,:x@{a:list=[' + item + ']}:n=1'
            result = self.compile(source, mode="transport")
            self.assertFalse(result.errors)
            self.assertEqual(result.inspection.claim, "failed")
            self.assertEqual(result.conformance_errors()[0].code, code)
        self.assertFalse(self.compile(':mode=|strict|,:x@{a:list=[:prose=>`x`]}:n=1').conformance_errors())
        self.assertEqual(self.compile(':mode=|strict|,x:list=[yes]').errors[0].code, "UNTYPED_TOGGLE_LITERAL")

    def test_shebang_is_opaque_and_bare_cr_is_payload(self):
        for prefix in ("#!//#fake", "\ufeff#!`", "#!\""):
            source = prefix + "\r\n//#real\r\n:aeon={a=1}"
            records = aeon.inspect_annotations(self.compile(source, max_structured_comment_characters=4))
            self.assertEqual([record["raw"] for record in records], ["//#real"])
            start = source.encode().index(b"//#real")
            self.assertEqual(records[0]["span"], [start, start + 7])
        self.assertFalse(self.compile("#!//#fake\nx=1", max_structured_comment_characters=0).errors)
        for ending in ("", "\r\n"):
            result = self.compile("x=3 //@ a\r" + ending)
            record, = aeon.inspect_annotations(result)
            self.assertEqual((record["raw"], record["span"]), ("//@ a\r", [4, 10]))

            rejected = self.compile("x=3 //@ a\r" + ending, max_structured_comment_characters=2)
            error = rejected.inspection.diagnostic(rejected.errors[0])
            self.assertEqual((error["code"], error["path"], error["span"]),
                             ("MAX_STRUCTURED_COMMENT_CHARACTERS_EXCEEDED", None, [4, 10]))

    def test_duplicate_attribute_name_location(self):
        for source, start in ((":x@{a=1,a=2}=1", 8), (":x@{a=1,<a:node>}=1", 9)):
            result = self.compile(source)
            error = result.inspection.diagnostic(result.errors[0])
            self.assertEqual(error["code"], "DUPLICATE_KEY")
            self.assertEqual(error["path"], '$.<"aeon">.x.@.a')
            self.assertEqual(error["span"], [start, start + 1])

    def test_intrinsic_scalar_payloads(self):
        for partial in (False, True):
            for field in ("header", "path"):
                for kind, values in [
                    ("NumberLiteral", ("abc", "00", "-00.0", "001", "00e1", "1E+2", "1.00", ".1", "1_000", "0e3", "1e", "1e+2", "١")),
                    ("SymbolicLiteral", ("", "\ud800")),
                ]:
                    for value in values:
                        with self.assertRaises(aeon.AesError) as captured:
                            aeon.validate_aes([{field: "$.x", "kind": kind, "value": value}], partial=partial)
                        self.assertEqual(captured.exception.code, "AES_INVALID_VALUE")
                for value in ("3", "-0.0", "9007199254740993", "1e99999999999999999999999"):
                    aeon.validate_aes([{field: "$.x", "kind": "NumberLiteral", "value": value}], partial=partial)
                aeon.validate_aes([{field: "$.x", "kind": "SymbolicLiteral", "value": "🌊"}], partial=partial)
