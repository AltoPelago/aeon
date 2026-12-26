// @ts-nocheck
// Implements the TypeScript candidate Telex v1 mapping.
const PAYLOAD_REQUIRES_ESCAPING = /[\\\u0000-\u001F\u007F\uD800-\uDFFF]/u;
function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < value.length
      && value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) {
      bytes += 4;
      index += 1;
    } else bytes += 3; // TextEncoder substitutes U+FFFD for a lone surrogate.
  }
  return bytes;
}

import { isValidProse, normalizeNumberLiteral } from '@altopelago/aeon-parser';
import {
  assertDatatypeDescriptor,
  formatDatatypeDescriptor,
  parseDatatypeDescriptor,
} from './telex-datatype-internal.js';
import { normalizeDatatypeLimits, normalizeTelexLimits } from './telex-limits-internal.js';
import { formatMemberSegment } from './path-format.js';

export { DEFAULT_TELEX_LIMITS, normalizeTelexLimits } from './telex-limits-internal.js';

const VERSION_LINE = 'telex.aes=1';
const PROFILE_FIELD = 'profile';
const PROJECTION_FIELD = 'projection';
const FIELD_NAME = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;
const BARE_PATH_MEMBER = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const TELEX_FIELD_ORDER = new Map([
  'header',
  'path',
  'kind',
  'tag',
  'datatype',
  'identity',
  'value',
  'origin',
  'span',
].map((field, index) => [field, index]));
const AES_CORE_FIELDS = [
  'header',
  'path',
  'kind',
  'tag',
  'datatype',
  'generics',
  'clarifiers',
  'identity',
  'value',
  'origin',
  'span',
];
const CORE_FIELDS = new Set(AES_CORE_FIELDS);
const VALUE_KINDS = new Set([
  'StringLiteral',
  'NumberLiteral',
  'InfinityLiteral',
  'NaNLiteral',
  'NullLiteral',
  'BooleanLiteral',
  'ToggleLiteral',
  'HexLiteral',
  'RadixLiteral',
  'EncodingLiteral',
  'SeparatorLiteral',
  'SymbolicLiteral',
  'SansaAddressLiteral',
  'DateLiteral',
  'TimeLiteral',
  'DateTimeLiteral',
  'WTCDateTimeLiteral',
  'ObjectNode',
  'ListNode',
  'TupleLiteral',
  'NodeLiteral',
  'CloneReference',
  'PointerReference',
]);
const VALUELESS_KINDS = new Set(['ObjectNode', 'ListNode', 'TupleLiteral', 'NodeLiteral']);
const INDEX_CONTAINER_KINDS = new Set(['ListNode', 'TupleLiteral', 'NodeLiteral']);
const VALUE_CONTAINER_KINDS = new Set(['ObjectNode', 'ListNode', 'TupleLiteral', 'NodeLiteral']);
const EXACT_VALUES = new Map([
  ['InfinityLiteral', new Set(['Infinity', '-Infinity'])],
  ['NaNLiteral', new Set(['NaN', '-NaN'])],
  ['BooleanLiteral', new Set(['true', 'false'])],
  ['ToggleLiteral', new Set(['yes', 'no', 'on', 'off'])],
]);

export const TELEX_VERSION = '1';
export const COMPLETE_AES_PROFILE = 'aes.complete.v1';
export const PARTIAL_AES_PROFILE = 'aes.partial.v1';
export const AEON_DOCUMENT_PROJECTION = 'aeon.document.v1';

export class TelexSyntaxError extends Error {
  constructor(message, line, code = 'TELEX_SYNTAX_ERROR', details = {}) {
    super(line === undefined ? message : `Line ${line}: ${message}`);
    this.name = 'TelexSyntaxError';
    this.line = line;
    this.code = code;
    Object.assign(this, details);
  }
}

export function parseTelex(input, options = {}) {
  if (typeof input !== 'string') {
    throw new TypeError('Telex input must be a string');
  }
  const limits = normalizeTelexLimits(options);
  assertTelexLimit('max_input_bytes', utf8ByteLength(input), limits.maxInputBytes);
  const lines = input.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const physical = lines[index].endsWith('\r') ? lines[index].slice(0, -1) : lines[index];
    assertTelexLimit('max_line_bytes', utf8ByteLength(physical), limits.maxLineBytes, index + 1);
  }
  if (input.startsWith('\uFEFF')) {
    throw new TelexSyntaxError('UTF-8 byte-order marks are not allowed', 1, 'TELEX_BOM');
  }
  if (/\r(?!\n)/u.test(input)) {
    throw new TelexSyntaxError('Bare carriage returns are not allowed', undefined, 'TELEX_BARE_CR');
  }

  const canonicalLineEndings = !input.includes('\r\n');
  const hasFinalLf = input.endsWith('\n');
  if (!canonicalLineEndings) {
    for (let index = 0; index < lines.length; index += 1) {
      if (lines[index].endsWith('\r')) lines[index] = lines[index].slice(0, -1);
    }
  }
  if (hasFinalLf) lines.pop();

  if (lines[0] !== VERSION_LINE) {
    throw new TelexSyntaxError(`Expected ${VERSION_LINE}`, 1, 'TELEX_INVALID_PREAMBLE');
  }

  if (lines.length === 1) {
    return {
      version: TELEX_VERSION,
      profile: COMPLETE_AES_PROFILE,
      profileExplicit: false,
      projection: null,
      projectionExplicit: false,
      records: [],
      canonical: canonicalLineEndings && hasFinalLf,
    };
  }

  let profile = COMPLETE_AES_PROFILE;
  let profileExplicit = false;
  let projection = null;
  let projectionExplicit = false;
  let headerCanonical = true;
  let eventStart = 1;
  let lastHeaderRank = -1;
  const resourceState = { decodedPayloadBytes: 0 };
  while (eventStart < lines.length && lines[eventStart] !== '') {
    const lineNumber = eventStart + 1;
    const delimiter = lines[eventStart].indexOf('=');
    const field = delimiter < 0 ? '' : lines[eventStart].slice(0, delimiter);
    if (field !== PROFILE_FIELD && field !== PROJECTION_FIELD) break;
    const rank = field === PROFILE_FIELD ? 0 : 1;
    if (rank < lastHeaderRank) headerCanonical = false;
    lastHeaderRank = rank;
    const decoded = decodePayloadBounded(
      lines[eventStart].slice(delimiter + 1),
      lineNumber,
      limits,
      resourceState,
    );
    headerCanonical &&= decoded.canonical;
    if (decoded.value.length === 0) {
      const label = field === PROFILE_FIELD ? 'Profile' : 'Projection';
      const code = field === PROFILE_FIELD ? 'TELEX_EMPTY_PROFILE' : 'TELEX_EMPTY_PROJECTION';
      throw new TelexSyntaxError(`${label} identifier must not be empty`, lineNumber, code);
    }
    if (field === PROFILE_FIELD) {
      if (profileExplicit) {
        throw new TelexSyntaxError('Duplicate stream field: profile', lineNumber, 'TELEX_DUPLICATE_STREAM_FIELD');
      }
      profile = decoded.value;
      profileExplicit = true;
    } else {
      if (projectionExplicit) {
        throw new TelexSyntaxError('Duplicate stream field: projection', lineNumber, 'TELEX_DUPLICATE_STREAM_FIELD');
      }
      projection = decoded.value;
      projectionExplicit = true;
    }
    eventStart += 1;
  }

  if (eventStart === lines.length) {
    return {
      version: TELEX_VERSION,
      profile,
      profileExplicit,
      projection,
      projectionExplicit,
      records: [],
      canonical: canonicalLineEndings && hasFinalLf && headerCanonical,
    };
  }

  if (lines[eventStart] !== '') {
    throw new TelexSyntaxError(
      'Expected a blank line after the stream header',
      eventStart + 1,
      'TELEX_MISSING_HEADER_SEPARATOR',
    );
  }
  eventStart += 1;

  const records = [];
  const datatypeLimits = normalizeDatatypeLimits(limits);
  let record = null;
  let datatypeLine;
  let datatypeComponentLine;
  let canonical = canonicalLineEndings && hasFinalLf && headerCanonical;
  // Count the required preamble separator so an additional blank is visibly
  // non-canonical.
  let separatorWidth = 1;

  for (let index = eventStart; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index];
    if (line === '') {
      separatorWidth += 1;
      if (record !== null) {
        assertTelexLimit('max_events', records.length + 1, limits.maxEvents, lineNumber);
        const decoded = decodeWireRecord(
          record,
          datatypeLine,
          datatypeComponentLine,
          datatypeLimits,
        );
        canonical &&= decoded.canonical && hasCanonicalFieldOrder(record);
        records.push(decoded.record);
        record = null;
        datatypeLine = undefined;
        datatypeComponentLine = undefined;
      }
      continue;
    }

    if (separatorWidth > 1) canonical = false;
    separatorWidth = 0;
    if (record === null) record = new Map();

    const delimiter = line.indexOf('=');
    if (delimiter < 1) {
      throw new TelexSyntaxError('Expected field=value', lineNumber, 'TELEX_INVALID_FIELD_LINE');
    }
    const field = line.slice(0, delimiter);
    if (!FIELD_NAME.test(field)) {
      throw new TelexSyntaxError(`Invalid field name: ${field}`, lineNumber, 'TELEX_INVALID_FIELD_NAME');
    }
    if (record.has(field)) {
      throw new TelexSyntaxError(`Duplicate field: ${field}`, lineNumber, 'TELEX_DUPLICATE_FIELD');
    }
    assertTelexLimit('max_fields_per_event', record.size + 1, limits.maxFieldsPerEvent, lineNumber);
    const decoded = decodePayloadBounded(
      line.slice(delimiter + 1),
      lineNumber,
      limits,
      resourceState,
    );
    canonical &&= decoded.canonical;
    record.set(field, decoded.value);
    if (field === 'datatype') datatypeLine = lineNumber;
    if (field === 'generics' || field === 'clarifiers') datatypeComponentLine ??= lineNumber;
  }

  if (record !== null) {
    assertTelexLimit('max_events', records.length + 1, limits.maxEvents, lines.length);
    const decoded = decodeWireRecord(
      record,
      datatypeLine,
      datatypeComponentLine,
      datatypeLimits,
    );
    canonical &&= decoded.canonical && hasCanonicalFieldOrder(record);
    records.push(decoded.record);
  }
  if (separatorWidth > 0) canonical = false;

  return {
    version: TELEX_VERSION,
    profile,
    profileExplicit,
    projection,
    projectionExplicit,
    records,
    canonical,
  };
}

