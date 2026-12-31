"""Smoke-test revised CLI defaults on a staged package set, without target flags."""

import argparse
import json
from pathlib import Path
import subprocess
import tempfile

# Source, header presence, canonical bytes as UTF-8 text or required error code.
CASES = {
    'empty': ('', False, ''),
    'payload': ('n=^1', False, 'n = ^1\n'),
    'discovery': ('//! format:aeon\n:version=^1.0\nn=^1', True,
                  ':aeon = {\n  version:kadot = ^1.0\n}\n\nn = ^1\n'),
    'expanded': (':aeon = { mode:symbol = |strict|, version:kadot = ^1.0 }\nname:string = "Example"', True,
                 ':aeon = {\n  mode:symbol = |strict|\n  version:kadot = ^1.0\n}\n\nname:string = "Example"\n'),
    'shorthand': (':mode = |strict|\nname:string = "Example"', True,
                  ':aeon = {\n  mode:symbol = |strict|\n}\n\nname:string = "Example"\n'),
    'extension': (':encoding = "utf-16"\nn = 1', True, ':aeon = {\n  encoding = "utf-16"\n}\n\nn = 1\n'),
    'prose': (':summary = >`  First\n    Second`\n\nexact = `  First\n    Second`', True,
              ':aeon = {\n  summary = >`\n    First\n      Second\n  `\n}\n\nexact = "  First\\n    Second"\n'),
    'no-fallback': ('aeon:header = { mode:string = "strict" }\nname:string = "Example"', False,
                    'aeon:header = {\n  mode:string = "strict"\n}\nname:string = "Example"\n'),
    'invalid-version': (':version=^"1.0"', True, 'INVALID_VERSION'),
    'invalid-claim': (':mode = |strict|\nname = "Missing declaration"', True, 'UNTYPED_VALUE_IN_STRICT_MODE'),
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--typescript', required=True, help='path to the CLI main.js')
    parser.add_argument('--rust', required=True, help='path to aeon-rust')
    parser.add_argument('--python', required=True, help='path to aeon-python')
    args = parser.parse_args()
    commands = {'typescript': ['node', args.typescript], 'rust': [args.rust], 'python': [args.python]}
    failures = []
    with tempfile.TemporaryDirectory() as root:
        for name, (source, present, expected) in CASES.items():
            path = Path(root) / (name + '.aeon')
            path.write_bytes(source.encode())
            invalid = name.startswith('invalid-')
            for runtime, command in commands.items():
                for action in (['inspect', str(path), '--json'], ['fmt', str(path)]):
                    result = subprocess.run(command + action, capture_output=True, timeout=30)
                    ok = result.returncode == int(invalid)
                    if action[0] == 'inspect':
                        try:
                            obj = json.loads(result.stdout)
                            info = obj.get('inspection', obj)
                            ok &= info.get('header_present', info.get('headerPresent')) is present
                            if name in ('expanded', 'shorthand'):
                                ok &= info.get('claim') == 'verified'
                            if invalid:
                                ok &= expected.encode() in result.stdout
                        except (ValueError, AttributeError):
                            ok = False
                    elif invalid:
                        ok &= not result.stdout and expected.encode() in result.stderr
                    else:
                        ok &= result.stdout == expected.encode()
                    if not ok:
                        failures.append(f'{runtime} {action[0]} {name} (exit {result.returncode})')
    print(f'{len(CASES)} documents × {len(commands)} CLIs × 2 commands, {len(failures)} failures')
    for failure in failures:
        print(failure)
    return int(bool(failures))


if __name__ == '__main__':
    raise SystemExit(main())
