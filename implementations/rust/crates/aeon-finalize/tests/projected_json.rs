use aeon_core::{CompileOptions, compile};
use aeon_finalize::{FinalizeOptions, Materialization, finalize_json};
use serde_json::{Value, json};

fn project(source: &str, paths: &[&str]) -> Value {
    let compiled = compile(
        source,
        CompileOptions {
            max_attribute_depth: 2,
            ..CompileOptions::default()
        },
    );
    assert!(compiled.errors.is_empty(), "{:?}", compiled.errors);
    let result = finalize_json(
        &compiled.events,
        FinalizeOptions {
            materialization: Materialization::Projected,
            include_paths: paths.iter().map(|path| (*path).to_owned()).collect(),
            ..Default::default()
        },
    );
    assert!(result.meta.errors.is_empty(), "{:?}", result.meta.errors);
    result.document
}

#[test]
fn parent_subsumes_children_and_partial_nodes_omit_unselected_fields() {
    let source = r#"<pill@{id="main", class="hero"}("new", "sale")>"#;
    assert_eq!(
        project(source, &["$.pill[1]"]),
        json!({"pill":{"$children":["sale"]}})
    );
    assert_eq!(
        project(source, &["$.pill.@.id", "$.pill[1]"]),
        json!({"pill":{"@":{"id":"main"},"$children":["sale"]}})
    );
    assert_eq!(
        project(source, &["$.pill[1]", "$.pill", "$.pill.@.id"]),
        json!({
            "pill":{"$node":"pill", "@":{"id":"main","class":"hero"},"$children":["new","sale"]}
        })
    );
}

#[test]
fn array_metadata_follows_compacted_values_or_original_omitted_items() {
    let source = r#"sizes = ["S", @{stock=2, cost=3}:string="M", !none, @{stock=5}:string="XL"]"#;
    assert_eq!(
        project(source, &["$.sizes[1].@.stock"]),
        json!({
            "@":{"sizes":{"@sourceItems":{"1":{"stock":2}}}}
        })
    );
    assert_eq!(
        project(
            source,
            &[
                "$.sizes[3]",
                "$.sizes[2]",
                "$.sizes[1].@.stock",
                "$.sizes[3]"
            ]
        ),
        json!({
            "sizes":[null,"XL"],
            "@":{"sizes":{"@items":{"1":{"stock":5}}, "@sourceItems":{"1":{"stock":2}}}}
        })
    );
    assert_eq!(
        project(source, &["$.sizes[3]", "$.sizes[1].@.stock", "$.sizes[1]"]),
        json!({
            "sizes":["M","XL"],
            "@":{"sizes":{"@items":{"0":{"stock":2, "cost":3},"1":{"stock":5}}}}
        })
    );
}

#[test]
fn tuple_and_node_children_use_the_same_selection_rules() {
    for (source, expected) in [
        (
            r#"t = ("S", @{x=1}:string = "M", "L", @{x=3}:string = "XL")"#,
            json!(["XL"]),
        ),
        (
            r#"<t("S", @{x=1}:string = "M", "L", @{x=3}:string = "XL")>"#,
            json!({"$children":["XL"]}),
        ),
    ] {
        assert_eq!(
            project(source, &["$.t[3]", "$.t[1].@.x"]),
            json!({
                "t": expected, "@":{"t":{"@items":{"0":{"x":3}}, "@sourceItems":{"1":{"x":1}}}}
            })
        );
    }
}

#[test]
fn indexed_node_head_attribute_requires_no_output_slot() {
    let source = r#"t = [<a@{id="id",x=3}("text")>, <b>]"#;
    assert_eq!(
        project(source, &["$.t[0].@.id", "$.t[1]"]),
        json!({
            "t":[{"$node":"b","$children":[]}],
            "@":{"t":{"@sourceItems":{"0":{"id":"id"}}}}
        })
    );
}

#[test]
fn nested_arrays_preserve_each_metadata_address_space() {
    let source = r#"t = [0, [0, @{x=2}:number=1, @{x=3}:number=2]]"#;
    assert_eq!(
        project(source, &["$.t[1][1].@.x", "$.t[1][2]"]),
        json!({
            "t":[[2]],
            "@":{"t":{"@items":{"0":{"@sourceItems":{"1":{"x":2}},"@items":{"0":{"x":3}}}}}}
        })
    );
    assert_eq!(
        project(source, &["$.t[1][1].@.x"]),
        json!({
            "@":{"t":{"@sourceItems":{"1":{"@sourceItems":{"1":{"x":2}}}}}}
        })
    );
}

#[test]
fn nested_attributes_do_not_expose_owners_or_siblings() {
    let source = r#"a@{unit@{label="cm", id=1}=1}=0"#;
    assert_eq!(
        project(source, &["$.a.@.unit.@.label"]),
        json!({"@":{"a":{"@":{"unit":{"label":"cm"}}}}})
    );
}

#[test]
fn clones_resolve_at_the_source_index() {
    let source = "sizes=[0,1,2]\ncopy=~sizes[0]";
    assert_eq!(
        project(source, &["$.sizes[2]", "$.copy"]),
        json!({"sizes":[2],"copy":0})
    );
}
