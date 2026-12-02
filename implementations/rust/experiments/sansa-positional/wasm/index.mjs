// The generated wasm-bindgen file and its numeric pointers are implementation details.
import initWasm, {
  RawDocument,
  RawResolveOptions,
  raw_parse_positional_address,
} from './aeon_sansa_positional_wasm.js';

const documents = new WeakMap();
const addresses = new WeakMap();
const bindings = new WeakMap();
const construction = Symbol();
const unpairedSurrogate = /[\uD800-\uDFFF]/u;
const maxSourceUnits = 131_072;
const maxLocalAllowance = 1_000_000;
const maxWasmIndex = 0xffff_ffff;

export async function init(input) {
  await initWasm(input === undefined ? undefined : { module_or_path: input });
}

function requireHandle(store, value, kind) {
  const handle = store.get(value);
  if (handle === undefined) throw new TypeError(`Expected a native ${kind}`);
  return handle;
}

function optionsRecord(options) {
  if (options == null) return undefined;
  if (typeof options === 'object') {
    const prototype = Object.getPrototypeOf(options);
    if (prototype === Object.prototype || prototype === null) return options;
  }
  throw new TypeError('Expected a plain options object');
}

function ownOption(options, field) {
  if (options === undefined) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(options, field);
  if (descriptor === undefined) return undefined;
  if (!Object.hasOwn(descriptor, 'value')) {
    throw new TypeError(`Expected an own data property for ${field}`);
  }
  return descriptor.value;
}

function unsigned(value, maximum) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function sourceError(source) {
  if (typeof source !== 'string') {
    return { code: 'SANSA_RESOLVE_INVALID_ADDRESS', message: 'Expected positional source text or a prepared address', index: 0 };
  }
  if (source.length > maxSourceUnits) {
    return {
      code: 'SANSA_PROPERTY_LIMIT_EXCEEDED', message: 'Positional source limit exceeded', index: 0,
      limitKind: 'addressCodeUnits', limit: maxSourceUnits, observed: maxSourceUnits + 1,
    };
  }
  if (unpairedSurrogate.test(source)) {
    return { code: 'SANSA_RESOLVE_INVALID_ADDRESS', message: 'Expected Unicode scalar values in positional source', index: 0 };
  }
}

function prepare(source, ceiling, includeWarnings = false) {
  let parsed = raw_parse_positional_address(source, ceiling);
  try {
    const error = parsed.error_json();
    if (error !== undefined) return { error: JSON.parse(error) };
    const warnings = includeWarnings ? JSON.parse(parsed.warnings_json()) : undefined;
    const owner = parsed;
    parsed = undefined;
    return { address: owner.into_address(), warnings };
  } finally {
    parsed?.free();
  }
}

export class PreparedAddress {
  constructor(key, raw) {
    if (key !== construction) throw new TypeError('Use parsePositionalAddress to prepare an address');
    addresses.set(this, raw);
    Object.freeze(this);
  }

  get canonical() { return requireHandle(addresses, this, 'PreparedAddress').canonical(); }
  get isExact() { return requireHandle(addresses, this, 'PreparedAddress').is_exact(); }
  get ranks() { return JSON.parse(requireHandle(addresses, this, 'PreparedAddress').ranks_json()); }
}

export function parsePositionalAddress(source, options) {
  const issue = sourceError(source);
  if (issue !== undefined) return { ok: false, errors: [issue] };
  const ceiling = ownOption(optionsRecord(options), 'maxPositionIndex');
  if (ceiling !== undefined && !unsigned(ceiling, maxWasmIndex)) {
    throw new RangeError('maxPositionIndex must be an unsigned 32-bit integer');
  }
  const parsed = prepare(source, ceiling, true);
  if (parsed.error !== undefined) return { ok: false, errors: [parsed.error] };
  return { ok: true, address: new PreparedAddress(construction, parsed.address), warnings: parsed.warnings };
}

export function renderPositionalAddress(address) {
  return requireHandle(addresses, address, 'PreparedAddress').canonical();
}

export class Binding {
  constructor(key, raw) {
    if (key !== construction) throw new TypeError('Bindings come from a document or its results');
    bindings.set(this, raw);
    Object.freeze(this);
  }

