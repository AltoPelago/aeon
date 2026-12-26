import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    AeonFrameReader, compile, compileToTelex, exportTelex, compileBytes, inspectAeon, checkDocumentConformance, formatPath, projectNativeEvents,
    adaptTypeScriptAssignmentEventsToPortableAes,
} from './index.js';

const encode = (source: string) => new TextEncoder().encode(source);

describe('header and prose development grammar', () => {
    it('points to just the duplicate attribute name including a typed node', () => {
        for (const [source, start] of [[':x@{a=1,a=2}=1', 8], [':x@{a=1,<a:node>}=1', 9]] as const) {
            const diagnostic = inspectAeon(source).inspection.diagnostics[0];
            assert.equal(diagnostic?.code, 'DUPLICATE_KEY');
            assert.equal(diagnostic?.path, '$.<"aeon">.x.@.a');
            assert.deepEqual(diagnostic?.span, [start, start + 1]);
        }
    });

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

    it('rejects unknown targets and partial output, selects Telex 2 explicitly', () => {
        assert.throws(() => compile('x=1', { target: 'unknown' as never }), /Unsupported AEON grammar target/);
        const projected = compileToTelex('x=>`Hello`', { compile: { target: 'header-prose' } });
        assert.equal(projected.telex, 'telex.aes=2\n\npath=$.x\nkind=ProseLiteral\nvalue=Hello\n');
        const result = compile('x=1\ny=~z', { target: 'header-prose', recovery: true });
        assert.deepEqual(result.events, []);
        assert.equal(result.errors[0]?.code, 'MISSING_REFERENCE_TARGET');
    });

    it('requires header retention for document projection on both Telex 2 exports', () => {
        const source = ':profile="core"\nx=1';
        const compile = { target: 'header-prose' } as const;
        const telex = { projection: 'aeon.document.v1' };
        const body = compileToTelex(source, { compile });
        assert.doesNotMatch(body.telex!, /projection=|header=/);
        for (const options of [{}, { includeHeaders: false }]) {
            assert.throws(() => compileToTelex(source, { compile, telex, ...options }), /includeHeaders/);
            assert.throws(() => exportTelex(body.compile.events, { ...compile, ...telex, ...options }), /includeHeaders/);
        }
        const full = compileToTelex(source, { compile, telex, includeHeaders: true });
        assert.match(full.telex!, /projection=aeon\.document\.v1\n\nheader=\$\.profile/);
        assert.equal(exportTelex(body.compile.events, { ...compile, ...telex, includeHeaders: true }), full.telex);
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
        for (const scalar of ['\0', '\u2028', '🌊']) {
            const diagnostic = inspectAeon('x=' + scalar).inspection.diagnostics[0];
            assert.equal(diagnostic?.code, 'SYNTAX_ERROR');
            assert.deepEqual(diagnostic?.span, [2, 2 + encode(scalar).length]);
        }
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

describe('header and prose validation boundaries', () => {
    it('checks named standard fields and nested attribute items including independent claims', () => {
        for (const source of [':aeon={<version>,mode:symbol=|strict|}', ':<profile:custom>',
            ':x@{a:list=[:prose="text"]}=0', ':x@{a=[{p:string=>`a`}]}=1']) {
            assert.equal(inspectAeon(source).errors[0]?.code, 'DATATYPE_LITERAL_MISMATCH', source);
        }
        const source = ':mode=|strict|,:x@{a:list=[:copy=>`x`]}:number=0';
        const result = inspectAeon(source, { mode: 'transport' });
        assert.equal(result.inspection.claimError?.code, 'CUSTOM_DATATYPE_NOT_ALLOWED');
        assert.equal(result.inspection.claimError?.path, '$.<"aeon">.x.@.a[0]');
    });

    it('applies strict toggle requirements on metadata and anonymous values', () => {
        const strict = { mode: 'strict', datatypePolicy: 'allow_custom' } as const;
        for (const source of [':x@{p:q=on}:n=1', 'x:trimtick=yes', ':x@{p:list=[:q=on]}:n=1']) {
            assert.equal(inspectAeon(source, strict).errors[0]?.code, 'CUSTOM_TOGGLE_ALIAS_NOT_ALLOWED', source);
            assert.equal(inspectAeon(source, { mode: 'custom' }).errors.length, 0);
        }
        for (const source of ['x:list=[yes]', ':x@{p:list=[yes]}:n=1']) {
            assert.equal(inspectAeon(source, strict).errors[0]?.code, 'UNTYPED_TOGGLE_LITERAL');
            assert.equal(inspectAeon(source.replace('yes', ':toggle=yes'), strict).errors.length, 0);
            const result = inspectAeon(':mode=|strict|,' + source, { mode: 'transport' });
            assert.equal(result.inspection.claimError?.code, 'UNTYPED_TOGGLE_LITERAL');
        }
    });

    it('keeps typed header references isolated from body datatype lookup', () => {
        for (const reference of ['~n', '~>n']) {
            for (const body of ['', '\nn=1', '\nn=>`ok`', '\nn=yes']) {
                for (const source of [':x:prose=' + reference, ':x@{a:prose=' + reference + '}=1',
                    ':x@{a:list=[:prose=' + reference + ']}=1']) {
                    const result = inspectAeon(source + body);
                    assert.deepEqual(result.errors.map(error => error.code), ['MISSING_REFERENCE_TARGET'], source + body);
                }
            }
        }
    });

    it('charges exact event and native path budgets through attribute descendants', () => {
        const source = ':x@{y={z=[>`a`]}}=1';
        const path = '$.<"aeon">.x.@.y.z[0]';
        const exact = { maxEvents: 4, maxPathDepth: 5, maxPathCharacters: path.length };
        const result = inspectAeon(source, exact);
        const events = projectNativeEvents(result.events);
        assert.equal(events.length, exact.maxEvents);
        assert.equal(events.at(-1)?.path, path);
        assert.equal(inspectAeon(source, { maxEvents: 3 }).errors[0]?.code, 'EVENT_COUNT_EXCEEDED');
        assert.equal(inspectAeon(source, { maxPathDepth: 4 }).errors[0]?.code, 'MAX_PATH_DEPTH_EXCEEDED');
        assert.equal(inspectAeon(source, { maxPathCharacters: path.length - 1 }).errors[0]?.code, 'MAX_PATH_CHARACTERS_EXCEEDED');
        const attribute = ':x@{y=>`a`}=1';
        assert.equal(inspectAeon(attribute, { maxEvents: 1 }).errors[0]?.code, 'EVENT_COUNT_EXCEEDED');
        assert.equal(inspectAeon(attribute, { maxPathCharacters: 12 }).errors[0]?.code, 'MAX_PATH_CHARACTERS_EXCEEDED');
    });

    it('measures comment payloads with the selected lexer and retains standalone CR', () => {
        for (const ending of ['\n', '\r\n']) {
            const result = inspectAeon('//#A' + ending + ':x=1', { maxStructuredCommentCharacters: 1 });
            assert.equal(result.annotations?.[0]?.raw, '//#A');
        }
        for (const ending of ['', '\r\n']) {
            const source = 'x=3 //@ a\r' + ending;
            const result = inspectAeon(source, { maxStructuredCommentCharacters: 3 });
            const comment = result.annotations![0]!;
            assert.equal(comment.raw, '//@ a\r');
            assert.deepEqual(result.inspection.byteSpan(comment.span), [4, 10]);
            assert.equal(inspectAeon(source, { maxStructuredCommentCharacters: 2 }).errors[0]?.code,
                'MAX_STRUCTURED_COMMENT_CHARACTERS_EXCEEDED');
        }
    });

    it('reports the whole UTF-8 scalar for invalid escapes', () => {
        assert.deepEqual(inspectAeon(':x=>`\\🌊`').inspection.diagnostics[0],
            { stage: 'syntax', code: 'INVALID_ESCAPE', path: null, span: [5, 10] });
    });
});
