export interface CanonicalizeOptions {
  /** Report an advisory for CRLF or bare CR in decoded strings. Defaults to false. */
  warnNewlines?: boolean;
  /** Defaults to reference-safe-v1. lexical-v1 uses lexical ordering with the current grammar. */
  ordering?: 'lexical-v1' | 'reference-safe-v1';
  /** Distinct projected dependency edges; non-negative uint32. Default: 1,000,000. */
  maxOrderingEdges?: number;
  /** Authored/output metadata depth; non-negative uint32. Default: 1. */
  maxAttributeDepth?: number;
}

export interface CanonicalDiagnostic extends Omit<Diagnostic, 'phase'> {
  phase: string | null;
}

export interface CanonicalWarning {
  code: 'CANONICAL_NON_LF_NEWLINE';
  severity: 'warning';
  message: string;
  span: NonNullable<Diagnostic['span']>;
}

export interface CanonicalResult {
  text: string;
  errors: CanonicalDiagnostic[];
  warnings?: CanonicalWarning[];
}

export interface ProcessOptions {
  validationMode?: 'declared' | 'strict' | 'custom' | 'loose' | 'none';
  datatypePolicy?: 'reserved_only' | 'allow_custom';
  maxInputBytes?: number;
  maxEvents?: number;
  maxClarifierValues?: number;
  /** @deprecated Use maxClarifierValues. */
  maxSeparatorDepth?: number;
  maxAttributeDepth?: number;
  maxGenericDepth?: number;
  maxGenericArguments?: number;
  maxDatatypeComponents?: number;
  maxValueNestingDepth?: number;
  /** @deprecated Use maxValueNestingDepth. */
  maxNestingDepth?: number;
  maxPathDepth?: number;
  maxStringCodepoints?: number;
  maxKeySegmentCodepoints?: number;
  maxListItems?: number;
  maxTupleItems?: number;
  maxPathCharacters?: number;
  maxNumericLiteralCharacters?: number;
  maxStructuredCommentCharacters?: number;
  /** Skip JSON materialization and return Core compile events and diagnostics only. */
  finalize?: boolean;
  materializationMode?: 'all' | 'projected';
  finalizeScope?: 'payload' | 'header' | 'full';
  includePaths?: string[];
}

export interface TelexOptions {
  /** Trusted AEON-encoded common limits document; WASM performs no host file I/O. */
  limitsSource?: string;
  registeredFields?: string[];
  maxInputBytes?: number;
  maxLineBytes?: number;
  maxFieldsPerEvent?: number;
  maxEvents?: number;
  maxDecodedPayloadBytes?: number;
  maxPathDepth?: number;
  maxPathCharacters?: number;
  maxAttributeDepth?: number;
  maxValueNestingDepth?: number;
  maxStringCodepoints?: number;
  maxKeySegmentCodepoints?: number;
  maxListItems?: number;
  maxTupleItems?: number;
  maxGenericDepth?: number;
  maxGenericArguments?: number;
  maxClarifierValues?: number;
  maxDatatypeComponents?: number;
  finalizeMode?: 'strict' | 'loose';
  finalizeScope?: 'payload' | 'header' | 'full';
  maxMaterializedWeight?: number;
  maxReferenceDepth?: number;
}

export interface EffectiveTelexConfiguration {
  limitsId: string;
  limitsVersion: string;
  profileClaims: string[];
  telex: Required<Omit<TelexOptions,
    'limitsSource' | 'registeredFields' | 'finalizeMode' | 'finalizeScope' |
    'maxMaterializedWeight' | 'maxReferenceDepth'>>;
  finalization: {
    maxMaterializedWeight: number | null;
    maxReferenceDepth: number | null;
  };
  overridesApplied: boolean;
}

export interface TelexDiagnostic {
  code: string;
  message: string;
  record: number | null;
  path: string | null;
  field: string | null;
  firstRecord: number | null;
  requiredPath: string | null;
  counter: string | null;
  observed: number | null;
  limit: number | null;
}

export interface TelexValidationResult {
  valid: boolean;
  profile: string;
  diagnostics: TelexDiagnostic[];
  effectiveLimits?: EffectiveTelexConfiguration;
}

export interface MissingTelexPath {
  field?: 'header';
  path: string;
  requiredBy: string;
}

