import type { AssignmentEvent } from '@altopelago/aeon-aes';
import { compile, type GrammarTarget } from '@altopelago/aeon-core';
import { BUILTIN_CLARIFIER_RULES, CLARIFIER_VALUE_KINDS, MAX_PROFILE_CLARIFIER_VALUES, isIntegralClarifier } from './clarifier-rules.js';
import { isReservedDatatypeName } from './reserved-datatypes.js';
import type { ClarifierRule, DatatypeSemantics, GenericAdmissionPolicy, ProfilePolicy } from './types.js';

const PROFILE_FIELDS = [
    'profile_id', 'profile_version', 'core_id', 'description', 'mode_default', 'datatype_policy_default',
    'collections', 'containers', 'datatype_semantics', 'clarifier_rules', 'generic_admission', 'capabilities',
];
const GENERIC_FIELDS = [
    'reserved_datatypes', 'custom_labels', 'custom_datatypes', 'custom_value_kinds', 'node_head_datatypes',
    'binding_node_reserved_arguments',
];
const LITERAL_KINDS = [
    'StringLiteral', 'ProseLiteral', 'TrimtickStringLiteral', 'NumberLiteral', 'InfinityLiteral', 'NaNLiteral', 'NullLiteral',
    'BooleanLiteral', 'ToggleLiteral', 'HexLiteral', 'RadixLiteral', 'EncodingLiteral', 'SeparatorLiteral',
    'SymbolicLiteral', 'SansaAddressLiteral', 'DateLiteral', 'TimeLiteral', 'DateTimeLiteral', 'WTCDateTimeLiteral',
];
const VALUE_KINDS = new Set([...LITERAL_KINDS, 'ListNode', 'TupleLiteral', 'ObjectNode', 'NodeLiteral']);
const DATATYPE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

type Value = AssignmentEvent['value'];
type Fields = ReadonlyMap<string, Value>;

function invalid(path: string, reason: string): never {
    throw new Error(`Invalid AEON profile contract at ${path}: ${reason}`);
}

function fields(value: Value | undefined, path: string, keys?: readonly string[]): Fields {
    if (value?.type !== 'ObjectNode' || value.attributes.length > 0) {
        return invalid(path, 'expected a plain object');
    }
    const result = new Map<string, Value>();
    for (const binding of value.bindings) {
        if (binding.attributes.length || binding.structuralId || binding.datatype) {
            invalid(`${path}.${binding.key}`, 'contract fields use plain bindings');
        }
        result.set(binding.key, binding.value);
    }
    checkKeys(result, path, keys);
    return result;
}

function checkKeys(fields: Fields, path: string, keys?: readonly string[]): void {
    for (const key of fields.keys()) {
        if (keys && !keys.includes(key)) invalid(`${path}.${key}`, 'unsupported field');
    }
}

function string(value: Value | undefined, path: string): string {
    if (value?.type !== 'StringLiteral') return invalid(path, 'expected a string');
    return value.value;
}

function boolean(value: Value | undefined, path: string): boolean {
    if (value?.type !== 'BooleanLiteral') return invalid(path, 'expected a boolean');
    return value.value;
}

function defaultBoolean(record: Fields, key: string, path: string, fallback: boolean): boolean {
    return record.has(key) ? boolean(record.get(key), `${path}.${key}`) : fallback;
}

function optionalString(fields: Fields, key: string, path: string): string | undefined {
    return fields.has(key) ? string(fields.get(key), `${path}.${key}`) : undefined;
}

function choice<T extends string>(value: Value | undefined, allowed: readonly T[], path: string): T {
    const text = string(value, path);
    const selected = allowed.find(option => option === text);
    return selected ?? invalid(path, `unsupported value ${JSON.stringify(text)}`);
}

function names(value: Value | undefined, path: string, allowed: (name: string) => boolean): readonly string[] {
    if (value?.type !== 'ListNode' || value.attributes.length > 0) return invalid(path, 'expected a plain list');
    const result = new Set<string>();
    for (const [index, item] of value.elements.entries()) {
        const itemPath = `${path}[${index}]`;
        const name = string(item, itemPath);
        if (!allowed(name)) invalid(itemPath, `unsupported name ${JSON.stringify(name)}`);
        if (result.has(name)) invalid(itemPath, `duplicate name ${JSON.stringify(name)}`);
        result.add(name);
    }
    return Object.freeze([...result]);
}

