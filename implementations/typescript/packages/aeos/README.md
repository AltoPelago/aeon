# @altopelago/aeos-core

**AEOS™** (Another Easy Object Schema) — validates Assignment Event Streams (AES) against AEOS schemas.

Implementation docs:

- [`docs/implementations/typescript/api/aeos.md`](../../../../docs/implementations/typescript/api/aeos.md)

## Installation

```bash
pnpm add @altopelago/aeos-core
```

## Document and stream validation

Use `validateDocument(source, schema)` for revised AEON source. Check
`schemaChecked` before reading `validation.ok`. A failed parse or authored
mode claim returns a diagnostic before schema checks begin.

`validateSchemaStream(stream, schema)` checks established AES. For encoded
edition 2 input, call `validateCarrier(bytes, 'telex2', schema)` or select
`'film2'`. Specify `{ nodes: 'indexed' }` as the fifth argument for indexed
streams. These checks do not certify the original document's mode claim.
`validateTelex` remains a Telex 1 reader.

For revised schema source and inference, pass
`{ compileOptions: { target: 'header-prose' } }` to `parseSchemaSource` and
`inferSchemaFromAeon`. Their defaults and the source diff and evolution
helpers retain the historical grammar. To compare revised schemas, parse
each with the explicit target and use the object APIs.

## Quick Start

```ts
import { validate } from '@altopelago/aeos-core';
import { compile } from '@altopelago/aeon-core';

const compiled = compile('port = 8080');
if (compiled.errors.length > 0) throw new Error('compile failed');

const schema = {
  rules: [
    { path: '$.port', constraints: { kind: 'NumberLiteral', integral: true } }
  ]
};

const result = validate(compiled.events, schema);

if (result.ok) {
  console.log('Valid!');
} else {
  console.log('Errors:', result.errors);
}
```

Use `kind` for the AES representation, `datatype` for an explicit datatype
label, and `container_kind` for a list or tuple. The validator rejects legacy
`type` and `type_is` keys and the pseudo-kinds `IntegerLiteral` and `FloatLiteral`.

On a finite `NumberLiteral`, `number_form` selects `integer`, `decimal` or
`exponent`. The separate `integral` predicate checks whether the exact
value is an integer. For example, `42`, `42.0` and `4.2e1` all
satisfy `integral: true` and only the first satisfies `number_form: 'integer'`.
Use `integral: false` to require a non-integral value. Neither predicate
converts the value to a JavaScript number.

For an interoperable boundary, `validateTelex(telex, schema, options?)` first
checks Telex syntax and the declared AES profile, then applies the same AEOS
schema to its body records. Portable datatype components are recombined only
for schema comparison, flat attributes remain addressable through `.@`, and
node cardinality counts direct children starting at index `[0]`.
Structural identity remains selection metadata and never becomes part of the
path. The validator CLI likewise accepts either an `aes` array or a `telex`
string in its JSON request.

The development property-selector profile is available through `validateTelex`
and the exported `validateTelexRecords(records, schema, options?)` API. The latter
accepts already decoded, event-locally valid Telex records or portable AES events;
it does not replace transport validation. Rule selectors support `key` and `tag`
with a shared property-inspection allowance per validation. For `<book("yes")>`,
`$.book&tag("book")[0]` checks the node’s intrinsic tag and selects its first
child, `"yes"`. The earlier `headTag` predicate is rejected with
`invalid_schema_policy`. Native-event `validate` and structural `path` fields
retain their existing property-selector denial. See the [profile, budgets and target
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
`);

const source = schemaToAeon(schema);
```

Native `.aeos` source uses `path:sansa` for exact targets and
`selector:sansa` for expansion targets. The in-memory `SchemaV1` object still
uses string `path` / `selector` fields.

### Candidate selector presence and match bounds

On a selector rule, `required: true` requires the field on every eligible selected parent.
A named suffix starts at an object, an index starts at an indexed container,
and an attribute suffix can start at a scalar.

```aeon
selector:sansa = $.contacts.*.email
constraints:object = {
  required:boolean = true
  kind:string = "StringLiteral"
}
```

If Alice has an email and Bob has none, the rule reports
`missing_required_field` at `$.contacts[1].email`. An empty contact list has no
field obligations. Use a separate rule on `$.contacts.*` with
`find_at_least:number = 1` to require at least one contact.

Use `find_at_least` and `find_at_most` on selector rules when the number of
matches matters. Each bound is inclusive and accepts integers from 0 through
2,147,483,647. Count checks use existing paths before kind checks. This is a breaking change
for AEOS 0.19.0. Use `find_at_least: 1` for a minimum of one match.


Numeric value bounds are native AEON numbers in `.aeos` source. The in-memory
and portable JSON schema models retain their canonical number lexemes as
strings, avoiding JSON and JavaScript precision loss.

### Indexed child paths

AEOS validates AES paths, including synthetic indexed child events emitted by Core.

That means schemas can target list elements, tuple elements, and node children directly:

```ts
const schema = {
  rules: [
    { path: '$.page', constraints: { kind: 'NodeLiteral' } },
    { path: '$.page[0]', constraints: { kind: 'NumberLiteral' } },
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
        kind: 'NumberLiteral',
        attributes: {
          unit: {
            required: true,
            kind: 'StringLiteral',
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
