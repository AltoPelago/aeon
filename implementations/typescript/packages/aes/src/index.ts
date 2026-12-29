/**
 * @altopelago/aeon-aes - AEON Assignment Event Stream Package
 * 
 * Produces Assignment Events from parsed AEON documents.
 */

export * from './paths.js';
export * from './events.js';
export * from './candidate.js';
export * from './references.js';
export * from './modes.js';
export * from './resolve.js';
export * from './materialization.js';
export * from './portable.js';
export * from './telex.js';
export * from './film.js';
export * from './header-cutover.js';
export * from './header-cutover-source.js';
export * from './radix.js';

export { formatReferenceTargetPath, resolveEventSubpath } from './reference-target.js';
export { indexReferenceOrder } from './reference-order.js';
export * from './prose.js';
export * from './interchange.js';
export * from './integrity.js';
