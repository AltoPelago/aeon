use aeon_core::{CompileOptions, Value, header_prose::inspect};
use aeon_finalize::{FinalizeOptions, FinalizeScope, FinalizedMap, Materialization, finalize_map};

fn project(source: &str, scope: FinalizeScope, paths: &[&str]) -> FinalizedMap {
    let doc = inspect(
        source,
        CompileOptions {
            max_attribute_depth: 3,
            ..Default::default()
        },
    );
    assert!(doc.error.is_none(), "{:?}", doc.error);
    let result = finalize_map(
        &doc.events,
        FinalizeOptions {
            scope,
            materialization: Materialization::Projected,
            include_paths: paths.iter().map(|s| (*s).to_owned()).collect(),
            ..Default::default()
        },
    );
    assert!(result.meta.errors.is_empty(), "{:?}", result.meta.errors);
    result.document
}

fn paths(map: &FinalizedMap) -> Vec<&str> {
    map.entries
        .iter()
        .map(|entry| entry.path.as_str())
        .collect()
}

#[test]
fn selected_entries_own_only_their_value_and_keep_source_addresses() {
    let source = r#"a={b@{z=1,a=2}=[1,<tag@{id=2}("three")>],bc=3}
copy=~a"#;
    let map = project(
        source,
        FinalizeScope::Payload,
        &["$.copy", "$.a.b[1]", "$.a.b", "$.a.b"],
    );
    assert_eq!(
        paths(&map),
        [
            "$.a.b",
            "$.a.b.@.z",
            "$.a.b.@.a",
            "$.a.b[0]",
            "$.a.b[1]",
            "$.a.b[1].@.id",
            "$.a.b[1][0]",
            "$.copy"
        ]
    );
    assert!(map.get("$.a").is_none());
    assert!(
        map.get("$.a.b")
            .expect("selected map entry")
            .datatype
            .is_none()
    );
    assert_eq!(map.subtree("$.a.b[1]").count(), 3);
    assert_eq!(map.subtree("$.a.b[2]").count(), 0);
    assert!(
        matches!(&map.get("$.a.b").expect("selected map entry").value, Value::ListNode { items } if items.is_empty())
    );
    assert!(
        matches!(&map.get("$.a.b[1]").expect("selected map entry").value, Value::NodeLiteral { tag, children, attributes, raw, .. }
        if tag == "tag" && children.is_empty() && attributes.is_empty() && raw.is_empty())
    );
    assert!(matches!(
        &map.get("$.copy").expect("selected map entry").value,
        Value::CloneReference { .. }
    ));
    let missing = project(source, FinalizeScope::Payload, &["$.copy.b", "$.a.b[8]"]);
    assert!(missing.entries.is_empty());
    assert!(
        project(source, FinalizeScope::Payload, &[])
            .entries
            .is_empty()
    );
}

#[test]
fn nested_attribute_subtrees_keep_datatypes_and_identity() {
    let map = project(
        r#"a@{measure\M\@{verified=true}={unit:string="kg",precision=2},other=3}=4"#,
        FinalizeScope::Payload,
        &["$.a.@.measure"],
    );
    assert_eq!(
        paths(&map),
        [
            "$.a.@.measure",
            "$.a.@.measure.@.verified",
            "$.a.@.measure.unit",
            "$.a.@.measure.precision"
        ]
    );
    assert_eq!(
        map.get("$.a.@.measure")
            .expect("selected map entry")
            .structural_id
            .as_deref(),
        Some("M")
    );
    assert_eq!(
        map.get("$.a.@.measure.unit")
            .expect("selected map entry")
            .datatype
            .as_deref(),
        Some("string")
    );
    assert!(
        matches!(&map.get("$.a.@.measure").expect("selected map entry").value, Value::ObjectNode { bindings } if bindings.is_empty())
    );
}

#[test]
fn header_attributes_and_payload_with_identical_names_are_independent() {
    let source = ":x@{lang=\"en\"}={a=1}\nx={a=2}";
    assert_eq!(
        paths(&project(source, FinalizeScope::Header, &["$.x.@.lang"])),
        ["$.x.@.lang"]
    );
    assert_eq!(
        paths(&project(source, FinalizeScope::Payload, &["$"])),
        ["$.x", "$.x.a"]
    );
    assert_eq!(
        paths(&project(
            source,
            FinalizeScope::Full,
            &["$.payload.x.a", "$.header.x"]
        )),
        [
            "$.header.x",
            "$.header.x.@.lang",
            "$.header.x.a",
            "$.payload.x.a"
        ]
    );
}

#[test]
fn duplicate_checks_only_apply_to_retained_paths() {
    let doc = inspect("x=1", Default::default());
    let events = [doc.events.clone(), doc.events].concat();
    let opts = FinalizeOptions {
        materialization: Materialization::Projected,
        include_paths: vec!["$.y".to_string()],
        ..Default::default()
    };
    assert!(finalize_map(&events, opts).meta.errors.is_empty());
    let result = finalize_map(&events, Default::default());
    assert_eq!(result.meta.errors[0].code, "FINALIZE_DUPLICATE_PATH");
    assert_eq!(result.document.entries.len(), 1);
}

#[test]
fn control_escapes_do_not_alias_bare_identifiers() {
    let source = r#""\n"=1
n=2"#;
    assert_eq!(
        paths(&project(source, FinalizeScope::Payload, &["$.n"])),
        ["$.n"]
    );
}
