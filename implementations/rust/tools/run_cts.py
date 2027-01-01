from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import subprocess
import sys

repo_root = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(repo_root / "scripts"))

from repo_paths import get_aeonite_cts_root
from repo_paths import repo_path_env


@dataclass(frozen=True)
class LaneCommand:
    name: str
    command: list[str]
    default: bool = False


def main() -> int:
    rust_root = repo_root / "implementations" / "rust"
    env = repo_path_env()
    sut = rust_root / env.get("CARGO_TARGET_DIR", "target") / "debug" / "aeon-rust"
    cts_root = get_aeonite_cts_root()

    build = subprocess.run(
        ["cargo", "build", "--locked", "-p", "aeon-cli"],
        cwd=rust_root,
        env=env,
    )
    if build.returncode != 0:
        return build.returncode

    def cts_manifest(*parts: str) -> str:
        return str(cts_root.joinpath(*parts))

    lanes = [
        *[
            LaneCommand(
                name=f"node-model-{area}",
                default=True,
                command=[
                    "node",
                    str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                    "--legacy-source",
                    "--sut",
                    str(sut),
                    "--cts",
                    cts_manifest(area, "v1", f"{area}-node-model-revision-cts.v1.snapshot-0.2.json"),
                    "--lane",
                    lane,
                ],
            )
            for area, lane in (("core", "core"), ("aes", "inspect-json"), ("canonical", "canonical"))
        ],
        LaneCommand(
            name="node-model-sansa",
            default=True,
            command=[
                "cargo", "test", "--locked", "--manifest-path", str(rust_root / "Cargo.toml"),
                "-p", "altopelago-aeon", "--features", "sansa", "--test", "tagged_node_cts", "--", "--ignored",
            ],
        ),
        LaneCommand(
            name="core",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("core", "v1", "core-cts.v1.snapshot-0.7.json"),
                "--lane",
                "core",
            ],
        ),
        LaneCommand(
            name="core-released",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("core", "v1", "core-cts.v1.snapshot-0.7.json"),
                "--lane",
                "core",
            ],
            default=False,
        ),
        LaneCommand(
            name="core-legacy",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("core", "v1", "core-cts.v1.json"),
                "--lane",
                "core",
            ],
            default=False,
        ),
        LaneCommand(
            name="core-next",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("core", "v1", "core-cts.v1.next.json"),
                "--lane",
                "core",
            ],
            default=False,
        ),
        LaneCommand(
            name="aes",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("aes", "v1", "aes-cts.v1.snapshot-0.7.json"),
                "--lane",
                "aes",
            ],
        ),
        LaneCommand(
            name="aes-released",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("aes", "v1", "aes-cts.v1.snapshot-0.7.json"),
                "--lane",
                "aes",
            ],
            default=False,
        ),
        LaneCommand(
            name="aes-legacy",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("aes", "v1", "aes-cts.v1.json"),
                "--lane",
                "aes",
            ],
            default=False,
        ),
        LaneCommand(
            name="aes-next",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("aes", "v1", "aes-cts.v1.next.json"),
                "--lane",
                "aes",
            ],
            default=False,
        ),
        LaneCommand(
            name="canonical",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("canonical", "v1", "canonical-cts.v1.snapshot-0.5.json"),
                "--lane",
                "canonical",
            ],
        ),
        LaneCommand(
            name="finalize",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("finalize", "v1", "finalize-json-cts.v1.json"),
                "--lane",
                "finalize-json",
            ],
        ),
        LaneCommand(
            name="finalize-next",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("finalize", "v1", "finalize-json-cts.v1.next.json"),
                "--lane",
                "finalize-json",
            ],
            default=False,
        ),
        LaneCommand(
            name="finalize-limits",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("finalize", "v1", "finalize-limits-cts.v1.next.json"),
                "--lane",
                "finalize-json",
            ],
        ),
        LaneCommand(
            name="inspect",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("inspect", "v1", "inspect-json-cts.v1.json"),
                "--lane",
                "inspect-json",
            ],
        ),
        LaneCommand(
            name="finalize-map",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("finalize-map", "v1", "finalize-map-cts.v1.json"),
                "--lane",
                "finalize-map",
            ],
        ),
        LaneCommand(
            name="finalize-map-next",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("finalize-map", "v1", "finalize-map-cts.v1.next.json"),
                "--lane",
                "finalize-map",
            ],
            default=False,
        ),
        LaneCommand(
            name="sansa",
            command=[
                "node",
                str(repo_root / "scripts" / "cts-source-lane-runner.mjs"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("sansa", "v1", "sansa-aeon-address-literals-cts.v1.json"),
                "--lane",
                "sansa-address",
            ],
        ),
        LaneCommand(
            name="annotations",
            command=[
                "node",
                str(repo_root / "implementations" / "typescript" / "tools" / "annotation-cts-runner" / "dist" / "index.js"),
                "--legacy-source",
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("annotations", "v1", "annotation-stream-cts.v1.next.json"),
            ],
        ),
        LaneCommand(
            name="aeos",
            command=[
                "node",
                str(repo_root / "implementations" / "typescript" / "tools" / "cts-runner" / "dist" / "index.js"),
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("aeos", "v1", "aeos-validator-cts.0.19.next.json"),
            ],
        ),
        LaneCommand(
            name="aeos-next",
            command=[
                "node",
                str(repo_root / "implementations" / "typescript" / "tools" / "cts-runner" / "dist" / "index.js"),
                "--sut",
                str(sut),
                "--cts",
                cts_manifest("aeos", "v1", "aeos-validator-cts.v1.next.json"),
            ],
            default=False,
        ),
    ]

    requested = set(sys.argv[1:])
    if requested:
        unknown = sorted(requested.difference({lane.name for lane in lanes}))
        if unknown:
            print(f"Unknown lane(s): {', '.join(unknown)}", file=sys.stderr)
            print(f"Valid lanes: {' '.join(lane.name for lane in lanes)}", file=sys.stderr)
            return 2
        lanes = [lane for lane in lanes if lane.name in requested]
    else:
        lanes = [lane for lane in lanes if lane.default]

    for lane in lanes:
        print(f"\n== Running {lane.name} CTS ==")
        # Cargo discovers workspace configuration from the working directory,
        # even when the lane supplies an absolute manifest path.
        cwd = rust_root if lane.command[0] == "cargo" else repo_root
        completed = subprocess.run(lane.command, cwd=cwd, env=env)
        if completed.returncode != 0:
            return completed.returncode

    print("\nAll requested CTS lanes passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
