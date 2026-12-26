import { normalizeProse } from '@altopelago/aeon-parser';
import { validateTelexRecordsForMapping } from './telex-internal.js';
import { AEON_DOCUMENT_PROJECTION, type TelexValidationOptions, type TelexValidationResult } from './telex.js';
import type { PortableAesEvent } from './portable.js';

export interface AesProseLiteral {
    readonly kind: 'ProseLiteral';
    readonly value: string;
}

export function constructProse(text: string): AesProseLiteral {
    return { kind: 'ProseLiteral', value: normalizeProse(text) };
}

export function convertProse(event: PortableAesEvent): PortableAesEvent {
    if (event.kind !== 'StringLiteral' || typeof event.value !== 'string'
        || event.datatype !== undefined || event.generics !== undefined || event.clarifiers !== undefined) {
        throw new TypeError('Explicit conversion requires an untyped string event');
    }
    return { ...event, ...constructProse(event.value) };
}

/** Generic event validation, independent of AEON field and descriptor compatibility. */
export function validateAesEvents(events: readonly unknown[], options: TelexValidationOptions = {}): TelexValidationResult {
    return validateTelexRecordsForMapping(events, {
        projection: AEON_DOCUMENT_PROJECTION, ...options,
    }, 'revised', 'header-prose') as TelexValidationResult;
}
