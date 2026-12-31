import { decodeTelex2 } from '@altopelago/aeon-aes';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    AeonFrameReader, compile, compileToTelex, exportTelex, compileBytes, inspectAeon, checkDocumentConformance, formatPath, projectNativeEvents,
    adaptTypeScriptAssignmentEventsToPortableAes, projectPortableEvents,
} from './index.js';

const encode = (source: string) => new TextEncoder().encode(source);

describe('header and prose development grammar', () => {
    it('normalises hex payloads at parse time and retains the authored token', () => {
        const { events, errors } = inspectAeon('a:hex = #00_Ff_0A\nb:hex = #00ff0a\nc:hex = #ff0a');
        assert.deepEqual(errors, []);
        const literal = events[0]!.value;
        assert.equal(literal.type, 'HexLiteral');
        assert.equal(literal.raw, '#00_Ff_0A');
        assert.equal(literal.value, '00ff0a');
        for (const rows of [projectNativeEvents(events), projectPortableEvents(events)]) {
            assert.deepEqual(rows.map(row => row.value), ['00ff0a', '00ff0a', 'ff0a']);
        }
    });

    it('preserves raw radix tokens and removes only the sigil and visual separators from values', () => {
        const { events, errors } = inspectAeon('a:radix16 = %+00_FF.0_0\nb:radix16 = %+00FF.00\nc = %+A_!_&z');
        assert.deepEqual(errors, []);
        const literal = events[0]!.value;
        assert.equal(literal.type, 'RadixLiteral');
        assert.equal(literal.raw, '%+00_FF.0_0');
        assert.equal(literal.value, '+00FF.00');
        for (const rows of [projectNativeEvents(events), projectPortableEvents(events)]) {
            assert.deepEqual(rows.map(row => row.value), ['+00FF.00', '+00FF.00', '+A!&z']);
        }
    });

    it('reserves item metadata names only in attribute position', () => {
        for (const name of ['@items', '@sourceItems']) {
            assert.match(inspectAeon(`a@{"${name}"=1}=2`).errors[0]!.message, /Reserved attribute key/);
            assert.deepEqual(inspectAeon(`"${name}"=1`).errors, []);
        }
    });

    it('checks attribute depth before mode and target legality', () => {
        const head = inspectAeon('a@{b@{c=3}=2}=1').inspection.diagnostics[0];
        assert.deepEqual(head, { stage: 'structure', code: 'ATTRIBUTE_DEPTH_EXCEEDED', path: null, span: [4, 5] });
        for (const op of ['~', '~>']) {
            const source = `v=${op}a.@.b.@.c`;
            const depth = inspectAeon(source, { mode: 'strict' }).inspection.diagnostics[0];
            assert.deepEqual(depth, {
                stage: 'structure', code: 'ATTRIBUTE_DEPTH_EXCEEDED', path: '$.v', span: [2, source.length],
            });
            const missing = inspectAeon(source, { maxAttributeDepth: 2 }).inspection.diagnostics[0];
            assert.equal(missing?.stage, 'reference');
            assert.equal(missing?.code, 'MISSING_REFERENCE_TARGET');
        }
    });

    it('keeps source datatype limits through projection and export, local to one compilation', () => {
        const type = `grid<a<b<c>>${',t'.repeat(63)}>["|",">"]`;
        const source = `:h:${type}=^1|2>3\nx:${type}=^1|2>3\ny@{z:${type}=^1|2>3}=1`;
        const options = {
            target: 'header-prose', maxGenericDepth: 3, maxGenericArguments: 64,
            maxClarifierValues: 2, maxDatatypeComponents: 69,
        } as const;
        const { events, errors } = compile(source, options);
        assert.deepEqual(errors, []);
        const native = projectNativeEvents(events);
        assert.equal(native.length, 4);
        for (const index of [0, 1, 3]) {
            assert.equal(native[index]?.generics?.length, 64);
            assert.deepEqual(native[index]?.clarifiers?.map(c => c.value), ['|', '>']);
        }
        assert.equal(projectPortableEvents(events).length, 3);
        const result = compileToTelex(source, { compile: options, includeHeaders: true });
        assert.equal(result.records.length, 4);
        assert.ok(result.telex);
        assert.throws(() => exportTelex(events, { target: 'header-prose', maxClarifierValues: 1 }),
            /max_clarifier_values/);
        assert.throws(() => projectPortableEvents([...events]), /max_generic_depth/);
    });

    it('reports the first excess clarifier before parsing later entries', () => {
        const options = { mode: 'custom', maxClarifierValues: 1 } as const;
        for (const value of ['"|"', '123']) {
            const source = `a:grid["|", ${value}, wrong] = ^one.two`;
            const error = inspectAeon(source, options).inspection.diagnostics[0];
            assert.equal(error?.code, 'CLARIFIER_VALUES_EXCEEDED');
            assert.equal(error?.stage, 'structure');
            assert.equal(error?.path, null);
            assert.deepEqual(error?.span, [12, 15]);
        }
        const invalid = inspectAeon('a:grid["|", wrong] = ^one.two', options);
        assert.equal(invalid.inspection.diagnostics[0]?.code, 'SYNTAX_ERROR');
    });

    it('permits layout after a reference operator and rejects it inside the address', () => {
        const head = 'a@{lang="en"}=1\nv=';
        for (const operator of ['~', '~>']) {
            for (const gap of [' ', '\t', '\n', '\r\n', '/* gap */', '/*\n*/']) {
                assert.deepEqual(inspectAeon(head + operator + gap + '$.a.@.lang').inspection.diagnostics, []);
                const prefix = head + operator + 'a.@';
                const error = inspectAeon(prefix + gap + '.lang').inspection.diagnostics[0];
                assert.equal(error?.code, 'SYNTAX_ERROR');
                assert.deepEqual(error?.span, [prefix.length, prefix.length + gap.length]);
            }
        }
    });

    it('points to just the duplicate attribute name including a typed node', () => {
        for (const [source, start] of [[':x@{a=1,a=2}=1', 8], [':x@{a=1,<a:node>}=1', 9]] as const) {
            const diagnostic = inspectAeon(source).inspection.diagnostics[0];
            assert.equal(diagnostic?.code, 'DUPLICATE_KEY');
            assert.equal(diagnostic?.path, '$.<"aeon">.x.@.a');
            assert.deepEqual(diagnostic?.span, [start, start + 1]);
        }
    });

    it('selects one grammar and retains literal prefixes and omitted declarations', () => {
        assert.equal(compile('aeon:mode="strict"\nx=1', { target: 'legacy' }).errors[0]?.code, 'UNTYPED_VALUE_IN_STRICT_MODE');
        const payload = compile('aeon:mode="strict"\nx=1');
        assert.equal(payload.inspection?.declaredMode, null);
        assert.deepEqual(payload.events.map(event => formatPath(event.path)), ['$.aeon', '$.x']);
        assert.ok(compile(':profile="core"', { target: 'legacy' }).errors.length);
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

    it('preserves convention labels in their authored plane and literal kind', () => {
        for (const [literal, kind] of [['|crm|', 'SymbolicLiteral'], ['"crm"', 'StringLiteral']] as const) {
            for (const labelled of [false, true]) {
                const header = `:aeon = { conventions = ["aeon.gp.document.v1"], document = { ns = ${literal} } }`;
                const client = labelled ? `client @{ns=${literal}} = "Bob"` : 'client = "Bob"';
                const result = compileToTelex(header + '\n' + client, {
                    compile: { target: 'header-prose' }, includeHeaders: true,
                    telex: { projection: 'aeon.document.v1' },
                });
                assert.deepEqual(result.compile.errors, []);
                const stream = decodeTelex2(encode(result.telex!));
                assert.deepEqual(stream.events, result.records);
                assert.deepEqual(stream.events.filter(e => e.path || e.header === '$.document.ns'), [
                    { header: '$.document.ns', kind, value: 'crm' },
                    { path: '$.client', kind: 'StringLiteral', value: 'Bob' },
                    ...(labelled ? [{ path: '$.client.@.ns', kind, value: 'crm' }] : []),
                ]);
            }
        }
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

    it('reports no source location when the input budget splits a scalar', () => {
        const source = 'x = "é"';
        const bytes = encode(source);
        const options = { maxInputBytes: 6 };
        const reader = new AeonFrameReader(options);
        reader.write(bytes.subarray(0, 6));
        reader.write(bytes.subarray(6));
        for (const result of [reader.endFrame(), inspectAeon(source, options), compileBytes(bytes, options)]) {
            assert.deepEqual(result.inspection.diagnostics, [{
                stage: 'input', code: 'INPUT_SIZE_EXCEEDED', path: null, span: null,
            }]);
            assert.deepEqual(result.events, []);
        }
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

    it('checks generic names recursively under each effective and declared policy', () => {
        for (const source of ['x:list<list<page>>=[]', '<chapter:node<page>>',
            'x@{p:list<page>=[]}:n=1', 'x:list=[:list<page>=[]]']) {
            const failure = inspectAeon(source, { mode: 'strict' }).inspection.diagnostics[0]!;
            assert.equal(failure.code, 'CUSTOM_DATATYPE_NOT_ALLOWED');
            const start = source.indexOf('page');
            assert.deepEqual(failure.span, [start, start + 4]);
            assert.deepEqual(inspectAeon(source, { mode: 'strict', datatypePolicy: 'allow_custom' }).errors, []);
        }
        const result = inspectAeon(':mode=|strict|,x:list<page>=[]', { mode: 'transport' });
        assert.deepEqual(result.errors, []);
        assert.equal(result.inspection.claimError?.code, 'CUSTOM_DATATYPE_NOT_ALLOWED');
    });

    it('reports custom labels at the authored datatype in nested positions', () => {
        for (const [source, path] of [
            ['x:list=[:custom=on]', '$.x[0]'],
            ['x@{p:custom=on}:n=1', '$.x.@.p'],
            ['x@{p:list=[:custom=on]}:n=1', '$.x.@.p[0]'],
            [':x@{p:custom=on}:n=1', '$.<"aeon">.x.@.p'],
        ] as const) {
            const result = inspectAeon(source, { mode: 'transport', datatypePolicy: 'reserved_only' });
            const diagnostic = result.inspection.diagnostics[0]!;
            assert.equal(diagnostic.code, 'CUSTOM_DATATYPE_NOT_ALLOWED', source);
            assert.equal(diagnostic.path, path);
            const start = source.indexOf('custom');
            assert.deepEqual(diagnostic.span, [start, start + 6], source);
            assert.deepEqual(inspectAeon(source, { mode: 'transport', datatypePolicy: 'allow_custom' }).errors, []);
        }
    });

    it('keeps toggle presence separate from custom label admission', () => {
        const strict = { mode: 'strict', datatypePolicy: 'allow_custom' } as const;
        for (const source of [':x@{p:q=on}:n=1', 'x:trimtick=yes', ':x@{p:list=[:q=on]}:n=1']) {
            assert.deepEqual(inspectAeon(source, strict).errors, [], source);
            const denied = inspectAeon(source, { mode: 'transport', datatypePolicy: 'reserved_only' });
            assert.equal(denied.errors[0]?.code, 'CUSTOM_DATATYPE_NOT_ALLOWED', source);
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
            assert.deepEqual(inspectAeon(source, { maxStructuredCommentCharacters: 2 }).inspection.diagnostics[0],
                { stage: 'structure', code: 'MAX_STRUCTURED_COMMENT_CHARACTERS_EXCEEDED', path: null, span: [4, 10] });
        }
    });

    it('reports the whole UTF-8 scalar for invalid escapes', () => {
        assert.deepEqual(inspectAeon(':x=>`\\🌊`').inspection.diagnostics[0],
            { stage: 'syntax', code: 'INVALID_ESCAPE', path: null, span: [5, 10] });
    });
});