export function encodeTelex(records, options = {}) {
  return encodeTelexInternal(records, options, true);
}

/** The staged cutover API validates logical records and exact output before release. */
export function encodeTelexForStaging(records, options = {}) {
  return encodeTelexInternal(records, options, false);
}

export function encodeTelexV2Records(records, options) {
  return encodeTelexInternal(records, options, false, 2);
}

function encodeTelexInternal(records, options, structuralPrepass, version = 1) {
  if (!Array.isArray(records)) {
    throw new TypeError('Telex records must be an array');
  }
  const limits = normalizeTelexLimits(options);
  assertTelexLimit('max_events', records.length, limits.maxEvents);
  const { profile, projection } = options;
  if (profile !== undefined && (typeof profile !== 'string' || profile.length === 0)) {
    throw new TypeError('Telex profile must be a non-empty string');
  }
  if (projection !== undefined && (typeof projection !== 'string' || projection.length === 0)) {
    throw new TypeError('Telex projection must be a non-empty string');
  }
  // Every nonempty record needs at least one one-character field, '=' and the
  // stanza separators. Reject an impossible byte budget before visiting records.
  assertTelexLimit('max_input_bytes', VERSION_LINE.length + 1 + (records.length === 0 ? 0 : 4 * records.length), limits.maxInputBytes);
  if (structuralPrepass) {
    assertEncodeStructuralLimits(records, profile ?? COMPLETE_AES_PROFILE, projection ?? null, limits);
  }
  const headerLines = [`telex.aes=${version}`];
  assertTelexLimit('max_line_bytes', VERSION_LINE.length, limits.maxLineBytes, 1);
  let decodedPayloadBytes = 0;
  if (profile !== undefined) {
    decodedPayloadBytes = addDecodedPayloadBytes(decodedPayloadBytes, profile, limits);
    if (!structuralPrepass) {
      const floor = PROFILE_FIELD.length + 1 + utf8ByteLength(profile);
      assertTelexLimit('max_input_bytes', VERSION_LINE.length + 1 + floor + 1, limits.maxInputBytes);
    }
    const line = `${PROFILE_FIELD}=${encodePayload(profile)}`;
    assertTelexLimit('max_line_bytes', utf8ByteLength(line), limits.maxLineBytes, headerLines.length + 1);
    headerLines.push(line);
  }
  if (projection !== undefined) {
    decodedPayloadBytes = addDecodedPayloadBytes(decodedPayloadBytes, projection, limits);
    if (!structuralPrepass) {
      const headerBytes = headerLines.reduce((total, line) => total + utf8ByteLength(line), headerLines.length - 1);
      const floor = PROJECTION_FIELD.length + 1 + utf8ByteLength(projection);
      assertTelexLimit('max_input_bytes', headerBytes + 1 + floor + 1, limits.maxInputBytes);
    }
    const line = `${PROJECTION_FIELD}=${encodePayload(projection)}`;
    assertTelexLimit('max_line_bytes', utf8ByteLength(line), limits.maxLineBytes, headerLines.length + 1);
    headerLines.push(line);
  }
  if (records.length === 0) {
    const output = `${headerLines.join('\n')}\n`;
    assertTelexLimit('max_input_bytes', utf8ByteLength(output), limits.maxInputBytes);
    return output;
  }

  const datatypeLimits = normalizeDatatypeLimits(limits);
  const stanzas = new Array(records.length);
  let outputBytes = headerLines.reduce((total, line) => total + utf8ByteLength(line), headerLines.length - 1) + 3;
  assertTelexLimit('max_input_bytes', outputBytes, limits.maxInputBytes);
  let lineNumber = headerLines.length + 2;
  for (let recordIndex = 0; recordIndex < records.length; recordIndex += 1) {
    if (version === 1 && records[recordIndex]?.kind === 'ProseLiteral') {
      throw new TypeError('Telex v1 does not carry ProseLiteral');
    }
    const entries = encodeWireRecord(records[recordIndex], recordIndex, datatypeLimits);
    if (entries.length === 0) {
      throw new TypeError(`Telex record ${recordIndex + 1} must not be empty`);
    }
    assertTelexLimit('max_fields_per_event', entries.length, limits.maxFieldsPerEvent);
    for (const [field, value] of entries) {
      if (!FIELD_NAME.test(field)) {
        throw new TypeError(`Invalid Telex field name: ${field}`);
      }
      if (typeof value !== 'string') throw new TypeError(`Telex field ${field} must have a string payload`);
      decodedPayloadBytes = addDecodedPayloadBytes(decodedPayloadBytes, value, limits);
    }
    if (!hasCanonicalEntryOrder(entries)) entries.sort(compareTelexFields);
    const lines = new Array(entries.length);
    for (let index = 0; index < entries.length; index += 1) {
      const [field, value] = entries[index];
      const separatorBytes = (index > 0 ? 1 : 0) + (recordIndex > 0 && index === 0 ? 2 : 0);
      if (!structuralPrepass) {
        // Escaping never shortens a valid payload. The raw line is a safe lower
        // bound, so a small carrier allowance can reject before expansion.
        const floor = utf8ByteLength(field) + 1 + utf8ByteLength(value);
        assertTelexLimit('max_line_bytes', floor, limits.maxLineBytes, lineNumber);
        assertTelexLimit('max_input_bytes', outputBytes + separatorBytes + floor, limits.maxInputBytes, lineNumber);
      }
      const line = `${field}=${encodePayload(value)}`;
      const lineBytes = utf8ByteLength(line);
      assertTelexLimit('max_line_bytes', lineBytes, limits.maxLineBytes, lineNumber);
      outputBytes += lineBytes + separatorBytes;
      assertTelexLimit('max_input_bytes', outputBytes, limits.maxInputBytes, lineNumber);
      lines[index] = line;
      lineNumber += 1;
    }
    stanzas[recordIndex] = lines.join('\n');
    lineNumber += 1;
  }

  const output = `${headerLines.join('\n')}\n\n${stanzas.join('\n\n')}\n`;
  assertTelexLimit('max_input_bytes', utf8ByteLength(output), limits.maxInputBytes);
  return output;
}

