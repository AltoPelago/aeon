from __future__ import annotations

import io
import json
import os
from pathlib import Path
import sys

from .aeos import validate_cts_payload
from .aes import inspect_annotations, native_aes, project_aes
from .inspection import ByteReader, compile_bytes
from .annotations import build_annotation_stream, sort_annotation_records
from .canonical import CanonicalizeOptions, canonicalize
from .core import CompileOptions, compile_source
from .finalize import FinalizeOptions, finalize_json, finalize_map, normalize_projection_path
from .limits import aeon_compile_limits, finalization_limits, load_aeonic_limits, telex_limits
from .output import OutputError, canonical_bytes, gp_covered_bytes
from .portable import adapt_python_assignment_events_to_portable_aes, export_telex
from .portable_finalize import PortableFinalizeOptions, finalize_portable_json
from .telex import (
    DEFAULT_TELEX_LIMITS, TelexSyntaxError, encode_telex, parse_canonical_path, parse_telex, validate_telex_records,
)


def _contains_property_address(value: object) -> bool:
    # Inspect compiled data once, without walking the qualifier convenience
    # aliases: JSON has no alias representation and would expand them repeatedly.
    pending = [value]
    visited: set[int] = set()
    while pending:
        current = pending.pop()
        if type(current) not in (dict, list) or id(current) in visited:
            continue
        visited.add(id(current))
        if type(current) is dict:
            if current.get("type") == "SansaAddressLiteral":
                address = current.get("address")
                if type(address) is dict and any(
                    type(selector) is dict and selector.get("type") == "propertyFilter"
                    for selector in address.get("selectors", [])
                ):
                    return True
                continue
            pending.extend(current.values())
        else:
            pending.extend(current)
    return False


def source_target(args: list[str]) -> str:
    return flag_value(args, "--target") or "header-prose"


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if "--cts-validate" in args:
        return cts_validate()
    if not args or args[0] in {"help", "--help", "-h"}:
        print_help()
        return 0
    command = args[0]
    if "--target" in args:
        if command not in {"inspect", "fmt", "finalize", "telex"}:
            print("Error: --target is supported by inspect, fmt, finalize and telex", file=sys.stderr)
            return 2
        if args.count("--target") != 1 or flag_value(args, "--target") not in {"legacy", "header-prose"}:
            print("Error: select one --target legacy or header-prose", file=sys.stderr)
            return 2
    if "--gp-covered" in args and (
        command != "fmt" or source_target(args) != "header-prose" or "--write" in args
    ):
        print("Error: --gp-covered requires revised fmt without --write", file=sys.stderr)
        return 2
    if command in {"version", "--version", "-v"}:
        print("aeon-python 0.22.0-rc.2")
        return 0
    if command == "fmt":
        return fmt(args[1:])
    if command == "inspect":
        return inspect(args[1:])
    if command == "finalize":
        return finalize(args[1:])
    if command == "telex":
        return telex(args[1:])
    print(f"Error: Unknown command: {command}", file=sys.stderr)
    return 2


def cts_validate() -> int:
    try:
        payload = sys.stdin.read()
        if not payload.strip():
            print("Error: Empty input", file=sys.stderr)
            return 1
        print(validate_cts_payload(payload))
        return 0
    except json.JSONDecodeError:
        print("Error: Invalid JSON input", file=sys.stderr)
        return 1
    except ValueError as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1


