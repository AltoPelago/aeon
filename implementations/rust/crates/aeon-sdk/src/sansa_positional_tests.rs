use std::sync::Arc;

use super::{
    ResolveOptions, ResolveOutput, resolve_parsed_positional_address, resolve_positional_address,
};
use crate::sansa_document::{
    AeonDocument, AeonNumericMaterialization, AeonSansaBinding, AeonSansaNamespace, AeonSansaScope,
    CompileOptions, runtime,
};
use runtime::address::parse_positional_address;

const SOURCE: &str = r#"
aeon:title = "header"
catalog = [
    <category(<product("a")>, <note("note")>, <product("b")>)>,
    <category(<product("c")>, <product("d")>)>,
    <category(<note("empty")>)>,
]
group = { "" = 7, message:string = "x", labels:list<string> = ["x"] }
tagged = { <""> }
"#;

fn document(source: &str) -> Arc<AeonDocument> {
    Arc::new(AeonDocument::compile(source, CompileOptions::default()).expect("valid AEON"))
}

fn namespace(document: &Arc<AeonDocument>, scope: AeonSansaScope) -> AeonSansaNamespace {
    AeonSansaNamespace::from_shared(
        Arc::clone(document),
        scope,
        AeonNumericMaterialization::Lossless,
    )
}

fn addresses(namespace: &AeonSansaNamespace, output: ResolveOutput, expected: &[&str]) {
    assert!(output.is_ok(), "{:?}", output.errors);
    assert_eq!(
        output
            .bindings
            .iter()
            .map(AeonSansaBinding::address)
            .collect::<Vec<_>>(),
        expected
    );
    for binding in output.bindings {
        assert_eq!(namespace.at_exact(&binding.address()), Some(binding));
    }
}

fn failure(output: ResolveOutput, code: &str, index: Option<usize>) {
    assert!(output.bindings.is_empty());
    assert_eq!(output.errors.len(), 1);
    assert_eq!(output.errors[0].code, code, "{output:?}");
    assert_eq!(output.errors[0].selector_index, index);
}

