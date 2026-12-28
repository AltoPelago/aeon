/**
 * @altopelago/aeos-core - Rules: Schema Index
 *
 * Build a fast lookup index from schema rules.
 */

import type { SchemaV1, SchemaRule } from '../types/schema.js';
import { requiredSelectorParts, SELECTOR_COUNT_MAX } from './selectorRequired.js';
import { hasUnknownConstraintKeys, invalidKindOrNumberPolicy } from '../types/schema.js';
import type { DiagContext } from '../diag/emit.js';
import { createDiag, emitError } from '../diag/emit.js';
import { ErrorCodes } from '../diag/codes.js';
import { parseAddress } from '@altopelago/sansa';
import { compareNumericValues, normalizeNumericBound } from '../util/numericBounds.js';

const MAX_SCHEMA_REGEX_LENGTH = 512;
const PORTABLE_REGEX_ESCAPES = new Set([
    '0', 'b', 'B', 'd', 'D', 'f', 'n', 'r', 's', 'S', 't', 'v', 'w', 'W',
    '\\', '^', '$', '.', '|', '?', '*', '+', '(', ')', '[', ']', '{', '}', '-',
]);

function formatQuotedMemberSegment(key: unknown): string {
    return `.[${JSON.stringify(String(key))}]`;
}

function formatMemberSelector(key: unknown): string {
    const value = String(key);
    return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value)
        ? `.${value}`
        : formatQuotedMemberSegment(value);
}

function appendAttributePath(basePath: string, key: string): string {
    return `${basePath}.@${formatMemberSelector(key)}`;
}

function isReferenceType(type: string | undefined): boolean {
    return type === 'CloneReference' || type === 'PointerReference';
}

function isRegexQuantifierStart(pattern: string, index: number): boolean {
    const char = pattern[index];
    return char === '*' || char === '+' || char === '{';
}