export function canonicalizeTelex(input, limitsOptions = {}) {
  const parsed = parseTelex(input, limitsOptions);
  const options = {
    ...limitsOptions,
    ...(parsed.profileExplicit ? { profile: parsed.profile } : {}),
    ...(parsed.projectionExplicit ? { projection: parsed.projection } : {}),
  };
  return encodeTelex(parsed.records, options);
}

/**
 * Parse Telex and report whether every non-root path prefix is present.
 * This is a structural convenience check, not full AES profile validation.
 */
export function checkTelexCompleteness(input, options = {}) {
  const parsed = parseTelex(input, options);
  return checkPrefixCompleteness(parsed.records, { projection: parsed.projection });
}

export function checkPrefixCompleteness(records, options = {}) {
  if (!Array.isArray(records)) {
    throw new TypeError('Telex records must be an array');
  }

  const paths = new Map([['path', new Set()], ['header', new Set()]]);
  for (const [index, record] of records.entries()) {
    const addressField = recordAddressField(record);
    if (addressField === null) {
      throw new TypeError(`Telex record ${index + 1} must have exactly one string address field`);
    }
    if (addressField === 'header' && options.projection !== AEON_DOCUMENT_PROJECTION) {
      throw new TypeError(`Telex record ${index + 1} requires projection '${AEON_DOCUMENT_PROJECTION}'`);
    }
    paths.get(addressField).add(record[addressField]);
  }

  const missing = [];
  const reported = new Set();
  for (const record of records) {
    const addressField = recordAddressField(record);
    const address = record[addressField];
    const prefixes = canonicalPathPrefixes(address);
    for (const prefix of prefixes.slice(0, -1)) {
      const reportKey = `${addressField}\0${prefix}`;
      if (paths.get(addressField).has(prefix) || reported.has(reportKey)) continue;
      reported.add(reportKey);
      missing.push({
        ...(addressField === 'header' ? { field: 'header' } : {}),
        path: prefix,
        requiredBy: address,
      });
    }
  }

  return { complete: missing.length === 0, missing };
}

/**
 * Validate decoded events against the selected AES profile.
 * Syntax errors still throw from parseTelex; semantic failures are diagnostics.
 */
export function validateTelex(input, options = {}) {
  const parsed = typeof input === 'string' ? parseTelex(input, options) : input;
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.records)) {
    throw new TypeError('Expected Telex text or a parsed Telex result');
  }
  return validateTelexRecords(parsed.records, {
    ...options,
    profile: parsed.profile ?? COMPLETE_AES_PROFILE,
    projection: parsed.projection ?? null,
  });
}

export function validateTelexRecords(records, options = {}) {
  return validateTelexRecordsForMapping(records, options, 'revised');
}

/** Internal entry point, used after cutover pin admission. */
export function validateTelexRecordsForMapping(records, options, headerMapping, vocabulary?: 'header-prose', indexed = false) {
  if (!Array.isArray(records)) {
    throw new TypeError('Telex records must be an array');
  }
  const state = createTelexValidationState(options, headerMapping);
  state.vocabulary = vocabulary;
  state.indexed = indexed;
  // Do not expand sparse arrays into a diagnostic per slot after the budget is exceeded.
  if (vocabulary !== 'header-prose' || records.length <= state.limits.maxEvents) {
    prepareTelexValidationRecords(state, records, 0);
  }
  return finalizeTelexValidationState(state, records.length);
}

/** Internal state shared by one-shot and incremental semantic validation. */
export function createTelexValidationState(options = {}, headerMapping = 'revised') {
  const limits = normalizeTelexLimits(options);

  const profile = options.profile ?? COMPLETE_AES_PROFILE;
  const projection = options.projection ?? null;
  if (typeof profile !== 'string' || profile.length === 0) {
    throw new TypeError('AES profile must be a non-empty string');
  }
  if (projection !== null && (typeof projection !== 'string' || projection.length === 0)) {
    throw new TypeError('AES projection must be null or a non-empty string');
  }
  const registeredFields = new Set(options.registeredFields ?? []);
  for (const field of registeredFields) {
    if (typeof field !== 'string' || !FIELD_NAME.test(field) || CORE_FIELDS.has(field)) {
      throw new TypeError(`Invalid registered extension field: ${String(field)}`);
    }
  }

  const diagnostics = [];
  const events = [];
  if (profile !== COMPLETE_AES_PROFILE && profile !== PARTIAL_AES_PROFILE) {
    diagnostics.push(diagnostic(
      'AES_UNSUPPORTED_PROFILE',
      `Unsupported AES profile: ${profile}`,
    ));
  }
  if (projection !== null && projection !== AEON_DOCUMENT_PROJECTION) {
    diagnostics.push(diagnostic(
      'AES_UNSUPPORTED_PROJECTION',
      `Unsupported AES projection: ${projection}`,
    ));
  }

  return {
    profile,
    projection,
    headerMapping,
    registeredFields,
    limits,
    diagnostics,
    events,
    bodySeen: false,
    finalized: false,
  };
}