def inspect(args: list[str]) -> int:
    json_output = "--json" in args
    telex_output = "--telex" in args
    include_headers = "--include-headers" in args
    portable_aes = "--portable-aes" in args
    source_provenance = "--source-provenance" in args
    recovery = "--recovery" in args
    annotations_only = "--annotations-only" in args
    include_annotations = "--annotations" in args or annotations_only
    sort_annotations = "--sort-annotations" in args
    datatype_policy = resolve_datatype_policy(args)
    modes = [name for name in ("strict", "transport", "custom") if "--" + name in args]
    if len(modes) > 1:
        print("Error: select at most one external mode", file=sys.stderr)
        return 2
    mode = modes[0] if modes else None
    if datatype_policy is None and "--datatype-policy" in args:
        print(
            "Error: Invalid value for --datatype-policy (expected reserved_only or allow_custom)",
            file=sys.stderr,
        )
        return 2
    max_attribute_depth = numeric_flag_value(args, "--max-attribute-depth")
    max_clarifier_values = numeric_flag_value(args, "--max-clarifier-values")
    max_separator_depth = numeric_flag_value(args, "--max-separator-depth")
    max_generic_depth = numeric_flag_value(args, "--max-generic-depth")
    max_generic_arguments = numeric_flag_value(args, "--max-generic-arguments")
    max_datatype_components = numeric_flag_value(args, "--max-datatype-components")
    max_value_nesting_depth = numeric_flag_value(args, "--max-value-nesting-depth")
    max_nesting_depth = numeric_flag_value(args, "--max-nesting-depth")
    max_input_bytes = numeric_flag_value(args, "--max-input-bytes")
    max_events = numeric_flag_value(args, "--max-events")
    limits_file = flag_value(args, "--limits-file")
    if max_attribute_depth is None and "--max-attribute-depth" in args:
        print("Error: Invalid value for --max-attribute-depth (expected a non-negative integer)", file=sys.stderr)
        return 2
    if max_clarifier_values is None and "--max-clarifier-values" in args:
        print("Error: Invalid value for --max-clarifier-values (expected a non-negative integer)", file=sys.stderr)
        return 2
    if max_separator_depth is None and "--max-separator-depth" in args:
        print("Error: Invalid value for --max-separator-depth (expected a non-negative integer)", file=sys.stderr)
        return 2
    if max_generic_depth is None and "--max-generic-depth" in args:
        print("Error: Invalid value for --max-generic-depth (expected a non-negative integer)", file=sys.stderr)
        return 2
    if max_generic_arguments is None and "--max-generic-arguments" in args:
        print("Error: Invalid value for --max-generic-arguments (expected a non-negative integer)", file=sys.stderr)
        return 2
    if max_datatype_components is None and "--max-datatype-components" in args:
        print("Error: Invalid value for --max-datatype-components (expected a non-negative integer)", file=sys.stderr)
        return 2
    if max_value_nesting_depth is None and "--max-value-nesting-depth" in args:
        print("Error: Invalid value for --max-value-nesting-depth (expected a non-negative integer)", file=sys.stderr)
        return 2
    if max_nesting_depth is None and "--max-nesting-depth" in args:
        print("Error: Invalid value for --max-nesting-depth (expected a non-negative integer)", file=sys.stderr)
        return 2
    if max_input_bytes is None and "--max-input-bytes" in args:
        print("Error: Invalid value for --max-input-bytes (expected a non-negative integer)", file=sys.stderr)
        return 2
    if max_events is None and "--max-events" in args:
        print("Error: Invalid value for --max-events (expected a non-negative integer)", file=sys.stderr)
        return 2
    if limits_file is None and "--limits-file" in args:
        print("Error: --limits-file requires a path", file=sys.stderr)
        return 2
    if telex_output and (json_output or portable_aes or include_annotations):
        print("Error: --telex cannot be combined with JSON or annotation output flags", file=sys.stderr)
        return 2
    if include_headers and not telex_output and not (json_output and portable_aes):
        print("Error: --include-headers requires --telex or --json --portable-aes", file=sys.stderr)
        return 2
    if portable_aes and not json_output:
        print("Error: --portable-aes requires --json", file=sys.stderr)
        return 2
    if source_provenance and not portable_aes and not telex_output:
        print("Error: --source-provenance requires --portable-aes or --telex", file=sys.stderr)
        return 2
    file_arg = first_non_flag(args)
    if file_arg is None:
        print("Error: No file specified", file=sys.stderr)
        return 2
    target = source_target(args)
    if target == "header-prose" and recovery:
        print("Error: header-prose inspection does not support --recovery", file=sys.stderr)
        return 2
    source_bytes = Path(file_arg).read_bytes()
    compile_kwargs: dict[str, object] = {"target": target}
    if limits_file is not None:
        loaded = load_aeonic_limits(Path(limits_file).read_text(encoding="utf-8"))
        if loaded.limits is None:
            for error in loaded.errors:
                print(f"[{error.code}] {error.path}: {error.message}", file=sys.stderr)
            return 2
        try:
            compile_kwargs.update(aeon_compile_limits(loaded.limits))
        except ValueError as error:
            print(f"Error: {error}", file=sys.stderr)
            return 2
    compile_kwargs.update({"recovery": recovery, "datatype_policy": datatype_policy, "mode": mode})
    if max_attribute_depth is not None:
        compile_kwargs["max_attribute_depth"] = max_attribute_depth
    if max_clarifier_values is not None:
        compile_kwargs["max_clarifier_values"] = max_clarifier_values
    elif max_separator_depth is not None:
        compile_kwargs["max_separator_depth"] = max_separator_depth
    if max_generic_depth is not None:
        compile_kwargs["max_generic_depth"] = max_generic_depth
    if max_generic_arguments is not None:
        compile_kwargs["max_generic_arguments"] = max_generic_arguments
    if max_datatype_components is not None:
        compile_kwargs["max_datatype_components"] = max_datatype_components
    if max_value_nesting_depth is not None:
        compile_kwargs["max_value_nesting_depth"] = max_value_nesting_depth
    elif max_nesting_depth is not None:
        compile_kwargs["max_nesting_depth"] = max_nesting_depth
    if max_input_bytes is not None:
        compile_kwargs["max_input_bytes"] = max_input_bytes
    if max_events is not None:
        compile_kwargs["max_events"] = max_events
    if target == "header-prose":
        options = CompileOptions(**compile_kwargs)
        result = compile_bytes(source_bytes, options)
        if telex_output or (json_output and annotations_only and not result.errors):
            for warning in result.warnings:
                print(f"[{warning['code']}] {warning.get('path')}", file=sys.stderr)
        info = result.inspection
        if telex_output:
            if errors := result.conformance_errors():
                for error in errors:
                    print(f"[{error.code}] {error.message}", file=sys.stderr)
                return 1
            rows = project_aes(result, include_headers=include_headers, source_provenance=source_provenance)
            try:
                limits = telex_limits(loaded.limits) if limits_file else {}
                limits.update(result._datatype_limits)
                limits["max_attribute_depth"] = options.max_attribute_depth
                limits["max_value_nesting_depth"] = options.effective_max_value_nesting_depth()
                if options.max_events is not None:
                    limits["max_events"] = options.max_events
                wire = encode_telex(rows, version=2, projection="aeon.document.v1" if include_headers else None,
                                    limits=limits)
            except TelexSyntaxError as error:
                print(f"[{error.code}] {error.detail}", file=sys.stderr)
                return 1
            except ValueError as error:
                print(f"Error: {error}", file=sys.stderr)
                return 2
            sys.stdout.buffer.write(wire.encode("utf-8"))
            return 0
        if json_output:
            annotations = inspect_annotations(result) if include_annotations and not result.errors else []
            if annotations_only and not result.errors:
                print(json.dumps({"annotations": annotations}, indent=2))
                return 0
            payload = {
                "inspection": info.metadata(),
                "errors": [info.diagnostic(error) for error in result.errors],
                "warnings": result.warnings,
                "events": [],
            }
            if not result.errors:
                if portable_aes:
                    payload["events"] = project_aes(
                        result, include_headers=include_headers, source_provenance=source_provenance,
                    )
                    if include_headers:
                        payload["projection"] = "aeon.document.v1"
                else:
                    payload["events"] = native_aes(result, with_spans=True)
                if include_annotations:
                    payload["annotations"] = annotations
            print(json.dumps(payload, indent=2))
        else:
            for error in result.errors:
                print(f"[{error.code}] {error.message}", file=sys.stderr)
            for warning in result.warnings:
                print(f"[{warning['code']}] {warning.get('path')}", file=sys.stderr)
        return 1 if result.errors else 0
    source = source_bytes.decode("utf-8")
    result = compile_source(source, CompileOptions(**compile_kwargs))
    annotation_events = result.internal_events if result.internal_events is not None else result.events
    annotations = build_annotation_stream(source, annotation_events, header_prose=False) if include_annotations else []
    if result.errors and not annotation_events:
        annotations = []
    if sort_annotations:
        annotations = sort_annotation_records(annotations)
    if telex_output and not result.errors:
        sys.stdout.write(export_telex(
            result.events,
            header=result.header,
            include_headers=include_headers,
            source_bytes=source_bytes if source_provenance else None,
        ))
    elif json_output:
        if not portable_aes and not annotations_only and _contains_property_address(result.events):
            print("Error: Detailed JSON export of property addresses is not supported; use --json --portable-aes or --telex", file=sys.stderr)
            return 2
        if annotations_only:
            print(json.dumps({"annotations": annotations}, indent=2))
            return 0
        payload = {
            "events": (
                adapt_python_assignment_events_to_portable_aes(
                    result.events,
                    header=result.header,
                    include_headers=include_headers,
                    header_mapping="revised",
                    source_bytes=source_bytes if source_provenance else None,
                )["events"]
                if portable_aes
                else [
                    {key: value for key, value in event.items() if key != "sourcePlane"}
                    for event in result.events
                ]
            ),
            "errors": [error.to_json() for error in result.errors],
        }
        if include_annotations:
            payload["annotations"] = annotations
        if portable_aes and include_headers:
            payload["projection"] = "aeon.document.v1"
        print(json.dumps(payload, indent=2))
    else:
        for error in result.errors:
            print(error.message)
    return 1 if result.errors else 0