function reserved(name: string, revised: boolean): boolean {
    return isReservedDatatypeName(name, revised ? 'header-prose' : 'legacy');
}

function readGenericAdmission(value: Value | undefined, revised: boolean): GenericAdmissionPolicy {
    const path = '$.generic_admission';
    const record = fields(value, path, GENERIC_FIELDS);
    const customDatatypes = record.get('custom_datatypes');
    return Object.freeze({
        reservedDatatypes: names(record.get('reserved_datatypes'), `${path}.reserved_datatypes`, name => reserved(name, revised)),
        customLabels: boolean(record.get('custom_labels'), `${path}.custom_labels`),
        ...(customDatatypes === undefined ? {} : {
            customDatatypes: names(customDatatypes, `${path}.custom_datatypes`, name =>
                DATATYPE_NAME.test(name) && !reserved(name, revised)),
        }),
        customValueKinds: names(record.get('custom_value_kinds'), `${path}.custom_value_kinds`, name => VALUE_KINDS.has(name) && (!revised || name !== 'TrimtickStringLiteral')),
        nodeHeadDatatypes: names(record.get('node_head_datatypes'), `${path}.node_head_datatypes`, name => DATATYPE_NAME.test(name)),
        bindingNodeReservedArguments: names(record.get('binding_node_reserved_arguments'), `${path}.binding_node_reserved_arguments`, name => reserved(name, revised)),
    });
}

function clarifierCount(value: Value | undefined, path: string, minimum: number): number {
    if (value?.type === 'NumberLiteral' && isIntegralClarifier(value.value)) {
        const count = Number(value.value);
        if (count >= minimum && count <= MAX_PROFILE_CLARIFIER_VALUES) return count;
    }
    return invalid(path, `expected an integer from ${minimum} through ${MAX_PROFILE_CLARIFIER_VALUES}`);
}

function readClarifierRules(source: Value): Readonly<Record<string, ClarifierRule>> {
    const entries = new Map<string, ClarifierRule>();
    for (const [name, value] of fields(source, '$.clarifier_rules')) {
        const path = `$.clarifier_rules.${name}`;
        if (!DATATYPE_NAME.test(name)) invalid(path, 'expected a rule name using letters, digits, and underscores');
        if (BUILTIN_CLARIFIER_RULES.some(rule => rule === name)) invalid(path, 'cannot redefine a built-in rule');
        const rule = fields(value, path, ['value_kind', 'min_count', 'max_count']);
        const minCount = clarifierCount(rule.get('min_count'), `${path}.min_count`, 0);
        const maxCount = clarifierCount(rule.get('max_count'), `${path}.max_count`, 1);
        if (minCount > maxCount) invalid(`${path}.min_count`, 'must be less than or equal to max_count');
        entries.set(name, Object.freeze({
            valueKind: choice(rule.get('value_kind'), CLARIFIER_VALUE_KINDS, `${path}.value_kind`),
            minCount,
            maxCount,
        }));
    }
    return Object.freeze(Object.fromEntries(entries));
}

function readDatatypeSemantics(value: Value | undefined, clarifierRules: ProfilePolicy['clarifierRules'], revised: boolean): ProfilePolicy['datatypeSemantics'] {
    const rules = fields(value, '$.datatype_semantics');
    const entries = new Map<string, DatatypeSemantics>();
    for (const [name, value] of rules) {
        const path = `$.datatype_semantics.${name}`;
        if (!DATATYPE_NAME.test(name)) invalid(path, 'expected a datatype name');
        const rule = fields(value, path, ['literal_family', 'clarifiers', 'alias_of', 'equivalent_to']);
        const aliasOf = optionalString(rule, 'alias_of', path);
        const equivalentTo = optionalString(rule, 'equivalent_to', path);
        const clarifiers = string(rule.get('clarifiers'), `${path}.clarifiers`);
        if (!BUILTIN_CLARIFIER_RULES.some(name => name === clarifiers) && !Object.hasOwn(clarifierRules ?? {}, clarifiers)) {
            invalid(`${path}.clarifiers`, `unsupported value ${JSON.stringify(clarifiers)}: unknown clarifier rule`);
        }
        entries.set(name, Object.freeze({
            literalFamily: choice(rule.get('literal_family'), revised ? LITERAL_KINDS.filter(k => k !== 'TrimtickStringLiteral') : LITERAL_KINDS, `${path}.literal_family`),
            clarifiers,
            ...(aliasOf === undefined ? {} : { aliasOf }),
            ...(equivalentTo === undefined ? {} : { equivalentTo }),
        }));
    }
    return Object.freeze(Object.fromEntries(entries));
}

