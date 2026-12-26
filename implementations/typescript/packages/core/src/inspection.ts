import { resolveDeclaredMode, enforceMode, ModeEnforcementError, type Mode, type AssignmentEvent } from '@altopelago/aeon-aes';
import type { Header, Document } from '@altopelago/aeon-parser';
import type { Span } from '@altopelago/aeon-lexer';
import type { AEONError, AEONWarning, CompileOptions, CompileResult } from './index.js';

export type OffsetRange = readonly [number, number];
export interface CoreDiagnostic {
    readonly stage: 'input' | 'syntax' | 'structure' | 'reference' | 'declaration' | 'presence'
        | 'policy' | 'family' | 'value' | 'capability' | 'claim';
    readonly code: string;
    readonly path: string | null;
    readonly span: OffsetRange | null;
}

export class SourceInputError extends Error {
    constructor(readonly code: 'INVALID_UTF8' | 'INVALID_UNICODE_SCALAR', readonly range: OffsetRange) {
        super(code === 'INVALID_UTF8' ? 'Invalid UTF-8 sequence' : 'Unpaired UTF-16 surrogate');
    }
}

export interface CoreInspection {
    /** Exact UTF-8 of the accepted host text, including BOM and line endings. */
    sourceBytes(): Uint8Array;
    readonly formatId: string | null;
    readonly headerPresent: boolean | null;
    readonly declaredMode: Mode | null;
    readonly effectiveMode: Mode | null;
    readonly modeSource: 'external' | 'declared' | 'default' | null;
    readonly version: string | null;
    readonly versionSupport: 'undiscovered' | 'absent' | 'invalid' | 'supported' | 'unsupported';
    readonly claim: 'absent' | 'unchecked' | 'verified' | 'failed';
    readonly claimError: CoreDiagnostic | null;
    readonly diagnostics: readonly CoreDiagnostic[];
    readonly warnings: readonly CoreDiagnostic[];
    /** Native AST ranges remain UTF-16 indexes. Convert on the original source, including any BOM. */
    byteSpan(span: Span): OffsetRange;
}

export interface InspectedResult extends CompileResult {
    readonly inspection: CoreInspection;
    /** Retain authored heads for validated output and GP exclusion. */
    readonly document?: Document;
}

function scalarWidth(scalar: string): number {
    const cp = scalar.codePointAt(0)!;
    return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
}

/** Preserve authored declarations even when policy overrides them or verification fails. */
export class InspectionState implements CoreInspection {
    formatId: string | null = null;
    headerPresent: boolean | null = null;
    declaredMode: Mode | null = null;
    effectiveMode: Mode | null = null;
    modeSource: CoreInspection['modeSource'] = null;
    version: string | null = null;
    versionSupport: CoreInspection['versionSupport'] = 'undiscovered';
    claim: CoreInspection['claim'] = 'absent';
    claimError: CoreDiagnostic | null = null;
    diagnostics: CoreDiagnostic[] = [];
    warnings: CoreDiagnostic[] = [];
    #offsets?: Uint32Array;
    readonly #source: string;

    constructor(source: string) { this.#source = source; }

    sourceBytes(): Uint8Array {
        if (this.diagnostics.some(({ stage }) => stage === 'input')) throw new TypeError('Source unavailable for invalid input');
        return new TextEncoder().encode(this.#source);
    }

    byteLength(): number {
        let bytes = 0;
        for (const scalar of this.#source) bytes += scalarWidth(scalar);
        return bytes;
    }

    byteSpan(span: Span): OffsetRange {
        if (!this.#offsets) {
            this.#offsets = new Uint32Array(this.#source.length + 1);
            let i = 0;
            let bytes = 0;
            for (const scalar of this.#source) {
                bytes += scalarWidth(scalar);
                i += scalar.length;
                this.#offsets[i] = bytes;
            }
        }
        return [this.#offsets[span.start.offset]!, this.#offsets[span.end.offset]!];
    }

    resolve(header: Header | null, options: CompileOptions): ModeEnforcementError | null {
        this.headerPresent = header !== null;
        const declared = resolveDeclaredMode(header);
        if (declared instanceof ModeEnforcementError) return declared;
        this.declaredMode = declared;
        this.effectiveMode = options.mode ?? declared ?? 'transport';
        this.modeSource = options.mode ? 'external' : declared ? 'declared' : 'default';
        if (declared) this.claim = 'unchecked';
        if (!header?.fields.has('version')) this.versionSupport = 'absent';
        return null;
    }

    observeVersion(header: Header | null, failure: ModeEnforcementError | undefined, warnings: AEONWarning[]): void {
        const field = header?.bindings.find(binding => binding.key === 'version');
        if (!field || (failure && failure.span.start.offset < field.span.end.offset)) return;
        const version = field.value;
        if (version?.type === 'SeparatorLiteral') {
            this.version = version.value;
            this.versionSupport = this.version === '1.0' ? 'supported' : 'unsupported';
            if (this.versionSupport === 'unsupported') {
                const path = '$.<"aeon">.version';
                const code = 'UNSUPPORTED_VERSION';
                warnings.push({ code, path, message: `Unsupported version ${this.version}` });
                this.warnings.push({ stage: 'capability', code, path, span: this.byteSpan(version.span) });
            }
        }
    }

    verify(events: readonly AssignmentEvent[], header: Header | null): void {
        if (this.declaredMode) {
            // No external policy is permitted to vouch for the authored claim.
            const error = enforceMode(events, header, { target: 'header-prose', mode: this.declaredMode }).errors[0];
            this.claim = error ? 'failed' : 'verified';
            this.claimError = error ? { ...this.diagnostic(error), stage: 'claim' } : null;
        }
    }

    diagnostic(error: AEONError): CoreDiagnostic {
        const path = 'sourcePath' in error ? error.sourcePath : 'path' in error ? error.path ?? null : null;
        const span = error instanceof SourceInputError ? error.range : 'span' in error ? this.byteSpan(error.span) : null;
        const code = error.code;
        let stage: CoreDiagnostic['stage'] = 'syntax';
        if (error instanceof SourceInputError || code === 'INPUT_SIZE_EXCEEDED') stage = 'input';
        else if ('sourcePath' in error) stage = 'reference';
        else if (code.startsWith('DUPLICATE_') || code.endsWith('_EXCEEDED') || code === 'HEADER_CONFLICT') stage = 'structure';
        else if (code === 'INVALID_MODE' || (path === '$.<"aeon">.mode' && code === 'DATATYPE_LITERAL_MISMATCH')) stage = 'declaration';
        else if (code.startsWith('UNTYPED_')) stage = 'presence';
        else if (code === 'INVALID_VERSION' || code === 'INVALID_PROFILE') stage = 'value';
        else if (code === 'DATATYPE_LITERAL_MISMATCH') stage = 'family';
        else if (error instanceof ModeEnforcementError) stage = 'policy';
        return { stage, code, path, span };
    }

    finish(result: CompileResult): InspectedResult {
        this.diagnostics = result.errors.map(error => this.diagnostic(error));
        if (this.diagnostics.some(error => error.code === 'INVALID_VERSION')) this.versionSupport = 'invalid';
        return { ...result, inspection: this };
    }
}

/** Default pre-schema gate. A permissive inspection alone does not certify the document. */
export function checkDocumentConformance(result: InspectedResult): CoreDiagnostic | null {
    return result.inspection.diagnostics[0] ?? result.inspection.claimError;
}
