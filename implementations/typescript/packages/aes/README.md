# @altopelago/aeon-aes

Assignment Event Stream emission, portable projection, and Telex v1 codec.
Film v1 decoding is reader-first, with an opt-in encoder for the pinned AES
header cutover.

## Installation

```bash
pnpm add @altopelago/aeon-aes
```

## Usage

```ts
import { emitAssignmentEvents } from '@altopelago/aeon-aes';

const result = emitAssignmentEvents('answer = 42');

if (result.errors.length === 0) {
  console.log(result.events);
}
```

## What This Package Does

- emits Assignment Events from AEON source or parsed syntax
- formats and works with canonical AEON paths
- exposes event-level data used by AEOS validation, finalization, and tooling
- parses, validates, encodes, and canonicalizes `telex.aes` v1 streams
- decodes one-shot and incremental `film.aes` v1 streams, withholding complete
  acceptance until portable AES validation succeeds
- splits compact Telex datatypes into `datatype`, `generics`, and `clarifiers`

Generic arguments must be recursive datatype descriptors, never tagged numeric
or string literals. For example, `custom<1.0>` is invalid while
`custom<child[9007199254740993]>[2.0000000000000001]` preserves exact clarifier
strings. The Film reader and AES-events validator in this checkout run the frozen
tagged-node experimental CTS snapshots at 0.2. The published Film 0.4 reader target is verified with the pre-revision
source pinned in the historical CI lanes. TypeScript exposes a Film reader.

Film syntax inspection and incremental progress remain provisional and can
expose historical physical numeric generic tags. Their `FilmSyntaxStream` and
`FilmSyntaxRecord` types do not imply valid AES. Only `decodeFilm()` or an
incremental result with `status === 'complete'` returns validated type-only
records. Film and AES count `list<int>` as one level. The default maximum is
two. Leaf descriptors and clarifiers add no generic-bearing level.
Over-limit generic-bearing descriptors fail before generic allocation or descent.
Independent byte, count, component and malformed-input guards still apply.
`validateTelexRecords()` accepts untrusted/provisional records for diagnostics;
that does not grant them the validated writer input type.

## API

- `emitAssignmentEvents(input, options?)`
- `resolveRefs(events, { maxReferenceDepth, maxMaterializedWeight })` expands clones and preserves
  symbolic pointers. The inclusive Aeonic Limits default is 64 hops per
  branch. Zero allows no clone expansion. Cached targets retain their full
  logical depth. The optional weight limit counts copied portable AES
  occurrences once per destination. A clone keeps its receiver attributes
  and copies the attributes of bindings inside the target value.
- `projectPortableEvents(events)` emits the default body-only portable
  projection
- `adaptTypeScriptAssignmentEventsToPortableAes(events, options?)` returns the
  named `aeon.typescript.assignment-events.v0-to-aes.events.v1` compatibility
  result and its conversion report; optional exact `sourceBytes` derive a
  SHA-256 origin and convert native UTF-16 ranges to UTF-8 byte spans;
  `includeHeaders: true` selects `aeon.document.v1`. The adapter defaults to
  its historical header mapping; select `headerMapping: 'revised'` to project
  the v1 header address directly from native events.
- `parseTelex(input, options?)`
- `encodeTelex(records, options?)`
- `canonicalizeTelex(input, options?)`
- `validateTelex(input, options?)`
- `validateTelexRecords(records, options?)`
- Telex validation and complete Film decoding use the v1 header address mapping for
  `aeon.document.v1`: the header member `poem` is `header=$.poem`, separate
  from the body key `"aeon:poem"` at `path=$.["aeon:poem"]`.
- `decodeFilmSyntax(input, options?)` for provisional inspection
- `decodeFilm(input, options?)` for complete validated reads
- `IncrementalFilmDecoder`
- `aeonRadixDigitValue(character)` maps the case-sensitive Core radix alphabet
  (`0-9`, `A-Z`, `a-z`, `&`, `!`) to digit values 0 through 63
- `aeonRadixBaseFromDatatype(datatype)` resolves `decimal`, reserved radix
  aliases, and `radix[n]` declarations to bases 2 through 64
- canonical path helpers
- Assignment Event Stream types
  - emitted native events carry `sourcePlane: 'header' | 'body'`; consumers
    must not infer control-plane identity from an `aeon:` key prefix
- reconstructed candidate AES types:
  - `CandidateAES`
  - `CandidateAssignmentEvent`
  - `CandidateAttributeEntry`
  - `CandidateValue`

## Document header binding

Use the explicit [AES header cutover reader](../../../../docs/implementations/aes-header-cutover-reader.md)
when processing archived or mixed-revision streams. It takes trusted input and route
revision pins and a separate Film layout pin.

The [pinned source projector](../../../../docs/implementations/aes-header-cutover-source.md)
emits complete logical AES records from AEON source under trusted Core and
output mapping revisions. `encodeHeaderCutoverFilm` writes the resulting logical
records under explicit mapping and Film layout pins. The named assignment-event
compatibility adapter still emits its historical mapping. Core's
`compileToTelex(..., { includeHeaders: true })` and `exportTelex` now emit the v1
header mapping.

The [opt-in reprojector](../../../../docs/implementations/aes-header-cutover-reprojection.md)
converts logical records between pinned header mappings and validates both
the source and target streams before returning the result.

The [migration evidence gate](../../../../docs/implementations/aes-header-cutover-migration.md)
requires trusted content and same-claim mapping-binding verification before
accepting an integrity claim across the cutover. It does not authenticate
evidence itself.

The [staged Telex and Film encoders](../../../../docs/implementations/aes-header-cutover-staged.md)
retain provisional carrier bytes until complete validation of the logical
records and exact encoded carrier succeeds.

## When To Use It

Use this package when you need direct access to assignment events or the
encoding-neutral portable AES/Telex boundary.
If you want the stable application-facing entry point, prefer `@altopelago/aeon-core`.

## Notes

- AES is the structural event layer between parsing and downstream validation.
- Candidate AES types describe reconstructed validation input for speculative
  post-commit state. They do not define substrate materialization policy.
- This package does not materialize application objects.
- General Film support remains reader-first. The opt-in header cutover encoder
  is for qualified logical records under trusted revision pins; it does not
  enable durable Film storage or change the default projection.
- Film byte limits (`maxInputBytes`, `maxRecordBytes`, `maxFieldBytes`, and
  `maxBufferedBytes`) are format-local. Shared event and structural limits may
  be supplied flat or through `aesLimits`; Telex framing limits are never
  imported as Film byte policy.
- Schema validation belongs in `@altopelago/aeos-core`.
- JSON or map materialization belongs in `@altopelago/aeon-finalize`.
