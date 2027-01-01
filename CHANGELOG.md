# Changelog

All notable implementation package changes are tracked here.

This changelog covers the implementation/package line. The AEON language,
specification, and CTS lines are versioned separately in their authority
repositories.

## Unreleased

## 0.22.0-rc.2 - 2027-01-01

- Build Rust and native Python against the published AES Telex 0.6.0-rc.1
  crate and TypeScript against SANSA 0.18.0-rc.1 from npm. Keep Rust SANSA
  at 0.17.0 and the WebAssembly package outside the release.
- Preserve prose values and omitted datatype annotations in TypeScript
  portable JSON using the revised AES vocabulary.
- Preserve diagnostic order when TypeScript Core combines large batches
  from compilation phases and validates nested typed values and annotations
  without spreading those diagnostics into function arguments.

## 0.22.0-rc.1 - 2027-01-01

Release candidate for the revised [AEON 1.0 header and prose grammar](docs/implementations/header-prose-consumers.md).

- **Breaking change** — Migrate legacy metadata into a leading header and
  choose prose or an ordinary string according to whitespace semantics.
  Source readers use the revised grammar by default. Select historical
  replay explicitly. Checked readers reject
  failed authored claims. TypeScript's unchecked `readAeon` can return a
  projection under an external mode alongside a failed claim. Use
  `readAeonChecked` to require a conforming document.
- TypeScript runtime, typed bindings and profile loading follow the SDK
  default. Browser Sofia and editor defaults remain historical.
- Rust SDK and CLI use the same AES Telex codec. Revised documents use
  Telex 2. Select Telex 1 explicitly for historical inputs.
