#!/usr/bin/env python3
"""Check the tagged-node contract through an installed Python wheel."""

import argparse
from pathlib import Path
import sysconfig


SOURCE = r'''<entry\ENTRY\@{role="primary"}("payload", <leaf("second")>, <leaf("third")>)>
clone = ~entry[0]
pointer = ~>entry[0]
host@{<glyph>} = 1
'''
LEGACY_TARGET = '<entry("payload")>\nclone = ~entry[0][0]'

EXPECTED_CANONICAL = r'''aeon:header = {
  encoding = "utf-8"
  mode = "transport"
  profile = "core"
  version = "1.0"
}
<entry\ENTRY\@{role = "primary"}(
  "payload",
  <leaf("second")>,
  <leaf("third")>
)>
clone = ~entry[0]
host@{<glyph>} = 1
pointer = ~>entry[0]
'''

EXPECTED_TELEX = """telex.aes=1

path=$.entry
kind=NodeLiteral
tag=entry
identity=ENTRY

path=$.entry.@.role
kind=StringLiteral
value=primary

path=$.entry[0]
kind=StringLiteral
value=payload

path=$.entry[1]
kind=NodeLiteral
tag=leaf

path=$.entry[1][0]
kind=StringLiteral
value=second

path=$.entry[2]
kind=NodeLiteral
tag=leaf

path=$.entry[2][0]
kind=StringLiteral
value=third

path=$.clone
kind=CloneReference
value=$.entry[0]

path=$.pointer
kind=PointerReference
value=$.entry[0]

path=$.host
kind=NumberLiteral
value=1

path=$.host.@.glyph
kind=NodeLiteral
tag=glyph
"""

SELECTIONS = (
    ('$.*&key("entry")', [("$.entry", "NodeLiteral")]),
    ("$.entry[0]", [("$.entry[0]", "StringLiteral")]),
    ("$.entry.@.role", [("$.entry.@.role", "StringLiteral")]),
    ('$.entry.*&tag("leaf")', [("$.entry[1]", "NodeLiteral"), ("$.entry[2]", "NodeLiteral")]),
    ('$.entry.*&tag("leaf").*', [("$.entry[1][0]", "StringLiteral"), ("$.entry[2][0]", "StringLiteral")]),
    ('$.entry.*&tag("entry")', []),
    ('$.entry.*&key("leaf")', []),
    ("$.host.@.glyph", [("$.host.@.glyph", "NodeLiteral")]),
)
RETIRED_SELECTOR = '$.*&headTag("entry")'


def require_installed(module):
    origin = Path(module.__file__).resolve()
    roots = {Path(sysconfig.get_path(kind)).resolve() for kind in ("purelib", "platlib")}
    assert any(origin.is_relative_to(root) for root in roots), origin


def check_telex(wire, source):
    if source == SOURCE:
        assert wire == EXPECTED_TELEX, wire
    else:
        # Canonical source can reorder named bindings. The paths encode slots.
        assert wire.endswith("\n"), wire
        header, *records = wire.removesuffix("\n").split("\n\n")
        expected_header, *expected_records = EXPECTED_TELEX.removesuffix("\n").split("\n\n")
        assert header == expected_header and sorted(records) == sorted(expected_records), wire


def verify_pure():
    import aeon
    from aeon.canonical import CanonicalizeOptions, canonicalize
    from aeon.core import CompileOptions, compile_source
    from aeon.portable import adapt_python_assignment_events_to_portable_aes
    from aeon.sansa import resolve_address
    from aeon.sansa_document import namespace_from_portable_records
    from aeon.telex import encode_telex, parse_telex, validate_telex

    require_installed(aeon)
    # This frozen node-model gate compares historical canonical and Telex 1 bytes.
    options = CompileOptions(target="legacy")
    formatting = CanonicalizeOptions(target="legacy")
    rejected = compile_source(LEGACY_TARGET, options)
    assert [error.code for error in rejected.errors] == ["MISSING_REFERENCE_TARGET"], rejected.errors

    canonical = canonicalize(SOURCE, formatting)
    assert not canonical.errors, canonical.errors
    assert canonical.text == EXPECTED_CANONICAL, canonical.text
    assert canonicalize(canonical.text, formatting) == canonical

    for source in (SOURCE, canonical.text):
        compiled = compile_source(source, options)
        assert not compiled.errors, compiled.errors
        portable = adapt_python_assignment_events_to_portable_aes(compiled.events)
        wire = encode_telex(portable["events"])
        check_telex(wire, source)
        parsed = parse_telex(wire)
        validation = validate_telex(parsed)
        assert validation["valid"], validation
        namespace = namespace_from_portable_records(parsed.records)
        for address, expected in SELECTIONS:
            selected = resolve_address(address, namespace)
            assert selected["ok"], (address, selected)
            actual = [(item["path"], item["info"]["type"]) for item in selected["bindings"]]
            assert actual == expected, (address, actual)
        retired = resolve_address(RETIRED_SELECTOR, namespace)
        assert not retired["ok"] and not retired["bindings"], retired


def verify_native():
    import altopelago.aeon as aeon
    from altopelago.aeon import _native, pytonic

    require_installed(aeon)
    require_installed(_native)
    # This frozen gate checks historical canonical source and Telex 1 bytes.
    rejected = aeon.compile(LEGACY_TARGET, target="legacy")
    assert [error.code for error in rejected.errors] == ["MISSING_REFERENCE_TARGET"], rejected.errors

    canonical = aeon.canonicalize(SOURCE, target="legacy")
    assert canonical == EXPECTED_CANONICAL, canonical
    assert aeon.canonicalize(canonical, target="legacy") == canonical
    for source in (SOURCE, canonical):
        wire = aeon.compile_to_telex(source, target="legacy")
        check_telex(wire.decode("utf-8"), source)
        decoded = aeon.load_telex_text(wire, mode="loose", target="legacy").require_ok().document
        assert decoded["clone"] == "payload" and decoded["pointer"] == "~>entry[0]", decoded
        assert decoded["entry"] == {
            "$node": "entry",
            "@": {"role": "primary"},
            "$children": [
                "payload",
                {"$node": "leaf", "$children": ["second"]},
                {"$node": "leaf", "$children": ["third"]},
            ],
        }, decoded
        assert decoded["@"]["host"]["glyph"] == {"$node": "glyph", "$children": []}, decoded
        document = pytonic.loads(source)
        for address, expected in SELECTIONS:
            selected = document.query(f"from {address}\nselect .")
            assert selected.ok, (address, selected.errors)
            actual = [(row.candidate.address, row.candidate.value.kind) for row in selected.results]
            assert actual == expected, (address, actual)
        retired = document.query(f"from {RETIRED_SELECTOR}\nselect .")
        assert not retired.ok and not retired.results, retired.errors


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("backend", choices=("pure", "native"))
    backend = parser.parse_args().backend
    if backend == "pure":
        verify_pure()
    else:
        verify_native()
    print(f"{backend} installed wheel passed the tagged-node contract")