function hasNestedQuantifiedGroup(pattern: string): boolean {
    const stack: Array<{ hasInnerQuantifier: boolean }> = [];
    let escaped = false;
    let inCharacterClass = false;

    for (let i = 0; i < pattern.length; i += 1) {
        const char = pattern[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (char === '\\') {
            escaped = true;
            continue;
        }
        if (char === '[') {
            inCharacterClass = true;
            continue;
        }
        if (char === ']' && inCharacterClass) {
            inCharacterClass = false;
            continue;
        }
        if (inCharacterClass) {
            continue;
        }
        if (char === '(') {
            stack.push({ hasInnerQuantifier: false });
            continue;
        }
        if (char === ')') {
            const group = stack.pop();
            if (!group) continue;
            if (group.hasInnerQuantifier && isRegexQuantifierStart(pattern, i + 1)) {
                return true;
            }
            const parent = stack.at(-1);
            if (parent && isRegexQuantifierStart(pattern, i + 1)) {
                parent.hasInnerQuantifier = true;
            }
            continue;
        }
        const current = stack.at(-1);
        if (current && isRegexQuantifierStart(pattern, i)) {
            current.hasInnerQuantifier = true;
        }
    }

    return false;
}

function validatePortablePatternSyntax(pattern: string): string | null {
    const stack: string[] = [];
    let escaped = false;
    let inCharacterClass = false;

    for (let i = 0; i < pattern.length; i += 1) {
        const char = pattern[i] ?? '';
        if (escaped) {
            if (/^[1-9]$/.test(char)) {
                return 'backreferences are not part of the AEOS portable pattern profile';
            }
            if ((char === 'p' || char === 'P') && pattern[i + 1] === '{') {
                return 'Unicode property escapes are not part of the AEOS portable pattern profile';
            }
            if (char === 'k' && pattern[i + 1] === '<') {
                return 'named backreferences are not part of the AEOS portable pattern profile';
            }
            if (/^[A-Za-z0-9]$/.test(char) && !PORTABLE_REGEX_ESCAPES.has(char)) {
                return `unsupported escape sequence \\${char}`;
            }
            escaped = false;
            continue;
        }

        if (char === '\\') {
            escaped = true;
            continue;
        }

        if (inCharacterClass) {
            if (char === ']') {
                inCharacterClass = false;
            }
            continue;
        }

        if (char === '[') {
            inCharacterClass = true;
            continue;
        }

        if (char === '(') {
            if (pattern[i + 1] === '?') {
                if (pattern[i + 2] !== ':') {
                    return 'lookaround, named groups, and inline regex flags are not part of the AEOS portable pattern profile';
                }
                i += 2;
            }
            stack.push('(');
            continue;
        }

        if (char === ')') {
            if (stack.pop() === undefined) {
                return 'unmatched closing group';
            }
        }
    }

    if (escaped) {
        return 'trailing escape';
    }
    if (inCharacterClass) {
        return 'unterminated character class';
    }
    if (stack.length > 0) {
        return 'unterminated group';
    }

    return null;
}

function regexConstraintProblem(value: string): string | null {
    if (value.length > MAX_SCHEMA_REGEX_LENGTH) {
        return `regex exceeds ${MAX_SCHEMA_REGEX_LENGTH} characters`;
    }
    const portableProblem = validatePortablePatternSyntax(value);
    if (portableProblem) {
        return portableProblem;
    }
    if (hasNestedQuantifiedGroup(value)) {
        return 'regex contains a nested quantified group';
    }
    try {
        new RegExp(value);
    } catch {
        return 'regex is not valid ECMAScript syntax';
    }
    return null;
}

function validateReferenceConstraints(
    schema: SchemaV1,
    rulePath: string,
    constraints: Record<string, unknown>,
    ctx: DiagContext
): boolean {
    const reference = constraints.reference;
    const referenceKind = constraints.reference_kind;
    const referenceTargetPattern = constraints.reference_target_pattern;
    const resolveReferenceForm = constraints.resolve_reference_form;
    const expectedKind = typeof constraints.kind === 'string' ? constraints.kind : undefined;
    const schemaReferencePolicy = schema.reference_policy;

    if (reference !== undefined && (typeof reference !== 'string' || !['allow', 'forbid', 'require'].includes(reference))) {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `Invalid reference constraint for path ${rulePath}: ${String(reference)}`,
            ErrorCodes.INVALID_REFERENCE_CONSTRAINT
        ));
        return false;
    }

    if (referenceKind !== undefined && (typeof referenceKind !== 'string' || !['clone', 'pointer', 'either'].includes(referenceKind))) {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `Invalid reference_kind constraint for path ${rulePath}: ${String(referenceKind)}`,
            ErrorCodes.INVALID_REFERENCE_CONSTRAINT
        ));
        return false;
    }

    if (referenceKind !== undefined && reference !== 'require') {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `reference_kind requires reference='require' for path ${rulePath}`,
            ErrorCodes.INVALID_REFERENCE_CONSTRAINT
        ));
        return false;
    }

    if (referenceTargetPattern !== undefined) {
        if (typeof referenceTargetPattern !== 'string') {
            emitError(ctx, createDiag(
                rulePath,
                null,
                `Invalid reference_target_pattern constraint for path ${rulePath}: ${String(referenceTargetPattern)}`,
                ErrorCodes.INVALID_REFERENCE_CONSTRAINT
            ));
            return false;
        }
        const regexProblem = regexConstraintProblem(referenceTargetPattern);
        if (regexProblem) {
            emitError(ctx, createDiag(
                rulePath,
                null,
                `Invalid reference_target_pattern regex for path ${rulePath}: ${regexProblem}`,
                ErrorCodes.INVALID_REFERENCE_CONSTRAINT
            ));
            return false;
        }
        if (reference === 'forbid') {
            emitError(ctx, createDiag(
                rulePath,
                null,
                `reference_target_pattern conflicts with reference='forbid' for path ${rulePath}`,
                ErrorCodes.INVALID_REFERENCE_CONSTRAINT
            ));
            return false;
        }
    }

    if (resolveReferenceForm !== undefined && typeof resolveReferenceForm !== 'boolean') {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `resolve_reference_form must be boolean for path ${rulePath}`,
            ErrorCodes.INVALID_REFERENCE_CONSTRAINT
        ));
        return false;
    }

    if (reference === 'forbid' && expectedKind !== undefined && isReferenceType(expectedKind)) {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `reference='forbid' conflicts with kind='${expectedKind}' for path ${rulePath}`,
            ErrorCodes.INVALID_REFERENCE_CONSTRAINT
        ));
        return false;
    }

    if (reference === 'require' && expectedKind !== undefined && !isReferenceType(expectedKind)) {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `reference='require' conflicts with non-reference kind='${expectedKind}' for path ${rulePath}`,
            ErrorCodes.INVALID_REFERENCE_CONSTRAINT
        ));
        return false;
    }

    if (referenceKind === 'clone' && expectedKind === 'PointerReference') {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `reference_kind='clone' conflicts with kind='PointerReference' for path ${rulePath}`,
            ErrorCodes.INVALID_REFERENCE_CONSTRAINT
        ));
        return false;
    }

    if (referenceKind === 'pointer' && expectedKind === 'CloneReference') {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `reference_kind='pointer' conflicts with kind='CloneReference' for path ${rulePath}`,
            ErrorCodes.INVALID_REFERENCE_CONSTRAINT
        ));
        return false;
    }

    if (schemaReferencePolicy === 'forbid' && (reference === 'require' || (expectedKind !== undefined && isReferenceType(expectedKind)))) {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `schema reference_policy='forbid' conflicts with rule for path ${rulePath}`,
            ErrorCodes.INVALID_REFERENCE_CONSTRAINT
        ));
        return false;
    }

    return true;
}

