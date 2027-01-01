# Profiles API

Informative status: implementation documentation for `@altopelago/aeon-profiles`.

## Package

- Module: `@altopelago/aeon-profiles`
- Entry point: [`implementations/typescript/packages/profiles/src/index.ts`](../../../../implementations/typescript/packages/profiles/src/index.ts)

## Primary entry point

```ts
compile(input, options)
```

Profiles provide a compile boundary that emits AES using a selected profile and optional registry. If no profile is selected, `core` is used.

## Options

```ts
interface CompileOptions {
  readonly profile?: ProfileRef;
  readonly registry?: ProfileRegistry;
  readonly mode?: 'strict' | 'loose';
  readonly effectiveMode?: 'strict' | 'transport' | 'custom';
  readonly datatypePolicy?: 'reserved_only' | 'allow_custom';
  readonly maxInputBytes?: number;
  readonly maxAttributeDepth?: number;
  readonly maxClarifierValues?: number;
  readonly maxGenericDepth?: number;
  readonly maxGenericArguments?: number;
  readonly maxDatatypeComponents?: number;
  readonly maxValueNestingDepth?: number;
}
```

## Related types

- `Profile`
- `ProfileRef`
- `ProfileRegistry`
- `Processor`
- `CompileCtx`
- `ProcessorCtx`

## Behavior

- `profile` selects the compiler profile.
- `registry` provides profile lookup when `profile` is a string id.
- `mode` controls diagnostic recovery. `effectiveMode` selects the AEON behavior mode.
- `datatypePolicy` and depth controls are forwarded into compilation context.
- Profiles may define processors, although higher-level runtime flows may intentionally skip them to preserve phase ordering.
- Profiles may expose contract metadata such as `modeDefault`, `datatypePolicyDefault`, `collections`, `containers`, `datatypeSemantics`, and `capabilities`.
- `aeon.gp.profile.v1` allows generics on custom labels and the reserved
  datatypes `list`, `tuple`, `triple`, `object`, `node`, `null`, `nan`,
  `infinity`, and `symbol`. Strict GP accepts `duration:symbol<time> = |1min|`. Binding annotations on `node` accept `node` or
  custom arguments. On node heads, only `node` may carry generic arguments.
  Disallowed generic claims raise `PROFILE_DATATYPE_GENERIC_NOT_ALLOWED`.
  GP rejects clarifiers on node heads and on `symbol` annotations. When the
  effective datatype policy admits custom labels, GP uses list and tuple as
  the fallback value kinds for parameterized custom datatypes.
- `set.to.eleven.v1` is an opt-in test profile that accepts generic arguments
  and clarifiers together on any Core-valid datatype annotation, including
  `duration:symbol<time>["minutes"] = |1min|`. Configure the usual Core
  limits for tests that need deeper generics or multiple clarifier values.
- `aeon.gp.profile.v1` validates datatype clarifiers against its declared datatype semantics: undeclared datatype clarifiers fail, `none` entries reject explicit clarifiers, `radix_base` requires exactly one integral numeric value from `2` through `64`, `separator_chars` requires string values, and `encoding_name` requires exactly one string value.

## Built-in exports

- `createRegistry()`
- `createDefaultRegistry()`
- `coreProfile`
- `aeonGpCoreProfile` (`aeon.gp.profile.v1`, with GP collection semantics for `list`/`tuple`, container semantics for `object`/`node`, closed datatype clarifier validation for radix, separator, and encoding families, and required processor capabilities)
- `setToElevenProfile` (`set.to.eleven.v1`)
- `jsonProfile`

## Load a profile contract

The caller reads a trusted `.aeon` artifact and supplies its source text to
`loadProfileContract()`. The loader validates the Core v1 contract fields and
returns an immutable `ProfilePolicy`. It requires a `generic_admission` record
and reports malformed artifacts and unsupported rule fields as errors.
`createProfile()` makes an executable profile from the policy. The same policy
or profile can be reused across compilation calls.

```ts
import { compile, createProfile, loadProfileContract } from '@altopelago/aeon-profiles';

const policy = loadProfileContract(trustedProfileSource);
const profile = createProfile(policy);
const result = compile(source, { profile });
```

The official `aeon.gp.profile.v1` artifact version `1.1.0` is supported.
Loaded profiles apply their published behavior mode and datatype policy defaults.
Explicit `effectiveMode` and `datatypePolicy` options override the respective defaults.
When neither the caller nor the profile selects an effective mode, Core uses the
document's declared mode or its transport default. Generic and clarifier rules come
from the artifact. Core checks the declared literal family of admitted custom labels
such as `separator`. Built-in collection and container semantics and processor
capabilities are exposed as metadata.
Core enforces unique object keys and node attribute names. The loader accepts
and discards the legacy `containers.object.unique_keys` and
`containers.node.unique_attributes` booleans. New container records can omit
both fields.

The historical GP draft still includes directly bound node assignments.
Replay it on the pre-node-change CI baseline `0431fcde` with CTS `d63e5713`
and specs `f236adf0`. Selecting legacy headers alone does not restore the
removed node grammar. Use the paired header/prose `profile` snapshot for
current admission checks.

