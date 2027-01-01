# AEOS API

Informative status: implementation documentation for `@altopelago/aeos-core`.

## Package

- Module: `@altopelago/aeos-core`
- Entry point: [`implementations/typescript/packages/aeos/src/index.ts`](../../../../implementations/typescript/packages/aeos/src/index.ts)

## Primary entry point

```ts
validate(aes, schema, options?)
```

AEOS validates AES against schema constraints. It validates representation and structure. It does not resolve references, coerce values, or change input data.

The interoperable entry point is:

```ts
validateTelex(input, schema, options?)
```

It decodes Telex, validates event-local and declared-profile requirements, then
applies the same schema engine to body records. Header-plane records remain
control-plane metadata and are not treated as schema bindings.

For already decoded, event-locally valid portable AES or Telex records, use:

```ts
validateTelexRecords(records, schema, options?)
```

Both portable entry points support `key` and `tag` in `rules[].selector`.
Use `&tag("book")` to match a node’s intrinsic tag. The retired `headTag`
predicate produces `invalid_schema_policy`. Native-event `validate` and
structural `path` fields retain their property denial. The private validation-wide
`resource_policy.max_property_inspections` allowance defaults to 10,000 and accepts
0 through 1,000,000; programmatic callers can override it through
`options.resourcePolicy`. See the [profile, caching and target boundaries](../../../aeos-property-selectors.md).
This is development support and does not establish released conformance.

`SchemaV1` rules target AES bindings with exactly one of:

- `path`: an exact SANSA path string
- `selector`: a SANSA selector string

Native `.aeos` schema source should encode those targets as SANSA literals:

```aeon
aeos:schema = {
  id:string = "example.schema"
  version:string = "1"
  rules:list<object> = [
    {
      path:sansa = $.contact.name
      constraints:object = {
        required:boolean = true
        kind:string = "StringLiteral"
      }
    }
    {
      selector:sansa = $.inventory.items.*.sku
      constraints:object = {
        kind:string = "StringLiteral"
      }
    }
    {
      path:sansa = $.contact.age
      constraints:object = {
        kind:string = "NumberLiteral"
        integral:boolean = true
        min_value:number = 0
        max_value:number = 120
      }
    }
  ]
}
```

The package exports `parseSchemaSource(...)`, `normalizeSchemaObject(...)`, and
`schemaToAeon(...)` for projecting between native `.aeos` source and the
programmatic `SchemaV1` object consumed by `validate(...)`.

In native `.aeos`, `min_value` and `max_value` are AEON number literals. In the
programmatic and portable JSON models they are canonical strings, preserving
exact values outside machine-number ranges.

### Numeric constraints

Use `kind: 'NumberLiteral'` for a finite number. A `datatype` filter checks
the declared label independently. Use `number_form` to require
`'integer'`, `'decimal'` or `'exponent'`. With `integral: true` you can accept
`42`, `42.0` and `4.2e1` regardless of spelling. Use `integral: false` for
non-integral values. Both predicates can be combined. A wrong kind gives
`kind_mismatch`, a missing or wrong label gives `datatype_mismatch`, and
each failed numeric predicate gives `numeric_form_violation`.

## Options

```ts
interface ValidateOptions {
  readonly strict?: boolean;
  readonly trailingSeparatorDelimiterPolicy?: 'off' | 'warn' | 'error';
  readonly resourcePolicy?: SchemaV1['resource_policy'];
}
```

## Behavior

- `strict`
  Reserved for future use in the current implementation.
- `trailingSeparatorDelimiterPolicy`
  Controls diagnostics for separator literal payloads that end with a declared separator.

## Return shape

`validate()` returns an AEOS result envelope containing:

- `ok`
- `errors`
- `warnings`
- `guarantees`

The envelope intentionally excludes the original AES payload.

## Notes

- AEOS is a validation boundary, not a semantic evaluation engine.
- Closed-world schema behavior is part of the current validation surface.
- Exact `path` and non-exact `selector` rule targets use SANSA syntax for structural binding discovery.
- SANSA literals inside data documents are ordinary values unless the schema loader assigns them rule-target meaning.
- Indexed child AES paths are part of the current validation surface. Core emits bracket-addressed child events such as `$.page[0]`, `$.values[0]`, and `$.tuple[1]`, and AEOS rules can target those paths directly.
- Attribute payload constraints are part of the current validation surface through `constraints.attributes` and `closed_attributes`.
- This applies to ordinary binding attributes and anonymous child attributes alike.
- Attribute entries with datatypes participate in `datatype_rules` by default unless explicitly overridden by nested attribute constraints.
- AEOS validation is implementation-facing here, but mapped to the normative AEOS spec in `specs/`.

## Example

```ts
import { validate } from '@altopelago/aeos-core';

const result = validate(aes, schema, {
  trailingSeparatorDelimiterPolicy: 'warn',
});
```

Indexed child example:

```ts
const schema = {
  rules: [
    { path: '$.page', constraints: { kind: 'NodeLiteral' } },
    { path: '$.page[0]', constraints: { kind: 'NumberLiteral' } },
  ],
};

const result = validate(aes, schema);
```

Attribute-aware example:

```ts
const schema = {
  rules: [
    {
      path: '$.values[0]',
      constraints: {
        kind: 'NumberLiteral',
        attributes: {
          unit: {
            required: true,
            kind: 'StringLiteral',
            datatype: 'string',
          },
          precision: {
            kind: 'NumberLiteral',
            datatype: 'n',
          },
        },
        closed_attributes: true,
      },
    },
  ],
};

const result = validate(aes, schema);
```