function validateRegexConstraint(
    rulePath: string,
    key: string,
    value: unknown,
    ctx: DiagContext
): boolean {
    if (value === undefined) return true;
    if (typeof value !== 'string') {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `Invalid ${key} constraint for path ${rulePath}: ${String(value)}`,
            ErrorCodes.UNKNOWN_CONSTRAINT_KEY
        ));
        return false;
    }
    const regexProblem = regexConstraintProblem(value);
    if (regexProblem) {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `Invalid ${key} regex for path ${rulePath}: ${regexProblem}`,
            ErrorCodes.UNKNOWN_CONSTRAINT_KEY
        ));
        return false;
    }
    return true;
}

function validateConstraintTree(
    schema: SchemaV1,
    rulePath: string,
    constraints: Record<string, unknown>,
    ctx: DiagContext,
    selector?: string,
): boolean {
    const { find_at_least, find_at_most } = constraints;
    const hasBounds = find_at_least !== undefined || find_at_most !== undefined;
    const validBound = (value: unknown) => value === undefined ||
        (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= SELECTOR_COUNT_MAX);
    if ((hasBounds && (selector === undefined || !validBound(find_at_least) || !validBound(find_at_most) ||
        (typeof find_at_least === 'number' && typeof find_at_most === 'number' && find_at_least > find_at_most))) ||
        (selector !== undefined && constraints.required === true && !requiredSelectorParts(selector))) {
        emitError(ctx, createDiag(rulePath, null, 'Invalid selector required suffix or match bounds', ErrorCodes.INVALID_SCHEMA_POLICY));
        return false;
    }
    if (hasUnknownConstraintKeys(constraints)) {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `Unknown constraint key in rule for path: ${rulePath}`,
            ErrorCodes.UNKNOWN_CONSTRAINT_KEY
        ));
        return false;
    }

    const invalid = invalidKindOrNumberPolicy(constraints);
    if (invalid) {
        emitError(ctx, createDiag(rulePath, null, `Invalid ${invalid} constraint for path ${rulePath}`, ErrorCodes.INVALID_SCHEMA_POLICY));
        return false;
    }

    if (!validateReferenceConstraints(schema, rulePath, constraints, ctx)) {
        return false;
    }

    if (!validateRegexConstraint(rulePath, 'pattern', constraints.pattern, ctx)) {
        return false;
    }

    for (const key of ['required', 'nullable', 'allow_infinity', 'allow_nan', 'resolve_reference_form', 'closed_attributes', 'allow_unspecified_radix'] as const) {
        const value = constraints[key];
        if (value !== undefined && typeof value !== 'boolean') {
            emitError(ctx, createDiag(
                rulePath,
                null,
                `${key} must be boolean for path ${rulePath}`,
                ErrorCodes.UNKNOWN_CONSTRAINT_KEY
            ));
            return false;
        }
    }

    for (const key of ['null_value', 'sign', 'datatype', 'temporal_context_policy'] as const) {
        const value = constraints[key];
        if (value !== undefined && typeof value !== 'string') {
            emitError(ctx, createDiag(
                rulePath,
                null,
                `${key} must be string for path ${rulePath}`,
                ErrorCodes.UNKNOWN_CONSTRAINT_KEY
            ));
            return false;
        }
    }

    if (constraints.temporal_context_policy !== undefined
        && constraints.temporal_context_policy !== 'aeon.gp.temporal.v1') {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `Unsupported temporal_context_policy for path ${rulePath}`,
            ErrorCodes.UNKNOWN_CONSTRAINT_KEY
        ));
        return false;
    }

    if (constraints.sign !== undefined && !['signed', 'unsigned'].includes(String(constraints.sign))) {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `Invalid sign constraint for path ${rulePath}`,
            ErrorCodes.UNKNOWN_CONSTRAINT_KEY
        ));
        return false;
    }

    if (constraints.toggle_pair !== undefined && !['any', 'yes_no', 'on_off'].includes(String(constraints.toggle_pair))) {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `Invalid toggle_pair constraint for path ${rulePath}`,
            ErrorCodes.UNKNOWN_CONSTRAINT_KEY
        ));
        return false;
    }

    if (constraints.null_values !== undefined && (!Array.isArray(constraints.null_values) || !constraints.null_values.every((value) => typeof value === 'string'))) {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `Invalid null_values constraint for path ${rulePath}`,
            ErrorCodes.UNKNOWN_CONSTRAINT_KEY
        ));
        return false;
    }

    if (constraints.any_of !== undefined) {
        if (!Array.isArray(constraints.any_of) || constraints.any_of.length === 0) {
            emitError(ctx, createDiag(
                rulePath,
                null,
                `Invalid any_of constraint for path ${rulePath}`,
                ErrorCodes.UNKNOWN_CONSTRAINT_KEY
            ));
            return false;
        }
        for (const [index, branch] of constraints.any_of.entries()) {
            if (branch === null || typeof branch !== 'object' || Array.isArray(branch)) {
                emitError(ctx, createDiag(
                    `${rulePath}.any_of[${index}]`,
                    null,
                    `Invalid any_of branch for path ${rulePath}`,
                    ErrorCodes.UNKNOWN_CONSTRAINT_KEY
                ));
                return false;
            }
            if (!validateConstraintTree(schema, `${rulePath}.any_of[${index}]`, branch as Record<string, unknown>, ctx)) {
                return false;
            }
        }
    }

    for (const key of [
        'min_children',
        'max_children',
        'length_exact',
        'radix',
        'min_digits',
        'max_digits',
        'min_length',
        'max_length',
        'temporal_max_second',
        'temporal_max_fraction_digits',
        'temporal_min_year',
        'temporal_max_year',
    ] as const) {
        const value = constraints[key];
        if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 0)) {
            emitError(ctx, createDiag(
                rulePath,
                null,
                `Invalid ${key} constraint for path ${rulePath}`,
                ErrorCodes.UNKNOWN_CONSTRAINT_KEY
            ));
            return false;
        }
    }

    if (typeof constraints.temporal_max_second === 'number' && constraints.temporal_max_second > 60) {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `temporal_max_second must be between 0 and 60 for path ${rulePath}`,
            ErrorCodes.UNKNOWN_CONSTRAINT_KEY
        ));
        return false;
    }

    for (const key of ['temporal_min_year', 'temporal_max_year'] as const) {
        const value = constraints[key];
        if (typeof value === 'number' && (value < 1 || value > 9999)) {
            emitError(ctx, createDiag(
                rulePath,
                null,
                `${key} must be between 1 and 9999 for path ${rulePath}`,
                ErrorCodes.UNKNOWN_CONSTRAINT_KEY
            ));
            return false;
        }
    }

    if (typeof constraints.temporal_min_year === 'number'
        && typeof constraints.temporal_max_year === 'number'
        && constraints.temporal_min_year > constraints.temporal_max_year) {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `temporal_min_year must be less than or equal to temporal_max_year for path ${rulePath}`,
            ErrorCodes.UNKNOWN_CONSTRAINT_KEY
        ));
        return false;
    }

    for (const key of ['min_value', 'max_value'] as const) {
        const value = constraints[key];
        if (value !== undefined && (typeof value !== 'string' || normalizeNumericBound(value) === null)) {
            emitError(ctx, createDiag(
                rulePath,
                null,
                `${key} must be a canonical AEON number lexeme for path ${rulePath}`,
                ErrorCodes.UNKNOWN_CONSTRAINT_KEY
            ));
            return false;
        }
    }

    const minimumValue = constraints.min_value;
    const maximumValue = constraints.max_value;
    if (typeof minimumValue === 'string'
        && typeof maximumValue === 'string'
        && compareNumericValues(minimumValue, maximumValue) === 1) {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `min_value must be less than or equal to max_value for path ${rulePath}`,
            ErrorCodes.UNKNOWN_CONSTRAINT_KEY
        ));
        return false;
    }

    const nestedAttributes = constraints.attributes;
    if (nestedAttributes === undefined) {
        return true;
    }
    if (nestedAttributes === null || typeof nestedAttributes !== 'object' || Array.isArray(nestedAttributes)) {
        emitError(ctx, createDiag(
            rulePath,
            null,
            `Invalid attributes constraint for path ${rulePath}`,
            ErrorCodes.UNKNOWN_CONSTRAINT_KEY
        ));
        return false;
    }

    for (const [key, childConstraints] of Object.entries(nestedAttributes)) {
        const childPath = appendAttributePath(rulePath, key);
        if (childConstraints === null || typeof childConstraints !== 'object' || Array.isArray(childConstraints)) {
            emitError(ctx, createDiag(
                childPath,
                null,
                `Invalid attribute constraint for path ${childPath}`,
                ErrorCodes.UNKNOWN_CONSTRAINT_KEY
            ));
            return false;
        }
        if (!validateConstraintTree(schema, childPath, childConstraints as Record<string, unknown>, ctx)) {
            return false;
        }
    }

    return true;
}

