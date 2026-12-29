import { buildAnnotations, formatPath, isHeaderPath, type AttributeEntry } from '@altopelago/aeon-aes';
import type { Diagnostic, FinalizeInput, FinalizeOptions, FinalizeResult, FinalizedEntry, FinalizedMap } from './types.js';
import { createProjectionState, isValueSelected, shouldVisitPath } from './projection.js';
import { formatDatatypeAnnotation } from './datatype.js';

type Value = FinalizeInput[number]['value'];
type Binding = Extract<Value, { type: 'ObjectNode' }>['bindings'][number];

function member(parent: string, key: string): string {
    return parent + formatPath({ segments: [{ type: 'root' }, { type: 'member', key }] }).slice(1);
}

function ownValue(value: Value): FinalizedEntry['value'] {
    switch (value.type) {
        case 'ObjectNode':
        case 'ListNode':
        case 'TupleLiteral':
            return { type: value.type, span: value.span };
        case 'NodeLiteral':
            return { type: value.type, tag: value.tag, span: value.span };
        case 'TypedValue':
            return ownValue(value.value);
        default:
            return value;
    }
}

/** Iterate only entries already present in this map, in their original order. */
export function* mapSubtree(document: FinalizedMap, root: string): IterableIterator<FinalizedEntry> {
    const projection = createProjectionState([root], 'projected');
    for (const entry of document.entries.values()) {
        if (isValueSelected(entry.path, projection)) yield entry;
    }
}

export function finalizeMap(aes: FinalizeInput, options: FinalizeOptions = {}): FinalizeResult {
    const strict = options.mode !== 'loose';
    const scope = options.scope ?? 'payload';
    const diagnostics: Diagnostic[] = [];
    const entries = new Map<string, FinalizedEntry>();
    const projection = createProjectionState(options.includePaths, options.materialization);

    // Assignments already have events for their children. Embedded attributes
    // and separately supplied header bindings need their own tree traversal.
    function visit(path: string, entry: AttributeEntry, flat = false): void {
        if (!shouldVisitPath(path, projection)) return;
        const { value, datatype, structuralId } = entry;
        const span = entry.span ?? value.span;
        if (isValueSelected(path, projection)) {
            if (entries.has(path)) {
                diagnostics.push({
                    code: 'FINALIZE_DUPLICATE_PATH', level: strict ? 'error' : 'warning',
                    message: `Duplicate path during finalization: ${path}`, path, span,
                });
            } else {
                entries.set(path, {
                    path, value: ownValue(value), span,
                    ...(structuralId != null ? { structuralId } : {}),
                    ...(datatype !== undefined ? { datatype } : {}),
                });
            }
        }
        const attributes = entry.annotations ?? (value.type === 'NodeLiteral' ? buildAnnotations(value.attributes) : undefined);
        if (attributes) {
            for (const [key, attr] of attributes) visit(member(path + '.@', key), attr);
        }
        if (flat) return;
        if (value.type === 'ObjectNode') {
            for (const binding of value.bindings) embedded(member(path, binding.key), binding.value, binding);
        } else if (value.type === 'ListNode' || value.type === 'TupleLiteral' || value.type === 'NodeLiteral') {
            const children = value.type === 'NodeLiteral' ? value.children : value.elements;
            children.forEach((child, i) => embedded(`${path}[${i}]`, child));
        }
    }

    function embedded(path: string, raw: Value, binding?: Binding): void {
        if (!shouldVisitPath(path, projection)) return;
        const metadata = raw.type === 'TypedValue' || raw.type === 'NodeLiteral' ? raw : binding;
        visit(path, {
            value: raw.type === 'TypedValue' ? raw.value : raw,
            span: binding?.span ?? raw.span,
            ...(metadata?.structuralId != null ? { structuralId: metadata.structuralId } : {}),
            ...(metadata?.datatype ? { datatype: formatDatatypeAnnotation(metadata.datatype) } : {}),
            ...(metadata?.attributes.length ? { annotations: buildAnnotations(metadata.attributes) } : {}),
        });
    }

    if (scope !== 'payload') {
        const root = scope === 'full' ? '$.header' : '$';
        const supplied = new Set<string>();
        // Header-plane events retain declarations and attributes missing from
        // header.fields. Keep the fields fallback for payload-only AES input.
        for (const event of aes) {
            if (!isHeaderPath(event.path)) continue;
            const field = event.path.segments[2];
            if (field?.type !== 'member') continue;
            supplied.add(field.key);
            const relative = formatPath({ segments: event.path.segments.slice(2) });
            visit(root + relative, event, true);
        }
        if (options.header) {
            const bindings = new Map(options.header.bindings?.map(binding => [binding.key, binding]));
            for (const [key, value] of options.header.fields) {
                if (!supplied.has(key)) embedded(member(root, key), value, bindings.get(key));
            }
        }
    }
    if (scope !== 'header') {
        for (const event of aes) {
            if (event.sourcePlane === 'header' || isHeaderPath(event.path)) continue;
            const base = formatPath(event.path);
            visit(scope === 'full' ? '$.payload' + base.slice(1) : base, event, true);
        }
    }
    const document = { entries };
    if (!diagnostics.length) return { document };
    return { document, meta: strict ? { errors: diagnostics } : { warnings: diagnostics } };
}
