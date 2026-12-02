# Migrating to AEON 0.18.1

AEON 0.18.1 accepts an explicitly empty quoted node tag. In a named scope
`<"">` binds the empty-string key, so `$.[""]` selects the root member and
`"" = 1` in the same scope is a duplicate key. In `items = [<"">]` the node
is still at `$.items[0]`. Canonical AEON writes `<""()>` as `<"">`.

Portable AES carries the required tag as `tag: ""`. Telex writes a
`tag=` line and Film carries a zero-length tag string. The v1 carrier
identifiers are shared with 0.18.0. Published 0.18.0 readers reject nodes
with an empty tag in named and indexed scopes.

Upgrade every reader of a shared stream or store before allowing writers to
emit the new form. While a 0.18.0 reader is still in use, keep node tags
nonempty on streams it reads. Existing empty property keys and nonempty
quoted tags, including a single space, are readable in both versions.
Check for empty tags on nodes at any depth when testing compatibility.
Preserve the original bytes of signed streams.

## Checking installed npm readers

From `implementations/typescript` in the 0.18.1 checkout after building
TypeScript, install the published baseline in a separate directory and run
the comparison. The test packs local candidate artifacts, installs them
offline and passes the same candidate canonical source and Telex to the
baseline. It also passes identical fixed Film frames to both AES readers.

```bash
baseline=$(mktemp -d)
npm install --prefix "$baseline" --ignore-scripts --no-audit --no-fund \
  @altopelago/aeon-aes@0.18.0 @altopelago/aeon-canonical@0.18.0 \
  @altopelago/aeon-core@0.18.0 @altopelago/aeon-wasm@0.18.0
pnpm test:reference-packages --empty-tag-baseline "$baseline"
```

The npm comparison covers TypeScript and WASM source and Telex, plus the
TypeScript Film reader in one-shot and incremental modes. Run the
release checks for each native or Python artifact used in your deployment
as well. [Release preparation](../RELEASING.md#local-preparation).
