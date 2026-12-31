import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import {
    encodeFrame,
    decodeFrame,
    FrameDecoder,
    createFrameDecoderStream,
    createFrameEncoderStream,
    inspectHeader,
} from './index.js';

test('encodes and decodes a frame', () => {
    const framed = encodeFrame('hello');
    const decoded = decodeFrame(framed);
    assert.ok(decoded);
    const text = new TextDecoder().decode(decoded?.frame ?? new Uint8Array());
    assert.equal(text, 'hello');
});

test('FrameDecoder handles chunked input', () => {
    const framed = encodeFrame('chunked');
    const decoder = new FrameDecoder();
    const first = decoder.push(framed.slice(0, 3));
    assert.equal(first.length, 0);
    const second = decoder.push(framed.slice(3));
    assert.equal(second.length, 1);
    const text = new TextDecoder().decode(second[0]!);
    assert.equal(text, 'chunked');
});

test('FrameDecoder enforces buffer limits', () => {
    const decoder = new FrameDecoder({ maxBufferSize: 4 });
    assert.throws(() => decoder.push(new Uint8Array([1, 2, 3, 4, 5])), /BUFFER_TOO_LARGE/);
});

test('canonical byte-limit option names take precedence over migration aliases', () => {
    assert.throws(
        () => encodeFrame('abcd', { maxFrameBytes: 3, maxFrameSize: 4 }),
        /max_frame_bytes 3/,
    );
    const decoder = new FrameDecoder({ maxBufferBytes: 4, maxBufferSize: 5 });
    assert.throws(
        () => decoder.push(new Uint8Array([0, 0, 0, 1, 0])),
        /max_buffer_bytes 4/,
    );
});

test('transport limits are inclusive at their configured boundary', () => {
    assert.equal(encodeFrame('abc', { maxFrameBytes: 3 }).length, 7);
    const decoder = new FrameDecoder({ maxBufferBytes: 4 });
    assert.deepStrictEqual(decoder.push(new Uint8Array([0, 0, 0, 1])), []);
    assert.deepStrictEqual(inspectHeader('a', { maxHeaderBytes: 1 }).errors, []);
});

test('transport limits reject one byte over their configured boundary', () => {
    assert.throws(() => encodeFrame('abcd', { maxFrameBytes: 3 }), /FRAME_TOO_LARGE/);
    const decoder = new FrameDecoder({ maxBufferBytes: 4 });
    assert.throws(() => decoder.push(new Uint8Array([0, 0, 0, 1, 0])), /BUFFER_TOO_LARGE/);
    const headerError = inspectHeader('ab', { maxHeaderBytes: 1 }).errors[0];
    assert.equal(headerError?.code, 'HEADER_TOO_LARGE');
    assert.equal(headerError?.message, 'Header inspection input size 2 exceeds max_header_bytes 1');
});

test('inspectHeader distinguishes absence, an extension-only header and failed inspection', () => {
    for (const source of ['', '// comment', 'name = "ok"', 'aeon:mode = "strict"', '"aeon:profile" = "v"']) {
        const result = inspectHeader(source);
        assert.equal(result.headerPresent, false);
        assert.deepEqual(result.header, {});
        assert.deepEqual(result.errors, []);
    }
    const extension = inspectHeader(':n = [ :n = 3 ]');
    assert.equal(extension.headerPresent, true);
    assert.deepEqual(extension.header, {});
    for (const source of [':mode = ', ':aeon = {', ':aeon = {}', ':profile = "unterminated',
        ':mode = "strict"', ':mode = |bad|', ':profile = "ok"\n:profile = "bad"',
        ':profile = "ok"\n:aeon = { mode = |strict| }']) {
        const result = inspectHeader(source);
        assert.equal(result.headerPresent, null, source);
        assert.ok(result.errors.length, source);
        assert.deepEqual(result.header, {});
    }
});

