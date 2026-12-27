use aeon_core::header_prose::inspect;
use aeon_finalize::{FinalizeOptions, finalize_json};
use serde_json::json;

#[test]
fn nested_escaped_node_keeps_the_root_clone_target() {
    let source = include_str!(
        "../../../../../stress-tests/header-prose/domain/addressing/escaped-decoded-identity.aeon"
    );
    let doc = inspect(source, Default::default());
    assert!(doc.error.is_none(), "{:?}", doc.error);
    let output = finalize_json(&doc.events, FinalizeOptions::default());
    assert_eq!(output.document["aA"], json!(1));
    assert_eq!(output.document["refTop"], json!(1));
    assert_eq!(output.document["refNested"], json!(2));
    assert_eq!(output.document["refAttr"], json!(3));
    assert_eq!(
        output.document["n"]["aA"],
        json!({"$node": "aA", "$children": []})
    );
}
