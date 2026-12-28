/**
 * @altopelago/aeos-core - Rules: Numeric Form
 *
 * Phase 6: Numeric form constraints (sign, digit count).
 */

import type { DiagContext } from '../diag/emit.js';
import { createDiag, emitError } from '../diag/emit.js';
import { ErrorCodes } from '../diag/codes.js';
import { kindMatches } from './typeCheck.js';
import type { ConstraintsV1 } from '../types/schema.js';
import type { Span } from '../types/spans.js';
import type { RuleIndex } from './schemaIndex.js';
import { countIntegerDigits, isNegative } from '../util/digits.js';
import { declaredRadixFromDatatype, invalidDeclaredRadix } from '../util/datatypes.js';
import { compareNumericValues } from '../util/numericBounds.js';
import { aeonRadixDigitValue } from '@altopelago/aeon-aes';

/**
 * Event value with type, raw representation, and span
 */
interface NumericValue {
    type: string;
    raw: string;
    value?: string;
    datatype?: string;
    span: Span;
}

/**
 * Classify an established finite number lexeme without conversion to a host
 * number. A nonzero coefficient is integral exactly when its trailing zeros
 * cancel the decimal scale. Larger exponent magnitudes cannot change the
 * result beyond this bound, even for arbitrarily long exponents.
 */
export function classifyNumber(text: string) {
    let decimal = false;
    let fraction = 0;
    let trailingZeros = 0;
    let nonzero = false;
    let i = 0;
    for (; i < text.length; i++) {
        const ch = text[i];
        if (ch === 'e' || ch === 'E') break;
        if (ch === '.') {
            decimal = true;
        } else if (ch !== '_' && ch !== '+' && ch !== '-') {
            if (decimal) fraction++;
            if (ch === '0') trailingZeros++;
            else {
                nonzero = true;
                trailingZeros = 0;
            }
        }
    }
    const form = i < text.length ? 'exponent' : decimal ? 'decimal' : 'integer';
    let exponent = 0;
    const negative = text[i + 1] === '-';
    for (i++; i < text.length; i++) {
        if (text[i] === '_' || text[i] === '+' || text[i] === '-') continue;
        exponent = Math.min(text.length + 1, exponent * 10 + text.charCodeAt(i) - 48);
    }
    const integral = !nonzero || trailingZeros + (negative ? -exponent : exponent) >= fraction;
    return { form, integral };
}

/** Probe alternatives and validate direct rules with the same numeric predicates. */
export function checkNumberPredicates(
    path: string, event: NumericValue, constraints: ConstraintsV1, ctx?: DiagContext,
): boolean {
    if (constraints.number_form === undefined && constraints.integral === undefined) return true;
    if (event.type !== 'NumberLiteral') {
        if (ctx && (constraints.kind === undefined || kindMatches(event.type, constraints.kind, event.raw, constraints))) {
            emitError(ctx, createDiag(path, event.span, `Finite number constraints are inapplicable to ${event.type}`,
                ErrorCodes.CONSTRAINT_INAPPLICABLE));
        }
        return false;
    }
    const { form, integral } = classifyNumber(event.raw || event.value || '');
    const wrongForm = constraints.number_form !== undefined && constraints.number_form !== form;
    const wrongValue = constraints.integral !== undefined && constraints.integral !== integral;
    if (ctx && wrongForm) emitError(ctx, createDiag(path, event.span,
        `Expected number_form=${constraints.number_form}, got ${form}`, ErrorCodes.NUMERIC_FORM_VIOLATION));
    if (ctx && wrongValue) emitError(ctx, createDiag(path, event.span,
        `Expected integral=${constraints.integral}, got ${integral}`, ErrorCodes.NUMERIC_FORM_VIOLATION));
    return !wrongForm && !wrongValue;
}

