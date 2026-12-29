"""One cts.protocol.v2 exchange, using the opt-in public Python reader and AES APIs."""
from __future__ import annotations

from copy import deepcopy
import hashlib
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


def carrier(operation, fixture, capability):
    telex = capability == "telex"
    opts = {"version": fixture["version"], "nodes": fixture["nodes"]} if telex else {}

    def read(wire):
        if not telex:
            stream = wire["stream"]
            context = stream["context"]
            native = aeon.import_aes(stream["events"], **context)
            return dict(context=context, events=aeon.export_aes(native, **context))
        parsed = feed_frame(aeon.TelexReader(**opts), wire)
        context = {}
        if parsed.profile_explicit:
            context["profile"] = parsed.profile
        if parsed.projection_explicit:
            context["projection"] = parsed.projection
        return dict(context=context, events=parsed.records)

    def write(stream):
        context = stream["context"]
        if telex:
            text = aeon.encode_telex(stream["events"], **context, **opts)
            return {"bytes_hex": text.encode("utf-8").hex()}
        native = aeon.import_aes(stream["events"], **context)
        return {"stream": dict(context=context, events=aeon.export_aes(native, **context))}

    if operation == "read":
        return {"stream": read(fixture)}
    if operation == "write":
        return write(fixture["stream"])
    if operation != "cycle":
        raise ValueError(f"Unsupported carrier operation: {operation}")
    passes = []
    wire = fixture
    for _ in range(2):
        stream = read(wire)
        wire = write(stream)
        passes.append(dict(stream=stream, wire=wire))
    return {"passes": passes}


def execute(operation, fixture, capability=None):
    capability = (capability or "").partition(".")[0]
    if capability in {"telex", "events"}:
        observed = None
        try:
            if operation == "validate":
                stream = fixture["stream"]
                observed = {"original": stream["events"][0], "emitted": []}
                aeon.validate_events(stream["events"], **stream["context"])
                return observed, [], []
            return carrier(operation, fixture, capability), [], []
        except (aeon.AesError, aeon.TelexSyntaxError) as error:
            return observed, [{"code": error.code}], []
    if operation in {"canonicalize", "reconstruct", "gp", "aes"}:
        try:
            if operation == "aes":
                stream = fixture["stream"]
                data = aeon.aes_integrity_bytes(
                    stream["events"], **stream["context"], scope=fixture["scope"],
                    ordering=fixture["ordering"], provenance=fixture["provenance"], digest=fixture["digest"],
                )
            elif "stream" in fixture:
                stream = fixture["stream"]
                if not isinstance(stream, dict) or not isinstance(stream.get("events"), list):
                    raise aeon.OutputError("aes", "AES_INVALID_EVENT")
                context = stream.get("context")
                if (
                    set(stream) != {"context", "events"} or not isinstance(context, dict)
                    or set(context) - {"profile", "projection"}
                    or any(not isinstance(value, str) for value in context.values())
                    or {"events", "source", "bytes_hex", "utf16_units"} & fixture.keys()
                ):
                    raise aeon.OutputError("aes", "INCOMPLETE_DOCUMENT")
                data = aeon.reconstruct_bytes(
                    stream["events"], gp=operation == "gp", projection=context.get("projection"),
                    profile=context.get("profile", aeon.COMPLETE_AES_PROFILE),
                )
            elif "events" in fixture:
                data = aeon.reconstruct_bytes(fixture["events"], gp=operation == "gp")
            else:
                doc = compile_fixture(fixture, aeon.CompileOptions(
                    target="header-prose", mode=fixture.get("mode", "transport" if operation == "gp" else None),
                    max_value_nesting_depth=fixture.get("max_value_nesting_depth"),
                ))
                data = aeon.gp_covered_bytes(doc) if operation == "gp" else aeon.canonical_bytes(doc)
        except (aeon.OutputError, aeon.AesError) as error:
            diagnostic = error.diagnostic()
            if operation in {"gp", "aes"}:
                return {"inputs_hex": []}, [{"code": diagnostic["code"] if diagnostic["stage"] == "aes" else diagnostic["stage"]}], []
            return None, [diagnostic], []
        if operation in {"gp", "aes"}:
            return {"inputs_hex": [data.hex()], "sha256": hashlib.sha256(data).hexdigest()}, [], []
        return {"canonical_hex": data.hex()}, [], []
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
        datatype_policy=fixture.get("datatype_policy"),
        profile=fixture.get("profile"),
        **{key: value for key, value in fixture.items() if key.startswith("max_")},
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
    result, errors, warnings = execute(request["operation"], request["fixture"], request["capability"])
    identity = {key: request[key] for key in ("protocol", "case_id", "capability")}
    json.dump(dict(identity, ok=not errors, errors=errors, warnings=warnings, result=result), sys.stdout)


if __name__ == "__main__":
    main()