def telex(args: list[str]) -> int:
    version = 2 if flag_value(args, "--target") == "header-prose" else 1
    if "--target" in args:
        index = args.index("--target")
        args = args[:index] + args[index + 2:]
    usage = "Usage: aeon-python telex <decode|canonicalize|materialize> <file> [--target legacy|header-prose] [--scope <payload|header|full>] [--strict|--loose] [--limits-file <path>] [--max-materialized-weight <n>] [--max-reference-depth <n>]"
    if len(args) < 2 or args[0] not in {"decode", "canonicalize", "materialize"} or args[1].startswith("--"):
        print(usage, file=sys.stderr)
        return 2
    action, file_arg = args[0], args[1]
    scope = flag_value(args, "--scope") or "payload"
    if scope not in {"payload", "header", "full"}:
        print("Error: Invalid value for --scope (expected payload, header, or full)", file=sys.stderr)
        return 2
    max_materialized_weight = numeric_flag_value(args, "--max-materialized-weight")
    max_reference_depth = numeric_flag_value(args, "--max-reference-depth")
    for flag, value in (("--max-materialized-weight", max_materialized_weight), ("--max-reference-depth", max_reference_depth)):
        if flag in args and value is None:
            print(f"Error: Invalid value for {flag} (expected a non-negative integer)", file=sys.stderr)
            return 2
    limits_file = flag_value(args, "--limits-file")
    if "--limits-file" in args and limits_file is None:
        print("Error: --limits-file requires a path", file=sys.stderr)
        return 2
    codec_limits: object = None
    finalize_kwargs: dict[str, int] = {}
    if limits_file is not None:
        loaded = load_aeonic_limits(Path(limits_file).read_text(encoding="utf-8"))
        if loaded.limits is None:
            for error in loaded.errors:
                print(f"[{error.code}] {error.path}: {error.message}", file=sys.stderr)
            return 2
        try:
            codec_limits = telex_limits(loaded.limits)
            finalize_kwargs.update(finalization_limits(loaded.limits))
        except ValueError as error:
            print(f"Error: {error}", file=sys.stderr)
            return 2
    if max_materialized_weight is not None:
        finalize_kwargs["max_materialized_weight"] = max_materialized_weight
    if max_reference_depth is not None:
        finalize_kwargs["max_reference_depth"] = max_reference_depth
    try:
        # Universal newline conversion would hide a forbidden bare CR.
        with Path(file_arg).open("r", encoding="utf-8", newline="") as stream:
            source = stream.read()
        parsed = parse_telex(source, codec_limits, version=version)
    except UnicodeDecodeError:
        print("[TELEX_INVALID_UTF8] Telex input must be valid UTF-8", file=sys.stderr)
        return 1
    except TelexSyntaxError as error:
        print(f"[{error.code}] {error.detail}", file=sys.stderr)
        return 1

    def validate() -> dict[str, object]:
        return validate_telex_records(
            parsed.records,
            profile=parsed.profile,
            projection=parsed.projection,
            limits=codec_limits, version=version,
        )

    if action == "canonicalize":
        document = parsed.projection is not None or any("header" in record for record in parsed.records)
        if document and (diagnostics := validate()["diagnostics"]):
            first = diagnostics[0]
            print(f"[{first['code']}] {first['message']}", file=sys.stderr)
            return 1
        try:
            sys.stdout.write(encode_telex(
                parsed.records,
                profile=parsed.profile if parsed.profile_explicit else None,
                projection=parsed.projection,
                limits=codec_limits, version=version,
            ))
        except TelexSyntaxError as error:
            print(f"[{error.code}] {error.detail}", file=sys.stderr)
            return 1
        return 0
    validation = validate()
    if action == "decode":
        print(json.dumps({**parsed.to_dict(), "validation": validation}, indent=2))
        return 0 if validation["valid"] else 1
    finalized = finalize_portable_json(
        parsed.records,
        PortableFinalizeOptions(
            mode="loose" if "--loose" in args else "strict",
            scope=scope,
            profile=parsed.profile,
            projection=parsed.projection,
            limits=codec_limits, version=version,
            **finalize_kwargs,
        ),
    )
    print(json.dumps(finalized, indent=2))
    meta = finalized.get("meta", {})
    errors = meta.get("errors", []) if isinstance(meta, dict) else []
    return 0 if validation["valid"] and not errors else 1