/** Prepare event-local semantics while retaining final cross-event checks. */
export function prepareTelexValidationRecords(state, records, firstRecord) {
  if (state.finalized) {
    throw new Error('The Telex semantic accumulator is already complete');
  }
  for (let index = 0; index < records.length; index += 1) {
    const source = records[index];
    const recordIndex = firstRecord + index;
    if (source === null || typeof source !== 'object') {
      state.diagnostics.push(diagnostic(
        'AES_INVALID_EVENT',
        'An AES event must be an object or Map',
        { record: recordIndex },
      ));
      continue;
    }
    const event = source instanceof Map ? Object.fromEntries(source) : source;
    const addressField = recordAddressField(event);
    const address = addressField === null ? undefined : event[addressField];
    const context = { record: recordIndex, ...(typeof address === 'string' ? { path: address } : {}) };

    for (const [field, payload] of Object.entries(event)) {
      if (field !== 'generics' && field !== 'clarifiers' && typeof payload !== 'string') {
        state.diagnostics.push(diagnostic(
          'AES_INVALID_PAYLOAD',
          `Field '${field}' must have a string payload`,
          { ...context, field },
        ));
      }
      // Paths, descriptors, tags and other constrained fields have their own grammar.
      if (state.vocabulary === 'header-prose' && (field === 'identity' || state.registeredFields.has(field))
          && typeof payload === 'string' && hasLoneSurrogate(payload)) {
        state.diagnostics.push(diagnostic(
          'AES_INVALID_PAYLOAD', `Field '${field}' requires Unicode scalars`, { ...context, field },
        ));
      }
      if (!CORE_FIELDS.has(field) && !state.registeredFields.has(field)) {
        state.diagnostics.push(diagnostic(
          'AES_UNKNOWN_FIELD',
          `Field '${field}' is not registered by profile '${state.profile}'`,
          { ...context, field },
        ));
      }
    }

    const hasPath = Object.hasOwn(event, 'path');
    const hasHeader = Object.hasOwn(event, 'header');
    if (!hasPath && !hasHeader) {
      state.diagnostics.push(diagnostic('AES_MISSING_ADDRESS', "AES records require exactly one of 'path' or 'header'", context));
    } else if (hasPath && hasHeader) {
      state.diagnostics.push(diagnostic('AES_MULTIPLE_ADDRESSES', "AES records cannot carry both 'path' and 'header'", context));
    }
    if (!Object.hasOwn(event, 'kind')) {
      state.diagnostics.push(diagnostic('AES_MISSING_FIELD', "AES records require 'kind'", { ...context, field: 'kind' }));
    }

    let pathDetails;
    if (typeof address === 'string') {
      try {
        pathDetails = parseCanonicalDataPath(address, state.limits.maxPathDepth);
        if (address === '$') {
          throw new TypeError('The root is not an event path');
        }
        if (!validatePathLimits(address, pathDetails, state.limits, state.diagnostics, context, addressField ?? 'path')) {
          // An over-budget address must not enter the ancestry and parent lookups.
          pathDetails = undefined;
        }
      } catch (error) {
        state.diagnostics.push(diagnostic(
          addressField === 'header' ? 'AES_INVALID_HEADER_PATH' : 'AES_INVALID_PATH',
          error.message,
          { ...context, field: addressField ?? 'path' },
        ));
      }
    }
    if (addressField === 'header') {
      if (state.projection !== AEON_DOCUMENT_PROJECTION) {
        state.diagnostics.push(diagnostic(
          'AES_HEADER_REQUIRES_PROJECTION',
          `Header records require projection '${AEON_DOCUMENT_PROJECTION}'`,
          { ...context, field: 'header' },
        ));
      }
      if (state.bodySeen) {
        state.diagnostics.push(diagnostic(
          'AES_HEADER_ORDER',
          'Header records must precede body events',
          { ...context, field: 'header' },
        ));
      }
      if (pathDetails !== undefined && !isAeonHeaderPath(pathDetails, state.headerMapping)) {
        state.diagnostics.push(diagnostic(
          'AES_INVALID_HEADER_PATH',
          state.headerMapping === 'revised'
            ? 'Header paths must begin with a member'
            : "Header paths must begin with a quoted 'aeon:' member",
          { ...context, field: 'header' },
        ));
        pathDetails = undefined;
      }
    } else if (addressField === 'path') {
      state.bodySeen = true;
    }

    const knownKind = typeof event.kind === 'string' && (VALUE_KINDS.has(event.kind)
      || (state.indexed && event.kind === 'NodeHead')
      || (state.vocabulary === 'header-prose' && event.kind === 'ProseLiteral'));
    if (typeof event.kind === 'string' && !knownKind) {
      state.diagnostics.push(diagnostic(
        'AES_UNKNOWN_KIND',
        `Unknown AES value kind: ${event.kind}`,
        { ...context, field: 'kind' },
      ));
    }

    if (knownKind) {
      validateEventValue(event, recordIndex, state.diagnostics, state.limits, state.vocabulary);
      if (state.indexed && event.kind === 'NodeHead' && pathDetails && pathDetails.segments.at(-1)?.type !== 'index') {
        state.diagnostics.push(diagnostic('AES_INVALID_NODE_HEAD', 'NodeHead requires an indexed address', context));
      }
      validateNodeTag(event, pathDetails?.segments.at(-1), state.limits, state.diagnostics, context, state.indexed);
    }
    validateOptionalCoreFields(event, recordIndex, state.diagnostics, state.limits);

    state.events.push({ event, index: recordIndex, addressField, address, pathDetails, knownKind });
  }
}

/** Perform whole-stream validation after syntax and record ingestion finish. */
export function finalizeTelexValidationState(state, recordCount) {
  if (state.finalized) {
    throw new Error('The Telex semantic accumulator is already complete');
  }
  state.finalized = true;
  if (recordCount > state.limits.maxEvents) {
    state.diagnostics.unshift(limitDiagnostic('max_events', recordCount, state.limits.maxEvents));
  }
  const bodyEvents = state.events.filter(({ addressField }) => addressField === 'path');
  const headerEvents = state.events.filter(({ addressField }) => addressField === 'header');
  validateRepresentedStructuralLimits(bodyEvents, state.limits, state.diagnostics);
  validateRepresentedStructuralLimits(headerEvents, state.limits, state.diagnostics);
  if (state.profile === COMPLETE_AES_PROFILE) {
    validateCompleteStream(bodyEvents, state.diagnostics, state.indexed);
    validateReferenceTargets(
      [...bodyEvents, ...(state.projection === AEON_DOCUMENT_PROJECTION ? headerEvents : [])],
      bodyEvents,
      state.diagnostics,
    );
  }
  if (state.projection === AEON_DOCUMENT_PROJECTION) {
    validateCompleteStream(headerEvents, state.diagnostics, state.indexed);
    if (state.diagnostics.length === 0) validateHeaderOrder(headerEvents, state.diagnostics);
  }
  validateIdentityUniqueness(
    state.profile === COMPLETE_AES_PROFILE
      ? [...bodyEvents, ...(state.projection === AEON_DOCUMENT_PROJECTION ? headerEvents : [])]
      : state.projection === AEON_DOCUMENT_PROJECTION ? headerEvents : [],
    state.diagnostics,
  );

  return {
    valid: state.diagnostics.length === 0,
    profile: state.profile,
    diagnostics: state.diagnostics,
  };
}