export interface TelexCompletenessResult {
  complete: boolean;
  missing: MissingTelexPath[];
  effectiveLimits?: EffectiveTelexConfiguration;
}

export interface TelexMaterializationResult {
  document: unknown;
  meta: NormalizedDiagnostics;
  effectiveLimits?: EffectiveTelexConfiguration;
}

export class TelexWasmError extends Error {
  readonly code: string;
  readonly line: number | null;
  readonly counter: string | null;
  readonly observed: number | null;
  readonly limit: number | null;

  constructor(details: {
    code?: string;
    line?: number | null;
    message?: string;
    counter?: string | null;
    observed?: number | null;
    limit?: number | null;
  }) {
    super(details.message ?? 'Telex WASM operation failed');
    this.name = 'TelexWasmError';
    this.code = details.code ?? 'TELEX_WASM_ERROR';
    this.line = details.line ?? null;
    this.counter = details.counter ?? null;
    this.observed = details.observed ?? null;
    this.limit = details.limit ?? null;
  }
}

export interface Position {
  line: number;
  column: number;
  offset: number;
}

export interface Span {
  start: Position;
  end: Position;
}

export interface Diagnostic {
  code: string;
  path: string | null;
  span: Span | null;
  phase: string;
  message: string;
}

export interface AnnotationTarget {
  kind: 'path' | 'unbound';
  path?: string;
  reason?: string;
}

export interface AnnotationRecord {
  kind: 'doc' | 'annotation' | 'hint' | 'structure' | 'profile' | 'instructions';
  form: 'line' | 'block';
  raw: string;
  span: Span;
  target: AnnotationTarget;
  placement: { after?: string; before?: string } | null;
}

export interface EventSummary {
  path: string;
  key: string;
  datatype: string | null;
  valueType: string;
  /** Intrinsic tag of a node occurrence, including an indexed node. */
  tag?: string;
  structuralId?: string;
  /** Header events are rooted at `$.<"aeon">`. */
  sourcePlane?: 'header';
}

export interface AeonStreamOptions extends Omit<
  ProcessOptions,
  'validationMode' | 'finalize' | 'materializationMode' | 'finalizeScope' | 'includePaths'
> {
  validationMode?: 'declared' | 'strict' | 'custom' | 'loose';
  /** Maximum events returned by one caller-pulled batch. Defaults to 256. */
  maxBatchEvents?: number;
  /** Maximum ready batches retained by WASM. Defaults to 2. */
  maxPendingBatches?: number;
}

export type AeonStreamState = 'accepting' | 'draining' | 'terminal-ready' | 'complete';

export interface AeonStreamProgress {
  state: Exclude<AeonStreamState, 'complete'>;
  /** False means the caller must pull output and retry the same operation. */
  accepted: boolean;
  pendingBatches: number;
  backpressured: boolean;
}

export interface AeonStreamBatch {
  /** Opaque identity local to this loaded JavaScript adapter. */
  streamId: string;
  sequence: number;
  firstEventIndex: number;
  events: EventSummary[];
}

export interface AeonStreamTerminal {
  streamId: string;
  status: 'accepted' | 'invalidated';
  reason: 'diagnostics' | 'cancelled' | null;
  eventCount: number | null;
  exposedEventCount: number;
  diagnostics: NormalizedDiagnostics;
  /** Convenience alias for diagnostics.errors. */
  errors: Diagnostic[];
  /** Convenience alias for diagnostics.warnings. */
  warnings: Diagnostic[];
}

export interface AeonStream {
  readonly id: string;
  state(): AeonStreamState;
  /** Raw bytes are canonical and may split UTF-8 scalars across calls. */
  push(chunk: Uint8Array | string): AeonStreamProgress;
  finish(): AeonStreamProgress;
  pullBatch(): AeonStreamBatch | null;
  cancel(): AeonStreamProgress;
  takeTerminal(): AeonStreamTerminal;
}

export interface NormalizedCanonical {
  text: string;
}

export interface NormalizedFinalized {
  document: unknown | null;
}

export interface NormalizedDiagnostics {
  errors: Diagnostic[];
  warnings: Diagnostic[];
}

