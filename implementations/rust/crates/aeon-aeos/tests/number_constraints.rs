use aeon_aeos::{ResultEnvelope, validate, validate_document};
use serde_json::{Value, json};

fn run(value: Value, constraints: Value) -> ResultEnvelope {
    let input = json!({
        "aes": [{
            "key": "n", "path": {"segments": [{"type":"root"}, {"type":"member", "key":"n"}]},
            "value": value,
            "span": [3, 6],
        }],
        "schema": {"rules": [{"path":"$.n", "constraints":constraints}]},
        "options": {}
    });
    validate(&serde_json::from_value(input).expect("envelope"))
}

fn codes(result: &ResultEnvelope) -> Vec<&str> {
    result.errors.iter().map(|e| e.code.as_str()).collect()
}

#[test]
fn numeric_form_and_exact_integrality_are_independent() {
    for (raw, form, integral) in [
        ("42", "integer", true),
        ("+4_2.00", "decimal", true),
        ("-.5", "decimal", false),
        ("9007199254740992.0000000000001", "decimal", false),
        ("1.0E+03", "exponent", true),
        ("4.2e1", "exponent", true),
        ("4.2e0", "exponent", false),
        ("-120.00e-1", "exponent", true),
        ("12e-1", "exponent", false),
        ("-0.000e-9999999999999999999999999", "exponent", true),
        ("1e-9999999999999999999999999", "exponent", false),
        (".1e+9999999999999999999999999", "exponent", true),
    ] {
        let n = json!({"type":"NumberLiteral","raw":raw});
        let result = run(
            n.clone(),
            json!({"kind":"NumberLiteral", "number_form":form, "integral":integral}),
        );
        assert!(result.ok, "{raw} {result:?}");
        let guarantees = &result.guarantees["$.n"];
        assert_eq!(
            guarantees.iter().any(|g| g == "integer-representable"),
            integral,
            "{raw}"
        );
        assert!(guarantees.iter().any(|g| g == "float-representable"));
        let inverse = run(n, json!({"integral": !integral}));
        assert_eq!(codes(&inverse), ["numeric_form_violation"], "{raw}");
        assert_eq!(inverse.errors[0].span, Some([3, 6]));
    }
    let both = run(
        json!({"type":"NumberLiteral","value":"4.2e0"}),
        json!({"number_form":"integer", "integral":true}),
    );
    assert_eq!(
        codes(&both),
        ["numeric_form_violation", "numeric_form_violation"]
    );
}

#[test]
fn canonical_exponents_retain_their_form() {
    let schema = serde_json::from_value(json!({"rules":[{"path":"$.n","constraints":{
        "kind":"NumberLiteral", "number_form":"exponent", "integral":true
    }}]}))
    .expect("schema");
    for text in ["n = 1.0E+03", "n = 1e3"] {
        let result = validate_document(text, &schema, Default::default(), &Default::default())
            .expect("document");
        assert!(result.ok, "{text} {result:?}");
    }
}

#[test]
fn removed_aliases_and_malformed_policies_are_rejected_recursively() {
    for (constraint, error) in [
        (json!({"type":"StringLiteral"}), "unknown_constraint_key"),
        (json!({"type_is":"tuple"}), "unknown_constraint_key"),
        (json!({"kind":"IntegerLiteral"}), "invalid_schema_policy"),
        (json!({"kind":"FloatLiteral"}), "invalid_schema_policy"),
        (json!({"kind":""}), "invalid_schema_policy"),
        (json!({"container_kind":"array"}), "invalid_schema_policy"),
        (json!({"number_form":"float"}), "invalid_schema_policy"),
        (json!({"integral":"false"}), "invalid_schema_policy"),
        (json!({"integral":1}), "invalid_schema_policy"),
    ] {
        let result = run(
            json!({"type":"NumberLiteral","raw":"10"}),
            json!({"attributes":{"v":{"any_of":[constraint]}}}),
        );
        assert_eq!(codes(&result), [error]);
        assert_eq!(result.errors[0].path.as_deref(), Some("$.n.@.v.any_of[0]"));
        assert!(result.errors[0].span.is_none());
    }
}

