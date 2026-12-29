use aeon_core::{CompileOptions, ExportTelexOptions, compile, project_telex_records};
use aeon_finalize::{
    FinalizeJsonResult, FinalizeOptions, FinalizePortableJsonOptions, Materialization,
    finalize_json, finalize_portable_json,
};
use serde_json::json;

fn compile_source(source: &str) -> Vec<aeon_core::AssignmentEvent> {
    let compiled = compile(
        source,
        CompileOptions {
            max_attribute_depth: 2,
            ..Default::default()
        },
    );
    assert!(
        compiled.errors.is_empty(),
        "{source}: {:?}",
        compiled.errors
    );
    compiled.events
}

fn both(source: &str, limit: usize, depth: Option<usize>) -> FinalizeJsonResult {
    let events = compile_source(source);
    let mut export = ExportTelexOptions::default();
    export.limits.max_attribute_depth = 2;
    let records = project_telex_records(&events, &export).expect("project");
    let native = finalize_json(
        &events,
        FinalizeOptions {
            max_materialized_weight: Some(limit),
            max_reference_depth: depth,
            ..Default::default()
        },
    );
    let portable = finalize_portable_json(
        &records,
        FinalizePortableJsonOptions {
            max_materialized_weight: Some(limit),
            max_reference_depth: depth,
            limits: export.limits,
            ..Default::default()
        },
    );
    assert_eq!(
        native.document, portable.document,
        "{source}: {:?}",
        portable.meta.errors
    );
    let issues = |output: &FinalizeJsonResult| {
        output
            .meta
            .errors
            .iter()
            .map(|e| (e.code.clone(), e.path.clone()))
            .collect::<Vec<_>>()
    };
    assert_eq!(issues(&native), issues(&portable), "{source}");
    native
}

fn project(source: &str, paths: &[&str], limit: usize) -> FinalizeJsonResult {
    finalize_json(
        &compile_source(source),
        FinalizeOptions {
            materialization: Materialization::Projected,
            include_paths: paths.iter().map(|s| (*s).into()).collect(),
            max_materialized_weight: Some(limit),
            ..Default::default()
        },
    )
}

fn rejected(result: &FinalizeJsonResult, path: &str) {
    assert_eq!(result.meta.errors.len(), 1, "{:?}", result.meta);
    assert_eq!(
        result.meta.errors[0].code,
        "FINALIZE_REFERENCE_BUDGET_EXCEEDED"
    );
    assert_eq!(result.meta.errors[0].path.as_deref(), Some(path));
}

#[test]
fn each_expanded_record_counts_once_including_empty_containers_and_nested_attributes() {
    for (source, expected) in [
        ("a={}\ncopy=~a", 1),
        ("a=[[], {}, (1,2)]\ncopy=~a", 6),
        ("a=1\nb=~a\ncopy=~b", 2),
        ("a=1\nb=[~a,~a]\ncopy=[~b,~b]", 8),
        ("a@{id=3}={b@{x@{y=true}={a=1,b=2}}=1}\ncopy=~a", 6),
        ("a=[@{x=2}:number=3]\ncopy=~a[0]", 1),
        ("a=[<pill@{id=1}(\"Go\")>]\ncopy=~a", 4),
        ("a=[<pill@{id=1}(\"Go\")>]\ncopy=~a[0]", 2),
        ("a=[<pill@{id=1}(\"Go\")>]\ncopy@{lang=~a[0].@.id}=~a[0]", 3),
    ] {
        let admitted = both(source, expected, None);
        assert!(
            admitted.meta.errors.is_empty(),
            "{source}: {:?}",
            admitted.meta
        );
        let refused = both(source, expected - 1, None);
        assert_eq!(refused.meta.errors.len(), 1, "{source}");
        assert_eq!(
            refused.meta.errors[0].code,
            "FINALIZE_REFERENCE_BUDGET_EXCEEDED"
        );
    }
}

#[test]
fn receiver_attributes_follow_the_materialized_kind() {
    let source =
        "<pill@{id=1}(\"Go\")>\nnext@{id=2}=~pill\ncopy@{lang=\"en\"}=~next\nitems=[@{id=3}=~next]";
    let result = both(source, 6, None);
    assert!(result.meta.errors.is_empty(), "{:?}", result.meta);
    assert_eq!(
        result.document,
        json!({
            "pill":{"$node":"pill","@":{"id":1},"$children":["Go"]},
            "next":{"$node":"pill","@":{"id":2},"$children":["Go"]},
            "copy":{"$node":"pill","@":{"lang":"en"},"$children":["Go"]},
            "items":[{"$node":"pill","@":{"id":3},"$children":["Go"]}]
        })
    );
    let selected = project(
        source,
        &["$.copy.@.id", "$.copy.@.lang", "$.items[0].@.id"],
        0,
    );
    assert!(selected.meta.errors.is_empty());
    assert_eq!(
        selected.document,
        json!({"copy":{"@":{"lang":"en"}},"@":{"items":{"@sourceItems":{"0":{"id":3}}}}})
    );
}

#[test]
fn failed_reservations_leave_room_for_later_scalar_copies() {
    let result = both("a=[1]\nb=~a\ncopy=~a[0]", 1, None);
    rejected(&result, "$.b");
    assert_eq!(result.document, json!({"a":[1],"b":"~a","copy":1}));
}

