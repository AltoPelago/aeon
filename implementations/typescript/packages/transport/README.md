# @altopelago/aeon-transport

For revised AEON 1.0, see [writing a revised document](../../../../docs/implementations/header-prose-consumers.md#writing-a-revised-document).
The inspection helper reads the revised grammar only.

Transport framing helpers for AEON document units.

This package implements **u32 big-endian length-prefix framing** and
bounded header inspection utilities for streaming workflows.

## Quick Start

```ts
import {
  encodeFrame,
  decodeFrame,
  FrameDecoder,
  inspectHeader,
} from '@altopelago/aeon-transport';

const framed = encodeFrame('a = 1');
const decoded = decodeFrame(framed);
console.log(decoded?.frame);

const decoder = new FrameDecoder({ maxFrameSize: 8 * 1024 * 1024 });
const frames = decoder.push(framed);

const inspection = inspectHeader('//! format:aeon\n:version = ^1.0\na = 1');
console.log(inspection.header);
```

## Common Patterns

### Decode incrementally from a stream

```ts
const decoder = new FrameDecoder({ maxFrameSize: 8 * 1024 * 1024 });
const frames = decoder.push(chunk);
```

### Inspect only the transport header

```ts
const inspection = inspectHeader(sourceText);
console.log(inspection.header.mode);
console.log(inspection.errors);
```

Inspect a complete frame. The default `maxHeaderBytes` budget of 64 KiB
applies to the entire supplied input. Core lexes that input and parses the
initial shorthand or expanded header. Inspection does not validate the
payload, verify the mode claim or activate a processor. Check `errors` first.

- `headerPresent` is false for absence, true even for a header containing
  only unknown extensions, and null on failure.
- `header` projects declared metadata. Omitted mode and encoding stay absent.
  The modes are `transport`, `strict` and `custom`. A literal `encoding` field
  is an extension. Byte input always requires valid UTF-8.
- `formatId` is the exact optional host signal. Match `aeon` for general AEON
  and `aeon.test.v1` for CTS. The unknown ID `aeon.v1` establishes no version.
  A document's own `header.format` string is independent of discovery.

## API

- `encodeFrame(payload, options?)`
- `decodeFrame(buffer, options?)`
- `FrameDecoder`
- `createFrameEncoderStream(options?)`
- `createFrameDecoderStream(options?)`
- `inspectHeader(input, options?)`

## Notes

- Frames are encoded as: 4-byte length prefix (big-endian) + payload bytes.
- Resource limits are enforced to fail closed on oversized frames.
