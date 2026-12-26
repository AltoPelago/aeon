"""Exercise the opt-in readers against the C2 prose oracle beyond the fixed CTS.

Run from the repository root with the same sibling pins as the v2 source lanes.
This is an additional stress check. It never changes manifests or release claims.
"""

from __future__ import annotations

import argparse
import itertools
import os
import sys

from repo_paths import get_aeonite_cts_root, get_aeonite_specs_root, get_repo_root


def inputs():
    # Same exhaustive alphabet and bound as the decoded-scalar model.
    for size in range(7):
        for chars in itertools.product(" \t\r\nx\u00a0", repeat=size):
            yield "".join(chars)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sut", nargs=argparse.REMAINDER, required=True, help="adapter and args (last)")
    args = parser.parse_args()
    if not args.sut:
        parser.error("missing adapter command")

    # Reuse the pinned CTS's independent authoring model and exact comparator.
    # No runtime output is used as an expectation, including for validation.
    cts = get_aeonite_cts_root().resolve().parent
    sys.path[:0] = [str(cts / "runners"), str(cts / "scripts/header_prose")]
    import run_header_prose as runner
    from prose import escape, normalize

    runner.verify_sources(cts, get_aeonite_specs_root())
    meta, _ = runner.load_target("aes")
    batch_size = 512
    count = 0

    def check(label, operation, fixture, records):
        test = {"id": label, "operation": operation, "input": fixture}
        request = runner.request(meta, test)
        response = runner.invoke(request, args.sut, get_repo_root(), os.environ)
        expected = dict(ok=True, errors=[], warnings=[], result=dict(events=records))
        difference = runner.compare(request, expected, response)
        if difference:
            raise SystemExit(f"{label}: {difference[:500]}")

    # Split even the BOM, CRLF, multibyte scalars and escapes. The byte reader
    # must preserve ordinary backticks and normalise only the prose binding.
    document = "\ufeff:msg=>`\r\n  🌊\\r\\n  café  \r\n`\r\nmsg=`  🌊  `"
    raw = document.encode("utf-8")
    check("bytewise", "project-document",
          dict(bytes_hex=raw.hex(), chunk_ends=list(range(1, len(raw)))),
          [dict(header="$.msg", kind="ProseLiteral", value="🌊\ncafé  "),
           dict(path="$.msg", kind="StringLiteral", value="  🌊  ")])

    # A compact separator after a version must end its literal. The expanded
    # namespace consumes no event or type, even with an indexed child.
    source = ':aeon={version=^1.0,n=[:n=3]}\nx@{p=>`  text`}=3'
    check("compact", "project-document", dict(source=source), [
        dict(header="$.version", kind="SeparatorLiteral", value="1.0"),
        dict(header="$.n", kind="ListNode"),
        dict(header="$.n[0]", kind="NumberLiteral", value="3", datatype="n",
             generics=[], clarifiers=[]),
        dict(path="$.x", kind="NumberLiteral", value="3"),
        dict(path="$.x.@.p", kind="ProseLiteral", value="text"),
    ])

    cases = inputs()
    while batch := list(itertools.islice(cases, batch_size)):
        fields, records = [], []
        for index, text in enumerate(batch):
            key = f"p{index}"
            typed = index % 2 == 0
            fields.append(f"{key}{':prose' if typed else ''}=>`{escape(text)}`")
            address = "header" if index < 2 else "path"
            record = {address: f"$.{key}", "kind": "ProseLiteral", "value": normalize(text)}
            if typed:
                record.update(datatype="prose", generics=[], clarifiers=[])
            records.append(record)

        if (count // batch_size) % 2:
            header = ":aeon = {\n" + "\n".join(fields[:2]) + "\n}"
        else:
            header = "\n".join(":" + field for field in fields[:2])
        source = "\n".join([header, *fields[2:]])
        check(f"project-{count}", "project-document", dict(source=source), records)
        check(f"validate-{count}", "validate-aes", dict(events=records), records)
        count += len(batch)
    print(f"Matched bytewise input and {count} generated prose values in projection and validation.")


if __name__ == "__main__":
    main()
