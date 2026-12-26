"""Construction and fixed-point validation of decoded AEON prose."""
from __future__ import annotations


def normalize_prose(text: str) -> str:
    """Normalize decoded Unicode scalars once, independently of source spelling."""
    text.encode("utf-8", errors="strict")
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    first = last = None
    prefix = ""
    for i, line in enumerate(lines):
        content = line.lstrip(" \t")
        if not content:
            lines[i] = ""
            continue
        if first is None:
            first = i
            prefix = line[:len(line) - len(content)]
        elif prefix:
            j = 0
            while j < min(len(prefix), len(line)) and prefix[j] == line[j]:
                j += 1
            prefix = prefix[:j]
        last = i
    if first is None:
        return ""
    return "\n".join(line[len(prefix):] for line in lines[first:last + 1])


def is_valid_prose(text: str) -> bool:
    """Established prose is checked verbatim, without repairing the caller's data."""
    if not isinstance(text, str):
        return False
    try:
        return text == normalize_prose(text)
    except UnicodeEncodeError:
        return False