/**
 * Rule index: Map from canonical path to rule
 */
export type RuleIndex = ReadonlyMap<string, SchemaRule>;

/**
 * Build a rule index from a schema.
 *
 * This preprocesses schema.rules into a Map<path, Rule> for O(1) lookup.
 * Emits errors for:
 * - Missing path in rule
 * - Duplicate rule paths
 * - Unknown constraint keys
 *
 * @param schema - AEOS Schema v1
 * @param ctx - Diagnostic context for errors
 * @returns Rule index map
 */
export function buildRuleIndex(schema: SchemaV1, ctx: DiagContext): RuleIndex {
    const index = new Map<string, SchemaRule>();
    // Schema-level allowlist for datatype identifiers (optional)
    const datatypeAllowlist: readonly string[] | undefined = (schema as any).datatype_allowlist;

    if (schema.reference_policy !== undefined && !['allow', 'forbid'].includes(schema.reference_policy)) {
        emitError(ctx, createDiag(
            '$',
            null,
            `Invalid schema reference_policy: ${String(schema.reference_policy)}`,
            ErrorCodes.INVALID_REFERENCE_CONSTRAINT
        ));
    }
    if (schema.attribute_policy !== undefined && !['inherit_world', 'forbid'].includes(schema.attribute_policy)) {
        emitError(ctx, createDiag(
            '$',
            null,
            `Invalid schema attribute_policy: ${String(schema.attribute_policy)}`,
            ErrorCodes.INVALID_SCHEMA_POLICY
        ));
    }

    for (const [datatype, constraints] of Object.entries(schema.datatype_rules ?? {})) {
        const rulePath = `datatype_rules.${datatype}`;
        if (constraints === null || typeof constraints !== 'object' || Array.isArray(constraints)) {
            emitError(ctx, createDiag(
                rulePath,
                null,
                `Invalid datatype rule for path ${rulePath}`,
                ErrorCodes.UNKNOWN_CONSTRAINT_KEY
            ));
            continue;
        }
        validateConstraintTree(schema, rulePath, constraints as Record<string, unknown>, ctx);
    }

    for (const rule of schema.rules) {
        const hasPath = typeof rule.path === 'string' && rule.path.length > 0;
        const hasSelector = typeof rule.selector === 'string' && rule.selector.length > 0;
        const ruleKey = hasPath ? rule.path! : hasSelector ? rule.selector! : '<unknown>';

        // Check for missing path/selector
        if (!hasPath && !hasSelector) {
            emitError(ctx, createDiag(
                '<unknown>',
                null,
                'Rule missing required "path" or "selector" field',
                ErrorCodes.RULE_MISSING_PATH
            ));
            continue;
        }

        if (hasPath && hasSelector) {
            emitError(ctx, createDiag(
                ruleKey,
                null,
                `Rule must use either "path" or "selector", not both: ${ruleKey}`,
                ErrorCodes.RULE_MISSING_PATH
            ));
            continue;
        }

        if (hasSelector) {
            const selectorResult = parseAddress(rule.selector!);
            if (!selectorResult.ok) {
                emitError(ctx, createDiag(
                    rule.selector!,
                    null,
                    `Invalid SANSA selector: ${selectorResult.errors[0]?.message ?? rule.selector!}`,
                    ErrorCodes.INVALID_SCHEMA_POLICY
                ));
                continue;
            }
        }

        // New selector syntax must not widen the structural path profile.
        // Leave unrelated legacy invalid-path handling unchanged.
        if (hasPath && (rule.path!.includes('\\') || rule.path!.includes('&'))) {
            const parsedPath = parseAddress(rule.path!);
            if (parsedPath.ok && parsedPath.address.selectors.some(selector => selector.type === 'childIdentity' || selector.type === 'propertyFilter')) {
                const identity = parsedPath.address.selectors.some(selector => selector.type === 'childIdentity');
                emitError(ctx, createDiag(rule.path!, null, identity ? 'Child identity selectors are not admitted in AEOS path rules' : 'Property selectors are not admitted in AEOS path rules', ErrorCodes.INVALID_SCHEMA_POLICY));
                continue;
            }
        }

        if (hasPath && rule.path!.includes('[*]')) {
            emitError(ctx, createDiag(
                rule.path!,
                null,
                `Legacy indexed wildcard paths are not supported; use a SANSA selector with .* instead: ${rule.path!}`,
                ErrorCodes.INVALID_SCHEMA_POLICY
            ));
            continue;
        }

        // Check for duplicate rule paths
        if (hasPath && index.has(rule.path!)) {
            emitError(ctx, createDiag(
                rule.path!,
                null,
                `Duplicate rule for path: ${rule.path!}`,
                ErrorCodes.DUPLICATE_RULE_PATH
            ));
            continue;
        }

        if (!validateConstraintTree(schema, ruleKey, rule.constraints as Record<string, unknown>, ctx, hasSelector ? rule.selector : undefined)) {
            continue;
        }

        // Enforce datatype allow-list if provided at schema level.
        // This is a form-only membership check: the `datatype` string
        // must be present in the schema.datatype_allowlist array when
        // that array is provided. Emit a value-level diagnostic code
        // to indicate the identifier is not allowed.
        if (datatypeAllowlist && rule.constraints && typeof (rule.constraints as any).datatype === 'string') {
            const dt = (rule.constraints as any).datatype as string;
            if (!datatypeAllowlist.includes(dt)) {
                emitError(ctx, createDiag(
                    ruleKey,
                    null,
                    `Datatype '${dt}' not allowed by schema datatype_allowlist`,
                    ErrorCodes.DATATYPE_ALLOWLIST_REJECT
                ));
                // continue; still index the rule so other checks can run
            }
        }

        if (hasPath) {
            index.set(rule.path!, rule);
        }
    }

    return index;
}

/**
 * Check if a rule has numeric form constraints
 */
export function hasNumericFormConstraints(constraints: SchemaRule['constraints']): boolean {
    return (
        constraints.sign !== undefined ||
        constraints.min_digits !== undefined ||
        constraints.max_digits !== undefined
    );
}

/**
 * Check if a rule has string form constraints
 */
export function hasStringFormConstraints(constraints: SchemaRule['constraints']): boolean {
    return (
        constraints.pattern !== undefined ||
        constraints.min_length !== undefined ||
        constraints.max_length !== undefined
    );
}