function validateEventValue(event, index, diagnostics, limits, vocabulary) {
  const addressField = recordAddressField(event);
  const address = addressField === null ? undefined : event[addressField];
  const context = { record: index, ...(typeof address === 'string' ? { path: address } : {}) };
  const hasValue = Object.hasOwn(event, 'value');
  if (VALUELESS_KINDS.has(event.kind)) {
    if (hasValue) {
      diagnostics.push(diagnostic(
        'AES_UNEXPECTED_VALUE',
        `Kind '${event.kind}' must not carry 'value'`,
        { ...context, field: 'value' },
      ));
    }
    return;
  }
  if (!hasValue) {
    diagnostics.push(diagnostic(
      'AES_MISSING_VALUE',
      `Kind '${event.kind}' requires 'value'`,
      { ...context, field: 'value' },
    ));
    return;
  }
  if (typeof event.value !== 'string') return;

  if (vocabulary === 'header-prose') {
    if (hasLoneSurrogate(event.value)) {
      diagnostics.push(diagnostic('AES_INVALID_VALUE', 'Values require Unicode scalars', { ...context, field: 'value' }));
      return;
    }
    if (event.kind === 'NodeHead') {
      validateCodepointLimit('max_key_segment_codepoints', event.value, limits.maxKeySegmentCodepoints, diagnostics, context, 'value');
    }
    if (event.kind === 'NumberLiteral' && (!/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:e-?[0-9]+)?$/u.test(event.value)
        || normalizeNumberLiteral(event.value) !== event.value)) {
      diagnostics.push(diagnostic('AES_INVALID_VALUE', 'Expected canonical finite numeric text', { ...context, field: 'value' }));
    }
    if (event.kind === 'SymbolicLiteral' && !event.value) {
      diagnostics.push(diagnostic('AES_INVALID_VALUE', 'Expected a nonempty Unicode symbol', { ...context, field: 'value' }));
    }
  }
  if (event.kind === 'ProseLiteral' && !isValidProse(event.value)) {
    diagnostics.push(diagnostic('AES_INVALID_VALUE', 'Prose must already be normalised', { ...context, field: 'value' }));
  }
  if (event.kind === 'StringLiteral' || event.kind === 'ProseLiteral') {
    validateCodepointLimit('max_string_codepoints', event.value, limits.maxStringCodepoints, diagnostics, context, 'value');
  }

  const exact = EXACT_VALUES.get(event.kind);
  if (exact !== undefined && !exact.has(event.value)) {
    diagnostics.push(diagnostic(
      'AES_INVALID_VALUE',
      `Invalid '${event.kind}' payload: ${event.value}`,
      { ...context, field: 'value' },
    ));
  }
  if (event.kind === 'HexLiteral' && !/^[0-9a-f]+$/u.test(event.value)) {
    diagnostics.push(diagnostic(
      'AES_INVALID_VALUE',
      'Hex payloads require one or more lowercase hexadecimal digits',
      { ...context, field: 'value' },
    ));
  }
  if (event.kind === 'WTCDateTimeLiteral') {
    const separator = event.value.lastIndexOf('&');
    const reference = separator === -1 ? undefined : event.value.slice(separator + 1);
    if (reference?.toLowerCase() === 'local' && reference !== 'local') {
      diagnostics.push(diagnostic(
        'AES_INVALID_VALUE',
        "The reserved WTC reference must be exact lowercase 'local'",
        { ...context, field: 'value' },
      ));
    }
  }
  if (event.kind === 'CloneReference' || event.kind === 'PointerReference') {
    try {
      const pathDetails = parseCanonicalDataPath(event.value, 0);
      if (event.value === '$') throw new TypeError('The root is not an event path');
      validatePathLimits(event.value, pathDetails, limits, diagnostics, context, 'value');
    } catch (error) {
      diagnostics.push(diagnostic(
        'AES_INVALID_REFERENCE',
        error.message,
        { ...context, field: 'value' },
      ));
    }
  }
}

function validateNodeTag(event, segment, limits, diagnostics, context, indexed) {
  const details = { ...context, field: 'tag' };
  if (indexed || event.kind !== 'NodeLiteral') {
    if (Object.hasOwn(event, 'tag')) {
      diagnostics.push(diagnostic('AES_UNEXPECTED_TAG', `Kind '${event.kind}' must not carry 'tag'`, details));
    }
    return;
  }
  if (!Object.hasOwn(event, 'tag')) {
    diagnostics.push(diagnostic('AES_INVALID_TAG', "Kind 'NodeLiteral' requires 'tag'", details));
    return;
  }
  if (typeof event.tag !== 'string') return;
  if (/[\uD800-\uDFFF]/u.test(event.tag)) {
    diagnostics.push(diagnostic('AES_INVALID_TAG', 'A node tag must consist of Unicode scalars', details));
    return;
  }
  validateCodepointLimit('max_key_segment_codepoints', event.tag, limits.maxKeySegmentCodepoints, diagnostics, context, 'tag');
  if ((segment?.type === 'member' || segment?.type === 'attribute') && segment.value !== event.tag) {
    diagnostics.push(diagnostic('AES_INVALID_TAG', "A named node's tag must equal the terminal address key", details));
  }
}

function validateOptionalCoreFields(event, index, diagnostics, datatypeLimits) {
  const addressField = recordAddressField(event);
  const address = addressField === null ? undefined : event[addressField];
  const context = { record: index, ...(typeof address === 'string' ? { path: address } : {}) };
  for (const field of ['datatype', 'identity']) {
    if (Object.hasOwn(event, field) && event[field] === '') {
      diagnostics.push(diagnostic(
        'AES_EMPTY_FIELD',
        `Field '${field}' must not be empty when present`,
        { ...context, field },
      ));
    }
  }

  const hasDatatype = Object.hasOwn(event, 'datatype');
  const hasGenerics = Object.hasOwn(event, 'generics');
  const hasClarifiers = Object.hasOwn(event, 'clarifiers');
  if (!hasDatatype && (hasGenerics || hasClarifiers)) {
    diagnostics.push(diagnostic(
      'AES_DATATYPE_COMPONENTS',
      "Fields 'generics' and 'clarifiers' require 'datatype'",
      { ...context, field: hasGenerics ? 'generics' : 'clarifiers' },
    ));
  } else if (hasDatatype && (!hasGenerics || !hasClarifiers)) {
    diagnostics.push(diagnostic(
      'AES_DATATYPE_COMPONENTS',
      "A datatype requires explicit 'generics' and 'clarifiers' arrays",
      { ...context, field: !hasGenerics ? 'generics' : 'clarifiers' },
    ));
  } else if (hasDatatype) {
    try {
      assertDatatypeDescriptor({
        datatype: event.datatype,
        generics: event.generics,
        clarifiers: event.clarifiers,
      }, datatypeLimits);
      // Only traverse clarifier strings after the bounded descriptor check succeeds.
      validateDatatypeStringLimits(event.generics, datatypeLimits, diagnostics, context);
      validateDatatypeStringLimits(event.clarifiers, datatypeLimits, diagnostics, context);
    } catch (error) {
      diagnostics.push(diagnostic(
        error.code ?? 'AES_INVALID_DATATYPE',
        error.message,
        { ...context, field: 'datatype' },
      ));
    }
  }

  if (typeof event.origin === 'string' && !/^sha256:[0-9a-f]{64}$/u.test(event.origin)) {
    diagnostics.push(diagnostic(
      'AES_INVALID_ORIGIN',
      "Origin must be 'sha256:' followed by 64 lowercase hexadecimal digits",
      { ...context, field: 'origin' },
    ));
  }

  if (!Object.hasOwn(event, 'span') || typeof event.span !== 'string') return;
  if (!Object.hasOwn(event, 'origin')) {
    diagnostics.push(diagnostic(
      'AES_SPAN_REQUIRES_ORIGIN',
      "Field 'span' requires source identity in 'origin'",
      { ...context, field: 'span' },
    ));
  }
  const match = event.span.match(/^(0|[1-9][0-9]*):(0|[1-9][0-9]*)$/u);
  if (match === null || BigInt(match[1]) >= BigInt(match[2])) {
    diagnostics.push(diagnostic(
      'AES_INVALID_SPAN',
      "Span must be canonical 'start-byte:end-byte' with start-byte < end-byte",
      { ...context, field: 'span' },
    ));
  }
}

