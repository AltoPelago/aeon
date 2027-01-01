import { compile, type CompileResult } from '@altopelago/aeon-core';
import { finalizeJson, type FinalizeJsonResult } from '@altopelago/aeon-finalize';
import type { ReadAeonOptions, ReadAeonResult } from './index.js';

export function compileDocument(input: string, options: ReadAeonOptions): CompileResult {
  if (options.target !== undefined && options.compile?.target !== undefined && options.target !== options.compile.target) {
    throw new TypeError('Conflicting AEON grammar targets');
  }
  return compile(input, {
    ...(options.compile ?? {}),
    ...(options.target !== undefined ? { target: options.target } : {}),
  });
}

export function finalizeDocument(compiled: CompileResult, options: ReadAeonOptions): FinalizeJsonResult {
  const { header: supplied, ...finalize } = options.finalize ?? {};
  // Only historical callers may supply out-of-band header metadata.
  const header = compiled.header ?? (compiled.inspection ? undefined : supplied);
  return finalizeJson(compiled.events, { mode: 'strict', ...finalize, ...(header ? { header } : {}) });
}

// Namespace consumers can use valid events even if the JSON projection is lossy.
export function readConformingDocument(input: string, options: ReadAeonOptions): ReadAeonResult {
  const compiled = compileDocument(input, options);
  if (compiled.errors.length > 0) {
    const summary = compiled.errors.map((error) => `${error.code}: ${error.message}`).join('\n');
    throw new Error(`AEON compile failed with ${compiled.errors.length} error(s):\n${summary}`);
  }

  const claimError = compiled.inspection?.claimError;
  if (claimError) throw new Error(`AEON declared mode claim failed: ${claimError.code} at ${claimError.path}`);

  return { compile: compiled, finalized: finalizeDocument(compiled, options) };
}
