#!/usr/bin/env python3
"""Check newline advisories through installed AEON formatter executables."""

import argparse
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
from unittest import TestCase


ADVISORY = b"CANONICAL_NON_LF_NEWLINE"
MIXED_SOURCE = br'payload = "a\r\nb"' + b"\r\n" + br'second = "a\rb"' + b"\r\n"
CLARIFIER = br'field:list<sep["a\rb"]> = [^a.b]'
QUOTED_KEY = br'"a\rb" = "value"'
VALID_CASES = (
    ("CRLF and bare CR", MIXED_SOURCE, (br'payload = "a\r\nb"', br'second = "a\rb"'), b"1:11-1:19"),
    ("bare CR", br'payload = "a\rb"' + b"\n", (br'payload = "a\rb"',), b"1:11-1:17"),
    ("datatype string clarifier", CLARIFIER + b"\n", (CLARIFIER,), b"1:16-1:22"),
    ("quoted property key", QUOTED_KEY + b"\n", (QUOTED_KEY,), None),
    (
        "LF, literal backslashes and CRLF layout",
        br'literal = "a\\r\\nb"' + b"\r\n" + br'payload = "a\nb"' + b"\r\n",
        (br'literal = "a\\r\\nb"', br'payload = "a\nb"'),
        None,
    ),
)
INVALID_CASES = (
    (br'payload = "a\rb"' + b"\nmissing = ~unknown\n", b"MISSING_REFERENCE_TARGET"),
    (br'first = "a\rb"' + b'\npayload = "a\r\nb"\n', b"UNTERMINATED_STRING"),
)


def run_cli(executable, directory, source, *arguments):
    return subprocess.run(
        [executable, *arguments],
        cwd=directory,
        input=source,
        capture_output=True,
        timeout=20,
        check=False,
    )


def check_advisory(check, stderr, span, label):
    if span is None:
        check.assertEqual(stderr, b"", label)
        return
    pattern = rb"Warning: [^\r\n]+ \[" + ADVISORY + rb"\] span=" + re.escape(span) + rb"\r?\n"
    check.assertIsNotNone(re.fullmatch(pattern, stderr), f"{label}: expected one advisory, got {stderr!r}")


def verify_cli(executable, directory, name, version):
    check = TestCase()
    installed = run_cli(executable, directory, b"", "--version")
    check.assertEqual((installed.returncode, installed.stdout.rstrip(b"\r\n"), installed.stderr),
                      (0, f"{name} {version}".encode(), b""), executable)
    path = directory / "input.aeon"
    for case, source, canonical_lines, span in VALID_CASES:
        path.write_bytes(source)
        for input_method, stdin, arguments in (("stdin", source, ()), ("file", b"", (str(path),))):
            label = f"{executable}: {case} via {input_method}"
            default = run_cli(executable, directory, stdin, "fmt", *arguments)
            enabled = run_cli(executable, directory, stdin, "fmt", *arguments, "--warn-newlines")
            check.assertEqual(default.returncode, 0, label)
            check.assertEqual(enabled.returncode, default.returncode, label)
            check.assertEqual(default.stderr, b"", label)
            check.assertEqual(enabled.stdout, default.stdout, label)
            check.assertEqual(tuple(default.stdout.splitlines()[-len(canonical_lines):]), canonical_lines, label)
            check_advisory(check, enabled.stderr, span, label)
        check.assertEqual(path.read_bytes(), source, f"{executable}: fmt changed the input file")

        replay = run_cli(executable, directory, default.stdout, "fmt")
        check.assertEqual((replay.returncode, replay.stdout, replay.stderr), (0, default.stdout, b""), label)

    for source, diagnostic in INVALID_CASES:
        label = f"{executable}: {diagnostic.decode()}"
        default = run_cli(executable, directory, source, "fmt")
        enabled = run_cli(executable, directory, source, "fmt", "--warn-newlines")
        check.assertEqual(default.returncode, 1, label)
        check.assertIn(diagnostic, default.stdout + default.stderr, label)
        check.assertNotIn(ADVISORY, default.stdout + default.stderr, label)
        check.assertEqual(
            (enabled.returncode, enabled.stdout, enabled.stderr),
            (default.returncode, default.stdout, default.stderr),
            label,
        )

    label = f"{executable}: --write"
    written = []
    for flags, span in (((), None), (("--warn-newlines",), b"1:11-1:19")):
        path.write_bytes(MIXED_SOURCE)
        result = run_cli(executable, directory, b"", "fmt", str(path), "--write", *flags)
        check.assertEqual((result.returncode, result.stdout), (0, b""), label)
        check_advisory(check, result.stderr, span, label)
        written.append(path.read_bytes())
    canonical = run_cli(executable, directory, MIXED_SOURCE, "fmt")
    check.assertEqual(written, [canonical.stdout, canonical.stdout], label)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--expect-version", required=True, help="expected formatter version")
    parser.add_argument("npm_cli", help="installed npm aeon command")
    parser.add_argument("rust_cli", help="installed aeon-rust command")
    parser.add_argument("python_cli", help="installed Python wheel console script")
    args = parser.parse_args()
    executables = []
    for name, command in (("aeon", args.npm_cli), ("aeon-rust", args.rust_cli), ("aeon-python", args.python_cli)):
        path = shutil.which(command)
        if path is None:
            parser.error(f"formatter executable not found: {command}")
        executables.append((name, str(Path(path).absolute())))
    for name, executable in executables:
        with TemporaryDirectory(prefix="aeon-newline-clis-") as directory:
            verify_cli(executable, Path(directory), name, args.expect_version)
        print(f"PASS {name} {args.expect_version}: stdin, file input, fixed point, rejection, and --write")


if __name__ == "__main__":
    main()
