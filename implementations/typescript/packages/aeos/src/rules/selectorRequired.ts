import { formatPath } from '@altopelago/aeon-aes';
import { parseAddress, renderAddress, type SansaSelector } from '@altopelago/sansa';

export const SELECTOR_REQUIRED_PER_PARENT = true;
export const SELECTOR_COUNT_MAX = 2_147_483_647;

function isStructuralStep(step: SansaSelector): step is Extract<SansaSelector, { type: ChildSpace }> {
    return step.type === 'member' || step.type === 'position' || step.type === 'attributeSpace';
}

type ChildSpace = 'member' | 'position' | 'attributeSpace';

export function admitsRequiredChild(kind: string, childSpace: ChildSpace): boolean {
    switch (childSpace) {
        case 'member': return kind === 'ObjectNode';
        case 'position': return kind === 'ListNode' || kind === 'ListLiteral' || kind === 'TupleLiteral' || kind === 'NodeLiteral';
        case 'attributeSpace': return true;
    }
}

export function requiredSelectorParts(selector: string): { prefix: string; suffix: string; childSpace: ChildSpace } | null {
    const parsed = parseAddress(selector);
    if (!parsed.ok || parsed.address.root.kind !== 'absolute') return null;
    const { selectors } = parsed.address;
    let split = selectors.length;
    while (split > 0 && isStructuralStep(selectors[split - 1]!)) split--;
    const first = selectors[split];
    if (split === 0 || !first || !isStructuralStep(first) || selectors.at(-1)?.type === 'attributeSpace') return null;
    return {
        childSpace: first.type,
        prefix: renderAddress({ ...parsed.address, selectors: selectors.slice(0, split), isExact: false }),
        suffix: selectors.slice(split).map((step) => {
            switch (step.type) {
                case 'member': return formatPath({ segments: [{ type: 'member', key: step.name }] });
                case 'position': return `[${step.index}]`;
                case 'attributeSpace': return '.@';
                default: throw new Error('Expected an exact structural selector step');
            }
        }).join(''),
    };
}
