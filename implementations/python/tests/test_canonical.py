from __future__ import annotations

from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from aeon.canonical import CanonicalizeOptions, canonicalize
from aeon.core import CompileOptions, compile_source
from aeon.lexer import tokenize


class CanonicalTests(unittest.TestCase):
    def test_lexical_ordering_retains_historical_literal_word_header_bytes(self) -> None:
        options = CanonicalizeOptions(target="legacy", ordering="lexical-v1")
        source = 'aeon:yes = "value"'
        historical = canonicalize(source, options)
        self.assertEqual([], historical.errors)
        self.assertEqual(
            'aeon:header = {\n'
            '  encoding = "utf-8"\n'
            '  mode = "transport"\n'
            '  profile = "core"\n'
            '  version = "1.0"\n'
            '}\n'
            'aeon:yes = "value"',
            historical.text,
        )
        self.assertEqual(historical, canonicalize(historical.text, options))
        reordered = canonicalize('z = 1\n' + source, options)
        self.assertEqual([], reordered.errors)
        self.assertEqual(historical.text + '\nz = 1', reordered.text)
        self.assertEqual(reordered, canonicalize(reordered.text, options))

        current = canonicalize(source, CanonicalizeOptions(target="legacy"))
        self.assertEqual([], current.errors)
        self.assertEqual('aeon:header = {\n  yes = "value"\n}\n', current.text)

    def test_value_nesting_limit_is_shared_by_authored_and_canonical_headers(self) -> None:
        for source, limit in (
            ("x = 0", 0),
            ('aeon:mode = "transport"\nx = 0', 0),
            ("aeon:meta = [1]\nx = [2]", 1),
        ):
            with self.subTest(source=source, limit=limit):
                options = CanonicalizeOptions(target="legacy", max_value_nesting_depth=limit)
                result = canonicalize(source, options)
                self.assertEqual([], result.errors)
                self.assertEqual(result, canonicalize(result.text, options))

        options = CanonicalizeOptions(target="legacy", max_value_nesting_depth=0)
        for source in ("x = [1]", "aeon:meta = [1]", "aeon:header = { meta = [1] }"):
            with self.subTest(source=source):
                result = canonicalize(source, options)
                self.assertEqual("", result.text)
                self.assertEqual(["NESTING_DEPTH_EXCEEDED"], [error.code for error in result.errors])

    def test_value_nesting_limit_reports_python_stack_exhaustion(self) -> None:
        depth = 400
        options = CanonicalizeOptions(target="legacy", max_value_nesting_depth=depth)
        self.assertEqual([], canonicalize("x = 0", options).errors)
        source = "x = " + "[" * depth + "0" + "]" * depth
        result = canonicalize(source, options)
        self.assertEqual("", result.text)
        self.assertEqual(["UNSAFE_MAX_NESTING_DEPTH"], [error.code for error in result.errors])

    def test_canonical_preserves_structural_identity_in_head_position(self) -> None:
        result = canonicalize('items = [\\B2\\@{source = "user"}:string = "green"]\nage\\A1\\:int32 = 42')
        self.assertEqual([], result.errors)
        self.assertIn('age\\A1\\:int32 = 42', result.text)
        self.assertIn('\\B2\\@{source = "user"}:string = "green"', result.text)

    def test_canonical_preserves_attribute_entry_and_node_head_identity(self) -> None:
        result = canonicalize('<tag\\HEAD\\@{source\\META\\:string = "user"}>')
        self.assertEqual([], result.errors)
        self.assertIn('source\\META\\:string = "user"', result.text)
        self.assertIn('<tag\\HEAD\\@', result.text)

    def test_canonicalizes_quoted_reference_paths(self) -> None:
        result = canonicalize('"a.b"@{"x.y" = {"z w" = 1}} = 2\nb = ~["a.b"].@.["x.y"].["z w"]')
        self.assertEqual([], result.errors)
        self.assertIn('"a.b"@{"x.y" = { "z w" = 1 }} = 2', result.text)
        self.assertIn('b = ~["a.b"].@.["x.y"].["z w"]', result.text)

    def test_preserves_quoted_multiline_strings(self) -> None:
        result = canonicalize('text = "Line\\nBreak"')
        self.assertEqual([], result.errors)
        self.assertIn('text = "Line\\nBreak"', result.text)

    def test_escapes_controls_without_changing_string_literal_family(self) -> None:
        result = canonicalize('value = "line1\\ntick:\\` slash:\\\\ tab:\\t backspace:\\b"')
        self.assertEqual([], result.errors)
        self.assertIn(
            'value = "line1\\ntick:` slash:\\\\ tab:\\t backspace:\\u0008"',
            result.text,
        )
        repeated = canonicalize(result.text)
        self.assertEqual([], repeated.errors)
        self.assertEqual(result.text, repeated.text)

    def test_preserves_strict_string_and_prose_literal_families(self) -> None:
        source = (
            'aeon:mode = "strict"\n'
            'description:prose = >`approved`\n'
            'message:string = "first\\nsecond"\n'
            'notes:list<trimtick> = [>`one`, >`two`]'
        )
        result = canonicalize(source, CanonicalizeOptions(target="legacy"))
        self.assertEqual([], result.errors)
        self.assertIn('description:prose = >`approved`', result.text)
        self.assertIn('message:string = "first\\nsecond"', result.text)
        self.assertIn('notes:list<trimtick> = [>`one`, >`two`]', result.text)
        self.assertEqual([], compile_source(result.text, CompileOptions(target="legacy")).errors)
        repeated = canonicalize(result.text, CanonicalizeOptions(target="legacy"))
        self.assertEqual([], repeated.errors)
        self.assertEqual(result.text, repeated.text)

    def test_compact_multiline_trimticks_preserve_payload_indentation(self) -> None:
        source = 'a@{note:trimtick = >`\n\t first\n\t  second\n`}:number = 1'
        result = canonicalize(source, CanonicalizeOptions(target="legacy"))
        self.assertEqual([], result.errors)
        self.assertIn('note:trimtick = >`\\t first\\n\\t  second`', result.text)
        repeated = canonicalize(result.text, CanonicalizeOptions(target="legacy"))
        self.assertEqual([], repeated.errors)
        self.assertEqual(result.text, repeated.text)

    def test_compact_trimticks_preserve_semantic_leading_blank_lines(self) -> None:
        sources = [
            'value:trimtick = >`\n\n\t alpha\n\tbeta\n`',
            'value:trimtick = >`\n\n\n\t alpha\n\tbeta\n`',
            'value@{note:trimtick = >`\n\n  alpha\n  beta\n`}:number = 1',
        ]
        for source in sources:
            with self.subTest(source=source):
                result = canonicalize(source, CanonicalizeOptions(target="legacy"))
                self.assertEqual([], result.errors)
                repeated = canonicalize(result.text, CanonicalizeOptions(target="legacy"))
                self.assertEqual([], repeated.errors)
                self.assertEqual(result.text, repeated.text)

    def test_ordinary_multiline_backticks_do_not_canonicalize_as_trimticks(self) -> None:
        result = canonicalize('value = `\nhello\n`')
        self.assertEqual([], result.errors)
        self.assertIn('value = "\\nhello\\n"', result.text)
        self.assertNotIn('value = >`', result.text)
        repeated = canonicalize(result.text)
        self.assertEqual([], repeated.errors)
        self.assertEqual(result.text, repeated.text)

    def test_block_trimticks_use_canonical_space_indentation(self) -> None:
        result = canonicalize('c=>`\n  hello\n world\n hello\n`')
        self.assertEqual([], result.errors)
        self.assertIn('c = >`\n   hello\n  world\n  hello\n`', result.text)
        self.assertNotIn('\\t', result.text)
        repeated = canonicalize(result.text)
        self.assertEqual([], repeated.errors)
        self.assertEqual(result.text, repeated.text)

    def test_canonicalizes_hex_and_tuple_layout_like_typescript(self) -> None:
        source = 'hexes = [#FF00AA, #00FF00]\ntuples = [\n  (\n    1,\n    2\n  )\n]'
        result = canonicalize(source)
        self.assertEqual([], result.errors)
        self.assertIn('hexes = [#ff00aa, #00ff00]', result.text)
        self.assertIn('    1,', result.text)
        self.assertIn('    2', result.text)

    def test_canonicalizes_multiline_nodes_with_compact_simple_children(self) -> None:
        source = '<x(\n  #FF0000,\n  <y@{kind:string = "swatch"}(#00FF00, "ok")>\n)>'
        result = canonicalize(source)
        self.assertEqual([], result.errors)
        self.assertIn('  #ff0000,', result.text)
        self.assertIn('  <y@{kind:string = "swatch"}(#00ff00, "ok")>', result.text)

    def test_canonicalizes_anonymous_typed_node_children(self) -> None:
        result = canonicalize('aeon:mode = "strict"\n<page:node(:string = "hello", <tag>, :int32 = 3)>', CanonicalizeOptions(target="legacy"))
        self.assertEqual([], result.errors)
        self.assertIn(':string = "hello",', result.text)
        self.assertIn(":int32 = 3", result.text)

    def test_canonicalizes_flexible_structured_header_as_header(self) -> None:
        result = canonicalize(
            'aeon\n:\nheader /# #/= /# #/{\n'
            '  mode:\nstring = "strict"\n'
            '  encoding:string = "utf-8"\n'
            '}', CanonicalizeOptions(target="legacy")
        )
        self.assertEqual([], result.errors)
        self.assertIn('aeon:header = {', result.text)
        self.assertIn('  encoding:string = "utf-8"', result.text)
        self.assertIn('  mode:string = "strict"', result.text)
        self.assertNotIn('"aeon":object', result.text)

    def test_canonicalizes_infinity_literals(self) -> None:
        result = canonicalize('top:infinity = Infinity\nbottom:infinity = -Infinity')
        self.assertEqual([], result.errors)
        self.assertIn('top:infinity = Infinity', result.text)
        self.assertIn('bottom:infinity = -Infinity', result.text)

    def test_canonicalizes_nan_literals(self) -> None:
        result = canonicalize('top:nan = NaN\nbottom:nan = -NaN')
        self.assertEqual([], result.errors)
        self.assertIn('top:nan = NaN', result.text)
        self.assertIn('bottom:nan = -NaN', result.text)

    def test_canonicalizes_null_literals(self) -> None:
        result = canonicalize("top:null = !none\nbottom:null = !'postponed'")
        self.assertEqual([], result.errors)
        self.assertIn('top:null = !none', result.text)
        self.assertIn('bottom:null = !"postponed"', result.text)

    def test_canonicalizes_symbol_literals_with_pipe_escapes(self) -> None:
        result = canonicalize(r'stage:symbol = |say "yes" and \|wait\||')
        self.assertEqual([], result.errors)
        self.assertIn(r'stage:symbol = |say "yes" and \|wait\||', result.text)
        repeated = canonicalize(result.text)
        self.assertEqual([], repeated.errors)
        self.assertEqual(result.text, repeated.text)

    def test_preserves_padded_base64url_encoding_literals(self) -> None:
        result = canonicalize('payload:base64 = &YWJjLQ==')
        self.assertEqual([], result.errors)
        self.assertIn('payload:base64 = &YWJjLQ==', result.text)

    def test_canonicalizes_radix_datatype_brackets(self) -> None:
        result = canonicalize(':mode = |strict|\nr:radix[2] = %0101')
        self.assertEqual([], result.errors)
        self.assertIn('r:radix[2] = %0101', result.text)

    def test_canonicalizes_number_families_without_collapsing_radix_representation(self) -> None:
        result = canonicalize(
            'plain:number = +10\n'
            'fraction:number = 10.00\n'
            'half:number = +.5\n'
            'scientific:number = 1.0E+03\n'
            'zeroInt:number = +0\n'
            'zeroDec:number = -.0\n'
            'zeroExp:number = -0.0E-0\n'
            'zeroExpPositive:number = 0e+01\n'
            'zeroExpNegative:number = 0e-01\n'
            'negativeZeroExpPositive:number = -0e+01\n'
            'negativeZeroExpNegative:number = -0e-01\n'
            'mask:radix[10] = %10.00\n'
            'width:radix[10] = %0010.00'
        )
        self.assertEqual([], result.errors)
        self.assertIn('plain:number = 10', result.text)
        self.assertIn('fraction:number = 10.0', result.text)
        self.assertIn('half:number = 0.5', result.text)
        self.assertIn('scientific:number = 1e3', result.text)
        self.assertIn('zeroInt:number = 0', result.text)
        self.assertIn('zeroDec:number = -0.0', result.text)
        self.assertIn('zeroExp:number = -0e0', result.text)
        self.assertIn('zeroExpPositive:number = 0e0', result.text)
        self.assertIn('zeroExpNegative:number = 0e0', result.text)
        self.assertIn('negativeZeroExpPositive:number = -0e0', result.text)
        self.assertIn('negativeZeroExpNegative:number = -0e0', result.text)
        self.assertIn('mask:radix[10] = %10.00', result.text)
        self.assertIn('width:radix[10] = %0010.00', result.text)

    def test_canonicalizes_numeric_separator_specs(self) -> None:
        result = canonicalize(':mode = |custom|\ns:sep[2] = ^o2o2o')
        self.assertEqual([], result.errors)
        self.assertIn('s:sep[2] = ^o2o2o', result.text)

    def test_canonicalizes_separator_payloads_without_trimming_raw_segments(self) -> None:
        result = canonicalize(':mode = |custom|\nparts:sep["|"] = ^"hello world"|tail')
        self.assertEqual([], result.errors)
        self.assertIn('parts:sep["|"] = ^"hello world"|tail', result.text)

    def test_canonicalizes_multiline_generic_and_separator_boundaries(self) -> None:
        result = canonicalize(
            ':mode = |strict|\n'
            'size\n'
            ':\n'
            'sep\n'
            '[\n'
            '"x"\n'
            ']\n'
            '= ^300x250\n'
            'items\n'
            ':\n'
            'list\n'
            '<\n'
            'n\n'
            '>\n'
            '=\n'
            '[\n'
            '2\n'
            ',\n'
            '3\n'
            ']\n'
        )
        self.assertEqual([], result.errors)
        self.assertIn('size:sep["x"] = ^300x250', result.text)
        self.assertIn('items:list<n> = [2, 3]', result.text)

    def test_scenarios_fixture_parses_in_python(self) -> None:
        fixture = ROOT.parents[1] / "stress-tests" / "full" / "scenarios-tagged-nodes.aeon"
        source = fixture.read_text(encoding="utf-8")
        result = compile_source(source, CompileOptions(target="legacy"))
        self.assertEqual([], result.errors)

    def test_canonicalize_does_not_emit_shebang_or_host_directive(self) -> None:
        result = canonicalize("#!/usr/bin/env aeon\n//! format:aeon.test.v1\nvalue:number = 1")
        self.assertEqual([], result.errors)
        self.assertNotIn("#!/usr/bin/env aeon", result.text)
        self.assertNotIn("//! format:aeon.test.v1", result.text)
        self.assertIn("value:number = 1", result.text)

    def test_canonicalize_accepts_leading_bom(self) -> None:
        result = canonicalize("\ufeff#!/usr/bin/env aeon\n//! format:aeon.test.v1\nvalue:number = 1")
        self.assertEqual([], result.errors)
        self.assertNotIn("\ufeff", result.text)
        self.assertIn("value:number = 1", result.text)


