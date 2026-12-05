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

## AEOS selector rules

AEON 0.18.1 includes the AEOS 0.19 selector-rule changes. To ask for at
least one match across the entire selector, replace `required:boolean = true`
in the selector rule with `find_at_least:number = 1`. For example:

```aeon
selector:sansa = $.contacts.*
constraints:object = {
  find_at_least:number = 1
  type:string = "ObjectNode"
}
```

Check rules that overlap an exact path or another selector before switching.
In 0.18.1, Rust and both Python implementations can apply a counted selector's
value constraints alongside those from other rules. For example, an exact rule
allowing a number and a counted selector requiring text can reject
that number at the shared path. The TypeScript validator can accept the same
number under the exact rule. Resolve conflicting constraints and rerun
validation against representative data in the implementations you use. The
0.18.2 TypeScript validator also applies the counted selector's constraints.

Use `required:boolean = true` on a supported selector ending with an exact
child path to check that child on each eligible parent. For example,
`$.contacts.*.email` can require an email on every eligible contact. With
an empty contact list, add a separate `$.contacts.*` rule with
`find_at_least:number = 1` if the list must include a contact. A selector
ending in a wildcard, such as `$.contacts.*`, uses the match bounds.

Use `find_at_least` and `find_at_most` to bound the total number of matches.
The bounds are inclusive integers from 0 through 2,147,483,647. Exact
`path` rules still use `required` to check whether the path exists.
[AEOS selector examples](../implementations/typescript/packages/aeos/README.md#candidate-selector-presence-and-match-bounds)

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

## Newline advisories

Use `fmt --warn-newlines` to report a source-located
`CANONICAL_NON_LF_NEWLINE` warning on stderr for the first decoded string value
or datatype string clarifier containing CRLF or bare CR. Formatter warnings
are off by default. Quoted property keys, LF-only values, literal backslashes
and CRLF between statements do not trigger the advisory. Turning it on
leaves the formatter's canonical bytes unchanged.

The Python CLI translates physical CR and CRLF to LF when reading a file,
including inside backticks and trimticks. To preserve raw line endings inside
those literals, pass the original text directly to the in-memory API.

Canonicalization APIs expose the advisory separately from the canonical
text. Use `warnNewlines: true` in [TypeScript](../implementations/typescript/packages/canonical/README.md)
and [WASM](../implementations/typescript/packages/wasm/README.md),
`CanonicalizeOptions(warn_newlines=True)` in
[pure Python](../implementations/python/README.md), or
`canonicalize_with_newline_warnings` in [Rust](../implementations/rust/README.md)
and [native Python](../implementations/rust/crates/aeon-python/README.md).

For the coordinated 0.18.1 check, pass the installed npm CLI, installed Rust
formatter and pure Python wheel console script. Run from the repository root.

```bash
python3 scripts/test-installed-newline-clis.py --expect-version 0.18.1 \
  "$npm_consumer/node_modules/.bin/aeon" \
  "$rust_install/bin/aeon-rust" \
  "$python_env/bin/aeon-python"
```

The check compares raw stdout and exit status for stdin and file inputs.
It also checks the warning's stderr location, canonical replay, rejection of
invalid input, and formatted bytes written to a temporary file with `--write`.
