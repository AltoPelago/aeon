//! Owned tagged-node frames for the explicit Telex 2 and Film 2 codecs.
//! This module performs no physical version detection or source rendering.
use super::{Diagnostic, Failure, Inspection, Record, validate_records};
use crate::SourcePlane;
use aes_telex::{AEON_DOCUMENT_PROJECTION, COMPLETE_AES_PROFILE, TelexRecord, film::FilmStream};

impl Inspection {
    /// Prepare a complete portable projection for a v2 tagged-node writer.
    /// The writer remains responsible for the physical limits and vocabulary.
    pub fn tagged_stream(&self, include_headers: bool) -> Result<FilmStream, Failure> {
        self.tagged_stream_with_provenance(include_headers, false)
    }

    /// Bind records to the exact UTF-8 source and original binding byte ranges
    /// when requested. The same stream backs portable JSON and tagged Telex 2.
    pub fn tagged_stream_with_provenance(
        &self,
        include_headers: bool,
        source_provenance: bool,
    ) -> Result<FilmStream, Failure> {
        let rows = if include_headers {
            self.project_document().map_err(Clone::clone)?
        } else {
            self.project_body()
                .map_err(Clone::clone)?
                .into_iter()
                .map(|row| Record::from_projection(SourcePlane::Body, row))
                .collect()
        };
        super::records::validate_records_with_limits(&rows, false, &self.descriptor_limits)
            .map_err(|diagnostic| Failure {
                stage: "aes",
                diagnostic,
            })?;
        let origin =
            source_provenance.then(|| crate::portable::source_origin(self.source.as_bytes()));
        let records = rows
            .into_iter()
            .map(|record| {
                let address = if record.plane == SourcePlane::Header {
                    "header"
                } else {
                    "path"
                };
                let span = if origin.is_some() {
                    let mut native = record.address.clone();
                    if record.plane == SourcePlane::Header {
                        native.insert_str(1, crate::pathing::HEADER_ROOT_SUFFIX);
                    }
                    let location = self.locations.get(&native).ok_or_else(|| Failure {
                        stage: "aes",
                        diagnostic: Diagnostic::new(
                            "AES_SOURCE_SPAN_INVALID",
                            "Missing original binding span",
                        )
                        .at_path(&native),
                    })?;
                    Some(location.binding)
                } else {
                    None
                };
                let mut fields = vec![
                    (address.to_owned(), record.address),
                    ("kind".into(), record.kind),
                ];
                for (name, value) in [
                    ("tag", record.tag),
                    ("identity", record.identity),
                    ("value", record.value),
                ] {
                    if let Some(value) = value {
                        fields.push((name.into(), value));
                    }
                }
                if let (Some(origin), Some(span)) = (&origin, span) {
                    fields.push(("origin".into(), origin.clone()));
                    fields.push((
                        "span".into(),
                        format!("{}:{}", span.start.offset, span.end.offset),
                    ));
                }
                Ok(match record.descriptor {
                    Some(d) => TelexRecord::with_datatype(fields, d),
                    None => TelexRecord::new(fields),
                })
            })
            .collect::<Result<Vec<_>, Failure>>()?;
        Ok(FilmStream {
            records,
            profile: COMPLETE_AES_PROFILE.into(),
            profile_explicit: false,
            projection: include_headers.then(|| AEON_DOCUMENT_PROJECTION.to_owned()),
            projection_explicit: include_headers,
        })
    }
}

/// Admit an already decoded, complete, tagged document for source reconstruction.
/// A body-only stream does not establish header absence. Reject provenance and
/// extension fields which cannot survive a round trip through AEON source.
pub fn tagged_document(stream: &FilmStream) -> Result<Vec<Record>, Diagnostic> {
    if stream.profile != COMPLETE_AES_PROFILE
        || !stream.projection_explicit
        || stream.projection.as_deref() != Some(AEON_DOCUMENT_PROJECTION)
    {
        return Err(Diagnostic::new(
            "INCOMPLETE_DOCUMENT",
            "Expected a complete document projection",
        ));
    }
    let loss = || {
        Diagnostic::new(
            "LOSSY_RECONSTRUCTION",
            "Expected a lossless portable record",
        )
    };
    let mut rows = Vec::with_capacity(stream.records.len());
    for r in &stream.records {
        let (plane, address) = match (r.get("header"), r.get("path")) {
            (Some(address), None) => (SourcePlane::Header, address),
            (None, Some(address)) => (SourcePlane::Body, address),
            _ => return Err(loss()),
        };
        let mut fields = std::collections::HashSet::new();
        for (key, _) in r.fields() {
            if !matches!(
                key.as_str(),
                "header" | "path" | "kind" | "identity" | "datatype" | "tag" | "value"
            ) || !fields.insert(key)
            {
                return Err(loss());
            }
        }
        rows.push(Record {
            plane,
            address: address.into(),
            kind: r.get("kind").ok_or_else(loss)?.into(),
            tag: r.get("tag").map(str::to_owned),
            identity: r.get("identity").map(str::to_owned),
            descriptor: r.datatype().cloned(),
            value: r.get("value").map(str::to_owned),
        });
    }
    validate_records(&rows, false)?;
    Ok(rows)
}
