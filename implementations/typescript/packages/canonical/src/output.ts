import { inspectAeon, compileBytes, checkDocumentConformance, type CompileOptions, type CoreDiagnostic, type InspectedResult } from '@altopelago/aeon-core';
import { tokenize } from '@altopelago/aeon-lexer';
import type { Document } from '@altopelago/aeon-parser';
import { CanonicalOrderingError, referenceSafeOrders, reorderDocument } from './ordering.js';

export interface OutputOptions extends CompileOptions {
    readonly maxOrderingEdges?: number;
}

export interface OutputDiagnostic extends Omit<CoreDiagnostic, 'stage'> {
    readonly stage: CoreDiagnostic['stage'] | 'aes' | 'envelope' | 'canonical';
}

export type DocumentOutput = {
    readonly warnings: readonly OutputDiagnostic[];
} & (
    | { readonly ok: true; readonly nonLfStringSpan?: Document['span']; readonly text: string; readonly bytes: Uint8Array }
    | { readonly ok: false; readonly error: OutputDiagnostic }
);

export function failure(stage: OutputDiagnostic['stage'], code: string, path: string | null = null): DocumentOutput {
    return { ok: false, error: { stage, code, path, span: null }, warnings: [] };
}

// The GP envelope is a body-root binding, never a header field or a nested object.
function coveredDocument(document: Document, source: string): Document | null {
    const envelope = document.bindings.find(binding =>
        binding.key === 'aeon:envelope' && binding.datatype?.name === 'securityEnvelope');
    if (!envelope) return document;
    if (document.bindings.at(-1) !== envelope || envelope.value.type !== 'ObjectNode') return null;
    // A trailing binding separator is legal Core syntax but is not GP closure.
    const tokens = tokenize(source, { target: 'header-prose', includeComments: false }).tokens;
    if (tokens.at(-2)?.span.end.offset !== envelope.value.span.end.offset) return null;
    return { ...document, bindings: document.bindings.slice(0, -1) };
}

export function output(
    input: string | Uint8Array, options: OutputOptions, gp: boolean, render: (document: Document) => string,
): DocumentOutput {
    const original = typeof input === 'string' ? inspectAeon(input, options) : compileBytes(input, options);
    return outputFromInspection(original, options, render, gp ? input : undefined);
}

export function outputFromInspection(
    original: InspectedResult, options: OutputOptions, render: (document: Document) => string,
    gpSource?: string | Uint8Array,
): DocumentOutput {
    const error = checkDocumentConformance(original);
    const { warnings } = original.inspection;
    if (error) return { ok: false, error, warnings };
    const document = gpSource !== undefined ? coveredDocument(original.document!, typeof gpSource === 'string' ? gpSource
        : new TextDecoder('utf-8', { ignoreBOM: true }).decode(gpSource)) : original.document;
    if (!document) return failure('envelope', 'INVALID_GP_ENVELOPE');
    const limit = options.maxOrderingEdges ?? 1_000_000;
    if (!Number.isSafeInteger(limit) || limit < 0) return failure('canonical', 'CANONICAL_ORDERING_INVALID_OPTION');
    try {
        const orders = referenceSafeOrders(document, limit, document === original.document ? original.events : undefined);
        const text = render(reorderDocument(document, orders));
        // The source byte budget was checked at ingress. Layout can add whitespace.
        const { maxInputBytes: _inputLimit, ...replayOptions } = options;
        const replay = inspectAeon(text, replayOptions);
        if (checkDocumentConformance(replay)) return failure('canonical', 'CANONICAL_ORDERING_CONFLICT');
        return { ok: true, text, bytes: new TextEncoder().encode(text), warnings,
            ...(original.nonLfStringSpan && { nonLfStringSpan: original.nonLfStringSpan }) };
    } catch (cause) {
        if (cause instanceof CanonicalOrderingError) return failure('canonical', cause.code);
        if (cause instanceof RangeError) return failure('canonical', 'UNSAFE_MAX_NESTING_DEPTH');
        throw cause;
    }
}