  get address() { return requireHandle(bindings, this, 'Binding').address(); }
  get name() { return requireHandle(bindings, this, 'Binding').name(); }
  get index() { return requireHandle(bindings, this, 'Binding').index(); }
  get nodeTag() { return requireHandle(bindings, this, 'Binding').node_tag(); }
  get representationKind() { return requireHandle(bindings, this, 'Binding').representation_kind(); }

  sameOccurrence(other) {
    const left = requireHandle(bindings, this, 'Binding');
    const right = bindings.get(other);
    return right !== undefined && left.same_occurrence(right);
  }
}

const allowanceFields = [
  ['maxPositionCandidates', 10_000, maxLocalAllowance, 'SANSA_RESOLVE_INVALID_POSITION_LIMIT'],
  ['maxPositionGroups', 1_000, maxLocalAllowance, 'SANSA_RESOLVE_INVALID_POSITION_LIMIT'],
  ['maxPositionBufferedBindings', 8_192, maxLocalAllowance, 'SANSA_RESOLVE_INVALID_POSITION_LIMIT'],
  ['maxBindings', undefined, maxWasmIndex, 'SANSA_RESOLVE_INVALID_BINDING_LIMIT'],
  ['maxPropertyInspections', 10_000, maxLocalAllowance, 'SANSA_RESOLVE_INVALID_PROPERTY_LIMIT'],
  ['maxIdentityInspections', 10_000, maxWasmIndex, 'SANSA_RESOLVE_INVALID_IDENTITY_LIMIT'],
];

function resolveSetup(options) {
  const record = optionsRecord(options);
  const allowances = [];
  for (const [name, fallback, maximum, code] of allowanceFields) {
    const value = ownOption(record, name);
    if (value !== undefined && !unsigned(value, maximum)) {
      return { error: { code, budget: name, message: 'Invalid standalone Resolve allowance' } };
    }
    allowances.push(value === undefined ? fallback : value);
  }
  const shouldCancel = ownOption(record, 'shouldCancel');
  if (shouldCancel !== undefined && typeof shouldCancel !== 'function') {
    return { error: { code: 'SANSA_RESOLVE_INVALID_POSITION_CANCELLATION', message: 'Expected a callable cancellation check' } };
  }
  const context = ownOption(record, 'contextualRoot');
  const root = context == null ? undefined : requireHandle(bindings, context, 'Binding');
  return { options: new RawResolveOptions(...allowances, shouldCancel), root };
}

function failure(error, phase) {
  if (phase !== undefined) error.phase = phase;
  return { ok: false, bindings: [], errors: [error] };
}

function unwrapOutput(raw) {
  let owned = raw;
  try {
    if (!owned.is_ok()) return { ok: false, bindings: [], errors: JSON.parse(owned.errors_json()) };
    const diagnostics = JSON.parse(owned.diagnostics_json());
    owned = undefined;
    const selected = raw.into_bindings().map(binding => new Binding(construction, binding));
    return { ok: true, bindings: selected, diagnostics };
  } finally {
    owned?.free();
  }
}

export class Document {
  constructor(source, options) {
    const scope = ownOption(optionsRecord(options), 'scope') ?? 'payload';
    if (scope !== 'payload' && scope !== 'header') {
      throw new RangeError('scope must be payload or header');
    }
    if (typeof source !== 'string' || unpairedSurrogate.test(source)) {
      throw new TypeError('Expected AEON source containing Unicode scalar values');
    }
    documents.set(this, new RawDocument(source, scope === 'header'));
    Object.freeze(this);
  }

  get root() {
    return new Binding(construction, requireHandle(documents, this, 'Document').root());
  }

  resolve(input, options) {
    const document = requireHandle(documents, this, 'Document');
    let address = addresses.get(input);
    let temporary;
    if (address === undefined) {
      const issue = sourceError(input);
      if (issue !== undefined) return failure(issue, 'parse');
      const parsed = prepare(input);
      if (parsed.error !== undefined) return failure(parsed.error, 'parse');
      address = temporary = parsed.address;
    }
    let settings;
    try {
      const setup = resolveSetup(options);
      if (setup.error !== undefined) return failure(setup.error);
      settings = setup.options;
      const raw = setup.root === undefined
        ? document.resolve(address, settings)
        : document.resolve_context(address, settings, setup.root);
      return unwrapOutput(raw);
    } finally {
      settings?.free();
      temporary?.free();
    }
  }
}
