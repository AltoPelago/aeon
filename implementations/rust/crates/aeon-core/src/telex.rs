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
        let mut stream = FilmStream {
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
            return self.write(&stream, limits);
        }
        // Recursive descriptor cloning is unsafe until depth and arity pass.
        if records.iter().any(|record| record.datatype().is_some()) {
            let checked = self.validate(records, &stream.profile, projection, &[], limits);
            if !checked.valid {
                return Err(failure(v2::Error::Aes(checked.diagnostics)));
            }
        }
        stream.records = records.to_vec();
        self.write(&stream, limits)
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