- The native Python wheel and the pure Python CLI are separate distributions.
  See [release scope and prerequisites](RELEASING.md#scope).

## 0.21.0 - 2026-12-23

Coordinated implementation release for TypeScript, Rust and Python.
See the [document header migration guide](docs/migration-0.21.0.md).

- **Breaking change** — Telex and Film document records address header members
  relative to the header plane. For example, `aeon:version` maps to
  `header=$.version`. A literal `aeon:version` member keeps its prefix, including
  in JSON materialization. CLI reads assume the current mapping without revision
  flags. Regenerate older files from source. Telex canonicalization rejects
  invalid documents before emitting bytes.

- TypeScript Core switches header-inclusive Telex exports from the 0.20.0
  default to the canonical mapping. Body-only exports still omit headers.
- Rust and native Python use the Rust workspace pinned to
  `altopelago-aes-telex` 0.5.0. The pure Python implementation and CLI use
  the same portable header addresses.
- Add a Rust SDK loader for complete Telex document graphs. The graph exposes
  ordered decoded records, opaque fields, and supplied provenance with
  route-specific fidelity capabilities.

## 0.20.0 - 2026-12-20

- Publish the opt-in AES v1 canonical header reader, source projection,
  reprojection, migration evidence gate and staged Telex/Film encoders. These
  APIs require explicit mapping revisions and preserve the existing default
  Telex and Film mappings. The source projector admits named nodes in
  structured headers; the shared canonical header CTS qualifies the TypeScript
  adapter. Downstream exporters can select the new mapping explicitly.
- Bound pre-rejection work for staged Telex and Film output and reject
  nonrepresentable Film tags and oversized fields before encoding.
- **Breaking change for annotation consumers.** Structure, profile and
  instructions now appear directly in `kind` and lexer `channel` for both
  comment forms. The grouped `reserved` variant, `ReservedCommentSubtype`
  and the `subtype` field are removed. Update exhaustive matches and read
  the channel directly. Existing documents, attachment rules, AES and
  canonical output are unchanged. See the [migration notes](implementations/typescript/packages/annotation-stream/README.md#reading-annotation-kinds).
- Check packed TypeScript runtime dependencies against a clean consumer and
  retain the pinned Tooling compatibility lanes.

## 0.19.0 - 2026-12-14

- Prepare the Rust-backed Python distribution for CPython 3.12, 3.13 and
  3.14 with the isolated header namespace and the stable Rust parser fixes.
- Release the isolated native header namespace in TypeScript, Rust, and WASM.
  Source clones and pointers resolve only within the body. See the
  [header migration guide](docs/migration-0.19.0.md) for updating documents
  and native event consumers.
- Accept physical newlines between an identifier-backed value and the next
  tagged node in TypeScript, and after a node's datatype colon in Rust and
  WASM. The incremental Rust parser retains progress through node datatype
  layout across input chunks.
- Return zero portable AES JSON records when Rust inspection rejects input
  in its default mode. Explicit recovery continues to return diagnostic
  records with the errors.
- Qualify against Core 0.7 and AES projection 0.7. Portable AES and Telex v1
  retain the existing header field spelling and integrity scopes.

## 0.19.0-rc.2 - 2026-12-13

- Respect the selected header or payload scope in WASM event summaries and
  retain authored datatypes on top-level header rows.
- Add a browser Profile Editor for GP profile contracts. Expose the supported
  clarifier and named-shape rules and show which settings the Test action enforces.
- Advance the TypeScript and Rust package lines to the second release candidate.

## 0.19.0-rc.1 - 2026-12-11

- Give native TypeScript and Rust header addresses the root `$.<"aeon">`.
  Source clones and pointers are body-only. A legacy reference that obtained
  a header value now requires an explicit value or a prior body binding.
  AES and Telex v1 retain their existing header projection and integrity bytes.
- Adopt native header paths and body-only source references in pure Python.
- [Migrate documents and consumers that relied on header fallback](docs/migration-0.19.0.md).

## 0.18.2 - 2026-12-05

- Enable standalone positional Resolve in the JavaScript and Rust SDKs with
  SANSA 0.17.0. The Rust SDK's `sansa_positional` module uses an
  immutable AEON document snapshot for per-parent ranking.
- Apply counted AEOS selector value constraints alongside overlapping rules in
  TypeScript, matching Rust and Python.

## 0.18.1 - 2026-12-01

- Allow an explicitly empty quoted node tag in TypeScript, Rust, Python, and
  WASM. A named node uses the empty-string key. Indexed nodes keep their usual
  positions. Canonical AEON writes a childless empty-tag node as `<"">`.
- Preserve the empty `tag` field in portable records using SANSA 0.16.1 and
  AES Telex 0.4.1. Readers on the 0.18.0 contract reject the new form. Upgrade
  readers before emitting it to shared stores. See the
  [0.18.1 migration guide](docs/migration-0.18.1.md).
- Add opt-in newline advisories for decoded CRLF and bare CR during
  canonicalization. The formatter CLIs use `fmt --warn-newlines` and print
  the advisory on stderr. Canonical bytes and exit status stay the same.
- Include the AEOS 0.19 selector-rule changes. Use `find_at_least = 1`
  for the previous minimum-one-match behavior. On supported selectors,
  `required = true` requires the exact child suffix on each eligible
  parent. See [AEOS selector migration](docs/migration-0.18.1.md#aeos-selector-rules).

## 0.18.0 - 2026-11-30

- Prepare the stable TypeScript, Rust and Python releases of the intrinsic
  tagged-node model using AES Telex `0.4.0` and SANSA `0.16.0`.
- Retain the frozen experimental CTS scope and regenerate the WASM package.
  See the [migration guide](docs/migration-0.18.0.md) for typed nodes,
  direct child paths and carrier migration.

## 0.18.0-rc.1 - 2026-11-30

- TypeScript, Rust and Python accept standalone tagged-node bindings, such as
  `<tag("hello")>`. AEON structural references and SANSA use the same direct
  child paths. Portable AES, Telex and Film carry intrinsic node tags.
- Prepare the coordinated TypeScript, Rust and Python candidate with published
  AES Telex `0.4.0-rc.1` and SANSA `0.16.0-rc.1`, and regenerate the WASM
  artifact from the locked current source.
- Candidate conformance uses the frozen experimental node model snapshots.
  The [migration guide](docs/migration-0.18.0.md) describes the breaking node
  syntax, paths and carrier changes.

- Core preserves generic arguments and clarifiers on datatype annotations,
  including node heads. GP now owns the datatype-specific restrictions and
  accepts generic arguments on `symbol`, including strict
  `duration:symbol<time> = |1min|`. GP keeps the collection requirement for
  parameterized custom values. The opt-in `set.to.eleven.v1` test
  profile accepts any combination of Core-valid generic arguments and clarifiers.
  Core grammar and resource limits apply under both profiles. This behavior
  requires a successor to the immutable Core CTS 0.6 snapshot, whose rejection
  cases cover the former Core restrictions.

## 0.17.0 - 2026-11-25

### Published release

TypeScript, Rust and native Python 0.17.0 are published with verified SANSA
0.15.0 and AES Telex 0.3.2 providers and selected clean registry consumers.
Stable downstream adoption and selected website deployment are complete;
staging is owner-deferred. See [migration and supported entrypoints](docs/migration-0.17.0.md).
Existing compatibility, physical-target, profile and resource limits remain.

### Historical stable release preparation

The following records the prepublication gate checklist at the signed release
source. The published status above supersedes its then-open gates and hold.

- Advance the accepted TypeScript/Rust/native Python RC3 scope to stable
  metadata. Exact stable SANSA 0.15.0 and AES Telex 0.3.2 registry artifacts,
  locks, generated outputs, independent delta QA and required package/platform
  checks must be verified before publication. Existing RC artifacts stay immutable.
- Retain constrained structural-path references with SANSA-compliant indexes,
  read-only child identities, capable-provider property Resolve/direct Query and
  selected portable AEOS integration. Physical targets, replay/canonical contracts,
  consumer capability denials and scope boundaries remain unchanged from RC3.
- Include ordinary empty keys with duplicate checks, Unicode hardening,
  tag-container/headTag distinctions, bounded wildcard expansion and the delivered
  source-linked playground/highlighter/editor support. Experimental APIs retain
  their own statuses; literal parsing does not admit selectors as references.
- TypeScript keeps its selected 18-package roster. Rust and native Python retain
  separate signed implementation tags and exact registry-consumer gates. Aligned
  pure-Python source metadata is not a separate PyPI distribution.
- Newline clarification/local positional selectors remain deferred to 0.17.1.
  Existing compatibility/target assertions, 1.15x latency/1.20x memory budgets,
  stop/no-benchmark-retry and narrow identity V8 qualification limitation remain.
  No new blanket performance or exact binary reproducibility claim. Deployment
  remains separate and held. Stable publication is not established by this entry.

## 0.17.0-rc.3 - 2026-11-24

Fresh coordinated candidate using verified SANSA `0.15.0-rc.3` registry artifacts.
The previously published RC2 remains immutable. Candidate packaging, independent
QA and final affected consumer qualification remain required before publication.

### Fixed

- Pure Python SANSA direct and recursive Resolve expansion now observes
  `maxBindings` while iterating, rather than materializing the complete child
  population before rejection. Preserve binding identity, repeated occurrences,
  depth-first order and existing diagnostics, and close active iterators on early
  termination. Namespace construction and arbitrary adapter work remain separate.

## 0.17.0-rc.2 - 2026-11-23

Coordinated TypeScript/Rust/Python RC preparation. Publication, exact registry
consumers, independent QA and final combination acceptance are pending. Each
implementation retains its own signed tag and registry distribution; pure Python
is not implicitly a second PyPI publication because its metadata is aligned.

### Included scope

- Constrained structural-path AEON references share SANSA parsing and enforce
  SANSA-compliant index spellings while preserving actual targets, compatibility
  checks and canonical/integrity contracts.
- Read-only SANSA child identities and selected property Resolve/direct Query/
  portable AEOS integration across admitted reference providers. Member keys,
  node containers and direct heads are distinguished; result addresses remain
  structural and missing adapter capabilities fail closed.
- Empty ordinary keys with duplicate rejection, exact Unicode identity handling
  and the delivered Unicode wildcard/validation/search corrections.
- Source-linked AEON/SANSA playgrounds, shared browser highlighting, explicit
  empty Binding Set display, editor property literals and reviewed VSIX verifier
  fixes in their owning repositories. Artifact/host support is qualified separately.
- Preserve decoded values, references and source freshness during local playground
  edits; bounded structured-comment overflow metadata and regenerated WASM parity
  remain required by their existing guards.

### Migration and release gates

- See [0.17 migration and supported entrypoints](docs/migration-0.17.0.md).
  Pure Python remains Resolve-only; native Pytonic Query and portable AEOS are
  distinct surfaces. Inert literals do not acquire evaluation or reference rights.
- Newline clarification/warnings and local positional selectors are deferred to
  tentative0.17.1. Existing newline/index contracts are retained by this scope cut.
- The final provider version, registry integrity/locks and generated artifacts
  must be selected and independently reviewed before release. Existing private
  SANSA archives/Git pins are development evidence, not registry provenance.
- Compatibility/target-preservation controls and1.15x latency/1.20x memory budgets
  are unchanged. No new blanket V8 exception or exact WASM reproducibility claim.

## Earlier development checkpoints (historical)

The entries below retain original candidate status and intermediate source pins.
Current release scope/gates and the migration guide supersede their pending-
provider/Query/consumer or unconditional-publication-hold wording.


- Reserve `radix16` as a fixed base-16 radix datatype. The spelling
  `r:radix16 = %BEEF` preserves the authored datatype in AES and canonical
  source. Base-aware consumers resolve it to the same base as `radix[16]`.
  The coordinated SANSA dependency supports the alias in SDK mutation plans.

- Bound pending newline metadata after a structured comment exceeds its configured
  size limit, retaining one layout marker to preserve diagnostic precedence.
  Unterminated comments and token-retention aborts release pending metadata.
  Regenerate WASM and cover exact limits, split closers and streamed rejections.

- Rebuild the committed WASM artifact from merged Rust sources so physical LF/CRLF
  inside all seven block-comment channels remains a binding separator in process,
  canonical and streaming APIs. Add compiled-artifact byte-split regressions.
- Refresh the coordinated Rust/npm SANSA selection to merged main, retaining exact
  archive/lock/provenance agreement and prior archives. Release/deployment holds,
  reference targets and existing performance budgets remain unchanged.

- The coordinated property candidate separates container-only `&tag` and
  head-only `&headTag` across standalone SDK Resolve and Python/Core/native/WASM
  literal parsing. Child navigation stays explicit. Existing property capabilities,
  budgets, structural references and prohibited consumers remain unchanged.

### Standalone SDK property Resolve

- The coordinated Rust/TypeScript SDK candidates provide authoritative key/tag
  facets for standalone SANSA Resolve, preserving original handles, direct-head
  ownership and per-occurrence scope boundaries. The local SANSA dependency is
  pinned to development source `da76789aff29025affe180196e79ba5749c9e0a2`. Query,
  mutation, AEOS rule-selector and reference admission remain unchanged.
- Pure Python adds bounded property Addressing and authoritative standalone
  document Resolve. Rust Core parses inert property literals through the same
  pinned SANSA source; rebuilt CPython/WASM artifacts preserve their existing
  value and canonical-string APIs. Core's reduced Resolve namespace explicitly
  rejects property evaluation. See the implementation READMEs for Rust AST/source
  API changes and Python's closed detailed JSON export boundary. Owning review,
  playground, Query and final profile/cost qualification remain pending; no
  official release or deployment.

### Empty property keys

- Empty quoted property and attribute keys are accepted by the TypeScript, Rust and pure Python parsers, references and portable AES paths. `"" = ""` is an ordinary unique binding; SANSA integration uses a local development candidate. Specification/CTS transition, native artifacts and release acceptance remain pending.

### Unicode hardening

- Rust AEOS ordinary and attribute string-form constraints now use the existing UTF-16 unit contract; native Python inherits the correction on rebuild. Pure Python SANSA name patterns now match LF. Shared cross-runtime vectors protect exact Unicode keys/reference targets and canonical fixed points without normalization or new profile admission.

### Added

- Experimental TypeScript SDK namespaces expose declared binding identities through an explicit SANSA identity accessor. Returned paths remain structural. Read-only consumer support is described in the SDK and [AEOS selector contract](docs/aeos-child-identity-selectors.md); mutation and reference admission remain separately constrained.

- Experimental SANSA child-identity diagnostics retain the selected identity on unsupported/ambiguous failures in Python and Rust. Rust shared `Diagnostic` adds optional `identity`; Core `SansaResolveDiagnostic` adds optional `identity`, `limit`, and `observed`. Rust struct-literal callers must initialize these fields; existing shared constructors remain usable. Mutable CTS diagnostic assertions are strengthened; production performance and artifact qualification remain separate gates.

- Experimental Python document namespaces preserve declared identities across native and portable AES, keep header/body planes distinct, and reject foreign identity roots before inspection. Physical Unicode paths and node-head topology are retained. AEOS selector rules use a separate private validation namespace; AEOS path fields remain structural.

- Local experimental native Python standalone SANSA child-identity parser/render/Resolve support, with explicit namespace accessors, cumulative inspection budgets and bounded caller-AST normalization. References remain structural; AEOS selector rules use per-validation identity inspection budgets. Bridge verification and final release gates remain open.

- Local experimental Rust SANSA child-identity parser/Resolve support in Core and the shared runtime, with explicit structural metadata, inspection budgets, ambiguity failures and scoped SDK integration. The SDK pins the `0.15.0-rc.1` runtime source at immutable SANSA Git revision `0436666176c9225393c43a80b99d800d00b46452`; coordinated registry/version/lock verification remains release work. AEOS selector support follows its linked contract above; mutation and identity-reference admission remain constrained.

### Fixed

- Rust retains physical LF/CRLF from all completed block-comment channels as
  newline layout tokens, including incremental lexer pushes. Baseline and Sofia
  parsers now accept the adopted newline-separator behavior while preserving
  first-closer, literal-boundary and unterminated-comment rules.

- Python exposes physical LF/CRLF from completed plain and structured block comments
  as layout tokens, matching TypeScript at every newline-separator context.
  Single-line comments do not create separators; header bindings now enforce
  the same explicit-delimiter requirement. Literal payloads, compact-token
  boundaries and unterminated-comment errors retain their existing behavior.

- Rust retained header fields preserve declared structural identities through portable AES and document projection, including scoped SDK/Pytonic lookups and WASM header event summaries. `HeaderFields` adds a public `structural_ids` map; existing struct-literal callers must initialize it. Reference syntax, uniqueness validation and consumer admission are unchanged.

- Rust lexical canonicalization borrows LF-only, preamble-free input while preserving the historical preprocessing bytes and validation behavior.

- Rust Core standalone SANSA and native token/Sofia references now share structural-step parsing through private host cursors, preserving native aliases, source spans, diagnostics and constrained reference admission.

- Rust SDK direct clone materialization now resolves attribute targets, including nested and empty metadata objects, consistently with portable loading. Empty objects and nulls remain distinct.
- Rust compiler-backed AES export rejects header-only reference targets with `AES_COMPAT_HEADER_REFERENCE_TARGET`, preserving target identity and encoder limit precedence. Raw partial streams retain external body-reference support.

- Rust Core standalone SANSA and native token/Sofia references share structural index spelling checks. Reference indexes now reject leading zeroes, a leading plus and values above 999999, matching SANSA. Reference ASTs, target semantics and identity-selector admission are unchanged.

- TypeScript runtime clone resolution now uses Core's attribute-aware target
  index, avoiding false `RESOLVE_MISSING_TARGET` diagnostics for valid metadata
  references such as `x@{y=0}=1; z=~x.@.y`. Authored-order checks and header/body
  target precedence remain aligned with Core validation.

## 0.17.0-rc.1 - 2026-10-19

### Changed

- TypeScript clone/pointer references share SANSA structural-path grammar through its supported host cursor. Default indexes are unsigned decimal 0..999999; fractional, exponential, signed, underscore and out-of-bound spellings are rejected without truncation or rounding. Quoted member names and ordinary numeric values keep their semantics.
- Reference-safe canonical ordering reuses the same operation's validated authored AES emission. Authored and fresh rendered validation and concrete-target constraints remain.
- Structural identities remain metadata; identity/recursive reference selectors and generic reference engine/session/replay APIs are outside this release.

## 0.16.0 - 2026-10-17

Coordinated TypeScript, Rust, and Python implementation release; AEON remains
on the v1 language line. See the [0.16.0 migration guide](docs/migration-0.16.0.md)
for canonical source bytes, type-only generic arguments, and exact numeric
clarifier ASTs. Published 0.15.0 artifacts and historical authority snapshots
are unchanged.

### Added

- WASM now exposes standalone `canonicalize` APIs (async or on a loaded runtime)
  with an explicit `ordering: 'reference-safe-v1'` option, backed
  directly by Rust. Options are checked on both sides of the bridge, failures
  return diagnostics without partial text, and committed artifacts are regenerated
  with wasm-pack 0.14.0. PR CI checks immutable CTS/TypeScript parity using the
  actual binary. The default/process migration is described below.
- Native Python `altopelago.aeon.canonicalize` now offers keyword-only
  `ordering="reference-safe-v1"`, `max_ordering_edges`, and
  `max_attribute_depth` options backed directly by the Rust canonical API.
  Failures still raise
  `CompileError` without partial text. Installed-wheel behavior, typing, and
  immutable CTS/TypeScript byte parity are checked in PR CI.
- The pure-Python reference canonical API now offers
  `CanonicalizeOptions(ordering="reference-safe-v1")`, matching the
  TypeScript/Rust dependency-aware ordering contract. It validates authored
  Core references before sorting and checks the emitted document again,
  preserves indexed positions and metadata, and caps distinct projected edges
  with `max_ordering_edges`.

### Breaking

- Source canonicalization now defaults to `reference-safe-v1`, adopting
  immutable canonical CTS 0.4 in TypeScript, Rust and Python, including native
  Python, standalone WASM, all three `fmt` CLIs and WASM `processAeon` output.
  Authored missing/forward/self references fail before sorting; valid references
  are preserved by smallest-eligible Unicode-scalar ordering. Indexed positions
  are unchanged. Failures produce no partial source text. Explicit `lexical-v1`
  retains historical source bytes/behavior for compatibility; keep stored
  digests/signatures tied to their original contract. Integrity's legacy event
  projection, hash/receipt verification, `emitFromObject`, and Telex
  canonicalization are unchanged.
- AEON source generic arguments now require datatype descriptors. Bare numeric
  arguments such as `custom<1.0>` are rejected, including nested and node-head
  forms. Numeric clarifiers remain valid, including `list<custom[1.0]>`.
  Portable AES and Telex now enforce the same rule, including caller-supplied
  records and validated Film completion. TypeScript adopts AES Events CTS 0.2,
  Telex CTS 0.2, and reader-only Film CTS 0.4; pure-Python adopts the same AES
  Events and Telex targets. Rust adopts `altopelago-aes-telex` 0.3.1, and
  committed WASM artifacts include the new validation.
  Provisional Film inspection can still expose historical numeric generic tags,
  but those records cannot complete as accepted AES. TypeScript syntax/progress
  result types now distinguish those provisional records from validated output.
  Exact numeric clarifiers are unchanged. The Film logical-depth correction is
  recorded separately below.
- TypeScript and pure-Python parsers now represent numeric datatype clarifiers
  as exact `NumberLiteral` AST nodes rather than native numbers. Consumers
  inspecting those arrays must read the node's string `value` (or `raw` for
  source spelling); quoted clarifiers remain strings. Caller-constructed
  annotations still accept native numbers. Portable AES retains its existing
  tagged numeric-string representation.

### Fixed

- Adopt published `altopelago-aes-telex` 0.3.1 across Rust dependencies, lockfiles
  and pinned CI/release checkouts. Align the independent TypeScript Film reader
  with shared AES logical generic depth and advance its reader-only claim to
  immutable Film CTS 0.4: `list<int>` fits a maximum of zero, clarified leaves
  add no level, and over-limit generic-bearing descriptors fail before generic
  allocation or descent. Exercise all reader-decodable fixtures, including
  positive producer bytes, and preserve independent resource/malformed-input
  guards. Regenerate WASM for the updated locked Rust dependency graph.
  Consumer limits and Film wire/tags are unchanged; durable Film writing
  remains gated. The canonical default change is recorded separately above.
- Python and Rust Core now JSON-escape backslashes and control characters in
  quoted payload and reference-target paths, preserving decoded key identity
  through portable AES export, recursive node projection, and Telex round trips.
  Valid control-character keys no longer panic during Rust portable export.
  Ordinary identifiers and existing Unicode path formatting are unchanged.
- TypeScript now rejects reserved non-`node` arguments in binding-side
  `node<T>` claims even when the argument has clarifiers, the claim annotates
  metadata or an anonymous item, or the value is a reference rather than a
  literal node. This aligns Core parsing with Rust and Python. Custom/domain
  arguments, `node<node>`, and child-content claims on tag heads are unchanged.
- GP clarifier rules now also validate datatype arguments on ordinary node
  tag heads. Invalid claims such as `<tag:node<radix[2.5]>>` are diagnosed at
  the tag's `[0]` path across TypeScript, Rust, Python, and WASM, including
  nested nodes and late-profile streaming. Core-only acceptance is unchanged.
- GP clarifier rules now validate body attribute metadata, including nested
  attributes, metadata-owned objects and collections, anonymous item heads,
  and node-head attributes. Diagnostics retain distinct key/tag ownership,
  exact quoted keys, authored metadata order, and fail-closed behaviour in
  normal, compact, native-Python, and WASM streaming compilation. Core-only
  acceptance and the existing header-control validation scope are unchanged.
- GP radix-base validation now uses exact numeric values in TypeScript, Rust,
  and Python. Integral decimal and exponent clarifiers such as `2.00` and
  `2e0` are accepted; genuinely fractional values such as `2.0000000000000001`
  are rejected without host floating-point rounding. Core-only parsing and
  preserved numeric spellings are unchanged.
- Radix-base consumers now interpret integral decimal and exponent clarifiers
  exactly without changing their preserved spelling. Finalization, AEOS radix
  constraints, and SDK/SANSA metadata agree that `2.00`, `2e0`, and `20e-1`
  mean base 2, while `2.0000000000000001` does not. Source and portable JSON
  finalization diagnose invalid explicit bases rather than treating them as
  unspecified; AEOS does not let `allow_unspecified_radix` bypass that check.
  Reserved datatype names are matched case-sensitively: custom names such as
  `Radix` and `Decimal` do not acquire reserved radix semantics.
  This does not change Core parsing or the separate GP clarifier validator.
- Numeric datatype clarifiers now follow value-number normalization without
  host floating-point conversion. Large integers, long decimals, signed zero,
  and large exponents retain their exact values across TypeScript, Python,
  Rust, and WASM canonicalization. For example, `custom[1.00]` becomes
  `custom[1.0]`, while `custom[1e3]` stays `custom[1e3]`. The same rules apply
  inside nested generic descriptors as well as binding and value heads.

## 0.15.0 - 2026-10-16

Coordinated TypeScript, Rust, and Python implementation release; AEON remains
on the v1 language line. See the [0.15.0 migration guide](docs/migration-0.15.0.md)
for TypeScript SANSA adapter changes.

### Breaking

- Aligned the TypeScript SANSA namespace adapter with complete portable AES
  topology. Representation kinds now use their normative PascalCase names,
  node tags occupy explicit `NodeHead` bindings, node content addresses gain
  the head index, and reference values use translated absolute portable paths.
  Full-document references include their header/body namespace plane, and
  references into node-valued attributes follow the same head expansion.
  Binding/key metadata and node-head/tag metadata now remain distinct.

### Added

- Added experimental immutable SANSA mutation planning and AEON/JSON target
  validation to the Rust facade and Pytonic, backed by published
  `altopelago-sansa-runtime` 0.14.2. Plans retain their document snapshot and
  expose exact targets, anchors, preconditions, provenance, budgets, warnings
  and diagnostics. Python accepts structured requests and existing typed value
  descriptors, with an explicit `scalar()` helper for new typed payloads.
  Planning and target validation have separate capability fields; apply is
  not exposed.
- Added stable SANSA Query evaluation to the native Python `pytonic` facade.
  Queries run in the shared Rust runtime over immutable document handles,
  return Pytonic bindings and typed derived values without JSON
  materialisation, expose general or validation policy, and retain structured
  parse, evaluation, candidate, and budget diagnostics.
- Added an optional `sansa` feature to the Rust `altopelago-aeon` facade. It
  adapts immutable AEON document handles directly to
  `altopelago-sansa-runtime` 0.14.2 and exposes stable Address, Resolve, and
  Query without JSON materialization. Scalar families, exact numbers,
  references, temporal values, and structural containers retain their SANSA
  value semantics; local spaces remain explicitly host-mounted.
- Promoted `altopelago-aeon-document` to a publishable implementation crate so
  the public Rust facade's document graph dependency can resolve from a clean
  crates.io consumer.
- Expanded the native `altopelago-aeon` CPython package with canonical AEON
  and Telex formatting, JSON-profile document loading, file helpers, optional
  AEOS schema validation, and direct Telex decoding/materialisation. Load
  results retain compile, finalisation, and validation diagnostics, including
  loose-mode lossy-materialisation warnings.
- Added a document-projection contract fixture covering namespace scopes,
  source-to-portable path translation, complete node topology, metadata
  separation, scalar values, references, attributes, and capability states.
- Source-backed TypeScript SANSA reads now derive portable origin identifiers
  and UTF-8 byte spans. Event-only callers can supply the exact source artifact
  explicitly through `CreateAeonNamespaceOptions.sourceBytes`.

### Changed

- Updated the TypeScript and Rust SANSA dependencies to 0.14.2, aligning Query
  literals and mutation target validation with Core's reduced-date datetime/WTC
  forms, exact fractional precision, second 60 and reserved Base64URL rules.
  Native Rust and Pytonic target checks now accept reduced-date clock payloads;
  temporal relations for their disjoint completion sets remain incomparable.
  TypeScript Query retains temporal and other scalar-family semantics when
  bindings expose normative portable PascalCase representation kinds.
- Reserved `base64` values now require decodable Base64URL, including valid
  padding and zero unused tail bits. Padded and unpadded spellings remain
  accepted; the broader `encoding`, `inline`, and `embed` families retain
  their opaque encoding-literal semantics in Core.

## 0.14.0 - 2026-10-01

### Breaking

- Replaced width-bearing trimtick openers with a single `>` marker. Trimtick
  normalization now adopts an exact space-or-tab gutter from the first
  nonblank payload line, removes the minimum common run of that character,
  treats mixed indentation as valid payload, and no longer exposes
  `markerWidth` parser metadata.
- Core temporal literals now use the four-digit year domain `0001` through
  `9999`; year `0000` is rejected at the parser boundary.

### Added

- Added nonempty pipe-delimited symbolic literals and the reserved `symbol`
  datatype across TypeScript, Python, and Rust. The implementations preserve a
  distinct `SymbolicLiteral` through AST and AES projection, canonicalize with
  minimal pipe escaping, apply AEOS string-form constraints, and report lossy
  JSON materialization as an error in strict mode or warning in transport mode.
- Added Core year- and month-granularity date literals (`YYYY-` and
  `YYYY-MM`) across the TypeScript, Python, and Rust implementations. Datetime
  and WTC literals can compose those reduced-granularity dates with a clock
  tick while preserving omitted calendar fields.
- Added exact arbitrary-scale fractional seconds and structurally plausible
  second `60` claims across the TypeScript, Python, and Rust implementation
  tracks. Fractions preserve authored scale and trailing zeroes, and numeric
  offsets remain hour-and-minute only.
- Added AEOS temporal field constraints for maximum second, maximum authored
  fractional-second digits, and minimum/maximum year, plus the convention-aware
  general-purpose temporal-context policy and stable mismatch/conflict
  diagnostics.
- Added the `@altopelago/aeon-sdk/sansa` integration entry point with
  `createAeonNamespace()` and `readAeonNamespace()` helpers. The adapter
  preserves AES scalar, datatype, identity, null, and attribute metadata and
  supports payload, header, and full-document namespace scopes. Its contract
  coverage now includes every scalar family, references, containers, nested
  attributes, and lossless finite-number materialization. Canonical numeric
  strings are the default; callers may explicitly opt into native JavaScript
  numbers while retaining the exact lexeme for SANSA comparison.
- The public SANSA adapter now exposes resolved `radixBase` metadata for
  radix-family values, including `decimal`, reserved aliases, and explicit
  `radix[2]` through `radix[64]` declarations.
- Added shared public radix utilities through AES and Core for the canonical
  case-sensitive digit alphabet and datatype-to-base resolution. Finalization,
  AEOS validation, and the SDK SANSA adapter now consume the same definitions.
- Added shared `aeonRadixScale(...)` support and `radixScale` metadata on the
  SDK SANSA adapter. Fractional trailing zeroes are preserved in the count;
  this metadata does not change representation or numeric equality.

### Changed

- Advanced the TypeScript, Rust, and Python Core/AES conformance claims and
  default lanes to the immutable `0.4` snapshots covering symbolic literals,
  reduced temporal precision, and single-marker trimticks.
- Advanced the TypeScript Film reader claim to the immutable `0.2` snapshot,
  covering the append-only `SymbolicLiteral` kind mapping.
- Updated TypeScript SANSA consumers to require
  `@altopelago/sansa@0.12.0`, including symbolic-literal and reduced-date
  value semantics used by the AEON adapter.
- Advanced the Rust workspace to the coordinated, symbol-capable
  `altopelago-aes-telex` `0.2.0` development line. Published AEON crate
  manifests retain the registry package name and version.
- The Core temporal seconds domain is now `00` through `60`; the
  general-purpose schema remains deliberately narrower, rejects second `60`,
  and caps fractional precision at nine authored digits. GP selector rules
  apply those bounds to typed and untyped temporal literals alike.
- WTC temporal contexts remain opaque parser payloads while preserving named
  timescales, `-00:00`, and `+/` named-place contexts for downstream policy.

### Fixed

- Literal-flow checks now cover numeric/temporal dispatch and the symbol,
  ordinary-string, and trimtick families. Fixed Rust accepting leading zeroes
  concealed by underscores, rejecting leading zeroes in exponent digits, and
  accepting non-trimtick values for `prose`; TypeScript now rejects raw carriage
  returns inside single- and double-quoted strings. Canonical number formatting
  and portable AES number values now use canonical finite numeric text, including
  normalizing exponent-family zero with any exponent to `0e0` or `-0e0`.
- Closed temporal flow gaps: hour-only datetime bounds are enforced across all
  runtimes, Python temporal fields and WTC contexts require ASCII, Rust preserves
  comment boundaries after ordinary temporal literals, and TypeScript formats
  standalone times inline in simple lists and tuples consistently with Python
  and Rust. A grammar-derived transition and canonical parity matrix guards
  these behaviors in the canonical CI lane.
- Canonical writers now preserve the ordinary-string versus trimtick literal
  family across TypeScript, Python, Rust, and the Rust/WASM response. This
  keeps strict reserved datatypes such as `string`, `trimtick`, and `prose`
  valid after canonical round trips, including inline and nested values.
- Aligned the Rust canonical parser with the Core temporal domain so second
  `60`, arbitrary fractional-second scale, reduced clock precision, and the
  four-digit year boundaries survive canonical round trips consistently.
- Made Rust release verification package coordinated, not-yet-published crate
  versions through explicit local path overrides while retaining registry
  dependencies in the produced crates.
- Reduced-precision temporal values are no longer implicitly zero-filled by
  AEOS temporal validation.
- Aligned TypeScript AEOS radix validation with the Core base-64 alphabet:
  lowercase letters map to 36 through 61, `&` maps to 62, and `!` maps to 63.

## 0.13.0 - 2026-09-14

### Breaking

- Native `.aeos` schema source now requires `min_value` and `max_value` to be
  authored as AEON number literals rather than quoted strings. The portable
  `SchemaV1`/JSON representation retains canonical strings so arbitrary-precision
  bounds remain lossless across runtimes.

### Added

- Added reader-only Film v1 support to the TypeScript AES package, including
  one-shot syntax and validated decoding, incremental decoding, typed
  format-local limits, and structured Film diagnostics.
- Re-exported Film reading through AEON Core and added checked SDK,
  materialization, schema-validation, runtime, and CLI decode paths over the
  same portable AES records used by Telex.
- Added the `AesStreamLimits` and `PartialAesStreamLimits` TypeScript surfaces
  so encoding-neutral structural policy can be shared without importing Telex
  framing limits into Film.
- Added an internal incremental TypeScript Telex decoder, split-boundary and
  byte-at-a-time tests, shared CTS coverage, and a benchmark harness.

### Changed

- Added the immutable `film-cts-v1-snapshot-0.1` reader lane to TypeScript CI
  and declared only the `film-reader` / `decode` conformance claim. Film
  encoding and durable writing remain outside the package surface.
- Hardened reproducible WASM generation and release sequencing around the
  pinned Rust toolchain, Cargo lockfile, wrapper version, and exact
  `wasm-pack 0.14.0` generator.

### Fixed

- Validate numeric-bound syntax and ordering, and compare integer, decimal, and
  exponent bounds exactly across the TypeScript, Rust, and Python AEOS runtimes.
- Kept Film byte limits format-local, enforced input limits after file reads,
  merged nested AES limits without bypassing trusted policy, and preserved
  registered extension fields through SDK finalization.

## 0.12.1 - 2026-09-11

### Added

- Added explicit portable AES projections for TypeScript, Rust, and Python,
  including value-less `NodeLiteral` containers, indexed `NodeHead` events,
  recursively flattened attributes and descendants, and structure-aware
  reference-target translation.
- Added portable AES inspect output and contract tests across the TypeScript,
  Rust, and Python CLI surfaces.

### Changed

- Advanced TypeScript, Rust, and Python AES conformance claims and default CTS
  lanes to the immutable `aes-cts-v1-snapshot-0.3`, while retaining explicit
  historical 0.2 and mutable 0.4 commands.
- Standardized portable AES `kind` values on the normative AEON representation
  names, including `StringLiteral`, `ObjectNode`, `NodeLiteral`, `NodeHead`,
  `CloneReference`, and `WTCDateTimeLiteral`.
- Updated TypeScript SANSA consumers to require the prepared
  `@altopelago/sansa@0.10.1` patch release.

### Fixed

- Enforced caller-selected AES structural limits during Telex encoding in
  TypeScript and Python, so callers cannot bypass those limits by omitting a
  separate validation call.
- Preserved structural identities across node and attribute AST surfaces,
  matter resolution, debug and JSON projections, and clone materialization.
- Kept identity as occurrence metadata rather than path identity.
- Aligned AEOS Telex adaptation across TypeScript, Rust, and Python: flat
  attributes now participate in owner constraints, Python validates the
  adapted stream instead of an empty normalization result, and Rust preserves
  portable numeric indexes for list, tuple, and node paths.
- Added AEOS adapter regressions for decomposed datatypes, explicit node heads,
  node-content cardinality, WTC kinds, nested attributes, and structural
  identity metadata.
- Enforced exact lowercase `local` for the reserved WTC resolver-local
  reference while preserving authored case for named references.
- Aligned datatype-clarifier parsing across the implementation surfaces.
- Pinned the Rust Telex codec to an immutable public AES revision and made
  limits-policy conformance fixtures independent of sibling checkout layout.

## 0.12.0 - 2026-08-10

### Breaking

- Renamed the WTC datatype surface from `zrut` to `wtc` and the public literal
  kind from `ZRUTDateTimeLiteral` to `WTCDateTimeLiteral` across the
  implementation line.

### Added

- Added `triple<A,B,C>` as a reserved alias for `tuple<A,B,C>`.
- Added `decimal` as a reserved alias for `radix[10]`, including AEOS numeric
  form enforcement for declared radix constraints.
- Added WTC temporal-reference support for geographic coordinate payloads such
  as `2035-01-01T09:00&-36.7590183/144.2826718`.
- Added structural identity parsing, validation, canonical preservation, and AES
  metadata support to the Rust, Python, and PHP implementations, with shared CTS
  coverage for named and anonymous heads, invalid forms, and duplicates.

### Fixed

- Applied explicit Rust CLI transport/strict mode overrides during Core datatype
  validation, including fail-closed rejection of the retired `zrut` datatype in
  strict mode.

## 0.11.0 - 2026-07-24

### Added

- Added TypeScript support for embedded SANSA address literals as the reserved
  `sansa` value type.
- Added SANSA address literal coverage for contextual roots, parent traversal,
  position ranges, qualifier forms, name patterns, semantic filters,
  representation filters, comment boundaries, and container boundaries.
- Added AEOS schema source support for native `path:sansa` and
  `selector:sansa` rule targets.
- Added SANSA selector expansion in AEOS validation, including direct expansion,
  recursive expansion, semantic datatype filters, representation kind filters,
  name patterns, and explicit attribute-space traversal.
- Added the TypeScript SANSA Resolve CTS runner.
- Added Tonic materialization support for SANSA-addressable matter graphs.

### Changed

- TypeScript packages that consume SANSA now depend on the published
  `@altopelago/sansa@0.9.0` package instead of a local repository path.
- AEOS schema printing now emits native `path:sansa` and `selector:sansa`
  fields for rule targets.
- Rust and Python implementation/package lines now track this cycle as
  `0.11.0`.

### Fixed

- Rejected legacy `[*]` wildcard selectors in AEOS schema surfaces in favor of
  SANSA expansion selectors such as `.*`.
- Preserved SANSA address literals as canonical string values during JSON
  finalization.

## 0.10.0 - 2026-07-14

### Breaking

- Changed encoding-family literal syntax from `$payload` to `&payload` across
  the implementation surface. This applies to `encoding`, `base64`, `embed`,
  and `inline` literals.

### Changed

- Reserved `$payload` syntax for the forthcoming SANSA address literal work.
- Updated TypeScript, Rust, Python, and PHP-aligned stress fixtures so
  canonical and diagnostic parity use the new `&payload` encoding form.
- Rebuilt the TypeScript stress test path so the Rust smoke binary is refreshed
  before cross-implementation stress checks run.

## 0.9.6 - 2026-06-29

### Security

- Rejected prototype-polluting reserved keys during implementation processing.
- Hardened the TypeScript release and publish path by moving the workspace and
  GitHub Actions `pnpm` runtime to patched `10.34.4`.

### Changed

- Added profile collection semantics and defaults to the TypeScript release
  surface.
- Added container semantics to built-in profiles.
- Added profile capabilities metadata and renamed profile node-ordering
  semantics for clearer public behavior.

### Fixed

- Restricted encoding literals to base64url and preserved padding behavior
  across the implementation surface.

## 0.9.5 - 2026-06-07

### Changed

- Preserved parameterized `null<T>`, `nan<T>`, and `infinity<T>` datatype
  claims across the TypeScript, Rust, and Python implementation surfaces.
- Added attribute-addressed annotation targeting so structured comments inside
  attribute blocks bind to paths such as `$.a.@.b` instead of the owning value.
- Added placement landmarks for node heads and attribute entries, improving
  annotation placement around node tags, parameters, attribute keys, datatypes,
  separators, equals signs, and values.

### Fixed

- Kept comments in binding and node heads attached to the container path instead
  of drifting onto the first descendant binding or child value.
- Ignored `@` markers inside structured comments while scanning Python
  annotation landmarks.
- Aligned Python attribute path formatting with TypeScript and Rust by using
  ASCII-only bare attribute identifiers.
- Avoided unnecessary annotation-stream work for documents with no structured
  comments and cached Rust offset-to-position lookups for denser annotation
  streams.

## 0.9.4 - 2026-06-02

### Changed

- Extended reserved structural generic datatype claims to include
  `object<T>` and `node<T>` alongside `list<T>` and `tuple<T...>`.
- Allowed `node<T>` on node heads as a preserved child-content claim while
  keeping non-`node` generic node-head datatypes invalid.
- Added CTS/spec coverage for parameterized object and node claims and updated
  TypeScript, Rust, and Python parser/Core behavior to preserve the new
  claims without Core-level child/member enforcement.

## 0.9.3 - 2026-06-01

### Security

- Hardened mode authority by separating document-declared `aeon:mode` from the
  processor-selected effective mode. External processor/runtime policy now wins
  when supplied, so untrusted document metadata cannot force strict, transport,
  or custom behavior.
- Added CTS coverage for declared-mode/effective-mode disagreement in both
  directions: declared strict with effective transport, and declared transport
  with effective strict.
- Updated release guidance and npm publish automation to use signed,
  implementation-specific tags and require signed annotated tags before publish.

### Changed

- Updated AEON v1 spec-aligned behavior for mode resolution: absent declared
  mode defaults to transport, declared mode is honored only when no external
  effective mode is provided, and explicit effective mode overrides declared
  mode.
- Updated TypeScript CLI `check`, `inspect`, and `finalize` so `--strict` and
  `--transport` are treated as external effective-mode selections rather than
  document metadata edits.
- Updated CTS source-lane runner support for explicit `options.effective_mode`
  so legacy `input.mode` metadata is not confused with processor authority.

### Fixed

- Treated structured header metadata under `aeon:*` as control-plane data
  during typed-mode enforcement, matching shorthand header behavior and
  preventing strict-mode payload typing diagnostics from firing on header
  metadata.

## 0.9.2 - 2026-05-30

### Security

- Added AEOS portable pattern-profile enforcement for `pattern` and
  `reference_target_pattern`, rejecting host-specific or high-risk regex
  constructs such as lookaround, backreferences, named groups, Unicode property
  escapes, unsupported alphabetic escapes, overlong patterns, and nested
  quantified groups.
- Added regression coverage for portable pattern enforcement across
  TypeScript and Rust implementation surfaces.
- Added AEOS `resource_policy` budget enforcement across TypeScript, Rust,
  and Python for event counts, rule counts, alternatives, schema depth, path
  length, reference-resolution steps, selector expansion, and default container
  child counts.
- Added Core `max_events` budget enforcement across TypeScript, Rust, and Python
  so consumers can fail closed before returning oversized AES event streams.

### Fixed

- Fixed TypeScript and Rust CLI default contract registry discovery after the
  aeonite-specs contracts reorganization, and taught the Rust CLI to load the
  current `aeos:schema` contract artifact shape.

## 0.9.1 - 2026-05-27

### Added

- Added AEOS `.aeos` schema loading and contract metadata support.
- Added `any_of` schema alternatives, wildcard rule expansion, and schema
  policy handling.
- Added annotation placement metadata, including binding-head annotations and
  comments bound between `=` and the value.
- Added structured comment parsing in the annotation stream, node-internal
  comment binding, and structured header trivia exposure.
- Added `max_input_bytes` enforcement for bounded input processing.
- Added AEOS support for nullable values, NaN and Infinity options, toggle
  constraints, cardinality, literal widening, radix constraints, and multiple
  `null_values`.
- Added support for literal words as keys in key positions.

### Changed

- Renamed the boolean-like literal family from `switch` to `toggle` across
  APIs and docs, while canonicalizing legacy `switch` spelling to `toggle`.
- Changed the default profile to `core`.
- Renamed the separator-literal reserved datatype from `set` to `kadot`.
  `sep` remains the canonical/general separator datatype, and Core only
  enforces the separator-literal family for `kadot`, not dot-number shape.
- Tightened strict/custom mode typing so attribute entries, including node-head
  attributes, require explicit datatypes when they carry values.
- Updated separator fixtures and stress coverage so bracketed separator specs
  use `sep[...]`, while `kadot` examples use unparameterized dot-number-like
  payloads.

### Fixed

- Added duplicate object member key validation in Rust recovery/validation
  paths for CTS alignment.
- Fixed AEOS event serialization drift after the Rust toolchain update.
- Fixed TypeScript typegen runtime import output.

### Tooling

- Added the Rust `aeon-wasm` crate and re-scoped TypeScript packages under
  `@altopelago`.
- Updated the Rust toolchain baseline and documented TypeScript/Node dependency
  baselines.
- Added npm trusted-publishing workflow support, publish preflight checks, and
  dry-run handling for already-published package versions.

## 0.9.0 - 2026-05-16

Initial public npm release of the TypeScript AEON implementation packages under
the `@altopelago` scope.

### Published

- `@altopelago/aeon-aes`
- `@altopelago/aeon-annotation-stream`
- `@altopelago/aeon-canonical`
- `@altopelago/aeon-cli`
- `@altopelago/aeon-core`
- `@altopelago/aeon-finalize`
- `@altopelago/aeon-integrity`
- `@altopelago/aeon-lexer`
- `@altopelago/aeon-parser`
- `@altopelago/aeon-profiles`
- `@altopelago/aeon-runtime`
- `@altopelago/aeon-sdk`
- `@altopelago/aeon-tonic`
- `@altopelago/aeon-transport`
- `@altopelago/aeon-typegen`
- `@altopelago/aeon-wasm`
- `@altopelago/aeos-core`

### Notes

- Added public package metadata for npm discovery and package health scanners.
- Added npm publish preflight checks for packed manifests and entry points.
- Added GitHub Actions npm publishing workflow for future trusted-publishing
  releases with provenance.
- Added dry-run handling for already-published package versions.

## Unreleased child identity candidate integration

- Admit SANSA child identity selectors in AEOS `selector` rules, with a private
  namespace and a shared per-validation identity inspection budget. AEOS `path`
  fields and AEON clone/pointer references remain structural paths; quoted member
  names containing marker text remain valid structural keys. See
  [AEOS child identity selectors](docs/aeos-child-identity-selectors.md) for the
  unreleased candidate's consumer boundaries and resource-policy contract.
