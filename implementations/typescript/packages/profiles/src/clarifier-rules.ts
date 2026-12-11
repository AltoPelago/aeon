export const BUILTIN_CLARIFIER_RULES = ['none', 'radix_base', 'separator_chars', 'encoding_name'] as const;
export const CLARIFIER_VALUE_KINDS = ['string', 'number', 'integer'] as const;
export const MAX_PROFILE_CLARIFIER_VALUES = 8;

/** Test an exact AEON decimal without rounding its coefficient to a JS number. */
export function isIntegralClarifier(value: string): boolean {
    const [coefficient = '', exponent = '0'] = value.split(/[eE]/, 2);
    if (!/[1-9]/.test(coefficient)) return true;
    const point = coefficient.indexOf('.');
    const fractionLength = point === -1 ? 0 : coefficient.length - point - 1;
    let end = coefficient.length;
    while (coefficient[end - 1] === '0') end -= 1;
    const trailingZeros = coefficient.length - end;
    // Only the exponent is converted. Overflow here is safely beyond the
    // threshold, which is bounded by the length of the source coefficient.
    return Number(exponent) >= fractionLength - trailingZeros;
}
