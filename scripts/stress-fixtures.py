#!/usr/bin/env python3
"""Run curated stress fixtures across TS/Python/Rust CLIs.

Run from repo root.
Example:
  python3 ./scripts/stress-fixtures.py --impl all
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
TS_CMD = ["node", str(ROOT / "implementations" / "typescript" / "packages" / "cli" / "dist" / "main.js")]
PY_CMD = [str(ROOT / "implementations" / "python" / "bin" / "aeon-python")]
RUST_CMD = [str(ROOT / "implementations" / "rust" / "target" / "debug" / "aeon-rust")]


@dataclass(frozen=True)
class FixtureCase:
    name: str
    fixture: str
    expect_exit: int
    must_contain: str | None = None
    extra_args: tuple[str, ...] = ()
    known_red: bool = False
    note: str | None = None
    timeout_seconds: float = 10.0
    fixture_class: str = "parse"
    facets: tuple[str, ...] = ()
    cts_lane: str | None = None
    cts_ready: bool = False


FIXTURES: tuple[FixtureCase, ...] = (
    FixtureCase("full/full-feature-stress.aeon", "stress-tests/full/full-feature-stress.aeon", 0, '"errors": []', ("--json",), fixture_class="parse", facets=("positive", "stress-only")),
    FixtureCase("full/comment-stress-pass.aeon", "stress-tests/full/comment-stress-pass.aeon", 0, '"annotations":', ("--json", "--annotations"), fixture_class="parse", facets=("positive", "stress-only")),
    FixtureCase("full/scenarios.aeon", "stress-tests/full/scenarios.aeon", 0, '"errors": []', ("--json",), fixture_class="parse", facets=("positive", "stress-only")),
    FixtureCase("canonical/node-introducer-singleline.aeon", "stress-tests/canonical/node-introducer-singleline.aeon", 0, '"errors": []', ("--json",), fixture_class="canonical", facets=("positive", "promotion-candidate"), cts_lane="canonical"),
    FixtureCase("canonical/node-introducer-multiline.aeon", "stress-tests/canonical/node-introducer-multiline.aeon", 0, '"errors": []', ("--json",), fixture_class="canonical", facets=("positive", "promotion-candidate"), cts_lane="canonical"),
    FixtureCase("canonical/node-mixed-separators.aeon", "stress-tests/canonical/node-mixed-separators.aeon", 0, '"errors": []', ("--json",), fixture_class="canonical", facets=("positive", "promotion-candidate"), cts_lane="canonical"),
    FixtureCase("canonical/node-trailing-separator.aeon", "stress-tests/canonical/node-trailing-separator.aeon", 0, '"errors": []', ("--json",), fixture_class="canonical", facets=("positive", "promotion-candidate"), cts_lane="canonical"),
    FixtureCase("canonical/node-legacy-reject.aeon", "stress-tests/canonical/node-legacy-reject.aeon", 1, "SYNTAX_ERROR", ("--json",), fixture_class="canonical", facets=("negative", "diagnostic", "promotion-candidate"), cts_lane="canonical"),
    FixtureCase("domain/addressing/escaped-quoted-keys.aeon", "stress-tests/domain/addressing/escaped-quoted-keys.aeon", 0, '"errors": []', ("--json",), fixture_class="parse", facets=("positive",)),
    FixtureCase(
        "domain/addressing/escaped-decoded-identity.aeon",
        "stress-tests/domain/addressing/escaped-decoded-identity.aeon",
        0,
        '"errors": []',
        ("--json",),
        fixture_class="parse",
        facets=("positive", "stress-only"),
    ),
    FixtureCase(
        "domain/addressing/escaped-decoded-identity-pointers.aeon",
        "stress-tests/domain/addressing/escaped-decoded-identity-pointers.aeon",
        0,
        '"errors": []',
        ("--json",),
        fixture_class="parse",
        facets=("positive", "promotion-candidate"),
        cts_lane="core",
        cts_ready=True,
    ),
    FixtureCase(
        "domain/addressing/escaped-decoded-identity-rooted.aeon",
        "stress-tests/domain/addressing/escaped-decoded-identity-rooted.aeon",
        0,
        '"errors": []',
        ("--json",),
        fixture_class="parse",
        facets=("positive", "promotion-candidate"),
        cts_lane="core",
        cts_ready=True,
    ),
    FixtureCase(
        "domain/addressing/escaped-normalization-distinct-keys.aeon",
        "stress-tests/domain/addressing/escaped-normalization-distinct-keys.aeon",
        0,
        '"errors": []',
        ("--json",),
        fixture_class="parse",
        facets=("positive", "promotion-candidate"),
        cts_lane="core",
        cts_ready=True,
    ),
    FixtureCase("domain/addressing/namespace-quoted-keys.aeon", "stress-tests/domain/addressing/namespace-quoted-keys.aeon", 0, '"errors": []', ("--json",), fixture_class="parse", facets=("positive",)),
    FixtureCase("domain/addressing/nesting-addressing.aeon", "stress-tests/domain/addressing/nesting-addressing.aeon", 0, '"errors": []', ("--json",), fixture_class="parse", facets=("positive",)),
    FixtureCase("domain/comments/comment-stress-slash-channels.aeon", "stress-tests/domain/comments/comment-stress-slash-channels.aeon", 0, '"errors": []', ("--json", "--annotations"), fixture_class="parse", facets=("positive", "stress-only")),
    FixtureCase(
        "domain/literals/heterogeneous-inline-nesting.aeon",
        "stress-tests/domain/literals/heterogeneous-inline-nesting.aeon",
        0,
        '"errors": []',
        ("--json", "--datatype-policy", "allow_custom"),
        fixture_class="parse",
        facets=("positive", "stress-only"),
    ),
    FixtureCase("domain/literals/inline-array-literals-pass.aeon", "stress-tests/domain/literals/inline-array-literals-pass.aeon", 0, '"errors": []', ("--json",), fixture_class="parse", facets=("positive",)),
    FixtureCase("domain/literals/sansa-address-literals.aeon", "stress-tests/domain/literals/sansa-address-literals.aeon", 0, '"errors": []', ("--json",), fixture_class="parse", facets=("positive", "promotion-candidate"), cts_lane="core"),
    FixtureCase("domain/literals/leading-dot-decimals.aeon", "stress-tests/domain/literals/leading-dot-decimals.aeon", 0, '"errors": []', ("--json",), fixture_class="parse", facets=("positive",)),
    FixtureCase("domain/literals/trimticks-mixed-whitespace.aeon", "stress-tests/domain/literals/trimticks-mixed-whitespace.aeon", 0, '"errors": []', ("--json",), fixture_class="parse", facets=("positive", "stress-only")),
    FixtureCase("domain/literals/unicode-escape-pair.aeon", "stress-tests/domain/literals/unicode-escape-pair.aeon", 0, '"errors": []', ("--json",), fixture_class="parse", facets=("positive", "stress-only")),
    FixtureCase("domain/literals/unicode-unpaired-surrogates.aeon", "stress-tests/domain/literals/unicode-unpaired-surrogates.aeon", 1, "INVALID_ESCAPE", ("--json",), fixture_class="parse", facets=("negative", "diagnostic", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/comment-stress-unterminated.aeon", "stress-tests/edge/comment-stress-unterminated.aeon", 1, "UNTERMINATED_BLOCK_COMMENT", ("--json", "--annotations"), fixture_class="parse", facets=("negative", "diagnostic")),
    FixtureCase(
        "edge/limits/input-bytes-overflow.aeon",
        "stress-tests/edge/limits/input-bytes-overflow.aeon",
        1,
        "INPUT_SIZE_EXCEEDED",
        ("--json", "--max-input-bytes", "8"),
        fixture_class="parse",
        facets=("negative", "resource-limit", "stress-only"),
    ),
    FixtureCase(
        "edge/limits/input-bytes-overflow.aeon (raised limit)",
        "stress-tests/edge/limits/input-bytes-overflow.aeon",
        0,
        None,
        ("--json", "--max-input-bytes", "64"),
        fixture_class="parse",
        facets=("positive", "resource-limit", "stress-only"),
    ),
    FixtureCase(
        "edge/limits/attribute-depth-overflow.aeon",
        "stress-tests/edge/limits/attribute-depth-overflow.aeon",
        1,
        "ATTRIBUTE_DEPTH_EXCEEDED",
        ("--json",),
        fixture_class="parse",
        facets=("negative", "resource-limit", "stress-only"),
    ),
    FixtureCase(
        "edge/limits/attribute-depth-overflow.aeon (raised limit)",
        "stress-tests/edge/limits/attribute-depth-overflow.aeon",
        0,
        None,
        ("--json", "--max-attribute-depth", "2"),
        fixture_class="parse",
        facets=("positive", "resource-limit", "stress-only"),
    ),
    FixtureCase(
        "edge/limits/separator-depth-overflow.aeon",
        "stress-tests/edge/limits/separator-depth-overflow.aeon",
        1,
        "CLARIFIER_VALUES_EXCEEDED",
        ("--json",),
        fixture_class="parse",
        facets=("negative", "resource-limit", "stress-only"),
    ),
    FixtureCase(
        "edge/limits/separator-depth-overflow.aeon (raised limit)",
        "stress-tests/edge/limits/separator-depth-overflow.aeon",
        0,
        None,
        ("--json", "--max-clarifier-values", "2"),
        fixture_class="parse",
        facets=("positive", "resource-limit", "stress-only"),
    ),
    FixtureCase(
        "edge/limits/generic-depth-overflow.aeon",
        "stress-tests/edge/limits/generic-depth-overflow.aeon",
        1,
        "GENERIC_DEPTH_EXCEEDED",
        ("--json",),
        fixture_class="parse",
        facets=("negative", "resource-limit", "stress-only"),
    ),
    FixtureCase(
        "edge/limits/generic-depth-overflow.aeon (raised limit)",
        "stress-tests/edge/limits/generic-depth-overflow.aeon",
        0,
        None,
        ("--json", "--max-generic-depth", "3", "--max-nesting-depth", "3"),
        fixture_class="parse",
        facets=("positive", "resource-limit", "stress-only"),
    ),
    FixtureCase(
        "edge/limits/attribute-depth-floor-8.aeon (floor fail at 7)",
        "stress-tests/edge/limits/attribute-depth-floor-8.aeon",
        1,
        "ATTRIBUTE_DEPTH_EXCEEDED",
        ("--json", "--max-attribute-depth", "7"),
        fixture_class="parse",
        facets=("negative", "resource-limit", "conformance-floor"),
    ),
    FixtureCase(
        "edge/limits/attribute-depth-floor-8.aeon (floor pass at 8)",
        "stress-tests/edge/limits/attribute-depth-floor-8.aeon",
        0,
        None,
        ("--json", "--max-attribute-depth", "8"),
        fixture_class="parse",
        facets=("positive", "resource-limit", "conformance-floor"),
    ),
    FixtureCase(
        "edge/limits/attribute-depth-floor-8.aeon (zero lock)",
        "stress-tests/edge/limits/attribute-depth-floor-8.aeon",
        1,
        "ATTRIBUTE_DEPTH_EXCEEDED",
        ("--json", "--max-attribute-depth", "0"),
        fixture_class="parse",
        facets=("negative", "resource-limit", "zero-lock"),
    ),
    FixtureCase(
        "edge/limits/separator-depth-floor-8.aeon (floor fail at 7)",
        "stress-tests/edge/limits/separator-depth-floor-8.aeon",
        1,
        "CLARIFIER_VALUES_EXCEEDED",
        ("--json", "--max-clarifier-values", "7"),
        fixture_class="parse",
        facets=("negative", "resource-limit", "conformance-floor"),
    ),
    FixtureCase(
        "edge/limits/separator-depth-floor-8.aeon (floor pass at 8)",
        "stress-tests/edge/limits/separator-depth-floor-8.aeon",
        0,
        None,
        ("--json", "--max-clarifier-values", "8"),
        fixture_class="parse",
        facets=("positive", "resource-limit", "conformance-floor"),
    ),
    FixtureCase(
        "edge/limits/separator-depth-floor-8.aeon (zero lock)",
        "stress-tests/edge/limits/separator-depth-floor-8.aeon",
        1,
        "CLARIFIER_VALUES_EXCEEDED",
        ("--json", "--max-clarifier-values", "0"),
        fixture_class="parse",
        facets=("negative", "resource-limit", "zero-lock"),
    ),
    FixtureCase(
        "edge/limits/generic-depth-floor-8.aeon (floor fail at 7)",
        "stress-tests/edge/limits/generic-depth-floor-8.aeon",
        1,
        "GENERIC_DEPTH_EXCEEDED",
        ("--json", "--max-generic-depth", "7"),
        fixture_class="parse",
        facets=("negative", "resource-limit", "conformance-floor"),
    ),
    FixtureCase(
        "edge/limits/generic-depth-floor-8.aeon (floor pass at 8)",
        "stress-tests/edge/limits/generic-depth-floor-8.aeon",
        0,
        None,
        ("--json", "--max-generic-depth", "8", "--max-nesting-depth", "8"),
        fixture_class="parse",
        facets=("positive", "resource-limit", "conformance-floor"),
    ),
    FixtureCase(
        "edge/limits/generic-depth-floor-8.aeon (zero lock)",
        "stress-tests/edge/limits/generic-depth-floor-8.aeon",
        1,
        "GENERIC_DEPTH_EXCEEDED",
        ("--json", "--max-generic-depth", "0", "--max-nesting-depth", "8"),
        fixture_class="parse",
        facets=("negative", "resource-limit", "zero-lock"),
    ),
    FixtureCase(
        "edge/limits/nesting-depth-floor-64.aeon (floor fail at 63)",
        "stress-tests/edge/limits/nesting-depth-floor-64.aeon",
        1,
        "NESTING_DEPTH_EXCEEDED",
        ("--json", "--max-nesting-depth", "63"),
        fixture_class="parse",
        facets=("negative", "resource-limit", "conformance-floor"),
    ),
    FixtureCase(
        "edge/limits/nesting-depth-floor-64.aeon (floor pass at 64)",
        "stress-tests/edge/limits/nesting-depth-floor-64.aeon",
        0,
        None,
        ("--json", "--max-nesting-depth", "64"),
        fixture_class="parse",
        facets=("positive", "resource-limit", "conformance-floor"),
    ),
    FixtureCase(
        "edge/limits/nesting-depth-floor-64.aeon (zero lock)",
        "stress-tests/edge/limits/nesting-depth-floor-64.aeon",
        1,
        "NESTING_DEPTH_EXCEEDED",
        ("--json", "--max-nesting-depth", "0"),
        fixture_class="parse",
        facets=("negative", "resource-limit", "zero-lock"),
    ),
    FixtureCase(
        "edge/finalize/transitive-clone-chain.aeon (reference depth exceeded)",
        "stress-tests/edge/finalize/transitive-clone-chain.aeon",
        1,
        "FINALIZE_REFERENCE_DEPTH_EXCEEDED",
        ("--json", "--max-reference-depth", "1"),
        fixture_class="finalize",
        facets=("negative", "resource-limit", "runtime-budget", "stress-only"),
    ),
    FixtureCase(
        "edge/finalize/transitive-clone-chain.aeon (reference depth raised)",
        "stress-tests/edge/finalize/transitive-clone-chain.aeon",
        0,
        '"copy2": {',
        ("--json", "--max-reference-depth", "2"),
        fixture_class="finalize",
        facets=("positive", "resource-limit", "runtime-budget", "stress-only"),
    ),
    FixtureCase(
        "edge/finalize/transitive-clone-chain.aeon (reference depth zero lock)",
        "stress-tests/edge/finalize/transitive-clone-chain.aeon",
        1,
        "FINALIZE_REFERENCE_DEPTH_EXCEEDED",
        ("--json", "--max-reference-depth", "0"),
        fixture_class="finalize",
        facets=("negative", "resource-limit", "runtime-budget", "zero-lock"),
    ),
    FixtureCase(
        "edge/finalize/repeated-clone-fanout.aeon (materialized weight exceeded)",
        "stress-tests/edge/finalize/repeated-clone-fanout.aeon",
        1,
        "FINALIZE_REFERENCE_BUDGET_EXCEEDED",
        ("--json", "--max-materialized-weight", "4"),
        fixture_class="finalize",
        facets=("negative", "resource-limit", "runtime-budget", "stress-only"),
    ),
    FixtureCase(
        "edge/finalize/repeated-clone-fanout.aeon (materialized weight raised)",
        "stress-tests/edge/finalize/repeated-clone-fanout.aeon",
        0,
        '"copy2": {',
        ("--json", "--max-materialized-weight", "9"),
        fixture_class="finalize",
        facets=("positive", "resource-limit", "runtime-budget", "stress-only"),
    ),
    FixtureCase(
        "edge/finalize/repeated-clone-fanout.aeon (materialized weight zero lock)",
        "stress-tests/edge/finalize/repeated-clone-fanout.aeon",
        1,
        "FINALIZE_REFERENCE_BUDGET_EXCEEDED",
        ("--json", "--max-materialized-weight", "0"),
        fixture_class="finalize",
        facets=("negative", "resource-limit", "runtime-budget", "zero-lock"),
    ),
    FixtureCase("edge/escaped-decoded-identity-duplicate.aeon", "stress-tests/edge/escaped-decoded-identity-duplicate.aeon", 1, "DUPLICATE_KEY", ("--json",), fixture_class="parse", facets=("negative", "diagnostic", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/inline-array-separator-boundaries.aeon", "stress-tests/edge/inline-array-separator-boundaries.aeon", 1, "INVALID_SEPARATOR_CHAR", ("--json",), fixture_class="parse", facets=("negative", "diagnostic", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/string-literal-newline.aeon", "stress-tests/edge/string-literal-newline.aeon", 1, "UNTERMINATED_STRING", ("--json",), fixture_class="parse", facets=("negative", "diagnostic", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/unicode-braced-incomplete.aeon", "stress-tests/edge/unicode-braced-incomplete.aeon", 1, "INVALID_ESCAPE", ("--json",), fixture_class="parse", facets=("negative", "diagnostic", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/unicode-braced-missing-close.aeon", "stress-tests/edge/unicode-braced-missing-close.aeon", 1, "INVALID_ESCAPE", ("--json",), fixture_class="parse", facets=("negative", "diagnostic", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/unicode-braced-nonhex.aeon", "stress-tests/edge/unicode-braced-nonhex.aeon", 1, "INVALID_ESCAPE", ("--json",), fixture_class="parse", facets=("negative", "diagnostic", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/unicode-invalid-escape.aeon", "stress-tests/edge/unicode-invalid-escape.aeon", 1, "INVALID_ESCAPE", ("--json",), fixture_class="parse", facets=("negative", "diagnostic", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/unicode-out-of-range-escape.aeon", "stress-tests/edge/unicode-out-of-range-escape.aeon", 1, "INVALID_ESCAPE", ("--json",), fixture_class="parse", facets=("negative", "diagnostic", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/unicode-word-joiner-structural.aeon", "stress-tests/edge/unicode-word-joiner-structural.aeon", 1, None, ("--json",), fixture_class="parse", facets=("negative", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/unicode-line-separator-structural.aeon", "stress-tests/edge/unicode-line-separator-structural.aeon", 1, None, ("--json",), fixture_class="parse", facets=("negative", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/trailing-garbage-after-number.aeon", "stress-tests/edge/trailing-garbage-after-number.aeon", 1, "SYNTAX_ERROR", ("--json",), fixture_class="parse", facets=("negative", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/trailing-garbage-after-string.aeon", "stress-tests/edge/trailing-garbage-after-string.aeon", 1, "SYNTAX_ERROR", ("--json",), fixture_class="parse", facets=("negative", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/trailing-garbage-after-node.aeon", "stress-tests/edge/trailing-garbage-after-node.aeon", 1, "SYNTAX_ERROR", ("--json",), fixture_class="parse", facets=("negative", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/trailing-garbage-after-object.aeon", "stress-tests/edge/trailing-garbage-after-object.aeon", 1, "SYNTAX_ERROR", ("--json",), fixture_class="parse", facets=("negative", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/trailing-garbage-after-list.aeon", "stress-tests/edge/trailing-garbage-after-list.aeon", 1, "SYNTAX_ERROR", ("--json",), fixture_class="parse", facets=("negative", "promotion-candidate"), cts_lane="core", cts_ready=True),
    FixtureCase("edge/trailing-garbage-after-reference.aeon", "stress-tests/edge/trailing-garbage-after-reference.aeon", 1, "SYNTAX_ERROR", ("--json",), fixture_class="parse", facets=("negative", "promotion-candidate"), cts_lane="core", cts_ready=True),
)


# Select the three revised cases together. The default suite still exercises
# the original combined fixture against the released reader.
SEPARATOR_CASES = (
    FixtureCase("inline separator lists",
                "stress-tests/header-prose/domain/literals/inline-array-literals-pass.aeon",
                0, extra_args=("--target", "header-prose", "--json"), facets=("positive",)),
    FixtureCase("clarifier count limit", "stress-tests/header-prose/edge/inline-clarifier-limit.aeon",
                1, "CLARIFIER_VALUES_EXCEEDED", ("--target", "header-prose", "--json"),
                facets=("negative", "resource-limit")),
    FixtureCase("unquoted comma after separator", "stress-tests/header-prose/edge/raw-separator-comma.aeon",
                1, "SYNTAX_ERROR", ("--target", "header-prose", "--json"),
                facets=("negative", "diagnostic")),
)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run the shared AEON stress fixture matrix.")
    parser.add_argument("--header-prose-separators", action="store_true",
                        help="Only run the three revised separator fixtures.")
    parser.add_argument("--impl", choices=["typescript", "python", "rust", "all"], default="all")
    parser.add_argument(
        "--exclude-known-red",
        action="store_true",
        help="Skip known-red fixtures from the run.",
    )
    parser.add_argument(
        "--fail-known-red",
        action="store_true",
        help="Treat known-red fixtures as ordinary failures.",
    )
    parser.add_argument(
        "--brief",
        action="store_true",
        help="On failure, print only the fixture name and expectation, not command output.",
    )
    parser.add_argument(
        "--no-color",
        action="store_true",
        help="Disable ANSI color output.",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=None,
        help="Override the per-fixture timeout in seconds.",
    )
    parser.add_argument(
        "--class",
        dest="fixture_class",
        choices=["parse", "aes", "canonical", "finalize", "profile", "diagnostic"],
        help="Only run fixtures in the selected primary class.",
    )
    parser.add_argument(
        "--facet",
        action="append",
        default=[],
        help="Only run fixtures containing this facet. Repeat to require multiple facets.",
    )
    parser.add_argument(
        "--cts-lane",
        help="Only run fixtures tagged for the selected CTS lane.",
    )
    parser.add_argument(
        "--cts-ready",
        action="store_true",
        help="Only run fixtures explicitly marked CTS-ready.",
    )
    return parser.parse_args()


def implementation_command(name: str, fixture_class: str) -> list[str]:
    if name == "typescript":
        base = TS_CMD
    elif name == "python":
        base = PY_CMD
    elif name == "rust":
        base = RUST_CMD
    else:
        raise ValueError(f"unknown implementation: {name}")
    subcommand = "finalize" if fixture_class == "finalize" else "inspect"
    return [*base, subcommand]


def implementation_available(name: str) -> bool:
    command = implementation_command(name, "parse")
    target = Path(command[1]) if name == "typescript" else Path(command[0])
    return target.is_file() and (name == "typescript" or target.stat().st_mode & 0o111 != 0)


def colorize(enabled: bool, text: str, code: str) -> str:
    return f"\033[{code}m{text}\033[0m" if enabled else text


def status_label(enabled: bool, label: str) -> str:
    colors = {
        "PASS": "32",
        "FAIL": "31",
        "SKIP": "33",
        "KNOWN": "36",
    }
    return colorize(enabled, label, colors.get(label, "0"))


def run_case(impl: str, case: FixtureCase, timeout_override: float | None) -> tuple[bool, str, int]:
    fixture = ROOT / case.fixture
    timeout = timeout_override if timeout_override is not None else case.timeout_seconds
    try:
        completed = subprocess.run(
            [*implementation_command(impl, case.fixture_class), str(fixture), *case.extra_args],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as error:
        output = (error.stdout or "") + (error.stderr or "")
        return False, f"TIMEOUT after {timeout:.1f}s\n{output}".rstrip(), 124
    output = (completed.stdout or "") + (completed.stderr or "")
    ok = completed.returncode == case.expect_exit
    if ok and (case in SEPARATOR_CASES or
               ("resource-limit" in case.facets and case.fixture_class == "parse")):
        try:
            errors = json.loads(completed.stdout)["errors"]
            if not isinstance(errors, list):
                return False, output, completed.returncode
            codes = [err["code"] for err in errors]
            # Some depth failures produce secondary recovery diagnostics.
            if case in SEPARATOR_CASES or not case.expect_exit:
                ok = codes == ([case.must_contain] if case.expect_exit else [])
            else:
                ok = codes[:1] == [case.must_contain]
        except (ValueError, KeyError, TypeError):
            ok = False
    elif ok and case.must_contain is not None and case.must_contain not in output:
        ok = False
    return ok, output, completed.returncode


def matches_filters(case: FixtureCase, args: argparse.Namespace) -> bool:
    if args.fixture_class and case.fixture_class != args.fixture_class:
        return False
    if args.cts_lane and case.cts_lane != args.cts_lane:
        return False
    if args.cts_ready and not case.cts_ready:
        return False
    for facet in args.facet:
        if facet not in case.facets:
            return False
    return True


def main() -> int:
    args = parse_args()
    implementations = ["typescript", "python", "rust"] if args.impl == "all" else [args.impl]
    color = not args.no_color and sys.stdout.isatty()
    total = 0
    failed = 0
    skipped = 0
    known = 0

    cases = tuple(
        case
        for case in (SEPARATOR_CASES if args.header_prose_separators else FIXTURES)
        if not (args.exclude_known_red and case.known_red) and matches_filters(case, args)
    )

    for impl in implementations:
        if not implementation_available(impl):
            skipped += len(cases)
            print(f"{status_label(color, 'SKIP')}  [{impl}] implementation binary/build is not available")
            continue

        for case in cases:
            total += 1
            ok, output, code = run_case(impl, case, args.timeout)
            if ok:
                print(
                    f"{status_label(color, 'PASS')}  [{impl}] {case.name} "
                    f"(class={case.fixture_class} exit={code})"
                )
                continue

            if case.known_red and not args.fail_known_red:
                known += 1
                print(
                    f"{status_label(color, 'KNOWN')} [{impl}] {case.name} "
                    f"(class={case.fixture_class} exit={code} expected={case.expect_exit})"
                )
                if case.note:
                    print(f"  note: {case.note}")
                if case.facets:
                    print(f"  facets: {', '.join(case.facets)}")
                if not args.brief:
                    print("  output:")
                    for line in output.strip().splitlines()[:60]:
                        print(f"    {line}")
                continue

            failed += 1
            print(
                f"{status_label(color, 'FAIL')}  [{impl}] {case.name} "
                f"(class={case.fixture_class} exit={code} expected={case.expect_exit})"
            )
            if case.note:
                print(f"  note: {case.note}")
            if case.facets:
                print(f"  facets: {', '.join(case.facets)}")
            if case.cts_lane:
                print(f"  cts lane: {case.cts_lane}")
            if case.must_contain:
                print(f"  expected to contain: {case.must_contain}")
            if not args.brief:
                print("  output:")
                for line in output.strip().splitlines()[:60]:
                    print(f"    {line}")

    print()
    print(
        f"Stress fixture summary: total={total} failed={failed} known={known} "
        f"skipped={skipped} passed={total - failed - known - skipped}"
    )
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
