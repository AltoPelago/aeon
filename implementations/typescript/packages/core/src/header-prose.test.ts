import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    AeonFrameReader, compile, compileToTelex, compileBytes, inspectAeon, checkDocumentConformance, formatPath, projectNativeEvents,
    adaptTypeScriptAssignmentEventsToPortableAes,
} from './index.js';

const encode = (source: string) => new TextEncoder().encode(source);

describe('header and prose development grammar', () => {
    it('selects one grammar and retains literal prefixes and omitted declarations', () => {
        assert.equal(compile('aeon:mode="strict"\nx=1').errors[0]?.code, 'UNTYPED_VALUE_IN_STRICT_MODE');
        const payload = compile('aeon:mode="strict"\nx=1', { target: 'header-prose' });
        assert.equal(payload.inspection?.declaredMode, null);
        assert.deepEqual(payload.events.map(event => formatPath(event.path)), ['$.aeon', '$.x']);
        assert.ok(compile(':profile="core"').errors.length);
        const expanded = inspectAeon(':aeon={profile="core", "aeon:m"=>`  A`}\n"aeon:m"=`  A`');
        const projected = adaptTypeScriptAssignmentEventsToPortableAes(expanded.events, {
            includeHeaders: true, headerMapping: 'revised',
        });
        assert.deepEqual(projected.events, [
            { header: '$.profile', kind: 'StringLiteral', value: 'core' },
            { header: '$.["aeon:m"]', kind: 'ProseLiteral', value: 'A' },
            { path: '$.["aeon:m"]', kind: 'StringLiteral', value: '  A' },
        ]);
        const intrinsic = inspectAeon(':"profile"="core"').events[0]!;
        assert.equal(intrinsic.datatype, 'string');
        assert.equal(intrinsic.intrinsicDatatype, true);
        assert.equal(intrinsic.datatypeSpan, undefined);
        const written = inspectAeon(':profile:string="core"').events[0]!;
        assert.equal(written.intrinsicDatatype, undefined);
        assert.equal(written.datatypeSpan?.start.offset, 9);
    });

    it('rejects unknown targets, partial output and premature carrier export', () => {
        assert.throws(() => compile('x=1', { target: 'unknown' as never }), /Unsupported AEON grammar target/);
        assert.throws(() => compileToTelex('x=1', { compile: { target: 'header-prose' } }), /Telex export/);
        const result = compile('x=1\ny=~z', { target: 'header-prose', recovery: true });
        assert.deepEqual(result.events, []);
        assert.equal(result.errors[0]?.code, 'MISSING_REFERENCE_TARGET');
    });

    it('resolves late mode before presence and independently checks the original claim', () => {
        const source = ':x=1\n:mode=|strict|\nmsg:prose=>`  Hello`';
        const strict = inspectAeon(source);
        assert.equal(strict.inspection.diagnostics[0]?.stage, 'presence');
        assert.equal(strict.inspection.claim, 'unchecked');
        const result = inspectAeon(source, { mode: 'transport' });
        assert.equal(result.errors.length, 0);
        assert.equal(result.inspection.declaredMode, 'strict');
        assert.equal(result.inspection.modeSource, 'external');
        assert.equal(result.inspection.claim, 'failed');
        assert.deepEqual(checkDocumentConformance(result), {
            stage: 'claim', code: 'UNTYPED_VALUE_IN_STRICT_MODE', path: '$.<"aeon">.x', span: [0, 4],
        });
        assert.deepEqual(result.inspection.sourceBytes(), encode(source));
        const custom = inspectAeon(':mode=|strict|\nx:copy=>`x`', { datatypePolicy: 'allow_custom' });
        assert.equal(custom.inspection.claimError?.code, 'CUSTOM_DATATYPE_NOT_ALLOWED');
    });

    it('validates exact fields before policy and preserves earlier version evidence', () => {
        const invalid = inspectAeon(':mode=|Strict|', { mode: 'transport' });
        assert.equal(invalid.inspection.effectiveMode, null);
        assert.equal(invalid.inspection.diagnostics[0]?.stage, 'declaration');
        const result = inspectAeon(':version=^01.0\nx=3\ny=~z', { mode: 'strict' });
        assert.equal(result.inspection.version, '01.0');
        assert.equal(result.inspection.versionSupport, 'unsupported');
        assert.equal(result.inspection.warnings[0]?.code, 'UNSUPPORTED_VERSION');
        assert.equal(result.inspection.diagnostics[0]?.stage, 'presence');
        assert.equal(inspectAeon(':profile="\\u0085"').errors[0]?.code, 'INVALID_PROFILE');
        assert.equal(inspectAeon(':profile="\\uFEFF"').errors.length, 0);
        assert.equal(inspectAeon(':mode=|custom|\nx@{a:object={b=1}}:number=2').inspection.diagnostics[0]?.path, '$.x.@.a.b');
    });

    it('tracks native annotation addresses without a synthetic wrapper event', () => {
        const result = inspectAeon('//# Root\r\n:aeon /# First #/ = {"a.b"=>`//? inside`} //? End');
        assert.deepEqual(result.annotations?.map(record => record.target), [
            { kind: 'path', path: '$.<"aeon">' },
            { kind: 'path', path: '$.<"aeon">.["a.b"]' },
            { kind: 'path', path: '$.<"aeon">' },
        ]);
        assert.equal(result.events.length, 1);
    });

    it('projects native attributes and indexed descendants with their own literal spans', () => {
        const source = ':aeon = {x=[:n=1]}\ny@{p=>`  Hello`}=3';
        const { events } = inspectAeon(source);
        const values = projectNativeEvents(events).filter(row => row.value !== undefined);
        assert.deepEqual(values.map(row => row.path), ['$.<"aeon">.x[0]', '$.y', '$.y.@.p']);
        const p = values[2]!;
        assert.equal(source.slice(p.bindingSpan.start.offset, p.bindingSpan.end.offset), 'p=>`  Hello`');
        assert.equal(source.slice(p.literalSpan.start.offset, p.literalSpan.end.offset), '>`  Hello`');
    });

    it('charges value depth to field values and string size to normalised scalars', () => {
        for (const source of [':meta=[1]', ':aeon={meta=[1]}', 'meta=[1]']) {
            assert.equal(inspectAeon(source, { maxValueNestingDepth: 0 }).errors[0]?.code, 'NESTING_DEPTH_EXCEEDED');
            assert.equal(inspectAeon(source, { maxValueNestingDepth: 1 }).errors.length, 0);
        }
        assert.equal(inspectAeon(':aeon={meta=[[1]]}', { maxValueNestingDepth: 1 })
            .inspection.diagnostics[0]?.path, '$.<"aeon">.meta[0]');
        assert.equal(inspectAeon('x@{a=[1]}=1', { maxValueNestingDepth: 0 })
            .inspection.diagnostics[0]?.path, '$.x.@.a');
        assert.equal(inspectAeon(':aeon={meta=1}', { maxValueNestingDepth: 0 }).errors.length, 0);
        assert.equal(inspectAeon('x=>`   🌊`', { maxStringCodepoints: 1 }).errors.length, 0);
        assert.equal(inspectAeon('x=>`   🌊a`', { maxStringCodepoints: 1 }).errors[0]?.code, 'MAX_STRING_CODEPOINTS_EXCEEDED');
    });
});

