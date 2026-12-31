from __future__ import annotations

import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from aeon.core import CompileOptions, compile_source, datatype_has_generic_args, resolve_reference_value


class CoreCompileTests(unittest.TestCase):
    def test_structural_identity_is_preserved_on_binding_and_anonymous_events(self) -> None:
        result = compile_source(
            'age\\A1\\@{source = "user"}:int32 = 42\n'
            'items = [\\B2\\ = "red", \\C3\\:string = "green"]'
        )
        self.assertEqual([], result.errors)
        by_path = {event["path"]: event for event in result.events}
        self.assertEqual("A1", by_path["$.age"]["structuralId"])
        self.assertEqual("B2", by_path["$.items[0]"]["structuralId"])
        self.assertEqual("C3", by_path["$.items[1]"]["structuralId"])
        parent_value = by_path["$.items"]["value"]
        self.assertEqual("B2", parent_value["elements"][0]["structuralId"])
        self.assertNotIn("structural_id", parent_value["elements"][0])

    def test_structural_identity_must_be_document_unique(self) -> None:
        result = compile_source('a\\A1\\ = 1\nb = [\\A1\\ = 2]')
        self.assertEqual(["DUPLICATE_STRUCTURAL_IDENTITY"], [error.code for error in result.errors])

    def test_structural_identity_is_preserved_on_attribute_entry_and_node_heads(self) -> None:
        result = compile_source('<value\\HEAD\\@{source\\META\\:string = "user"}>')
        self.assertEqual([], result.errors)
        event = result.internal_events[0]
        self.assertEqual("META", event["value"]["attributes"][0]["entries"]["source"]["structuralId"])
        self.assertEqual("HEAD", event["value"]["structuralId"])

    def test_structural_identity_must_be_unique_across_attribute_and_node_heads(self) -> None:
        result = compile_source('<value\\same\\@{source\\same\\ = "user"}>')
        self.assertEqual(["DUPLICATE_STRUCTURAL_IDENTITY"], [error.code for error in result.errors])

    def test_structural_identity_rejects_invalid_characters_and_wrong_order(self) -> None:
        invalid = compile_source('a\\bad.id\\ = 1')
        self.assertEqual(["INVALID_STRUCTURAL_IDENTITY"], [error.code for error in invalid.errors])
        misplaced = compile_source('a@{source = "user"}\\A1\\:int32 = 1')
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in misplaced.errors])

    def test_simple_strict_parse(self) -> None:
        result = compile_source("a:number = 1")
        self.assertEqual([], result.errors)
        self.assertEqual([], result.warnings)
        self.assertEqual("$.a", result.events[0]["path"])
        self.assertEqual("number", result.events[0]["datatype"])

    def test_quoted_key_path(self) -> None:
        result = compile_source('"a.b" = 2')
        self.assertEqual([], result.errors)
        self.assertEqual('$.["a.b"]', result.events[0]["path"])

    def test_node_and_ordinary_keys_collide_in_metadata_objects(self) -> None:
        for members in ("<doc>, doc=1", "doc=1, <doc>"):
            result = compile_source("owner@{meta={" + members + "}}=0")
            self.assertEqual([], result.events)
            self.assertEqual(
                [("DUPLICATE_KEY", "$.owner.@.meta.doc")],
                [(error.code, error.path) for error in result.errors],
            )

    def test_literal_words_parse_as_keys_in_key_contexts(self) -> None:
        result = compile_source(
            'yes:string = "top"\n'
            'copy:string = ~yes\n'
            'true@{no:string = "attr"}:string = "named true"\n'
            '<on:node(off)>\n'
            'group:object = {\n'
            '  false:boolean = true\n'
            '  off:toggle = yes\n'
            '}'
        )
        self.assertEqual([], result.errors)
        by_path = {event["path"]: event for event in result.events}
        self.assertIn("$.yes", by_path)
        self.assertIn("$.copy", by_path)
        self.assertIn("$.true", by_path)
        self.assertIn("no", by_path["$.true"]["annotations"])
        self.assertEqual("NodeLiteral", by_path["$.on"]["value"]["type"])
        self.assertIn("$.group.false", by_path)
        self.assertIn("$.group.off", by_path)

    def test_sansa_address_literals_accept_rich_forms(self) -> None:
        result = compile_source(
            "absolute:sansa = $.inventory.items[2].sku\n"
            "contextual:sansa = ?.name\n"
            'rich:sansa = $.items.*#text%stringLiteral.("item?*")\n'
            "parent:sansa = $.items[1].^.sku\n"
            "range:sansa = $.items[0..1]\n"
            "openEnd:sansa = $.items[1..]\n"
            "openStart:sansa = $.items[..1]\n"
            "maxIndex:sansa = $.items[999999]\n"
            'csv:sansa = $.inventory:csv[","]\n'
            "external:sansa = $.value:type<type>[\"arg\"]\n"
            "chained:sansa = $.path:tuple<x><y>\n"
            'literalStar:sansa = $.items.("item\\\\*")\n'
            'literalQuestion:sansa = $.items.("item\\\\?")'
        )
        self.assertEqual([], result.errors)
        for event in result.events:
            self.assertEqual("SansaAddressLiteral", event["value"]["type"])

    def test_sansa_address_literals_reject_indexes_above_local_configured_limit(self) -> None:
        result = compile_source("tooHigh:sansa = $.items[1000000]")
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])

    def test_sansa_address_literals_terminate_before_comments_and_containers(self) -> None:
        result = compile_source(
            "a:sansa = $.name/* block */\n"
            "b:sansa = $.name// line\n"
            "c:list = [$.name]\n"
            "<d:node($.name)>\n"
            "e:tuple = ($.name)\n"
            'f:sansa = $.items.("item_*")'
        )
        self.assertEqual([], result.errors)
        by_path = {event["path"]: event for event in result.events}
        self.assertEqual("SansaAddressLiteral", by_path["$.a"]["value"]["type"])
        self.assertEqual("SansaAddressLiteral", by_path["$.b"]["value"]["type"])
        self.assertEqual("ListNode", by_path["$.c"]["value"]["type"])
        self.assertEqual("NodeLiteral", by_path["$.d"]["value"]["type"])
        self.assertEqual("TupleLiteral", by_path["$.e"]["value"]["type"])
        self.assertEqual("SansaAddressLiteral", by_path["$.f"]["value"]["type"])

    def test_empty_quoted_key_accepted(self) -> None:
        result = compile_source('"" = ""')
        self.assertEqual([], result.errors)
        self.assertEqual('$.[""]', result.events[0]["path"])

    def test_empty_quoted_path_segment_accepted(self) -> None:
        result = compile_source('a = { "" = 1 }\nv = ~a.[""]')
        self.assertEqual([], result.errors)

    def test_root_quoted_member_requires_explicit_dot(self) -> None:
        result = compile_source('"a.b" = 1\nv = ~$["a.b"]')
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])

    def test_root_quoted_member_accepts_explicit_dot_form(self) -> None:
        result = compile_source('"a.b" = 1\nv = ~$.["a.b"]')
        self.assertEqual([], result.errors)

    def test_quoted_member_reference_without_explicit_root_marker_is_legal(self) -> None:
        result = compile_source('"a.b" = 1\nv = ~["a.b"]')
        self.assertEqual([], result.errors)

    def test_escaped_backtick_inside_backtick_string(self) -> None:
        result = compile_source("string006:string = `\\``")
        self.assertEqual([], result.errors)
        self.assertEqual("`", result.events[0]["value"]["value"])

    def test_typed_clone_reference_uses_referenced_value_kind(self) -> None:
        result = compile_source(':mode = |strict|\nref_source_num:number = 99\nclone001:number = ~ref_source_num')
        self.assertEqual([], result.errors)

    def test_typed_pointer_reference_uses_referenced_value_kind(self) -> None:
        result = compile_source(':mode = |strict|\nref_source_num:number = 99\npointer001:number = ~>ref_source_num')
        self.assertEqual([], result.errors)

    def test_structured_header_metadata_is_control_plane_in_strict_mode(self) -> None:
        result = compile_source(
            'aeon:header = {\n'
            '  mode = "strict"\n'
            '  version = "1"\n'
            '  profile = "aeon.gp.profile.v1"\n'
            '  schema = "altopelago.example.schema.v1"\n'
            '}\n'
            'name:string = "AEON"', CompileOptions(target="legacy")
        )
        self.assertEqual([], result.errors)

    def test_consumer_selected_transport_mode_overrides_declared_strict_mode(self) -> None:
        result = compile_source(':mode = |strict|\nname = "AEON"', CompileOptions(mode="transport"))
        self.assertEqual([], result.errors)

    def test_list_emits_indexed_paths(self) -> None:
        result = compile_source("a = [1]")
        self.assertEqual([], result.errors)
        self.assertEqual(["$.a", "$.a[0]"], [event["path"] for event in result.events])

    def test_anonymous_typed_list_tuple_and_node_values(self) -> None:
        result = compile_source(
            'values:list = [:int32 = 3, :string = "4"]\n'
            'pair:tuple = (:float64 = 10.5, :float64 = 2.0)\n'
            '<page:node(:string = "hello", <tag>, :int32 = 3)>'
        )
        self.assertEqual([], result.errors)
        by_path = {event["path"]: event for event in result.events}
        self.assertEqual("int32", by_path["$.values[0]"]["datatype"])
        self.assertEqual("string", by_path["$.values[1]"]["datatype"])
        self.assertEqual("float64", by_path["$.pair[0]"]["datatype"])
        self.assertEqual("float64", by_path["$.pair[1]"]["datatype"])
        self.assertEqual("NodeLiteral", by_path["$.page"]["value"]["type"])
        self.assertEqual("string", by_path["$.page[0]"]["datatype"])
        self.assertEqual("NodeLiteral", by_path["$.page[1]"]["value"]["type"])
        self.assertEqual("int32", by_path["$.page[2]"]["datatype"])

    def test_node_children_emit_indexed_paths_and_descendants(self) -> None:
        result = compile_source('<page:node({a:n = 1, b:n = 2}, "hello")>')
        self.assertEqual([], result.errors)
        by_path = {event["path"]: event for event in result.events}
        self.assertIn("$.page", by_path)
        self.assertIn("$.page[0]", by_path)
        self.assertIn("$.page[0].a", by_path)
        self.assertIn("$.page[0].b", by_path)
        self.assertIn("$.page[1]", by_path)

    def test_references_resolve_through_node_child_indexes(self) -> None:
        result = compile_source('<page:node({a:n = 1})>\ncopy:n = ~page[0].a')
        self.assertEqual([], result.errors)
        self.assertIn("$.copy", {event["path"] for event in result.events})

    def test_anonymous_attributed_values_emit_indexed_annotations(self) -> None:
        result = compile_source('<page:node(@{unit:string="cm"}:int32 = 3)>\nvalues:list = [@{unit:string="cm"} = 4]')
        self.assertEqual([], result.errors)
        by_path = {event["path"]: event for event in result.events}
        self.assertEqual("int32", by_path["$.page[0]"]["datatype"])
        self.assertEqual("string", by_path["$.page[0]"]["annotations"]["unit"]["datatype"])
        self.assertIsNone(by_path["$.values[0]"]["datatype"])
        self.assertEqual("string", by_path["$.values[0]"]["annotations"]["unit"]["datatype"])

    def test_rejects_reserved_attribute_keys(self) -> None:
        for source in [
            'a@{"@items":n=0}:list = [1]',
            'a@{"@sourceItems":n=0}:list = [1]',
            'a:list = [@{"@sourceItems":n=0}:n = 4]',
            'a:list = [@{"@items":n=0}:n = 4]',
            'a@{"@":n=0} = 1',
            'a@{"__proto__":n=0} = 1',
            'a@{"constructor":n=0} = 1',
            'a@{"prototype":n=0} = 1',
        ]:
            with self.subTest(source=source):
                result = compile_source(source)
                self.assertTrue(result.errors)
                self.assertEqual("SYNTAX_ERROR", result.errors[0].code)
                self.assertIn("Reserved attribute key", result.errors[0].message)

    def test_anonymous_typed_value_rejections(self) -> None:
        for source in [
            "x = 1\n:n = 3",
            "a:n = :n = 3",
            "a:list = [:n = :n = 3]",
            "<a:node(:n = :n = 3)>",
            "a:object = { :n = 3 }",
            "a:list[ :n = :n = 3 ]",
            "a:list[ n = 3 ]",
            "a:list[ : = 3 ]",
            "a:list[ = 3 ]",
            "a:list = [@{unit:n=3}@{a:n=2}:n = 3]",
        ]:
            with self.subTest(source=source):
                result = compile_source(source)
                self.assertIn("SYNTAX_ERROR", [error.code for error in result.errors])

    def test_rejects_repeated_head_attribute_blocks(self) -> None:
        for source in [
            "a@{unit:n=3}@{precision:n=2}:n = 3",
            "<n@{unit:n=3}@{precision:n=2}:node>",
        ]:
            with self.subTest(source=source):
                result = compile_source(source)
                self.assertIn("SYNTAX_ERROR", [error.code for error in result.errors])

    def test_list_rejects_double_comma_delimiter(self) -> None:
        result = compile_source("a:list = [1,,2]")
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])

    def test_top_level_bindings_require_explicit_delimiter(self) -> None:
        result = compile_source("a = 1 b = 2")
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])
        self.assertEqual("Expected top-level binding delimiter", result.errors[0].message)

    def test_top_level_bindings_reject_block_comment_only_separation(self) -> None:
        result = compile_source("a = 1 /* gap */ b = 2")
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])
        self.assertEqual("Expected top-level binding delimiter", result.errors[0].message)

    def test_custom_datatype_rejected_in_strict_header(self) -> None:
        source = ':mode = |strict|\ncolor:stroke = #ff00ff'
        result = compile_source(source)
        self.assertEqual(["CUSTOM_DATATYPE_NOT_ALLOWED"], [error.code for error in result.errors])

    def test_custom_datatype_allowed_with_policy(self) -> None:
        source = ':mode = |strict|\ncolor:stroke = #ff00ff'
        result = compile_source(source, CompileOptions(datatype_policy="allow_custom"))
        self.assertEqual([], result.errors)

    def test_strict_mode_rejects_custom_toggle_alias_even_with_allow_custom(self) -> None:
        source = 'aeon:mode = "strict"\ns:myToggle = on'
        result = compile_source(source, CompileOptions(target="legacy", datatype_policy="allow_custom"))
        self.assertEqual(["CUSTOM_TOGGLE_ALIAS_NOT_ALLOWED"], [error.code for error in result.errors])

    def test_custom_datatype_allowed_in_transport_mode_by_default(self) -> None:
        source = ':mode = |transport|\ncolor:stroke = #ff00ff'
        result = compile_source(source)
        self.assertEqual([], result.errors)

    def test_custom_mode_requires_typed_values(self) -> None:
        source = ':mode = |custom|\ncolor = #ff00ff'
        result = compile_source(source)
        self.assertEqual(["UNTYPED_VALUE_IN_STRICT_MODE"], [error.code for error in result.errors])

    def test_custom_mode_allows_custom_datatypes_by_default(self) -> None:
        source = ':mode = |custom|\ncolor:stroke = #ff00ff'
        result = compile_source(source)
        self.assertEqual([], result.errors)

    def test_custom_mode_allows_literal_words_as_custom_datatype_names(self) -> None:
        source = "\n".join([
            ':mode = |custom|',
            "a:yes = yes",
            "b:no = no",
            "c:on = on",
            "d:off = off",
            "e:true = true",
            "f:false = false",
            "g:list<yes> = [yes]",
        ])
        result = compile_source(source)

        self.assertEqual([], result.errors)
        datatypes = [event["datatype"] for event in result.events if event["datatype"] is not None]
        self.assertEqual(["yes", "no", "on", "off", "true", "false", "list<yes>"], datatypes)

    def test_custom_mode_allows_custom_toggle_aliases(self) -> None:
        source = ':mode = |custom|\ns:myToggle = on'
        result = compile_source(source)
        self.assertEqual([], result.errors)

    def test_custom_mode_rejects_removed_toggle_datatype_spelling(self) -> None:
        source = 'aeon:mode = "custom"\ns:switch = on'
        result = compile_source(source, CompileOptions(target="legacy"))
        self.assertEqual(["CUSTOM_TOGGLE_ALIAS_NOT_ALLOWED"], [error.code for error in result.errors])

    def test_prose_reserved_alias_accepts_trimticks_in_strict_mode(self) -> None:
        source = 'aeon:mode = "strict"\nbody:prose = >`\n  # Heading\n\n  Markdown-ish content.\n`'
        result = compile_source(source, CompileOptions(target="legacy"))
        self.assertEqual([], result.errors)
        body = next(event for event in result.events if event["path"] == "$.body")
        self.assertEqual("prose", body["datatype"])
        self.assertEqual("StringLiteral", body["value"]["type"])

    def test_trimticks_adopt_exact_tab_gutters(self) -> None:
        source = "note:trimtick = >`\n\t\tfirst\n\t\t\tsecond\n\t\tthird\n`"
        result = compile_source(source, CompileOptions(target="legacy"))
        self.assertEqual([], result.errors)
        self.assertEqual("first\n\tsecond\nthird", result.events[0]["value"]["value"])
        self.assertEqual(
            {"rawValue": "\n\t\tfirst\n\t\t\tsecond\n\t\tthird\n"},
            result.internal_events[0]["value"]["trimticks"],
        )

    def test_non_adopted_trimtick_indentation_prevents_trimming(self) -> None:
        source = "note:trimtick = >`\n\tfirst\n second\n\tthird\n`"
        result = compile_source(source)
        self.assertEqual([], result.errors)
        self.assertEqual("\tfirst\n second\n\tthird", result.events[0]["value"]["value"])

    def test_repeated_trimtick_markers_are_rejected(self) -> None:
        result = compile_source("note:trimtick = >>`value`")
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])

    def test_custom_mode_enforces_switch_typing(self) -> None:
        source = ':mode = |custom|\ndebug = yes'
        result = compile_source(source)
        self.assertEqual(["UNTYPED_VALUE_IN_STRICT_MODE"], [error.code for error in result.errors])

    def test_reserved_radix12_alias_allowed_in_strict_mode(self) -> None:
        source = ":mode = |strict|\nclock:radix12 = %AB10"
        result = compile_source(source)
        self.assertEqual([], result.errors)
        self.assertEqual("radix12", result.events[0]["datatype"])

    def test_radix16_and_hex_are_distinct_in_strict_mode(self) -> None:
        header = ':mode = |strict|\n'
        result = compile_source(header + "r:radix16 = %00_A.F\ncolor:hex = #ff00aa")
        self.assertEqual([], result.errors)
        self.assertEqual(
            [("radix16", "RadixLiteral"), ("hex", "HexLiteral")],
            [(event["datatype"], event["value"]["type"]) for event in result.events],
        )
        for binding in ("r:radix16 = #ff", "r:hex = %FF"):
            with self.subTest(binding=binding):
                rejected = compile_source(header + binding)
                self.assertEqual(["DATATYPE_LITERAL_MISMATCH"], [error.code for error in rejected.errors])

    def test_reserved_radix_brackets_allowed_in_strict_mode(self) -> None:
        result = compile_source(':mode = |strict|\nr:radix[2] = %0101')
        self.assertEqual([], result.errors)
        self.assertEqual("radix[2]", result.events[0]["datatype"])

    def test_leading_dot_radix_literals_are_allowed(self) -> None:
        result = compile_source(':mode = |strict|\na:radix = %-.3\nb:radix = %+.1\nc:radix = %.1')
        self.assertEqual([], result.errors)

    def test_core_preserves_reserved_scalar_generics(self) -> None:
        result = compile_source("a:n<string> = 3")
        self.assertEqual([], result.errors)
        self.assertEqual("n<string>", result.events[0]["datatype"])

    def test_profiles_own_datatype_adornment_rules(self) -> None:
        fixtures = json.loads((Path(__file__).resolve().parents[3] / "test-fixtures/gp-datatype-generics.json").read_text())
        revised = {case["id"]: case for case in json.loads((Path(__file__).resolve().parents[3] / "test-fixtures/gp-datatype-generics-tagged-nodes.json").read_text())}
        fixtures = [revised.get(case["id"], case) for case in fixtures]
        for fixture in fixtures:
            source = fixture["source"]
            with self.subTest(source=source):
                core = compile_source(source, CompileOptions(target="legacy"))
                self.assertEqual([], core.errors)
                for profile in ("set.to.eleven.v1", "aeon.gp.profile.v1"):
                    expected = [] if profile == "set.to.eleven.v1" else fixture["errors"]
                    for selected in (
                        compile_source(source, CompileOptions(target="legacy", profile=profile)),
                        compile_source(f'aeon:profile="{profile}"\n{source}', CompileOptions(target="legacy")),
                    ):
                        self.assertEqual(expected, [{"code": e.code, "path": e.path} for e in selected.errors])
                        if expected:
                            self.assertEqual([], selected.events)

    def test_gp_checks_unicode_names_in_nested_datatype_descriptors(self) -> None:
        options = CompileOptions(profile="aeon.gp.profile.v1")
        for label in ("French", "Français", "Étage_٢"):
            for source, code in (
                (f'a:string<{label}> = "hello"', "PROFILE_DATATYPE_GENERIC_NOT_ALLOWED"),
                (f'<a:pair<{label}>>', "DATATYPE_LITERAL_MISMATCH"),
            ):
                with self.subTest(source=source):
                    self.assertEqual([], compile_source(source).errors)
                    self.assertEqual(
                        [(code, "$.a")],
                        [(error.code, error.path) for error in compile_source(source, options).errors],
                    )
            self.assertEqual([], compile_source(f'duration:symbol<{label}> = |1min|', options).errors)

    def test_test_profile_uses_core_syntax_limits_and_literal_family_validation(self) -> None:
        options = CompileOptions(profile="set.to.eleven.v1", max_generic_arguments=1)
        for source, code in (
            ('a:symbol<1> = |approved|', "SYNTAX_ERROR"),
            ('a:string<Locale>["en", "AU"] = "hello"', "CLARIFIER_VALUES_EXCEEDED"),
            ('a:string<Language, Region> = "hello"', "GENERIC_ARGUMENTS_EXCEEDED"),
            (':mode = |strict|\na:node<radix[2]> = 1', "DATATYPE_LITERAL_MISMATCH"),
        ):
            with self.subTest(source=source):
                result = compile_source(source, options)
                self.assertEqual([code], [e.code for e in result.errors])
                self.assertEqual([], result.events)

        result = compile_source(
            ':profile="aeon.gp.profile.v1"\na:string<Locale>["en", 9007199254740993] = "hello"',
            CompileOptions(profile="set.to.eleven.v1", max_clarifier_values=2),
        )
        self.assertEqual([], result.errors)
        self.assertEqual('string<Locale>["en", 9007199254740993]', result.events[0]["datatype"])

    def test_parameterized_object_and_node_claims_are_preserved(self) -> None:
        result = compile_source(
            'scores:object<number> = { alice:number = 10 }\n<doc:node<html>>\n<child:node<node>>\nmissing:null<number> = !none\nbad:nan<number> = NaN\nfast:infinity<speedofmass> = Infinity'
        )
        self.assertEqual([], result.errors)
        self.assertEqual("object<number>", result.events[0]["datatype"])
        self.assertEqual("node<html>", result.events[2]["datatype"])
        self.assertEqual("node<node>", result.events[3]["datatype"])
        self.assertEqual("null<number>", result.events[4]["datatype"])
        self.assertEqual("nan<number>", result.events[5]["datatype"])
        self.assertEqual("infinity<speedofmass>", result.events[6]["datatype"])

    def test_core_preserves_reserved_child_datatypes_in_binding_node_claims(self) -> None:
        result = compile_source("<tag:node<string>>")
        self.assertEqual([], result.errors)
        self.assertEqual("node<string>", result.events[0]["datatype"])

    def test_reserved_datatype_clarifiers_are_preserved_without_core_meaning(self) -> None:
        result = compile_source(
            ':mode = |strict|\n'
            "a:n[10] = 22\n"
            'b:string[333] = "hello world"\n'
            "r:radix2[4] = %111"
        )
        self.assertEqual([], result.errors)
        self.assertEqual("n[10]", result.events[0]["datatype"])
        self.assertEqual("string[333]", result.events[1]["datatype"])
        self.assertEqual("radix2[4]", result.events[2]["datatype"])

    def test_gp_profile_rejects_disallowed_datatype_clarifiers(self) -> None:
        result = compile_source('aeon:profile = "aeon.gp.profile.v1"\na:n[3] = 3', CompileOptions(target="legacy"))
        self.assertEqual([], result.events)
        self.assertEqual(["PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED"], [error.code for error in result.errors])

    def test_gp_profile_allows_custom_clarifiers_for_separator_and_radix_literals(self) -> None:
        result = compile_source(
            'aeon:profile = "aeon.gp.profile.v1"\n'
            'version:ver["."] = ^1.2.0\n'
            'separator_numeric:custom[2] = ^a2a\n'
            'radix_numeric:bits[2] = %10101\n'
            'radix_string:bits["binary"] = %10101\n',
            CompileOptions(target="legacy", mode="strict", datatype_policy="allow_custom"),
        )
        self.assertEqual([], result.errors)
        body_events = [event for event in result.events if event["sourcePlane"] == "body"]
        self.assertEqual(
            ['ver["."]', "custom[2]", "bits[2]", 'bits["binary"]'],
            [event["datatype"] for event in body_events],
        )

    def test_gp_profile_rejects_custom_clarifiers_for_other_literal_families(self) -> None:
        result = compile_source(
            'aeon:profile = "aeon.gp.profile.v1"\nvalue:custom["."] = "1.2.0"\n',
            CompileOptions(target="legacy", mode="strict", datatype_policy="allow_custom"),
        )
        self.assertEqual([], result.events)
        self.assertEqual("PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED", result.errors[0].code)

    def test_gp_profile_validates_radix_datatype_clarifiers(self) -> None:
        result = compile_source('aeon:profile = "aeon.gp.profile.v1"\nb:radix["hello"] = %01', CompileOptions(target="legacy"))
        self.assertEqual([], result.events)
        self.assertIn(result.errors[0].code, {"PROFILE_DATATYPE_CLARIFIER_INVALID", "SYNTAX_ERROR"})

    def test_gp_profile_allows_encoding_name_clarifiers(self) -> None:
        for datatype in ("encoding", "inline", "embed"):
            with self.subTest(datatype=datatype):
                result = compile_source(f'aeon:profile = "aeon.gp.profile.v1"\ncode:{datatype}["base58"] = &FFF', CompileOptions(target="legacy"))
                self.assertEqual([], result.errors)

    def test_gp_profile_rejects_invalid_encoding_name_clarifiers(self) -> None:
        result = compile_source('aeon:profile = "aeon.gp.profile.v1"\ncode:encoding[58] = &FFF', CompileOptions(target="legacy"))
        self.assertEqual([], result.events)
        self.assertEqual(["PROFILE_DATATYPE_CLARIFIER_INVALID"], [error.code for error in result.errors])

    def test_gp_profile_option_enables_datatype_clarifier_validation(self) -> None:
        result = compile_source("a:n[3] = 3", CompileOptions(profile="aeon.gp.profile.v1"))
        self.assertEqual([], result.events)
        self.assertEqual(["PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED"], [error.code for error in result.errors])

    def test_reserved_object_aliases_allowed_in_strict_mode(self) -> None:
        for datatype in ("object", "obj", "envelope", "o"):
            with self.subTest(datatype=datatype):
                source = f':mode = |strict|\nvalue:{datatype} = {{ answer:number = 42 }}'
                result = compile_source(source)
                self.assertEqual([], result.errors)
                self.assertEqual(datatype, result.events[0]["datatype"])
                self.assertEqual("ObjectNode", result.events[0]["value"]["type"])

    def test_reserved_separator_aliases_allowed_in_strict_mode(self) -> None:
        for datatype in ("sep",):
            with self.subTest(datatype=datatype):
                source = f':mode = |strict|\nvalue:{datatype}["|"] = ^a|b'
                result = compile_source(source)
                self.assertEqual([], result.errors)
                self.assertEqual(f'{datatype}["|"]', result.events[0]["datatype"])
                self.assertEqual("SeparatorLiteral", result.events[0]["value"]["type"])

    def test_symbol_literals_are_inferred_and_preserve_decoded_payload(self) -> None:
        result = compile_source(r"stage = |this has \| spaces|")
        self.assertEqual([], result.errors)
        self.assertEqual("SymbolicLiteral", result.events[0]["value"]["type"])
        self.assertEqual("this has | spaces", result.events[0]["value"]["value"])
        self.assertEqual(r"|this has \| spaces|", result.events[0]["value"]["raw"])

    def test_symbol_datatype_is_reserved_in_strict_mode(self) -> None:
        result = compile_source(':mode = |strict|\nstage:symbol = |approved|')
        self.assertEqual([], result.errors)
        self.assertEqual("SymbolicLiteral", result.events[0]["value"]["type"])

    def test_symbol_payload_obeys_the_string_codepoint_limit(self) -> None:
        result = compile_source("stage = |xy|", CompileOptions(max_string_codepoints=1))
        self.assertEqual(["MAX_STRING_CODEPOINTS_EXCEEDED"], [error.code for error in result.errors])

    def test_symbol_literals_are_nonempty_and_single_line(self) -> None:
        for source in ("stage = ||", "stage = |first\nsecond|", "stage = |first\rsecond|"):
            with self.subTest(source=source):
                result = compile_source(source)
                self.assertEqual([], result.events)
                self.assertNotEqual([], result.errors)

    def test_symbol_datatype_rejects_string_literal(self) -> None:
        result = compile_source(':mode = |strict|\nstage:symbol = "approved"')
        self.assertEqual(["DATATYPE_LITERAL_MISMATCH"], [error.code for error in result.errors])

    def test_gp_symbol_datatype_rejects_clarifiers(self) -> None:
        result = compile_source('aeon:profile = "aeon.gp.profile.v1"\nstage:symbol["state"] = |approved|', CompileOptions(target="legacy"))
        self.assertEqual(["PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED"], [error.code for error in result.errors])

        custom = compile_source(
            'aeon:profile = "aeon.gp.profile.v1"\nstage:status["state"] = |approved|',
            CompileOptions(target="legacy", mode="strict", datatype_policy="allow_custom"),
        )
        self.assertEqual(["PROFILE_DATATYPE_CLARIFIER_NOT_ALLOWED"], [error.code for error in custom.errors])

    def test_unquoted_slash_separator_clarifiers_are_rejected(self) -> None:
        result = compile_source(':mode = |strict|\nvalue:sep[/] = ^000.000')
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])

    def test_reserved_caret_separator_clarifiers_are_allowed(self) -> None:
        result = compile_source(':mode = |strict|\nleft:sep["^"] = ^a^b\nright:sep["^"] = ^a^b')
        self.assertEqual([], result.errors)
        self.assertEqual('sep["^"]', result.events[0]["datatype"])
        self.assertEqual('sep["^"]', result.events[1]["datatype"])

    def test_infinity_datatype_is_allowed_in_typed_modes(self) -> None:
        result = compile_source(':mode = |strict|\nlimit:infinity = Infinity')
        self.assertEqual([], result.errors)
        self.assertEqual("InfinityLiteral", result.events[0]["value"]["type"])

    def test_nan_datatype_is_allowed_in_typed_modes(self) -> None:
        result = compile_source(':mode = |strict|\nvalue:nan = NaN')
        self.assertEqual([], result.errors)
        self.assertEqual("NaNLiteral", result.events[0]["value"]["type"])

    def test_null_datatype_is_allowed_in_typed_modes(self) -> None:
        result = compile_source(':mode = |strict|\nvalue:null = !none\nreason:null = !"postponed"')
        self.assertEqual([], result.errors)
        self.assertEqual("NullLiteral", result.events[0]["value"]["type"])
        self.assertEqual("NullLiteral", result.events[1]["value"]["type"])

    def test_not_set_null_sentinel_is_allowed_in_typed_modes(self) -> None:
        result = compile_source(':mode = |strict|\nvalue:null = !notSet')
        self.assertEqual([], result.errors)
        self.assertEqual("NullLiteral", result.events[0]["value"]["type"])
        self.assertEqual("notSet", result.events[0]["value"]["value"])

    def test_number_datatype_rejects_infinity_literal(self) -> None:
        result = compile_source(':mode = |strict|\nlimit:number = Infinity')
        self.assertEqual(["DATATYPE_LITERAL_MISMATCH"], [error.code for error in result.errors])

    def test_number_datatype_rejects_nan_literal(self) -> None:
        result = compile_source(':mode = |strict|\nvalue:number = NaN')
        self.assertEqual(["DATATYPE_LITERAL_MISMATCH"], [error.code for error in result.errors])

    def test_null_datatype_rejects_number_literal(self) -> None:
        result = compile_source(':mode = |strict|\nvalue:null = 0')
        self.assertEqual(["DATATYPE_LITERAL_MISMATCH"], [error.code for error in result.errors])

    def test_removed_reserved_aliases_are_rejected_in_strict_mode(self) -> None:
        cases = (
            ("localdatetime", "2026-03-11T10:30:00Z"),
            ("radix10", "%123"),
        )
        for datatype, literal in cases:
            with self.subTest(datatype=datatype):
                source = f':mode = |strict|\nvalue:{datatype} = {literal}'
                result = compile_source(source)
                self.assertEqual(["CUSTOM_DATATYPE_NOT_ALLOWED"], [error.code for error in result.errors])

    def test_invalid_lowercase_t_temporals_are_rejected(self) -> None:
        cases = (
            "dt:datetime = 2007-01-02t10:10:25",
            "z:wtc = 2007-01-02t10:10:25Z&Australia/Melbourne",
        )
        for source in cases:
            with self.subTest(source=source):
                result = compile_source(f':mode = |strict|\n{source}')
                self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])

    def test_wtc_accepts_common_references_with_dash_plus_and_decimal_points(self) -> None:
        cases = (
            "z:wtc = 2025-01-01T09Z&America/Port-au-Prince",
            "z:wtc = 2025-01-01T09Z&GB-Eire",
            "z:wtc = 2025-01-01T09Z&Etc/GMT-1",
            "z:wtc = 2025-01-01T09Z&Etc/GMT+1",
            "z:wtc = 2035-01-01T09:00&-36.7590183/144.2826718",
            "z:wtc = 2026-01-01T09:10:00+01:00&+/Antarctica/Elisabeth",
            "z:wtc = 2026-01-01T09:10:10&TAI",
            "z:wtc = 2026-01-01T09:10:10&UT1",
            "z:wtc = 2026-01-01T09:10:10&TT",
            "z:wtc = 2026-01-01T09:10:10&GPS",
        )
        for source in cases:
            with self.subTest(source=source):
                result = compile_source(source)
                self.assertEqual([], result.errors)

    def test_hour_only_datetime_bounds_with_suffixes(self) -> None:
        for date in ("2024-", "2024-02", "2024-02-29"):
            for suffix in ("", "Z", "+01:00", "&A"):
                for hour in ("00", "23", "24", "99"):
                    with self.subTest(date=date, suffix=suffix, hour=hour):
                        result = compile_source(f"v = {date}T{hour}{suffix}")
                        self.assertEqual(int(hour) > 23, bool(result.errors))

    def test_temporal_fields_and_contexts_require_ascii(self) -> None:
        for literal in ("111١-", "1111-1١", "1111-11-1١", "1١:", "11:1١",
                        "11:11:1١", "11:11:11.١", "1111-T1١", "1111-T11+1١:11",
                        "1111-T11&Aé", "1111-T11&A١"):
            with self.subTest(literal=literal):
                self.assertTrue(compile_source(f"v = {literal}").errors)

    def test_temporal_fraction_leap_second_and_year_boundaries(self) -> None:
        accepted = (
            "t:time = 23:59:59.340000",
            "leap:time = 23:59:60.5",
            "utc:datetime = 2016-12-31T23:59:60Z",
            "west:datetime = 2016-12-31T18:59:60-05:00",
            "east:datetime = 2017-01-01T12:59:60+13:00",
            "zone:wtc = 2017-01-01T10:59:60+11:00&Australia/Melbourne",
            "lower:date = 0001-01-01",
            "upper:date = 9999-12-31",
            "year:date = 2024-",
            "month:date = 2024-02",
            "year_tick:datetime = 2024-T10:10:00",
            "month_tick:datetime = 2024-12T10:10:00Z",
            "year_zone:wtc = 2024-T10:10:00&Europe",
            "month_zone:wtc = 2024-12T10:&Europe",
        )
        for source in accepted:
            with self.subTest(source=source):
                result = compile_source(source)
                self.assertEqual([], result.errors)
                self.assertIn(source.split(" = ", 1)[1], result.events[0]["value"]["raw"])

        rejected = (
            ("t:time = 23:59:61", "INVALID_TIME"),
            ("t:time = 23:59:59.", "INVALID_TIME"),
            ("date:date = 0000-01-01", "INVALID_DATE"),
            ("date:date = 0000-", "INVALID_DATE"),
            ("date:date = 2024-00", "INVALID_DATE"),
            ("date:date = 2024-13", "INVALID_DATE"),
            ("date:date = 2024-2", "INVALID_DATE"),
            ("date:datetime = 0000-T10:10", "INVALID_DATETIME"),
            ("date:datetime = 2024-00T10:10", "INVALID_DATETIME"),
            ("date:datetime = 2024-13T10:10", "INVALID_DATETIME"),
            ("date:datetime = 2024-2T10:10", "INVALID_DATETIME"),
        )
        for source, code in rejected:
            with self.subTest(source=source):
                result = compile_source(source)
                self.assertEqual([code], [error.code for error in result.errors])

    def test_wtc_still_rejects_invalid_slash_placement(self) -> None:
        cases = (
            "z:wtc = 2025-01-01T09Z&/",
            "z:wtc = 2025-01-01T09Z&Europe//Brussels",
            "z:wtc = 2025-01-01T09Z&Europe/Belgium/",
        )
        for source in cases:
            with self.subTest(source=source):
                result = compile_source(source)
                self.assertEqual(["INVALID_DATETIME"], [error.code for error in result.errors])

    def test_wtc_requires_exact_lowercase_local_reference(self) -> None:
        for reference in ("Local", "LOCAL"):
            with self.subTest(reference=reference):
                result = compile_source(f"z:wtc = 2025-01-01T09Z&{reference}")
                self.assertEqual(["INVALID_DATETIME"], [error.code for error in result.errors])

    def test_strict_mode_rejects_non_node_inline_node_head_datatypes(self) -> None:
        result = compile_source('aeon:mode = "strict"\n<widget:contact("x")>', CompileOptions(target="legacy"))
        self.assertEqual(["INVALID_NODE_DATATYPE"], [error.code for error in result.errors])

    def test_strict_mode_allows_node_inline_node_head_datatype(self) -> None:
        result = compile_source(':mode = |strict|\n<widget:node("x")>')
        self.assertEqual([], result.errors)

    def test_strict_mode_accepts_embed_and_inline_as_reserved_encoding_aliases(self) -> None:
        for datatype in ("embed", "inline"):
            with self.subTest(datatype=datatype):
                result = compile_source(f':mode = |strict|\npayload:{datatype} = &QmFzZTY0IQ==')
                self.assertEqual([], result.errors)

    def test_transport_mode_allows_custom_inline_node_head_datatype(self) -> None:
        result = compile_source(':mode = |transport|\n<widget:pair("x", "y")>')
        self.assertEqual([], result.errors)

    def test_custom_mode_allows_custom_inline_node_head_datatype(self) -> None:
        result = compile_source(':mode = |custom|\n<widget:pair("x", "y")>')
        self.assertEqual([], result.errors)

    def test_parameterized_node_head_claims_are_preserved_without_core_enforcement(self) -> None:
        result = compile_source(
            ':mode = |strict|\n<title:node<string>(<span("hello")>)>'
        )
        self.assertEqual([], result.errors)
        node_value = result.events[0]["value"]
        self.assertEqual("node", node_value["datatype"]["name"])
        self.assertEqual(["string"], node_value["datatype"]["genericArgs"])

    def test_core_preserves_generic_inline_node_head_datatypes(self) -> None:
        result = compile_source('<widget:pair<int32,string>["x"]("x")>')
        self.assertEqual([], result.errors)
        datatype = result.events[0]["value"]["datatype"]
        self.assertEqual("pair", datatype["name"])
        self.assertEqual(["int32", "string"], datatype["genericArgs"])
        self.assertEqual(["x"], datatype["clarifiers"])

    def test_core_allows_scalar_values_for_generic_custom_datatypes(self) -> None:
        result = compile_source(':mode = |custom|\na:custom<custom> = 0')
        self.assertEqual([], result.errors)

    def test_custom_mode_allows_list_and_tuple_values_for_generic_custom_datatypes(self) -> None:
        list_result = compile_source(':mode = |custom|\nb:custom<custom> = [2]')
        self.assertEqual([], list_result.errors)

        tuple_result = compile_source(':mode = |custom|\nc:custom<custom> = (2)')
        self.assertEqual([], tuple_result.errors)

    def test_custom_mode_allows_scalar_values_for_clarified_custom_datatypes(self) -> None:
        radix_like_result = compile_source(':mode = |custom|\nd:custom[3] = 3')
        self.assertEqual([], radix_like_result.errors)

        separator_like_result = compile_source(':mode = |custom|\ne:custom["."] = 3')
        self.assertEqual([], separator_like_result.errors)

    def test_custom_mode_allows_custom_radix_base_between_2_and_64(self) -> None:
        result = compile_source(':mode = |custom|\ns:custom[2] = %111')
        self.assertEqual([], result.errors)

    def test_custom_mode_allows_numeric_clarifiers_outside_core_radix_meaning(self) -> None:
        result = compile_source(':mode = |custom|\ns:custom[1] = %111')
        self.assertEqual([], result.errors)

    def test_custom_mode_allows_string_clarifiers_for_radix_literals(self) -> None:
        result = compile_source(':mode = |custom|\ns:custom["."] = %111')
        self.assertEqual([], result.errors)

    def test_custom_mode_rejects_multi_bracket_custom_clarifier_list(self) -> None:
        result = compile_source(':mode = |custom|\ns:custom[1][2] = %111')
        self.assertNotEqual([], result.errors)

    def test_custom_mode_allows_custom_separator_bindings_with_clarifiers(self) -> None:
        separator_result = compile_source(':mode = |custom|\ng:custom["."] = ^1.1.1')
        self.assertEqual([], separator_result.errors)

        ambiguous_result = compile_source(':mode = |custom|\nh:custom[1] = ^1.1.1')
        self.assertEqual([], ambiguous_result.errors)

    def test_custom_mode_allows_generic_custom_datatypes_with_clarifiers(self) -> None:
        result = compile_source(':mode = |custom|\na:custom<custom>["."] = [2]')
        self.assertEqual([], result.errors)

    def test_custom_mode_ignores_angle_brackets_inside_clarifiers(self) -> None:
        self.assertTrue(datatype_has_generic_args("custom<custom>"))
        self.assertFalse(datatype_has_generic_args('custom["<", ">"]'))

    def test_separator_literals_terminate_before_comments_resume(self) -> None:
        result = compile_source('g:sep["|"] = ^aaa // d')
        self.assertEqual([], result.errors)
        self.assertEqual("SeparatorLiteral", result.events[0]["value"]["type"])
        self.assertEqual("^aaa", result.events[0]["value"]["raw"])

    def test_missing_attribute_reference(self) -> None:
        result = compile_source("a = 1\nv = ~a.@.ns")
        self.assertEqual(["MISSING_REFERENCE_TARGET"], [error.code for error in result.errors])

    def test_nested_attribute_reference_allows_raised_depth(self) -> None:
        result = compile_source("a@{b@{c=3}=2} = 1\nv = ~a.@.b.@.c", CompileOptions(max_attribute_depth=8))
        self.assertEqual([], result.errors)

    def test_nested_attribute_heads_fail_at_default_depth(self) -> None:
        result = compile_source("a@{b@{c=3}=2} = 1")
        self.assertEqual(["ATTRIBUTE_DEPTH_EXCEEDED"], [error.code for error in result.errors])

    def test_forward_reference(self) -> None:
        result = compile_source('v = ~a.@.ns\na@{ns="alto.v1"} = 1')
        self.assertEqual(["FORWARD_REFERENCE"], [error.code for error in result.errors])

    def test_late_structured_header_is_rejected(self) -> None:
        result = compile_source('app:object = {\n  name:string = "playground"\n}\naeon:header = {\n  mode:string = "strict"\n}', CompileOptions(target="legacy"))
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])

    def test_recovery_keeps_typed_body_bindings_after_a_late_structured_header(self) -> None:
        for datatype in ("yes", "string"):
            with self.subTest(datatype=datatype):
                source = (
                    'first = 1\naeon:header = {version = "1"}\n'
                    f'aeon:{datatype} = "body"\nlast = 2'
                )
                result = compile_source(source, CompileOptions(target="legacy", recovery=True))
                self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])
                self.assertEqual(
                    [("$.first", None, "body"), ("$.aeon", datatype, "body"), ("$.last", None, "body")],
                    [(event["path"], event["datatype"], event["sourcePlane"]) for event in result.events],
                )
                rejected = compile_source(source, CompileOptions(target="legacy"))
                self.assertEqual(["SYNTAX_ERROR"], [error.code for error in rejected.errors])
                self.assertEqual([], rejected.events)

    def test_literal_word_shorthand_header_keeps_a_distinct_source_plane(self) -> None:
        result = compile_source(
            'aeon\n:\nyes = "header"\n'
            '"aeon:yes":string = "body"',
            CompileOptions(target="legacy", mode="strict"),
        )
        self.assertEqual([], result.errors)
        self.assertEqual(["yes"], result.header["order"])
        self.assertEqual(
            [('$.<"aeon">.yes', "header", "header"), ('$.["aeon:yes"]', "body", "body")],
            [(event["path"], event["sourcePlane"], event["value"]["value"]) for event in result.internal_events],
        )

    def test_literal_word_with_generic_arguments_is_a_body_datatype(self) -> None:
        result = compile_source('aeon:yes<string> = "body"')
        self.assertEqual([], result.errors)
        self.assertIsNone(result.header)
        self.assertEqual(
            [("$.aeon", "yes<string>", "body")],
            [(event["path"], event["datatype"], event["sourcePlane"]) for event in result.events],
        )

    def test_mixed_structured_and_shorthand_headers_are_rejected(self) -> None:
        for field in ("mode", "true"):
            with self.subTest(field=field):
                result = compile_source(
                    f'aeon:header = {{ mode = "strict" }}\naeon:{field} = "strict"\nvalue:number = 1', CompileOptions(target="legacy")
                )
                self.assertEqual(["HEADER_CONFLICT"], [error.code for error in result.errors])
                self.assertEqual(
                    "Header conflict: cannot use both structured header (aeon:header) and shorthand header fields",
                    result.errors[0].message,
                )

    def test_structured_header_allows_whitespace_and_newlines_around_colon(self) -> None:
        result = compile_source(
            'aeon\n:\nheader /# #/= /# #/{\n'
            '  mode:\nstring = "strict"\n'
            '  encoding:string = "utf-8"\n'
            '}',
            CompileOptions(target="legacy", max_separator_depth=8),
        )
        self.assertEqual([], result.errors)
        self.assertEqual([], result.events)
        self.assertEqual(
            ['$.<"aeon">.encoding', '$.<"aeon">.mode'],
            sorted(event["path"] for event in (result.internal_events or [])),
        )

    def test_shebang_allows_second_line_host_directive(self) -> None:
        result = compile_source('#!/usr/bin/env aeon\n//! format:aeon.test.v1\nvalue:number = 1')
        self.assertEqual([], result.errors)
        self.assertEqual(["$.value"], [event["path"] for event in result.events])

    def test_shebang_is_rejected_when_not_on_first_line(self) -> None:
        result = compile_source('value:number = 1\n#!/usr/bin/env aeon')
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])

    def test_leading_bom_is_accepted(self) -> None:
        result = compile_source("\ufeffvalue:number = 1")
        self.assertEqual([], result.errors)
        self.assertEqual(["$.value"], [event["path"] for event in result.events])
        self.assertEqual(1, result.events[0]["span"]["start"]["offset"])

    def test_leading_bom_before_shebang_and_host_directive_is_accepted(self) -> None:
        result = compile_source("\ufeff#!/usr/bin/env aeon\n//! format:aeon.test.v1\nvalue:number = 1")
        self.assertEqual([], result.errors)
        self.assertEqual(["$.value"], [event["path"] for event in result.events])

    def test_non_leading_bom_is_rejected(self) -> None:
        result = compile_source('value = "\ufeffx"\nnext = \ufeff1')
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])

    def test_unterminated_string_uses_dedicated_code_and_aligned_message(self) -> None:
        result = compile_source('a = 1\nb = "unterminated')
        self.assertEqual(["UNTERMINATED_STRING"], [error.code for error in result.errors])
        self.assertEqual('Unterminated string literal (started with ")', result.errors[0].message)

    def test_separator_literal_quoted_segment_rejects_carriage_return(self) -> None:
        result = compile_source('a:sep = ^"a' + '\r' + 'b"')
        self.assertGreaterEqual(len(result.errors), 1)
        self.assertEqual("UNTERMINATED_STRING", result.errors[0].code)

    def test_out_of_range_braced_unicode_escape_fails_closed(self) -> None:
        result = compile_source(r'value = "\u{110000}"')
        self.assertEqual(["INVALID_ESCAPE"], [error.code for error in result.errors])
        self.assertEqual("Invalid unicode escape", result.errors[0].message)

    def test_braced_unicode_surrogate_escape_fails_closed(self) -> None:
        for source in (
            r'value = "\u{D800}"',
            r'value = "\u{DFFF}"',
            r'value = "\u{D800}\uDC00"',
        ):
            with self.subTest(source=source):
                result = compile_source(source)
                self.assertEqual(["INVALID_ESCAPE"], [error.code for error in result.errors])
                self.assertEqual("Invalid unicode escape", result.errors[0].message)

    def test_strict_mode_untyped_toggle_uses_aligned_message(self) -> None:
        result = compile_source(':mode = |strict|\ndebug = yes')
        self.assertEqual(["UNTYPED_TOGGLE_LITERAL"], [error.code for error in result.errors])
        self.assertEqual(
            "Untyped toggle literal in typed mode: '$.debug' requires ':toggle' type annotation",
            result.errors[0].message,
        )

    def test_nested_binding_attribute_reference(self) -> None:
        result = compile_source("a = [{x@{b=0}=1}]\nv = ~a[0].x.@.b")
        self.assertEqual([], result.errors)
        self.assertEqual(["$.a", "$.a[0]", "$.a[0].x", "$.v"], [event["path"] for event in result.events])

    def test_nested_binding_reference_uses_nested_source_path(self) -> None:
        result = compile_source('a:o = {\n  a:string = "hello"\n  b:string = ~a.a\n}')
        self.assertEqual([], result.errors)
        self.assertEqual(["$.a", "$.a.a", "$.a.b"], [event["path"] for event in result.events])

    def test_generic_depth_is_enforced_by_default(self) -> None:
        result = compile_source('t:tuple<tuple<tuple<n, n>, n>, n> = (((1,2),3),4)')
        self.assertEqual(["GENERIC_DEPTH_EXCEEDED"], [error.code for error in result.errors])

    def test_generic_depth_allows_nested_generics_at_limit(self) -> None:
        result = compile_source(
            't:tuple<tuple<n, n>, tuple<n, n>> = ((1,2),(1,2))',
            CompileOptions(max_generic_depth=2),
        )
        self.assertEqual([], result.errors)
        paths = [event["path"] for event in result.events]
        self.assertIn("$.t", paths)
        self.assertIn("$.t[0]", paths)
        self.assertIn("$.t[1]", paths)

    def test_structural_newlines_inside_generic_and_separator_boundaries_are_accepted(self) -> None:
        result = compile_source(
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
        self.assertEqual('sep["x"]', result.events[0]["datatype"])
        self.assertEqual("list<n>", result.events[1]["datatype"])

    def test_reference_path_is_preserved_structurally(self) -> None:
        result = compile_source('a@{meta = { "x.y" = 1 }} = 0\nv = ~a.@.meta.["x.y"]')
        self.assertEqual([], result.errors)
        reference_value = result.events[1]["value"]
        self.assertEqual(
            ["a", {"type": "attr", "key": "meta"}, "x.y"],
            reference_value["path"],
        )

    def test_max_input_bytes_fails_closed(self) -> None:
        result = compile_source('value:string = "' + ("x" * 4096) + '"', CompileOptions(max_input_bytes=128))
        self.assertEqual(["INPUT_SIZE_EXCEEDED"], [error.code for error in result.errors])
        self.assertEqual([], result.events)

    def test_max_events_fails_closed(self) -> None:
        result = compile_source("a = 1\nb = 2", CompileOptions(max_events=1))
        self.assertEqual(["EVENT_COUNT_EXCEEDED"], [error.code for error in result.errors])
        self.assertEqual([], result.events)

    def test_portability_warnings_for_elevated_policy_floors(self) -> None:
        result = compile_source(
            "a = 1",
            CompileOptions(
                max_attribute_depth=9,
                max_separator_depth=9,
                max_generic_depth=9,
                max_nesting_depth=65,
                max_events=100_001,
            ),
        )
        self.assertEqual([], result.errors)
        self.assertEqual(
            [
                "AEON_NON_PORTABLE_POLICY_DEPTH",
                "AEON_NON_PORTABLE_POLICY_DEPTH",
                "AEON_NON_PORTABLE_POLICY_DEPTH",
                "AEON_NON_PORTABLE_CONTAINER_NESTING_DEPTH",
                "AEON_NON_PORTABLE_EVENT_BUDGET",
            ],
            [warning["code"] for warning in result.warnings],
        )
        self.assertEqual([8, 8, 8, 64, 100_000], [warning["portableFloor"] for warning in result.warnings])

    def test_exponent_underscore_is_accepted(self) -> None:
        result = compile_source("value:number = 3e3_3")
        self.assertEqual([], [error.code for error in result.errors])

    def test_zero_mantissa_exponents_are_accepted(self) -> None:
        result = compile_source("a:number = 0e0\nb:number = +0e2\nc:number = -0e-2")
        self.assertEqual([], [error.code for error in result.errors])

    def test_invalid_exponent_underscore_boundaries_are_rejected(self) -> None:
        result = compile_source("value:number = 3e_3")
        self.assertEqual(["INVALID_NUMBER"], [error.code for error in result.errors])

    def test_leading_zero_exponent_mantissas_are_rejected(self) -> None:
        result = compile_source("value:number = 00e2")
        self.assertEqual(["INVALID_NUMBER"], [error.code for error in result.errors])

    def test_attribute_datatype_mismatch_is_rejected(self) -> None:
        result = compile_source("b@{n:string=3}:n = 3")
        self.assertEqual(["DATATYPE_LITERAL_MISMATCH"], [error.code for error in result.errors])

    def test_typed_attributes_check_terminal_kind_of_reference_chains(self) -> None:
        result = compile_source(
            ':mode = |transport|\n'
            'target:list = [1]\n'
            'alias:list = ~>target\n'
            'item@{first:list = ~>alias, second:list = ~item.@.first, third:list = ~>item.@.second}:number = 1'
        )
        self.assertEqual([], [str(error) for error in result.errors])
        item = next(event for event in result.internal_events if event["path"] == "$.item")
        attributes = item["annotations"]
        self.assertEqual("PointerReference", attributes["first"]["value"]["type"])
        self.assertEqual("CloneReference", attributes["second"]["value"]["type"])
        self.assertEqual("PointerReference", attributes["third"]["value"]["type"])

    def test_attribute_reference_chain_mismatch_reports_terminal_kind(self) -> None:
        result = compile_source(
            ':mode = |transport|\n'
            'target:list = [1]\n'
            'alias:list = ~>target\n'
            'item@{value:number = ~>alias}:number = 1'
        )
        self.assertEqual([], result.events)
        self.assertEqual(["DATATYPE_LITERAL_MISMATCH"], [error.code for error in result.errors])
        self.assertEqual(
            "Datatype/literal mismatch at '$.item.@.value': datatype ':number' expects NumberLiteral, got ListNode",
            str(result.errors[0]),
        )

    def test_attribute_reference_chains_reuse_terminal_values(self) -> None:
        count = 64
        for datatype, expected_lookups in (("number", count), ("applicationLabel", 0)):
            with self.subTest(datatype=datatype):
                entries = []
                for index in range(count):
                    target = "target" if index == 0 else f"item.@.a{index - 1}"
                    entries.append(f"a{index}:{datatype} = ~>{target}")
                source = "target:number = 7\nitem@{" + ", ".join(entries) + "}:number = 1"
                with patch("aeon.core.resolve_reference_value", wraps=resolve_reference_value) as lookup:
                    result = compile_source(source)
                self.assertEqual([], result.errors)
                self.assertEqual(expected_lookups, lookup.call_count)

    def test_strict_mode_rejects_untyped_attribute_entries(self) -> None:
        result = compile_source(':mode = |strict|\nb@{n=3}:n = 3')
        self.assertIn("UNTYPED_VALUE_IN_STRICT_MODE", [error.code for error in result.errors])
        self.assertIn("$.b.@.n", [error.path for error in result.errors])

    def test_strict_mode_accepts_typed_attribute_entries(self) -> None:
        result = compile_source(':mode = |strict|\nb@{n:number=3}:n = 3')
        self.assertEqual([], result.errors)

    def test_singleton_tuple_literal_is_accepted(self) -> None:
        result = compile_source("aa:tuple<string> = (3)")
        self.assertEqual([], [error.code for error in result.errors])

    def test_singleton_tuple_literal_with_trailing_comma_is_accepted(self) -> None:
        result = compile_source("aa:tuple<string> = (3,)")
        self.assertEqual([], result.errors)

    def test_triple_alias_accepts_tuple_literals(self) -> None:
        result = compile_source(':mode = |strict|\nedge:triple<string, string, string> = ("a", "b", "c")')
        self.assertEqual([], result.errors)

    def test_decimal_alias_accepts_radix_literals(self) -> None:
        result = compile_source(':mode = |strict|\nprice:decimal = %19.9900')
        self.assertEqual([], result.errors)

    def test_empty_separator_literal_is_rejected(self) -> None:
        result = compile_source("blue:sep = ^")
        self.assertNotEqual([], result.errors)

    def test_separator_literals_accept_quoted_segments_with_spaces_and_punctuation(self) -> None:
        result = compile_source('value:sep["|"] = ^"hello world"|"this, [is] fine"')
        self.assertEqual([], result.errors)
        self.assertEqual('"hello world"|"this, [is] fine"', result.events[0]["value"]["value"])

    def test_separator_literals_reject_raw_spaces(self) -> None:
        result = compile_source("<n:node(^aaa bbb)>")
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])

    def test_separator_literals_reject_raw_slashes(self) -> None:
        result = compile_source('blue:sep["|"] = ^root/main')
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])

    def test_unparameterized_separator_datatype_accepts_caret_payload(self) -> None:
        result = compile_source("blue:sep = ^200")
        self.assertEqual([], [error.code for error in result.errors])

    def test_unparameterized_kadot_datatype_accepts_caret_payload(self) -> None:
        result = compile_source("semver:kadot = ^3.14.15")
        self.assertEqual([], [error.code for error in result.errors])

    def test_core_does_not_enforce_kadot_shape(self) -> None:
        result = compile_source("dimensions:kadot = ^300x250")
        self.assertEqual([], [error.code for error in result.errors])

    def test_invalid_temporal_literals_use_specific_error_codes(self) -> None:
        result = compile_source("at:time = 24:00\nbad:date = 2025-02-29\ndt:wtc = 2025-01-01T09:30Z&/\n", CompileOptions(target="legacy", recovery=True))
        self.assertEqual(["INVALID_TIME", "INVALID_DATE", "INVALID_DATETIME"], [error.code for error in result.errors[:3]])

    def test_invalid_single_digit_hour_time_candidate_uses_invalid_time(self) -> None:
        result = compile_source(':mode = |transport|\na = 9:00\n')
        self.assertEqual(["INVALID_TIME"], [error.code for error in result.errors])

    def test_invalid_radix_literal_reports_invalid_number(self) -> None:
        result = compile_source("bits = %10A1-._/=")
        self.assertEqual(["INVALID_NUMBER"], [error.code for error in result.errors])

    def test_malformed_transport_hyphen_number_tail_uses_invalid_number(self) -> None:
        result = compile_source(':mode = |transport|\na = 1-1\n')
        self.assertEqual(["INVALID_NUMBER"], [error.code for error in result.errors])

    def test_custom_mode_untyped_toggle_uses_general_typed_mode_error(self) -> None:
        result = compile_source(':mode = |custom|\nflag = yes\n')
        self.assertEqual(["UNTYPED_VALUE_IN_STRICT_MODE"], [error.code for error in result.errors])

    def test_hex_literal_with_trailing_underscore_is_rejected(self) -> None:
        result = compile_source("blue = #FF_FF_FF_")
        self.assertNotEqual([], result.errors)

    def test_untyped_hex_literal_with_double_underscore_is_rejected(self) -> None:
        result = compile_source("blue = #F__f")
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])

    def test_untyped_dotted_encoding_literal_is_rejected(self) -> None:
        result = compile_source("payload = &QmF.zZTY0IQ==")
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])

    def test_standard_base64_encoding_literal_is_rejected(self) -> None:
        result = compile_source("payload:base64 = &abc+/==")
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])

    def test_valid_padded_and_unpadded_base64url_literals_are_accepted(self) -> None:
        for source in ("payload:base64 = &YWJjLQ==", "payload:base64 = &YWJjLQ"):
            with self.subTest(source=source):
                result = compile_source(source)
                self.assertEqual([], result.errors)
                self.assertEqual(1, len(result.events))

    def test_invalid_base64url_lengths_and_tail_bits_are_rejected(self) -> None:
        for source in ("payload:base64 = &abcde", "payload:base64 = &Zh==", "payload:base64 = &Zm9="):
            with self.subTest(source=source):
                result = compile_source(source)
                self.assertEqual([], result.events)
                self.assertEqual(["DATATYPE_LITERAL_MISMATCH"], [error.code for error in result.errors])

    def test_opaque_encoding_aliases_are_independent_of_base64_validation(self) -> None:
        for datatype in ("encoding", "inline", "embed"):
            with self.subTest(datatype=datatype):
                result = compile_source(f"payload:{datatype} = &abcde")
                self.assertEqual([], result.errors)
                self.assertEqual(1, len(result.events))

    def test_asterisk_delimited_preprocessor_placeholder_is_rejected(self) -> None:
        result = compile_source("password = *secret-key*")
        self.assertEqual(["SYNTAX_ERROR"], [error.code for error in result.errors])

    def test_structured_header_allows_newline_layout_between_key_tokens(self) -> None:
        result = compile_source('aeon\n:\nheader = {\n  mode:\nstring = "strict"\n}\na:string = "ok"\n', CompileOptions(target="legacy"))
        self.assertEqual([], result.errors)
        self.assertEqual(["$.a"], [event["path"] for event in result.events])
        self.assertEqual("strict", result.header["fields"]["mode"].value)


if __name__ == "__main__":
    unittest.main()
