# @altopelago/aeon-annotation-cts-runner

Annotation stream conformance runner for AEON.

## Usage

```bash
aeon-annotation-cts-runner --sut ./path/to/aeon-cli --cts ./path/to/annotation-stream-cts.v1.next.json
```

The default development manifest checks six direct kinds, both forms, native
header paths and the absence of `subtype`, including explicit nulls. Set
`AEONITE_CTS_ROOT` to the paired checkout’s `cts` directory. To reproduce
a historical run, pass `--cts` with `annotation-stream-cts.v1.json` and
use the corresponding older implementation. Report each target separately.

## Options

| Option | Description |
|--------|-------------|
| `--sut <path>` | Path to the AEON CLI executable (`inspect` command is used as SUT surface) |
| `--cts <path>` | Path to annotation CTS JSON file |
| `--strict-spans` | Require exact span equality for tests that include expected spans |

## Exit Codes

| Code | Meaning |
|------|---------|
| 0 | All tests passed |
| 1 | Functional test failures |
| 3 | Runner/config/SUT error |

## Binding semantics

This runner enforces the annotation-stream binding semantics used by the TypeScript reference implementation: when a structured comment's span could attach to multiple targets within a container, the binder prefers the nearest indexed descendant element (for example, `$.a[0]` over `$.a`). CTS fixtures in `cts/annotations/v1/` reflect this deterministic nearest-indexed-descendant policy.

The runner compares the emitted records as supplied. Keep consumer vocabulary checks outside this lane.
