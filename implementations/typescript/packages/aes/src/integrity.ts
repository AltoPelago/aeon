import { readAesEvents, AesStreamError, type AesStream, type EventOptions } from './interchange.js';
import { AEON_DOCUMENT_PROJECTION } from './telex.js';
import { sha256Hex } from './sha256.js';

export interface AesIntegrityPolicy {
    readonly ordering: 'aes.order.exact.v1' | 'aes.order.canonical-semantic.v1';
    readonly scope: 'aes.scope.body.v1' | 'aes.scope.document.v1';
    readonly provenance: 'aes.provenance.excluded.v1' | 'aes.provenance.included.v1';
    readonly digest: 'sha256';
}

const encoder = new TextEncoder();

function compare(a: Uint8Array, b: Uint8Array): number {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
        if (a[i] !== b[i]) return a[i]! - b[i]!;
    }
    return a.length - b.length;
}

function structural(value: unknown): string {
    if (value === null) return 'n';
    if (typeof value === 'string') {
        if (/[\uD800-\uDFFF]/u.test(value)) throw new TypeError('AES integrity requires Unicode scalars');
        return 's' + encoder.encode(value).byteLength + ':' + value;
    }
    if (Array.isArray(value)) return 'l' + value.length + ':' + value.map(structural).join('');
    if (typeof value !== 'object') throw new TypeError('Unsupported AES integrity value');
    const entries = Object.entries(value).sort(([a], [b]) => compare(encoder.encode(a), encoder.encode(b)));
    return 'm' + entries.length + ':' + entries.map(([key, item]) => structural(key) + structural(item)).join('');
}

/** Validate the entire stream before applying scope, provenance or ordering. */
export function aesIntegrityBytes(stream: AesStream, policy: AesIntegrityPolicy, options: EventOptions = {}): Uint8Array {
    const { records, projection, profile } = readAesEvents(stream, options);
    const { ordering, scope, provenance, digest } = policy;
    if (digest !== 'sha256' || !['aes.order.exact.v1', 'aes.order.canonical-semantic.v1'].includes(ordering)
        || !['aes.provenance.included.v1', 'aes.provenance.excluded.v1'].includes(provenance)
        || !(scope === 'aes.scope.body.v1' || (scope === 'aes.scope.document.v1' && projection === AEON_DOCUMENT_PROJECTION))) {
        throw new TypeError('Invalid AES integrity policy or projection');
    }
    const covered = records.filter(record => scope === 'aes.scope.document.v1' || record.path !== undefined)
        .map(({ origin, span, ...record }) => provenance === 'aes.provenance.excluded.v1' ? record
            : { ...record, ...(origin === undefined ? {} : { origin }), ...(span === undefined ? {} : { span }) });
    if (ordering === 'aes.order.canonical-semantic.v1') {
        const addresses = new Set<string>();
        const keys = new Map(covered.map(record => {
            const key = record.header === undefined ? '1' + record.path : '0' + record.header;
            if (addresses.has(key)) throw new AesStreamError([{
                code: 'AES_INTEGRITY_AMBIGUOUS_CANONICAL_ORDER', message: 'Repeated address in canonical order',
            }]);
            addresses.add(key);
            return [record, encoder.encode(key)];
        }));
        covered.sort((a, b) => compare(keys.get(a)!, keys.get(b)!));
    }
    return encoder.encode('aes.integrity.v1\0' + structural({
        integrity: 'aes.integrity.v1', events: 'aes.events.v1', profile, projection,
        ordering, scope, provenance, digest, records: covered,
    }));
}

export function aesIntegrityDigest(stream: AesStream, policy: AesIntegrityPolicy, options: EventOptions = {}): string {
    return sha256Hex(aesIntegrityBytes(stream, policy, options));
}
