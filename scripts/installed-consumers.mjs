// Copied into the temporary consumer. Import only public package exports.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { inspectHeader, FrameDecoder, encodeFrame } from '@altopelago/aeon-transport';
import { runRuntime } from '@altopelago/aeon-runtime';
import { readAeon } from '@altopelago/aeon-sdk';
import { compile, inspectAeon } from '@altopelago/aeon-core';
import { canonicalize, canonicalizeHeaderProse } from '@altopelago/aeon-canonical';
import { generateTypes } from '@altopelago/aeon-typegen';
import { readAeonNamespace } from '@altopelago/aeon-sdk/sansa';
import { highlightAeon } from '@altopelago/aeon-highlight';
import { materializeMatter } from '@altopelago/aeon-tonic';
import { compile as compileProfile, loadProfileContract, createProfile } from '@altopelago/aeon-profiles';
import { encodeFilm2, encodeTelex2, adaptTypeScriptAssignmentEventsToPortableAes } from '@altopelago/aeon-aes';
import { validateCarrier, parseSchemaSource, validateDocument, projectSchemaToAeon } from '@altopelago/aeos-core';

const root = join(process.env.AEONITE_SPECS_ROOT, 'resources/contracts/v1');
const target = 'header-prose';
for (const header of [':mode=|strict|', ':aeon = { mode:symbol = |strict| }']) {
    const frame = encodeFrame(`//! format:aeon\n${header}\nname = "unfinished`);
    const decoder = new FrameDecoder();
    const frames = Array.from(frame).flatMap(byte => decoder.push(Uint8Array.of(byte)));
    decoder.flush();
    assert.equal(frames.length, 1);
    const inspected = inspectHeader(frames[0]);
    assert.deepEqual(inspected.errors, []);
    assert.equal(inspected.formatId, 'aeon');
    assert.equal(inspected.headerPresent, true);
    assert.deepEqual(inspected.header, { mode: 'strict' });
}
assert.equal(inspectHeader('name = 3').headerPresent, false);
assert.equal(inspectHeader(':version=^"1.0"').headerPresent, null);

const contracts = JSON.parse(readFileSync(join(root, 'registry.json'))).contracts;
for (const entry of contracts) {
    const text = readFileSync(join(root, entry.path), 'utf8');
    assert.equal(createHash('sha256').update(text).digest('hex'), entry.sha256);
    // Temporal probes are test documents, not executable GP profile policies.
    assert.deepEqual(inspectAeon(text).errors, []);
    if (entry.kind === 'schema') {
        const contract = parseSchemaSource(text, { compileOptions: { target } });
        if (entry.id === 'aeon.gp.schema.v1') {
            const accepted = validateDocument(':mode=|strict|\nmsg:prose=>`Hi`', contract);
            assert.equal(accepted.validation.ok, true);
            const rejected = validateDocument(':mode=|strict|\nmsg:string=>`Hi`', contract);
            assert.equal(rejected.schemaChecked, false);
            assert.equal(rejected.diagnostic.code, 'DATATYPE_LITERAL_MISMATCH');
        }
    }
    if (entry.id === 'aeon.gp.profile.v1') {
        const contract = loadProfileContract(text);
        assert.deepEqual(contract, loadProfileContract(text, { target }));
        assert.equal(contract.datatypeSemantics.prose.literalFamily, 'ProseLiteral');
        for (const profile of [createProfile(contract), entry.id]) {
            const result = compileProfile('x:trimtick<string>=[]', {
                effectiveMode: 'transport', datatypePolicy: 'allow_custom', profile,
            });
            assert.deepEqual(result.meta?.errors ?? [], []);
        }
    }
}
const schema = { rules: [{ path: '$.msg', constraints: { kind: 'ProseLiteral', required: true } }] };
const generated = generateTypes(schema, { rootName: 'Article', emitRuntimeBinder: true });
assert.deepEqual(generated.diagnostics, []);
writeFileSync('article.ts', generated.code);
execFileSync(process.argv[2], ['--strict', '--skipLibCheck', '--target', 'ES2022', '--module', 'NodeNext', 'article.ts'], { stdio: 'inherit' });
const { bindArticle } = await import('./article.js');
const bind = bindArticle({ target, effectiveMode: 'transport' });
const input = ':msg="Header"\nmsg=>`  Hello\\n   world`';
const source = ':mode=|transport|\n' + input;
// Exercise the installed defaults independently of the explicit binder target.
const compiled = compile(input);
assert.deepEqual(compiled.errors, []);
assert.equal(compiled.events.at(-1).value.type, 'ProseLiteral');
const payload = { msg: 'Hello\n world' };
assert.deepEqual(readAeon(input).finalized.document, payload);
assert.deepEqual(readAeon(input, { finalize: { scope: 'full' } }).finalized.document,
    { header: { msg: 'Header' }, payload });
