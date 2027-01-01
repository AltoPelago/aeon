# Releasing

The TypeScript implementation publishes public packages to npm under the
`@altopelago` scope.

For cross-repo branching and per-implementation release strategy, see
[`docs/release-strategy.md`](./docs/release-strategy.md).

## Scope

For `0.22.0-rc.2`, install SANSA npm `0.18.0-rc.1` and AES Telex
`0.6.0-rc.1` from their public registries using the frozen pnpm and Cargo
locks. The local RC1 rehearsal used a different AES archive checksum. Keep Rust SANSA on `0.17.0`. Package Core,
document, AEOS, Finalize and the SDK in that order and exercise the installed
facade with and without `sansa`. Check the Rust-backed `altopelago-aeon`
wheel separately from the local pure Python `aeon-python` CLI. Both use
the Python version `0.22.0rc2`.

Build all 18 public npm packages and use `next` for prereleases. Hold
`@altopelago/aeon-wasm` out of the publisher and clean release installation
until the historical Sofia defaults are qualified for the revised offer.
Test its local build separately. Restore both lists together when lifting
the hold. The playground and historical replay routes are outside this
release's revised defaults. See the [consumer guide](docs/implementations/header-prose-consumers.md).

The 17 npm packages currently selected for publication are

- `@altopelago/aeon-aes`
- `@altopelago/aeon-annotation-stream`
- `@altopelago/aeon-canonical`
- `@altopelago/aeon-cli`
- `@altopelago/aeon-core`
- `@altopelago/aeon-finalize`
- `@altopelago/aeon-highlight`
- `@altopelago/aeon-integrity`
- `@altopelago/aeon-lexer`
- `@altopelago/aeon-parser`
- `@altopelago/aeon-profiles`
- `@altopelago/aeon-runtime`
- `@altopelago/aeon-sdk`
- `@altopelago/aeon-tonic`
- `@altopelago/aeon-transport`
- `@altopelago/aeon-typegen`
- `@altopelago/aeos-core`

Tooling, CTS helpers, fuzzing, and internal support packages should not be published.

## Why Publish From The Workspace Root

Several packages depend on one another using `workspace:*`.
The release flow should therefore run from the TypeScript workspace root so pnpm can:

- pack packages with internal `workspace:*` dependencies rewritten to the released version
- use the already-defined workspace build scripts

Avoid ad hoc folder-by-folder `npm publish`.

## Preconditions

### Prerelease stages

