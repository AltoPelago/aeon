"""Protocol v2 consumer bridge using public AEON and AEOS entry points."""
from hashlib import sha256
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import aeon
from aeon.aeos import validate
from aeon.finalize import finalize_map, finalize_json, FinalizeOptions


def schema(stream, rules):
    try:
        errors = aeon.validate_aeos_stream(stream["events"], dict(rules=rules), **stream["context"])["errors"]
        return errors[0]["code"] if errors else None
    except aeon.AesError as exc:
        return exc.code


def run(lane, operation, f):
    if lane == "value-semantics":
        if operation == "equal":
            for event in (f["left"], f["right"]):
                aeon.validate_aes([event])
            if not all(e["kind"] in ("StringLiteral", "ProseLiteral") for e in f.values()):
                return f, "incompatible"
            return dict(f, equal=f["left"]["value"] == f["right"]["value"]), None
        kind = "ProseLiteral" if f["value"]["category"] == "prose" else "StringLiteral"
        event = dict(path="$.message", kind=kind, value=f["value"]["value"])
        if operation == "assign-prose":
            assigned = aeon.convert_prose(event) if f["construct"] else event
            ok = assigned["kind"] == "ProseLiteral"
            return dict(original=event["value"], assigned=assigned["value"] if ok else None), None if ok else "incompatible"
        if operation != "emit-reparse":
            raise ValueError(operation)
        try:
            source = aeon.reconstruct_bytes([event]).decode("utf-8")
        except (aeon.OutputError, aeon.AesError):
            return None, "invalid-value"
        parsed = aeon.compile_source(source, aeon.CompileOptions(target="header-prose"))
        return dict(event=aeon.project_aes(parsed)[0]), None
    if lane == "aeos":
        if operation == "compose":
            rule = aeon.add_aeos_alternative(dict(path=f["path"], constraints=f["initial"]), f["alternative"])
            return dict(rule=rule, accepted=[not schema(s, [rule]) for s in f["samples"]]), None
        if operation == "schema":
            return dict(events=f["stream"]["events"]), schema(f["stream"], f["rules"])
        if operation != "document":
            raise ValueError(operation)
        if "stream" in f:
            return dict(schema_checked=False), "unavailable"
        if "prior" in f:
            prior = f["prior"]
            aeon.compile_source(prior["source"], aeon.CompileOptions(target="header-prose", mode=prior["mode"]))
        check = aeon.validate_aeos_document(f["source"], {"rules": f["rules"]}, mode=f["mode"])
        if not check["schema_checked"]:
            error = check["diagnostic"]
            return dict(schema_checked=False, path=error["path"]), error["code"]
        errors = check["validation"]["errors"]
        return dict(schema_checked=True), errors[0]["code"] if errors else None
    limits = {k: f[k] for k in ("max_string_codepoints", "max_attribute_depth", "mode") if k in f}
    if lane == "profile":
        # Python has an ID-based GP policy. Do not apply it to an unknown artifact.
        if operation == "admission":
            digest = sha256(f["profile_contract"].encode("utf-8")).hexdigest()
            if digest != "ebe5cc7e30434895fe3ee06627bd3a0e3f98b8c11cd6f9970e546a7ee1eb5717":
                raise ValueError("Unsupported GP profile revision")
        limits["profile"] = "aeon.gp.profile.v1"
    if "datatype_policy" in f:
        limits["datatype_policy"] = f["datatype_policy"]
    doc = aeon.compile_source(f["source"], aeon.CompileOptions(target="header-prose", **limits))
    errors = doc.conformance_errors()
    if errors:
        if lane == "profile" and operation == "admission":
            error = doc.inspection.diagnostic(errors[0])
            return None, {"code": error["code"], "path": error["path"]}
        return None, getattr(errors[0], "counter", doc.inspection.diagnostic(errors[0])["code"])
    if lane in {"inspect", "limits", "profile"}:
        events = aeon.project_aes(doc)
    if lane == "inspect":
        result = dict(events=events, declared_mode=doc.inspection.declared_mode)
        if operation == "modes":
            result["effective_mode"] = doc.inspection.effective_mode
        return result, None
    if lane == "limits":
        return dict(events=events), None
    if lane == "profile":
        if operation == "admission":
            return dict(events=events), None
        return dict(bindings=[dict(path=r["path"], datatype=r.get("datatype"), kind="binding")
                              for r in events if "path" in r]), None
    finalize = {"finalize": finalize_json, "finalize-map": finalize_map}[lane]
    output = finalize(doc.events, FinalizeOptions(**f["options"]))
    value = output["document"]
    if operation == "materialize" and lane == "finalize":
        return dict(document=value), output.get("meta", {})
    if lane == "finalize-map":
        return dict(entries=[dict(path=e["path"]) for e in value["entries"]]), None
    return dict(document=value), None


def exchange(lane, operation, f):
    if lane == "aeos" and operation in ("constraints", "guarantees"):
        # JSON text preserves fractional schema inputs in an integer-only protocol.
        validation = validate(f["aes"], json.loads(f["schema_json"]), f.get("options"))

        def diagnostics(items):
            return [{k: item.get(k) for k in ("path", "code", "span", "phase")} for item in items]

        # Successful constraints do not promise unrequested advisory labels.
        include = operation == "guarantees" or not validation["ok"]
        result = {"guarantees": validation["guarantees"]} if include else {}
        return dict(result=result, ok=validation["ok"],
                    errors=diagnostics(validation["errors"]), warnings=diagnostics(validation["warnings"]))
    result, error = run(lane, operation, f)
    if lane == "finalize" and operation == "materialize" and isinstance(error, dict):
        def issues(name):
            return [dict(code=item["code"], path=item.get("path")) for item in error.get(name, [])]

        return dict(result=result, ok=not error.get("errors"), errors=issues("errors"), warnings=issues("warnings"))
    errors = [error if isinstance(error, dict) else {"code": error}] if error else []
    return dict(result=result, ok=not errors, errors=errors, warnings=[])


if __name__ == "__main__":
    req = json.load(sys.stdin)
    if req["protocol"] != "cts.protocol.v2":
        raise ValueError("Expected cts.protocol.v2")
    result = exchange(req["lane"], req["operation"], req["fixture"])
    json.dump({**{key: req[key] for key in ("protocol", "case_id", "capability")}, **result}, sys.stdout)
