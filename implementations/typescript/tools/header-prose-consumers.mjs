/** Protocol v2 adapter. Always inspect the current source, even with prior evidence. */
import { readFileSync } from 'node:fs';
import { compile as compileProfile } from '../packages/profiles/dist/index.js';
import { inspectAeon, checkDocumentConformance } from '../packages/core/dist/index.js';
import { addAlternative, validateDocument, validateSchemaStream } from '../packages/aeos/dist/index.js';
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
function run({lane, operation, fixture: f}) {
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
        const result = compileProfile(f.source, {profile:'aeon.gp.profile.v1', target:'header-prose', effectiveMode:f.mode});
        if (result.meta?.errors?.length) return response(null, result.meta.errors[0].code);
        return response({bindings:project(result.aes).events.map(({path,datatype}) => ({path,datatype,kind:'binding'}))});
    }
    const doc = inspectAeon(f.source, {mode:f.mode, maxStringCodepoints:f.max_string_codepoints});
    const error = checkDocumentConformance(doc);
    if (error) return response(null, doc.errors[0]?.counter ?? error.code);
    const events = project(doc.events, {includeHeaders:true, headerMapping:'revised'}).events;
    if (lane === 'limits') return response({events});
    if (lane === 'inspect') return response({events, declared_mode:doc.inspection.declaredMode});
    if (!['finalize', 'finalize-map'].includes(lane)) throw new Error('Unknown consumer');
    const finalize = lane === 'finalize' ? finalizeJson : finalizeMap;
    const output = finalize(doc.events, {scope:f.options.scope, materialization:f.options.materialization,
        includePaths:f.options.include_paths, header:doc.header});
    if (output.meta?.errors?.length) return response(null,output.meta.errors[0].code);
    return response(lane === 'finalize' ? {document:output.document}
        : {entries:[...output.document.entries.values()].map(({path}) => ({path}))});
}
const request = JSON.parse(readFileSync(0,'utf8'));
const {protocol, case_id, capability} = request;
if (protocol !== 'cts.protocol.v2') throw new Error('Expected cts.protocol.v2');
process.stdout.write(JSON.stringify({protocol, case_id, capability, ...run(request)}));
