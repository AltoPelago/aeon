# TypeScript Implementation

Reference AEON implementation workspace.

Current package line: `0.22.0-rc.2`.
This is the implementation/package version, not the AEON language version.
See [`VERSIONING.md`](../../VERSIONING.md).

Published packages are available on npm under the `@altopelago` scope. For a
new application integration, start with:

```bash
npm install @altopelago/aeon-runtime
```

Authority surfaces:

- this workspace is the reference TypeScript implementation surface
- normative AEON specification authority lives in [`aeonite-org/aeonite-specs`](https://github.com/aeonite-org/aeonite-specs)
- cross-implementation conformance authority lives in [`aeonite-org/aeonite-cts`](https://github.com/aeonite-org/aeonite-cts)

## Start Here

If you want to:

- use AEON as a library, start with `packages/core/README.md`
- validate AES against AEOS schemas, then read `packages/aeos/README.md`
- run the full phase-ordered runtime, read `packages/runtime/README.md`
- render AEON in browsers or SSR, read `packages/highlight/README.md`
- use the CLI, read `packages/cli/OUTPUT_CONTRACT.md`

## Workspace Setup

```bash
cd implementations/typescript
pnpm install
pnpm build
```

TypeScript workspace note:
- run `pnpm` build/test/typecheck commands from this workspace root, not from the repo root;
- this workspace provides the local `typescript` toolchain used by package scripts such as `tsc -p tsconfig.json`;
- for package-specific commands, stay inside this workspace and use `pnpm --filter ...`, for example `pnpm --filter @altopelago/aeon-parser build`.
- `dist/` directories are generated outputs and are expected to be recreated locally.

## Common Commands

```bash
pnpm bootstrap
pnpm build
pnpm typecheck
pnpm test
pnpm test:fuzz
pnpm test:stress
pnpm test:cts
pnpm test:cts:core
pnpm test:cts:core:released
pnpm test:cts:aes
pnpm test:cts:aes:released
pnpm test:cts:aes:legacy
pnpm test:cts:aes:next
pnpm test:cts:finalize:limits
pnpm test:cts:transport:limits
pnpm test:cts:annotations
pnpm test:cts:all
```

`test:cts:core` and `test:cts:core:released` pin the immutable
`core-cts-v1-snapshot-0.7` compatibility target. Use
`test:cts:core:legacy` only to check the historical 0.2 limit semantics. The CTS commands check for the required built outputs first
and will tell you to run `pnpm build` if those artifacts are missing.

`test:cts:aes` and `test:cts:aes:released` pin the immutable AES projection
0.7 target. Use `test:cts:aes:legacy` for the historical target and
`test:cts:aes:next` for the development target. `test:cts:all` checks the
development targets and verifies the expected historical rejection cases
for empty property names and `radix16`.

Package-scoped examples from this workspace:

```bash
pnpm --filter @altopelago/aeon-parser build
pnpm --filter @altopelago/aeon-parser test
pnpm --filter @altopelago/aeon-cli build
pnpm --filter @altopelago/aeon-cli test
```

## Package Publish Preflight

Use `pnpm` for publish packaging from this workspace. `pnpm pack` rewrites
`workspace:*` ranges in packed manifests to the concrete package version; plain
`npm pack` does not, and can produce tarballs that still contain local workspace
ranges.

Before publishing TypeScript packages, run:

```bash
pnpm publish:preflight
```

The preflight builds the workspace, packs every non-private package with `pnpm`,
then inspects each generated tarball for unresolved `workspace:`, `file:`,
`link:`, `portal:`, or absolute-path dependency ranges. It also checks that
manifest entry points are present in the packed files, including the Rust WASM
binary and generated `pkg/package.json` version for `@altopelago/aeon-wasm`.

When publishing `@altopelago/aeon-wasm`, regenerate the generated Rust WASM
package after version bumps:

```bash
pnpm --filter @altopelago/aeon-wasm build:wasm
```

## Tooling compatibility from local tarballs

The [TypeScript Tooling workflow](../../.github/workflows/typescript-tooling-compatibility.yml)
builds the tested checkout and the exact 0.19.0 release source in separate
lanes. Each lane packs the TypeScript packages used by Tooling, checks YAML
against the pinned Tooling lock, and installs the packed runtime graph
offline into a fresh consumer.
The current lane verifies SANSA against AEON’s pnpm lock and uses the installed
package for sibling imports. The 0.19.0 control uses Tooling’s SANSA lock and
the historical SANSA checkout for sibling imports.

Both lanes run the pinned Projected AEON and format-adapter suites with zero
skips, including ASP fixture replay, reference failures and provenance byte
parity.

For a local run, build the provider with the commands in the workflow. Place
the workflow’s pinned `aeon-tooling`, `aes` and `aeonite-cts` checkouts in an
inputs directory for each lane. Add the pinned `sansa` checkout for the
control. The runner selects the lane from the provider’s parser version
and uses each input’s committed tree. From the AEON repo root, run

```bash
node scripts/test-tooling-tarballs.mjs . /path/to/current-inputs
node scripts/test-tooling-tarballs.mjs /path/to/built-0.19.0 /path/to/control-inputs
```

## Common Paths

- `packages/` - published libraries and the CLI
- `tools/` - implementation-specific runners and utilities
- `../../scripts/` - implementation-side helpers used by this workspace
- sibling `aeonite-org/aeonite-cts/cts/` - language-neutral conformance suites
- sibling tooling repo - shared CTS source-lane runner support today; this path is resolved through the repo helper layer rather than hardcoded in package scripts

Path resolution is centralized through the repo helper layer and can be overridden with:

- `AEONITE_CTS_ROOT`
- `AEON_TOOLING_ROOT`

Backward-compatible alias:

- `AEON_TOOLING_PRIVATE_ROOT`

## Typical Flows

### Parse an AEON document

Use `@altopelago/aeon-core`:

```ts
import { compile } from '@altopelago/aeon-core';

const result = compile('port:int32 = 8080');

if (result.errors.length === 0) {
  console.log(result.events);
}
```

### Validate against an AEOS schema

Use `@altopelago/aeon-core` plus `@altopelago/aeos-core`:

```ts
import { compile } from '@altopelago/aeon-core';
import { validate } from '@altopelago/aeos-core';

const compiled = compile('port = 8080');
if (compiled.errors.length > 0) throw new Error('compile failed');

const validation = validate(compiled.events, {
  rules: [{ path: '$.port', constraints: { kind: 'NumberLiteral', integral: true } }],
});

console.log(validation.ok);
```

### Run the end-to-end runtime

Use `@altopelago/aeon-runtime` when you need phase orchestration beyond compile-only workflows:

```ts
import { runRuntime } from '@altopelago/aeon-runtime';

const result = runRuntime('name = "AEON"', { output: 'json' });
console.log(result.document);
```

## Notes

- This workspace is implementation-specific.
- Language-neutral conformance sources live in the sibling `aeonite-org/aeonite-cts` repo.

## Header and prose grammar

In this checkout, Core `compile`, SDK source reads and writes, canonical
output, and CLI `check`, `inspect`, `fmt` and `finalize` default to
`header-prose`. For historical replay use `{ target: 'legacy' }` or CLI
`--target legacy`. The reader never retries under another grammar.
Transport header inspection uses the revised grammar. CLI binding and
integrity commands retain their historical grammar. Profile, runtime,
AEOS and editor integrations keep their separate target selections.

- `inspectAeon(source, options)` validates host text. `compileBytes(bytes, options)`
  validates UTF-8. For incremental byte input, call `new AeonFrameReader(options)`,
  `write(chunk)` for each chunk, then `endFrame()` for one complete result. The
  reader decodes incrementally and parses the document at frame end.
- `result.inspection` reports discovery, declared and effective mode, version
  support, diagnostics and independent claim verification. Use
  `checkDocumentConformance(result)` to require effective and declared-mode
  conformance before schema evaluation. It returns the first failure or null.
- `result.events` retains native paths, declarations and literal kinds. Use
  `result.inspection.byteSpan(event.span)` for original UTF-8 byte offsets.
  An invalid host scalar is reported in UTF-16 units. Use
  `projectNativeEvents(result.events)` for a flat stream including value-carrying
  attributes and indexed children with their original binding and literal spans.
- In AES, use `projectPortableEvents(events)` for the body or
  `adaptTypeScriptAssignmentEventsToPortableAes(events, { includeHeaders: true, headerMapping: 'revised' }).events`
  for the complete document. `constructProse(text)` and `convertProse(event)`
  normalise decoded input. `validateAesEvents(events)` checks established
  records without repairing them.

After `pnpm build`, use `node packages/cli/dist/main.js check file.aeon`
or `node packages/cli/dist/main.js inspect file.aeon --json --portable-aes --include-headers`.
For canonical output, use `fmt` with a file or stdin. Add
`--gp-covered` to emit the GP hash input on stdout. Failure exits nonzero
with diagnostics on stderr. An empty document succeeds with zero output bytes.
`inspect --telex` selects Telex 2 using tagged nodes.

### Output and interchange

Source exports use tagged Telex 2. Standalone Telex 1 and Film 1 readers
keep their existing contracts. The TypeScript SDK also exports these operations.

- `canonicalizeHeaderProse(input, options)` and `gpCoveredBytes(input, options)`
  accept host text or UTF-8 bytes. Check `ok` before using `text` or `bytes`.
  Both check effective policy and independent authored claims. GP excludes
  only the verified final envelope binding before ordering.
- `reconstructHeaderProse(events)` accepts complete document events in
  authored order, using tagged nodes. It fails if a source distinction
  is unavailable, including the reserved versus quoted null form.
  `gpCoveredStream(stream)` additionally requires an explicit document projection.
- `decodeTelex2` and `decodeFilm2` consume bytes. `encodeTelex2` and
  `encodeFilm2` consume `{ context, events }` and return bytes. Omitted
  context fields stay omitted. Pass `{ nodes: 'tagged' }` for Core's node
  projection. The independent carrier default is indexed heads.
  `aeonToTelex(source, { includeHeaders: true })`
  produces full-document Telex 2 text. Omitting `includeHeaders` produces
  body-only text. An explicit `aeon.document.v1` projection requires
  `includeHeaders: true` on both Telex 2 export paths.
- Use `new Telex2Reader(options)` with `write(bytes)` and `finish()`.
  For Film use `createFilm2Reader(options)` with `push(bytes)` and `finish()`.
  Film batches remain provisional until completion.
- `importAesEvents` and `exportAesEvents` map between plane-relative portable
  addresses and native header addresses. `aesIntegrityBytes` and
  `aesIntegrityDigest` apply the specified scope, order and provenance
  policy after validating both planes.
- The separate WASM SDK offers `canonicalizeHeaderProse` and `gpCoveredBytes`
  on the loaded runtime. Both require Uint8Array input and return Uint8Array
  output or throw.

Run the protocol v2 adapter with `node tools/header-prose-cts.mjs`. It
accepts Core, annotations, AES, canonical, Events, Telex, Film and integrity
requests.
