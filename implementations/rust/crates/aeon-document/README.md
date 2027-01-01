# AltoPelago AEON Document

`altopelago-aeon-document` is the immutable, capability-aware document graph
used by the public Rust AEON facade. It is imported as `aeon_document`.

Build a graph with `AeonDocument::compile`, `AeonDocument::from_portable_events`,
or `AeonDocument::from_telex_str`. Each route provides ordered topology,
attribute-space ownership, and payload, header, and full-document views.
The optional SANSA runtime adapter lives in `altopelago-aeon`.

`AeonDocument::from_telex_str` reads tagged Telex 2. For historical Telex 1
use `AeonDocument::from_telex_str_with_edition(source, limits,
aeon_core::TelexEdition::Legacy)`. Each reader accepts only its own edition.

The Telex loader checks the supported complete AES profile and projection
using the supplied codec limits. `telex()` exposes the decoded stream with
record and field order, structured datatypes, and opaque fields.
`telex_record(node_id)` links a graph event to its original decoded record.
The stream can be re-encoded with the Telex codec, whose canonical output
may change field order and wire spelling.

Body records retain their supplied order in the sidecar even when children
precede their parents. Graph navigation preserves member sibling order and
uses the explicit indexes of positional children. The AEON document projection
requires header records in depth-first order.

The graph reports its input route, profile, projection, and capabilities.
Portable extensions and other unknown fields remain opaque and make
`semantic_projection` partial. This capability describes what the graph
represents within the declared AES projection. Contract-specific payload
validation remains with the relevant consumer. Telex can carry origin
identifiers and spans, while original AEON bytes and authored spellings
are unavailable from this route.

This crate is an implementation API, not AEON specification authority. See the
[AltoPelago AEON project](https://github.com/AltoPelago/aeon) for the complete
implementation and conformance documentation.
