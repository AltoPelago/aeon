/** cts.protocol.v2 transport for the opt-in TypeScript header and prose APIs. */
import { canonicalizeHeaderProse, gpCoveredBytes, gpCoveredStream, reconstructHeaderProse } from '../packages/canonical/dist/index.js';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { deepStrictEqual } from 'node:assert';
import { inspectAeon, compileBytes, AeonFrameReader, checkDocumentConformance } from '../packages/core/dist/index.js';
import {
    adaptTypeScriptAssignmentEventsToPortableAes, projectNativeEvents, projectPortableEvents,
    readAesEvents, writeAesEvents, importAesEvents, exportAesEvents, decodeTelex2, encodeTelex2, decodeFilm2, encodeFilm2, aesIntegrityBytes,
    parseTelex, validateTelex, encodeTelex, readHeaderCutoverFilm, encodeHeaderCutoverFilm,
    LEGACY_FILM_LAYOUT_REVISION, TAGGED_FILM_LAYOUT_REVISION, REVISED_HEADER_MAPPING_REVISION,
    constructProse, convertProse, validateAesEvents, PARTIAL_AES_PROFILE,
} from '../packages/aes/dist/index.js';

function feed(reader, fixture) {
    const bytes = Buffer.from(fixture.bytes_hex, 'hex');
    let start = 0;
    for (const end of fixture.chunk_ends ?? []) {
        reader.write(bytes.subarray(start, end));
        start = end;
    }
    reader.write(bytes.subarray(start));
    return reader.endFrame();
}