def _write_fmt_advisory(message: str) -> None:
    stderr = sys.stderr
    if stderr is None:
        return
    try:
        try:
            fd = stderr.fileno()
        except (AttributeError, io.UnsupportedOperation):
            stderr.write(message)
        else:
            # A failed buffered write can be retried during interpreter shutdown
            # and turn a successful formatter exit into an I/O failure.
            os.write(fd, message.encode(stderr.encoding or "utf-8", errors="backslashreplace"))
    except (OSError, ValueError):
        pass


def fmt(args: list[str]) -> int:
    write_output = "--write" in args
    max_input_bytes = numeric_flag_value(args, "--max-input-bytes")
    if max_input_bytes is None and "--max-input-bytes" in args:
        print("Error: Invalid value for --max-input-bytes (expected a non-negative integer)", file=sys.stderr)
        return 2
    max_value_nesting_depth = numeric_flag_value(args, "--max-value-nesting-depth")
    options = CanonicalizeOptions(target=source_target(args), warn_newlines="--warn-newlines" in args)
    if max_value_nesting_depth is not None:
        options.max_value_nesting_depth = max_value_nesting_depth
    elif "--max-value-nesting-depth" in args:
        print("Error: Invalid value for --max-value-nesting-depth (expected a non-negative integer)", file=sys.stderr)
        return 2
    file_arg = first_non_flag(args)
    if write_output and file_arg is None:
        print("Error: --write requires a file path", file=sys.stderr)
        return 2
    if source_target(args) == "header-prose":
        gp = "--gp-covered" in args
        raw = Path(file_arg).read_bytes() if file_arg else sys.stdin.buffer.read()
        compiled = compile_bytes(raw, CompileOptions(
            target="header-prose", mode="transport" if gp else None,
            max_value_nesting_depth=max_value_nesting_depth, max_input_bytes=max_input_bytes,
            track_non_lf_strings=options.warn_newlines,
        ))
        for warning in compiled.warnings:
            print(f"[{warning['code']}] {warning.get('path')}", file=sys.stderr)
        if compiled.errors:
            error = compiled.errors[0]
            print(f"[{error.code}] {error.message}", file=sys.stderr)
            return 1
        try:
            data = gp_covered_bytes(compiled) if gp else canonical_bytes(compiled)
        except OutputError as error:
            print(f"[{error.diagnostic()['code']}] {error}", file=sys.stderr)
            return 1
        if span := compiled.non_lf_string_span:
            start, end = span.start, span.end
            _write_fmt_advisory(
                "Warning: String value contains CRLF or bare CR. AEON recommends LF for portable text. "
                f"[CANONICAL_NON_LF_NEWLINE] span={start.line}:{start.column}-{end.line}:{end.column}\n"
            )
        if write_output:
            if raw != data:
                Path(file_arg).write_bytes(data)
        else:
            sys.stdout.buffer.write(data)
        return 0
    source = Path(file_arg).read_text(encoding="utf-8") if file_arg is not None else sys.stdin.read()
    actual_bytes = len(source.encode("utf-8"))
    if max_input_bytes is not None and actual_bytes > max_input_bytes:
        print(
            f"Error: Input size {actual_bytes} bytes exceeds configured limit of {max_input_bytes} bytes",
            file=sys.stderr,
        )
        return 1
    result = canonicalize(source, options)
    if result.errors:
        for error in result.errors:
            print(f"[{error.code}] {error.message}")
        return 1
    for warning in result.warnings:
        start, end = warning.span.start, warning.span.end
        _write_fmt_advisory(
            f"Warning: {warning.message} [{warning.code}] "
            f"span={start.line}:{start.column}-{end.line}:{end.column}\n"
        )
    formatted = ensure_trailing_newline(result.text)
    if write_output:
        Path(file_arg).write_text(formatted, encoding="utf-8")
        return 0
    sys.stdout.write(formatted)
    return 0


