/** Intrinsic prose construction. Input has already undergone escape decoding. */
export function normalizeProse(decoded: string): string {
    if (/[\uD800-\uDFFF]/u.test(decoded)) throw new TypeError('Prose must contain Unicode scalars');
    const lines = decoded.replace(/\r\n?/g, '\n').split('\n');
    let first = -1;
    let last = -1;
    let prefix = '';
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const width = line.search(/[^ \t]/);
        if (width < 0) {
            lines[i] = '';
            continue;
        }
        if (first < 0) {
            first = i;
            prefix = line.slice(0, width);
        } else {
            let common = 0;
            while (common < width && common < prefix.length && line[common] === prefix[common]) common++;
            prefix = prefix.slice(0, common);
        }
        last = i;
    }
    if (first < 0) return '';
    return lines.slice(first, last + 1).map(line => line.slice(prefix.length)).join('\n');
}

/** Established payloads must already be fixed points. Never normalise them in place. */
export function isValidProse(value: unknown): value is string {
    if (typeof value !== 'string' || /[\r\uD800-\uDFFF]/u.test(value)) return false;
    if (value === '') return true;
    if (value.startsWith('\n') || value.endsWith('\n')) return false;

    // A removable common prefix exists iff every nonempty line starts with
    // the same space or tab. Check this without building a normalised copy.
    let sharedIndent = value[0] === ' ' || value[0] === '\t';
    for (let start = 0; start < value.length;) {
        const lf = value.indexOf('\n', start);
        const end = lf < 0 ? value.length : lf;
        if (start !== end) {
            if (value[start] !== value[0]) sharedIndent = false;
            let i = start;
            while (i < end && (value[i] === ' ' || value[i] === '\t')) i++;
            if (i === end) return false; // Whitespace-only lines must already be empty.
        }
        start = end + 1;
    }
    return !sharedIndent;
}