function readCollections(value: Value | undefined, revised: boolean): NonNullable<ProfilePolicy['collections']> {
    const collections = fields(value, '$.collections');
    return Object.freeze(Object.fromEntries([...collections].map(([name, value]) => {
        const path = `$.collections.${name}`;
        const builtIn = name === 'list' || name === 'tuple';
        const keys = ['ordered', 'heterogeneous', 'unique', 'fixed_length'];
        const record = fields(value, path, builtIn ? keys : [...keys, 'base', 'length']);
        if (!builtIn) {
            checkCustomShapeName(name, path, revised);
            const base = choice(record.get('base'), ['list', 'tuple'] as const, `${path}.base`);
            const lengthSource = record.get('length');
            const fixedLength = defaultBoolean(record, 'fixed_length', path, lengthSource !== undefined);
            if (fixedLength !== (lengthSource !== undefined)) invalid(`${path}.length`, 'provide a length exactly when fixed_length is true');
            const length = lengthSource?.type === 'NumberLiteral' && isIntegralClarifier(lengthSource.value)
                ? Number(lengthSource.value) : NaN;
            if (fixedLength && (!Number.isSafeInteger(length) || length < 0)) invalid(`${path}.length`, 'expected a nonnegative safe integer');
            return [name, Object.freeze({
                base,
                ordered: defaultBoolean(record, 'ordered', path, base === 'tuple'),
                heterogeneous: defaultBoolean(record, 'heterogeneous', path, true),
                unique: defaultBoolean(record, 'unique', path, false),
                fixedLength,
                ...(fixedLength ? { length } : {}),
            })];
        }
        return [name, Object.freeze({
            ordered: boolean(record.get('ordered'), `${path}.ordered`),
            heterogeneous: boolean(record.get('heterogeneous'), `${path}.heterogeneous`),
            unique: boolean(record.get('unique'), `${path}.unique`),
            fixedLength: boolean(record.get('fixed_length'), `${path}.fixed_length`),
        })];
    })));
}

function checkCustomShapeName(name: string, path: string, revised: boolean): void {
    if (!DATATYPE_NAME.test(name) || reserved(name, revised)) invalid(path, 'expected a custom datatype name');
}

function readContainers(value: Value | undefined, revised: boolean): NonNullable<ProfilePolicy['containers']> {
    const containers = fields(value, '$.containers');
    const objectPath = '$.containers.object';
    const nodePath = '$.containers.node';
    const result: Record<string, NonNullable<ProfilePolicy['containers']>[string]> = {};
    if (containers.has('object')) {
        const object = fields(containers.get('object'), objectPath, ['ordered', 'heterogeneous', 'unique_keys']);
        if (object.has('unique_keys')) boolean(object.get('unique_keys'), `${objectPath}.unique_keys`);
        result.object = Object.freeze({
            ordered: boolean(object.get('ordered'), `${objectPath}.ordered`),
            heterogeneous: boolean(object.get('heterogeneous'), `${objectPath}.heterogeneous`),
        });
    }
    if (containers.has('node')) {
        const node = fields(containers.get('node'), nodePath, ['ordered', 'heterogeneous', 'unique_attributes', 'mixed_content']);
        if (node.has('unique_attributes')) boolean(node.get('unique_attributes'), `${nodePath}.unique_attributes`);
        result.node = Object.freeze({
            ordered: boolean(node.get('ordered'), `${nodePath}.ordered`),
            heterogeneous: boolean(node.get('heterogeneous'), `${nodePath}.heterogeneous`),
            mixedContent: boolean(node.get('mixed_content'), `${nodePath}.mixed_content`),
        });
    }
    const named = new Map<string, NonNullable<ProfilePolicy['containers']>[string]>();
    for (const [name, value] of containers) {
        if (name === 'object' || name === 'node') continue;
        const path = `$.containers.${name}`;
        checkCustomShapeName(name, path, revised);
        const record = fields(value, path);
        const base = choice(record.get('base'), ['object', 'node'] as const, `${path}.base`);
        const settings = {
            ordered: defaultBoolean(record, 'ordered', path, base === 'node'),
            heterogeneous: defaultBoolean(record, 'heterogeneous', path, true),
        };
        if (base === 'object') {
            checkKeys(record, path, ['base', 'ordered', 'heterogeneous']);
            named.set(name, Object.freeze({ base, ...settings }));
        } else {
            checkKeys(record, path, ['base', 'ordered', 'heterogeneous', 'child_content', 'unique_children']);
            const childContent = record.has('child_content')
                ? choice(record.get('child_content'), ['any', 'scalar', 'structural'] as const, `${path}.child_content`) : 'any';
            const uniqueChildren = defaultBoolean(record, 'unique_children', path, false);
            named.set(name, Object.freeze({ base, ...settings, childContent, uniqueChildren }));
        }
    }
    return Object.freeze({ ...result, ...Object.fromEntries(named) });
}

