# Migrating to AEON 0.18.0

The 0.18.0-rc.1 candidate adopts the revised tagged-node model across
TypeScript, Rust and Python. Node bindings carry their tag, identity and
attributes directly. The language and carrier identifiers remain v1. Plan
to re-encode saved node-containing transport data for the new layout.

## Node declarations

Declare a named standalone node as `<person("Alice")>`. Move the identity
and attributes from the old binding onto the node declaration. In strict
mode, the tag makes the node kind explicit. Root nodes use the same binding
rules as nodes in other named scopes. Indexed siblings retain their
positions and may repeat tags.

## References and queries

For `<tag("Hello", "World")>`, `~tag[0]` and SANSA `$.tag[0]` select
`"Hello"`. The former portable path `$.tag[0][0]` needed an extra index
for the node head. Update persisted SANSA paths where that extra index
crossed a node boundary. Attributes keep their own scope, for example
`$.tag.@.label`. Reference paths can use `~` or `~>`; selectors remain
available through SANSA in capable namespaces. Use `&tag("tag")` to
match an intrinsic node tag and `&key("key")` to match a member key.
The `&headTag` selector is retired.

## Provider and artifact pins

- Rust uses `altopelago-aes-telex` `0.4.0-rc.1` and
  `altopelago-sansa-runtime` `0.16.0-rc.1`.
- TypeScript uses `@altopelago/sansa` `0.16.0-rc.1` and the AEON workspace
  AES codecs. The WASM package carries a regenerated native artifact.
- The native Python distribution is `altopelago-aeon` and its normalized
  candidate version is `0.18.0rc1`.

The candidate uses the [frozen experimental node model CTS revision](https://github.com/aeonite-org/aeonite-cts/tree/62f077d40f4658b1870e2bec3b1bdc078d9bc829/cts)
and the [frozen specification revision](https://github.com/aeonite-org/aeonite-specs/tree/7fd63f608aaa5925af21a49e5285ddc29f6910e6).
Film qualification covers the reader.