#[test]
fn non_numbers_and_omitted_datatypes_produce_distinct_failures() {
    let value = json!({"type":"InfinityLiteral","raw":"Infinity"});
    let constraints = json!({"kind":"NumberLiteral", "number_form":"integer", "integral":false});
    let result = run(value.clone(), constraints.clone());
    assert_eq!(codes(&result), ["kind_mismatch"]);
    let mut widened = constraints;
    widened["allow_infinity"] = json!(true);
    assert_eq!(codes(&run(value, widened)), ["constraint_inapplicable"]);
    let text = json!({"type":"StringLiteral", "value":"42"});
    let mismatches = run(
        text,
        json!({"kind":"NumberLiteral", "datatype":"count", "integral":true}),
    );
    assert_eq!(codes(&mismatches), ["datatype_mismatch", "kind_mismatch"]);
}

#[test]
fn numeric_rules_apply_to_alternatives_and_nested_attributes() {
    let alternatives = json!({"any_of":[{"number_form":"decimal"}, {"integral":false}]});
    let n = json!({"type":"NumberLiteral","raw":"4.2e1"});
    assert_eq!(codes(&run(n, alternatives.clone())), ["kind_mismatch"]);
    let schema = serde_json::from_value(json!({"rules":[{"path":"$.n","constraints":{
        "attributes":{"v":alternatives}
    }}]}))
    .expect("schema");
    for (text, ok) in [
        ("n@{v=42.0}=0", true),
        ("n@{v=4.2e0}=0", true),
        ("n@{v=42}=0", false),
    ] {
        let result = validate_document(text, &schema, Default::default(), &Default::default())
            .expect("document");
        assert_eq!(result.ok, ok, "{text} {result:?}");
        if !ok {
            assert_eq!(codes(&result), ["kind_mismatch"]);
            assert_eq!(result.errors[0].path.as_deref(), Some("$.n.@.v"));
        }
    }
}

#[test]
fn datatype_defaults_apply_exact_predicates() {
    let schema = serde_json::from_value(
        json!({"datatype_rules":{"number":{"kind":"NumberLiteral", "integral":true}}}),
    )
    .expect("schema");
    for (text, ok) in [("n:number=42.0", true), ("n:number=4.2e0", false)] {
        let result = validate_document(text, &schema, Default::default(), &Default::default())
            .expect("document");
        assert_eq!(result.ok, ok, "{text} {result:?}");
    }
}

#[test]
fn tuple_diagnostic_only_applies_to_an_immediate_tuple_child() {
    let schema = serde_json::from_value(json!({"rules":[
        {"path":"$.n[0][0]", "constraints":{"kind":"StringLiteral", "integral":true}},
        {"path":"$.n[0][1][0]", "constraints":{"kind":"StringLiteral"}},
    ]}))
    .expect("schema");
    let result = validate_document(
        "n = [(1.5, [2])]",
        &schema,
        Default::default(),
        &Default::default(),
    )
    .expect("document");
    assert_eq!(
        codes(&result),
        [
            "tuple_element_kind_mismatch",
            "kind_mismatch",
            "numeric_form_violation"
        ]
    );
}

#[test]
fn attribute_mismatches_follow_datatype_kind_and_container_order() {
    let schema = serde_json::from_value(json!({"rules":[
        {"path":"$.n", "constraints":{"attributes":{"v":{"datatype":"number","kind":"StringLiteral","container_kind":"list"}}}},
    ]})).expect("schema");
    let result = validate_document(
        "n@{v=1}=0",
        &schema,
        Default::default(),
        &Default::default(),
    )
    .expect("document");
    assert_eq!(
        codes(&result),
        ["datatype_mismatch", "kind_mismatch", "WRONG_CONTAINER_KIND"]
    );
}