/** Decode a caller-selected AEON profile artifact without applying a profile to the artifact itself. */
export function loadProfileContract(source: string, options: { target?: GrammarTarget } = {}): ProfilePolicy {
    const { target = 'header-prose' } = options;
    const revised = target !== 'legacy';
    const parsed = compile(source, { target, mode: 'transport', emitAnnotations: false });
    const error = parsed.errors[0];
    if (error) invalid('$', `${error.code}: ${error.message}`);
    if (parsed.header) invalid('$', 'profile contracts use body bindings only');

    const bindings = new Map<string, Value>();
    for (const event of parsed.events) {
        if (event.path.segments.length !== 2) continue;
        if (event.annotations?.size || event.structuralId || event.datatype) {
            invalid(`$.${event.key}`, 'contract fields use plain bindings');
        }
        bindings.set(event.key, event.value);
    }
    checkKeys(bindings, '$', PROFILE_FIELDS);
    const id = string(bindings.get('profile_id'), '$.profile_id');
    if (!id || id !== id.trim()) invalid('$.profile_id', 'expected a nonempty profile identifier');
    const version = string(bindings.get('profile_version'), '$.profile_version');
    const versionMatch = VERSION.exec(version);
    if (!versionMatch || versionMatch[1]?.split('.').some(part => /^0\d+$/.test(part))) {
        invalid('$.profile_version', 'expected a semantic version');
    }
    const coreId = choice(bindings.get('core_id'), ['aeon.core.v1'] as const, '$.core_id');
    const description = optionalString(bindings, 'description', '$');
    const declaredMode = bindings.has('mode_default')
        ? choice(bindings.get('mode_default'), ['strict', 'transport'] as const, '$.mode_default') : undefined;
    const datatypePolicyDefault = bindings.has('datatype_policy_default')
        ? choice(bindings.get('datatype_policy_default'), ['reserved_only', 'allow_custom'] as const, '$.datatype_policy_default') : undefined;
    const capabilities = fields(bindings.get('capabilities'), '$.capabilities', ['references', 'clones']);
    const clarifierSource = bindings.get('clarifier_rules');
    const clarifierRules = clarifierSource === undefined ? undefined : readClarifierRules(clarifierSource);
    const collections = readCollections(bindings.get('collections'), revised);
    const containers = readContainers(bindings.get('containers'), revised);
    const datatypeSemantics = readDatatypeSemantics(bindings.get('datatype_semantics'), clarifierRules, revised);
    for (const [name, rule] of Object.entries(collections)) {
        if ('base' in rule && (Object.hasOwn(containers, name) || Object.hasOwn(datatypeSemantics, name))) {
            invalid(`$.collections.${name}`, 'datatype already has another definition');
        }
    }
    for (const [name, rule] of Object.entries(containers)) {
        if ('base' in rule && Object.hasOwn(datatypeSemantics, name)) invalid(`$.containers.${name}`, 'datatype already has another definition');
    }

    return Object.freeze({
        id, version, coreId,
        ...(description === undefined ? {} : { description }),
        ...(declaredMode === undefined ? {} : { modeDefault: declaredMode === 'transport' ? 'loose' as const : declaredMode }),
        ...(datatypePolicyDefault === undefined ? {} : { datatypePolicyDefault }),
        collections,
        containers,
        datatypeSemantics,
        ...(clarifierRules === undefined ? {} : { clarifierRules }),
        genericAdmission: readGenericAdmission(bindings.get('generic_admission'), revised),
        capabilities: Object.freeze({
            references: boolean(capabilities.get('references'), '$.capabilities.references'),
            clones: boolean(capabilities.get('clones'), '$.capabilities.clones'),
        }),
    });
}