export interface ProcessResult {
  engine: 'rust-wasm';
  ok: boolean;
  canonical: NormalizedCanonical;
  finalized: NormalizedFinalized;
  annotations: AnnotationRecord[];
  events: EventSummary[];
  diagnostics: NormalizedDiagnostics;
  /** Convenience alias for diagnostics.errors. */
  errors: Diagnostic[];
  /** Convenience alias for diagnostics.warnings. */
  warnings: Diagnostic[];
}

interface RustWasmProcessResult {
  canonical: string;
  finalized: unknown | null;
  annotations: AnnotationRecord[];
  events: EventSummary[];
  warnings: Diagnostic[];
  errors: Diagnostic[];
}

export interface HeaderProseOptions {
  readonly mode?: 'transport' | 'strict' | 'custom';
  readonly maxValueNestingDepth?: number;
}

export interface AeonWasmRuntime {
  canonicalizeHeaderProse(source: Uint8Array, options?: HeaderProseOptions): Uint8Array;
  gpCoveredBytes(source: Uint8Array, options?: HeaderProseOptions): Uint8Array;
  canonicalize(source: string, options?: CanonicalizeOptions): CanonicalResult;
  processAeon(source: string, options?: ProcessOptions): ProcessResult;
  createAeonStream(options?: AeonStreamOptions): AeonStream;
  validateTelex(source: string, options?: TelexOptions): TelexValidationResult;
  canonicalizeTelex(source: string, options?: TelexOptions): string;
  checkTelexCompleteness(source: string, options?: TelexOptions): TelexCompletenessResult;
  materializeTelex(source: string, options?: TelexOptions): TelexMaterializationResult;
}

interface GeneratedAeonWasmModule {
  canonical_header_prose(source: Uint8Array, mode?: string, depth?: number): Uint8Array;
  gp_covered_bytes(source: Uint8Array, mode?: string, depth?: number): Uint8Array;
  default: (initInput?: unknown) => Promise<unknown>;
  AeonStream: new (optionsJson: string) => GeneratedAeonStream;
  process_aeon(source: string, optionsJson: string): string;
  canonicalize_aeon(source: string, optionsJson: string): string;
  validate_telex(source: string, optionsJson: string): string;
  canonicalize_telex(source: string, optionsJson: string): string;
  check_telex_completeness(source: string, optionsJson: string): string;
  materialize_telex(source: string, optionsJson: string): string;
}

interface GeneratedAeonStream {
  state(): string;
  push(chunk: Uint8Array): string;
  pushString(chunk: string): string;
  finish(): string;
  pullBatch(): string;
  cancel(): string;
  takeTerminal(): string;
}

interface RustStreamBatch {
  sequence: number;
  firstEventIndex: number;
  events: EventSummary[];
}

interface RustStreamTerminal {
  status: 'accepted' | 'invalidated';
  reason: 'diagnostics' | 'cancelled' | null;
  eventCount: number | null;
  exposedEventCount: number;
  warnings: Diagnostic[];
  errors: Diagnostic[];
}

let runtimePromise: Promise<AeonWasmRuntime> | undefined;
let nextStreamId = 0;

export async function loadAeonWasm(initInput?: unknown): Promise<AeonWasmRuntime> {
  runtimePromise ??= loadGeneratedModule(initInput);
  return runtimePromise;
}

export async function canonicalizeHeaderProse(source: Uint8Array, options?: HeaderProseOptions): Promise<Uint8Array> {
  return (await loadAeonWasm()).canonicalizeHeaderProse(source, options);
}

export async function gpCoveredBytes(source: Uint8Array, options?: HeaderProseOptions): Promise<Uint8Array> {
  return (await loadAeonWasm()).gpCoveredBytes(source, options);
}

function outputBytes(
  emit: GeneratedAeonWasmModule['canonical_header_prose'], source: Uint8Array, options: HeaderProseOptions = {},
): Uint8Array {
  if (!(source instanceof Uint8Array)) throw new TypeError('AEON input must be a Uint8Array');
  const { mode, maxValueNestingDepth: depth } = options;
  if (mode !== undefined && !['strict', 'transport', 'custom'].includes(mode)) throw new TypeError('Unknown mode');
  if (depth !== undefined && (!Number.isInteger(depth) || depth < 0 || depth > 0xffff_ffff)) {
    throw new RangeError('maxValueNestingDepth must be a non-negative uint32 integer');
  }
  return emit(source, mode, depth);
}

