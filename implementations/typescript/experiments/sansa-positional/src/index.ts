import {
  resolvePositionalAddress,
  type SansaPositionalAddress,
  type SansaPositionalResolveNamespace,
  type SansaPositionalResolveOptions,
  type SansaPositionalResolveResult,
} from '@altopelago/sansa';
import {
  createAeonNamespace,
  readAeonNamespace,
  type AeonAssignmentEvent,
  type AeonSansaBinding,
  type AeonSansaNamespace,
  type CreateAeonNamespaceOptions,
  type ReadAeonNamespaceOptions,
} from '../../../packages/sdk/dist/sansa.js';

export { parsePositionalAddress } from '@altopelago/sansa';
export type { SansaPositionalAddress } from '@altopelago/sansa';

export type AeonPositionalBinding = Omit<Readonly<AeonSansaBinding>, 'children' | 'attributeSpace'> & {
  readonly children: readonly AeonPositionalBinding[];
  readonly attributeSpace?: AeonPositionalBinding;
};

export type AeonPositionalOptions = SansaPositionalResolveOptions<AeonPositionalBinding>;
export type AeonPositionalResult = SansaPositionalResolveResult<AeonPositionalBinding>;

export interface AeonPositionalHost {
  readonly root: AeonPositionalBinding;
  readonly resolve: (input: string | SansaPositionalAddress, options?: AeonPositionalOptions) => AeonPositionalResult;
}

/** Create a positional snapshot from compiled AEON assignment events. */
export function createAeonPositionalHost(
  events: readonly AeonAssignmentEvent[],
  options?: CreateAeonNamespaceOptions,
): AeonPositionalHost {
  return positionalHost(createAeonNamespace(events, options));
}

/** Compile AEON and create a positional snapshot in the selected document plane. */
export function readAeonPositionalHost(input: string, options?: ReadAeonNamespaceOptions): AeonPositionalHost {
  return positionalHost(readAeonNamespace(input, options).namespace);
}

interface Location {
  readonly binding: AeonSansaBinding;
  readonly start: number;
  end: number;
  readonly explicitIndexes: ReadonlyMap<number, AeonSansaBinding> | undefined;
}

function buildLocations(sdk: AeonSansaNamespace): WeakMap<AeonPositionalBinding, Location> {
  const locations = new WeakMap<AeonPositionalBinding, Location>();
  let visit = 0;

  function enter(binding: AeonSansaBinding) {
    Object.freeze(binding.children);
    Object.freeze(binding);
    const location: Location = {
      binding,
      start: visit++,
      end: 0,
      explicitIndexes: sparseIndexes(binding.children),
    };
    locations.set(binding, location);
    return { location, next: 0 };
  }

  // A local header belongs to this snapshot but is not a payload descendant.
  // Give each root a disjoint ancestry interval in the same ownership map.
  for (const root of [sdk.root, sdk.localSpace?.(sdk.root, 'aeon')]) {
    if (!root) continue;
    const stack = [enter(root)];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const { binding } = frame.location;
      const index = frame.next++;
      const child = index === binding.children.length ? binding.attributeSpace : binding.children[index];
      if (child !== undefined) {
        stack.push(enter(child));
      } else {
        frame.location.end = visit;
        stack.pop();
      }
    }
  }
  return locations;
}

function sparseIndexes(children: readonly AeonSansaBinding[]): ReadonlyMap<number, AeonSansaBinding> | undefined {
  // The frozen child array suffices when all explicit indexes match their offsets.
  if (!children.some((child, ordinal) => child.index !== undefined && child.index !== ordinal)) {
    return undefined;
  }
  const explicit = new Map<number, AeonSansaBinding>();
  for (const child of children) {
    if (child.index !== undefined && !explicit.has(child.index)) {
      explicit.set(child.index, child);
    }
  }
  return explicit;
}

function within(candidate: Location | undefined, scope: Location): boolean {
  return candidate !== undefined && candidate.start >= scope.start && candidate.start < scope.end;
}

const layout = /\s/u;

function matchesSemanticType(actual: string | undefined, expected: string): boolean {
  if (actual === undefined) return false;
  let start = 0;
  while (layout.test(actual.charAt(start))) start++;
  if (!actual.startsWith(expected, start)) return false;
  let end = start + expected.length;
  while (layout.test(actual.charAt(end))) end++;
  return end === actual.length || actual[end] === '<' || actual[end] === '[';
}

function positionalHost(sdk: AeonSansaNamespace): AeonPositionalHost {
  const locations = buildLocations(sdk);
  const namespace: SansaPositionalResolveNamespace<AeonSansaBinding> = {
    ...sdk,
    semanticTypeMatches: (binding, expected) => matchesSemanticType(binding.semanticType, expected),
    properties: {
      ...sdk.properties,
      scope(binding, { scopeRoot, evaluationRoot }) {
        const scope = locations.get(scopeRoot);
        if (!scope || !within(locations.get(binding), scope) || !within(locations.get(evaluationRoot), scope)) {
          return 'outside';
        }
        return binding === scopeRoot ? 'root' : 'inside';
      },
    },
    positionTraversal: {
      ordered: true,
      *children(binding) {
        const record = locations.get(binding);
        if (!record) throw new Error('Child cursor requires an owned binding');
        const children = record.binding.children;
        for (let index = 0; index < children.length; index++) {
          yield children[index]!;
        }
      },
      // Named lookup is a charged SANSA scan. A position lookup reads at most
      // one index entry or array slot.
      position(binding, index) {
        const record = locations.get(binding);
        if (!record) throw new Error('Position lookup requires an owned binding');
        if (record.explicitIndexes) return record.explicitIndexes.get(index);
        const child = record.binding.children[index];
        return child?.index === index ? child : undefined;
      },
      name: (binding) => binding.name,
      index: (binding) => binding.index,
    },
  };

  return Object.freeze({
    root: sdk.root,
    resolve(input: string | SansaPositionalAddress, options: AeonPositionalOptions = {}): AeonPositionalResult {
      // Read caller options when SANSA asks for them. In particular, reading
      // contextualRoot must follow parse, option admission and initial ranked
      // cancellation. No caller-supplied root can bypass snapshot ownership.
      return resolvePositionalAddress(input, namespace, {
        get contextualRoot() {
          const root = options.contextualRoot;
          return root === undefined ? undefined : locations.get(root)?.binding;
        },
        get parse() { return options.parse; },
        get maxPositionCandidates() { return options.maxPositionCandidates; },
        get maxPositionGroups() { return options.maxPositionGroups; },
        get maxPositionBufferedBindings() { return options.maxPositionBufferedBindings; },
        get maxPropertyInspections() { return options.maxPropertyInspections; },
        get maxIdentityInspections() { return options.maxIdentityInspections; },
        get maxBindings() { return options.maxBindings; },
        get shouldCancel() { return options.shouldCancel; },
        get allowParentFromEffectiveRoot() { return options.allowParentFromEffectiveRoot; },
        get failOnParentFromEffectiveRoot() { return options.failOnParentFromEffectiveRoot; },
        get parentTraversal() { return options.parentTraversal; },
        // Absent options read as undefined in SANSA. The accessors preserve
        // that behavior under exactOptionalPropertyTypes.
      } as SansaPositionalResolveOptions<AeonSansaBinding>);
    },
  });
}