export function checkNumericForm(
    ruleIndex: RuleIndex,
    events: ReadonlyMap<string, NumericValue>,
    ctx: DiagContext
): void {
    for (const [path, rule] of ruleIndex) {
        const { sign, min_digits, max_digits, min_value, max_value, radix } = rule.constraints;

        const event = events.get(path);
        if (!event) continue; // Missing path handled by presence check
        checkNumberPredicates(path, event, rule.constraints, ctx);

        // Remaining digit-form constraints also apply to radix literals.
        if (sign === undefined && min_digits === undefined && max_digits === undefined && min_value === undefined && max_value === undefined && radix === undefined) {
            continue;
        }

        if (!isDigitFormLiteral(event.type)) {
            continue;
        }

        const raw = event.raw;

        // Sign constraint
        if (sign !== undefined && (event.type === 'NumberLiteral' || event.type === 'RadixLiteral')) {
            if (sign === 'unsigned' && isFormNegative(raw)) {
                emitError(ctx, createDiag(
                    path,
                    event.span,
                    `Numeric form violation: expected unsigned, got negative`,
                    ErrorCodes.NUMERIC_FORM_VIOLATION
                ));
                continue; // Only report first violation per path
            }
            // 'signed' constraint allows both positive and negative
        }

        // Digit count constraints
        const digitCount = countFormDigits(event.type, raw);

        if (min_digits !== undefined && digitCount < min_digits) {
            emitError(ctx, createDiag(
                path,
                event.span,
                `Numeric form violation: expected min ${min_digits} digits, got ${digitCount}`,
                ErrorCodes.NUMERIC_FORM_VIOLATION
            ));
            continue;
        }

        if (max_digits !== undefined && digitCount > max_digits) {
            emitError(ctx, createDiag(
                path,
                event.span,
                `Numeric form violation: expected max ${max_digits} digits, got ${digitCount}`,
                ErrorCodes.NUMERIC_FORM_VIOLATION
            ));
            continue;
        }

        if (event.type === 'RadixLiteral' && radix !== undefined) {
            const declaredRadix = declaredRadixFromDatatype(event.datatype);
            if (invalidDeclaredRadix(event.datatype) || declaredRadix === null && rule.constraints.allow_unspecified_radix !== true) {
                emitError(ctx, createDiag(
                    path,
                    event.span,
                    `Numeric form violation: radix literal requires declared radix ${radix}`,
                    ErrorCodes.NUMERIC_FORM_VIOLATION
                ));
                continue;
            }
            if (declaredRadix !== null && declaredRadix !== radix) {
                emitError(ctx, createDiag(
                    path,
                    event.span,
                    `Numeric form violation: expected radix ${radix}, got declared radix ${declaredRadix}`,
                    ErrorCodes.NUMERIC_FORM_VIOLATION
                ));
                continue;
            }
            const invalidDigit = firstInvalidRadixDigit(raw, radix);
            if (invalidDigit !== null) {
                emitError(ctx, createDiag(
                    path,
                    event.span,
                    `Numeric form violation: radix literal digit '${invalidDigit}' is outside radix ${radix}`,
                    ErrorCodes.NUMERIC_FORM_VIOLATION
                ));
                continue;
            }
        }

        if (min_value !== undefined || max_value !== undefined) {
            const normalized = normalizeRangeLiteral(event.type, raw);
            if (!normalized) {
                emitError(ctx, createDiag(
                    path,
                    event.span,
                    `Numeric form violation: range constraints require numeric literal form`,
                    ErrorCodes.NUMERIC_FORM_VIOLATION
                ));
                continue;
            }

            if (min_value !== undefined && compareNumericValues(normalized, min_value) === -1) {
                emitError(ctx, createDiag(
                    path,
                    event.span,
                    `Numeric form violation: expected value >= ${min_value}, got ${normalized}`,
                    ErrorCodes.NUMERIC_FORM_VIOLATION
                ));
                continue;
            }

            if (max_value !== undefined && compareNumericValues(normalized, max_value) === 1) {
                emitError(ctx, createDiag(
                    path,
                    event.span,
                    `Numeric form violation: expected value <= ${max_value}, got ${normalized}`,
                    ErrorCodes.NUMERIC_FORM_VIOLATION
                ));
            }
        }
    }
}

function isDigitFormLiteral(type: string): boolean {
    return type === 'NumberLiteral' || type === 'HexLiteral' || type === 'RadixLiteral';
}

function countFormDigits(type: string, raw: string): number {
    if (type === 'NumberLiteral') return countIntegerDigits(raw);
    const body = raw
        .replace(/^[#%^]/, '')
        .replace(/^[+-]/, '')
        .replace(/_/g, '');
    let count = 0;
    for (const char of body) {
        if ((char >= '0' && char <= '9') || ((char >= 'A' && char <= 'Z') || (char >= 'a' && char <= 'z') || char === '&' || char === '!')) {
            count++;
        }
    }
    return count;
}

function isFormNegative(raw: string): boolean {
    return /^[$#%^]?-/.test(raw) || isNegative(raw);
}

function firstInvalidRadixDigit(raw: string, radix: number): string | null {
    const body = raw.replace(/^%/, '').replace(/^[+-]/, '').replace(/_/g, '');
    for (const char of body) {
        const value = aeonRadixDigitValue(char);
        if (value !== null && value >= radix) return char;
    }
    return null;
}

function normalizeRangeLiteral(type: string, raw: string): string | null {
    const normalized = raw.replace(/_/g, '');
    if (type !== 'NumberLiteral') return null;
    return compareNumericValues(normalized, normalized) === null ? null : normalized;
}