export async function processAeon(
  source: string,
  options: ProcessOptions = {},
): Promise<ProcessResult> {
  const runtime = await loadAeonWasm();
  return runtime.processAeon(source, options);
}

/** Canonical-only operation. Defaults to reference-safe-v1. */
export async function canonicalize(
  source: string,
  options: CanonicalizeOptions = {},
): Promise<CanonicalResult> {
  const runtime = await loadAeonWasm();
  return runtime.canonicalize(source, options);
}

function canonicalOptions(options: CanonicalizeOptions): Required<CanonicalizeOptions> {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('canonical options must be an object');
  }
  for (const key of Object.keys(options)) {
    if (!['ordering', 'maxOrderingEdges', 'maxAttributeDepth', 'warnNewlines'].includes(key)) {
      throw new TypeError(`unknown canonical option ${key}`);
    }
  }
  // Snapshot once: inherited options/getters cannot differ from serialized data.
  const { ordering = 'reference-safe-v1', maxOrderingEdges = 1_000_000, maxAttributeDepth = 1, warnNewlines = false } = options;
  if (typeof warnNewlines !== 'boolean') {
    throw new TypeError('warnNewlines must be a boolean');
  }
  if (ordering !== 'lexical-v1' && ordering !== 'reference-safe-v1') {
    throw new RangeError('unknown canonical ordering');
  }
  for (const [name, value] of Object.entries({ maxOrderingEdges, maxAttributeDepth })) {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
      throw new RangeError(`${name} must be a non-negative uint32 integer`);
    }
  }
  return { ordering, maxOrderingEdges, maxAttributeDepth, warnNewlines };
}

export async function createAeonStream(
  options: AeonStreamOptions = {},
): Promise<AeonStream> {
  const runtime = await loadAeonWasm();
  return runtime.createAeonStream(options);
}

export async function validateTelex(
  source: string,
  options: TelexOptions = {},
): Promise<TelexValidationResult> {
  const runtime = await loadAeonWasm();
  return runtime.validateTelex(source, options);
}

export async function canonicalizeTelex(
  source: string,
  options: TelexOptions = {},
): Promise<string> {
  const runtime = await loadAeonWasm();
  return runtime.canonicalizeTelex(source, options);
}

export async function checkTelexCompleteness(
  source: string,
  options: TelexOptions = {},
): Promise<TelexCompletenessResult> {
  const runtime = await loadAeonWasm();
  return runtime.checkTelexCompleteness(source, options);
}

export async function materializeTelex(
  source: string,
  options: TelexOptions = {},
): Promise<TelexMaterializationResult> {
  const runtime = await loadAeonWasm();
  return runtime.materializeTelex(source, options);
}

async function loadGeneratedModule(initInput: unknown): Promise<AeonWasmRuntime> {
  let module: GeneratedAeonWasmModule;

  try {
    module = await import('../pkg/aeon_wasm.js') as GeneratedAeonWasmModule;
  } catch (error) {
    throw new Error(
      'AEON WASM package has not been built. Run `pnpm --filter @altopelago/aeon-wasm build:wasm` first.',
      { cause: error },
    );
  }

  await module.default({
    module_or_path: initInput ?? new URL('../pkg/aeon_wasm_bg.wasm', import.meta.url),
  });

  return {
    canonicalizeHeaderProse(source, options) {
      return outputBytes(module.canonical_header_prose, source, options);
    },
    gpCoveredBytes(source, options) {
      return outputBytes(module.gp_covered_bytes, source, options);
    },
    canonicalize(source: string, options: CanonicalizeOptions = {}): CanonicalResult {
      return JSON.parse(module.canonicalize_aeon(source, JSON.stringify(canonicalOptions(options)))) as CanonicalResult;
    },
    processAeon(source: string, options: ProcessOptions = {}): ProcessResult {
      return parseProcessResult(module.process_aeon(source, JSON.stringify(options)));
    },
    createAeonStream(options: AeonStreamOptions = {}): AeonStream {
      nextStreamId += 1;
      return new WasmAeonStream(
        `aeon-stream-${nextStreamId}`,
        new module.AeonStream(JSON.stringify(options)),
      );
    },
    validateTelex(source: string, options: TelexOptions = {}): TelexValidationResult {
      return parseTelexResult<TelexValidationResult>(
        invokeTelex(() => module.validate_telex(source, JSON.stringify(options))),
      );
    },
    canonicalizeTelex(source: string, options: TelexOptions = {}): string {
      return invokeTelex(() => module.canonicalize_telex(source, JSON.stringify(options)));
    },
    checkTelexCompleteness(source: string, options: TelexOptions = {}): TelexCompletenessResult {
      return parseTelexResult<TelexCompletenessResult>(
        invokeTelex(() => module.check_telex_completeness(source, JSON.stringify(options))),
      );
    },
    materializeTelex(source: string, options: TelexOptions = {}): TelexMaterializationResult {
      return parseTelexResult<TelexMaterializationResult>(
        invokeTelex(() => module.materialize_telex(source, JSON.stringify(options))),
      );
    },
  };
}