def finalize(args: list[str]) -> int:
    recovery = "--recovery" in args
    datatype_policy = resolve_datatype_policy(args)
    target = source_target(args)
    if target == "header-prose" and recovery:
        print("Error: header-prose finalization does not support --recovery", file=sys.stderr)
        return 2
    modes = [name for name in ("strict", "transport", "custom") if "--" + name in args]
    if len(modes) > 1:
        print("Error: select at most one external mode", file=sys.stderr)
        return 2
    mode = modes[0] if modes else None
    if datatype_policy is None and "--datatype-policy" in args:
        print(
            "Error: Invalid value for --datatype-policy (expected reserved_only or allow_custom)",
            file=sys.stderr,
        )
        return 2
    map_output = "--map" in args
    scope = flag_value(args, "--scope") or "payload"
    if scope not in {"payload", "header", "full"}:
        print("Error: Invalid value for --scope (expected payload, header, or full)", file=sys.stderr)
        return 2
    include_paths = flag_values(args, "--include-path")
    projected = "--projected" in args or bool(include_paths)
    if len(include_paths) != args.count("--include-path") or any(
        not path or path.startswith("--") for path in include_paths
    ):
        print("Error: --include-path requires a path", file=sys.stderr)
        return 2
    if target == "header-prose":
        try:
            for path in include_paths:
                parse_canonical_path(normalize_projection_path(path), limits=DEFAULT_TELEX_LIMITS)
        except ValueError:
            print("Error: --include-path requires an absolute canonical path", file=sys.stderr)
            return 2
    elif projected and not include_paths:
        print("Error: --projected requires at least one --include-path <$.path>", file=sys.stderr)
        return 2
    max_input_bytes = numeric_flag_value(args, "--max-input-bytes")
    max_materialized_weight = numeric_flag_value(args, "--max-materialized-weight")
    max_reference_depth = numeric_flag_value(args, "--max-reference-depth")
    limits_file = flag_value(args, "--limits-file")
    if max_input_bytes is None and "--max-input-bytes" in args:
        print("Error: Invalid value for --max-input-bytes (expected a non-negative integer)", file=sys.stderr)
        return 2
    if max_materialized_weight is None and "--max-materialized-weight" in args:
        print("Error: Invalid value for --max-materialized-weight (expected a non-negative integer)", file=sys.stderr)
        return 2
    if max_reference_depth is None and "--max-reference-depth" in args:
        print("Error: Invalid value for --max-reference-depth (expected a non-negative integer)", file=sys.stderr)
        return 2
    if limits_file is None and "--limits-file" in args:
        print("Error: --limits-file requires a path", file=sys.stderr)
        return 2
    file_arg = first_non_flag(args)
    if file_arg is None:
        print("Error: No file specified", file=sys.stderr)
        return 2

    compile_kwargs: dict[str, object] = {
        "target": target,
        "recovery": recovery,
        "datatype_policy": datatype_policy,
        "mode": mode,
    }
    finalize_kwargs: dict[str, int] = {}
    if limits_file is not None:
        loaded = load_aeonic_limits(Path(limits_file).read_text(encoding="utf-8"))
        if loaded.limits is None:
            for error in loaded.errors:
                print(f"[{error.code}] {error.path}: {error.message}", file=sys.stderr)
            return 2
        try:
            compile_kwargs.update(aeon_compile_limits(loaded.limits))
            finalize_kwargs.update(finalization_limits(loaded.limits))
        except ValueError as error:
            print(f"Error: {error}", file=sys.stderr)
            return 2
    if max_input_bytes is not None:
        compile_kwargs["max_input_bytes"] = max_input_bytes
    if max_materialized_weight is not None:
        finalize_kwargs["max_materialized_weight"] = max_materialized_weight
    if max_reference_depth is not None:
        finalize_kwargs["max_reference_depth"] = max_reference_depth

    options = CompileOptions(**compile_kwargs)
    if target == "legacy":
        result = compile_source(Path(file_arg).read_text(encoding="utf-8"), options)
    else:
        reader = ByteReader(options)
        with Path(file_arg).open("rb") as handle:
            for chunk in iter(lambda: handle.read(65536), b""):
                reader.feed(chunk)
        result = reader.finish()
    finalize_options = FinalizeOptions(
        mode="loose" if "--loose" in args else "strict",
        materialization="projected" if projected else "all",
        include_paths=include_paths or None,
        scope=scope,
        **finalize_kwargs,
    )
    finalized = finalize_map(result, finalize_options) if map_output else finalize_json(result, finalize_options)
    if result.inspection and result.warnings:
        finalized.setdefault("meta", {}).setdefault("warnings", []).extend(result.warnings)
    print(json.dumps(finalized, indent=2))

    meta = finalized.get("meta", {})
    finalize_errors = meta.get("errors", []) if isinstance(meta, dict) else []
    return 1 if result.errors or finalize_errors else 0


