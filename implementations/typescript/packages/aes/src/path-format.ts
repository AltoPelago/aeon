const bareMemberKey = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** Format a member segment without allocating a root path for it. */
export function formatMemberSegment(key: string): string {
    return bareMemberKey.test(key) ? `.${key}` : `.[${JSON.stringify(key)}]`;
}