class LexerAndParserParityTests(unittest.TestCase):
    def test_leading_shebang_is_ignored_as_first_line_comment(self) -> None:
        tokens = tokenize('#!/usr/bin/env aeon\nvalue = 1').tokens
        self.assertEqual(
            ["NEWLINE", "IDENT", "EQUALS", "NUMBER", "EOF"],
            [token.kind for token in tokens],
        )

    def test_root_qualified_paths_are_not_lexed_as_encoding(self) -> None:
        tokens = tokenize('v = ~$.a').tokens
        self.assertEqual(
            ["IDENT", "EQUALS", "TILDE", "DOLLAR", "DOT", "IDENT", "EOF"],
            [token.kind for token in tokens],
        )

    def test_hex_literal_accepts_underscores(self) -> None:
        tokens = tokenize('#00_00_00').tokens
        self.assertEqual("HEX", tokens[0].kind)
        self.assertEqual("#00_00_00", tokens[0].value)

    def test_number_accepts_underscores_in_exponent(self) -> None:
        result = tokenize('1e1_0')
        self.assertEqual([], result.errors)
        self.assertEqual("NUMBER", result.tokens[0].kind)
        self.assertEqual("1e1_0", result.tokens[0].value)

    def test_number_rejects_signed_leading_zero_decimal(self) -> None:
        result = tokenize('+00.5')
        self.assertEqual(["INVALID_NUMBER"], [error.code for error in result.errors])


if __name__ == "__main__":
    unittest.main()