def flag_value(args: list[str], flag: str) -> str | None:
    if flag not in args:
        return None
    index = args.index(flag)
    if index + 1 >= len(args):
        return None
    return args[index + 1]


def flag_values(args: list[str], flag: str) -> list[str]:
    values: list[str] = []
    index = 0
    while index < len(args):
        if args[index] == flag and index + 1 < len(args):
            values.append(args[index + 1])
            index += 2
            continue
        index += 1
    return values


def resolve_datatype_policy(args: list[str]) -> str | None:
    value = flag_value(args, "--datatype-policy")
    if value is None:
        if "--datatype-policy" in args:
            return None
        return "allow_custom" if "--rich" in args else None
    if value in {"reserved_only", "allow_custom"}:
        return value
    return None


def first_non_flag(args: list[str]) -> str | None:
    skip_next = False
    for index, item in enumerate(args):
        if skip_next:
            skip_next = False
            continue
        if item in {"--target", "--datatype-policy", "--limits-file", "--max-attribute-depth", "--max-clarifier-values", "--max-separator-depth", "--max-generic-depth", "--max-generic-arguments", "--max-datatype-components", "--max-value-nesting-depth", "--max-nesting-depth", "--max-input-bytes", "--max-events", "--max-materialized-weight", "--max-reference-depth", "--scope", "--include-path"}:
            skip_next = True
            continue
        if item.startswith("--"):
            continue
        if index > 0 and args[index - 1] in {"--target", "--datatype-policy", "--limits-file", "--max-attribute-depth", "--max-clarifier-values", "--max-separator-depth", "--max-generic-depth", "--max-generic-arguments", "--max-datatype-components", "--max-value-nesting-depth", "--max-nesting-depth", "--max-input-bytes", "--max-events", "--max-materialized-weight", "--max-reference-depth", "--scope", "--include-path"}:
            continue
        return item
    return None


