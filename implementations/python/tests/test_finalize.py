from __future__ import annotations

import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from aeon.core import CompileOptions, compile_source
from aeon.finalize import (
    FinalizeOptions,
    finalize_json,
    finalize_map,
)
from aeon.lexer import tokenize
from aeon.parser import parse_tokens


def compile_events(source: str) -> list[dict[str, object]]:
    result = compile_source(source)
    if result.errors:
        raise AssertionError([error.code for error in result.errors])
    return result.events


def compile_result(source: str):
    result = compile_source(source)
    if result.errors:
        raise AssertionError([error.code for error in result.errors])
    return result


def compile_header(source: str) -> dict[str, object]:
    lex = tokenize(source, header_prose=False)
    parsed = parse_tokens(source, lex.tokens, header_prose=False)
    if parsed.document is None or parsed.document.header is None:
        raise AssertionError("header not found")
    return {
        "fields": parsed.document.header.fields,
        "span": parsed.document.header.span.to_json(),
    }


class FinalizeJsonTests(unittest.TestCase):
    def test_nested_depth_failure_leaves_a_charged_token(self) -> None:
        events = compile_events("a=1,b=[~a],c=~b,d=~a")
        result = finalize_json(events, FinalizeOptions(max_reference_depth=1, max_materialized_weight=3))
        self.assertEqual(result["document"], {"a": 1, "b": [1], "c": ["~a"], "d": "~a"})
        self.assertEqual([e["path"] for e in result["meta"]["errors"]], ["$.c[0]", "$.d"])

    def test_builds_json_output_from_top_level_bindings(self) -> None:
        events = compile_events(
            '\n'.join([
                'name = "AEON"',
                'count = 3',
                'config = {',
                '  host = "localhost"',
                '  port:int32 = 5432',
                '}',
                'flags = [true, false]',
            ])
        )
        result = finalize_json(events)
        self.assertEqual(
            {
                "name": "AEON",
                "count": 3,
                "config": {"host": "localhost", "port": 5432},
                "flags": [True, False],
            },
            result["document"],
        )

    def test_emits_top_level_attribute_projection_under_at(self) -> None:
        result = finalize_json(compile_result('title@{lang="en"} = "Hello"'))
        self.assertEqual(
            {
                "title": "Hello",
                "@": {
                    "title": {
                        "lang": "en",
                    }
                },
            },
            result["document"],
        )

    def test_localizes_nested_object_attributes_under_at(self) -> None:
        result = finalize_json(compile_result('a@{b=1} = { c@{d=3} = 2 }'))
        self.assertEqual(
            {
                "a": {
                    "c": 2,
                    "@": {
                        "c": {
                            "d": 3,
                        }
                    },
                },
                "@": {
                    "a": {
                        "b": 1,
                    }
                },
            },
            result["document"],
        )

    def test_uses_node_and_children_for_node_projection(self) -> None:
        events = compile_events('<view@{id="main"}("hello")>')
        result = finalize_json(events)
        self.assertEqual(
            {
                "view": {
                    "$node": "view",
                    "@": {"id": "main"},
                    "$children": ["hello"],
                }
            },
            result["document"],
        )

    def test_clones_through_node_and_binding_owned_metadata(self) -> None:
        source = (
            'owner@{<doc({leaf@{unit="cm"}=1})>} = 1\n'
            'copy = ~owner.@.doc[0].leaf.@.unit\n'
            '<root@{x@{y="value"}=0}(~root.@.x.@.y)>'
        )
        compiled = compile_source(source, CompileOptions(max_attribute_depth=3))
        self.assertEqual([], compiled.errors)
        finalized = finalize_json(compiled)
        self.assertEqual("cm", finalized["document"]["copy"])
        self.assertEqual(["value"], finalized["document"]["root"]["$children"])
        self.assertNotIn("meta", finalized)

    def test_rejects_host_dangerous_object_projection_keys(self) -> None:
        result = finalize_json(
            compile_events('"__proto__" = { polluted = "yes" }\npayload = { prototype = 1, constructor = 2 }'),
            FinalizeOptions(mode="strict"),
        )

        self.assertEqual({"payload": {}}, result["document"])
        self.assertEqual(
            ["FINALIZE_RESERVED_KEY", "FINALIZE_RESERVED_KEY", "FINALIZE_RESERVED_KEY"],
            [error["code"] for error in result.get("meta", {}).get("errors", [])],
        )

    def test_records_reference_diagnostics_and_preserves_tokens(self) -> None:
        events = compile_events("a = 1\nb = ~>a")
        result = finalize_json(events, FinalizeOptions(mode="strict"))
        self.assertEqual("~>a", result["document"]["b"])
        self.assertTrue(result["meta"]["errors"])
        self.assertEqual("FINALIZE_UNMATERIALIZED_REFERENCE", result["meta"]["errors"][0]["code"])

    def test_materializes_clone_references_as_concrete_json_values(self) -> None:
        events = compile_events("source = 99\ncopy = ~source")
        result = finalize_json(events, FinalizeOptions(mode="strict"))
        self.assertEqual({"source": 99, "copy": 99}, result["document"])
        self.assertFalse(result.get("meta", {}).get("errors"))

    def test_enforces_max_materialized_weight_for_repeated_clone_expansion(self) -> None:
        events = compile_events("big = { a = 1, b = 2, c = 3 }\ncopy1 = ~big\ncopy2 = ~big")
        result = finalize_json(events, FinalizeOptions(mode="strict", max_materialized_weight=4))
        self.assertEqual({"a": 1, "b": 2, "c": 3}, result["document"]["big"])
        self.assertEqual({"a": 1, "b": 2, "c": 3}, result["document"]["copy1"])
        self.assertEqual("~big", result["document"]["copy2"])
        self.assertTrue(any(error["code"] == "FINALIZE_REFERENCE_BUDGET_EXCEEDED" for error in result["meta"]["errors"]))

    def test_enforces_max_materialized_weight_for_transitive_clone_chains(self) -> None:
        events = compile_events("base = { a = 1, b = 2 }\ncopy1 = ~base\ncopy2 = ~copy1")
        result = finalize_json(events, FinalizeOptions(mode="strict", max_materialized_weight=3))
        self.assertEqual({"a": 1, "b": 2}, result["document"]["base"])
        self.assertEqual({"a": 1, "b": 2}, result["document"]["copy1"])
        self.assertEqual("~copy1", result["document"]["copy2"])
        self.assertTrue(any(error["code"] == "FINALIZE_REFERENCE_BUDGET_EXCEEDED" for error in result["meta"]["errors"]))

    def test_enforces_max_reference_depth_for_transitive_clone_chains(self) -> None:
        events = compile_events("base = { a = 1, b = 2 }\ncopy1 = ~base\ncopy2 = ~copy1")
        result = finalize_json(events, FinalizeOptions(mode="strict", max_reference_depth=1))
        self.assertEqual({"a": 1, "b": 2}, result["document"]["base"])
        self.assertEqual({"a": 1, "b": 2}, result["document"]["copy1"])
        self.assertEqual("~base", result["document"]["copy2"])
        self.assertTrue(any(error["code"] == "FINALIZE_REFERENCE_DEPTH_EXCEEDED" for error in result["meta"]["errors"]))

    def test_reports_reference_cycles_without_recursing(self) -> None:
        events = [
            {
                "path": "$.a",
                "key": "a",
                "datatype": "list",
                "span": [0, 0],
                "value": {
                    "type": "ListNode",
                    "elements": [
                        {
                            "type": "CloneReference",
                            "path": ["a"],
                            "span": [0, 0],
                        }
                    ],
                },
            }
        ]
        result = finalize_json(events, FinalizeOptions(mode="strict"))
        self.assertEqual({"a": ["~a"]}, result["document"])
        self.assertTrue(any(error["code"] == "FINALIZE_REFERENCE_CYCLE" for error in result["meta"]["errors"]))

    def test_materializes_switch_and_time_literals(self) -> None:
        toggle = finalize_json(compile_events("debug = yes"), FinalizeOptions(mode="loose"))
        self.assertEqual(True, toggle["document"]["debug"])

        time = finalize_json(compile_events("opens = 09:30:00+02:40"), FinalizeOptions(mode="loose"))
        self.assertEqual("09:30:00+02:40", time["document"]["opens"])

    def test_reports_infinity_as_outside_strict_json_profile(self) -> None:
        result = finalize_json(compile_events("limit:infinity = Infinity"), FinalizeOptions(mode="strict"))
        self.assertEqual("Infinity", result["document"]["limit"])
        self.assertTrue(result["meta"]["errors"])
        self.assertEqual("FINALIZE_JSON_PROFILE_INFINITY", result["meta"]["errors"][0]["code"])

    def test_reports_nan_as_outside_strict_json_profile(self) -> None:
        result = finalize_json(compile_events("limit:nan = NaN"), FinalizeOptions(mode="strict"))
        self.assertEqual("NaN", result["document"]["limit"])
        self.assertTrue(result["meta"]["errors"])
        self.assertEqual("FINALIZE_JSON_PROFILE_NAN", result["meta"]["errors"][0]["code"])

    def test_reports_symbol_as_lossy_in_strict_and_loose_json_profiles(self) -> None:
        events = compile_events("stage:symbol = |in review|")
        strict = finalize_json(events, FinalizeOptions(mode="strict"))
        self.assertEqual("in review", strict["document"]["stage"])
        self.assertEqual("FINALIZE_JSON_PROFILE_SYMBOL", strict["meta"]["errors"][0]["code"])

        loose = finalize_json(events, FinalizeOptions(mode="loose"))
        self.assertEqual("in review", loose["document"]["stage"])
        self.assertEqual("FINALIZE_JSON_PROFILE_SYMBOL", loose["meta"]["warnings"][0]["code"])

    def test_materializes_none_null_literal_as_json_null(self) -> None:
        result = finalize_json(compile_events("limit:null = !none"), FinalizeOptions(mode="strict"))
        self.assertIsNone(result["document"]["limit"])
        self.assertNotIn("meta", result)

    def test_reports_non_none_null_literal_as_outside_strict_json_profile(self) -> None:
        result = finalize_json(compile_events('limit:null = !"postponed"'), FinalizeOptions(mode="strict"))
        self.assertEqual('!"postponed"', result["document"]["limit"])
        self.assertTrue(result["meta"]["errors"])
        self.assertEqual("FINALIZE_JSON_PROFILE_NULL", result["meta"]["errors"][0]["code"])

    def test_preserves_hex_case_while_stripping_visual_separators(self) -> None:
        result = finalize_json(compile_events("color:hex = #Ff_00_Aa"), FinalizeOptions(mode="strict"))
        self.assertEqual("Ff00Aa", result["document"]["color"])

    def test_strips_underscore_separators_from_finalized_radix_strings(self) -> None:
        result = finalize_json(compile_events("mask = %101_0101"), FinalizeOptions(mode="strict"))
        self.assertEqual("1010101", result["document"]["mask"])

    def test_reports_radix_digits_that_exceed_declared_base_during_finalization(self) -> None:
        result = finalize_json(compile_events("mask:radix[10] = %1A"), FinalizeOptions(mode="strict"))
        self.assertEqual("1A", result["document"]["mask"])
        self.assertTrue(result["meta"]["errors"])
        self.assertIn("declared radix 10", result["meta"]["errors"][0]["message"])

    def test_reports_radix_digits_that_exceed_decimal_alias_base_during_finalization(self) -> None:
        result = finalize_json(compile_events("mask:decimal = %1A"), FinalizeOptions(mode="strict"))
        self.assertEqual("1A", result["document"]["mask"])
        self.assertTrue(result["meta"]["errors"])
        self.assertIn("declared radix 10", result["meta"]["errors"][0]["message"])

    def test_keeps_declared_radix_validation_working_for_nested_payload_output(self) -> None:
        result = finalize_json(compile_events("config = { mask:radix[10] = %1A }"), FinalizeOptions(mode="strict", scope="full"))
        self.assertEqual(
            {
                "header": {},
                "payload": {
                    "config": {
                        "mask": "1A",
                    }
                },
            },
            result["document"],
        )
        self.assertTrue(result["meta"]["errors"])
        self.assertIn("declared radix 10", result["meta"]["errors"][0]["message"])

    def test_projects_only_whitelisted_paths(self) -> None:
        events = compile_events('app = { name = "demo", port = 8080 }\nother = "ignore"')
        result = finalize_json(
            events,
            FinalizeOptions(
                mode="strict",
                materialization="projected",
                include_paths=["$.app.name"],
            ),
        )
        self.assertEqual({"app": {"name": "demo"}}, result["document"])

    def project(self, source: str, *paths: str, scope: str = "payload") -> dict[str, object]:
        compiled = compile_source(source, CompileOptions(target="header-prose", max_attribute_depth=2))
        self.assertEqual([], compiled.conformance_errors())
        result = finalize_json(compiled, FinalizeOptions(
            materialization="projected", include_paths=list(paths), scope=scope,
        ))
        self.assertNotIn("meta", result)
        return result["document"]

    def test_empty_projected_selection_does_not_fall_back_to_all(self) -> None:
        events = compile_events('x={y=1}')
        for paths in ([], None):
            opts = FinalizeOptions(materialization="projected", include_paths=paths)
            self.assertEqual(finalize_json(events, opts), {"document": {}})
            self.assertEqual(finalize_map(events, opts), {"document": {"entries": []}})
        self.assertEqual(finalize_json(events), {"document": {"x": {"y": 1}}})

    def test_projects_exact_top_level_attribute_path_without_siblings(self) -> None:
        source = 'title@{lang="en", tone="warm"} = "Hello"'
        metadata = {"@": {"title": {"lang": "en"}}}
        self.assertEqual(self.project(source, "$.title.@.lang"), metadata)
        self.assertEqual(self.project(":" + source, "$.title.@.lang", scope="header"), metadata)

    def test_projects_attribute_descendant_without_leaking_siblings(self) -> None:
        source = 'card = { title@{meta={ keep=2, "x.y"=1 }, tone="warm"} = "Hello" }'
        self.assertEqual(self.project(source, "$.card.title.@.meta.keep"),
                         {"card": {"@": {"title": {"meta": {"keep": 2}}}}})
        self.assertEqual(self.project(source, "$.card.title.@.meta.missing"), {})

    def test_projects_exact_node_head_attribute_path_without_siblings(self) -> None:
        source = '<badge@{id="main", class="hero"}("new","sale")>'
        self.assertEqual(self.project(source, '$.badge.@.["id"]'), {"badge": {"@": {"id": "main"}}})
        self.assertEqual(self.project(source, "$.badge[1]"), {"badge": {"$children": ["sale"]}})
        self.assertEqual(self.project(source, "$.badge[1]", "$.badge"), {
            "badge": {"$node": "badge", "@": {"id": "main", "class": "hero"}, "$children": ["new", "sale"]},
        })

    def test_compacts_indexed_children_and_remaps_attached_metadata(self) -> None:
        children = '"S", @{stock=2, color="red"}:string = "M", "L", @{stock=3}:string = "XL"'
        for source in (f'sizes=[{children}]', f'sizes=({children})', f'<sizes({children})>'):
            with self.subTest(source=source):
                node = source.startswith("<")
                self.assertEqual(self.project(source, "$.sizes[3]", "$.sizes[1]", "$.sizes[3]"), {
                    "sizes": {"$children": ["M", "XL"]} if node else ["M", "XL"],
                    "@": {"sizes": {"@items": {"0": {"stock": 2, "color": "red"}, "1": {"stock": 3}}}},
                })
                source_items = {"1": {"stock": 2}}
                self.assertEqual(self.project(source, "$.sizes[1].@.stock"),
                                 {"@": {"sizes": {"@sourceItems": source_items}}})
                self.assertEqual(self.project(source, "$.sizes[1].@.stock", "$.sizes[3]"), {
                    "sizes": {"$children": ["XL"]} if node else ["XL"],
                    "@": {"sizes": {"@items": {"0": {"stock": 3}}, "@sourceItems": source_items}},
                })

    def test_nested_indexed_metadata_uses_each_owning_array(self) -> None:
        source = 'a=[0,[1,@{x=2}=!none],<badge@{id="main"}("new")>]'
        self.assertEqual(self.project(source, "$.a[1][1].@.x", "$.a[2].@.id"), {
            "@": {"a": {"@sourceItems": {"1": {"@sourceItems": {"1": {"x": 2}}}, "2": {"id": "main"}}}},
        })
        self.assertEqual(self.project(source, "$.a[1][1]"), {
            "a": [[None]], "@": {"a": {"@items": {"0": {"@items": {"0": {"x": 2}}}}}},
        })

    def test_clone_target_uses_source_index_after_compaction(self) -> None:
        source = 'a=["one","two"]\ncopy=~a[0]'
        self.assertEqual(self.project(source, "$.a[1]", "$.copy"), {"a": ["two"], "copy": "one"})

    def test_metadata_keys_are_ordinary_object_members(self) -> None:
        source = '"@sourceItems" = {"@items" = 3}'
        self.assertEqual(self.project(source, '$.["@sourceItems"]'), {"@sourceItems": {"@items": 3}})

    def test_supports_header_only_and_full_scopes(self) -> None:
        source = 'aeon:mode = "strict"\naeon:profile = "aeon.gp.profile.v1"\nname:string = "AEON"'
        events = compile_source(source, CompileOptions(target="legacy")).internal_events
        assert events is not None
        header = compile_header(source)

        header_only = finalize_json(
            events,
            FinalizeOptions(mode="strict", scope="header", header=header),
        )
        self.assertEqual(
            {"mode": "strict", "profile": "aeon.gp.profile.v1"},
            header_only["document"],
        )

        full = finalize_json(
            events,
            FinalizeOptions(mode="strict", scope="full", header=header),
        )
        self.assertEqual(
            {
                "header": {"mode": "strict", "profile": "aeon.gp.profile.v1"},
                "payload": {"name": "AEON"},
            },
            full["document"],
        )

    def test_same_name_quoted_header_key_stays_in_payload_scope(self) -> None:
        source = ':mode = |transport|\n"aeon:mode" = 1'
        compiled = compile_source(source)
        self.assertEqual([], compiled.errors)

        full = finalize_json(
            compiled,
            FinalizeOptions(mode="strict", scope="full"),
        )
        self.assertEqual(
            {"header": {"mode": "transport"}, "payload": {"aeon:mode": 1}},
            full["document"],
        )

    def test_infers_tokenized_structured_header_from_compile_result(self) -> None:
        source = ': aeon /# gap #/= {\n  mode:symbol = |strict|\n  encoding:string = "utf-8"\n}\napp:string = "ok"'
        result = finalize_json(
            compile_source(source),
            FinalizeOptions(mode="strict", scope="full"),
        )
        self.assertEqual(
            {
                "header": {"mode": "strict", "encoding": "utf-8"},
                "payload": {"app": "ok"},
            },
            result["document"],
        )

    def test_map_subtrees_are_flat_ordered_and_symbolic(self) -> None:
        result = compile_result('a={b@{meta={k:number=2}}=[1,2], other=3}\ncopy=~$.a')
        def project(*paths):
            return finalize_map(result, FinalizeOptions(materialization="projected", include_paths=list(paths)))
        selected = project("$.a.b[1]", "$.copy", "$.a.b", "$.a.b")
        entries = {entry["path"]: entry for entry in selected["document"]["entries"]}
        self.assertNotIn("meta", selected)
        self.assertEqual(list(entries), ["$.a.b", "$.a.b.@.meta", "$.a.b.@.meta.k", "$.a.b[0]", "$.a.b[1]", "$.copy"])
        self.assertNotIn("annotations", entries["$.a.b"])
        self.assertNotIn("elements", entries["$.a.b"]["value"])
        self.assertNotIn("bindings", entries["$.a.b.@.meta"]["value"])
        self.assertIsNone(entries["$.a.b"]["datatype"])
        self.assertEqual(entries["$.a.b.@.meta.k"]["datatype"], "number")
        self.assertEqual(entries["$.copy"]["value"]["type"], "CloneReference")
        self.assertEqual(project("$.a.missing")["document"]["entries"], [])

    def test_map_embedded_occurrences_and_lookup(self) -> None:
        source = (
            r'a\ROOT\@{meta\META\@{flag\FLAG\:string="x"}:list=['
            r':string="txt", <pill\PILL\@{id="main"}:node("news")> ]}=("hidden",2)'
            '\nabc=0'
        )
        result = compile_source(source, CompileOptions(target="header-prose", max_attribute_depth=4))
        self.assertEqual(result.conformance_errors(), [])
        entries = finalize_map(result)["document"]["entries"]
        self.assertEqual(json.loads(json.dumps(entries)), entries)
        self.assertNotIn("raw", entries.get("$.a")["value"])
        self.assertEqual(entries.get("$.a")["structuralId"], "ROOT")
        self.assertEqual(entries.get("$.a.@.meta")["structuralId"], "META")
        self.assertEqual(entries.get("$.a.@.meta.@.flag")["structuralId"], "FLAG")
        self.assertEqual(entries.get("$.a.@.meta[0]")["datatype"], "string")
        node = entries.get("$.a.@.meta[1]")
        self.assertEqual((node["structuralId"], node["datatype"], node["key"]), ("PILL", "node", "1"))
        self.assertEqual(node["value"]["tag"], "pill")
        self.assertTrue({"attributes", "children", "raw"}.isdisjoint(node["value"]))
        self.assertEqual([e["path"] for e in entries.subtree("$.a")], [
            "$.a", "$.a.@.meta", "$.a.@.meta.@.flag", "$.a.@.meta[0]",
            "$.a.@.meta[1]", "$.a.@.meta[1].@.id", "$.a.@.meta[1][0]", "$.a[0]", "$.a[1]",
        ])
        path = "$.a.@.meta[1].@.id"
        options = FinalizeOptions(materialization="projected", include_paths=[path])
        subset = finalize_map(result, options)["document"]["entries"]
        self.assertIsNone(subset.get("$.a"))
        self.assertEqual(list(subset.subtree("$.a")), [entries.get(path)])
        self.assertEqual(subset.get(path)["value"]["value"], "main")

    def test_map_preserves_header_and_payload_paths_in_scoped_views(self) -> None:
        source = ':x@{id=1}={"x.y"=2}\nx={"x.y"=3}'
        result = compile_source(source, CompileOptions(target="header-prose"))
        self.assertEqual(result.conformance_errors(), [])
        entries = finalize_map(result, FinalizeOptions(scope="full"))["document"]["entries"]
        self.assertEqual([entry["path"] for entry in entries], [
            "$.header.x", "$.header.x.@.id", '$.header.x.["x.y"]', "$.payload.x", '$.payload.x.["x.y"]',
        ])
        self.assertEqual(entries.get('$.header.x.["x.y"]')["key"], "x.y")
        payload = finalize_map(result)["document"]["entries"]
        self.assertEqual(payload.get('$.x.["x.y"]')["value"]["value"], "3")
        self.assertIsNone(payload.get("$.x.@.id"))

    def test_map_parser_fields_preserve_nested_header_metadata(self) -> None:
        source = r'aeon:x={a\M\:list<number>=[1]}' + '\nx=2'
        compiled = compile_source(source, CompileOptions(target="legacy"))
        self.assertEqual(compiled.errors, [])
        header = compile_header(source)
        for events in (compiled.internal_events, compiled.events, []):
            for scope, path in (("header", "$.x.a"), ("full", "$.header.x.a")):
                with self.subTest(scope=scope, path=path, events=len(events)):
                    result = finalize_map(events, FinalizeOptions(
                        scope=scope, header=header, materialization="projected", include_paths=[path],
                    ))
                    entries = result["document"]["entries"]
                    self.assertEqual([entry["path"] for entry in entries], [path, path + "[0]"])
                    self.assertEqual(entries.get(path)["datatype"], "list<number>")
                    self.assertEqual(entries.get(path)["structuralId"], "M")
                    self.assertNotIn("elements", entries.get(path)["value"])

    def test_map_parser_fields_do_not_hide_header_plane_declarations(self) -> None:
        compiled = compile_source(
            r':x\F\@{lang="en"}:object={a=1}' + '\nx=2', CompileOptions(target="header-prose"),
        )
        self.assertEqual(compiled.conformance_errors(), [])
        fields = {"fields": compiled.header["fields"]}
        result = finalize_map(compiled.internal_events, FinalizeOptions(scope="full", header=fields))
        entries = result["document"]["entries"]
        self.assertEqual(entries.get("$.header.x")["structuralId"], "F")
        self.assertEqual(entries.get("$.header.x")["datatype"], "object")
        self.assertEqual(entries.get("$.header.x.@.lang")["value"]["value"], "en")
        self.assertEqual(entries.get("$.payload.x")["value"]["value"], "2")

    def test_map_parser_header_node_keeps_authored_tag(self) -> None:
        for source, target, key, tag in [
            ('aeon:header={<x@{id="i"}("child")>}', "legacy", "x", "x"),
            ('aeon:header={<"aeon:x"@{id="i"}("child")>}', "legacy", "x", "aeon:x"),
            (':<"aeon:x"@{id="i"}("child")>', "header-prose", '["aeon:x"]', "aeon:x"),
        ]:
            compiled = compile_source(source, CompileOptions(target=target))
            self.assertEqual(compiled.conformance_errors(), [])
            header = {"fields": compiled.header["fields"]}
            for events in (compiled.events, compiled.internal_events, []):
                for scope, root in (("header", "$."), ("full", "$.header.")):
                    path = root + key
                    with self.subTest(source=source, path=path, events=len(events)):
                        options = FinalizeOptions(scope=scope, header=header,
                                                  materialization="projected", include_paths=[path])
                        result = finalize_map(events, options)
                        self.assertNotIn("meta", result)
                        entries = result["document"]["entries"]
                        self.assertEqual(entries.get(path)["value"]["tag"], tag)
                        self.assertEqual([e["path"] for e in entries], [path, path + ".@.id", path + "[0]"])

    def test_map_validates_the_entire_source_before_projection(self) -> None:
        rejected = compile_source(':mode=|strict|\nok:number=1\nother=2', CompileOptions(
            target="header-prose", mode="transport",
        ))
        self.assertEqual(rejected.errors, [])
        output = finalize_map(rejected, FinalizeOptions(materialization="projected", include_paths=["$.ok"]))
        self.assertIsNone(output["document"])
        self.assertEqual(output["meta"]["errors"][0]["code"], "UNTYPED_VALUE_IN_STRICT_MODE")

    def test_map_checks_duplicates_only_after_selection(self) -> None:
        events = compile_events("a=1") + compile_events("a=2")
        self.assertNotIn("meta", finalize_map(events, FinalizeOptions(materialization="projected", include_paths=["$.b"])))
        result = finalize_map(events)
        self.assertEqual(result["meta"]["errors"][0]["code"], "FINALIZE_DUPLICATE_PATH")
        self.assertEqual(len(result["document"]["entries"]), 1)

    def test_projected_map_has_independent_attribute_paths(self) -> None:
        result = compile_result(
            'title@{lang = "en", meta = { keep = 2 }} = "Hello"\n'
            'card = { label@{meta = { keep = 3, "x.y" = 4 }} = "Hi" }\n'
            '<rich@{id = "main", meta = { keep = 5 }}("new")>\n'
        )

        top_level = finalize_map(
            result,
            FinalizeOptions(
                materialization="projected",
                include_paths=["$.title.@.lang", "$.title.@.meta.keep"],
            ),
        )
        self.assertEqual(["$.title.@.lang", "$.title.@.meta.keep"], [entry["path"] for entry in top_level["document"]["entries"]])

        nested = finalize_map(
            result,
            FinalizeOptions(
                materialization="projected",
                include_paths=['$.card.label.@.meta.keep', '$.card.label.@.meta.["x.y"]'],
            ),
        )
        self.assertEqual(
            ['$.card.label.@.meta.keep', '$.card.label.@.meta.["x.y"]'],
            [entry["path"] for entry in nested["document"]["entries"]],
        )

        node = finalize_map(
            result,
            FinalizeOptions(
                materialization="projected",
                include_paths=["$.rich.@.id", "$.rich.@.meta.keep"],
            ),
        )
        self.assertEqual(["$.rich.@.id", "$.rich.@.meta.keep"], [entry["path"] for entry in node["document"]["entries"]])

    def test_preserves_legal_quoted_top_level_keys_in_json_finalization(self) -> None:
        result = finalize_json(compile_result('"a.b" = 2\n"two words" = 3'))
        self.assertEqual(
            {
                "a.b": 2,
                "two words": 3,
            },
            result["document"],
        )

    def test_projects_quoted_top_level_keys_by_canonical_include_path(self) -> None:
        result = finalize_json(
            compile_events('"a.b" = 2\nplain = 1'),
            FinalizeOptions(
                mode="strict",
                materialization="projected",
                include_paths=['$.["a.b"]'],
            ),
        )
        self.assertEqual({"a.b": 2}, result["document"])

    def test_projected_node_clone_uses_only_receiver_attributes(self) -> None:
        source = '<pill@{id="main", class="hero"}("new")>\ncopy@{id="other"}=~pill'
        for selection, expected in [
            ("$.copy.@.id", {"copy": {"@": {"id": "other"}}}),
            ("$.copy.@.class", {}),
        ]:
            result = finalize_json(compile_events(source), FinalizeOptions(
                materialization="projected", include_paths=[selection], max_materialized_weight=0,
            ))
            self.assertEqual(result, {"document": expected})

    def test_projected_weight_counts_materialized_ancestors_and_omits_metadata_shells(self) -> None:
        source = (
            'product={weight@{measure@{verified=true}={unit="kg", precision=2}}=3, '
            'labels=[0, @{lang="en"}="Go"], <pill@{id="main"}("new")>}\ncopy=~product'
        )
        doc = compile_source(source, CompileOptions(target="header-prose", max_attribute_depth=2))
        self.assertFalse(doc.conformance_errors())
        for selection, cost in [
            (["$.copy.weight.@.measure"], 5),
            (["$.copy.weight.@.measure.@.verified"], 2),
            (["$.copy.labels[1].@.lang"], 2),
            (["$.copy.labels[1]"], 4),
            (["$.copy.pill[0]"], 3),
            (["$.copy.pill.@.id"], 2),
            (["$.copy.labels[0]", "$.copy.labels[1]", "$.copy.labels[1]"], 5),
        ]:
            with self.subTest(selection=selection):
                opts = FinalizeOptions(materialization="projected", include_paths=selection, max_materialized_weight=cost)
                admitted = finalize_json(doc, opts)
                self.assertNotIn("meta", admitted)
                self.assertIn("copy", admitted["document"])
                opts.max_materialized_weight = cost - 1
                refused = finalize_json(doc, opts)
                self.assertEqual(refused["document"], {"copy": "~product"})
                self.assertEqual([(item["path"], item["code"]) for item in refused["meta"]["errors"]],
                                 [("$.copy", "FINALIZE_REFERENCE_BUDGET_EXCEEDED")])

    def test_attribute_only_selection_of_quoted_member_does_not_leak_other_members(self) -> None:
        source = '"a.b" = { "x.y"@{lang="en"} = 1 }'
        self.assertEqual(self.project(source, '$.["x.y"]'), {})
        self.assertEqual(self.project(source, '$.["a.b"].["x.y"].@.lang'), {
            "a.b": {"@": {"x.y": {"lang": "en"}}},
        })


if __name__ == "__main__":
    unittest.main()