function validateReferenceTargets(referenceEvents, bodyEvents, diagnostics) {
  const bodyPaths = new Set(
    bodyEvents
      .filter(({ pathDetails }) => pathDetails !== undefined)
      .map(({ address }) => address),
  );
  for (const { event, index, address } of referenceEvents) {
    if (event.kind !== 'CloneReference' && event.kind !== 'PointerReference') continue;
    if (typeof event.value !== 'string' || event.value === '$') continue;
    try {
      parseCanonicalDataPath(event.value, 0);
    } catch {
      continue;
    }
    if (!bodyPaths.has(event.value)) {
      diagnostics.push(diagnostic(
        'AES_MISSING_REFERENCE_TARGET',
        `Missing reference target '${event.value}'`,
        { record: index, path: address, field: 'value', requiredPath: event.value },
      ));
    }
  }
}

// A parent must still be open on the preceding record's ancestry.
// Compare canonical index spellings without rounding large values to Number.
function validateHeaderOrder(events, diagnostics) {
  let previous;
  for (const { index, address, pathDetails } of events) {
    const depth = pathDetails.segments.length;
    if (depth > 1) {
      const parent = pathDetails.prefixes[depth - 2];
      const sibling = previous?.segments[depth - 1];
      const kind = pathDetails.segments[depth - 1].type;
      const prior = previous?.prefixes[depth - 1];
      if (previous?.prefixes[depth - 2] !== parent
          || (kind === 'attribute' && sibling && sibling.type !== 'attribute')
          || (kind === 'index' && sibling?.type === 'index'
              && (prior.length > address.length || (prior.length === address.length && prior > address)))) {
        diagnostics.push(diagnostic('AES_HEADER_ORDER', 'Header records must follow depth-first preorder',
          { record: index, path: address, field: 'header' }));
        return;
      }
    }
    previous = pathDetails;
  }
}

function validateCompleteStream(events, diagnostics, indexed) {
  const byPath = new Map();

  for (const candidate of events) {
    const { index, address, pathDetails } = candidate;
    if (pathDetails !== undefined) {
      if (byPath.has(address)) {
        diagnostics.push(diagnostic(
          'AES_DUPLICATE_PATH',
          `Duplicate record address '${address}'`,
          { record: index, path: address, firstRecord: byPath.get(address).index },
        ));
      } else {
        byPath.set(address, candidate);
      }
    }

  }

  for (const candidate of events) {
    const { event, index, address, pathDetails } = candidate;
    if (pathDetails === undefined) continue;
    if (pathDetails.segments.length === 1) {
      if (pathDetails.segments[0].type !== 'member') {
        diagnostics.push(diagnostic(
          'AES_MISSING_PARENT',
          "Only a member event can be a direct child of the unrepresented '$' root",
          { record: index, path: address, requiredPath: '$' },
        ));
      }
      continue;
    }

    const segment = pathDetails.segments.at(-1);
    const parentPath = pathDetails.prefixes.at(-2);
    const parent = byPath.get(parentPath);
    if (parent === undefined) {
      diagnostics.push(diagnostic(
        'AES_MISSING_PARENT',
        `Missing parent event '${parentPath}'`,
        { record: index, path: address, requiredPath: parentPath },
      ));
      continue;
    }

    if (indexed && event.kind === 'NodeHead') {
      // The terminal index was checked locally, even for partial streams.
      if (segment.type === 'index' && parent.event.kind !== 'NodeLiteral') {
        diagnostics.push(diagnostic('AES_INVALID_NODE_HEAD', 'NodeHead requires a NodeLiteral parent',
          { record: index, path: address, requiredPath: parentPath }));
      }
    } else if (segment.type === 'member' && parent.event.kind !== 'ObjectNode') {
      diagnostics.push(incompatibleParent(event, index, parentPath, parent.event.kind, 'ObjectNode'));
    } else if (indexed && segment.type === 'index' && parent.event.kind === 'NodeLiteral') {
      diagnostics.push(incompatibleParent(event, index, parentPath, parent.event.kind, 'ListNode, TupleLiteral, or NodeHead'));
    } else if (segment.type === 'index' && !INDEX_CONTAINER_KINDS.has(parent.event.kind)
        && !(indexed && parent.event.kind === 'NodeHead')) {
      diagnostics.push(incompatibleParent(event, index, parentPath, parent.event.kind, 'ListNode, TupleLiteral, or NodeLiteral'));
    }
  }
}

function validateIdentityUniqueness(events, diagnostics) {
  const identities = new Map();
  for (const { event, index, address } of events) {
    if (typeof event.identity !== 'string' || event.identity.length === 0) continue;
    if (identities.has(event.identity)) {
      diagnostics.push(diagnostic(
        'AES_DUPLICATE_IDENTITY',
        `Duplicate structural identity '${event.identity}'`,
        { record: index, path: address, field: 'identity', firstRecord: identities.get(event.identity) },
      ));
    } else {
      identities.set(event.identity, index);
    }
  }
}

function incompatibleParent(event, index, parentPath, actual, expected) {
  const addressField = recordAddressField(event);
  const address = addressField === null ? undefined : event[addressField];
  return diagnostic(
    'AES_INCOMPATIBLE_PARENT',
    `Parent '${parentPath}' has kind '${actual}'; expected ${expected}`,
    { record: index, path: address, requiredPath: parentPath },
  );
}

function recordAddressField(record) {
  if (record === null || typeof record !== 'object') return null;
  const hasPath = typeof record.path === 'string';
  const hasHeader = typeof record.header === 'string';
  return hasPath === hasHeader ? null : hasHeader ? 'header' : 'path';
}

function isAeonHeaderPath(details, mapping) {
  const member = details.segments[0];
  if (member?.type !== 'member') return false;
  return mapping === 'revised' || (member.value.startsWith('aeon:') && member.value.length > 5);
}

/** Use only after validating the entire stream under the same mapping. */
export function nativeAddressFromValidatedRecord(record, mapping) {
  if (record.header === undefined) return record.path;
  const { segments, prefixes } = parseCanonicalDataPath(record.header);
  const first = mapping === 'legacy' ? segments[0].value.slice(5) : segments[0].value;
  return '$.<"aeon">' + formatMemberSegment(first) + record.header.slice(prefixes[0].length);
}

function diagnostic(code, message, context = {}) {
  return { code, message, ...context };
}

function validatePathLimits(path, details, limits, diagnostics, context, field) {
  const before = diagnostics.length;
  if (details.segments.length > limits.maxPathDepth) {
    diagnostics.push(limitDiagnostic(
      'max_path_depth',
      details.segments.length,
      limits.maxPathDepth,
      { ...context, field },
    ));
  }
  validateCodepointLimit('max_path_characters', path, limits.maxPathCharacters, diagnostics, context, field);
  let attributeDepth = 0;
  let currentAttributeDepth = 0;
  for (const segment of details.segments) {
    currentAttributeDepth = segment.type === 'attribute' ? currentAttributeDepth + 1 : 0;
    attributeDepth = Math.max(attributeDepth, currentAttributeDepth);
  }
  if (attributeDepth > limits.maxAttributeDepth) {
    diagnostics.push(limitDiagnostic('max_attribute_depth', attributeDepth, limits.maxAttributeDepth, { ...context, field }));
  }
  for (const segment of details.segments) {
    if ((segment.type === 'member' || segment.type === 'attribute') && typeof segment.value === 'string') {
      validateCodepointLimit('max_key_segment_codepoints', segment.value, limits.maxKeySegmentCodepoints, diagnostics, context, field);
    }
  }
  return diagnostics.length === before;
}

