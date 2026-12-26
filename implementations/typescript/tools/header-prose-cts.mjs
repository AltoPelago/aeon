/** cts.protocol.v2 transport for the opt-in TypeScript I1 APIs. */
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { deepStrictEqual } from 'node:assert';
import { inspectAeon, compileBytes, AeonFrameReader, checkDocumentConformance } from '../packages/core/dist/index.js';
import {
    adaptTypeScriptAssignmentEventsToPortableAes, projectNativeEvents, projectPortableEvents,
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
    const options = { mode: fixture.mode, maxValueNestingDepth: fixture.max_value_nesting_depth };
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

export function exchange({ operation, fixture }) {
    switch (operation) {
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

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
    const request = JSON.parse(readFileSync(0, 'utf8'));
    const { protocol, case_id, capability } = request;
    if (protocol !== 'cts.protocol.v2') throw new Error(`Unsupported protocol ${protocol}`);
    process.stdout.write(JSON.stringify({ protocol, case_id, capability, ...exchange(request) }));
}