class WasmAeonStream implements AeonStream {
  readonly id: string;
  readonly #stream: GeneratedAeonStream;

  constructor(id: string, stream: GeneratedAeonStream) {
    this.id = id;
    this.#stream = stream;
  }

  state(): AeonStreamState {
    return this.#stream.state() as AeonStreamState;
  }

  push(chunk: Uint8Array | string): AeonStreamProgress {
    const json = typeof chunk === 'string'
      ? this.#stream.pushString(chunk)
      : this.#stream.push(chunk);
    return JSON.parse(json) as AeonStreamProgress;
  }

  finish(): AeonStreamProgress {
    return JSON.parse(this.#stream.finish()) as AeonStreamProgress;
  }

  pullBatch(): AeonStreamBatch | null {
    const batch = JSON.parse(this.#stream.pullBatch()) as RustStreamBatch | null;
    if (batch === null) return null;
    return {
      streamId: this.id,
      sequence: batch.sequence,
      firstEventIndex: batch.firstEventIndex,
      events: batch.events,
    };
  }

  cancel(): AeonStreamProgress {
    return JSON.parse(this.#stream.cancel()) as AeonStreamProgress;
  }

  takeTerminal(): AeonStreamTerminal {
    const raw = JSON.parse(this.#stream.takeTerminal()) as RustStreamTerminal;
    const errors = raw.errors.map(normalizeDiagnostic);
    const warnings = raw.warnings.map(normalizeDiagnostic);
    return {
      streamId: this.id,
      status: raw.status,
      reason: raw.reason,
      eventCount: raw.eventCount,
      exposedEventCount: raw.exposedEventCount,
      diagnostics: { errors, warnings },
      errors,
      warnings,
    };
  }
}

function invokeTelex(operation: () => string): string {
  try {
    return operation();
  } catch (error) {
    const message = typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : String(error);
    try {
      throw new TelexWasmError(JSON.parse(message) as ConstructorParameters<typeof TelexWasmError>[0]);
    } catch (parseError) {
      if (parseError instanceof TelexWasmError) throw parseError;
      throw new TelexWasmError({ message });
    }
  }
}

function parseTelexResult<Result>(json: string): Result {
  return JSON.parse(json) as Result;
}

function parseProcessResult(json: string): ProcessResult {
  return normalizeProcessResult(JSON.parse(json) as RustWasmProcessResult);
}

function normalizeProcessResult(raw: RustWasmProcessResult): ProcessResult {
  const errors = raw.errors.map(normalizeDiagnostic);
  const warnings = raw.warnings.map(normalizeDiagnostic);

  return {
    engine: 'rust-wasm',
    ok: errors.length === 0,
    canonical: { text: raw.canonical },
    finalized: { document: raw.finalized },
    annotations: raw.annotations.map(normalizeAnnotation),
    events: raw.events,
    diagnostics: { errors, warnings },
    errors,
    warnings,
  };
}

function normalizeDiagnostic(diagnostic: Diagnostic): Diagnostic {
  return {
    code: diagnostic.code,
    path: diagnostic.path ?? null,
    span: diagnostic.span ?? null,
    phase: diagnostic.phase,
    message: diagnostic.message,
  };
}

function normalizeAnnotation(annotation: AnnotationRecord): AnnotationRecord {
  return {
    kind: annotation.kind,
    form: annotation.form,
    raw: annotation.raw,
    span: annotation.span,
    target: annotation.target,
    placement: annotation.placement ?? null,
  };
}