assert.deepEqual(bindArticle()(input).document, payload);
assert.deepEqual(runRuntime(input, { scope: 'full' }).document, { header: { msg: 'Header' }, payload });
assert.throws(() => readAeonNamespace(':mode=|strict|\nx=1', { compile: { mode: 'transport' } }),
    /declared mode claim failed: UNTYPED_VALUE_IN_STRICT_MODE/);
const canonical = canonicalize(input);
assert.deepEqual(canonical.errors, []);
assert.equal(canonical.text, ':aeon = {\n  msg = "Header"\n}\n\nmsg = >`\n  Hello\n   world\n`\n');
assert.deepEqual(readAeon(canonical.text).finalized.document, payload);
const preview = bind(source);
assert.deepEqual(preview.meta.errors, []);
assert.equal(preview.document.msg, 'Hello\n world');
assert.equal(preview.aes.at(-1).value.type, 'ProseLiteral');
assert.equal(preview.aes.at(-1).datatype, undefined);
assert.equal(materializeMatter({ aes: preview.aes }).aes.at(-1).value.type, 'ProseLiteral');
const strict = bind(source.replace('|transport|', '|strict|'));
assert.equal(strict.meta.errors[0].code, 'UNTYPED_VALUE_IN_STRICT_MODE');
assert.equal(strict.document, undefined);
const ns = readAeonNamespace(source, { target, namespace: { scope: 'full' } }).namespace;
const header = ns.localSpace(ns.root, 'aeon');
assert.equal(ns.member(header, 'msg').value, 'Header');
assert.equal(ns.member(ns.root, 'msg').semanticType, undefined);
assert.equal(ns.member(ns.root, 'msg').representationKind, 'ProseLiteral');
const html = highlightAeon(source, { target });
const token = (kind, text) => `<span class="tok-${kind}">${text}</span>`;
const operator = token('operator', '=');
assert.equal(html, [
    token('punct', ':') + token('type', 'mode') + operator + token('symbol', '|transport|'),
    token('punct', ':') + token('type', 'msg') + operator + token('string', '"Header"'),
    token('key', 'msg') + operator + token('punct', '&gt;') + token('string', '`  Hello\\n   world`'),
].join('\n'));
const example = projectSchemaToAeon(schema).source;
assert.equal(validateDocument(example, schema).validation.ok, true);
const saved = canonicalizeHeaderProse(source);
assert.equal(saved.ok, true);
writeFileSync('saved.aeon', saved.bytes);
const read = readFileSync('saved.aeon', 'utf8');
assert.equal(inspectAeon(read).inspection.declaredMode, 'transport');
assert.deepEqual(bind(read).document, preview.document);
assert.deepEqual(canonicalizeHeaderProse(read).bytes, saved.bytes);
const events = adaptTypeScriptAssignmentEventsToPortableAes(preview.aes, {
    includeHeaders: true, headerMapping: 'revised',
}).events;
const stream = { context: { profile: 'aes.complete.v1', projection: 'aeon.document.v1' }, events };
for (const [carrier, encode, wrong] of [['film2', encodeFilm2, 'telex2'], ['telex2', encodeTelex2, 'film2']]) {
    const bytes = encode(stream, { nodes: 'tagged' });
    writeFileSync(carrier, bytes);
    const persisted = readFileSync(carrier);
    const accepted = validateCarrier(persisted, carrier, schema);
    assert.deepEqual(accepted.stream.events, events);
    const mismatch = { rules: [{ path: '$.msg', constraints: { kind: 'StringLiteral' } }] };
    assert.equal(validateCarrier(persisted, carrier, mismatch).stream, undefined);
    assert.throws(() => validateCarrier(persisted, wrong, schema));
    assert.throws(() => validateCarrier(persisted.subarray(0, 4), carrier, schema));
}
console.log('Installed modules, contract registry, generated binder and file round trip passed');
