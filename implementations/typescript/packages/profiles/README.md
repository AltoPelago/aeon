# @altopelago/aeon-profiles

Minimal profile compiler engine for AEON.

Implementation docs:

- [`docs/implementations/typescript/api/profiles.md`](../../../../docs/implementations/typescript/api/profiles.md)

This package provides a single entry point, `compile(...)`, which emits the
Assignment Event Stream (AES) plus optional diagnostics metadata. Profiles are
registered in a registry and are responsible for emitting AES only.

## Source grammar

`compile` and `loadProfileContract` default to `header-prose`. For historical
replay, specify `{ target: 'legacy' }` independently on each input that uses
the old grammar. A revised profile contract uses body bindings only.

The built-in profiles check both the effective processing policy and the
authored mode claim. Setting `mode: 'loose'` cannot recover a partial stream
from invalid revised source. Set `effectiveMode` to override processing
policy while retaining the document's claim.

## Usage

```ts
import { compile } from '@altopelago/aeon-profiles';

const result = compile('key = "value"', {
  mode: 'strict',
});

if (!result.meta?.errors?.length) {
  console.log(result.aes);
}
```

## API

- `compile(input, options?)`
- `loadProfileContract(source, options?)` / `createProfile(policy)`
- `createRegistry()` / `createDefaultRegistry()`
- `coreProfile`
- `jsonProfile`

Type contract:

```ts
export type CompileOptions = {
  profile?: ProfileRef;
  target?: 'header-prose' | 'legacy';
  effectiveMode?: 'strict' | 'transport' | 'custom';
  registry?: ProfileRegistry;
  mode?: 'strict' | 'loose';
  datatypePolicy?: 'reserved_only' | 'allow_custom';
  maxInputBytes?: number;
  maxAttributeDepth?: number;
  maxSeparatorDepth?: number;
};

export type CompileResult = {
  aes: readonly AssignmentEvent[];
  meta?: {
    errors?: readonly Diagnostic[];
    warnings?: readonly Diagnostic[];
    profileId?: string;
    version?: string;
  };
};
```

### Profile metadata

The exported `Profile` and `ProfilePolicy` types describe the metadata.
`datatypeSemantics` entries specify a literal family and a string-valued
`clarifiers` rule name. Use a built-in name such as `none` or a name defined
in the profile's `clarifierRules` map. The `collections` and `containers`
maps also describe custom named shapes. See the [contract examples and
rules](../../../../docs/implementations/typescript/api/profiles.md#load-a-profile-contract).

### Processors

Processor ordering:
- Sorted by `order` (default `0`)
- Ties resolved by `id` (lexicographic)

Built-in processors:
- `createResolveRefsProcessor(mode?)` — resolves clone refs `~` to terminal values and
  preserves pointer refs `~>`. This is optional and not enabled by default.

Built-in profiles:
- `core` — form-only AES output
- `aeon.gp.profile.v1` — AEON GP profile contract with datatype generic policy, including `symbol<T>`, including strict/reserved-only defaults, collection semantics for `list`/`tuple`, container semantics for `object`/`node`, closed datatype clarifier validation for radix, separator, and encoding families, and required processor capabilities
- `set.to.eleven.v1` — opt-in test profile for any Core-valid combination of
  generic arguments and clarifiers.
- `json` — resolves references for JSON interoperability

## Tests

Integration tests are guarded to avoid requiring local workspace installs.
Run with:

```bash
AEON_PROFILES_INTEGRATION=1 pnpm -r test
```

## Profile Discovery Policy

- Default: static, code-registered profiles via `createRegistry()` / `register()`.
- Optional: runtime registration is allowed, but the engine does not scan config
  files or perform dynamic discovery. Host apps can wire profiles explicitly.

## Notes

- AES is the only output. No interpretation or object materialization occurs here.
- Profiles are deterministic and should not perform I/O.
