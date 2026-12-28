/**
 * @altopelago/aeos-core - Rules: Kind and Datatype Checks
 *
 * Phase 5: Literal kind validation.
 */

import type { DiagContext } from '../diag/emit.js';
import { createDiag, emitError } from '../diag/emit.js';
import { ErrorCodes } from '../diag/codes.js';
import type { Span } from '../types/spans.js';
import type { RuleIndex } from './schemaIndex.js';

/**
 * Event value with type and span
 */
interface TypedValue {
    type: string;
    raw?: string;
    datatype?: string;
    span: Span;
}

export function checkDatatypes(
    ruleIndex: RuleIndex,
    events: ReadonlyMap<string, TypedValue>,
    ctx: DiagContext,
): void {
    for (const [path, rule] of ruleIndex) {
        const expectedDatatype = rule.constraints.datatype;
        const event = events.get(path);
        if (!event) continue;
        if (expectedDatatype !== undefined && event.datatype !== expectedDatatype) {
            emitError(ctx, createDiag(
                path,
                event.span,
                `Datatype mismatch: expected ${expectedDatatype}, got ${event.datatype ?? 'none'}`,
                ErrorCodes.DATATYPE_MISMATCH
            ));
        }
    }
}

/**
 * Check kind constraints for events matching schema rules.
 *
 * For each event whose path has a `kind` constraint in the schema,
 * verify the value's literal kind matches the constraint.
 *
 * @param ruleIndex - Schema rule index (path → rule)
 * @param events - Map of path → event value info
 * @param ctx - Diagnostic context
 */
export function checkKinds(
    ruleIndex: RuleIndex,
    events: ReadonlyMap<string, TypedValue>,
    ctx: DiagContext,
    parentContext: ReadonlyMap<string, Pick<TypedValue, 'type'>> = events,
): void {
    for (const [path, rule] of ruleIndex) {
        const expectedKind = rule.constraints.kind;

        const event = events.get(path);
        if (!event) continue; // Missing path handled by presence check

        const actualKind = event.type;

        if (expectedKind === undefined) continue;

        if (!kindMatches(actualKind, expectedKind, event.raw, rule.constraints)) {
            const parentPath = path.replace(/\[\d+\]$/, '');
            const parentKind = parentPath !== path ? parentContext.get(parentPath)?.type : undefined;
            emitError(ctx, createDiag(
                path,
                event.span,
                `Kind mismatch: expected ${expectedKind}, got ${actualKind}`,
                /\[\d+\]$/.test(path) && parentKind === 'TupleLiteral'
                    ? ErrorCodes.TUPLE_ELEMENT_KIND_MISMATCH
                    : ErrorCodes.KIND_MISMATCH
            ));
        }
    }
}

/** Native AES uses value.type for its representation kind. */
export function kindMatches(
    actual: string,
    expected: string,
    raw?: string,
    constraints?: { readonly nullable?: boolean; readonly allow_infinity?: boolean; readonly allow_nan?: boolean },
): boolean {
    if (actual === expected) return true;
    if (constraints?.nullable === true && actual === 'NullLiteral') return true;
    if (expected === 'NumberLiteral') {
        return (constraints?.allow_infinity === true && actual === 'InfinityLiteral')
            || (constraints?.allow_nan === true && actual === 'NaNLiteral');
    }
    if (actual === 'ListLiteral' && expected === 'ListNode') return true;
    // Core represents WTC syntax as a DateTimeLiteral with a temporal-context suffix.
    return actual === 'DateTimeLiteral' && expected === 'WTCDateTimeLiteral' && raw?.includes('&') === true;
}

export function checkContainerKinds(
    ruleIndex: RuleIndex,
    events: ReadonlyMap<string, TypedValue>,
    ctx: DiagContext,
): void {
    for (const [path, rule] of ruleIndex) {
        const expectedContainer = rule.constraints.container_kind;
        const event = events.get(path);
        if (!event || expectedContainer === undefined) continue;
        const actualKind = event.type;
        const containerOk = expectedContainer === 'list'
            ? (actualKind === 'ListLiteral' || actualKind === 'ListNode')
            : actualKind === 'TupleLiteral';
        if (!containerOk) {
            emitError(ctx, createDiag(
                path,
                event.span,
                `Container kind mismatch: expected ${expectedContainer}, got ${actualKind}`,
                ErrorCodes.WRONG_CONTAINER_KIND
            ));
        }
    }
}
