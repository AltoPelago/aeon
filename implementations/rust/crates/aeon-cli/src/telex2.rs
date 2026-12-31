//! Temporary bridge from the released Core carrier types to the pinned
//! Telex 2 writer. Remove when Core and the CLI use the same AES release.
use aes_v2::{
    ClarifierKind, DatatypeClarifier, DatatypeDescriptor, GenericArgument, TelexLimits,
    TelexRecord, film::FilmStream, v2,
};

/// The registry codec numbers the outer application zero. Use the logical
/// source settings directly, including zero, for the revised descriptor.
pub(super) fn limits(
    policy: aes_telex::TelexLimits,
    max_generic_depth: usize,
    max_generic_arguments: usize,
    max_datatype_components: usize,
    max_clarifier_values: usize,
) -> TelexLimits {
    TelexLimits {
        max_generic_depth,
        max_generic_arguments,
        max_datatype_components,
        max_clarifier_values,
        max_input_bytes: policy.max_input_bytes,
        max_line_bytes: policy.max_line_bytes,
        max_fields_per_event: policy.max_fields_per_event,
        max_events: policy.max_events,
        max_decoded_payload_bytes: policy.max_decoded_payload_bytes,
        max_path_depth: policy.max_path_depth,
        max_path_characters: policy.max_path_characters,
        max_attribute_depth: policy.max_attribute_depth,
        max_value_nesting_depth: policy.max_value_nesting_depth,
        max_string_codepoints: policy.max_string_codepoints,
        max_key_segment_codepoints: policy.max_key_segment_codepoints,
        max_list_items: policy.max_list_items,
        max_tuple_items: policy.max_tuple_items,
    }
}

pub(super) fn write(
    stream: &aes_telex::film::FilmStream,
    limits: &TelexLimits,
) -> Result<String, v2::Error> {
    let tagged = FilmStream {
        records: stream.records.iter().map(lift_record).collect(),
        profile: stream.profile.clone(),
        profile_explicit: stream.profile_explicit,
        projection: stream.projection.clone(),
        projection_explicit: stream.projection_explicit,
    };
    v2::write_telex(&tagged, v2::Nodes::Tagged, limits)
}

fn lift_descriptor(value: &aes_telex::DatatypeDescriptor) -> DatatypeDescriptor {
    DatatypeDescriptor {
        datatype: value.datatype.clone(),
        generics: value
            .generics
            .iter()
            .map(|argument| match argument {
                aes_telex::GenericArgument::Datatype(nested) => {
                    GenericArgument::Datatype(lift_descriptor(nested))
                }
                aes_telex::GenericArgument::NumberLiteral(number) => {
                    GenericArgument::NumberLiteral(number.clone())
                }
            })
            .collect(),
        clarifiers: value
            .clarifiers
            .iter()
            .map(|clarifier| DatatypeClarifier {
                kind: match clarifier.kind {
                    aes_telex::ClarifierKind::StringLiteral => ClarifierKind::StringLiteral,
                    aes_telex::ClarifierKind::NumberLiteral => ClarifierKind::NumberLiteral,
                },
                value: clarifier.value.clone(),
            })
            .collect(),
    }
}

fn lift_record(record: &aes_telex::TelexRecord) -> TelexRecord {
    let fields = record.fields().to_vec();
    match record.datatype() {
        Some(datatype) => TelexRecord::with_datatype(fields, lift_descriptor(datatype)),
        None => TelexRecord::new(fields),
    }
}
