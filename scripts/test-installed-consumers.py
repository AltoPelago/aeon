"""Pack local candidates into an isolated consumer. Run after the TypeScript build."""
import os
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

repo = Path(__file__).resolve().parents[1]
ts = repo / "implementations/typescript"
sansa = Path(os.environ["SANSA_ROOT"]).resolve()
packages = ("annotation-stream lexer parser aes core transport canonical finalize profiles "
            "aeos tonic highlight sdk typegen runtime").split()


def run(*command, cwd):
    subprocess.run(command, check=True, cwd=cwd)


with TemporaryDirectory(prefix="aeon-consumer-") as temp:
    root = Path(temp)
    archives = root / "archives"
    archives.mkdir()
    os.environ["npm_config_offline"] = "true"
    os.environ["npm_config_cache"] = str(root / "npm-cache")
    for package in packages:
        run("pnpm", "pack", "--pack-destination", archives, cwd=ts / "packages" / package)
    run("npm", "pack", "--ignore-scripts", "--pack-destination", archives, cwd=sansa)
    (root / "package.json").write_text('{"private":true,"type":"module"}')
    run("npm", "install", "--offline", "--ignore-scripts", "--no-fund", "--no-audit",
        *archives.glob("*.tgz"), cwd=root)
    shutil.copy(repo / "scripts/installed-consumers.mjs", root)
    run("node", "installed-consumers.mjs", ts / "node_modules/.bin/tsc", cwd=root)
    # Keep setuptools metadata and build products out of the checkout.
    shutil.copytree(repo / "implementations/python", root / "python",
                    ignore=shutil.ignore_patterns("__pycache__", "build", "*.egg-info", ".venv"))
    run(sys.executable, "-m", "pip", "wheel", "--no-deps", "--no-build-isolation",
        "--no-index", "./python", cwd=root)
    run(sys.executable, "-m", "pip", "install", "--no-index", "--no-deps",
        "--target", root / "installed", *root.glob("*.whl"), cwd=root)
    run(sys.executable, "-I", "-c", """
import sys
sys.path.insert(0, "installed")
import aeon
from aeon.canonical import canonicalize
source = ':msg="Header"\\nmsg=>`  Hello\\\\n   world`'
payload = {"msg": "Hello\\n world"}
loaded = aeon.load_text(source)
assert not loaded.compile.errors, loaded.compile.errors
assert loaded.finalized["document"] == payload
entry = aeon.finalize_map(loaded.compile)["document"]["entries"][0]
assert entry["value"]["type"] == "ProseLiteral"
full = aeon.load_text(source, aeon.LoadOptions(finalize=aeon.FinalizeOptions(scope="full")))
assert full.finalized["document"] == {"header": {"msg": "Header"}, "payload": payload}
canonical = canonicalize(source)
assert not canonical.errors, canonical.errors
assert canonical.text == ':aeon = {\\n  msg = "Header"\\n}\\n\\nmsg = >`\\n  Hello\\n   world\\n`\\n'
assert aeon.load_text(canonical.text).finalized["document"] == payload
schema = {"rules": [{"path": "$.msg", "constraints": {"required": True, "kind": "ProseLiteral"}}]}
result = aeon.validate_aeos_document(':mode=|transport|\\nmsg=>`  hi`', schema)
assert result["validation"]["ok"], result
failed = aeon.validate_aeos_document(':mode=|strict|\\nmsg=>`hi`', schema, mode="transport")
assert not failed["schema_checked"], failed
print("Installed AEOS wheel passed")
""", cwd=root)
