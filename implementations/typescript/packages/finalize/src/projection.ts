import type { JsonObject, JsonValue } from './types.js';

// A node may lack its tag in a projection. Carry its kind until the receiver
// has attached its own attributes, even if the value crossed several clones.
export class ProjectedNode {
    constructor(readonly fields: JsonObject) {}
}

export function attachAttributes(
    value: JsonValue | ProjectedNode | undefined, attrs: JsonObject | null, metadata: JsonObject,
): void {
    if (!attrs) return;
    if (value instanceof ProjectedNode) value.fields['@'] = attrs;
    else Object.assign(metadata, attrs);
}

export interface ProjectionState {
    readonly projected: boolean;
    readonly includePaths: readonly string[];
}

export function createProjectionState(includePaths: readonly string[] | undefined, materialization: 'all' | 'projected' | undefined): ProjectionState {
    return {
        projected: materialization === 'projected',
        includePaths: Array.isArray(includePaths) ? includePaths.map(normalizeProjectionPath) : [],
    };
}

export function shouldIncludeProjectedPath(path: string, projection: ProjectionState): boolean {
    if (!projection.projected) return true;
    const normalizedPath = normalizeProjectionPath(path);
    return projection.includePaths.some(candidate =>
        candidate === normalizedPath || isDescendantPath(candidate, normalizedPath));
}

// A selected JSON value includes its entire subtree. An implicit ancestor is
// traversed as well, but only materialized when needed to carry selected data.
export function isJsonValueSelected(path: string, projection: ProjectionState): boolean {
    if (!projection.projected) return true;
    const normalizedPath = normalizeProjectionPath(path);
    return projection.includePaths.some(candidate =>
        candidate === normalizedPath || isDescendantPath(normalizedPath, candidate));
}

export function shouldVisitJsonPath(path: string, projection: ProjectionState): boolean {
    if (!projection.projected) return true;
    const normalizedPath = normalizeProjectionPath(path);
    return projection.includePaths.some(candidate =>
        candidate === normalizedPath || isDescendantPath(normalizedPath, candidate)
        || isDescendantPath(candidate, normalizedPath));
}

function isDescendantPath(candidate: string, ancestor: string): boolean {
    return candidate.startsWith(`${ancestor}.`)
        || candidate.startsWith(`${ancestor}[`)
        || candidate.startsWith(`${ancestor}.@`)
        || candidate.startsWith(`${ancestor}<`);
}

function normalizeProjectionPath(path: string): string {
    return path
        .replace(/\.\["([A-Za-z_][A-Za-z0-9_:-]*)"\]/g, '.$1')
        .replace(/\.@\.\["([A-Za-z_][A-Za-z0-9_:-]*)"\]/g, '.@.$1')
        .replace(/^\$\["([A-Za-z_][A-Za-z0-9_:-]*)"\]/, '$.$1');
}
