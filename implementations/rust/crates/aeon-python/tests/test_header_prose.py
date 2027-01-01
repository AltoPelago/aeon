"""Public installed-wheel contract for revised source and tagged Telex 2."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import altopelago.aeon as aeon


SOURCE = ':x=>`  H`\nx=>`  hello`\nraw=`  hello`'
CANONICAL = ':aeon = {\n  x = >`H`\n}\n\nraw = "  hello"\nx = >`hello`\n'
DOCUMENT = {"header": {"x": "H"}, "payload": {"x": "hello", "raw": "  hello"}}
WIRE = b"""telex.aes=2
projection=aeon.document.v1

header=$.x
kind=ProseLiteral
value=H

path=$.x
kind=ProseLiteral
value=hello

path=$.raw
kind=StringLiteral
value=  hello
"""


class HeaderProseTests(unittest.TestCase):
    def test_node_heads_survive_scope_changes_but_are_not_cloned(self):
        source = '<foo@{k="hi"}(1)>\ncopy=~foo\nitems=[<foo@{k="hi"}(1)>]'
        for target in ("header-prose", "legacy"):
            wire = aeon.compile_to_telex(source, target=target)
            for scope in ("payload", "full"):
                with self.subTest(target=target, scope=scope):
                    direct = aeon.load_text(source, target=target, scope=scope).require_ok()
                    decoded = aeon.load_telex_text(wire, target=target, scope=scope).require_ok()
                    self.assertEqual(direct.document, decoded.document)
                    body = direct.document if scope == "payload" else direct.document["payload"]
                    self.assertEqual(body["foo"]["@"], {"k": "hi"})
                    self.assertEqual(body["items"][0], body["foo"])
                    self.assertEqual(body["copy"], {k: v for k, v in body["foo"].items() if k != "@"})

    def test_file_limits_count_raw_bytes(self):
        source = 'name="é"\r\n'
        with TemporaryDirectory() as folder:
            path = Path(folder) / "input"
            for target in ("header-prose", "legacy"):
                wire = aeon.compile_to_telex(source, target=target)
                for loader, data in ((aeon.load_file, source.encode()), (aeon.load_telex_file, wire)):
                    path.write_bytes(data)
                    loaded = loader(path, target=target, max_input_bytes=len(data)).require_ok()
                    self.assertEqual(loaded.document, {"name": "é"})
                    with self.assertRaisesRegex(ValueError, "INPUT_SIZE_EXCEEDED"):
                        loader(path, target=target, max_input_bytes=len(data) - 1)
                    path.write_bytes(b"\xff" * 128)
                    with self.assertRaisesRegex(ValueError, "INPUT_SIZE_EXCEEDED"):
                        loader(path, target=target, max_input_bytes=0)

    def test_default_and_explicit_source_agree(self):
        result = aeon.compile(SOURCE).require_ok()
        self.assertEqual(result, aeon.compile(SOURCE, target="header-prose"))
        self.assertIs(result.header_present, True)
        self.assertIs(aeon.compile("").header_present, False)
        self.assertEqual(aeon.canonicalize(""), "")
        self.assertEqual(
            [(e.path, e.source_plane, e.value_type, e.datatype) for e in result.events],
            [('$.<"aeon">.x', "header", "ProseLiteral", None),
             ("$.x", "body", "ProseLiteral", None),
             ("$.raw", "body", "StringLiteral", None)],
        )
        self.assertEqual(aeon.canonicalize(SOURCE), CANONICAL)
        self.assertEqual(aeon.canonicalize(CANONICAL, target="header-prose"), CANONICAL)
        self.assertEqual(aeon.canonicalize_with_newline_warnings(SOURCE), (CANONICAL, None))
        loaded = aeon.load_text(SOURCE, scope="full").require_ok()
        self.assertEqual(loaded.compile, result)
        self.assertEqual(loaded.document, DOCUMENT)
        self.assertEqual(loaded, aeon.load_text(SOURCE, scope="full", target="header-prose"))

    def test_header_keys_are_decoded_once(self):
        for source, key in [(':""=1', ''), (':<book>', 'book'), (':<"aeon:x">', 'aeon:x')]:
            with self.subTest(source=source):
                self.assertEqual(aeon.compile(source).require_ok().events[0].key, key)
                loaded = aeon.load_text(source, scope='full').require_ok()
                self.assertEqual(loaded.compile.events[0].key, key)
                self.assertIn(key, loaded.document['header'])

    def test_omitted_and_intrinsic_header_datatypes(self):
        for source, datatype in ((':profile="core"', "string"), (':aeon={profile="core"}', None)):
            with self.subTest(source=source):
                self.assertEqual(aeon.compile(source).require_ok().events[0].datatype, datatype)
                wire = aeon.compile_to_telex(source)
                self.assertEqual(b"datatype=string\n" in wire, datatype is not None)
                self.assertEqual(aeon.canonicalize_telex(wire).encode(), wire)

    def test_rejected_sources_cannot_produce_output(self):
        for source, code in (
            (':mode=|strict|\nx=1', "UNTYPED_VALUE_IN_STRICT_MODE"),
            (':version=^"1.0"', "INVALID_VERSION"),
            ('x:prose=`line\nnext`', "DATATYPE_LITERAL_MISMATCH"),
        ):
            with self.subTest(source=source):
                result = aeon.compile(source)
                self.assertEqual(result, aeon.compile(source, target="header-prose"))
                self.assertEqual([error.code for error in result.errors], [code])
                self.assertEqual(result.events, ())
                self.assertIsNone(result.header_present)
                self.assertIsNone(aeon.load_text(source).document)
                for emit in (aeon.compile_to_telex, aeon.canonicalize, aeon.canonicalize_with_newline_warnings):
                    with self.assertRaises(aeon.CompileError) as raised:
                        emit(source)
                    self.assertEqual(raised.exception.diagnostics[0].code, code)
        self.assertIn("x:prose", aeon.canonicalize('x:prose=`line\nnext`', target="legacy"))

    def test_tagged_telex_and_source_agree(self):
        self.assertEqual(aeon.compile_to_telex(SOURCE), WIRE)
        self.assertEqual(aeon.compile_to_telex(SOURCE, target="header-prose"), WIRE)
        self.assertEqual(aeon.canonicalize_telex(WIRE).encode(), WIRE)
        for scope, expected in [("full", DOCUMENT), *DOCUMENT.items()]:
            loaded = aeon.load_telex_text(WIRE, scope=scope).require_ok()
            self.assertEqual(loaded, aeon.load_telex_text(WIRE, scope=scope, target="header-prose"))
            self.assertEqual(loaded.document, expected)
            self.assertEqual(loaded.document, aeon.load_text(SOURCE, scope=scope).require_ok().document)
        bad = WIRE.replace(b"value=hello", b"value=  hello")
        self.assertEqual(aeon.load_telex_text(bad).error_kind, "telex_validation")
        with self.assertRaises(aeon.TelexError):
            aeon.canonicalize_telex(bad)

    def test_schema_checks_both_planes(self):
        source = ':x=>`  H`\nx:string="hello"'
        wire = aeon.compile_to_telex(source)
        header = '$.<"aeon">.x'
        for kind in ("ProseLiteral", "StringLiteral"):
            schema = json.dumps({
                "schema_id": "native.header", "schema_version": "1",
                "rules": [
                    {"path": header, "constraints": {"required": True, "kind": kind}},
                    {"path": "$.x", "constraints": {"kind": "StringLiteral", "datatype": "string"}},
                ],
            })
            for result in (aeon.load_text(source, schema=schema), aeon.load_telex_text(wire, schema=schema)):
                self.assertEqual(result.ok, kind == "ProseLiteral")
                self.assertEqual([(e["code"], e["path"]) for e in result.validation_errors],
                                 [] if kind == "ProseLiteral" else [("kind_mismatch", header)])

    def test_schema_keeps_container_arity_and_node_attributes(self):
        for source, relative, constraints, code in [
            (':foo@{tags=[1]}=2', 'foo.@.tags[0]', {"kind": "NumberLiteral"}, None),
            (':foo@{tags=[1]}=2', 'foo.@.tags[0]', {"kind": "StringLiteral"}, 'kind_mismatch'),
            (':foo@{tags={k=1}}=2', 'foo.@.tags.k', {"kind": "StringLiteral"}, 'kind_mismatch'),
            (':foo@{tags=[1]}=2', 'foo', {"attributes": {"tags": {"max_children": 0}}}, 'container_cardinality_mismatch'),
            (':foo@{tags=[]}=2', 'foo', {"attributes": {"tags": {"max_children": 0}}}, None),
            (':foo={a=1}', 'foo', {"max_children": 0}, 'container_cardinality_mismatch'),
            (':aeon={<foo(1)>}', 'foo', {"max_children": 0}, 'container_cardinality_mismatch'),
            (':foo@{tags=[1]}=1', 'foo.@.tags', {"max_children": 0}, 'container_cardinality_mismatch'),
            (':aeon={<foo@{k=>` hi`}(1)>}', 'foo', {"closed_attributes": True}, 'unexpected_attribute_entry'),
            (':aeon={<foo@{k=>` hi`}(1)>}', 'foo.@.k', {"kind": "ProseLiteral"}, None),
        ]:
            schema = json.dumps({
                "schema_id": "native.header", "schema_version": "1",
                "rules": [{"path": '$.<"aeon">.' + relative, "constraints": {"required": True, **constraints}}],
            })
            wire = aeon.compile_to_telex(source)
            for result in (aeon.load_text(source, schema=schema), aeon.load_telex_text(wire, schema=schema)):
                self.assertEqual([e["code"] for e in result.validation_errors], [code] if code else [], source)
                self.assertEqual(result.ok, code is None, source)

    def test_closed_attributes_treat_quoted_separators_as_data(self):
        schema = json.dumps({
            "schema_id": "native.header", "schema_version": "1",
            "rules": [{"path": '$.<"aeon">.foo', "constraints": {"closed_attributes": True}}],
        })
        for key in ('a.b', 'a.@.b', 'a".@.b', 'a\\.@.b'):
            source = ':foo@{' + json.dumps(key) + '=1}=2'
            wire = aeon.compile_to_telex(source)
            for result in (aeon.load_text(source, schema=schema), aeon.load_telex_text(wire, schema=schema)):
                self.assertFalse(result.ok, source)
                self.assertEqual([e["code"] for e in result.validation_errors], ["unexpected_attribute_entry"])

    def test_files_preserve_newlines_and_explicit_edition(self):
        with TemporaryDirectory() as directory:
            path = Path(directory, "test.aeon")
            path.write_bytes(b'x=`a\r\nb`\ny=>`  a\r\n  b`')
            loaded = aeon.load_file(path).require_ok()
            self.assertEqual(loaded.source.encode(), path.read_bytes())
            self.assertEqual(loaded.document, {"x": "a\r\nb", "y": "a\nb"})
            path.write_bytes(b'x=`a\r\nb`')
            self.assertEqual(aeon.load_file(path, target="legacy").source, 'x=`a\nb`')
            path.write_bytes(WIRE)
            self.assertEqual(aeon.load_telex_file(path, scope="full").require_ok().document, DOCUMENT)
            self.assertFalse(aeon.load_telex_file(path, target="legacy").ok)
            path.write_bytes(b'aeon:header={mode:string="strict"}')
            self.assertEqual(aeon.load_file(path, scope="header", target="legacy").document, {"mode": "strict"})
            self.assertFalse(aeon.load_file(path).compile.header_present)
            self.assertEqual(aeon.load_file(path).document, {"aeon": {"mode": "strict"}})
            path.write_bytes(aeon.compile_to_telex("n=1", target="legacy"))
            self.assertEqual(aeon.load_telex_file(path, target="legacy").require_ok().document, {"n": 1})
            self.assertFalse(aeon.load_telex_file(path).ok)

    def test_wrong_edition_never_retried(self):
        legacy = aeon.compile_to_telex("n=1", target="legacy")
        self.assertTrue(legacy.startswith(b"telex.aes=1\n"))
        self.assertEqual(aeon.canonicalize_telex(legacy, target="legacy").encode(), legacy)
        for wire, target in ((WIRE, "legacy"), (legacy, "header-prose")):
            self.assertEqual(aeon.load_telex_text(wire, target=target).error_kind, "telex_syntax")
            with self.assertRaises(aeon.TelexError):
                aeon.canonicalize_telex(wire, target=target)
        for call in (aeon.compile, aeon.compile_to_telex, aeon.canonicalize, aeon.load_text,
                     aeon.load_telex_text, aeon.canonicalize_telex):
            with self.assertRaises(ValueError):
                call("", target="auto")
        with self.assertRaises(aeon.CompileError):
            aeon.canonicalize("n=1", ordering="lexical-v1")
