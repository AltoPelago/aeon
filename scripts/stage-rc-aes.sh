#!/usr/bin/env bash
# Only for disposable CI workspaces. Registry releases retain the original locks.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true ]]
provider=$(cd "$1" && pwd)
cd "$(dirname "$0")/../implementations/rust"
stage=$(mktemp -d)
cargo package --locked --no-verify --target-dir "$stage" --manifest-path "$provider/implementations/rust/Cargo.toml"
crate=altopelago-aes-telex-0.6.0-rc.1
digest=7f2b1fe8f0e3f46c846d3291b3466c696c847deea493eaa88c64a96ed38d4cc1
echo "$digest  $stage/package/$crate.crate" | shasum -a 256 -c -
tar -xzf "$stage/package/$crate.crate" -C "$stage"

# Patch only the verified archive. Rebase its two registry metadata fields
# in the CI copies so --locked continues to protect all other dependencies.
python3 - "$digest" <<'PY'
from pathlib import Path
import sys

package = 'name = "altopelago-aes-telex"\nversion = "0.6.0-rc.1"\n'
pinned = package + 'source = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "' + sys.argv[1] + '"\n'
for lock in map(Path, ['Cargo.lock', 'experiments/sansa-positional/Cargo.lock', 'fuzz/Cargo.lock']):
    text = lock.read_text()
    if text.count(pinned) != 1:
        raise SystemExit(f'Unexpected AES pin in {lock}')
    lock.write_text(text.replace(pinned, package))
PY
mkdir -p .cargo
set -C
printf '[patch.crates-io]\naltopelago-aes-telex = { path = "%s" }\n' "$stage/$crate" > .cargo/config.toml
cargo metadata --locked --format-version 1 > /dev/null
