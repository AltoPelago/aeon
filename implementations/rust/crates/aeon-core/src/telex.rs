//! AEON's two explicit Telex contracts. Both use the document header mapping
//! with decoded member names. The revised contract requires tagged nodes.
use aes_telex::{
    ParsedTelex, TelexEncodeError, TelexLimits, TelexRecord, TelexSyntaxError, ValidationResult,
    film::FilmStream, v2,
};

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum TelexEdition {
    /// Telex 2 with tagged nodes and the revised literal vocabulary.
    #[default]
    Revised,
    /// Telex 1 for historical readers and writers.
    Legacy,
}

impl TelexEdition {
    /// Decode the selected wire syntax. Validate records separately before use.
    pub fn parse(
        self,
        source: &str,
        limits: &TelexLimits,
    ) -> Result<ParsedTelex, TelexSyntaxError> {
        match self {
            Self::Revised => v2::parse_telex(source, limits),
            Self::Legacy => aes_telex::parse_telex_with_limits(source, limits),
        }
    }

    #[must_use]
    pub fn validate(
        self,
        records: &[TelexRecord],
        profile: &str,
        projection: Option<&str>,
        registered_fields: &[&str],
        limits: &TelexLimits,
    ) -> ValidationResult {
        match self {
            Self::Revised => v2::validate_records(
                records,
                profile,
                projection,
                v2::Nodes::Tagged,
                registered_fields,
                limits,
            ),
            Self::Legacy => aes_telex::validate_telex_records_with_projection_and_limits(
                records,
                profile,
                projection,
                registered_fields,
                limits,
            ),
        }
    }

    /// Validate borrowed inputs before importing them into an owned Telex 2 frame.
    pub fn write_records(
        self,
        records: &[TelexRecord],
        profile: Option<&str>,
        projection: Option<&str>,
        limits: &TelexLimits,
    ) -> Result<String, TelexEncodeError> {
        if self == Self::Legacy {
            return aes_telex::encode_telex_with_projection_and_limits(
                records, profile, projection, limits,
            );
        }
        let failure = |error| encode_error(error, records.len(), limits);
        if records.len() > limits.max_events {
            return Err(failure(v2::Error::Input("AES_LIMIT_EXCEEDED")));
        }
        let context = || FilmStream {
            records: Vec::new(),
            profile: profile
                .unwrap_or(aes_telex::COMPLETE_AES_PROFILE)
                .to_owned(),
            profile_explicit: profile.is_some(),
            projection: projection.map(str::to_owned),
            projection_explicit: projection.is_some(),
        };
        // Empty explicit context fields precede record errors in the codec.
        if profile == Some("") || projection == Some("") {
            return self.write(&context(), limits);
        }
        let checked = self.validate(
            records,
            profile.unwrap_or(aes_telex::COMPLETE_AES_PROFILE),
            projection,
            &[],
            limits,
        );
        if !checked.valid {
            return Err(failure(v2::Error::Aes(checked.diagnostics)));
        }
        check_wire_budget(records, profile, projection, limits)?;
        self.write(
            &FilmStream {
                records: records.to_vec(),
                ..context()
            },
            limits,
        )
    }

    /// Encode a frame without changing its explicit context.
    pub fn write(
        self,
        stream: &FilmStream,
        limits: &TelexLimits,
    ) -> Result<String, TelexEncodeError> {
        match self {
            Self::Revised => v2::write_telex(stream, v2::Nodes::Tagged, limits)
                .map_err(|error| encode_error(error, stream.records.len(), limits)),
            Self::Legacy => aes_telex::encode_telex_with_projection_and_limits(
                &stream.records,
                stream.profile_explicit.then_some(stream.profile.as_str()),
                stream.projection.as_deref(),
                limits,
            ),
        }
    }
}

// Keep the existing compile/export diagnostic surface, including counters.
fn encode_error(error: v2::Error, count: usize, limits: &TelexLimits) -> TelexEncodeError {
    let mut result = TelexEncodeError {
        code: error.code(),
        detail: error.to_string(),
        counter: None,
        observed: None,
        limit: None,
    };
    match error {
        v2::Error::Write(error) => return error,
        v2::Error::Aes(diagnostics) => {
            if let Some(first) = diagnostics.into_iter().next() {
                result.detail = first.message;
                result.counter = first.counter;
                result.observed = first.observed;
                result.limit = first.limit;
            }
        }
        v2::Error::Input("AES_LIMIT_EXCEEDED") if count > limits.max_events => {
            result.counter = Some("max_events");
            result.observed = Some(count);
            result.limit = Some(limits.max_events);
        }
        _ => {}
    }
    result
}

