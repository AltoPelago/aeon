"""One cts.protocol.v2 exchange, using the opt-in public Python reader and AES APIs."""
from __future__ import annotations

from copy import deepcopy
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import aeon


def feed_frame(reader, fixture):
    raw = bytes.fromhex(fixture["bytes_hex"])
    start = 0
    for end in fixture.get("chunk_ends", []):
        reader.feed(raw[start:end])
        start = end
    reader.feed(raw[start:])
    return reader.finish()


def compile_fixture(fixture, options):
    if "source" in fixture:
        return aeon.compile_source(fixture["source"], options)
    if "utf16_units" in fixture:
        return aeon.compile_utf16(fixture["utf16_units"], options)
    if "chunk_ends" in fixture:
        return feed_frame(aeon.ByteReader(options), fixture)
    return aeon.compile_bytes(bytes.fromhex(fixture["bytes_hex"]), options)


def inspection(compiled):
    return dict(
        parse_ok=not compiled.errors, **compiled.inspection.metadata(),
        bindings=[] if compiled.errors else [
            row for row in aeon.native_aes(compiled, with_spans=True) if "value" in row
        ],
    )


def execute(operation, fixture):
    if operation == "construct-prose":
        return {"events": [aeon.construct_prose(fixture["text"], path="$.p")]}, [], []
    if operation in {"convert-prose", "validate-aes", "validate-partial"}:
        records = fixture["events"]
        before = deepcopy(records)
        try:
            if operation == "convert-prose":
                return {"events": [aeon.convert_prose(records[0])]}, [], []
            aeon.validate_aes(records, partial=operation == "validate-partial")
            return {"events": records}, [], []
        except aeon.AesError as error:
            return None, [error.diagnostic()], []
        finally:
            if before != records:
                raise RuntimeError("AES input mutated")

    options = aeon.CompileOptions(
        target="header-prose", mode=fixture.get("mode"),
        max_value_nesting_depth=fixture.get("max_value_nesting_depth"),
    )
    if operation == "inspect-frames":
        reader = aeon.ByteReader(options)
        frames = [feed_frame(reader, frame) for frame in fixture["frames"]]
        return {"frames": [inspection(frame) for frame in frames]}, [], []

    compiled = compile_fixture(fixture, options)
    info = compiled.inspection
    errors = compiled.conformance_errors() if operation == "aeos-gate" else compiled.errors
    if operation == "inspect":
        result = inspection(compiled)
    elif errors:
        result = None
    elif operation in {"validate-core", "aeos-gate"}:
        result = {"valid": True}
    elif operation == "source-spans":
        result = {
            "wrapper_span": info.byte_span(info.wrapper_span) if info.wrapper_span else None,
            "bindings": [
                {key: binding[key] for key in ("path", "binding_span", "literal_span")}
                for binding in aeon.native_aes(compiled, with_spans=True)
            ],
        }
    elif operation == "annotations":
        result = {"annotations": [
            {key: annotation[key] for key in ("kind", "form", "raw", "span", "target")}
            for annotation in aeon.inspect_annotations(compiled)
        ]}
    elif operation in {"project-document", "project-body"}:
        result = {"events": aeon.project_aes(compiled, include_headers=operation == "project-document")}
    else:
        raise ValueError(f"Unsupported operation: {operation}")
    warnings = compiled.warnings if operation == "inspect" else []
    return result, [info.diagnostic(error) for error in errors[:1]], warnings


def main():
    request = json.load(sys.stdin)
    if request["protocol"] != "cts.protocol.v2":
        raise ValueError("Unsupported protocol")
    result, errors, warnings = execute(request["operation"], request["fixture"])
    identity = {key: request[key] for key in ("protocol", "case_id", "capability")}
    json.dump(dict(identity, ok=not errors, errors=errors, warnings=warnings, result=result), sys.stdout)


if __name__ == "__main__":
    main()
