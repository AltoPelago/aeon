/** One-shot adapter for reader operations in the experimental AES header cutover CTS. */
import { readFileSync } from 'node:fs';
import {
  FilmDecodeError,
  HeaderCutoverError,
  inspectHeaderCutoverFilmLayout,
  readHeaderCutoverFilm,
  readHeaderCutoverTelex,
  TAGGED_FILM_LAYOUT_REVISION,
  TelexSyntaxError,
  validateHeaderCutoverRecords,
} from '../implementations/typescript/packages/aes/dist/index.js';

function context(inputMappingRevision, routeMappingRevision, filmLayoutRevision) {
  return { inputMappingRevision, routeMappingRevision, filmLayoutRevision };
}

function filmBytes(wire) {
  if (typeof wire !== 'string' || !/^(?:[0-9a-fA-F]{2})*$/u.test(wire)) {
    throw new TypeError('Film wire must be contiguous hexadecimal bytes');
  }
  return Buffer.from(wire, 'hex');
}

function readCarrier(fixture, pins) {
  if (fixture.carrier === 'telex') return readHeaderCutoverTelex(fixture.wire, pins);
  if (fixture.carrier === 'film_hex') return readHeaderCutoverFilm(filmBytes(fixture.wire), pins);
  throw new TypeError('Unsupported carrier selector');
}

function streamShape(stream) {
  return {
    profile: stream.profile, profile_explicit: stream.profileExplicit,
    projection: stream.projection, projection_explicit: stream.projectionExplicit,
    records: stream.records,
  };
}

function run(request) {
  if (request.lane !== 'aes-header-cutover') throw new TypeError('Unsupported CTS lane');
  const f = request.fixture;
  switch (f.operation) {
    case 'admit-carriers': {
      const read = readCarrier(f, context(f.input_mapping_revision, f.route_mapping_revision, f.film_layout_revision));
      return { native_addresses: read.nativeAddresses, stream: streamShape(read.stream) };
    }
    case 'decode-carrier': {
      const read = readCarrier(f, context(f.mapping_revision, f.mapping_revision, f.film_layout_revision));
      return { stream: streamShape(read.stream) };
    }
    case 'validate-records':
      if (f.node_layout_revision !== undefined && f.node_layout_revision !== TAGGED_FILM_LAYOUT_REVISION) {
        throw new HeaderCutoverError('AES_COMPAT_UNSUPPORTED_CONTRACT', 'context', 'Unsupported logical node layout');
      }
      validateHeaderCutoverRecords(f.records, context(f.mapping_revision, f.mapping_revision), {
        profile: f.profile, projection: f.projection,
      });
      return {};
    case 'decode-film-layout':
      return { stream: streamShape(inspectHeaderCutoverFilmLayout(filmBytes(f.wire), f.film_layout_revision)) };
    default:
      throw new TypeError(`Operation outside the reader scope: ${f.operation}`);
  }
}

try {
  const result = run(JSON.parse(readFileSync(0, 'utf8')));
  console.log(JSON.stringify({ ok: true, errors: [], warnings: [], result }));
} catch (error) {
  if (!(error instanceof HeaderCutoverError || error instanceof FilmDecodeError || error instanceof TelexSyntaxError)) {
    throw error;
  }
  console.log(JSON.stringify({
    ok: false, errors: [{ code: error.code, path: null, span: null, phase: null }], warnings: [],
    result: { stage: error.stage ?? 'telex' },
  }));
}
