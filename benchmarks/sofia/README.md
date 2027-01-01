# Sofia parser parity

Run `python3 scripts/check-sofia-parser-differential.py` from a checkout with
the workspace Cargo dependencies available. Git supplies the frozen AltoPelago
website specification, *AEON Specification v1* (2026-09-05, CC BY 4.0), unchanged
at `stress-tests/canonical-corpus/specs/aeon-core-v1.aeon`. Its 12,258 bytes
must match SHA-256 `342c67bf9233acb4dbc7751e8a84d917de606811dbffcbf32c6f089ee61b70ff`.
No website refresh or local corpus is needed.

The current test checks the original hashes before deriving the tagged-node
corpus in memory. Only the website page and generated wide row change their
declarations to `<page:node(` and `<row:node(`. Both parsers must agree on
strict, recovery and compile results through `invalid-late-20000`. The original
validity expectations still apply.

For historical measurements use the original runner, generator and grammar
together at `c7b44cbf4a288fca630cba5f0213aba107753f2e`. Supply the same
specification at the path above in that separate checkout. Keep `corpus.json`
and its input bytes unchanged.
