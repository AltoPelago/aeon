import { validateTelexRecords } from './telex.js';
import { inspectAeon, checkDocumentConformance, type CompileOptions, type CoreDiagnostic } from '@altopelago/aeon-core';
import { decodeFilm2, decodeTelex2, importAesEvents, type AesStream, type EventOptions, type Film2Options } from '@altopelago/aeon-aes';
import { validate, type ValidateOptions } from './validate.js';
import type { ConstraintsV1, SchemaRule, SchemaV1 } from './types/schema.js';
import type { ResultEnvelope } from './types/envelope.js';

export type DocumentValidation =
    | { readonly schemaChecked: false; readonly diagnostic: CoreDiagnostic }
    | { readonly schemaChecked: true; readonly validation: ResultEnvelope };

/** Inspect the supplied source on every call. Earlier checks of other inputs
 * or an effective-mode success do not certify the document's own claim. */
export function validateDocument(
    source: string, schema: SchemaV1, compile: CompileOptions = {}, options: ValidateOptions = {},
): DocumentValidation {
    const result = inspectAeon(source, compile);
    const diagnostic = checkDocumentConformance(result);
    if (diagnostic) return { schemaChecked: false, diagnostic };
    return { schemaChecked: true, validation: validate(result.events, schema, options) };
}

/** Validate the stream before applying schema rules to the two native planes.
 * This entry point cannot certify source conformance. */
export function validateSchemaStream(
    stream: AesStream, schema: SchemaV1, options: ValidateOptions = {}, limits: EventOptions = {},
): ResultEnvelope {
    const native = importAesEvents(stream, { nodes: 'tagged', ...limits });
    return validateTelexRecords(native.events, schema, options);
}

/** Decode exactly the host-selected carrier. Neither parsing nor schema
 * success is evidence of the original AEON document's conformance. */
export function validateCarrier(
    input: Uint8Array, carrier: 'telex2' | 'film2', schema: SchemaV1,
    options: ValidateOptions = {}, limits: EventOptions & Film2Options = {},
): { validation: ResultEnvelope; stream?: AesStream } {
    const selected = { nodes: 'tagged' as const, ...limits };
    let stream: AesStream;
    switch (carrier) {
        case 'telex2': stream = decodeTelex2(input, selected); break;
        case 'film2': stream = decodeFilm2(input, selected); break;
        default: throw new TypeError('Unsupported carrier');
    }
    const validation = validateSchemaStream(stream, schema, options, selected);
    return validation.ok ? { stream, validation } : { validation };
}

/** Introduce alternatives without lifting the first declaration onto siblings. */
export function addAlternative(rule: SchemaRule, alternative: ConstraintsV1): SchemaRule {
    const { required, find_at_least, find_at_most, attributes, closed_attributes, any_of, ...first } = rule.constraints;
    const common = {
        ...(required !== undefined && { required }),
        ...(find_at_least !== undefined && { find_at_least }),
        ...(find_at_most !== undefined && { find_at_most }),
        ...(attributes !== undefined && { attributes }),
        ...(closed_attributes !== undefined && { closed_attributes }),
    };
    const constraints = any_of
        ? { ...rule.constraints, any_of: [...any_of, alternative] }
        : { ...common, any_of: [first, alternative] };
    return { ...rule, constraints };
}
