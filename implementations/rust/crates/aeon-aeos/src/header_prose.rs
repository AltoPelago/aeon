//! Explicit source and established-event entry points for the revised target.
use super::*;
use aeon_core::{
    CompileOptions, Diagnostic, SourcePlane,
    header_prose::{self, Failure, Record},
};

/// Always inspect the supplied source and its claim before evaluating any rules.
pub fn validate_document(
    source: &str,
    schema: &Schema,
    compile: CompileOptions,
    options: &ValidationOptions,
) -> Result<ResultEnvelope, Box<Failure>> {
    let doc = header_prose::inspect(source, compile);
    doc.aeos_gate().map_err(Clone::clone)?;
    let rows = doc.project_document().map_err(Clone::clone)?;
    validate_schema_stream(&rows, false, schema, options).map_err(|diagnostic| {
        Box::new(Failure {
            stage: "aes",
            diagnostic: *diagnostic,
        })
    })
}

/// Schema-only validation of established tagged AES. The caller supplies
/// the two planes explicitly. No claim about the original source is made.
pub fn validate_schema_stream(
    rows: &[Record],
    partial_body: bool,
    schema: &Schema,
    options: &ValidationOptions,
) -> Result<ResultEnvelope, Box<Diagnostic>> {
    header_prose::validate_records(rows, partial_body)?;
    // Restore attribute ownership independently on each plane before rebasing.
    let mut records = Vec::with_capacity(rows.len());
    for row in rows {
        let address_field = if row.plane == SourcePlane::Header {
            "header"
        } else {
            "path"
        };
        let mut fields = vec![
            (address_field.to_owned(), row.address.clone()),
            ("kind".to_owned(), row.kind.clone()),
        ];
        for (name, value) in [
            ("tag", &row.tag),
            ("identity", &row.identity),
            ("value", &row.value),
        ] {
            if let Some(value) = value {
                fields.push((name.to_owned(), value.clone()));
            }
        }
        records.push(match &row.descriptor {
            Some(d) => TelexRecord::with_datatype(fields, d.clone()),
            None => TelexRecord::new(fields),
        });
    }
    Ok(validate_portable_planes(&records, Some(schema), options))
}

/// Keep the original kind and datatype together in the first alternative.
/// Existing common restrictions are never overwritten when extending a union.
pub fn add_alternative(initial: &JsonValue, alternative: &JsonValue) -> Option<JsonValue> {
    let mut common = initial.as_object()?.clone();
    alternative.as_object()?;
    if !common.contains_key("any_of") {
        let mut first = serde_json::Map::new();
        common.retain(|key, value| {
            let shared = matches!(
                key.as_str(),
                "required" | "find_at_least" | "find_at_most" | "attributes" | "closed_attributes"
            );
            if !shared {
                first.insert(key.clone(), value.clone());
            }
            shared
        });
        common.insert(
            "any_of".into(),
            JsonValue::Array(vec![JsonValue::Object(first)]),
        );
    }
    common
        .get_mut("any_of")?
        .as_array_mut()?
        .push(alternative.clone());
    Some(JsonValue::Object(common))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn scope_and_claim_are_not_schema_options() {
        let schema: Schema =
            serde_json::from_value(json!({"rules":[],"world":"closed"})).expect("schema");
        let opts = CompileOptions {
            mode: Some(aeon_core::BehaviorMode::Transport),
            ..Default::default()
        };
        let failure = validate_document(
            ":mode=|strict|\nx=>`text`",
            &schema,
            opts,
            &Default::default(),
        )
        .expect_err("claim");
        assert_eq!(failure.diagnostic.code, "UNTYPED_VALUE_IN_STRICT_MODE");
        let result = validate_document(
            ":x=>`hello`",
            &schema,
            Default::default(),
            &Default::default(),
        )
        .expect("document");
        assert!(result.errors.is_empty());
    }

    #[test]
    fn first_alternative_owns_value_constraints() {
        let initial =
            json!({"required":true,"kind":"StringLiteral","datatype":"string","min_length":7});
        let other = json!({"kind":"ProseLiteral"});
        let constraints = add_alternative(&initial, &other).expect("compose");
        assert_eq!(
            constraints,
            json!({"required":true,"any_of":[{"kind":"StringLiteral","datatype":"string","min_length":7},other]})
        );
        let schema =
            serde_json::from_value(json!({"rules":[{"path":"$.x","constraints":constraints}]}))
                .expect("schema");
        let result = validate_document("x=>`hi`", &schema, Default::default(), &Default::default())
            .expect("document");
        assert!(result.errors.is_empty());
    }
}