function validateCodepointLimit(counter, value, limit, diagnostics, context, field) {
  let observed = 0;
  for (let offset = 0; offset < value.length; offset += value.codePointAt(offset) > 0xffff ? 2 : 1) {
    observed += 1;
  }
  if (observed > limit) diagnostics.push(limitDiagnostic(counter, observed, limit, { ...context, field }));
}

function validateDatatypeStringLimits(items, limits, diagnostics, context) {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (item?.kind === 'StringLiteral' && typeof item.value === 'string') {
      validateCodepointLimit('max_string_codepoints', item.value, limits.maxStringCodepoints, diagnostics, context, 'clarifiers');
    } else if (item !== null && typeof item === 'object') {
      validateDatatypeStringLimits(item.generics, limits, diagnostics, context);
      validateDatatypeStringLimits(item.clarifiers, limits, diagnostics, context);
    }
  }
}

function validateRepresentedStructuralLimits(events, limits, diagnostics) {
  const byPath = new Map();
  for (const candidate of events) {
    if (candidate.pathDetails !== undefined && typeof candidate.address === 'string' && !byPath.has(candidate.address)) {
      byPath.set(candidate.address, candidate);
    }
  }
  const directItems = new Map();
  for (const candidate of byPath.values()) {
    if (VALUE_CONTAINER_KINDS.has(candidate.event.kind)) {
      let depth = 1;
      for (let prefixIndex = candidate.pathDetails.prefixes.length - 2; prefixIndex >= 0; prefixIndex -= 1) {
        const parent = byPath.get(candidate.pathDetails.prefixes[prefixIndex]);
        if (parent !== undefined && VALUE_CONTAINER_KINDS.has(parent.event.kind)) depth += 1;
      }
      if (depth > limits.maxValueNestingDepth) {
        diagnostics.push(limitDiagnostic('max_value_nesting_depth', depth, limits.maxValueNestingDepth, {
          record: candidate.index, path: candidate.address, field: candidate.addressField,
        }));
      }
    }
    if (candidate.pathDetails.segments.at(-1)?.type !== 'index' || candidate.pathDetails.prefixes.length < 2) continue;
    const parentPath = candidate.pathDetails.prefixes.at(-2);
    directItems.set(parentPath, (directItems.get(parentPath) ?? 0) + 1);
  }
  for (const [path, observed] of directItems) {
    const parent = byPath.get(path);
    const entry = parent?.event.kind === 'ListNode'
      ? ['max_list_items', limits.maxListItems]
      : parent?.event.kind === 'TupleLiteral'
        ? ['max_tuple_items', limits.maxTupleItems]
        : undefined;
    if (entry !== undefined && observed > entry[1]) {
      diagnostics.push(limitDiagnostic(entry[0], observed, entry[1], {
        record: parent.index, path, field: parent.addressField,
      }));
    }
  }
}

export function limitDiagnostic(counter, observed, limit, context = {}) {
  return diagnostic(
    'AES_LIMIT_EXCEEDED',
    limitMessage(counter, observed, limit),
    { ...context, counter, observed, limit },
  );
}

export function decodePayloadBounded(payload, lineNumber, limits, state) {
  const decoded = decodePayload(payload, lineNumber);
  state.decodedPayloadBytes = addDecodedPayloadBytes(state.decodedPayloadBytes, decoded.value, limits, lineNumber);
  return decoded;
}

function addDecodedPayloadBytes(current, value, limits, lineNumber) {
  const observed = current + utf8ByteLength(value);
  assertTelexLimit('max_decoded_payload_bytes', observed, limits.maxDecodedPayloadBytes, lineNumber);
  return observed;
}

export function assertTelexLimit(counter, observed, limit, line) {
  if (observed <= limit) return;
  throw new TelexSyntaxError(
    limitMessage(counter, observed, limit),
    line,
    'TELEX_LIMIT_EXCEEDED',
    { counter, observed, limit },
  );
}

function assertEncodeStructuralLimits(records, profile, projection, limits) {
  const exhaustion = validateTelexRecords(records, { limits, profile, projection })
    .diagnostics.find((diagnostic) => diagnostic.code === 'AES_LIMIT_EXCEEDED');
  if (exhaustion === undefined) return;
  assertTelexLimit(exhaustion.counter, exhaustion.observed, exhaustion.limit);
}

function limitMessage(counter, observed, limit) {
  return `${counter} observed value ${observed} exceeds configured limit ${limit}`;
}

function compareTelexFields([left], [right]) {
  return compareTelexFieldNames(left, right);
}

