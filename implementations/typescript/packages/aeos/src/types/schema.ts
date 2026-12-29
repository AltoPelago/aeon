/**
 * @altopelago/aeos-core - Types: Schema
 *
 * AEOS Constraint Model v1 types.
 */

/**
 * Known constraint keys for v1
 */
export interface AttributeConstraintsV1 extends ConstraintsV1 {}

export interface ConstraintsV1 {
    /** An exact path must exist, or a selector field must exist on every selected parent. */
    readonly required?: boolean;
    readonly find_at_least?: number;
    readonly find_at_most?: number;

    /** Expected representation kind, independent of a declared datatype */
    readonly kind?: string;

    /** Syntactic family of a finite NumberLiteral. */
    readonly number_form?: 'integer' | 'decimal' | 'exponent';

    /** Require an exact integral (true) or non-integral (false) numeric value. */
    readonly integral?: boolean;

    /** Accept when any listed constraint branch matches */
    readonly any_of?: readonly ConstraintsV1[];

    /** Allow NullLiteral to satisfy this kind constraint */
    readonly nullable?: boolean;

    /** Allow InfinityLiteral to satisfy numeric kind constraints */
    readonly allow_infinity?: boolean;

    /** Allow NaNLiteral to satisfy numeric kind constraints */
    readonly allow_nan?: boolean;

    /** Required null sentinel value when the accepted value is NullLiteral */
    readonly null_value?: string;

    /** Accepted null sentinel values when the accepted value is NullLiteral */
    readonly null_values?: readonly string[];

    /** Required toggle lexical pair */
    readonly toggle_pair?: 'any' | 'yes_no' | 'on_off';

    /** Reference form policy for the path */
    readonly reference?: 'allow' | 'forbid' | 'require';

    /** Required reference kind when reference='require' */
    readonly reference_kind?: 'clone' | 'pointer' | 'either';

    /** AEOS portable pattern matched against the canonicalized reference target path */
    readonly reference_target_pattern?: string;

    /** Resolve reference chains before applying form/kind constraints on this path */
    readonly resolve_reference_form?: boolean;

    /** Core v1 container kind check: list | tuple */
    readonly container_kind?: 'list' | 'tuple';

    /** Core v1 exact container arity constraint */
    readonly length_exact?: number;

    /** Core v1 minimum immediate child count constraint */
    readonly min_children?: number;

    /** Core v1 maximum immediate child count constraint */
    readonly max_children?: number;

    /** For integers: 'signed' or 'unsigned' syntax */
    readonly sign?: 'signed' | 'unsigned';

    /** Minimum ASCII digit count (excludes sign) */
    readonly min_digits?: number;

    /** Maximum ASCII digit count (excludes sign) */
    readonly max_digits?: number;

    /** Exact radix/base required for RadixLiteral digit forms */
    readonly radix?: number;

    /** Allow RadixLiteral values without a matching radix datatype declaration */
    readonly allow_unspecified_radix?: boolean;

    /** Minimum numeric value (inclusive), retained as an exact canonical AEON number lexeme */
    readonly min_value?: string;

    /** Maximum numeric value (inclusive), retained as an exact canonical AEON number lexeme */
    readonly max_value?: string;

    /** Minimum string length in UTF-16 code units (JavaScript string.length) */
    readonly min_length?: number;

    /** Maximum string length in UTF-16 code units (JavaScript string.length) */
    readonly max_length?: number;

    /** Maximum admitted seconds field for time-bearing temporal literals */
    readonly temporal_max_second?: number;

    /** Maximum authored fractional-second digit count for time-bearing temporal literals */
    readonly temporal_max_fraction_digits?: number;

    /** Minimum admitted year field for date-bearing temporal literals */
    readonly temporal_min_year?: number;

    /** Maximum admitted year field for date-bearing temporal literals */
    readonly temporal_max_year?: number;

    /** Convention-aware temporal context policy for WTC literals */
    readonly temporal_context_policy?: 'aeon.gp.temporal.v1';

    /** AEOS portable pattern for string matching */
    readonly pattern?: string;

    /** Exact datatype-label constraint; deeper datatype semantics belong in datatype_rules. */
    readonly datatype?: string;

    /** Attribute entry constraints keyed by attribute name */
    readonly attributes?: Readonly<Record<string, AttributeConstraintsV1>>;

    /** Reject unknown attribute keys at this attribute-object level */
    readonly closed_attributes?: boolean;
}

/**
 * Schema rule for an exact SANSA path or non-exact SANSA selector
 */
export interface SchemaRule {
    /** Stable identity for this declaration across schema versions. */
    readonly declaration_id?: string;