Follow the [beta → RC → stable policy](docs/release-strategy.md#beta-release-candidate-and-stable-stages)
and the [shared 0.17.0 checklist](https://github.com/AltoPelago/roadmap/blob/main/aeon/work-in-progress/release-0.17.0-checklist.md).
Publish betas while planned work is landing; publish RCs only after scope is
complete and repository acceptance passes. Both npm stages use `next`, with
exact versions pinned for downstream acceptance. Keep normal dry-run,
reviewed-main, signed-tag, provenance and registry-consumer gates at every stage.
Stable publication uses a new stable version and repeats artifact verification.

Earlier local `0.17.0-rc.1` preparation is retained evidence, not proof that the
expanded 0.17.0 scope is complete. Before the next version change, reconcile the
selected source and registry state using the checklist's transition gate.

### Coordinated0.17 RC preparation

The current0.17.0-rc.2 preparation retains the delivered selector/empty-key/Unicode/
highlighter scope and defers newline warnings/local positions to tentative0.17.1.
See[the migration guide](docs/migration-0.17.0.md) and[publication task graph](https://github.com/AltoPelago/roadmap/blob/main/aeon/work-in-progress/release-0.17.0-publication.md).
Each preparation/adoption task requests fresh independent QA and must pass owning
checks on exact main before publication. Provider registry qualification precedes
dependents; prior candidate archives/source pins are historical evidence.

The user authorized sequential publication only once readiness passes, updating
all affected consumers. This does not bypass signed tags, protected environments,
trusted publishing, exact registry consumers, supported-platform/wheel matrix or
compatibility/target/resource gates. Source metadata alone establishes no accepted
RC. Deployment is separately gated. The0.16 section below is historical guidance,
not authority to retain its versions or provider pins for0.17.

### Coordinated 0.18.0 stable preparation

The TypeScript, Rust and native Python distributions use `0.18.0`.
The stable build pins AES Telex `0.4.0` and SANSA `0.16.0`.
Use the same frozen experimental revised-node snapshots and retain the
per-host claims in the release manifest. See the
[migration guide](docs/migration-0.18.0.md).

After independent review and merge, run the three non-publishing release
workflows and full native wheel matrix at exact main. Signed publication
follows in Rust, native Python and npm order. Verify the exact registry
artifacts in clean consumers before updating downstream pins.

### AEOS 0.19 candidate conformance

The TypeScript workspace command `pnpm test:cts` qualifies the breaking AEOS 0.19
selector presence rules against the pinned
[0.19 candidate CTS](https://github.com/aeonite-org/aeonite-cts/blob/0ee32e52bcc31b75f25cee0e08744ee29f0a03c8/cts/aeos/v1/aeos-validator-cts.0.19.next.json).
CI runs this candidate in strict mode. The published AEOS v1 snapshot remains
the authority for the earlier behavior. The AEOS candidate version tracks
the validator contract independently of the AEON language and package versions.

### Revised Core, SDK and CLI default qualification

The TypeScript workspace scripts for historical Core, AES, canonical,
Finalize JSON and Map, SANSA literal and annotation checks select the earlier source grammar
with `--legacy-source`. The runners forward `--target legacy` to the AEON
CLI for inspection, formatting and finalization. Keep this evidence separate from
qualification of the revised header and prose defaults.

For each staged set of TypeScript, Rust and Python CLIs, run the
[default checks](docs/implementations/header-prose-consumers.md#staged-cli-defaults)
and repeat with `--boundaries`. Check header recognition, canonical bytes,
prose values and Finalize JSON and Map projections. A successful parse alone
can conceal historical metadata in the payload. Exercise the
[installed SDK checks](docs/implementations/header-prose-consumers.md#reproduce)
and Rust SDK tests before release. Qualify the chosen carrier dependencies
separately. Package selection, versioning and publication commands remain unchanged.

### Annotation stream development qualification

The six direct annotation kinds change the public lexer and annotation
record APIs. Release the affected packages together and document the
removal of `subtype` in migration notes. Run `pnpm test:cts:annotations`
from `implementations/typescript` after the workspace build, with
`AEONITE_CTS_ROOT` set to the `cts` directory of the
[reviewed development target](https://github.com/aeonite-org/aeonite-cts/blob/a5eb1123e98462ef72a6bf14ac602ebdc29ac185/cts/annotations/v1/annotation-stream-cts.v1.next.json).
The annotation CI step also verifies the two source digests against the
[matching specification](https://github.com/aeonite-org/aeonite-specs/tree/8cb85cb857f72ad851371b054a06109cec607f6c)
and tests the committed WASM package, Rust CLI and Python reference CLI.

Report this development target separately from released conformance claims.
Keep the original 0.1 fixture for historical builds. The workspace script
change leaves package selection, versioning and publication commands intact.

### AEON 0.19.0-rc.1 header qualification

Use the [0.19 migration guide](docs/migration-0.19.0.md) for the breaking native
address and reference changes. The 29-case header suite is part of the mutable
next Core lane. Report it as focused candidate evidence. Retain the published
CTS claims and their snapshot pins in `conformance/cts-claims.json`.

Qualify packed TypeScript and Rust artifacts, the regenerated WASM package, and
both Python routes. Compare the full next Core failure IDs with the pre-header
baseline. Verify the current POEM Telex bytes from both source spellings.
The local native wheels cover macOS arm64 with CPython 3.12, 3.13 and 3.14.
Use the normal platform wheel matrix and non-publishing workflows at exact
merged main for release acceptance. Package publication is on hold.

### Historical 0.18.0-rc.1 preparation

The TypeScript, Rust and Python package lines share the `0.18.0-rc.1` release
identifier. Python wheel and sdist metadata use the PEP 440 form
`0.18.0rc1`. Use the SemVer form in AEON release tags. See the
[migration guide](docs/migration-0.18.0.md).

Candidate qualification uses the frozen experimental revised-node targets.
Previous stable CTS claims remain with the published 0.17.0 tags and source.
The native Python wheel uses the locked Rust graph and has an installed-wheel
Core CTS check. The pure Python reference wheel has its own local artifact
checks and remains outside the native PyPI publication.

#### Revised node model provider pins

The RC Rust workspace and fuzz lock selected `altopelago-aes-telex` `0.4.0-rc.1`
and `altopelago-sansa-runtime` `0.16.0-rc.1` from crates.io. The TypeScript
workspace selected `@altopelago/sansa` `0.16.0-rc.1` from npm. The TypeScript
AES implementation ships from this workspace.

The combined checks use the [frozen CTS revision](https://github.com/aeonite-org/aeonite-cts/tree/62f077d40f4658b1870e2bec3b1bdc078d9bc829/cts).
The Rust SDK test encodes and loads Telex and resolves the same paths through
SANSA. The TypeScript package check installs the exact published SANSA tarball
alongside packed AEON packages. Film writer qualification remains separate.

### Coordinated 0.16.0 cut

The 0.16.0 preparation coordinates all three AEON implementation tracks,
not their independently versioned providers. Review the
[migration guide](docs/migration-0.16.0.md) and dated changelog before cutting
tags: canonical source defaults, generic acceptance and clarifier ASTs change.
Historical integrity verification bytes do not change.

Required authority and providers are already established: canonical CTS 0.4
with its exact specification revision, reader-only Film CTS 0.4, published
`altopelago-aes-telex` 0.3.1 and `altopelago-sansa-runtime` 0.14.2. Preserve
these reviewed pins; an AEON version bump does not rename immutable snapshots
or require republishing either provider. A sibling path build alone is not a
registry availability check.

After the preparation PR merges, verify the exact `main` commit and run the
non-publishing Rust, Python and npm workflow dispatches described below. Python
verification includes all 15 wheels and the sdist; a local macOS wheel is not
a substitute for that matrix. No release tag should precede these gates.

Recommended coordinated publication order is the five Rust crates in their
workflow's dependency order, the native Python distribution, then the npm
workspace release set, using separate signed implementation tags on the checked
commit. Confirm each workflow and its clean registry consumer before continuing.
Only after the exact packages are visible should websites, wiki, examples and
vendor bundles adopt 0.16.0. The examples' known canonical-reference TODOs remain
until tested against the published packages, not merely a sibling build.

### Local preparation

From `implementations/typescript/`:

1. Install dependencies.
2. Regenerate the committed WASM artifact when one of its build inputs changed.
3. Build and run the relevant CTS and package tests against that artifact.
4. Confirm package tarballs are clean.
5. Update [`CHANGELOG.md`](./CHANGELOG.md) for the package version being released.

Set and validate implementation versions from the repository root. Select one
independent track, or use `all` only for an intentional parity release:

```bash
npm run version:set -- typescript X.Y.Z
# or: npm run version:set -- rust X.Y.Z
# or: npm run version:set -- python X.Y.Z
# or: npm run version:set -- all X.Y.Z
```

The setter performs one recoverable transaction across every machine-owned
version field for the selected track, including its implementation version in
`conformance/cts-claims.json`. It intentionally leaves the dated, human-authored
`CHANGELOG.md` section to the release author. After adding that section, run:

```bash
npm run version:check
npm run test:version
```

If either command reports an interrupted transaction, first confirm no other
version command is active, then run `npm run version:recover`. Never delete an
unknown or malformed transaction directory; preserve it for manual review.

Recommended commands:

```bash
pnpm install --frozen-lockfile --ignore-scripts
```

Regenerate the committed WASM artifact after installation and before CI whenever
the Rust/WASM source, locked Rust dependency graph, pinned Rust toolchain, WASM
wrapper version, or pinned generator changes:

```bash
pnpm --filter @altopelago/aeon-wasm build:wasm
```

Then test and run package preflight against that committed artifact:

```bash
pnpm run ci
pnpm publish:preflight
```

The tagged-node checkout runs `pnpm test:cts:film` and
`pnpm test:cts:aes:events` against the frozen experimental 0.2 manifests from
the pinned CTS authority. Film covers direct reads and shared producer bytes
at every incremental split. AES-events validates logical records with the
fixture's limits. PR CI also runs the Film manifest through the packed
`@altopelago/aeon-aes` entry point in the offline installed package consumer.
The same consumer checks source and Telex through TypeScript and WASM, and
Film through TypeScript, for named and indexed empty tags. For a 0.18.1
candidate that will write to existing stores, run the
[installed 0.18.0 reader comparison](docs/migration-0.18.1.md#checking-installed-npm-readers).

For the coordinated 0.18.1 candidate, run the
[installed newline advisory check](docs/migration-0.18.1.md#newline-advisories)
against the candidate npm CLI, Rust formatter and pure Python wheel console
script. It checks that opting in leaves formatter output bytes and exit status
intact.

Historical CI runs the published Film 0.4 reader target on the pre-revision
source, including its 103 direct decode cases and 13 positive producer
fixtures. A release claim for the revised reader requires its own immutable
specification and CTS pins, plus verification of the installed artifact.
Adding Film encoding or durable writing to a publishable package requires a
separate release-policy update and review.

Once the artifact has been generated and reviewed for the current wrapper
version, do not rebuild it merely to repeat verification with unchanged build
inputs. The build requires the Rust version in
`implementations/rust/rust-toolchain.toml` and exactly `wasm-pack 0.14.0`.
After generation, the build script synchronizes `pkg/package.json` to the WASM
wrapper version. The version tool also updates that generated manifest as part
of its TypeScript transaction, but this does not replace required regeneration
when a listed WASM build input changed. A TypeScript-only wrapper release does
not require a coordinated Rust crate version bump.

Optional dry-run npm publish verification:

```bash
pnpm publish:npm:dry-run
```

Dry-run verification intentionally omits npm provenance because npm validates
published versions differently when provenance is requested. The real publish
workflow keeps provenance enabled. When a package version already exists on
npm, dry-run verification still packs the tarball but skips `npm publish
--dry-run` for that exact package version because npm rejects republishing an
existing version even in dry-run mode.

The expected tarballs should:

- include built `dist/`
- include `README.md`
- include regenerated `pkg/` artifacts for `@altopelago/aeon-wasm` when that
  package is part of the release, with `pkg/package.json` matching the wrapper
  package version
- exclude compiled `*.test.*` artifacts

## Publish Flow

Preferred release path:

1. Configure npm trusted publishing for each public package, pointing at
   `AltoPelago/aeon`, workflow `npm-publish.yml`, and environment `npm`.
   Protect that GitHub environment with required reviewer approval.
2. Run the `npm Publish` workflow from GitHub Actions with `dry_run` enabled.
3. If the dry run is clean, create and verify a signed annotated
   `typescript/vX.Y.Z` tag on the release commit already present on `main`, then
   push that tag. The tag-triggered workflow performs the real publication.

The workflow runs `npm run version:check` and verifies that the pushed tag is
exactly `typescript/vX.Y.Z` for the checked TypeScript package line before it
installs or publishes workspace packages.

Do not also rerun the workflow with `dry_run` disabled after pushing the tag;
that would attempt to publish the same immutable npm versions twice. A manual
non-dry-run dispatch is an explicit fallback when no release tag will be used,
not part of the preferred tagged flow.

The workflow uses GitHub OIDC (`id-token: write`) and npm provenance rather than
long-lived npm tokens. It packs with `pnpm pack`, then publishes the resulting
tarballs with `npm publish --provenance --access public` in local dependency
order.

npm trusted publishing requires Node `22.14.0` or newer and npm `11.5.1` or
newer. The publish workflow pins Node `22.14.0` and installs npm `11.14.1`
with lifecycle scripts disabled before publishing.

Manual local publishing is a fallback only. If it is needed, run from
`implementations/typescript/` after the full preflight:

```bash
pnpm publish:preflight
pnpm publish:npm --no-provenance
```

Prefer the CI path for public releases so npm can attach package provenance.

## Rust crates.io Release Flow

The Rust release workflow is `.github/workflows/rust-publish.yml`. A manual run
performs version validation and locked package dry runs without publishing.
Pushing a signed annotated `rust/vX.Y.Z` tag publishes the five AEON crates in
dependency order, but only when the tag version matches the Rust package line
and its commit is already on `main`.

Configure trusted publishing separately on each existing crates.io project:

- repository owner: `AltoPelago`
- repository: `aeon`
- workflow: `rust-publish.yml`
- environment: `crates-io`
- crates: `altopelago-aeon-core`, `altopelago-aeon-document`,
  `altopelago-aeon-aeos`, `altopelago-aeon-finalize`, and `altopelago-aeon`

Create the matching protected GitHub environment and require reviewer approval
for deployment. After all five trusted-publisher records work, require trusted
publishing for new versions and revoke any bootstrap crates.io token.

crates.io trusted publishing cannot create a crate. The document graph's
one-time `altopelago-aeon-document` 0.14.0 bootstrap is already complete. Do not
repeat it for 0.15.0: all five projects now use the normal trusted-publishing
workflow. A future newly introduced crate needs its own narrowly scoped,
short-lived token bootstrap from reviewed `main`, followed by logout, token
revocation and trusted-publisher setup; do not republish existing crates to
bootstrap one addition.

The workflow gives OIDC permission only to its publish job. It obtains a
short-lived crates.io token through the official crates.io authentication
action; no registry token belongs in GitHub secrets. After publication, a new
job with no repository checkout creates a fresh Cargo project, resolves the
exact tagged facade version from crates.io, and exercises AEON-to-Telex output.

## Native Python PyPI Release Flow

The native Rust-backed distribution is `altopelago-aeon`; the pure-Python
reference implementation is not a fallback inside that package. The version
tool keeps both Python project manifests aligned, and the release workflow is
`.github/workflows/python-publish.yml`.

A manual run builds and tests the complete 15-wheel CPython 3.12–3.14 matrix
plus the sdist without publishing. Pushing a signed annotated `python/vX.Y.Z`
tag builds the same artifacts and publishes them only when the tag version
matches the Python package line and its commit is already on `main`.

Configure a PyPI pending trusted publisher for the first release, or a normal
trusted publisher after the project exists:

- PyPI project: `altopelago-aeon`
- GitHub owner: `AltoPelago`
- repository: `aeon`
- workflow: `python-publish.yml`
- environment: `pypi`

Create the matching protected GitHub environment and require reviewer approval
for deployment. The unprivileged build jobs upload the tested distributions;
the final Linux job only downloads those artifacts and invokes the official
PyPI publishing action with OIDC. PyPI attestations remain enabled by default,
and no PyPI token belongs in GitHub secrets. A subsequent clean job installs
the exact tagged CPython 3.12 wheel from PyPI with source builds disabled and
exercises both the typed compile API and Telex export.

The npm release workflow likewise finishes with a separate clean job that has
no repository checkout. It installs the exact published `@altopelago/aeon-sdk`
version together with every other public package at that version, thereby
checking the complete npm release set and its public dependency graph, and
exercises the checked read/finalize API. Its install step retries for up to ten
minutes to tolerate registry propagation. Each attempt forces online metadata
revalidation (`--prefer-online`), uses a fresh cache, and caps the npm process
at 60 seconds (or the remaining budget), with a five-second forced-kill grace.
Network requests have a 15-second timeout and no internal retry loop. A separate
step runs the behavioral check exactly once, only after installation succeeds,
so implementation failures are not masked. The install step has an outer
12-minute timeout as a final backstop. Rust and Python registry smoke jobs
retain their two-minute dependency-resolution retry windows.

If npm publication succeeds but its clean consumer fails, rerun **only the
failed Clean npm consumer job**. Do not rerun the successful publish job or
dispatch another publication of the same immutable versions. No release tag or
published package needs changing to recover a delayed registry consumer.
`npm run test:release-workflows` exercises the actual workflow shell with
simulated delayed availability, persistent failure and behavioral failure;
these tests also run in normal CI.

## Notes

- The type-only portable transport and Film logical-depth updates require
  `altopelago-aes-telex` 0.3.1 or later. Publish and verify that provider before
  packaging/publishing dependent AEON Rust crates or a native Python source
  distribution for a new release.
  CI uses the reviewed pinned AES checkout; a successful path-dependency build
  does not establish crates.io availability. Do not republish AEON 0.15.0.
- If version bumps are needed, do them before the build and dry-run pass.
- If `@altopelago/aeon-wasm` has a changed Rust/WASM source, locked Rust
  dependency, pinned Rust toolchain, wrapper version, or generator, regenerate
  `implementations/typescript/packages/wasm/pkg/` with
  `pnpm --filter @altopelago/aeon-wasm build:wasm` after version bumps and
  commit the generated artifacts. The build script rejects any `wasm-pack`
  version other than `0.14.0`; changing that pin requires an explicit review
  and regenerated artifact diff.
- If the workspace-root TypeScript toolchain baseline changes, such as
  `typescript`, `@types/node`, `packageManager`, or `.npmrc`, treat that as an
  explicit publish-surface review point and record the change in this document,
  `VERSIONING.md`, `README.md`, or `docs/release-strategy.md`.
- As of 2026-05-31, the TypeScript workspace `.npmrc` enforces `ignore-scripts=true`
  (and CI installs pass `--ignore-scripts`) to reduce npm/pnpm supply-chain risk.
  If a release requires lifecycle scripts for a specific dependency/tooling step,
  treat it as an explicit, reviewed exception and document the rationale in this
  section (including the exact commands/env overrides used, e.g.
  `NPM_CONFIG_IGNORE_SCRIPTS=false pnpm install`).
- The current `typescript 7.0.2` uplift is one such intentional workspace
  toolchain baseline change and should be reviewed as publish-surface policy,
  even though it is a developer-tooling update.
- The current `@types/node 26.6.4` uplift is also an intentional workspace
  toolchain baseline change and should be reviewed with the same
  publish-surface policy even though it is a developer-tooling update.
- The TypeScript workspace uses `pnpm 10.34.4`; changing that pin also requires
  this publish-surface review. These development-tool pins do not change the
  published packages' declared Node support.
- The native CPython positional Resolve experiment in
  `implementations/rust/experiments/sansa-positional/native-python` belongs to the
  unpublished Rust experiment workspace. Its CPython extension is built in
  source CI and is outside the released native Python wheel and Rust workspace.
- The WASM positional Resolve experiment in
  `implementations/rust/experiments/sansa-positional/wasm` builds from the
  unpublished Rust experiment workspace. Source CI tests its generated web
  module under the experiment's Cargo target directory.
- The TypeScript positional Resolve experiment in
  `implementations/typescript/experiments/sansa-positional` is a private,
  source-only project outside the pnpm release workspace and npm publish set.
  Its separate npm lock pins a SANSA source archive for the experimental CI
  lane. The published TypeScript packages keep their registry dependency.
- If public package names or the package set changes, update this document first.
- Specs and CTS remain authoritative in sibling repos:
  - [aeonite-specs](https://github.com/aeonite-org/aeonite-specs)
  - [aeonite-cts](https://github.com/aeonite-org/aeonite-cts)
