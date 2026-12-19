/** One-shot adapter for reader and source-carrier operations in the experimental AES cutover CTS. */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  admitHeaderCutoverMigrationEvidence,
  encodeHeaderCutoverFilm,
  encodeHeaderCutoverTelexStaged,
  encodeTelex,
  FilmDecodeError,
  HeaderCutoverError,
  HeaderCutoverStagedError,
  inspectHeaderCutoverFilmLayout,
  projectHeaderCutoverSource,
  readHeaderCutoverFilm,
  readHeaderCutoverTelex,
  reprojectHeaderCutoverRecords,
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

function carrierStream(value) {
  if (value === null || typeof value !== 'object' || !Array.isArray(value.records)
      || typeof value.profile !== 'string' || typeof value.profile_explicit !== 'boolean'
      || typeof value.projection_explicit !== 'boolean'
      || (value.profile_explicit ? value.profile.length === 0 : value.profile !== 'aes.complete.v1')
      || (value.projection_explicit
        ? typeof value.projection !== 'string' || value.projection.length === 0
        : value.projection !== null)) {
    throw new TypeError('Invalid CTS carrier stream context');
  }
  return {
    profile: value.profile, profileExplicit: value.profile_explicit,
    projection: value.projection, projectionExplicit: value.projection_explicit,
    records: value.records,
  };
}

function encodeCarrier(fixture) {
  const stream = carrierStream(fixture.stream);
  const pins = context(fixture.mapping_revision, fixture.mapping_revision, fixture.film_layout_revision);
  if (fixture.carrier === 'telex') {
    validateHeaderCutoverRecords(stream.records, pins, {
      profile: stream.profile, projection: stream.projection,
    });
    return encodeTelex(stream.records, {
      ...(stream.profileExplicit ? { profile: stream.profile } : {}),
      ...(stream.projectionExplicit ? { projection: stream.projection } : {}),
    });
  }
  if (fixture.carrier === 'film_hex') {
    return Buffer.from(encodeHeaderCutoverFilm(stream, pins)).toString('hex');
  }
  throw new TypeError('Unsupported carrier selector');
}

function run(request) {
  if (request.lane !== 'aes-header-cutover') throw new TypeError('Unsupported CTS lane');
  const f = request.fixture;
  switch (f.operation) {
    case 'project-source': {
      if (f.provenance !== 'omit') throw new TypeError('Unsupported source provenance mode');
      const projected = projectHeaderCutoverSource(f.source, {
        coreRevision: f.core_revision, outputMappingRevision: f.mapping_revision,
      }, { profile: f.profile, projection: f.projection });
      return { native_addresses: projected.nativeAddresses, records: projected.records };
    }
    case 'encode-carrier':
      return { wire: encodeCarrier(f) };
    case 'reproject-records': {
      if (f.film_layout_revision !== undefined && f.film_layout_revision !== TAGGED_FILM_LAYOUT_REVISION) {
        throw new HeaderCutoverError('AES_COMPAT_UNSUPPORTED_CONTRACT', 'context',
          'Unsupported logical node layout');
      }
      return reprojectHeaderCutoverRecords(f.records, {
        sourceMappingRevision: f.source_mapping_revision,
        targetMappingRevision: f.target_mapping_revision,
      }, { profile: f.profile, projection: f.projection });
    }
    case 'verify-migration-evidence': {
      if (typeof f.carriers?.telex !== 'string') throw new TypeError('Missing Telex carrier');
      const film = filmBytes(f.carriers.film_hex);
      const claimId = `sha256:${createHash('sha256').update(f.carriers.telex).update(film).digest('hex')}`;
      admitHeaderCutoverMigrationEvidence({ claimId, mappingBinding: f.carriers }, {
        sourceMappingRevision: f.source_mapping_revision,
        targetMappingRevision: f.target_mapping_revision,
        // The candidate CTS supplies these external verification outcomes as fixture facts.
        verifyContentClaim: id => f.digest_matches === true && id === claimId,
        verifyMappingBinding: binding => binding === f.carriers && f.mapping_binding_authenticated === true
          ? { mappingRevision: f.source_mapping_revision, claimId } : null,
      });
      return {};
    }
    case 'release-staged-transcode': {
      if (f.terminal_validation !== true || f.provisional_output !== true) {
        throw new TypeError('This CTS operation requires terminal validation of provisional output');
      }
      const staged = encodeHeaderCutoverTelexStaged(
        f.records, context(f.mapping_revision, f.mapping_revision),
        { profile: f.profile, projection: f.projection },
      );
      return { wire: staged.wire, released_bytes: staged.releasedBytes, discard_staging: false };
    }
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
  if (!(error instanceof HeaderCutoverError || error instanceof HeaderCutoverStagedError
      || error instanceof FilmDecodeError || error instanceof TelexSyntaxError)) {
    throw error;
  }
  console.log(JSON.stringify({
    ok: false, errors: [{ code: error.code, path: null, span: null, phase: null }], warnings: [],
    result: {
      stage: error.stage ?? 'telex',
      ...(error instanceof HeaderCutoverStagedError ? {
        released_bytes: error.releasedBytes,
        discard_staging: error.discardStaging,
        staged_bytes: error.stagedBytes,
      } : {}),
    },
  }));
}
