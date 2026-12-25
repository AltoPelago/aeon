"""CTS v2 byte probe for the canonical API, without the CLI's layout policy."""

import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from aeon.canonical import canonicalize


def main() -> int:
    request = json.load(sys.stdin.buffer)
    fixture = request["fixture"]
    if (request["protocol"] != "cts.protocol.v2" or request["lane"] != "canonical"
            or request["operation"] != "canonicalize" or request["capability"] != "canonicalize.source"
            or set(fixture) != {"source"} or not isinstance(fixture["source"], str)):
        print("Unsupported request or mode override", file=sys.stderr)
        return 2
    result = canonicalize(fixture["source"])
    if result.errors or result.warnings:
        print("No v2 diagnostic mapping", result.errors, result.warnings, file=sys.stderr)
        return 2
    print(json.dumps({
        "protocol": request["protocol"], "case_id": request["case_id"],
        "capability": request["capability"], "ok": True, "errors": [], "warnings": [],
        "result": {"canonical_hex": result.text.encode("utf-8").hex()},
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
