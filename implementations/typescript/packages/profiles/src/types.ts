import type { AssignmentEvent, Mode } from '@altopelago/aeon-aes';
import type { GrammarTarget } from '@altopelago/aeon-core';
import type { Span } from '@altopelago/aeon-lexer';
import type { CLARIFIER_VALUE_KINDS } from './clarifier-rules.js';

export type DiagnosticLevel = 'error' | 'warning';

export interface Diagnostic {
    readonly level: DiagnosticLevel;
    readonly message: string;
    readonly code?: string;
    readonly span?: Span;
    readonly path?: string;
}

export interface CompileMeta {
    readonly errors?: readonly Diagnostic[];
    readonly warnings?: readonly Diagnostic[];
    readonly profileId?: string;
    readonly version?: string;
}

export interface CompileResult {
    readonly aes: readonly AssignmentEvent[];
    readonly meta?: CompileMeta;
}

export interface CompileOptions {
    readonly profile?: ProfileRef;
    readonly registry?: ProfileRegistry;
    /** Controls diagnostic recovery. */
    readonly mode?: 'strict' | 'loose';
    /** Source grammar. Defaults to header-prose. */
    readonly target?: GrammarTarget;
    /** Trusted AEON behavior mode, ahead of profile defaults and document headers. */
    readonly effectiveMode?: Mode;
    readonly datatypePolicy?: 'reserved_only' | 'allow_custom';
    readonly maxInputBytes?: number;
    readonly maxAttributeDepth?: number;
    readonly maxClarifierValues?: number;
    /** @deprecated Use maxClarifierValues. */
    readonly maxSeparatorDepth?: number;
    readonly maxGenericDepth?: number;
    readonly maxGenericArguments?: number;
    readonly maxDatatypeComponents?: number;
    readonly maxValueNestingDepth?: number;
}

export interface CompileCtx {
    readonly strict: boolean;
    readonly target?: GrammarTarget;
    readonly effectiveMode?: Mode;
    readonly datatypePolicy?: 'reserved_only' | 'allow_custom';
    readonly maxAttributeDepth: number;
    readonly maxClarifierValues: number;
    /** @deprecated Use maxClarifierValues. */
    readonly maxSeparatorDepth: number;
    readonly maxGenericDepth: number;
    readonly maxGenericArguments: number;
    readonly maxDatatypeComponents: number;
    readonly maxValueNestingDepth?: number;
    emit(event: AssignmentEvent): void;
    warn(diag: Omit<Diagnostic, 'level'>): void;
    error(diag: Omit<Diagnostic, 'level'>): void;
}

export interface ProcessorCtx {
    readonly strict: boolean;
    warn(diag: Omit<Diagnostic, 'level'>): void;
    error(diag: Omit<Diagnostic, 'level'>): void;
}

export interface Processor {
    readonly id: string;
    readonly order?: number;
    apply(aes: readonly AssignmentEvent[], ctx: ProcessorCtx): readonly AssignmentEvent[];
}

export interface CollectionSemantics {
    readonly ordered: boolean;
    readonly heterogeneous: boolean;
    readonly unique: boolean;
    readonly fixedLength: boolean;
}

export interface NamedCollectionSemantics extends CollectionSemantics {
    readonly base: 'list' | 'tuple';
    readonly length?: number;
}

export interface ObjectContainerSemantics {
    readonly ordered: boolean;
    readonly heterogeneous: boolean;
}

export interface NodeContainerSemantics {
    readonly ordered: boolean;
    readonly heterogeneous: boolean;
    readonly mixedContent: boolean;
}

export interface NamedObjectSemantics extends ObjectContainerSemantics {
    readonly base: 'object';
}

export interface NamedNodeSemantics extends ObjectContainerSemantics {
    readonly base: 'node';
    readonly childContent: 'any' | 'scalar' | 'structural';
    readonly uniqueChildren: boolean;
}

export type NamedShapeSemantics = NamedCollectionSemantics | NamedObjectSemantics | NamedNodeSemantics;
export type ContainerSemantics = ObjectContainerSemantics | NodeContainerSemantics | NamedObjectSemantics | NamedNodeSemantics;

export interface ProfileCapabilities {
    readonly references: boolean;
    readonly clones: boolean;
}

export interface ClarifierRule {
    readonly valueKind: typeof CLARIFIER_VALUE_KINDS[number];
    readonly minCount: number;
    readonly maxCount: number;
}

export interface DatatypeSemantics {
    readonly literalFamily: string;
    /** Name of a built-in rule or a rule declared in the same profile. */
    readonly clarifiers: string;
    readonly aliasOf?: string;
    readonly equivalentTo?: string;
}

export interface Profile {
    readonly id: string;
    readonly version?: string;
    readonly modeDefault?: 'strict' | 'loose';
    readonly datatypePolicyDefault?: 'reserved_only' | 'allow_custom';
    /** Core settings applied by an executable contract profile. */
    readonly coreDefaults?: {
        readonly mode?: Mode;
        readonly datatypePolicy?: CompileOptions['datatypePolicy'];
        readonly maxClarifierValues?: number;
    };
    readonly collections?: Readonly<Record<string, CollectionSemantics | NamedCollectionSemantics>>;
    readonly containers?: Readonly<Record<string, ContainerSemantics>>;
    readonly datatypeSemantics?: Readonly<Record<string, DatatypeSemantics>>;
    readonly clarifierRules?: Readonly<Record<string, ClarifierRule>>;
    readonly capabilities?: ProfileCapabilities;
    compile(input: unknown, ctx: CompileCtx): readonly AssignmentEvent[] | void;
    readonly processors?: readonly Processor[];
}

export interface GenericAdmissionPolicy {
    readonly reservedDatatypes: readonly string[];
    readonly customLabels: boolean;
    /** An omitted list admits every custom name when customLabels is enabled. */
    readonly customDatatypes?: readonly string[];
    /** Fallback value kinds for generic custom datatypes without a declared literal family. */
    readonly customValueKinds: readonly string[];
    readonly nodeHeadDatatypes: readonly string[];
    readonly bindingNodeReservedArguments: readonly string[];
}

/** Validated profile data, reusable across compilation calls. */
export interface ProfilePolicy extends Omit<Profile, 'compile' | 'processors' | 'version' | 'coreDefaults'> {
    readonly version: string;
    readonly coreId: 'aeon.core.v1';
    readonly description?: string;
    readonly datatypeSemantics: Readonly<Record<string, DatatypeSemantics>>;
    readonly genericAdmission: GenericAdmissionPolicy;
}

export type ProfileRef = string | Profile;

export interface ProfileRegistry {
    register(profile: Profile): ProfileRegistry;
    get(id: string): Profile | undefined;
    has(id: string): boolean;
    list(): readonly Profile[];
}