#[test]
fn source_and_prepared_catalog_rank_keep_original_handles_and_per_parent_order() {
    let ns = namespace(&document(SOURCE), AeonSansaScope::Payload);
    let options = ResolveOptions::default();
    let source = r#"$.catalog.*&tag("category").*&tag("product")&last"#;
    let address = parse_positional_address(source).expect("valid position address");
    let expected = ["$.catalog[0][2]", "$.catalog[1][1]"];
    addresses(
        &ns,
        resolve_positional_address(source, &ns, &options),
        &expected,
    );
    addresses(
        &ns,
        resolve_parsed_positional_address(&address, &ns, &options),
        &expected,
    );
    let selected =
        resolve_positional_address(r#"$.catalog.**.*&tag("product")&first"#, &ns, &options);
    addresses(&ns, selected, &["$.catalog[0][0]", "$.catalog[1][0]"]);
}

#[test]
fn properties_intersect_with_type_and_representation_in_document_scope() {
    let ns = namespace(&document(SOURCE), AeonSansaScope::Payload);
    let options = ResolveOptions::default();
    let selected = resolve_positional_address(
        r#"$.group.*&key("message")#string%stringLiteral&first"#,
        &ns,
        &options,
    );
    addresses(&ns, selected, &["$.group.message"]);
    addresses(
        &ns,
        resolve_positional_address("$.group.*#list&first", &ns, &options),
        &["$.group.labels"],
    );
    addresses(
        &ns,
        resolve_positional_address("$.group.*#lis&first", &ns, &options),
        &[],
    );
    let selected = resolve_positional_address(r#"$.tagged.*&tag("")&last"#, &ns, &options);
    addresses(&ns, selected, &[r#"$.tagged.[""]"#]);
    let selected = resolve_positional_address(r#"$.group.*&key("")&first"#, &ns, &options);
    addresses(&ns, selected, &[r#"$.group.[""]"#]);

    let mut options = ResolveOptions::default();
    options.resolve.contextual_root = ns.at_exact("$.catalog[0]");
    addresses(
        &ns,
        resolve_positional_address(r#"?&tag("category")&first"#, &ns, &options),
        &["$.catalog[0]"],
    );
    addresses(
        &ns,
        resolve_positional_address(r#"?&key("category")&first"#, &ns, &options),
        &[],
    );
    addresses(
        &ns,
        resolve_positional_address(r#"?.*&tag("product")&last"#, &ns, &options),
        &["$.catalog[0][2]"],
    );
}

#[test]
fn full_and_header_roots_preserve_scope_and_context_rejects_other_authorities() {
    let doc = document(SOURCE);
    let header = namespace(&doc, AeonSansaScope::Header);
    let full = namespace(&doc, AeonSansaScope::Full);
    let body = namespace(&doc, AeonSansaScope::Payload);
    let options = ResolveOptions::default();
    addresses(
        &header,
        resolve_positional_address("$.*&first", &header, &options),
        &[r#"$.["aeon:title"]"#],
    );
    addresses(
        &full,
        resolve_positional_address("$.*&first", &full, &options),
        &["$.header"],
    );
    addresses(
        &full,
        resolve_positional_address("$[1]&first", &full, &options),
        &[],
    );
    addresses(
        &full,
        resolve_positional_address(r#"$.body.catalog.*&last"#, &full, &options),
        &["$.body.catalog[2]"],
    );
    let foreign = namespace(&document(SOURCE), AeonSansaScope::Payload);
    let native = AeonSansaNamespace::from_shared(
        Arc::clone(&doc),
        AeonSansaScope::Payload,
        AeonNumericMaterialization::Native,
    );
    for foreign_root in [foreign.root(), header.root(), full.root(), native.root()] {
        let options = ResolveOptions {
            resolve: runtime::resolve::ResolveOptions {
                contextual_root: Some(foreign_root.clone()),
                ..runtime::resolve::ResolveOptions::default()
            },
            ..ResolveOptions::default()
        };
        assert!(body.ordered_children(&foreign_root).is_none());
        for source in ["?&first", "?"] {
            failure(
                resolve_positional_address(source, &body, &options),
                "SANSA_RESOLVE_UNSUPPORTED_CONTEXTUAL_ROOT",
                None,
            );
        }
        addresses(
            &body,
            resolve_positional_address("$&first", &body, &options),
            &["$"],
        );
    }
}

#[test]
fn opened_snapshot_cursor_retains_only_offered_bindings() {
    for width in [32, 96] {
        let source = format!(
            "items = [{}]",
            std::iter::repeat_n("1", width)
                .collect::<Vec<_>>()
                .join(",")
        );
        let doc = document(&source);
        let ns = namespace(&doc, AeonSansaScope::Payload);
        let list = ns.at_exact("$.items").expect("list");
        let base_handles = Arc::strong_count(&doc);
        let mut cursor = ns.ordered_children(&list).expect("owned snapshot");
        assert_eq!(Arc::strong_count(&doc), base_handles);
        assert_eq!(cursor.len(), width);
        let last = cursor.nth(width - 1).expect("last indexed handle");
        assert_eq!(Arc::strong_count(&doc), base_handles + 1);
        assert_eq!(last.index(), Some(width - 1));
        drop(cursor);
        assert_eq!(Arc::strong_count(&doc), base_handles + 1);
        drop(last);
        assert_eq!(Arc::strong_count(&doc), base_handles);

        let options = ResolveOptions {
            max_position_candidates: 2,
            ..ResolveOptions::default()
        };
        addresses(
            &ns,
            resolve_positional_address(&format!("$.items[{}]&first", width - 1), &ns, &options),
            &[&format!("$.items[{}]", width - 1)],
        );
        let result = resolve_positional_address("$.items.*&first", &ns, &options);
        assert_eq!(result.errors[0].limit, Some(2));
        assert_eq!(result.errors[0].observed, Some(3));
        failure(
            result,
            "SANSA_RESOLVE_POSITION_CANDIDATE_LIMIT_EXCEEDED",
            Some(1),
        );
        assert_eq!(Arc::strong_count(&doc), base_handles);
    }
}

#[test]
fn missing_index_range_and_stable_consumers_keep_their_contracts() {
    let ns = namespace(&document(SOURCE), AeonSansaScope::Payload);
    let options = ResolveOptions {
        max_position_candidates: 1,
        resolve: runtime::resolve::ResolveOptions {
            contextual_root: ns.at_exact("$.catalog"),
            ..runtime::resolve::ResolveOptions::default()
        },
        ..ResolveOptions::default()
    };
    addresses(
        &ns,
        resolve_positional_address("?[9]&first", &ns, &options),
        &[],
    );
    addresses(
        &ns,
        resolve_positional_address("?[1]&first", &ns, &options),
        &["$.catalog[1]"],
    );
    let options = ResolveOptions::default();
    addresses(
        &ns,
        resolve_positional_address("$.catalog[1..2]&last", &ns, &options),
        &["$.catalog[2]"],
    );
    let legacy = ns.resolve_address("$.catalog[0]", &runtime::resolve::ResolveOptions::default());
    assert_eq!(
        resolve_positional_address("$.catalog[0]", &ns, &options),
        legacy
    );
    failure(
        ns.resolve_address(
            "$.catalog.*&last",
            &runtime::resolve::ResolveOptions::default(),
        ),
        "SANSA_UNKNOWN_PROPERTY_SELECTOR",
        None,
    );
    let query = ns.evaluate_query(
        "from $.catalog.*&last\nselect .",
        &runtime::evaluate::EvaluateOptions::default(),
    );
    assert!(query.results.is_empty());
    assert_eq!(query.errors[0].code, "SANSA_UNKNOWN_PROPERTY_SELECTOR");
}

#[test]
fn explicit_sparse_telex_positions_resolve_by_index() {
    let wire = concat!(
        "telex.aes=1\n",
        "\npath=$.items[2]\nkind=ObjectNode\n",
        "\npath=$.items\nkind=ListNode\n",
        "\npath=$.items[0]\nkind=ObjectNode\n",
        "\npath=$.named\nkind=ObjectNode\n",
        "\npath=$.named.item\nkind=ObjectNode\n",
    );
    let graph = Arc::new(
        crate::load_telex_graph_str(wire, &crate::TelexLimits::default()).expect("Telex graph"),
    );
    let ns = namespace(&graph, AeonSansaScope::Payload);
    let options = ResolveOptions::default();
    addresses(
        &ns,
        resolve_positional_address("$.items[2]&first", &ns, &options),
        &["$.items[2]"],
    );
    addresses(
        &ns,
        resolve_positional_address("$.items[1]&first", &ns, &options),
        &[],
    );
    for (address, expected) in [
        ("$.items[1]", Vec::<&str>::new()),
        ("$.items[2]", vec!["$.items[2]"]),
        ("$.items[1..2]", vec!["$.items[2]"]),
        ("$.named[0]", vec!["$.named.item"]),
    ] {
        addresses(
            &ns,
            ns.resolve_address(address, &options.resolve),
            &expected,
        );
    }
}

#[test]
fn preparation_cancellation_and_options_precede_adapter_navigation() {
    let ns = namespace(&document(SOURCE), AeonSansaScope::Payload);
    let cancel = || true;
    let mut options = ResolveOptions {
        should_cancel: Some(&cancel),
        max_position_groups: 1_000_001,
        ..ResolveOptions::default()
    };
    failure(
        resolve_positional_address("$&fromLast(0)", &ns, &options),
        "SANSA_POSITION_INVALID_RANK",
        None,
    );
    failure(
        resolve_positional_address("$.catalog.*&last", &ns, &options),
        "SANSA_RESOLVE_INVALID_POSITION_LIMIT",
        None,
    );
    options.max_position_groups = 10;
    failure(
        resolve_positional_address("$.catalog.*&last", &ns, &options),
        "SANSA_RESOLVE_POSITION_CANCELLED",
        None,
    );
}

#[test]
fn regrouping_keeps_input_group_order_across_nested_nodes() {
    let ns = namespace(
        &document("outer = { inner = { fruit = 1 }, tail = 2 }\nafter = 3"),
        AeonSansaScope::Payload,
    );
    let result = resolve_positional_address("$.**.*&last", &ns, &ResolveOptions::default());
    addresses(&ns, result, &["$.outer.tail", "$.outer.inner.fruit"]);
}
