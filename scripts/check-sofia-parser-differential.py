#!/usr/bin/env python3
"""Run Baseline/Sofia parser parity over the tagged-node edition of the Sofia corpus."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[1]
RUST_MANIFEST = REPO_ROOT / "implementations" / "rust" / "Cargo.toml"
GENERATOR = REPO_ROOT / "scripts" / "generate-sofia-corpus.py"
TEST_NAME = "parser_selector_matches_tagged_corpus"


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="aeon-sofia-differential-") as raw_directory:
        generated_directory = Path(raw_directory)
        subprocess.run(
            [sys.executable, str(GENERATOR), str(generated_directory)],
            cwd=REPO_ROOT,
            check=True,
        )

        environment = os.environ.copy()
        environment["AEON_SOFIA_GENERATED_CORPUS"] = str(generated_directory)
        result = subprocess.run(
            [
                "cargo",
                "test",
                "--manifest-path",
                str(RUST_MANIFEST),
                "-p",
                "altopelago-aeon-core",
                "--lib",
                TEST_NAME,
                "--",
                "--ignored",
                "--nocapture",
            ],
            cwd=REPO_ROOT,
            env=environment,
            stdout=subprocess.PIPE,
            text=True,
        )
        print(result.stdout, end="")
        result.check_returncode()
        if "Sofia full parser and compile differential passed:" not in result.stdout:
            raise SystemExit("Sofia differential did not run to completion")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
