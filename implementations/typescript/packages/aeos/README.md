# @altopelago/aeos-core

**AEOS™** (Another Easy Object Schema) — validates Assignment Event Streams (AES) against AEOS schemas.

Implementation docs:

- [`docs/implementations/typescript/api/aeos.md`](../../../../docs/implementations/typescript/api/aeos.md)

## Installation

```bash
pnpm add @altopelago/aeos-core
```

## Quick Start

```ts
import { validate } from '@altopelago/aeos-core';
import { compile } from '@altopelago/aeon-core';

const compiled = compile('port = 8080');
if (compiled.errors.length > 0) throw new Error('compile failed');

const schema = {
  rules: [
    { path: '$.port', constraints: { type: 'IntegerLiteral' } }
  ]
};

const result = validate(compiled.events, schema);

if (result.ok) {
  console.log('Valid!');
} else {
  console.log('Errors:', result.errors);
}
```

For an interoperable boundary, `validateTelex(telex, schema, options?)` first
checks Telex syntax and the declared AES profile, then applies the same AEOS
schema to its body records. Portable datatype components are recombined only
for schema comparison, flat attributes remain addressable through `.@`, and
node cardinality counts content beneath the explicit `[0]` node head.
Structural identity remains selection metadata and never becomes part of the
path. The validator CLI likewise accepts either an `aes` array or a `telex`
string in its JSON request.

The development property-selector profile is available through `validateTelex`
and the exported `validateTelexRecords(records, schema, options?)` API. The latter
accepts already decoded, event-locally valid Telex records or portable AES events;
it does not replace transport validation. These entry points admit `key`, `tag`
and `headTag` in rule selectors with a private validation-wide property-inspection
allowance. Native-event `validate` and structural `path` fields retain their
existing property-selector denial. See the [profile, budgets and target
boundaries](../../../../docs/aeos-property-selectors.md). This development profile
does not establish released conformance.

## What AEOS Does

AEOS answers: "Is this AES structurally and representationally valid?"

AEOS does not:

- coerce values
- resolve references
- compare numeric magnitudes unless the rule explicitly requires it
- inject defaults
- reinterpret Core-owned reference-legality failures as schema errors

## Common Patterns

### Compile first, then validate

AEOS consumes AES, not raw AEON source text.
The usual pipeline is:

1. `compile(input)` with `@altopelago/aeon-core`
2. `validate(events, schema)` with `@altopelago/aeos-core`

### Read the result envelope

`validate()` returns a result envelope with:

- `ok`
- `errors`
- `warnings`
- `guarantees`

### Native schema source

The package also exposes a schema codec for `.aeos` source:

```ts
import { parseSchemaSource, schemaToAeon } from '@altopelago/aeos-core';

const schema = parseSchemaSource(`
aeos:schema = {
  id:string = "example.schema"
  version:string = "1"
  rules:list<object> = [
    {
      path:sansa = $.contact.name
      constraints:object = {
        required:boolean = true
        type:string = "StringLiteral"
      }
    }
    {
      selector:sansa = $.inventory.items.*.sku
      constraints:object = {
        type:string = "StringLiteral"
      }
    }
    {
      path:sansa = $.contact.age
      constraints:object = {
        type:string = "IntegerLiteral"
        min_value:number = 0
        max_value:number = 120
      }
    }
  ]
}
`);

const source = schemaToAeon(schema);
```

Native `.aeos` source uses `path:sansa` for exact targets and
`selector:sansa` for expansion targets. The in-memory `SchemaV1` object still
uses string `path` / `selector` fields.

### Candidate selector presence and match bounds

Select the candidate contract on a field rule to require the field on every
parent matched by its selector.

```aeon
selector:sansa = $.contacts.*.email
constraints:object = {
  selector_contract:string = "aeos.selector-required.v1"
  required:boolean = true
  type:string = "StringLiteral"
}
```

If Alice has an email and Bob has none, the rule reports
`missing_required_field` at `$.contacts[1].email`. An empty contact list has no
field obligations. Use a separate rule on `$.contacts.*` with
`find_at_least:number = 1` to require at least one contact.

Use `find_at_least` and `find_at_most` on selector rules when the number of
matches matters. Each bound is inclusive and accepts integers from 0 through
2,147,483,647. Count checks use existing paths before type checks. Existing
unmarked rules keep the AEOS v1 behavior, where selector `required` requires
at least one match. The candidate contract is implemented in this TypeScript
checkout and targets independent AEOS 0.19.0 qualification.


Numeric value bounds are native AEON numbers in `.aeos` source. The in-memory
and portable JSON schema models retain their canonical number lexemes as
strings, avoiding JSON and JavaScript precision loss.

### Indexed child paths

AEOS validates AES paths, including synthetic indexed child events emitted by Core.

That means schemas can target list elements, tuple elements, and node children directly:

```ts
const schema = {
  rules: [
    { path: '$.page', constraints: { type: 'NodeLiteral' } },
    { path: '$.page[0]', constraints: { type: 'NumberLiteral' } },
  ]
};
```

For example, this AEON source:

```aeon
page:node = <page(:int32 = 3)>
```

produces AES paths including `$.page` and `$.page[0]`.

### Attribute-aware constraints

AEOS now validates attribute payload contents through:

- `constraints.attributes`
- `closed_attributes`

This applies to ordinary binding attributes and anonymous child attributes on
indexed AES events.

Example:

```ts
const schema = {
  rules: [
    {
      path: '$.values[0]',
      constraints: {
        type: 'NumberLiteral',
        attributes: {
          unit: {
            required: true,
            type: 'StringLiteral',
            datatype: 'string',
          },
        },
        closed_attributes: true,
      },
    },
  ],
};
```

Attribute entries continue to travel in AES metadata, but AEOS now exposes a
first-class schema surface for validating them.

## API

### `validate(aes, schema, options?)`

Validates an AES against an AEOS schema.

**Returns:** `ResultEnvelope`
```ts
{
  ok: boolean;
  errors: Diag[];
  warnings: Diag[];
  guarantees: Record<string, string[]>;
}
```
