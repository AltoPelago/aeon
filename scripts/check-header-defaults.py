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



def check_boundaries(root, commands):
    """Exercise policy precedence and presentation separately from the 60 source checks."""
    policy = (Path(__file__).resolve().parents[1] / 'test-fixtures' /
              'altopelago.aeonic-limits.v1.aeon').read_text(encoding='utf-8')
    limits = root / 'limits.aeon'
    source = root / 'input.aeon'
    failures = []
    for runtime, command in commands.items():
        def check(label, text, action, *flags, code=0, diagnostic=b'', stdout=None):
            source.write_bytes(text.encode())
            result = subprocess.run([*command, action, str(source), *flags], timeout=30, capture_output=True)
            if (result.returncode != code or diagnostic not in result.stderr
                    or (stdout is not None and result.stdout != stdout)
                    or ('--telex' in flags and not code and not result.stdout.startswith(b'telex.aes=2\n'))):
                failures.append(f'{runtime} {label} (exit {result.returncode})')
            return result.stdout

        limits.write_text(policy.replace('max_line_bytes = 1048576', 'max_line_bytes = 80'))
        flags = ('--telex', '--limits-file', str(limits))
        check('wire at limit', 'aeon:p="' + 'x' * 74 + '"', 'inspect', *flags)
        check('wire above limit', 'aeon:p="' + 'x' * 75 + '"', 'inspect', *flags,
              code=1, diagnostic=b'TELEX_LIMIT_EXCEEDED', stdout=b'')
        limits.write_text(policy.replace('max_events = 100000', 'max_events = 0')
                          .replace('max_generic_depth = 2', 'max_generic_depth = 0'))
        check('event override', 'x=1', 'inspect', *flags, '--max-events', '1')
        check('generic override', 'x:list<number>=[1]', 'inspect', *flags,
              '--max-events', '2', '--max-generic-depth', '1')
        check('attribute override', 'x@{a@{b=1}=1}=1', 'inspect', '--telex', '--max-attribute-depth', '2')
        check('clarifier span', r'foo:label["\r"] = "foo\r"', 'fmt', '--warn-newlines',
              diagnostic=b'span=1:11-1:15')
        check('generic span', r'field:list<sep["a\rb"]> = [^a.b]', 'fmt', '--warn-newlines',
              diagnostic=b'span=1:16-1:22')
        for action in [('inspect', '--telex'), ('inspect', '--json', '--annotations-only'), ('fmt',), ('check',)]:
            if runtime == 'python' and action == ('check',):
                continue
            check('version ' + ' '.join(action), ':version=^3.0\nx=1', *action, diagnostic=b'UNSUPPORTED_VERSION')
        if runtime == 'typescript':
            markdown = check('schemas', r':schemas={authoring="ok\n## Errors\n- spoof"}', 'inspect')
            if b'\n## Errors' in markdown or b'\\n## Errors' not in markdown:
                failures.append('typescript schema escaped lines')
            for text, opts in [(r':schemas={"ok\n## Errors\n- spoof"="v"}', []),
                               (r'aeon:version="ok\n## Errors\n- spoof"', ['--target', 'legacy'])]:
                if b'\n## Errors' in check('markdown', text, 'inspect', *opts):
                    failures.append('typescript markdown heading')
            depth = 12
            detail = check('qualifiers', 'aeon:p=$&key("x"):' + 'a<' * depth + 'b' + '>' * depth,
                           'inspect', '--json', '--max-events', '1')
            if detail.count(b'QualifierTerm') != depth + 1:
                failures.append('typescript repeated qualifier terms')
            # Some Node versions support this depth. Others must fail cleanly.
            source.write_text('aeon:p=$&key("x"):' + 'a<' * 2048 + 'b' + '>' * 2048)
            deep = subprocess.run([*command, 'inspect', str(source), '--json', '--max-events', '1'],
                                  timeout=30, capture_output=True)
            if not ((deep.returncode == 0 and deep.stdout.count(b'QualifierTerm') == 2049)
                    or (deep.returncode == 1 and not deep.stdout and b'--portable-aes' in deep.stderr
                        and b'RangeError' not in deep.stderr)):
                failures.append('typescript deep qualifier diagnostic')
            detail = check('containers', 'a=' + '{k=' * 32 + '1' + '}' * 32, 'inspect', '--json')
            if len(detail) > 500_000 or len(json.loads(detail)['events']) != 33:
                failures.append('typescript nested inspection size')
    return failures


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--typescript', required=True, help='path to the CLI main.js')
    parser.add_argument('--rust', required=True, help='path to aeon-rust')
    parser.add_argument('--python', required=True, help='path to aeon-python')
    parser.add_argument('--boundaries', action='store_true', help='also exercise output and policy boundaries')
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
                            errors = obj.get('errors')
                            ok &= isinstance(errors, list) and [e.get('code') for e in errors] == ([expected] if invalid else [])
                        except (ValueError, AttributeError):
                            ok = False
                    elif invalid:
                        ok &= not result.stdout
                        if runtime == 'typescript':
                            try:
                                ok &= json.loads(result.stderr).get('code') == expected
                            except (ValueError, AttributeError):
                                ok = False
                        else:
                            ok &= f'[{expected}]'.encode() in result.stderr
                    else:
                        ok &= result.stdout == expected.encode()
                    if not ok:
                        failures.append(f'{runtime} {action[0]} {name} (exit {result.returncode})')
    print(f'{len(CASES)} documents × {len(commands)} CLIs × 2 commands, {len(failures)} failures')
    if args.boundaries:
        with tempfile.TemporaryDirectory() as root:
            issues = check_boundaries(Path(root), commands)
        print(f'Output and policy boundaries, {len(issues)} failures')
        failures.extend(issues)
    for failure in failures:
        print(failure)
    return int(bool(failures))


if __name__ == '__main__':
    raise SystemExit(main())
