import { formatPath } from '@altopelago/aeon-aes';
import { parseAddress, renderAddress, type SansaSelector } from '@altopelago/sansa';

export const SELECTOR_REQUIRED_CONTRACT = 'aeos.selector-required.v1';
export const SELECTOR_COUNT_MAX = 2_147_483_647;

function isStructuralStep(step: SansaSelector): boolean {
    return step.type === 'member' || step.type === 'position' || step.type === 'attributeSpace';
}

export function requiredSelectorParts(selector: string): { prefix: string; suffix: string } | null {
    const parsed = parseAddress(selector);
    if (!parsed.ok || parsed.address.root.kind !== 'absolute') return null;
    const { selectors } = parsed.address;
    let split = selectors.length;
    while (split > 0 && isStructuralStep(selectors[split - 1]!)) split--;
    if (split === 0 || split === selectors.length) return null;
    return {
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