    /** Optional semantic lineage shared by related declarations. */
    readonly lineage_id?: string;

    /** Optional short consumer-facing name; non-operational schema metadata. */
    readonly label?: string;

    /** Optional consumer-facing purpose and usage description; non-operational schema metadata. */
    readonly description?: string;

    /** Exact SANSA path this rule applies to */
    readonly path?: string;

    /** SANSA selector this rule applies to */
    readonly selector?: string;

    /** Constraints to apply */
    readonly constraints: ConstraintsV1;
}

export type SchemaEvolutionKindV1 =
    | 'add'
    | 'remove'
    | 'rename'
    | 'move'
    | 'constraint-change'
    | 'datatype-change'
    | 'split'
    | 'merge'
    | 'derive'
    | 'replace';

/** Authored temporal intent relating declarations across schema versions. */
export interface SchemaEvolutionV1 {
    readonly change_id: string;
    readonly kind: SchemaEvolutionKindV1;
    readonly from_declarations: readonly string[];
    readonly to_declarations: readonly string[];
    readonly from_contract?: string;
    readonly transform?: string;
    readonly note?: string;
}

/**
 * AEOS Schema v1
 */
export interface SchemaV1 {
    /** Array of rules */
    readonly rules: readonly SchemaRule[];

    /** Authored changes from an earlier schema into this schema. */
    readonly evolution?: readonly SchemaEvolutionV1[];

    /** Open-world or closed-world validation policy */
    readonly world?: 'open' | 'closed';

    /** Optional schema-wide reference policy */
    readonly reference_policy?: 'allow' | 'forbid';

    /** Optional schema-wide attribute policy */
    readonly attribute_policy?: 'inherit_world' | 'forbid';

    /** Optional datatype-wide constraints keyed by datatype base label */
    readonly datatype_rules?: Readonly<Record<string, ConstraintsV1>>;

    /** Optional consumer-controlled validation resource limits */
    readonly resource_policy?: ResourcePolicyV1;
}

export interface ResourcePolicyV1 {
    readonly max_events?: number;
    readonly max_rules?: number;
    readonly max_any_of_cases?: number;
    readonly max_schema_depth?: number;
    readonly max_path_length?: number;
    readonly max_reference_resolution_steps?: number;
    readonly max_selector_expansions?: number;
    /** Whole-validation logical identity inspections; default 10000. */
    readonly max_identity_inspections?: number;
    /** Portable selector profile: whole-validation property inspections, 0..1000000; default10000. */
    readonly max_property_inspections?: number;
    readonly max_string_length_default?: number;
    readonly max_container_children_default?: number;
}

/**
 * Known constraint keys for validation
 */
export const KNOWN_CONSTRAINT_KEYS: ReadonlySet<string> = new Set([
    'required',
    'find_at_least',
    'find_at_most',
    'kind',
    'number_form',
    'integral',
    'any_of',
    'nullable',
    'allow_infinity',
    'allow_nan',
    'null_value',
    'null_values',
    'toggle_pair',
    'reference',
    'reference_kind',
    'reference_target_pattern',
    'resolve_reference_form',
    'container_kind',
    'length_exact',
    'min_children',
    'max_children',
    'sign',
    'min_digits',
    'max_digits',
    'radix',
    'allow_unspecified_radix',
    'min_value',
    'max_value',
    'min_length',
    'max_length',
    'temporal_max_second',
    'temporal_max_fraction_digits',
    'temporal_min_year',
    'temporal_max_year',
    'temporal_context_policy',
    'pattern',
    'datatype',
    'attributes',
    'closed_attributes',
]);

/**
 * Check if a constraints object has any unknown keys
 */
export function hasUnknownConstraintKeys(constraints: Record<string, unknown>): boolean {
    for (const key of Object.keys(constraints)) {
        if (!KNOWN_CONSTRAINT_KEYS.has(key)) {
            return true;
        }
    }
    return false;
}

/** Shared by schema source ingestion and validation of native schema objects. */
export function invalidKindOrNumberPolicy(c: Record<string, unknown>): string | undefined {
    if (c.kind !== undefined && (typeof c.kind !== 'string' || !c.kind
        || c.kind === 'IntegerLiteral' || c.kind === 'FloatLiteral')) return 'kind';
    if (c.container_kind !== undefined && c.container_kind !== 'list' && c.container_kind !== 'tuple') return 'container_kind';
    if (c.number_form !== undefined && c.number_form !== 'integer'
        && c.number_form !== 'decimal' && c.number_form !== 'exponent') return 'number_form';
    if (c.integral !== undefined && typeof c.integral !== 'boolean') return 'integral';
    return undefined;
}