test('inspectHeader reads declarations without imposing an effective mode on the body', () => {
    for (const mode of ['transport', 'strict', 'custom']) {
        for (const head of [
            `:version=^1.0\n:profile = "core"\n:mode = |${mode}|`,
            `:aeon = { profile:string = "core", mode:symbol = |${mode}|, version:kadot = ^1.0 }`,
        ]) {
            for (const body of ['n = 1', 'n = {', 'n = "unfinished', 'n = 1\n:mode = |bad|']) {
                const result = inspectHeader(head + '\n' + body);
                assert.deepEqual(result.errors, [], head);
                assert.deepEqual(result.header, { mode, profile: 'core', version: '1.0' });
            }
        }
    }
    const unsupported = inspectHeader(':version=^3.0');
    assert.equal(unsupported.header.version, '3.0');
    assert.equal(unsupported.warnings[0]?.code, 'UNSUPPORTED_VERSION');
});

test('host discovery stays separate from in-document format, version and decoding', () => {
    for (const signal of ['aeon', 'aeon.test.v1', 'aeon.v1']) {
        const result = inspectHeader(`\uFEFF#!/usr/bin/env aeon\r\n//! format:${signal} \t\r\n:format = "example"\n:encoding = "utf-16"`);
        assert.equal(result.formatId, signal);
        assert.deepEqual(result.header, { format: 'example', encoding: 'utf-16' });
    }
    for (const comment of ['//!format:aeon', '//! format: aeon', '//! format:aeon extra', '\n//! format:aeon']) {
        assert.equal(inspectHeader(comment).formatId, null);
    }
});

test('structured values and comments cannot spoof metadata', () => {
    const result = inspectHeader(`:aeon = {
        profile = "core}"
        /* mode = |strict| */
        nested = { mode = |custom| }
        "aeon:schema" = "other"
        schema = '{demo}'
        schemas = { authoring = "app", "vendor-acme" = "acme", "__proto__" = "literal" }
    }
    value = 1`);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.header, { profile: 'core}', schema: '{demo}',
        schemas: { authoring: 'app', 'vendor-acme': 'acme', ['__proto__']: 'literal' } });
});

test('framing keeps split UTF-8 and CRLF intact and resets discovery per frame', () => {
    const decoder = new FrameDecoder();
    const values = [encodeFrame('\uFEFF//! format:aeon\r\n:profile = "📜"\r\n:note = >`one\r\n two`'),
        encodeFrame('plain = 1'), encodeFrame(':mode = |custom|')];
    const frames = values.flatMap(frame => Array.from(frame).flatMap(byte => decoder.push(Uint8Array.of(byte))));
    decoder.flush();
    const results = frames.map(frame => inspectHeader(frame));
    assert.deepEqual(results.map(r => r.header), [{ profile: '📜' }, {}, { mode: 'custom' }]);
    assert.deepEqual(results.map(r => r.formatId), ['aeon', null, null]);
    assert.deepEqual(results.map(r => r.headerPresent), [true, false, true]);
});

test('malformed inputs and over-limit bytes cannot establish absence or return partial metadata', () => {
    const source = ':profile = "📜"';
    const bytes = new TextEncoder().encode(source);
    for (const input of [source, bytes]) {
        assert.equal(inspectHeader(input, { maxHeaderBytes: bytes.length }).header.profile, '📜');
        assert.equal(inspectHeader(input, { maxHeaderBytes: bytes.length - 1 }).headerPresent, null);
    }
    const bad = inspectHeader(Uint8Array.of(...bytes, 0xf0, 0x90));
    assert.equal(bad.errors[0]?.code, 'INVALID_UTF8');
    assert.equal(bad.headerPresent, null);
    assert.deepEqual(bad.header, {});
    assert.equal(inspectHeader(source + '\ud800').errors[0]?.code, 'INVALID_UNICODE_SCALAR');
});

test('frame encoder/decoder streams roundtrip', async () => {
    const encoder = createFrameEncoderStream();
    const decoder = createFrameDecoderStream();
    const input = new PassThrough();
    const output: Buffer[] = [];
    const collect = new PassThrough({ objectMode: true });
    collect.on('data', (chunk) => output.push(Buffer.from(chunk as Uint8Array)));
    input.pipe(encoder).pipe(decoder).pipe(collect);
    input.write('a = 1');
    input.write('b = 2');
    input.end();
    await new Promise<void>((resolve) => collect.on('end', () => resolve()));
    assert.equal(output.length, 2);
    assert.equal(output[0]?.toString('utf-8'), 'a = 1');
    assert.equal(output[1]?.toString('utf-8'), 'b = 2');
});