// The v2 writer takes an owned frame. Check physical limits on borrowed
// fields first, in codec order, until AES provides a borrowed v2 writer.
fn check_wire_budget(
    records: &[TelexRecord],
    profile: Option<&str>,
    projection: Option<&str>,
    limits: &TelexLimits,
) -> Result<(), TelexEncodeError> {
    fn check(counter: &'static str, observed: usize, limit: usize) -> Result<(), TelexEncodeError> {
        if observed <= limit {
            return Ok(());
        }
        Err(TelexEncodeError {
            code: "TELEX_LIMIT_EXCEEDED",
            detail: format!("{counter} observed value {observed} exceeds configured limit {limit}"),
            counter: Some(counter),
            observed: Some(observed),
            limit: Some(limit),
        })
    }
    let mut decoded = 0usize;
    let mut encoded = "telex.aes=2".len();
    check("max_line_bytes", encoded, limits.max_line_bytes)?;
    let mut payload = |value: &str| {
        decoded = decoded.saturating_add(value.len());
        check(
            "max_decoded_payload_bytes",
            decoded,
            limits.max_decoded_payload_bytes,
        )
    };
    let line = |total: &mut usize, name: &str, value: &str| {
        let size = value.bytes().fold(name.len() + 1, |n, b| {
            n.saturating_add(match b {
                b'\\' | b'\n' | b'\r' | b'\t' | 0 => 2,
                1..=15 => 5,
                16..=31 | 127 => 6,
                _ => 1,
            })
        });
        check("max_line_bytes", size, limits.max_line_bytes)?;
        *total = total.saturating_add(1).saturating_add(size);
        check("max_input_bytes", *total, limits.max_input_bytes)
    };
    for (key, field) in [("profile", profile), ("projection", projection)] {
        if let Some(value) = field {
            payload(value)?;
            line(&mut encoded, key, value)?;
        }
    }
    const ORDER: [&str; 9] = [
        "header", "path", "kind", "tag", "datatype", "identity", "value", "origin", "span",
    ];
    let mut fields = Vec::new();
    for record in records {
        check(
            "max_fields_per_event",
            record.fields().len(),
            limits.max_fields_per_event,
        )?;
        let datatype = record
            .datatype()
            .filter(|d| !d.generics.is_empty() || !d.clarifiers.is_empty())
            .map(aes_telex::format_datatype_descriptor);
        let value_at = |i: usize| {
            let (key, value) = &record.fields()[i];
            if key == "datatype" {
                datatype.as_deref().unwrap_or(value)
            } else {
                value.as_str()
            }
        };
        fields.clear();
        for (i, (name, _)) in record.fields().iter().enumerate() {
            payload(value_at(i))?;
            fields.push((
                ORDER.iter().position(|x| x == name).unwrap_or(ORDER.len()),
                name,
                i,
            ));
        }
        fields.sort_unstable();
        encoded = encoded.saturating_add(1);
        for &(_, name, i) in &fields {
            line(&mut encoded, name, value_at(i))?;
        }
    }
    check(
        "max_input_bytes",
        encoded.saturating_add(1),
        limits.max_input_bytes,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn borrowed_limits_agree_with_the_owned_codec() {
        let frame = FilmStream {
            records: ["StringLiteral", "ProseLiteral"]
                .into_iter()
                .enumerate()
                .map(|(i, kind)| {
                    TelexRecord::new(vec![
                        (
                            "value".into(),
                            if i == 1 {
                                "normalized prose".into()
                            } else {
                                "☀\t\\\u{1}\u{1f}\n".into()
                            },
                        ),
                        ("path".into(), format!("$.x{i}")),
                        ("kind".into(), kind.into()),
                    ])
                })
                .collect(),
            profile: aes_telex::COMPLETE_AES_PROFILE.into(),
            profile_explicit: true,
            projection: Some("aeon.document.v1".into()),
            projection_explicit: true,
        };
        let edition = TelexEdition::Revised;
        let defaults = TelexLimits::default();
        edition.write(&frame, &defaults).expect("valid control");
        for bound in 0..=200 {
            for limits in [
                TelexLimits {
                    max_decoded_payload_bytes: bound,
                    ..defaults
                },
                TelexLimits {
                    max_line_bytes: bound,
                    ..defaults
                },
                TelexLimits {
                    max_input_bytes: bound,
                    ..defaults
                },
                TelexLimits {
                    max_fields_per_event: bound,
                    ..defaults
                },
            ] {
                assert_eq!(
                    edition.write_records(
                        &frame.records,
                        Some(&frame.profile),
                        frame.projection.as_deref(),
                        &limits
                    ),
                    edition.write(&frame, &limits)
                );
            }
        }
    }
}
