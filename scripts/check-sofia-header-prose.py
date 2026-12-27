#!/usr/bin/env python3
"""Verify the opt-in Sofia generation against the pinned baseline and Rust reader."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
GENERATOR = ROOT / "scripts/generate-sofia-corpus.py"
NEGATIVE = {
    "invalid-late-20000.aeon": "SYNTAX_ERROR",
    "depth-list-257.aeon": "NESTING_DEPTH_EXCEEDED",
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def check(condition, message):
    if not condition:
        raise ValueError(message)


def generate(folder, *options):
    run = subprocess.run([sys.executable, "-B", GENERATOR, folder, "--json", *options],
                         check=True, capture_output=True)
    report = json.loads(run.stdout)
    files = {p.name: p.read_bytes() for p in folder.iterdir()}
    expected = [{"fixture": name, "bytes": len(data), "sha256": digest(data)}
                for name, data in sorted(files.items())]
    check(sorted(report["fixtures"], key=lambda x: x["fixture"]) == expected, folder)
    return report, files


def rehearse(tmp, rust):
    baseline = json.loads((ROOT / "benchmarks/sofia/corpus.json").read_text())
    original, files = generate(tmp / "original")
    check(original["schema"] == "aeon.sofia.generated-corpus.v1", "baseline schema")
    pinned = {case["source"]["fixture"]: case for case in baseline["cases"]
              if case["source"]["kind"] == "generated"}
    for name, case in pinned.items():
        check(digest(files[name]) == case["sha256"], name)
    report, outputs = generate(tmp / "first", "--header-prose")
    again, replay = generate(tmp / "second", "--header-prose")
    check(outputs == replay and report["held"] == again["held"], "replay mismatch")
    check(not report["held"], "unexpected held fixture")
    check(set(outputs) == set(files), "unaccounted fixture")
    check(set(NEGATIVE) <= set(outputs), "missing negative control")
    for name, data in sorted(outputs.items()):
        if name == "empty.aeon":
            check(data == files[name] == b"", name)
        else:
            mode = "strict" if name == "datatypes-10000.aeon" else "transport"
            header, body = files[name].decode().split("\n\n", 1)
            check(header == 'aeon:header = {\n  encoding:string = "utf-8"\n  mode:string = "'
                  + mode + '"\n}', name)
            if name == "wide-node-20000.aeon":
                children = ",\n".join(f"  {i}" for i in range(20_000))
                check(body == "root:node = <row(\n" + children + "\n)>\n", name)
                body = "<row:node(\n" + children + "\n)>\n"
            check(data.decode() == ":aeon = {\n  mode:symbol = |" + mode + "|\n}\n\n" + body, name)
        result = subprocess.run([rust, "fmt", tmp / "first" / name, "--target", "header-prose"],
                                capture_output=True, timeout=120)
        code = NEGATIVE.get(name)
        if name in pinned:
            check(pinned[name]["expected"] == ("invalid" if code else "valid"), name)
        if code:
            check(result.returncode == 1 and not result.stdout and
                  f"[{code}]".encode() in result.stderr, (name, result.stderr[:300]))
        else:
            check(result.returncode == 0 and bool(result.stdout) == bool(data),
                  (name, result.stderr[:300]))
    print(f"{len(pinned)} baseline hashes, {len(outputs)} repeatable outputs, "
          f"{len(NEGATIVE)} expected rejections and 20,000 ordered row children")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rust-cli", type=Path,
                        default=ROOT / "implementations/rust/target/debug/aeon-rust")
    with TemporaryDirectory() as directory:
        rehearse(Path(directory), parser.parse_args().rust_cli)