def numeric_flag_value(args: list[str], flag: str) -> int | None:
    value = flag_value(args, flag)
    if value is None or not value.isdecimal():
        return None
    try:
        return int(value)
    except ValueError:
        return None


def print_help() -> None:
    print("inspect, fmt and finalize default to header-prose. Use --target legacy for historical replay and recovery.")
    print(
        "Usage: aeon-python fmt [file] [--target legacy|header-prose] [--write|--gp-covered] [--warn-newlines] [--max-input-bytes <n>] [--max-value-nesting-depth <n>] | aeon-python inspect <file> [--target legacy|header-prose] [--strict|--transport|--custom] [--json|--telex] [--portable-aes] [--source-provenance] [--include-headers] [--recovery] [--annotations] [--annotations-only] [--sort-annotations] [--datatype-policy <reserved_only|allow_custom>] [--limits-file <path>] [--max-attribute-depth <n>] [--max-clarifier-values <n>] [--max-generic-depth <n>] [--max-generic-arguments <n>] [--max-datatype-components <n>] [--max-value-nesting-depth <n>] [--max-input-bytes <n>] [--max-events <n>] | aeon-python finalize <file> [--target legacy|header-prose] [--json|--map] [--recovery] [--strict|--transport|--custom] [--loose] [--scope <payload|header|full>] [--projected] [--include-path <$.path>] [--datatype-policy <reserved_only|allow_custom>] [--limits-file <path>] [--max-input-bytes <n>] [--max-materialized-weight <n>] [--max-reference-depth <n>] | aeon-python telex <decode|canonicalize|materialize> <file> [--target legacy|header-prose] [--scope <payload|header|full>] [--strict|--loose] [--limits-file <path>] | aeon-python --cts-validate"
    )


def ensure_trailing_newline(text: str) -> str:
    return text if text.endswith("\n") else f"{text}\n"


if __name__ == "__main__":
    raise SystemExit(main())
