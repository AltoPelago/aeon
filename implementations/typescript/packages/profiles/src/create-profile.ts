import { datatypeHasGenericArgs } from '@altopelago/aeon-aes';
import { MAX_PROFILE_CLARIFIER_VALUES } from './clarifier-rules.js';
import { compileWithCore } from './profiles/core-compile.js';
import { validateDatatypeSemantics } from './profiles/datatype-semantics.js';
import { createNamedShapeChecker, SHAPE_KINDS } from './profiles/named-shapes.js';
import type { NamedShapeSemantics, Profile, ProfilePolicy } from './types.js';

export function createProfile(policy: ProfilePolicy): Profile {
    return createProfileFromPolicy(policy, false);
}

export function createProfileFromPolicy(policy: ProfilePolicy, legacy: boolean): Profile {
    const { coreId: _coreId, description: _description, genericAdmission, ...metadata } = policy;
    const { customLabels, customDatatypes, customValueKinds } = genericAdmission;
    const customGenericNames = customDatatypes && new Set(customDatatypes);
    const allowsCustomGeneric = (name: string): boolean => customLabels && (customGenericNames?.has(name) ?? true);
    const closedGenericKinds = metadata.id === 'aeon.gp.profile.v1' ? new Set(customValueKinds) : undefined;
    const { modeDefault, datatypePolicyDefault, clarifierRules } = metadata;
    const usesCustomClarifiers = clarifierRules !== undefined
        && Object.values(metadata.datatypeSemantics).some(({ clarifiers }) => Object.hasOwn(clarifierRules, clarifiers));
    const coreDefaults: Profile['coreDefaults'] = {
        ...(modeDefault ? { mode: modeDefault === 'loose' ? 'transport' : 'strict' } : {}),
        ...(datatypePolicyDefault ? { datatypePolicy: datatypePolicyDefault } : {}),
        ...(usesCustomClarifiers ? { maxClarifierValues: MAX_PROFILE_CLARIFIER_VALUES } : {}),
    };
    const literalKinds = new Map(Object.entries(metadata.datatypeSemantics)
        .map(([name, rule]) => [name, [rule.literalFamily]] as const));
    const shapes = new Map<string, NamedShapeSemantics>();
    for (const [name, shape] of [...Object.entries(metadata.collections ?? {}), ...Object.entries(metadata.containers ?? {})]) {
        if ('base' in shape) {
            shapes.set(name, shape);
            literalKinds.set(name, [SHAPE_KINDS[shape.base]]);
        }
    }
    // Published GP keeps the declared generic kind inside its closed list.
    const genericLiteralKinds = closedGenericKinds && new Map(Array.from(literalKinds,
        ([name, kinds]) => [name, kinds.filter(kind => closedGenericKinds.has(kind))]));
    const customKinds = (datatype: string): readonly string[] | null => {
        const checkGenericKind = customLabels && datatypeHasGenericArgs(datatype);
        if (!legacy) {
            const [name = ''] = datatype.split(/[<\[]/, 1);
            // Let profile admission report a blocked name before checking its payload kind.
            if (checkGenericKind && !allowsCustomGeneric(name)) return null;
            const kinds = (checkGenericKind && genericLiteralKinds ? genericLiteralKinds : literalKinds).get(name);
            if (kinds) return kinds;
        }
        return checkGenericKind ? customValueKinds : null;
    };
    const datatypePolicy = {
        genericAdmission,
        allowsCustomGeneric,
        datatypeSemantics: metadata.datatypeSemantics,
        clarifierRules,
        allowLegacyReservedClarifiers: legacy,
    };

    return {
        ...metadata,
        ...(!legacy ? { coreDefaults: Object.freeze(coreDefaults) } : {}),
        compile(input, ctx) {
            const aes = compileWithCore(input, ctx, !legacy || customLabels ? customKinds : undefined);
            validateDatatypeSemantics(aes, datatypePolicy, ctx, shapes.size ? createNamedShapeChecker(shapes, aes, ctx) : undefined);
            return aes;
        },
    };
}
