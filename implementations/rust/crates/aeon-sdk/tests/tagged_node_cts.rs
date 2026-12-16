#![cfg(feature = "sansa")]

use std::path::PathBuf;

use aeon_core::ExportTelexOptions;
use altopelago_aeon::sansa_document::{
    AeonNumericMaterialization, AeonSansaNamespace, AeonSansaScope, CompileOptions,
};
use altopelago_aeon::{
    CompileToTelexOptions, TelexLimits, TelexLoadOptions, aeon_to_telex, load_telex_graph_str,
    load_telex_str,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

#[test]
fn empty_node_tags_survive_rust_telex_and_sansa() {
    let source = concat!(
        "<''(\"root\")>\nhost@{<\"\">}=1\n",
        "items=[<\"\">,<\" \">]\ncopy=~$.[\"\"][0]\n",
    );
    let exported = aeon_to_telex(source, CompileToTelexOptions::default());
    assert!(
        exported.compile.errors.is_empty(),
        "{:?}",
        exported.compile.errors
    );
    let wire = exported.telex.expect("empty node tags must export");
    assert!(wire.contains("path=$.[\"\"]\nkind=NodeLiteral\ntag=\n"));
    let imported = load_telex_str::<Value>(&wire, TelexLoadOptions::default())
        .expect("empty node tags must materialize");
    assert_eq!(
        imported.document[""],
        json!({"$node": "", "$children": ["root"]})
    );
    assert_eq!(imported.document["copy"], "root");
    assert_eq!(imported.document["items"][0]["$node"], "");

    let namespace = AeonSansaNamespace::compile(
        source,
        CompileOptions::default(),
        AeonSansaScope::Payload,
        AeonNumericMaterialization::Lossless,
    )
    .expect("empty node tags must make an indexed document");
    let telex_namespace = AeonSansaNamespace::new(
        load_telex_graph_str(&wire, &TelexLimits::default()).expect("load empty-tag graph"),
        AeonSansaScope::Payload,
        AeonNumericMaterialization::Lossless,
    );
    for (query, expected) in [
        ("$.*&tag(\"\")", vec!["$.[\"\"]"]),
        ("$.host.@.*&tag(\"\")", vec!["$.host.@.[\"\"]"]),
        ("$.items.*&tag(\"\")", vec!["$.items[0]"]),
        ("$.items.*&key(\"\")", vec![]),
    ] {
        for namespace in [&namespace, &telex_namespace] {
            let result = namespace.resolve_address(query, &Default::default());
            assert!(result.is_ok(), "{query}: {:?}", result.errors);
            assert_eq!(
                result
                    .bindings
                    .iter()
                    .map(|binding| binding.address())
                    .collect::<Vec<_>>(),
                expected
            );
        }
    }
}

#[test]
#[ignore = "requires the shared tagged-node CTS; use tools/run_cts.py node-model-sansa"]
fn resolves_the_shared_tagged_node_addresses() {
    let root = PathBuf::from(std::env::var_os("AEONITE_CTS_ROOT").expect("CTS root"));
    let directory = root.join("sansa/v1");
    let manifest: Value = serde_json::from_reader(
        std::fs::File::open(directory.join("sansa-node-model-revision-cts.v1.snapshot-0.2.json"))
            .expect("frozen SANSA manifest"),
    )
    .expect("SANSA manifest JSON");
    let meta = &manifest["meta"];
    assert_eq!(
        meta["snapshot_id"],
        "sansa-node-model-revision-cts-v1-snapshot-0.2"
    );
    assert_eq!(meta["status"], "experimental");
    assert_eq!(meta["expected_test_count"], 5);
    let suites = manifest["suites"].as_array().expect("manifest suites");
    assert_eq!(suites.len(), 1);
    let suite_ref = &suites[0];
    let path = "snapshots/0.2/node-model-revision.json";
    assert_eq!(suite_ref["file"], path);
    assert_eq!(
        suite_ref["content_sha256"],
        "58508516fdddd4d83c74933b16e1c7661b30260244c1f28398c47ee0bc786231",
        "SANSA manifest digest differs from the frozen authority"
    );
    let bytes = std::fs::read(directory.join(path)).expect("frozen SANSA suite");
    let digest: String = Sha256::digest(&bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    assert_eq!(digest, suite_ref["content_sha256"]);
    let suite: Value = serde_json::from_slice(&bytes).expect("SANSA vectors");
    assert_eq!(suite["id"], suite_ref["id"]);

    let source = "<tag(\"Hello\", \"World\")>\nhost@{<glyph@{size = 1}>} = 1\n";
    let options = CompileOptions {
        max_attribute_depth: 2,
        ..CompileOptions::default()
    };
    let limits = TelexLimits {
        max_attribute_depth: options.max_attribute_depth,
        ..TelexLimits::default()
    };
    let exported = aeon_to_telex(
        source,
        CompileToTelexOptions {
            compile: options.clone(),
            telex: ExportTelexOptions {
                limits,
                ..ExportTelexOptions::default()
            },
        },
    );
    assert!(
        exported.compile.errors.is_empty(),
        "{:?}",
        exported.compile.errors
    );
    let telex = exported.telex.unwrap_or_else(|| {
        panic!(
            "AES provider encodes the frozen topology: {:?}",
            exported.encode_error
        )
    });
    let mut load_options = TelexLoadOptions::default();
    load_options.finalize.limits = limits;
    let imported = load_telex_str::<Value>(&telex, load_options)
        .expect("AES provider loads and validates the frozen topology");
    let records = &imported.parsed.records;
    assert!(
        records
            .iter()
            .any(|record| record.get("path") == Some("$.tag")
                && record.get("kind") == Some("NodeLiteral")
                && record.get("tag") == Some("tag"))
    );
    assert!(
        !records
            .iter()
            .any(|record| record.get("path") == Some("$.tag[0][0]"))
    );

    let namespace = AeonSansaNamespace::compile(
        source,
        options,
        AeonSansaScope::Payload,
        AeonNumericMaterialization::Lossless,
    )
    .expect("native namespace matching the CTS topology");
    let telex_namespace = AeonSansaNamespace::new(
        load_telex_graph_str(&telex, &limits).expect("load the frozen topology as a graph"),
        AeonSansaScope::Payload,
        AeonNumericMaterialization::Lossless,
    );
    let cases = suite["tests"].as_array().expect("cases");
    assert_eq!(cases.len(), 5);
    for case in cases {
        let id = case["id"].as_str().expect("case ID");
        assert_eq!(
            case["input"]["namespace"], "sansa-node-model-revision",
            "{id}"
        );
        let source = case["input"]["source"].as_str().expect("SANSA address");
        let result = namespace.resolve_address(source, &Default::default());
        let addresses: Vec<_> = result
            .bindings
            .iter()
            .map(|binding| binding.address())
            .collect();
        let telex_result = telex_namespace.resolve_address(source, &Default::default());
        assert_eq!(result.is_ok(), telex_result.is_ok(), "{id}");
        assert_eq!(
            addresses,
            telex_result
                .bindings
                .iter()
                .map(|binding| binding.address())
                .collect::<Vec<_>>(),
            "{id}"
        );
        for address in &addresses {
            assert!(
                records
                    .iter()
                    .any(|record| record.get("path") == Some(address)),
                "{id}: resolved {address} must be an AES record from the same AEON source"
            );
        }
        assert_eq!(
            json!({"ok": result.is_ok(), "addresses": addresses}),
            case["expected"],
            "{id}"
        );
    }
}