function read(fixture) {
    const options = { mode: fixture.mode, datatypePolicy: fixture.datatype_policy, profile: fixture.profile };
    for (const [key, value] of Object.entries(fixture)) {
        if (key.startsWith('max_')) options[key.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = value;
    }
    if (fixture.chunk_ends) return feed(new AeonFrameReader(options), fixture);
    if (fixture.bytes_hex !== undefined) return compileBytes(Buffer.from(fixture.bytes_hex, 'hex'), options);
    if (fixture.utf16_units) return inspectAeon(fixture.utf16_units.map(unit => String.fromCharCode(unit)).join(''), options);
    return inspectAeon(fixture.source, options);
}

function describe({ inspection, events, errors }) {
    return {
        parse_ok: !errors.length,
        format_id: inspection.formatId,
        header_present: inspection.headerPresent,
        declared_mode: inspection.declaredMode,
        effective_mode: inspection.effectiveMode,
        mode_source: inspection.modeSource,
        version: inspection.version,
        version_support: inspection.versionSupport,
        claim: inspection.claim,
        claim_error: inspection.claimError,
        bindings: projectNativeEvents(events).filter(event => event.value !== undefined)
            .map(({ bindingSpan, literalSpan, ...event }) => ({
                ...event,
                binding_span: inspection.byteSpan(bindingSpan),
                literal_span: inspection.byteSpan(literalSpan),
            })),
    };
}

function response(result, error, warnings = []) {
    return { ok: !error, errors: error ? [error] : [], warnings, result };
}

function carrier(lane, operation, fixture) {
    const { nodes, version } = fixture;
    const options = { nodes };
    const legacy = {
        inputMappingRevision: REVISED_HEADER_MAPPING_REVISION, routeMappingRevision: REVISED_HEADER_MAPPING_REVISION,
        filmLayoutRevision: nodes === 'tagged' ? TAGGED_FILM_LAYOUT_REVISION : LEGACY_FILM_LAYOUT_REVISION,
    };
    function native({ context, events }) {
        return { profile: context.profile ?? 'aes.complete.v1', projection: context.projection ?? null,
            profileExplicit: context.profile !== undefined, projectionExplicit: context.projection !== undefined, records: events };
    }
    function decode(wire) {
        if (lane === 'events') return exportAesEvents(importAesEvents(wire.stream, options), options);
        const bytes = Buffer.from(wire.bytes_hex, 'hex');
        if (version === 1) {
            if (lane === 'film') return writeAesEvents(readHeaderCutoverFilm(bytes, legacy).stream, options);
            const parsed = parseTelex(bytes.toString('utf8'));
            const failure = validateTelex(parsed).diagnostics[0];
            if (failure) throw failure;
            return writeAesEvents(parsed, options);
        }
        return (lane === 'film' ? decodeFilm2 : decodeTelex2)(bytes, options);
    }
    function encode(stream) {
        if (lane === 'events') return { stream: writeAesEvents(native(stream), options) };
        const bytes = version === 1
            ? lane === 'film' ? encodeHeaderCutoverFilm(native(stream), legacy) : encodeTelex(stream.events, stream.context)
            : (lane === 'film' ? encodeFilm2 : encodeTelex2)(stream, options);
        return { bytes_hex: Buffer.from(bytes).toString('hex') };
    }
    const observation = operation === 'validate' ? { original: fixture.stream.events[0], emitted: [] } : null;
    try {
        if (operation === 'validate') {
            readAesEvents(fixture.stream);
            return response(observation);
        }
        if (operation === 'read') return response({ stream: decode(fixture) });
        if (operation === 'write') return response(encode(fixture.stream));
        let wire = fixture;
        const passes = [];
        for (let i = 0; i < 2; i++) {
            const stream = decode(wire);
            wire = encode(stream);
            passes.push({ stream, wire });
        }
        return response({ passes });
    } catch (error) {
        const code = error.diagnostics?.[0]?.code ?? error.code;
        return response(observation, { code: version === 1 && operation === 'write'
            && (code === 'AES_UNKNOWN_KIND' || error.message.includes('ProseLiteral')) ? 'unsupported-kind' : code });
    }
}

function digest(makeBytes) {
    const inputs_hex = [];
    try {
        const bytes = makeBytes();
        const hash = createHash('sha256');
        inputs_hex.push(Buffer.from(bytes).toString('hex'));
        return response({ inputs_hex, sha256: hash.update(bytes).digest('hex') });
    } catch (error) {
        return response({ inputs_hex }, { code: error.code });
    }
}

export function exchange({ operation, fixture, capability, lane = capability?.split('.')[0] }) {
    if (['events', 'telex', 'film'].includes(lane)) return carrier(lane, operation, fixture);
    if (operation === 'aes') return digest(() => aesIntegrityBytes(fixture.stream, fixture, {nodes: fixture.nodes}));
    switch (operation) {
        case 'reconstruct':
        case 'gp':
        case 'canonicalize': {
            const options = { mode: fixture.mode, maxValueNestingDepth: fixture.max_value_nesting_depth };
            const events = fixture.events ?? fixture.stream?.events;
            const source = events ? undefined : fixture.source ?? Buffer.from(fixture.bytes_hex, 'hex');
            if (operation === 'gp') {
                const out = fixture.stream ? gpCoveredStream(fixture.stream, options) : gpCoveredBytes(source, options);
                if (!out.ok) return response({ inputs_hex: [] }, {
                    code: out.error.stage === 'aes' ? out.error.code : out.error.stage,
                });
                return digest(() => out.bytes);
            }
            const out = events ? reconstructHeaderProse(events, options) : canonicalizeHeaderProse(source, options);
            return out.ok ? response({ canonical_hex: Buffer.from(out.bytes).toString('hex') }, undefined, out.warnings)
                : response(null, out.error, out.warnings);
        }
        case 'validate-aes':
        case 'validate-partial': {
            const original = structuredClone(fixture.events);
            const options = operation === 'validate-partial' ? { profile: PARTIAL_AES_PROFILE } : {};
            const validation = validateAesEvents(fixture.events, options);
            deepStrictEqual(fixture.events, original);
            const failure = validation.diagnostics[0];
            if (failure) return response(null, {
                stage: 'aes', code: failure.code, span: null,
                path: ['AES_INVALID_HEADER_PATH', 'AES_INVALID_PATH'].includes(failure.code) ? null : failure.path ?? null,
            });
            return response({ events: fixture.events });
        }
        case 'construct-prose':
            return response({ events: [{ path: '$.p', ...constructProse(fixture.text) }] });
        case 'convert-prose':
            return response({ events: [convertProse(fixture.events[0])] });
        case 'inspect-frames': {
            const reader = new AeonFrameReader();
            const frames = [];
            for (const frame of fixture.frames) {
                const compiled = feed(reader, frame);
                if (compiled.errors.length) return response(null, compiled.inspection.diagnostics[0]);
                frames.push(describe(compiled));
            }
            return response({ frames });
        }
    }
    const compiled = read(fixture);
    const { events, inspection, header } = compiled;
    const error = operation === 'aeos-gate' ? checkDocumentConformance(compiled) : inspection.diagnostics[0];
    if (operation === 'inspect') return response(describe(compiled), error, inspection.warnings);
    if (error) return response(null, error, inspection.warnings);
    let result;
    switch (operation) {
        case 'aeos-gate':
        case 'validate-core':
            result = { valid: true };
            break;
        case 'annotations':
            result = { annotations: compiled.annotations.map(({ kind, form, raw, target, span }) =>
                ({ kind, form, raw, target, span: inspection.byteSpan(span) })) };
            break;
        case 'source-spans':
            result = {
                wrapper_span: header?.form === 'structured' ? inspection.byteSpan(header.span) : null,
                bindings: projectNativeEvents(events).map(({ path, bindingSpan, literalSpan }) =>
                    ({ path, binding_span: inspection.byteSpan(bindingSpan), literal_span: inspection.byteSpan(literalSpan) })),
            };
            break;
        case 'project-document':
            result = { events: adaptTypeScriptAssignmentEventsToPortableAes(events, {
                includeHeaders: true, headerMapping: 'revised',
            }).events };
            break;
        case 'project-body':
            result = { events: projectPortableEvents(events) };
            break;
        default:
            throw new Error(`Unsupported operation ${operation}`);
    }
    return response(result, undefined, inspection.warnings);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const request = JSON.parse(readFileSync(0, 'utf8'));
    const { protocol, case_id, capability } = request;
    if (protocol !== 'cts.protocol.v2') throw new Error(`Unsupported protocol ${protocol}`);
    process.stdout.write(JSON.stringify({ protocol, case_id, capability, ...exchange(request) }));
}
