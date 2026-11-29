"""Read a revised-node CTS suite from the frozen authority."""

from hashlib import sha256
import json
from pathlib import Path


_SPECIFICATION = "7fd63f608aaa5925af21a49e5285ddc29f6910e6"
# Digests from aeonite-cts 62f077d40f4658b1870e2bec3b1bdc078d9bc829.
_TARGETS = {
    "sansa-node-model-revision": (
        "snapshots/0.2/node-model-revision.json",
        "58508516fdddd4d83c74933b16e1c7661b30260244c1f28398c47ee0bc786231",
        5,
    ),
    "aes-events-tagged-node-carrier": (
        "snapshots/0.2/tagged-node-carriers.json",
        "b8082ef7857bb71a20b31b59f73c606ce8ff80b3f717968edb444bc85929d928",
        9,
    ),
    "telex-tagged-node-carrier": (
        "snapshots/0.2/tagged-node-carriers.json",
        "2017c6c54ffffdd8d4cf8535e76519b0e43063b27de830e3c1b76aafaae51cdd",
        3,
    ),
}


def read_frozen_suite(manifest_path: Path, stem: str, *, manifest: dict | None = None) -> dict:
    suite_file, digest, count = _TARGETS[stem]
    if manifest is None:
        manifest = json.loads(manifest_path.read_bytes())
    meta = manifest["meta"]
    if (
        manifest_path.name != f"{stem}-cts.v1.snapshot-0.2.json"
        or meta["snapshot_id"] != f"{stem}-cts-v1-snapshot-0.2"
        or meta["specification_revision"] != _SPECIFICATION
        or meta["status"] != "experimental"
        or meta["expected_test_count"] != count
    ):
        raise ValueError(f"{manifest_path}: invalid frozen CTS identity or coverage")
    (suite_ref,) = manifest["suites"]
    if (
        suite_ref["file"] != suite_file
        or suite_ref["content_sha256"] != digest
        or suite_ref.get("exclude_tests", [])
    ):
        raise ValueError(f"{manifest_path}: suite selection differs from frozen CTS authority")
    suite_bytes = (manifest_path.parent / suite_file).read_bytes()
    if sha256(suite_bytes).hexdigest() != digest:
        raise ValueError(f"{suite_file}: suite digest differs from frozen CTS authority")
    suite = json.loads(suite_bytes)
    if suite["id"] != suite_ref["id"] or len(suite["tests"]) != count:
        raise ValueError(f"{suite_file}: invalid frozen CTS suite or case count")
    return suite