#[test]
fn projected_clone_counts_only_materialized_ancestors_and_selected_metadata() {
    let source = "a={weight@{measure@{verified=true}={unit=\"kg\",precision=2}}=3, labels=[1,@{x=2}=3]}\ncopy=~a";
    for (paths, weight) in [
        (vec!["$.copy.weight.@.measure"], 5),
        (vec!["$.copy.weight.@.measure.@.verified"], 2),
        (vec!["$.copy.labels[1].@.x"], 2),
        (
            vec![
                "$.copy.labels[1].@.x",
                "$.copy.labels[1]",
                "$.copy.labels[1]",
            ],
            4,
        ),
    ] {
        let exact = project(source, &paths, weight);
        assert!(exact.meta.errors.is_empty(), "{paths:?}: {:?}", exact.meta);
        let below = project(source, &paths, weight - 1);
        rejected(&below, "$.copy");
        assert_eq!(below.document, json!({"copy":"~a"}));
    }
}

#[test]
fn depth_limits_apply_before_following_a_cached_chain_again() {
    let result = both("a=1\nb=~a\nc=~b\ncopy=~c", 100, Some(2));
    assert_eq!(result.meta.errors.len(), 1);
    assert_eq!(
        result.meta.errors[0].code,
        "FINALIZE_REFERENCE_DEPTH_EXCEEDED"
    );
    assert_eq!(result.meta.errors[0].path.as_deref(), Some("$.copy"));
}

#[test]
fn overflow_is_rejected_before_materializing_exponential_copies() {
    let mut source = "v0=1\n".to_owned();
    for n in 0..usize::BITS {
        source.push_str(&format!("v{}=[~v{n},~v{n}]\n", n + 1));
    }
    source.push_str(&format!("copy=~v{}", usize::BITS));
    let result = project(&source, &["$.copy"], usize::MAX);
    rejected(&result, "$.copy");
}

#[test]
fn skipped_clone_branches_do_not_consume_depth_or_weight() {
    let source = "a=1\nb=~a\nbase={keep=3,skip=~b}\ncopy=~base";
    let result = finalize_json(
        &compile_source(source),
        FinalizeOptions {
            materialization: Materialization::Projected,
            include_paths: vec!["$.copy.keep".into()],
            max_materialized_weight: Some(2),
            max_reference_depth: Some(1),
            ..Default::default()
        },
    );
    assert!(result.meta.errors.is_empty(), "{:?}", result.meta);
    assert_eq!(result.document, json!({"copy":{"keep":3}}));
}

#[test]
fn metadata_only_index_omits_both_owners() {
    let source = "weights=[0,@{unit=\"kg\"}:number=3]\ncopy=~weights";
    let paths = ["$.copy[1].@.unit"];
    let result = project(source, &paths, 1);
    assert!(result.meta.errors.is_empty());
    assert_eq!(
        result.document,
        json!({"@":{"copy":{"@sourceItems":{"1":{"unit":"kg"}}}}})
    );
    let limited = project(source, &paths, 0);
    rejected(&limited, "$.copy");
    assert_eq!(limited.document, json!({"copy":"~weights"}));
}

#[test]
fn receiver_metadata_charges_only_references_and_preserves_attribute_token() {
    let source = "<pill@{id=3}>\ncopy@{label=~pill.@.id}=~pill";
    let result = both(source, 1, None);
    rejected(&result, "$.copy.@.label");
    assert_eq!(
        result.document["copy"],
        json!({"$node":"pill","@":{"label":"~pill.@.id"},"$children":[]})
    );
}

#[test]
fn spending_follows_source_order_at_each_attribute_level() {
    for (binding, path) in [
        ("b@{z=~x,a=~x}=2", "$.b.@.a"),
        ("b={v@{z=~x,a=~x}=2}", "$.b.v.@.a"),
        ("b=[@{z=~x,a=~x}=2]", "$.b[0].@.a"),
        ("b@{n@{z=~x,a=~x}=2}=2", "$.b.@.n.@.a"),
        ("b@{n={z=~x,a=~x}}=2", "$.b.@.n.a"),
        ("<b@{z=~x,a=~x}>", "$.b.@.a"),
        ("<b@{id=~x}(~x)>", "$.b[0]"),
        ("b@{id=~x}=~x", "$.b.@.id"),
    ] {
        rejected(&both(&format!("x=1\n{binding}"), 1, None), path);
    }
    let mut events = compile_source("x=1\nb@{z=~x,a=~x}=2");
    events[1].annotation_order.clear();
    let result = finalize_json(
        &events,
        FinalizeOptions {
            max_materialized_weight: Some(1),
            ..Default::default()
        },
    );
    rejected(&result, "$.b.@.a");
}

#[test]
fn depth_failure_retains_a_charged_symbolic_record_in_the_copy() {
    let source = "a=1\nb=[~a]\nc=~b\nd=~a";
    let result = both(source, 3, Some(1));
    assert_eq!(result.document, json!({"a":1,"b":[1],"c":["~a"],"d":"~a"}));
    assert_eq!(result.meta.errors[0].path.as_deref(), Some("$.c[0]"));
    assert_eq!(
        result.meta.errors[0].code,
        "FINALIZE_REFERENCE_DEPTH_EXCEEDED"
    );
    assert_eq!(result.meta.errors[1].path.as_deref(), Some("$.d"));
    let short = both(source, 2, Some(1));
    assert_eq!(short.document, json!({"a":1,"b":[1],"c":"~b","d":1}));
    rejected(&short, "$.c");
}

#[test]
fn failed_inner_allowance_is_not_an_exact_weight() {
    let result = both("a=[1,2],b=[~a],c=~b,d=~a", 6, None);
    assert_eq!(
        result.document,
        json!({"a":[1,2],"b":[[1,2]],"c":"~b","d":[1,2]})
    );
    rejected(&result, "$.c");
    let result = project("a=[1,2],b=~a,c=~a,d=~a", &["$.b", "$.c", "$.d[0]"], 2);
    assert_eq!(result.document, json!({"b":"~a","c":"~a","d":[1]}));
    assert_eq!(result.meta.errors.len(), 2);
}
