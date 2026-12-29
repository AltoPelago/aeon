/** Protocol v2 adapter. Always inspect the current source, even with prior evidence. */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compile as compileProfile, createProfile, loadProfileContract } from '../packages/profiles/dist/index.js';
import { inspectAeon, checkDocumentConformance } from '../packages/core/dist/index.js';
import { validate, addAlternative, validateDocument, validateSchemaStream } from '../packages/aeos/dist/index.js';
import { adaptTypeScriptAssignmentEventsToPortableAes as project } from '../packages/aes/dist/index.js';
import { convertProse, validateAesEvents } from '../packages/aes/dist/index.js';
import { reconstructHeaderProse } from '../packages/canonical/dist/index.js';
import { finalizeJson, finalizeMap } from '../packages/finalize/dist/index.js';

function response(result, code) {
    return { ok: !code, errors: code ? [{ code }] : [], warnings: [], result };
}
function schema(stream, rules) {
    try {
        return validateSchemaStream(stream, { rules }).errors[0]?.code;
    } catch (error) {
        if (!error.code) throw error;
        return error.code;
    }
}
export function run({lane, operation, fixture: f}) {
    if (lane === 'value-semantics') {
        if (operation === 'equal') {
            const {left,right} = f;
            for (const event of [left,right]) validateAesEvents([event]);
            return [left,right].every(event => ['StringLiteral', 'ProseLiteral'].includes(event.kind))
                ? response({left,right,equal:left.value === right.value}) : response({left,right},'incompatible');
        }
        const event = {path:'$.message', kind:f.value.category === 'prose' ? 'ProseLiteral' : 'StringLiteral', value:f.value.value};
        if (operation === 'assign-prose') {
            const assigned = f.construct ? convertProse(event) : event;
            const ok = assigned.kind === 'ProseLiteral';
            return response({original:event.value,assigned:ok ? assigned.value : null}, ok ? undefined : 'incompatible');
        }
        if (operation !== 'emit-reparse') throw new Error(operation);
        const output = reconstructHeaderProse([event]);
        if (!output.ok) return response(null, 'invalid-value');
        const doc = inspectAeon(output.text);
        if (checkDocumentConformance(doc)) throw new Error('Reparse failed');
        return response({event:project(doc.events,{headerMapping:'revised'}).events[0]});
    }
    if (lane === 'aeos') {
        if (operation === 'constraints' || operation === 'guarantees') {
            const r = validate(f.aes, JSON.parse(f.schema_json), f.options);
            const diagnostics = items => items.map(({code, phase, path, span}) =>
                ({code, phase, path:path ?? null, span:span ?? null}));
            return {ok:r.ok, errors:diagnostics(r.errors), warnings:diagnostics(r.warnings),
                result:operation === 'guarantees' || !r.ok ? {guarantees:r.guarantees} : {}};
        }
        if (operation === 'compose') {
            const rule = addAlternative({path: f.path, constraints: f.initial}, f.alternative);
            return response({rule, accepted: f.samples.map(sample => !schema(sample, [rule]))});
        }
        if (operation === 'schema') return response({events:f.stream.events}, schema(f.stream, f.rules));
        if (operation !== 'document') throw new Error('Unknown AEOS operation');
        if (f.stream) return response({schema_checked:false}, 'unavailable');
        if (f.prior) inspectAeon(f.prior.source, {mode:f.prior.mode});
        const result = validateDocument(f.source, {rules:f.rules}, {mode:f.mode});
        return result.schemaChecked
            ? response({schema_checked:true}, result.validation.errors[0]?.code)
            : response({schema_checked:false, path:result.diagnostic.path}, result.diagnostic.code);
    }
    if (lane === 'profile') {
        const profile = operation === 'admission'
            ? createProfile(loadProfileContract(f.profile_contract, {target:'header-prose'}))
            : 'aeon.gp.profile.v1';
        if (operation === 'admission' && profile.id !== 'aeon.gp.profile.v1') throw new Error('Expected GP profile');
        const result = compileProfile(f.source, {profile, target:'header-prose', effectiveMode:f.mode,
            datatypePolicy:f.datatype_policy});
        const error = result.meta?.errors?.[0];
        if (operation === 'admission') {
            if (error) return {ok:false, errors:[{code:error.code, path:error.path ?? null}], warnings:[], result:null};
            return response({events:project(result.aes, {includeHeaders:true, headerMapping:'revised'}).events});
        }
        if (error) return response(null, error.code);
        return response({bindings:project(result.aes).events.map(({path,datatype}) => ({path,datatype,kind:'binding'}))});
    }
    const doc = inspectAeon(f.source, {mode:f.mode, maxStringCodepoints:f.max_string_codepoints,
        maxAttributeDepth:f.max_attribute_depth,
        datatypePolicy:f.datatype_policy});
    const error = checkDocumentConformance(doc);
    if (error) return response(null, doc.errors[0]?.counter ?? error.code);
    const events = project(doc.events, {includeHeaders:true, headerMapping:'revised'}).events;
    if (lane === 'inspect' && operation === 'modes') {
        return response({events, declared_mode:doc.inspection.declaredMode, effective_mode:doc.inspection.effectiveMode});
    }
    if (lane === 'limits') return response({events});
    if (lane === 'inspect') return response({events, declared_mode:doc.inspection.declaredMode});
    if (!['finalize', 'finalize-map'].includes(lane)) throw new Error('Unknown consumer');
    const finalize = lane === 'finalize' ? finalizeJson : finalizeMap;
    const output = finalize(doc.events, {scope:f.options.scope, materialization:f.options.materialization,
        includePaths:f.options.include_paths, header:doc.header, mode:f.options.mode,
        maxMaterializedWeight:f.options.max_materialized_weight});
    if (lane === 'finalize' && operation === 'materialize') {
        const issues = items => (items ?? []).map(({code,path}) => ({code, path:path ?? null}));
        const errors = issues(output.meta?.errors);
        return {ok:errors.length === 0, result:{document:output.document}, errors, warnings:issues(output.meta?.warnings)};
    }
    if (output.meta?.errors?.length) return response(null,output.meta.errors[0].code);
    return response(lane === 'finalize' ? {document:output.document}
        : {entries:[...output.document.entries.values()].map(({path}) => ({path}))});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const request = JSON.parse(readFileSync(0,'utf8'));
    const {protocol, case_id, capability} = request;
    if (protocol !== 'cts.protocol.v2') throw new Error('Expected cts.protocol.v2');
    process.stdout.write(JSON.stringify({protocol, case_id, capability, ...run(request)}));
}