On that historical baseline run `pnpm test:cts:gp:next` from
`implementations/typescript` to test the
official artifact alongside the built-in TypeScript and WASM profiles against
the same draft cases. `AEONITE_SPECS_ROOT` and `AEONITE_CTS_ROOT` can select the
local specs checkout and CTS manifest directory. The runner verifies the
artifact against the specs registry before loading it.

### Define named collections and containers

The TypeScript profile compiler supports named shape rules as a working
extension. Each name is a custom datatype. `collections` accepts a named
`list` or `tuple` base. `containers` accepts a named `object` or `node` base.
Names are case-sensitive and have one definition per profile.

```aeon
collections = {
  recipes = { base = "list", ordered = true, heterogeneous = true, unique = true, fixed_length = false }
}
containers = {
  directory = { base = "object", heterogeneous = false }
  menu = { base = "node", child_content = "scalar", unique_children = true }
}
```

- `recipes` applies to values such as `dinner:recipes = ["Soup", "Salad"]`.
  `unique` compares whole element values. Object member names and values
  participate regardless of member order, sequence positions count, and
  attributes, datatype annotations, and structural identities are ignored.
  `fixed_length = true` requires a nonnegative integer `length`.
- `directory` applies to a binding such as `labels:directory = { en:string = "Hello" }`.
  With `heterogeneous = false`, immediate member values must share one AEON value kind.
- `menu` applies to an inline declaration such as `<lunch:menu("Soup")>`.
  `child_content` accepts `any`, `scalar`, or `structural`. `unique_children`
  checks direct scalar values and intrinsic child tags separately. Attributes,
  identities, and the datatype or contents of a tagged child play no part in
  that comparison. Lists, tuples, and objects are outside this node uniqueness check.

The compiler checks directly referenced values for these rules. In whole-value
comparisons, references nested inside structural elements compare by reference
kind and target path. Exact decimal number values compare without rounding.
`heterogeneous` defaults to `true` and compares immediate values by AEON value
kind. `ordered` records whether positions matter, and source order is preserved.
Enable custom datatypes to use these names. Named inline nodes use Custom or
Transport mode.

### Restrict custom datatype generics

The TypeScript loader accepts an optional `generic_admission.custom_datatypes`
list of case-sensitive custom names. With `custom_labels = true` and
`custom_datatypes = ["Box"]`, `Box<number>` can take generic arguments, while
`Other<number>` fails with `PROFILE_DATATYPE_GENERIC_NOT_ALLOWED`. `Other`
can still appear without generic arguments. The datatype policy also has to
allow custom datatypes.

Omit `custom_datatypes` to permit generics on any custom name admitted by the
datatype policy. An empty list admits none. Setting `custom_labels = false`
disables custom datatype generics regardless of the list.

A custom datatype declared in `datatype_semantics` uses its `literal_family`
with or without generic arguments. For custom profiles, `custom_value_kinds`
supplies the fallback for generic custom datatypes with no declaration.
The published `aeon.gp.profile.v1` policy also requires a declared family to
appear in its closed `custom_value_kinds` list for a custom generic datatype. For example, if `blog`
declares `StringLiteral`, `post:blog<string> = "hello"` can pass with an empty
fallback list.

### Define a clarifier rule

The TypeScript loader supports an optional `clarifier_rules` map as a working
extension. Each entry names a validation rule that can be shared by multiple
entries in `datatype_semantics`. For example, this fragment requires exactly
two integer clarifiers whenever `symbol` is explicitly used as a datatype.

```aeon
clarifier_rules = {
  integer_pair = { value_kind = "integer", min_count = 2, max_count = 2 }
}
datatype_semantics = {
  symbol = { literal_family = "SymbolicLiteral", clarifiers = "integer_pair" }
}
```

- `value_kind` is `string`, `number`, or `integer`. An integer is an exact
  numeric value with no fractional part, including spellings such as `2.0`.
- `min_count` is between 0 and 8. `max_count` is between 1 and 8 and must
  equal or exceed `min_count`. A minimum of zero permits omission.
- Names start with an ASCII letter or underscore and can also contain ASCII
  digits. Built-in names are reserved. A datatype must refer to a built-in
  rule or a rule defined in the same contract.
- The rule validates count and value type, including the absence of required
  clarifiers. A profile that assigns a custom rule defaults to a parser limit
  of eight clarifiers per descriptor. An explicit caller limit takes precedence.

With the example above, `sample:symbol[2, 3] = |ok|` passes, while
`sample:symbol[2, "3"] = |ok|` fails with `PROFILE_DATATYPE_CLARIFIER_INVALID`.
Custom rules use the existing AEON syntax and payload interpretation. The
published GP artifact and the built-in rules continue to use their existing
definitions. This extension is implemented in the TypeScript path.

## Example

```ts
import { compile, createDefaultRegistry } from '@altopelago/aeon-profiles';

const result = compile(source, {
  profile: 'core',
  registry: createDefaultRegistry(),
  mode: 'strict',
});
```