function compareTelexFieldNames(left, right) {
  const leftRank = TELEX_FIELD_ORDER.get(left);
  const rightRank = TELEX_FIELD_ORDER.get(right);
  if (leftRank !== undefined || rightRank !== undefined) {
    if (leftRank === undefined) return 1;
    if (rightRank === undefined) return -1;
    return leftRank - rightRank;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

export function hasCanonicalFieldOrder(record) {
  const fields = record instanceof Map ? record.keys() : Object.keys(record);
  let previous;
  for (const field of fields) {
    if (previous !== undefined && compareTelexFieldNames(previous, field) > 0) return false;
    previous = field;
  }
  return true;
}

function hasCanonicalEntryOrder(entries) {
  for (let index = 1; index < entries.length; index += 1) {
    if (compareTelexFieldNames(entries[index - 1][0], entries[index][0]) > 0) return false;
  }
  return true;
}

export function decodeWireRecord(fields, datatypeLine, datatypeComponentLine, datatypeLimits) {
  const record = {};
  let canonical = true;
  for (const [field, value] of fields) {
    if (field === 'generics' || field === 'clarifiers') {
      throw new TelexSyntaxError(
        `Logical AES field '${field}' must be encoded through the Telex datatype line`,
        datatypeComponentLine,
        'TELEX_INVALID_DATATYPE',
      );
    }
    if (field !== 'datatype') {
      record[field] = value;
      continue;
    }
    let descriptor;
    try {
      descriptor = parseDatatypeDescriptor(value, datatypeLimits);
    } catch (error) {
      throw new TelexSyntaxError(
        error.message,
        datatypeLine,
        error.code ?? 'TELEX_INVALID_DATATYPE',
        error.counter === undefined
          ? {}
          : { counter: error.counter, observed: error.observed, limit: error.limit },
      );
    }
    canonical &&= formatDatatypeDescriptor(descriptor, datatypeLimits) === value;
    record.datatype = descriptor.datatype;
    record.generics = descriptor.generics;
    record.clarifiers = descriptor.clarifiers;
  }
  return { record, canonical };
}

function encodeWireRecord(source, recordIndex, datatypeLimits) {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    throw new TypeError(`Telex record ${recordIndex + 1} must be an object or Map`);
  }
  const logicalEntries = source instanceof Map ? [...source.entries()] : Object.entries(source);
  const hasDatatype = source instanceof Map ? source.has('datatype') : Object.hasOwn(source, 'datatype');
  const hasGenerics = source instanceof Map ? source.has('generics') : Object.hasOwn(source, 'generics');
  const hasClarifiers = source instanceof Map ? source.has('clarifiers') : Object.hasOwn(source, 'clarifiers');
  if (!hasDatatype && (hasGenerics || hasClarifiers)) {
    throw new TypeError(`Telex record ${recordIndex + 1} has datatype components without datatype`);
  }
  if (hasDatatype && (!hasGenerics || !hasClarifiers)) {
    throw new TypeError(`Telex record ${recordIndex + 1} requires generics and clarifiers arrays with datatype`);
  }

  let wireDatatype;
  if (hasDatatype) {
    const descriptor = {
      datatype: source instanceof Map ? source.get('datatype') : source.datatype,
      generics: source instanceof Map ? source.get('generics') : source.generics,
      clarifiers: source instanceof Map ? source.get('clarifiers') : source.clarifiers,
    };
    wireDatatype = formatDatatypeDescriptor(descriptor, datatypeLimits);
  }

  const entries = [];
  for (const [field, value] of logicalEntries) {
    if (field === 'generics' || field === 'clarifiers') continue;
    entries.push([field, field === 'datatype' ? wireDatatype : value]);
  }
  return entries;
}

function canonicalPathPrefixes(path) {
  return parseCanonicalDataPath(path).prefixes;
}

// Keep counting segments for exact limit diagnostics without retaining excess prefixes.
export function parseCanonicalDataPath(path, maxPrefixes = Infinity) {
  if (!path.startsWith('$')) {
    throw new TypeError(`Expected an absolute canonical path: ${path}`);
  }
  if (path === '$') return { prefixes: [], segments: [] };

  const prefixes = [];
  const segments = [];
  let cursor = 1;
  while (cursor < path.length) {
    if (path.startsWith('.@.', cursor)) {
      cursor += 3;
      const member = readMember(path, cursor);
      cursor = member.end;
      segments.push({ type: 'attribute', value: member.value });
    } else if (path[cursor] === '.') {
      cursor += 1;
      const member = readMember(path, cursor);
      cursor = member.end;
      segments.push({ type: 'member', value: member.value });
    } else if (path[cursor] === '[') {
      const index = path.slice(cursor).match(/^\[(?:0|[1-9][0-9]*)\]/u);
      if (!index) throw new TypeError(`Invalid canonical index in path: ${path}`);
      cursor += index[0].length;
      segments.push({ type: 'index', value: Number(index[0].slice(1, -1)) });
    } else {
      throw new TypeError(`Invalid canonical path segment in: ${path}`);
    }
    if (segments.length <= maxPrefixes) prefixes.push(path.slice(0, cursor));
  }
  return { prefixes, segments };
}

function readMember(path, cursor) {
  if (path[cursor] === '[') {
    if (path[cursor + 1] !== '"') {
      throw new TypeError(`Expected a quoted canonical member in path: ${path}`);
    }
    let quoteEnd = cursor + 2;
    let escaped = false;
    for (; quoteEnd < path.length; quoteEnd += 1) {
      const character = path[quoteEnd];
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        break;
      }
    }
    if (path[quoteEnd] !== '"' || path[quoteEnd + 1] !== ']') {
      throw new TypeError(`Unterminated quoted canonical member in path: ${path}`);
    }
    const encoded = path.slice(cursor + 1, quoteEnd + 1);
    let decoded;
    try {
      decoded = JSON.parse(encoded);
    } catch {
      throw new TypeError(`Invalid quoted canonical member in path: ${path}`);
    }
    if (typeof decoded !== 'string'
      || BARE_PATH_MEMBER.test(decoded)
      || hasLoneSurrogate(decoded)
      || JSON.stringify(decoded) !== encoded) {
      throw new TypeError(`Non-canonical quoted member in path: ${path}`);
    }
    return { end: quoteEnd + 2, value: decoded };
  }

  const member = path.slice(cursor).match(/^[A-Za-z_][A-Za-z0-9_]*/u);
  if (!member) throw new TypeError(`Invalid canonical member in path: ${path}`);
  return { end: cursor + member[0].length, value: member[0] };
}

function hasLoneSurrogate(value) {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function decodePayload(payload, lineNumber) {
  if (!PAYLOAD_REQUIRES_ESCAPING.test(payload)) {
    return { value: payload, canonical: true };
  }
  let value = '';
  let canonical = true;
  for (let index = 0; index < payload.length; index += 1) {
    const character = payload[index];
    const codePoint = payload.codePointAt(index);
    if (character !== '\\') {
      if (codePoint <= 0x1f || codePoint === 0x7f) {
        throw new TelexSyntaxError(
          'Unescaped control character in payload',
          lineNumber,
          'TELEX_UNESCAPED_CONTROL',
        );
      }
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
        throw new TelexSyntaxError(
          'Payload contains a surrogate instead of a Unicode scalar',
          lineNumber,
          'TELEX_INVALID_UNICODE_SCALAR',
        );
      }
      value += String.fromCodePoint(codePoint);
      if (codePoint > 0xffff) index += 1;
      continue;
    }

    const escape = payload[++index];
    if (escape === undefined) {
      throw new TelexSyntaxError('Incomplete escape', lineNumber, 'TELEX_INCOMPLETE_ESCAPE');
    }
    const short = { '\\': '\\', n: '\n', r: '\r', t: '\t', 0: '\0' }[escape];
    if (short !== undefined) {
      value += short;
      continue;
    }
    if (escape !== 'u' || payload[index + 1] !== '{') {
      throw new TelexSyntaxError(`Unknown escape: \\${escape}`, lineNumber, 'TELEX_UNKNOWN_ESCAPE');
    }
    const close = payload.indexOf('}', index + 2);
    if (close === -1) {
      throw new TelexSyntaxError(
        'Unterminated Unicode escape',
        lineNumber,
        'TELEX_UNTERMINATED_UNICODE_ESCAPE',
      );
    }
    const digits = payload.slice(index + 2, close);
    if (!/^[0-9A-Fa-f]{1,6}$/u.test(digits)) {
      throw new TelexSyntaxError('Invalid Unicode escape', lineNumber, 'TELEX_INVALID_UNICODE_ESCAPE');
    }
    const scalar = Number.parseInt(digits, 16);
    if (scalar > 0x10ffff || (scalar >= 0xd800 && scalar <= 0xdfff)) {
      throw new TelexSyntaxError(
        'Unicode escape is not a scalar value',
        lineNumber,
        'TELEX_INVALID_UNICODE_SCALAR',
      );
    }
    if (digits !== scalar.toString(16).toUpperCase()) canonical = false;
    if ({ 0: '\0', 9: '\t', A: '\n', D: '\r' }[digits.toUpperCase()] !== undefined) {
      canonical = false;
    }
    value += String.fromCodePoint(scalar);
    index = close;
  }
  return { value, canonical };
}

function encodePayload(payload) {
  if (!PAYLOAD_REQUIRES_ESCAPING.test(payload)) return payload;
  let encoded = '';
  for (const character of payload) {
    const scalar = character.codePointAt(0);
    if (scalar >= 0xd800 && scalar <= 0xdfff) {
      throw new TypeError('Telex payloads must contain Unicode scalar values');
    }
    switch (character) {
      case '\\': encoded += '\\\\'; break;
      case '\n': encoded += '\\n'; break;
      case '\r': encoded += '\\r'; break;
      case '\t': encoded += '\\t'; break;
      case '\0': encoded += '\\0'; break;
      default:
        encoded += scalar < 0x20 || scalar === 0x7f
          ? `\\u{${scalar.toString(16).toUpperCase()}}`
          : character;
    }
  }
  return encoded;
}
