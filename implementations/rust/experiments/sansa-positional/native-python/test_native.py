"""Import the actual cargo-built extension and exercise its standalone API."""
from importlib.machinery import ExtensionFileLoader
from importlib.util import module_from_spec, spec_from_file_location
import os
import sys
import unittest


def load_native(path):
    name = "_aeon_sansa_positional"
    loader = ExtensionFileLoader(name, os.fspath(path))
    spec = spec_from_file_location(name, path, loader=loader)
    module = module_from_spec(spec)
    loader.exec_module(module)
    return module


native = load_native(os.environ["AEON_POSITIONAL_EXTENSION"])

SOURCE = '''
aeon:title = "header"
catalog = [
    <category(<product("a")>, <note("skip")>, <product("b")>)>,
    <category(<product("c")>, <product("d")>)>,
    <category(<note("missing rank")>)>,
]
group = { "" = 5, message:string = "value" }
tagged = { <""> }
'''
CATALOG = '$.catalog.*&tag("category").*&tag("product")'


class NativePositionalTests(unittest.TestCase):
    def setUp(self):
        self.document = native.Document(SOURCE)

    def bindings(self, address, **options):
        result = self.document.resolve(address, **options)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["diagnostics"], [])
        return result["bindings"]

    def error(self, result, code, **fields):
        self.assertFalse(result["ok"], result)
        if "bindings" in result:
            self.assertEqual(result["bindings"], [])
        issue, = result["errors"]
        self.assertEqual(issue["code"], code, issue)
        for key, value in fields.items():
            self.assertEqual(issue[key], value, issue)

    def test_canonical_text_and_prepared_results_share_document_identity(self):
        for rank, canonical_rank, ranks, paths in (
            ("&fromLast(1)", "&last", [("last", 1)], ["$.catalog[0][2]", "$.catalog[1][1]"]),
            ("&fromFirst(2)", "&fromFirst(2)", [("first", 2)], ["$.catalog[0][2]", "$.catalog[1][1]"]),
            ("&fromLast(2)", "&fromLast(2)", [("last", 2)], ["$.catalog[0][0]", "$.catalog[1][0]"]),
            ("&fromFirst(1000000)", "&fromFirst(1000000)", [("first", 1000000)], []),
        ):
            with self.subTest(rank=rank):
                source = CATALOG + rank
                parsed = native.parse_positional_address(source)
                self.assertTrue(parsed["ok"], parsed)
                self.assertEqual(parsed["warnings"], [])
                prepared = parsed["address"]
                self.assertEqual(prepared.canonical, CATALOG + canonical_rank)
                self.assertFalse(prepared.is_exact)
                self.assertEqual(prepared.ranks, ranks)
                direct = self.bindings(source)
                self.assertEqual([binding.address for binding in direct], paths)
                self.assertEqual(self.bindings(prepared), direct)
                self.assertEqual([self.bindings(path)[0] for path in paths], direct)
                self.assertTrue(all(binding.node_tag == "product" for binding in direct))

    def test_prepared_addresses_are_shareable_and_unforgeable(self):
        exact = native.parse_positional_address("$.catalog[0]")["address"]
        self.assertTrue(exact.is_exact)
        self.assertEqual(exact.ranks, [])
        document = native.Document(SOURCE)
        other, = document.resolve(exact)["bindings"]
        original, = self.bindings(exact)
        self.assertEqual(original.address, other.address)
        self.assertNotEqual(original, other)
        with self.assertRaises(AttributeError):
            exact.canonical = "$&first"
        with self.assertRaises(TypeError):
            native.PreparedAddress()
        with self.assertRaises(TypeError):
            native.Binding()

        class Lookalike:
            @property
            def canonical(self):
                raise AssertionError("read a non-native AST")

        calls = []
        self.error(
            self.document.resolve(Lookalike(), should_cancel=lambda: calls.append(1)),
            "SANSA_RESOLVE_INVALID_ADDRESS",
            phase="parse",
        )
        self.assertEqual(calls, [])

    def test_foreign_context_and_plane_are_guarded(self):
        header = native.Document(SOURCE, scope="header")
        self.assertEqual([b.address for b in header.resolve("$.*&first")["bindings"]], ['$.["aeon:title"]'])
        for root in (native.Document(SOURCE).root, header.root):
            self.error(
                self.document.resolve("?&first", contextual_root=root),
                "SANSA_RESOLVE_UNSUPPORTED_CONTEXTUAL_ROOT",
            )
        category, = self.bindings("$.catalog[0]")
        self.assertEqual(self.bindings('?&tag("category")&first', contextual_root=category), [category])
        self.assertEqual(self.bindings('?&key("category")&first', contextual_root=category), [])
        product, = self.bindings('?.*&tag("product")&last', contextual_root=category)
        self.assertEqual((product.address, product.index, product.representation_kind),
                         ("$.catalog[0][2]", 2, "NodeLiteral"))
        with self.assertRaises(ValueError):
            native.Document(SOURCE, scope="full")
        with self.assertRaises(ValueError):
            native.Document("bad =")

    def test_rejected_scope_skips_utf8_conversion(self):
        for width in (8_192, 32_768):
            scope = "é" * width
            before = sys.getsizeof(scope)
            with self.assertRaisesRegex(ValueError, "payload.*header"):
                native.Document("item = 1", scope=scope)
            self.assertEqual(sys.getsizeof(scope), before)
        self.assertEqual(native.Document("item = 1", scope=None).root.address, "$")
        with self.assertRaises(TypeError):
            native.Document("item = 1", scope=1)

    def test_properties_and_rank_free_paths(self):
        empty_tag, = self.bindings('$.tagged.*&tag("")&first')
        empty_key, = self.bindings('$.group.*&key("")&first')
        self.assertEqual((empty_tag.address, empty_tag.node_tag), ('$.tagged.[""]', ""))
        self.assertEqual((empty_key.address, empty_key.name), ('$.group.[""]', ""))
        message, = self.bindings('$.group.*#string%stringLiteral&first')
        self.assertEqual(message.address, "$.group.message")
        self.assertEqual(self.bindings("$.group.message", limits={"maxPositionGroups": 0}), [message])
        deep = "$:" + "T<" * 1100 + "T" + ">" * 1100
        self.assertEqual(self.bindings(deep), [self.document.root])

    def test_parse_bounds_and_ordinary_portability_warning(self):
        for source, code in (
            ("$&fromFirst(0)", "SANSA_POSITION_INVALID_RANK"),
            ("$&fromLast( 1)", "SANSA_POSITION_INVALID_RANK"),
            ("$&fromLast(1000001)", "SANSA_POSITION_RANK_LIMIT_EXCEEDED"),
            ("$.**&first", "SANSA_POSITION_INVALID_COMBINATION"),
            ("$&first#Text", "SANSA_POSITION_INVALID_COMBINATION"),
        ):
            self.error(native.parse_positional_address(source), code)
            self.error(self.document.resolve(source), code, phase="parse")
        self.error(native.parse_positional_address("$&fromFirst(10)", max_position_index=8),
                   "SANSA_POSITION_RANK_LIMIT_EXCEEDED")
        prepared = native.parse_positional_address("$&fromFirst(9)", max_position_index=8)["address"]
        self.assertEqual(self.bindings(prepared), [])
        parser = native.parse_positional_address("$[1000000]", max_position_index=1_000_000)
        self.assertTrue(parser["ok"], parser)
        self.assertEqual(len(parser["warnings"]), 1)
        self.assertEqual(self.bindings(parser["address"]), [])
        with self.assertRaises(ValueError):
            native.parse_positional_address("$&first", max_position_index=True)
        self.error(native.parse_positional_address("$." + "a" * 131_071),
                   "SANSA_PROPERTY_LIMIT_EXCEEDED", limitKind="addressCodeUnits", limit=131_072)
        self.error(native.parse_positional_address('$&key("' + "🦀" * 65_536 + '")&first'),
                   "SANSA_PROPERTY_LIMIT_EXCEEDED", limitKind="addressCodeUnits", limit=131_072)
        self.error(native.parse_positional_address('$&key("\ud800")'), "SANSA_RESOLVE_INVALID_ADDRESS")

    def test_limit_validation_precedes_cancellation(self):
        class IntegerLike:
            def __index__(self):
                raise AssertionError("must not coerce integers")

        calls = []
        for value in (True, -1, 1.0, IntegerLike(), 1_000_001, 2 ** 128):
            self.error(self.document.resolve("$.*&first", limits={"maxPositionCandidates": value},
                                             should_cancel=lambda: calls.append("cancel")),
                       "SANSA_RESOLVE_INVALID_POSITION_LIMIT", budget="maxPositionCandidates")
        self.error(self.document.resolve("$&fromLast(0)", limits={"maxPositionGroups": -1},
                                         should_cancel=lambda: calls.append("cancel")),
                   "SANSA_POSITION_INVALID_RANK")
        self.error(self.document.resolve("$&first", should_cancel=False),
                   "SANSA_RESOLVE_INVALID_POSITION_CANCELLATION")
        self.assertEqual(calls, [])
        self.error(self.document.resolve("$&first", should_cancel=lambda: calls.append("cancel") or True),
                   "SANSA_RESOLVE_POSITION_CANCELLED")
        self.assertEqual(calls, ["cancel"])

    def test_limits_do_not_dispatch_to_caller_key_equality(self):
        calls = []

        class Key:
            def __hash__(self):
                return hash("maxPositionCandidates")

            def __eq__(self, other):
                calls.append(other)
                return True

        for limits in ({Key(): 1}, {"é" * 128_000: 1}, {"\ud800": 1}):
            with self.assertRaises(TypeError):
                self.document.resolve("$&first", limits=limits,
                                      should_cancel=lambda: calls.append("cancel"))
        self.assertEqual(calls, [])

    def test_each_allowance_is_reported_with_its_own_budget(self):
        source = '$.catalog.*&tag("category")&first'
        for field, limit, code, stage in (
            ("maxPositionCandidates", 0, "POSITION_CANDIDATE", 0),
            ("maxPositionGroups", 1, "POSITION_GROUP", 0),
            ("maxPositionBufferedBindings", 1, "POSITION_BUFFER", 0),
            ("maxBindings", 0, "BINDING", 0),
            ("maxPropertyInspections", 0, "PROPERTY", 2),
        ):
            with self.subTest(field=field):
                self.error(self.document.resolve(source, limits={field: limit}),
                           "SANSA_RESOLVE_" + code + "_LIMIT_EXCEEDED",
                           limit=limit, observed=limit + 1, selectorIndex=stage)

    def test_callback_exceptions_and_truth_values_are_explicit(self):
        failure = RuntimeError("stop from Python")
        class NonBoolean:
            def __bool__(self):
                raise AssertionError("must not coerce truthiness")

        def fail():
            raise failure

        with self.assertRaises(RuntimeError) as caught:
            self.document.resolve("$&first", should_cancel=fail)
        self.assertIs(caught.exception, failure)
        with self.assertRaises(TypeError):
            self.document.resolve("$&first", should_cancel=NonBoolean)
        calls = []
        def cancel_during_run():
            calls.append(1)
            return len(calls) == 20
        result = self.document.resolve(CATALOG + "&last", should_cancel=cancel_during_run)
        self.error(result, "SANSA_RESOLVE_POSITION_CANCELLED")
        self.assertIn("selectorIndex", result["errors"][0])
        self.assertEqual(len(calls), 20)
        self.assertEqual(len(self.bindings(CATALOG + "&last")), 2)


if __name__ == "__main__":
    unittest.main()