describe('header and prose input readers', () => {
    it('handles every split and resets discovery, claims and absolute offsets at EOF', () => {
        const bytes = encode('\uFEFF#!/bin/aeon\r\n//! format:aeon.test.v1\t\r\n:mode=|custom|\nx:prose=>`  🌊\r\n    é`');
        const reader = new AeonFrameReader();
        for (let cut = 0; cut <= bytes.length; cut++) {
            reader.write(bytes.subarray(0, cut));
            reader.write(new Uint8Array());
            reader.write(bytes.subarray(cut));
            const result = reader.endFrame();
            assert.equal(result.inspection.formatId, 'aeon.test.v1');
            assert.equal(result.inspection.claim, 'verified');
            assert.deepEqual(result.inspection.sourceBytes(), bytes);
            const value = result.events[1]!.value;
            assert.ok(value.type === 'ProseLiteral');
            assert.equal(value.value, '🌊\n  é');
            assert.equal(result.inspection.byteSpan(value.span)[1], bytes.length);
        }
        reader.write(encode('x="�"'));
        const next = reader.endFrame();
        assert.equal(next.inspection.formatId, null);
        assert.equal(next.inspection.headerPresent, false);
        assert.deepEqual(next.inspection.byteSpan(next.events[0]!.span), [0, 7]);
    });

    it('rejects malformed sequences before syntax without replacing bytes or host units', () => {
        const reader = new AeonFrameReader();
        for (const hex of ['80', 'c0af', 'eda080', 'f09f8c', 'f4908080', 'f5808080', 'e08080']) {
            const bytes = Buffer.from(hex, 'hex');
            for (const byte of [63, ...bytes]) reader.write(Uint8Array.of(byte));
            const result = reader.endFrame();
            assert.deepEqual(result.inspection.diagnostics, [{
                stage: 'input', code: 'INVALID_UTF8', path: null, span: [1, 1 + bytes.length],
            }]);
            assert.deepEqual(result.events, []);
        }
        assert.equal(compileBytes(encode('\uFEFF\uFEFFx=1')).inspection.diagnostics[0]?.stage, 'syntax');
        assert.deepEqual(inspectAeon('🌊\uD800').inspection.diagnostics[0]?.span, [2, 3]);
        assert.deepEqual(inspectAeon('x=🌊').inspection.diagnostics[0]?.span, [2, 6]);
    });

    it('bounds a stream before parsing and restarts the byte budget for the next frame', () => {
        const reader = new AeonFrameReader({ maxInputBytes: 3 });
        reader.write(encode('x=1'));
        reader.write(encode('\n'));
        assert.equal(reader.endFrame().errors[0]?.code, 'INPUT_SIZE_EXCEEDED');
        reader.write(encode('x=2'));
        assert.equal(reader.endFrame().errors.length, 0);
    });
});
