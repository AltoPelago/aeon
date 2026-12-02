"""Standalone positional Resolve preparation, traversal and denial boundaries."""
from asyncio import CancelledError
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from aeon.core import compile_source
from aeon.portable import adapt_python_assignment_events_to_portable_aes
from aeon.sansa import parse_address, render_address, resolve_address, resolve_consumer_address
from aeon import sansa_document
from aeon.sansa_positional.document import namespace_from_assignment_events, namespace_from_portable_records
from aeon.sansa_positional import parse_positional_address, render_positional_address, resolve_positional_address


class PositionalTests(unittest.TestCase):
    def failure(self, result, code, **details):
        self.assertFalse(result["ok"], result)
        if "bindings" in result:
            self.assertEqual(result["bindings"], [])
        issue = result["errors"][0]
        self.assertEqual(issue["code"], code, result)
        for key, value in details.items():
            self.assertEqual(issue[key], value, result)

    def test_rank_syntax_and_data_only_ast(self):
        address = parse_positional_address('$.catalog.*&tag("product")&fromLast(1)')["address"]
        self.assertEqual(address["type"], "SansaPositionalAddress")
        self.assertFalse(address["isExact"])
        canonical = '$.catalog.*&tag("product")&last'
        self.assertEqual(address["canonical"], canonical)
        address.update(canonical="$", isExact=True)
        self.assertEqual(render_positional_address(address), canonical)
        self.assertTrue(parse_positional_address("$&fromFirst(9)", {"maxPositionIndex": 8})["ok"])
        self.assertTrue(parse_positional_address("$&fromLast(1000000)")["ok"])
        for source in ("$&fromFirst(0)", "$&fromFirst(+1)", "$&fromLast(01)", "$&fromLast(1 )"):
            self.failure(parse_positional_address(source), "SANSA_POSITION_INVALID_RANK")
        for source in ("$&fromFirst(10)", "$&fromLast(" + "9" * 5000 + ")"):
            self.failure(parse_positional_address(source, {"maxPositionIndex": 8}), "SANSA_POSITION_RANK_LIMIT_EXCEEDED")
        for source in ("$&first&last", "$.**%NodeLiteral&first", "$&first#Text"):
            self.failure(parse_positional_address(source), "SANSA_POSITION_INVALID_COMBINATION")
        self.failure(parse_positional_address('$&headTag("product")&last'), "SANSA_UNKNOWN_PROPERTY_SELECTOR")

        calls = []
        class Accessor(dict):
            def get(self, key):
                calls.append(key)
                raise AssertionError("AST accessor called")

        class Key:
            def __hash__(self):
                return hash("type")

            def __eq__(self, other):
                calls.append("equality")
                return False

        namespace = {"root": lambda: calls.append("root")}
        malformed = (Accessor(type="localRank"), {Key(): "localRank"},
                     {"type": "localRank", "direction": "last", "rank": True})
        for step in malformed:
            invalid = {**address, "steps": [step]}
            self.failure(resolve_positional_address(invalid, namespace), "SANSA_RESOLVE_INVALID_ADDRESS")
        self.assertEqual(calls, [])

    def test_source_and_ast_select_per_occurrence(self):
        a, b, c = [{"path": f"$[{index}]", "tag": tag} for index, tag in enumerate(("product", "other", "product"))]
        first, second, empty, root = {}, {}, {}, {}
        children = {id(root): [first, second, first, empty], id(first): [a, b, c], id(second): [b, a]}
        scope = lambda binding, frame: "root" if binding is frame["scopeRoot"] else "inside"
        namespace = {
            "root": root,
            "positionTraversal": {"ordered": True, "children": lambda binding: iter(children.get(id(binding), ()))},
            "properties": {"scope": scope, "nodeKind": lambda *_: "NodeLiteral", "nodeTag": lambda binding, _: binding["tag"]},
        }
        for rank, expected in (("&last", [c, a, c]), ("&fromFirst(2)", [c, c]), ("&fromLast(2)", [a, a])):
            source = '$.*.*&tag("product")' + rank
            ast = parse_positional_address(source)["address"]
            for value in (source, ast):
                result = resolve_positional_address(value, namespace)
                self.assertTrue(result["ok"], result)
                self.assertEqual([id(binding) for binding in result["bindings"]], [id(binding) for binding in expected])
        result = resolve_positional_address("$.**.*&last", namespace)
        self.assertEqual([id(binding) for binding in result["bindings"]], [id(c), id(a), id(c)])

    def test_scans_lookups_and_fallback(self):
        a, b, c = {"name": "dup"}, {"name": "dup"}, {"index": 1}
        facet = {"ordered": True, "children": lambda _: iter((a, b, c))}
        namespace = {"root": {}, "positionTraversal": facet}
        self.assertIs(resolve_positional_address("$.dup&fromFirst(2)", namespace)["bindings"][0], b)
        self.assertIs(resolve_positional_address("$[1]&first", namespace)["bindings"][0], c)
        self.assertIs(resolve_positional_address("$[0]&first", namespace)["bindings"][0], a)
        self.assertEqual(resolve_positional_address("$[1..1]&last", namespace)["bindings"], [c])
        facet.update(member=lambda *_: None, position=lambda *_: None)
        for source in ("$.absent&first", "$[9]&last"):
            self.assertEqual(resolve_positional_address(source, namespace, {"maxPositionCandidates": 0})["bindings"], [])

    def test_candidate_boundary_and_cleanup_at_two_widths(self):
        for width in (32, 96):
            for cancel in (False, True):
                offers, reads, closes = [], [], []

                def stream(_):
                    try:
                        for index in range(width):
                            offers.append(index)
                            yield {"name": "miss"}
                    finally:
                        closes.append(True)
                        if len(offers) < width:
                            raise RuntimeError("cleanup fault")

                facet = {"ordered": True, "children": stream, "name": lambda binding: reads.append(binding) or binding["name"]}
                namespace = {"root": {}, "positionTraversal": facet}
                options = {"maxPositionCandidates": 8, "shouldCancel": lambda: cancel and len(offers) == 8}
                result = resolve_positional_address("$.miss&first", namespace, options)
                if cancel:
                    self.failure(result, "SANSA_RESOLVE_POSITION_CANCELLED", selectorIndex=0)
                    self.assertEqual((len(offers), len(reads), len(closes)), (8, 7, 1))
                else:
                    self.failure(result, "SANSA_RESOLVE_POSITION_CANDIDATE_LIMIT_EXCEEDED",
                                 selectorIndex=0, budget="maxPositionCandidates", limit=8, observed=9)
                    self.assertEqual((len(offers), len(reads), len(closes)), (9, 8, 1))

    def test_recursive_close_cannot_replace_a_candidate_failure(self):
        calls = []
        root, child, grandchild = {}, {}, {}

        class Cursor:
            def __init__(self, binding):
                self.is_root = binding is root
                self.child = child if self.is_root else grandchild

            def __iter__(self):
                return self

            def __next__(self):
                calls.append(("offer", self.is_root))
                return self.child

            def close(self):
                calls.append(("close", self.is_root))
                if not self.is_root:
                    raise CancelledError()

        namespace = {"root": root, "positionTraversal": {"ordered": True, "children": Cursor}}
        result = resolve_positional_address("$.**.*&first", namespace, {"maxPositionCandidates": 1})
        self.failure(result, "SANSA_RESOLVE_POSITION_CANDIDATE_LIMIT_EXCEEDED", selectorIndex=0, limit=1, observed=2)
        self.assertEqual(calls, [("offer", True), ("offer", False), ("close", False), ("close", True)])

    def test_other_limits_and_filter_stage_order(self):
        offered, inspected = [], []

        def children(_):
            for _ in range(4):
                offered.append(1)
                yield {}

        namespace = {
            "root": {}, "positionTraversal": {"ordered": True, "children": children},
            "properties": {
                "scope": lambda *_: "outside" if len(inspected) == 3 else "inside",
                "nodeKind": lambda *_: "NodeLiteral",
                "nodeTag": lambda *_: inspected.append(len(offered)) or "product",
            },
        }
        source = '$.*&tag("product")&first'
        for options, kind, index, count in [
            ({"maxPositionGroups": 1}, "POSITION_GROUP", 0, 0),
            ({"maxPositionBufferedBindings": 1}, "POSITION_BUFFER", 0, 1),
            ({"maxBindings": 1}, "BINDING", 0, 2),
            ({"maxPropertyInspections": 1}, "PROPERTY", 1, 4),
        ]:
            offered.clear()
            inspected.clear()
            self.failure(resolve_positional_address(source, namespace, options),
                         "SANSA_RESOLVE_" + kind + "_LIMIT_EXCEEDED", selectorIndex=index, limit=1, observed=2)
            self.assertEqual(len(offered), count)
        offered.clear()
        inspected.clear()
        self.failure(resolve_positional_address(source, namespace), "SANSA_RESOLVE_PROPERTY_SCOPE_VIOLATION", selectorIndex=1)
        self.assertEqual(inspected, [4, 4, 4])

    def test_cancellation_stops_facet_preparation_between_property_hooks(self):
        calls = []

        class Field:
            def __init__(self, name):
                self.name = name

            def __hash__(self):
                return hash(self.name)

            def __eq__(self, name):
                calls.append(name)
                return self.name == name

        facet = {"ordered": True}
        props = {Field(name): lambda *_: None for name in ("scope", "key", "nodeKind", "nodeTag")}
        namespace = {"root": {}, "positionTraversal": facet, "properties": props}
        result = resolve_positional_address('$&tag("unused")&first', namespace, {"shouldCancel": lambda: bool(calls)})
        self.failure(result, "SANSA_RESOLVE_POSITION_CANCELLED")
        self.assertEqual(calls, ["scope"])

    def test_opaque_child_does_not_supply_dict_metadata(self):
        calls = []

        class Handle:
            @property
            def __class__(self):
                calls.append("class")
                return dict

            @property
            def get(self):
                calls.append("get")
                return lambda name: "item"

        child = Handle()
        namespace = {"root": {}, "positionTraversal": {"ordered": True, "children": lambda _: iter((child,))}}
        self.assertEqual(resolve_positional_address("$.item&first", namespace)["bindings"], [])
        self.assertIs(resolve_positional_address("$.*&first", namespace)["bindings"][0], child)
        self.assertEqual(calls, [])

    def test_denials_and_rank_free_delegation(self):
        calls = []
        namespace = {"root": lambda: calls.append("root") or {}, "children": lambda _: calls.append("legacy") or []}
        ast = parse_positional_address("$&first")["address"]
        for resolve in (resolve_address, resolve_consumer_address):
            self.failure(resolve(ast, namespace), "SANSA_RESOLVE_UNSUPPORTED_SELECTOR")
            self.assertFalse(resolve("$&first", namespace)["ok"])
        self.assertFalse(parse_address("$&first")["ok"])
        with self.assertRaises(ValueError):
            render_address(ast)
        self.failure(resolve_positional_address(ast, namespace, {"shouldCancel": lambda: True}), "SANSA_RESOLVE_POSITION_CANCELLED")
        self.failure(resolve_positional_address("$.*", namespace, {"maxPositionGroups": True}), "SANSA_RESOLVE_INVALID_POSITION_LIMIT")
        self.assertEqual(calls, [])
        self.failure(resolve_positional_address("$.*&last", {}), "SANSA_RESOLVE_MISSING_ROOT")
        self.failure(resolve_positional_address("$.absent.^&last", namespace), "SANSA_RESOLVE_UNSUPPORTED_POSITION", selectorIndex=1)
        self.assertEqual(calls, ["root"])
        namespace["root"] = lambda: calls.append("root") or {"path": "$"}
        self.assertTrue(resolve_positional_address("$.*", namespace, {"maxPositionGroups": 0})["ok"])
        self.assertEqual(calls, ["root", "root", "legacy"])

    def test_rank_free_deep_qualifier_delegates_from_text_and_ast(self):
        source = "$:" + "T<" * 1100 + "T" + ">" * 1100
        namespace = {"root": {"path": "$"}}
        ast = parse_positional_address(source)["address"]
        for value in (source, ast):
            self.assertIs(resolve_positional_address(value, namespace)["bindings"][0], namespace["root"])
        with self.assertRaises(ValueError):
            render_address(None)

        # Reserializing a valid address must not hit a second, smaller AST cap.
        broad = "$&first:" + "|".join(["T"] * 12_000)
        broad_ast = parse_positional_address(broad)["address"]
        self.assertEqual(render_positional_address(broad_ast), broad)

    def test_document_adapter_preserves_authored_order_and_handle_identity(self):
        compiled = compile_source("catalog=[[<product(1)>,<product(2)>],[<product(3)>,<product(4)>]]")
        self.assertFalse(compiled.errors, compiled.errors)
        records = adapt_python_assignment_events_to_portable_aes(compiled.events)["events"]
        self.assertNotIn("positionTraversal", sansa_document.namespace_from_assignment_events(compiled.events))
        native = namespace_from_assignment_events(compiled.events)
        wire = namespace_from_portable_records(records)
        for namespace in (native, wire):
            expected = [resolve_address(path, namespace)["bindings"][0] for path in ("$.catalog[0][1]", "$.catalog[1][1]")]
            namespace["root"]["children"][0]["children"].reverse()
            for binding in expected:
                binding["name"] = "mutated"
                binding["info"].clear()
            result = resolve_positional_address('$.catalog.*.*%NodeLiteral&tag("product")&last', namespace)
            self.assertTrue(result["ok"], result)
            self.assertEqual([id(binding) for binding in result["bindings"]], [id(binding) for binding in expected])
        self.failure(resolve_positional_address("?&last", native, {"contextualRoot": wire["root"]}), "SANSA_RESOLVE_UNSUPPORTED_POSITION")
        self.assertEqual(resolve_positional_address("$[0]&last", native)["bindings"], [])


if __name__ == "__main__":
    unittest.main()
