"""Run one explicitly selected development target against built local adapters."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

from repo_paths import get_aeonite_cts_root, get_aeonite_specs_root, get_repo_root

ROOT = get_repo_root()
IMPL = ROOT / "implementations"
AES = Path(os.environ.get("AES_ROOT", ROOT.parent / "aes")).resolve()
RUST = IMPL / "rust/target/debug/examples/cts_header_prose"
PROVIDER = AES / "implementations/rust/target/debug/examples/header_prose_cts"
SOURCE = ("core", "annotations", "aes", "canonical")
DOWNSTREAM = ("events", "telex", "film", "integrity")


def adapter(runtime: str, lane: str) -> list[str | Path]:
    if runtime == "typescript":
        return ["node", IMPL / "typescript/tools/header-prose-cts.mjs"]
    if runtime == "python":
        if lane == "film":
            raise ValueError("The pure Python AES package does not offer Film")
        return [sys.executable, "-B", IMPL / "python/tools/cts_header_prose.py"]
    if lane == "integrity":
        return [sys.executable, "-B", Path(__file__).resolve(), "--rust-integrity"]
    return [RUST if lane in SOURCE else PROVIDER]


def exchange(command, lane, operation, fixture):
    request = dict(protocol="cts.protocol.v2", case_id="interchange", lane=lane,
                   capability=f"{lane}.{operation}", operation=operation, fixture=fixture)
    data = subprocess.check_output(command, input=json.dumps(request).encode(), timeout=30)
    response = json.loads(data)
    if not response["ok"] or response["errors"] or response["warnings"]:
        raise AssertionError((command, lane, operation, fixture, response))
    return response["result"]


def matrix(reference: bool) -> int:
    """Use actual producer bytes. Also check that independent writers agree."""
    suites = get_aeonite_cts_root() / "header-prose/downstream/suites"
    for lane in ("events", "telex", "film"):
        participants = {name: adapter(name, lane) for name in ("rust", "typescript", "python")
                        if name != "python" or lane != "film"}
        if reference:
            participants["javascript"] = ["node", AES / "scripts/header-prose-cts.mjs"]
        vectors = json.loads((suites / f"{lane}.json").read_text())
        writes = [v for v in vectors if v["operation"] == "write" and v["expected"]["ok"]]
        if not writes:
            raise ValueError(f"No {lane} producers")
        for producer, writer in participants.items():
            for case in writes:
                original = case["input"]
                output = exchange(writer, lane, "write", original)
                if output != case["expected"]["result"]:
                    raise AssertionError((producer, case["id"], output))
                frame = {k: v for k, v in original.items() if k != "stream"}
                for consumer, reader in participants.items():
                    decoded = exchange(reader, lane, "read", {**frame, **output})
                    if decoded != {"stream": original["stream"]}:
                        raise AssertionError((producer, consumer, case["id"], decoded))
            for consumer in participants:
                print(f"{lane} {producer} -> {consumer} {len(writes)} passed", flush=True)
    return 0



def main() -> int:
    if sys.argv[1:] in (["--matrix"], ["--matrix", "--reference"]):
        return matrix("--reference" in sys.argv)
    if sys.argv[1:] == ["--rust-integrity"]:
        # Source coverage belongs to AEON. Structural integrity belongs to
        # the AES provider. Neither failure can select the other procedure.
        data = sys.stdin.buffer.read()
        request = json.loads(data)
        program = {"aes": PROVIDER, "gp": RUST}[request["operation"]]
        return subprocess.run([program], input=data).returncode
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runtime", choices=["typescript", "rust", "python"])
    parser.add_argument("lane", choices=SOURCE + DOWNSTREAM)
    args = parser.parse_args()
    name = "run_header_prose.py" if args.lane in SOURCE else "run_downstream.py"
    runner = get_aeonite_cts_root().resolve().parent / "runners" / name
    return subprocess.run([
        sys.executable, "-B", runner, "--specs-root", get_aeonite_specs_root().resolve(),
        "--lane", args.lane, "--sut", *adapter(args.runtime, args.lane),
    ]).returncode


if __name__ == "__main__":
    sys.exit(main())