#[test]
fn nested_attribute_defaults_apply_once_and_respect_explicit_overrides() {
    let mut input = json!({
        "aes": [{
            "key": "n", "path": {"segments": [{"type":"root"}, {"type":"member", "key":"n"}]},
            "value": {"type":"NumberLiteral", "raw":"0"},
            "annotations": {"count":{"datatype":"amount", "value":{"type":"NumberLiteral","raw":"1.5"}}}
        }],
        "schema": {"rules":[{"path":"$.n","constraints":{"attributes":{"count":{"required":true}}}}],
            "datatype_rules":{"amount":{"kind":"NumberLiteral", "integral":true}}},
        "options": {}
    });
    let evaluate =
        |input: &Value| validate(&serde_json::from_value(input.clone()).expect("envelope"));
    let result = evaluate(&input);
    assert_eq!(codes(&result), ["numeric_form_violation"]);
    assert_eq!(result.errors[0].path.as_deref(), Some("$.n.@.count"));
    input["schema"]["rules"][0]["constraints"]["attributes"]["count"]["integral"] = json!(false);
    assert!(evaluate(&input).ok);
    input["schema"]["rules"] = json!([]);
    assert_eq!(codes(&evaluate(&input)), ["numeric_form_violation"]);
}

#[test]
fn supplemental_rules_do_not_reinstate_overridden_datatype_defaults() {
    let counted = json!({"selector":"$.n", "constraints":{"find_at_least":1}});
    for primary in [
        json!({"path":"$.n", "constraints":{"integral":false}}),
        json!({"selector":"$.n", "constraints":{"integral":false}}),
    ] {
        for rules in [json!([primary, counted]), json!([counted, primary])] {
            let schema = serde_json::from_value(
                json!({"rules":rules, "datatype_rules":{"number":{"integral":true}}}),
            )
            .expect("schema");
            let result = validate_document(
                "n:number=1.5",
                &schema,
                Default::default(),
                &Default::default(),
            )
            .expect("document");
            assert!(result.ok, "{rules} {result:?}");
        }
    }
}

#[test]
fn only_selected_attributes_suppress_an_implicit_datatype_rule() {
    let override_count = json!({"attributes":{"count":{"integral":false}}});
    for (constraints, valid) in [
        (json!({"any_of":[override_count]}), true),
        (
            json!({"any_of":[{"kind":"NumberLiteral"}, override_count]}),
            false,
        ),
        (
            json!({"any_of":[{"kind":"StringLiteral"}, override_count]}),
            true,
        ),
        (json!({"any_of":[{"any_of":[override_count]}]}), true),
    ] {
        let schema = serde_json::from_value(json!({
            "rules":[{"path":"$.n", "constraints":constraints}],
            "datatype_rules":{"number":{"integral":true}}
        }))
        .expect("schema");
        let result = validate_document(
            "n@{count:number=1.5}=0",
            &schema,
            Default::default(),
            &Default::default(),
        )
        .expect("document");
        assert_eq!(result.ok, valid, "{constraints} {result:?}");
        if !valid {
            assert_eq!(codes(&result), ["numeric_form_violation"]);
            assert_eq!(result.errors[0].path.as_deref(), Some("$.n.@.count"));
        }
    }
}

#[test]
fn resolved_form_inherits_terminal_defaults_but_keeps_original_metadata() {
    for (source, constraints, violation) in [
        (
            "n:number=1.5\nx=~n",
            json!({"resolve_reference_form":true, "reference":"require"}),
            Some("$.x"),
        ),
        (
            "n:number=1.5\nx=~n",
            json!({"resolve_reference_form":true, "integral":false}),
            None,
        ),
        (
            "n=0\nx@{count:number=1.5}=~n",
            json!({"resolve_reference_form":true, "attributes":{"count":{}}}),
            Some("$.x.@.count"),
        ),
        (
            "n@{count:number=1}=0\nx@{count:number=1.5}=~n",
            json!({"resolve_reference_form":true, "attributes":{"count":{}}}),
            Some("$.x.@.count"),
        ),
    ] {
        let target_rule = if source.starts_with("n:number") {
            json!({"integral":false})
        } else {
            json!({})
        };
        let schema = serde_json::from_value(json!({
            "rules":[{"path":"$.n", "constraints":target_rule}, {"path":"$.x", "constraints":constraints}],
            "datatype_rules":{"number":{"integral":true}}
        })).expect("schema");
        let result = validate_document(source, &schema, Default::default(), &Default::default())
            .expect("document");
        assert_eq!(result.ok, violation.is_none(), "{source} {result:?}");
        if violation.is_some() {
            assert_eq!(
                codes(&result),
                ["numeric_form_violation"],
                "{source} {result:?}"
            );
            assert_eq!(
                result.errors[0].path.as_deref(),
                violation,
                "{source} {result:?}"
            );
        }
    }
}
