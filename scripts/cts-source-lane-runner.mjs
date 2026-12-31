#!/usr/bin/env node
/**
 * Purpose: run source-lane CTS suites against a CLI SUT with normalized output.
 * Run from: repo root.
 * Example:
 *   node ./scripts/cts-source-lane-runner.mjs --sut ./implementations/typescript/packages/cli/dist/main.js --cts ./cts/core/v1/core-cts.v1.snapshot-0.5.json --lane core
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { readFrozenNodeModelSuite } from './cts-carrier-inputs.mjs';
import { normalizeDatatype } from './cts-datatype.mjs';
import { getAeoniteCtsRoot, getAeoniteSpecsRoot, resolveCTSPath } from './repo-paths.mjs';

function parseArgs(argv) {
  const out = { legacySource: false, sut: '', cts: '', lane: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--sut' && i + 1 < argv.length) out.sut = argv[++i];
    else if (a === '--legacy-source') out.legacySource = true;
    else if (a === '--cts' && i + 1 < argv.length) out.cts = argv[++i];
    else if (a === '--lane' && i + 1 < argv.length) out.lane = argv[++i];
  }
  return out;
}

function fail(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(3);
}

function normalizeSpan(span) {
  if (!span || typeof span !== 'object') return null;
  const start = span.start?.offset;
  const end = span.end?.offset;
  if (typeof start !== 'number' || typeof end !== 'number') return null;
  return [start, end];
}

function normalizeDiagnostics(errors) {
  if (!Array.isArray(errors)) return [];
  return errors.map((e) => ({
    code: String(e?.code ?? ''),
    path: e?.path == null ? null : normalizePath(String(e.path)),
    phase: e?.phase ?? e?.phaseLabel ?? null,
    span: normalizeSpan(e?.span),
  }));
}

function normalizeFinalizeDiagnostics(meta, key) {
  const entries = meta && typeof meta === 'object' ? meta[key] : null;
  if (!Array.isArray(entries)) return [];
  return entries.map((e) => ({
    code: String(e?.code ?? ''),
    path: e?.path == null ? null : normalizePath(String(e.path)),
    phase: e?.phase ?? e?.phaseLabel ?? null,
    span: normalizeSpan(e?.span),
    message: typeof e?.message === 'string' ? e.message : '',
  }));
}

function normalizeCoreBindings(events) {
  if (!Array.isArray(events)) return [];
  const eventByPath = new Map(
    events
      .filter((e) => e && typeof e === 'object')
      .map((e) => [normalizePath(String(e?.path ?? '')), e]),
  );
  return events
    .filter((e) => !isNodeChildProjection(e, eventByPath))
    .map((e) => ({
    path: normalizePath(String(e?.path ?? '')),
    datatype: typeof e?.datatype === 'string' ? normalizeDatatype(e.datatype) : null,
    kind: 'binding',
    }));
}

function isNodeChildProjection(event, eventByPath) {
  const path = normalizePath(String(event?.path ?? ''));
  const match = path.match(/^(.*)\[(\d+)\]$/);
  if (!match) return false;
  const parent = eventByPath.get(match[1]);
  return parent?.value?.type === 'NodeLiteral';
}

function normalizeAesEvents(events) {
  if (!Array.isArray(events)) return [];
  const eventByPath = new Map(
    events
      .filter((e) => e && typeof e === 'object')
      .map((e) => [normalizePath(String(e?.path ?? '')), e]),
  );
  return events
    .filter((e) => !isNodeChildProjection(e, eventByPath))
    .map((e) => ({
    path: typeof e?.path === 'string' ? normalizePath(e.path) : null,
    header: typeof e?.header === 'string' ? normalizePath(e.header) : null,
    identity:
      typeof e?.identity === 'string'
        ? e.identity
        : typeof e?.structuralId === 'string'
          ? e.structuralId
          : typeof e?.structural_id === 'string'
            ? e.structural_id
            : null,
    datatype: typeof e?.datatype === 'string' ? normalizeDatatype(e.datatype) : null,
    value_kind:
      typeof e?.kind === 'string'
        ? e.kind
        : typeof e?.value?.type === 'string'
          ? e.value.type
          : null,
    value:
      typeof e?.kind === 'string' && typeof e?.value === 'string'
        ? e.value
        : e?.value?.type === 'SymbolicLiteral' && typeof e.value.value === 'string'
          ? e.value.value
          : null,
    reference:
      e?.kind === 'CloneReference' || e?.kind === 'PointerReference'
        ? (typeof e?.value === 'string' ? normalizePath(e.value) : null)
        : e?.value?.type === 'CloneReference' || e?.value?.type === 'PointerReference'
          ? (typeof e.value.path === 'string' ? normalizePath(e.value.path) : (e.value.path ?? null))
          : null,
    origin: typeof e?.origin === 'string' ? e.origin : null,
    span:
      typeof e?.span === 'string'
        ? e.span
        : normalizeSpan(e?.span) === null
          ? null
          : normalizeSpan(e.span).join(':'),
    }));
}

function normalizeSansaBindings(events) {
  if (!Array.isArray(events)) return [];
  return events
    .filter((e) => e && typeof e === 'object')
    .map((e) => ({
      path: normalizePath(String(e?.path ?? '')),
      datatype: typeof e?.datatype === 'string' ? normalizeDatatype(e.datatype) : null,
      value_type: typeof e?.value?.type === 'string' ? e.value.type : null,
      canonical:
        typeof e?.value?.canonical === 'string'
          ? e.value.canonical
          : typeof e?.value?.address?.canonical === 'string'
            ? e.value.address.canonical
            : typeof e?.value?.value === 'string'
              ? e.value.value
              : null,
    }));
}

function normalizePath(value) {
  let normalized = value.trim();
  normalized = normalized.replace(/\$\.\[/g, '$[');
  normalized = normalized.replace(/\[\$"([^"\\]*(?:\\.[^"\\]*)*)"\]/g, (_m, key) => `["${encodeQuotedPathKey(decodeQuotedPathKey(key))}"]`);
  normalized = normalized.replace(/\$\["([^"\\]*(?:\\.[^"\\]*)*)"\]/g, (_m, key) => {
    const decoded = decodeQuotedPathKey(key);
    return isIdentifier(decoded) ? `$.${decoded}` : `$["${encodeQuotedPathKey(decoded)}"]`;
  });
  normalized = normalized.replace(/\.\["([^"\\]*(?:\\.[^"\\]*)*)"\]/g, (_m, key) => {
    const decoded = decodeQuotedPathKey(key);
    return isIdentifier(decoded) ? `.${decoded}` : `.["${encodeQuotedPathKey(decoded)}"]`;
  });
  normalized = normalized.replace(/\[(\d+)\]/g, (_m, digits) => `[${String(Number(digits))}]`);
  return normalized;
}

function isIdentifier(value) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

function decodeQuotedPathKey(value) {
  try {
    return JSON.parse(`"${value}"`);
  } catch {
    return value;
  }
}

function encodeQuotedPathKey(value) {
  return JSON.stringify(value).slice(1, -1);
}

function compareExpectedDiagnostics(expected, actual) {
  const failures = [];
  const used = new Set();
  for (const exp of expected ?? []) {
    const idx = actual.findIndex((a, i) => {
      if (used.has(i)) return false;
      if (String(a.code) !== String(exp.code)) return false;
      if ('path' in exp) {
        if ((a.path ?? null) !== (exp.path == null ? null : normalizePath(String(exp.path)))) return false;
      }
      if ('phase' in exp && exp.phase != null && (a.phase ?? null) !== exp.phase) return false;
      if ('phaseLabel' in exp && exp.phaseLabel != null && (a.phase ?? null) !== exp.phaseLabel) return false;
      return true;
    });
    if (idx < 0) {
      failures.push(`Missing expected diagnostic ${String(exp.code)} at ${String(exp.path)}`);
      continue;
    }
    used.add(idx);
    if (exp.span) {
      const got = actual[idx]?.span ?? null;
      if (!got || got[0] !== exp.span[0] || got[1] !== exp.span[1]) {
        failures.push(`Span mismatch for ${String(exp.code)} at ${String(exp.path)}`);
      }
    }
  }
  return failures;
}

function compareExpectedArray(expected, actual, label) {
  const failures = [];
  if (!Array.isArray(expected)) return failures;
  if (actual.length !== expected.length) {
    failures.push(`${label} length mismatch: expected ${expected.length}, got ${actual.length}`);
    return failures;
  }
  for (let i = 0; i < expected.length; i += 1) {
    const exp = expected[i];
    const got = actual[i];
    for (const k of Object.keys(exp)) {
      const ev = (k === 'path' || k === 'header' || k === 'reference') && typeof exp[k] === 'string'
        ? normalizePath(exp[k])
        : k === 'datatype' && typeof exp[k] === 'string'
          ? normalizeDatatype(exp[k])
        : exp[k];
      const gv = (k === 'path' || k === 'header' || k === 'reference') && typeof got?.[k] === 'string'
        ? normalizePath(got[k])
        : k === 'datatype' && typeof got?.[k] === 'string'
          ? normalizeDatatype(got[k])
        : got?.[k];
      if (JSON.stringify(ev) !== JSON.stringify(gv)) {
        failures.push(`${label}[${i}].${k} mismatch: expected ${JSON.stringify(ev)}, got ${JSON.stringify(gv)}`);
      }
    }
  }
  return failures;
}

function normalizePathsDeep(value, keyHint = null) {
  if (Array.isArray(value)) {
    return value.map((entry) => normalizePathsDeep(entry, keyHint));
  }
  if (!value || typeof value !== 'object') {
    if ((keyHint === 'path' || keyHint === 'reference') && typeof value === 'string') {
      return normalizePath(value);
    }
    return value;
  }
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = normalizePathsDeep(entry, key);
  }
  return out;
}

function compareExpectedSubset(expected, actual, label) {
  const failures = [];

  function visit(exp, got, pathLabel) {
    if (Array.isArray(exp)) {
      if (!Array.isArray(got)) {
        failures.push(`${pathLabel} mismatch: expected array, got ${JSON.stringify(got)}`);
        return;
      }
      if (got.length !== exp.length) {
        failures.push(`${pathLabel} length mismatch: expected ${exp.length}, got ${got.length}`);
        return;
      }
      for (let i = 0; i < exp.length; i += 1) {
        visit(exp[i], got[i], `${pathLabel}[${i}]`);
      }
      return;
    }
    if (exp && typeof exp === 'object') {
      if (!got || typeof got !== 'object' || Array.isArray(got)) {
        failures.push(`${pathLabel} mismatch: expected object, got ${JSON.stringify(got)}`);
        return;
      }
      for (const key of Object.keys(exp)) {
        visit(exp[key], got[key], `${pathLabel}.${key}`);
      }
      return;
    }
    const normalizedExp = normalizePathsDeep(exp, pathLabel.split('.').at(-1) ?? null);
    const normalizedGot = normalizePathsDeep(got, pathLabel.split('.').at(-1) ?? null);
    if (JSON.stringify(normalizedExp) !== JSON.stringify(normalizedGot)) {
      failures.push(`${pathLabel} mismatch: expected ${JSON.stringify(normalizedExp)}, got ${JSON.stringify(normalizedGot)}`);
    }
  }

  visit(expected, actual, label);
  return failures;
}

function stableJson(value) {
  return JSON.stringify(sortObjectKeys(value));
}

function sortObjectKeys(value) {
  if (Array.isArray(value)) {
    return value.map(sortObjectKeys);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortObjectKeys(value[key])]),
  );
}

function mergeObjects(base, overlay) {
  if (!base || typeof base !== 'object' || Array.isArray(base)) return overlay;
  if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) return overlay ?? base;
  const merged = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    merged[key] = key in merged ? mergeObjects(merged[key], value) : value;
  }
  return merged;
}

function renderAeonValue(value, indent = 0) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  if (Array.isArray(value)) {
    const padding = ' '.repeat(indent + 2);
    return `[\n${value.map((entry) => `${padding}${renderAeonValue(entry, indent + 2)}`).join('\n')}\n${' '.repeat(indent)}]`;
  }
  if (value && typeof value === 'object') {
    const padding = ' '.repeat(indent + 2);
    return `{\n${Object.entries(value).map(([key, entry]) => `${padding}${key} = ${renderAeonValue(entry, indent + 2)}`).join('\n')}\n${' '.repeat(indent)}}`;
  }
  fail(`Unsupported CTS limits value: ${JSON.stringify(value)}`);
}

function renderLimitsFile(limits) {
  return Object.entries(limits)
    .map(([key, value]) => `${key} = ${renderAeonValue(value)}`)
    .join('\n\n') + '\n';
}

async function runInspect({ legacySource, sutPath, source, mode, datatypePolicy, rich, portableAes, sourceProvenance, includeHeaders, maxAttributeDepth, maxSeparatorDepth, maxGenericDepth, maxEvents, limits }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeon-cts-source-'));
  const file = path.join(dir, 'input.aeon');
  fs.writeFileSync(file, source, 'utf8');

  const isJs = sutPath.endsWith('.js') || sutPath.endsWith('.mjs') || sutPath.endsWith('.cjs');
  const command = isJs ? process.execPath : sutPath;
  const args = isJs ? [sutPath, 'inspect', file, '--json'] : ['inspect', file, '--json'];
  if (legacySource) args.push('--target', 'legacy');
  if (limits) {
    const limitsFile = path.join(dir, 'limits.aeon');
    fs.writeFileSync(limitsFile, renderLimitsFile(limits), 'utf8');
    args.push('--limits-file', limitsFile);
  }
  if (mode === 'transport') args.push('--transport');
  else if (mode === 'strict') args.push('--strict');
  if (rich) args.push('--rich');
  if (portableAes) args.push('--portable-aes');
  if (sourceProvenance) args.push('--source-provenance');
  if (includeHeaders) args.push('--include-headers');
  if (datatypePolicy) args.push('--datatype-policy', datatypePolicy);
  if (Number.isInteger(maxAttributeDepth)) args.push('--max-attribute-depth', String(maxAttributeDepth));
  if (Number.isInteger(maxSeparatorDepth)) args.push('--max-separator-depth', String(maxSeparatorDepth));
  if (Number.isInteger(maxGenericDepth)) args.push('--max-generic-depth', String(maxGenericDepth));
  if (Number.isInteger(maxEvents)) args.push('--max-events', String(maxEvents));

  const { stdout, stderr, code } = await spawnCaptured(command, args, { trimStdout: true });

  fs.rmSync(dir, { recursive: true, force: true });

  try {
    return { ok: true, parse: JSON.parse(stdout), stderr, code };
  } catch {
    const inputLimit = stderr.match(/Input size (\d+) bytes exceeds configured limit(?: of)? (\d+) bytes/u);
    if (code !== 0 && inputLimit) {
      return {
        ok: true,
        parse: {
          events: [],
          errors: [{
            code: 'INPUT_SIZE_EXCEEDED',
            path: '$',
            message: inputLimit[0],
          }],
        },
        stderr,
        code,
      };
    }
    if (code !== 0) {
      return { ok: false, parse: null, stderr: `${stderr}\nSUT exited ${code} without valid JSON envelope`, code };
    }
    return { ok: false, parse: null, stderr: `${stderr}\nInvalid JSON: ${stdout}`, code };
  }
}

async function runFinalize({ legacySource, sutPath, source, mode, datatypePolicy, scope, materialization, includePaths, outputMode, limits }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeon-cts-finalize-'));
  const file = path.join(dir, 'input.aeon');
  fs.writeFileSync(file, source, 'utf8');

  const isJs = sutPath.endsWith('.js') || sutPath.endsWith('.mjs') || sutPath.endsWith('.cjs');
  const command = isJs ? process.execPath : sutPath;
  const formatFlag = outputMode === 'map' ? '--map' : '--json';
  const args = isJs ? [sutPath, 'finalize', file, formatFlag] : ['finalize', file, formatFlag];
  if (legacySource) args.push('--target', 'legacy');
  if (limits) {
    const limitsFile = path.join(dir, 'limits.aeon');
    fs.writeFileSync(limitsFile, renderLimitsFile(limits), 'utf8');
    args.push('--limits-file', limitsFile);
  }
  if (mode === 'transport') {
    args.push('--transport', '--loose');
  } else {
    args.push('--strict');
  }
  if (datatypePolicy) args.push('--datatype-policy', datatypePolicy);
  if (scope) args.push('--scope', scope);
  if (materialization === 'projected') {
    args.push('--projected');
    for (const includePath of includePaths ?? []) {
      args.push('--include-path', includePath);
    }
  }

  const { stdout, stderr, code } = await spawnCaptured(command, args, { trimStdout: true });

  fs.rmSync(dir, { recursive: true, force: true });

  try {
    return { ok: true, parse: JSON.parse(stdout), stderr, code };
  } catch {
    if (code !== 0) {
      return { ok: false, parse: null, stderr: `${stderr}\nSUT exited ${code} without valid JSON envelope`, code };
    }
    return { ok: false, parse: null, stderr: `${stderr}\nInvalid JSON: ${stdout}`, code };
  }
}

async function runTelexMaterialize({ sutPath, telex, scope }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeon-cts-telex-materialize-'));
  const file = path.join(dir, 'input.telex.aes');
  fs.writeFileSync(file, telex, 'utf8');

  const isJs = sutPath.endsWith('.js') || sutPath.endsWith('.mjs') || sutPath.endsWith('.cjs');
  const command = isJs ? process.execPath : sutPath;
  const args = isJs
    ? [sutPath, 'telex', 'materialize', file, '--scope', scope]
    : ['telex', 'materialize', file, '--scope', scope];
  const { stdout, stderr, code } = await spawnCaptured(command, args, { trimStdout: true });

  fs.rmSync(dir, { recursive: true, force: true });

  try {
    return { ok: true, parse: JSON.parse(stdout), stderr, code };
  } catch {
    if (code !== 0) {
      return { ok: false, parse: null, stderr: `${stderr}\nSUT exited ${code} without valid JSON envelope`, code };
    }
    return { ok: false, parse: null, stderr: `${stderr}\nInvalid JSON: ${stdout}`, code };
  }
}

async function runFmt({ legacySource, sutPath, source, maxValueNestingDepth }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aeon-cts-fmt-'));
  const file = path.join(dir, 'input.aeon');
  fs.writeFileSync(file, source, 'utf8');

  const isJs = sutPath.endsWith('.js') || sutPath.endsWith('.mjs') || sutPath.endsWith('.cjs');
  const command = isJs ? process.execPath : sutPath;
  const args = isJs ? [sutPath, 'fmt', file] : ['fmt', file];
  if (legacySource) args.push('--target', 'legacy');
  if (maxValueNestingDepth !== undefined) {
    args.push('--max-value-nesting-depth', String(maxValueNestingDepth));
  }

  const { stdout, stderr, code } = await spawnCaptured(command, args);

  fs.rmSync(dir, { recursive: true, force: true });

  if (code === 0) return { ok: true, text: stdout, stderr, errors: [] };

  const errors = [];
  const outputLines = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    const match = /^(.*?)(?:\s+\[([A-Z0-9_]+)\])(?:\s+path=(\S+))?(?:\s+span=(\S+))?$/u.exec(trimmed);
    const bracketPrefix = /^\[([A-Z0-9_]+)\]\s+(.*)$/u.exec(trimmed);
    if (match || bracketPrefix) {
      errors.push({
        code: match?.[2] ?? bracketPrefix[1],
        message: match?.[1]?.trim() ?? bracketPrefix[2].trim(),
        path: match?.[3] ?? '$',
        span: parseCliSpan(source, match?.[4]),
      });
    } else {
      outputLines.push(line);
    }
  }

  return { ok: errors.length > 0, text: outputLines.join('\n'), stderr, errors };
}

async function spawnCaptured(command, args, options = {}) {
  const { trimStdout = false } = options;
  return await new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.stdout.on('data', (d) => out.push(Buffer.from(d)));
    child.stderr.on('data', (d) => err.push(Buffer.from(d)));
    child.on('error', (error) => {
      finish({
        code: -1,
        stdout: '',
        stderr: `Failed to spawn SUT: ${error.message}`,
      });
    });
    child.on('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8');
      finish({
        code,
        stdout: trimStdout ? stdout.trim() : stdout,
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

function normalizeGenericDiagnostics(stderr) {
  const text = String(stderr ?? '').trim();
  if (!text) return [];
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => ({ message: line }));
}

function normalizeCanonicalText(text) {
  return String(text).replace(/\r\n/g, '\n').trimEnd();
}

function parseCliSpan(source, encodedSpan) {
  if (typeof encodedSpan !== 'string' || encodedSpan === '?:?-?:?') return null;
  const match = /^(\d+):(\d+)-(\d+):(\d+)$/u.exec(encodedSpan);
  if (!match) return null;

  const startLine = Number(match[1]);
  const startColumn = Number(match[2]);
  const endLine = Number(match[3]);
  const endColumn = Number(match[4]);
  const normalizedSource = String(source).replace(/\r\n/g, '\n');
  const lineStarts = [0];

  for (let i = 0; i < normalizedSource.length; i += 1) {
    if (normalizedSource[i] === '\n') {
      lineStarts.push(i + 1);
    }
  }

  function toOffset(line, column) {
    if (!Number.isInteger(line) || !Number.isInteger(column) || line < 1 || column < 1) return null;
    const lineStart = lineStarts[line - 1];
    if (lineStart == null) return null;
    return lineStart + column - 1;
  }

  const start = toOffset(startLine, startColumn);
  const end = toOffset(endLine, endColumn);
  if (start == null || end == null) return null;
  return [start, end];
}

function loadManifest(ctsPath) {
  const full = path.resolve(process.cwd(), ctsPath);
  const manifest = JSON.parse(fs.readFileSync(full, 'utf8'));
  if (manifest?.meta?.sut_protocol === 'cts.protocol.v2') return { full, manifest };
  if (manifest?.meta?.sut_protocol !== 'cts.protocol.v1' || full.endsWith('-header-prose-cts.v1.next.json')) {
    fail(`Manifest ${full} has a missing or incompatible sut_protocol`);
  }
  return { full, manifest };
}

// Use the same artifact validator and exact comparator as the CTS repository.
// Resolve executable code from the configured checkout, never from case data.
async function runHeaderProse({ lane, sut }, manifestPath) {
  const root = path.resolve(getAeoniteCtsRoot());
  const target = path.join(root, lane, 'v1', lane + '-header-prose-cts.v1.next.json');
  if (!['canonical', 'core', 'aes', 'annotations'].includes(lane)
      || path.resolve(manifestPath) !== target) {
    fail('Protocol v2 requires the matching opt-in header/prose target');
  }
  const python = process.env.AEON_CTS_PYTHON || 'python3';
  const command = /\.[cm]?js$/u.test(sut) ? [process.execPath, sut]
    : sut.endsWith('.py') ? [python, sut] : [sut];
  const posix = process.platform !== 'win32';
  const child = spawn(python, [
    path.resolve(root, '../runners/run_header_prose.py'),
    '--lane', lane, '--specs-root', getAeoniteSpecsRoot(), '--sut', ...command,
  ], { stdio: 'inherit', detached: posix });
  // Forward both PID-only and terminal cancellation exactly once. The Python
  // runner owns cleanup of the active adapter group, so wait for it to exit.
  const signals = posix ? ['SIGINT', 'SIGTERM', 'SIGHUP'] : [];
  let cancelled;
  const forward = signal => {
    if (!cancelled) {
      cancelled = signal;
      child.kill(signal);
    }
  };
  for (const signal of signals) process.on(signal, forward);
  try {
    const [status] = await once(child, 'close');
    process.exitCode = cancelled ? 128 + os.constants.signals[cancelled] : status ?? 2;
  } finally {
    for (const signal of signals) process.off(signal, forward);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.sut || !args.cts || !args.lane) {
    fail('Usage: node scripts/cts-source-lane-runner.mjs [--legacy-source] --sut <path> --cts <manifest> --lane <core|aes|aes-path-translation|annotations|canonical|finalize-json|finalize-map|inspect-json|sansa-address>');
  }
  const ctsPath = resolveCTSPath(args.cts, process.cwd());
  const { full: manifestPath, manifest } = loadManifest(ctsPath);
  if (manifest.meta.sut_protocol === 'cts.protocol.v2') {
    return runHeaderProse(args, manifestPath);
  }
  if (args.lane !== 'core' && args.lane !== 'aes' && args.lane !== 'aes-path-translation' && args.lane !== 'canonical' && args.lane !== 'finalize-json' && args.lane !== 'finalize-map' && args.lane !== 'inspect-json' && args.lane !== 'sansa-address') {
    fail(`Unsupported lane: ${args.lane}`);
  }

  const frozenCounts = { core: 12, aes: 6, canonical: 3 };
  const frozenArea = Object.keys(frozenCounts).find(area =>
    path.basename(manifestPath) === `${area}-node-model-revision-cts.v1.snapshot-0.2.json`
    || manifest.meta.snapshot_id === `${area}-node-model-revision-cts-v1-snapshot-0.2`);
  const frozenSuite = frozenArea
    ? await readFrozenNodeModelSuite(manifestPath, manifest, frozenArea, frozenCounts[frozenArea])
    : undefined;
  let pass = 0;
  let failCount = 0;
  console.log(`Running ${args.lane.toUpperCase()} CTS (protocol=${manifest.meta.sut_protocol}) against SUT: ${args.sut}`);

  for (const suiteRef of manifest.suites ?? []) {
    const suitePath = path.resolve(path.dirname(manifestPath), suiteRef.file);
    const suite = frozenSuite ?? JSON.parse(fs.readFileSync(suitePath, 'utf8'));
    const excludedTests = new Set(Array.isArray(suiteRef.exclude_tests) ? suiteRef.exclude_tests : []);
    console.log(`\n--- Suite: ${suite.title} ---`);
    for (const test of suite.tests ?? []) {
      if (excludedTests.has(test.id)) continue;
      if (args.lane === 'aes-path-translation'
        && test.operation !== 'project-aeon'
        && test.operation !== 'materialize-telex') {
        fail(`Unsupported aes-path-translation operation in ${test.id}: ${String(test.operation)}`);
      }
      const source = String(test.input?.source ?? '');
      const effectiveMode = typeof test.input?.options?.effective_mode === 'string' ? test.input.options.effective_mode : undefined;
      const datatypePolicy = test.input?.options?.datatype_policy;
      const rich = Boolean(test.input?.options?.rich);
      const portableAes = Boolean(test.input?.options?.portable_aes);
      const sourceProvenance = Boolean(test.input?.options?.source_provenance);
      const includeHeaders = Boolean(test.input?.options?.include_headers);
      const maxAttributeDepth = Number.isInteger(test.input?.options?.max_attribute_depth) ? test.input.options.max_attribute_depth : undefined;
      const maxSeparatorDepth = Number.isInteger(test.input?.options?.max_separator_depth) ? test.input.options.max_separator_depth : undefined;
      const maxGenericDepth = Number.isInteger(test.input?.options?.max_generic_depth) ? test.input.options.max_generic_depth : undefined;
      const maxEvents = Number.isInteger(test.input?.options?.max_events) ? test.input.options.max_events : undefined;
      const limits = test.input?.options?.limits === undefined
        ? undefined
        : mergeObjects(suite.meta?.limits_defaults, test.input.options.limits);
      let errors = [];
      let warnings = [];
      let ok = false;
      let result;
      const failures = [];

      if (args.lane === 'aes-path-translation' && test.operation === 'materialize-telex') {
        const finalized = await runTelexMaterialize({
          sutPath: args.sut,
          telex: String(test.input?.telex ?? ''),
          scope: typeof test.input?.options?.scope === 'string' ? test.input.options.scope : 'payload',
        });
        if (!finalized.ok || !finalized.parse) {
          console.error(`❌ ${test.id}: harness failure`);
          if (finalized.stderr) console.error(finalized.stderr.trim());
          process.exit(3);
        }

        errors = normalizeFinalizeDiagnostics(finalized.parse.meta, 'errors');
        warnings = normalizeFinalizeDiagnostics(finalized.parse.meta, 'warnings');
        ok = errors.length === 0;
        result = { document: finalized.parse.document ?? null };
      } else if (args.lane === 'canonical') {
        const maxValueNestingDepth = test.input?.options?.max_value_nesting_depth;
        if (maxValueNestingDepth !== undefined
          && (!Number.isSafeInteger(maxValueNestingDepth) || maxValueNestingDepth < 0)) {
          fail(`Invalid canonical value nesting limit in ${test.id}`);
        }
        const formatted = await runFmt({ legacySource: args.legacySource, sutPath: args.sut, source, maxValueNestingDepth });
        if (!formatted.ok) {
          console.error(`❌ ${test.id}: harness failure`);
          if (formatted.stderr) console.error(formatted.stderr.trim());
          process.exit(3);
        }

        // Canonical CTS uses the TS reference-diagnostic projection, whose
        // missing path is represented as '$' by this CLI adapter. Rust retains
        // a richer source path publicly; normalize only these Core diagnostics
        // at the test boundary, as in the standalone cross-runtime API gate.
        errors = formatted.errors.map(error =>
          ['FORWARD_REFERENCE', 'MISSING_REFERENCE_TARGET', 'SELF_REFERENCE', 'ATTRIBUTE_DEPTH_EXCEEDED'].includes(error.code)
            ? { ...error, path: '$' } : error);
        warnings = [];
        ok = errors.length === 0;
        result = {
          canonical_text: normalizeCanonicalText(formatted.text),
        };
      } else if (args.lane === 'finalize-json' || args.lane === 'finalize-map' || (args.lane === 'sansa-address' && 'document' in (test.expected?.result ?? {}))) {
        const finalized = await runFinalize({
          legacySource: args.legacySource,
          sutPath: args.sut,
          source,
          mode: effectiveMode,
          datatypePolicy: typeof datatypePolicy === 'string' ? datatypePolicy : undefined,
          scope: typeof test.input?.options?.scope === 'string' ? test.input.options.scope : 'payload',
          materialization: typeof test.input?.options?.materialization === 'string' ? test.input.options.materialization : 'all',
          includePaths: Array.isArray(test.input?.options?.include_paths) ? test.input.options.include_paths : [],
          outputMode: args.lane === 'finalize-map' ? 'map' : 'json',
          limits,
        });
        if (!finalized.ok || !finalized.parse) {
          console.error(`❌ ${test.id}: harness failure`);
          if (finalized.stderr) console.error(finalized.stderr.trim());
          process.exit(3);
        }

        errors = normalizeFinalizeDiagnostics(finalized.parse.meta, 'errors');
        warnings = normalizeFinalizeDiagnostics(finalized.parse.meta, 'warnings');
        ok = errors.length === 0;
        result = args.lane === 'finalize-map'
          ? { entries: finalized.parse.document?.entries ?? [] }
          : { document: finalized.parse.document ?? null };
      } else if (args.lane === 'inspect-json') {
        const inspect = await runInspect({
          legacySource: args.legacySource,
          sutPath: args.sut,
          source,
          mode: effectiveMode,
          datatypePolicy: typeof datatypePolicy === 'string' ? datatypePolicy : undefined,
          rich,
          portableAes,
          sourceProvenance,
          includeHeaders,
          maxAttributeDepth,
          maxSeparatorDepth,
          maxGenericDepth,
          maxEvents,
          limits,
        });
        if (!inspect.ok || !inspect.parse) {
          console.error(`❌ ${test.id}: harness failure`);
          if (inspect.stderr) console.error(inspect.stderr.trim());
          process.exit(3);
        }

        errors = normalizeDiagnostics(inspect.parse.errors);
        warnings = [];
        ok = errors.length === 0;
        result = {
          events: normalizePathsDeep(inspect.parse.events ?? []),
        };
      } else {
        const inspect = await runInspect({
          legacySource: args.legacySource,
          sutPath: args.sut,
          source,
          mode: effectiveMode,
          datatypePolicy: typeof datatypePolicy === 'string' ? datatypePolicy : undefined,
          rich,
          portableAes,
          sourceProvenance,
          includeHeaders,
          maxAttributeDepth,
          maxSeparatorDepth,
          maxGenericDepth,
          maxEvents,
          limits,
        });
        if (!inspect.ok || !inspect.parse) {
          console.error(`❌ ${test.id}: harness failure`);
          if (inspect.stderr) console.error(inspect.stderr.trim());
          process.exit(3);
        }

        errors = normalizeDiagnostics(inspect.parse.errors);
        warnings = [];
        ok = errors.length === 0;
        if (!ok && (args.lane === 'aes' || args.lane === 'aes-path-translation')
          && Array.isArray(inspect.parse.events) && inspect.parse.events.length > 0) {
          failures.push(`expected no AES events on rejection, got ${inspect.parse.events.length}`);
        }
        result =
          args.lane === 'core'
            ? {
                parse_ok: ok,
                bindings: ok ? normalizeCoreBindings(inspect.parse.events) : [],
              }
            : args.lane === 'sansa-address'
              ? {
                  bindings: ok ? normalizeSansaBindings(inspect.parse.events) : [],
                }
            : {
                events: ok ? normalizeAesEvents(inspect.parse.events) : [],
                projection: inspect.parse.projection ?? null,
              };
      }

      if (ok !== Boolean(test.expected?.ok)) {
        failures.push(`ok mismatch: expected ${Boolean(test.expected?.ok)}, got ${ok}`);
      }
      failures.push(...compareExpectedDiagnostics(test.expected?.errors ?? [], errors));
      failures.push(...compareExpectedDiagnostics(test.expected?.warnings ?? [], warnings));

      if (args.lane === 'core') {
        if (test.expected?.result && 'parse_ok' in test.expected.result) {
          if (Boolean(test.expected.result.parse_ok) !== result.parse_ok) {
            failures.push(`result.parse_ok mismatch: expected ${Boolean(test.expected.result.parse_ok)}, got ${result.parse_ok}`);
          }
        }
        failures.push(...compareExpectedArray(test.expected?.result?.bindings, result.bindings, 'bindings'));
      } else if (args.lane === 'canonical') {
        const expectedText = test.expected?.result?.canonical_text;
        if (typeof expectedText === 'string') {
          const normalizedExpected = normalizeCanonicalText(expectedText);
          if (normalizedExpected !== result.canonical_text) {
            failures.push(`canonical_text mismatch: expected ${JSON.stringify(normalizedExpected)}, got ${JSON.stringify(result.canonical_text)}`);
          }
        }
      } else if (args.lane === 'finalize-json' || (args.lane === 'sansa-address' && 'document' in (test.expected?.result ?? {}))) {
        if ('document' in (test.expected?.result ?? {})) {
          const expectedDocument = test.expected.result.document;
          if (stableJson(expectedDocument) !== stableJson(result.document)) {
            failures.push(`document mismatch: expected ${JSON.stringify(expectedDocument)}, got ${JSON.stringify(result.document)}`);
          }
        }
      } else if (args.lane === 'finalize-map') {
        failures.push(...compareExpectedArray(test.expected?.result?.entries, result.entries, 'entries'));
      } else if (args.lane === 'inspect-json') {
        if ('events' in (test.expected?.result ?? {})) {
          failures.push(...compareExpectedSubset(test.expected.result.events, result.events, 'events'));
        }
      } else if (args.lane === 'sansa-address') {
        failures.push(...compareExpectedArray(test.expected?.result?.bindings, result.bindings, 'bindings'));
      } else {
        failures.push(...compareExpectedArray(test.expected?.result?.events, result.events, 'events'));
        if ('projection' in (test.expected?.result ?? {})
          && (test.expected.result.projection ?? null) !== (result.projection ?? null)) {
          failures.push(`projection mismatch: expected ${JSON.stringify(test.expected.result.projection ?? null)}, got ${JSON.stringify(result.projection ?? null)}`);
        }
      }

      if (failures.length > 0) {
        failCount += 1;
        console.log(`❌ ${test.id}: FAIL`);
        for (const failure of failures) console.log(`   - ${failure}`);
        if (errors.length > 0) {
          console.log(`   - actual errors: ${errors.map((error) => `${error.code}@${error.path ?? '$'}`).join(', ')}`);
        }
        if (args.lane === 'core' && failures.some((failure) => failure.startsWith('bindings'))) {
          console.log(`   - actual bindings: ${result.bindings.map((binding) => `${binding.path}:${binding.datatype ?? '-'}`).join(', ')}`);
        }
        if (args.lane === 'aes' && failures.some((failure) => failure.startsWith('events'))) {
          console.log(`   - actual events: ${JSON.stringify(result.events)}`);
        }
      } else {
        pass += 1;
        console.log(`✅ ${test.id}: PASS`);
      }
    }
  }
  console.log(`\nSummary: pass=${pass} fail=${failCount}`);
  process.exit(failCount > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(3);
});
