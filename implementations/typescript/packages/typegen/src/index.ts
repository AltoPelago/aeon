import type { ConstraintsV1, SchemaV1 } from '@altopelago/aeos-core';

export interface TypegenOptions {
    readonly rootName?: string;
    readonly datatypeMap?: Readonly<Record<string, string>>;
    readonly emitRuntimeBinder?: boolean;
    readonly schemaConstName?: string;
    readonly binderName?: string;
    readonly runtimeModule?: string;
    readonly schemaModule?: string;
}

export interface TypegenDiagnostic {
    readonly level: 'error' | 'warning';
    readonly code: string;
    readonly message: string;
    readonly path?: string;
}

export interface TypegenResult {
    readonly code: string;
    readonly diagnostics: readonly TypegenDiagnostic[];
}

interface TreeNode {
    constraints?: ConstraintsV1;
    readonly children: Map<string, TreeNode>;
}

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function createNode(): TreeNode {
    return { children: new Map<string, TreeNode>() };
}

function pathSegmentToCanonical(segment: string): string {
    if (IDENTIFIER_RE.test(segment)) return `.${segment}`;
    return `[${JSON.stringify(segment)}]`;
}

function formatPropertyName(segment: string): string {
    return IDENTIFIER_RE.test(segment) ? segment : JSON.stringify(segment);
}

function nodeIsRequired(node: TreeNode): boolean {
    if (node.constraints?.required === true) return true;
    for (const child of node.children.values()) {
        if (nodeIsRequired(child)) return true;
    }
    return false;
}

function parseCanonicalPath(path: string): { ok: true; segments: string[] } | { ok: false; reason: string } {
    if (!path.startsWith('$')) {
        return { ok: false, reason: 'Path must start with $' };
    }

    const segments: string[] = [];
    let i = 1;

    while (i < path.length) {
        if (path[i] === '.') {
            i += 1;
        }

        if (i >= path.length) {
            return { ok: false, reason: 'Unexpected end of path' };
        }

        if (path[i] === '[') {
            if (path.startsWith('["', i)) {
                const parsed = readQuotedSegment(path, i + 2);
                if (!parsed.ok) return parsed;
                segments.push(parsed.value);
                i = parsed.nextIndex;
                continue;
            }

            if (path.startsWith('[$"', i)) {
                const parsed = readQuotedSegment(path, i + 3);
                if (!parsed.ok) return parsed;
                segments.push(parsed.value);
                i = parsed.nextIndex;
                continue;
            }

            return { ok: false, reason: 'Unsupported bracket segment syntax' };
        }

        const start = i;
        while (i < path.length && path[i] !== '.' && path[i] !== '[') {
            i += 1;
        }
        const segment = path.slice(start, i);
        if (!segment) {
            return { ok: false, reason: 'Empty path segment' };
        }
        segments.push(segment);
    }

    return { ok: true, segments };
}

function readQuotedSegment(
    source: string,
    start: number
): { ok: true; value: string; nextIndex: number } | { ok: false; reason: string } {
    let i = start;
    let raw = '';

    while (i < source.length) {
        const ch = source[i];
        if (ch === '\\') {
            if (i + 1 >= source.length) {
                return { ok: false, reason: 'Invalid escape sequence in bracket segment' };
            }
            raw += source[i + 1];
            i += 2;
            continue;
        }

        if (ch === '"') {
            if (source.startsWith('"]', i)) {
                return { ok: true, value: raw, nextIndex: i + 2 };
            }
            return { ok: false, reason: 'Quoted segment must terminate with "]' };
        }

        raw += ch;
        i += 1;
    }

    return { ok: false, reason: 'Unterminated quoted segment' };
}

function constrainedKind(c: ConstraintsV1 | undefined): string | undefined {
    if (c?.kind !== undefined) return c.kind;
    if (c?.number_form !== undefined || c?.integral !== undefined) return 'NumberLiteral';
    if (c?.container_kind) return c.container_kind === 'tuple' ? 'TupleLiteral' : 'ListNode';
    return undefined;
}

function resolveScalarType(
    path: string,
    constraints: ConstraintsV1 | undefined,
    diagnostics: TypegenDiagnostic[],
    options: TypegenOptions
): string {
    if (constraints?.datatype && options.datatypeMap && options.datatypeMap[constraints.datatype]) {
        return options.datatypeMap[constraints.datatype] as string;
    }

    if (constraints?.any_of?.length) {
        const types = new Set<string>();
        const seen = new WeakMap<ConstraintsV1, Set<string>>();
        function visit(node: ConstraintsV1, parentKind?: string, parentDatatype?: string): void {
            const kind = parentKind ?? constrainedKind(node);
            const datatype = parentDatatype ?? node.datatype;
            const signature = JSON.stringify([kind, datatype]);
            const visited = seen.get(node) ?? new Set<string>();
            if (visited.has(signature)) return;
            visited.add(signature);
            seen.set(node, visited);
            if (node.any_of?.length) {
                for (const branch of node.any_of) visit(branch, kind, datatype);
            } else {
                types.add(resolveScalarType(path, {
                    ...(kind !== undefined && { kind }), ...(datatype !== undefined && { datatype }),
                }, diagnostics, options));
            }
        }
        visit(constraints);
        return [...types].join(' | ') || 'unknown';
    }
    const kind = constrainedKind(constraints);
    if (!kind) return 'unknown';

    switch (kind) {
        case 'ProseLiteral':
        case 'StringLiteral':
        case 'DateLiteral':
        case 'DateTimeLiteral':
        case 'HexLiteral':
        case 'RadixLiteral':
        case 'EncodingLiteral':
        case 'SeparatorLiteral':
        case 'SymbolicLiteral':
        case 'SansaAddressLiteral':
        case 'CloneReference':
        case 'PointerReference':
            return 'string';
        case 'NumberLiteral':
            return 'number';
        case 'InfinityLiteral':
            return "'Infinity' | '-Infinity'";
        case 'NaNLiteral':
            return "'NaN' | '-NaN'";
        case 'NullLiteral':
            return 'null | string';
        case 'BooleanLiteral':
            return 'boolean';
        case 'TupleLiteral':
        case 'ListLiteral':
        case 'ListNode':
            return 'unknown[]';
        case 'ObjectNode':
            return 'Record<string, unknown>';
        default:
            diagnostics.push({
                level: 'warning',
                code: 'UNKNOWN_CONSTRAINT_KIND',
                message: `Unknown AEOS kind '${kind}' at '${path}', using unknown`,
                path,
            });
            return 'unknown';
    }
}

function renderNodeType(
    path: string,
    node: TreeNode,
    indent: string,
    diagnostics: TypegenDiagnostic[],
    options: TypegenOptions
): string {
    const hasChildren = node.children.size > 0;

    if (!hasChildren) {
        return resolveScalarType(path, node.constraints, diagnostics, options);
    }

    if (node.constraints?.kind && node.constraints.kind !== 'ObjectNode') {
        diagnostics.push({
            level: 'warning',
            code: 'PATH_TYPE_CONFLICT',
            message: `Path '${path}' has nested fields and scalar kind '${node.constraints.kind}'. Using object shape.`,
            path,
        });
    }

    const lines: string[] = ['{'];
    const keys = [...node.children.keys()].sort((a, b) => a.localeCompare(b));

    for (const key of keys) {
        const child = node.children.get(key);
        if (!child) continue;
        const childPath = `${path}${pathSegmentToCanonical(key)}`;
        const required = nodeIsRequired(child);
        const optionalMark = required ? '' : '?';
        const rendered = renderNodeType(childPath, child, `${indent}  `, diagnostics, options);
        lines.push(`${indent}  ${formatPropertyName(key)}${optionalMark}: ${rendered};`);
    }

    lines.push(`${indent}}`);
    return lines.join('\n');
}

function resolveIdentifier(
    maybeIdentifier: string | undefined,
    fallback: string,
    diagnostics: TypegenDiagnostic[],
    code: string,
    label: string
): string {
    if (!maybeIdentifier) return fallback;
    if (IDENTIFIER_RE.test(maybeIdentifier)) return maybeIdentifier;
    diagnostics.push({
        level: 'warning',
        code,
        message: `Invalid ${label} '${maybeIdentifier}', falling back to '${fallback}'.`,
    });
    return fallback;
}

function buildRuntimeBinderBlock(
    schema: SchemaV1,
    documentTypeName: string,
    options: TypegenOptions,
    diagnostics: TypegenDiagnostic[]
): string {
    const runtimeModule = options.runtimeModule ?? '@altopelago/aeon-runtime';
    const schemaModule = options.schemaModule ?? '@altopelago/aeos-core';
    const schemaConstName = resolveIdentifier(
        options.schemaConstName,
        `${documentTypeName}Schema`,
        diagnostics,
        'INVALID_SCHEMA_CONST_NAME',
        'schemaConstName'
    );
    const binderName = resolveIdentifier(
        options.binderName,
        `bind${documentTypeName}`,
        diagnostics,
        'INVALID_BINDER_NAME',
        'binderName'
    );
    const schemaLiteral = JSON.stringify(schema, null, 2);

    return [
        `import { createTypedRuntimeBinder, type TypedBinderOptions, type TypedRuntimeResult } from ${JSON.stringify(runtimeModule)};`,
        `import type { SchemaV1 } from ${JSON.stringify(schemaModule)};`,
        '',
        `export const ${schemaConstName}: SchemaV1 = ${schemaLiteral};`,
        '',
        `export function ${binderName}(options: TypedBinderOptions<${documentTypeName}> = {}): (input: string) => TypedRuntimeResult<${documentTypeName}> {`,
        `  return createTypedRuntimeBinder<${documentTypeName}>(${schemaConstName}, options);`,
        '}',
    ].join('\n');
}

export function generateTypes(schema: SchemaV1, options: TypegenOptions = {}): TypegenResult {
    const diagnostics: TypegenDiagnostic[] = [];
    const root = createNode();
    // Bound expansion before rendering a union or a JSON schema for the binder.
    const sizes = new WeakMap<ConstraintsV1, { count: number; depth: number }>();
    function measure(node: ConstraintsV1, level: number): { count: number; depth: number } {
        if (level > 64) return { count: 0, depth: 65 };
        const previous = sizes.get(node);
        if (previous) return previous;
        let count = 1, depth = 1;
        for (const child of node.any_of ?? []) {
            const size = measure(child, level + 1);
            count += size.count;
            depth = Math.max(depth, size.depth + 1);
            if (depth > 64 || count > 65536) break;
        }
        const result = { count, depth };
        sizes.set(node, result);
        return result;
    }
    let occurrences = 0;
    for (const rule of schema.rules) {
        const size = measure(rule.constraints, 1);
        occurrences += size.count;
        if (size.depth > 64 || occurrences > 65536) {
            return { code: '', diagnostics: [{ level: 'error', code: 'TYPEGEN_ALTERNATIVE_LIMIT',
                message: 'Type generation supports up to 64 levels and 65536 expanded rule and alternative occurrences.' }] };
        }
        const rulePath = rule.path;
        if (typeof rulePath !== 'string' || rulePath.length === 0) {
            if (typeof rule.selector === 'string' && rule.selector.length > 0) {
                diagnostics.push({
                    level: 'warning',
                    code: 'UNSUPPORTED_SCHEMA_SELECTOR',
                    message: `Schema selector '${rule.selector}' cannot be converted to a concrete TypeScript property path.`,
                });
            } else {
                diagnostics.push({
                    level: 'error',
                    code: 'INVALID_SCHEMA_PATH',
                    message: 'Schema rule missing required path.',
                });
            }
            continue;
        }

        const parsed = parseCanonicalPath(rulePath);
        if (!parsed.ok) {
            diagnostics.push({
                level: 'error',
                code: 'INVALID_SCHEMA_PATH',
                message: `Invalid schema path '${rulePath}': ${parsed.reason}`,
                path: rulePath,
            });
            continue;
        }

        let current = root;
        for (const segment of parsed.segments) {
            let next = current.children.get(segment);
            if (!next) {
                next = createNode();
                current.children.set(segment, next);
            }
            current = next;
        }

        if (current.constraints) {
            diagnostics.push({
                level: 'warning',
                code: 'DUPLICATE_RULE_PATH',
                message: `Duplicate schema rule path '${rulePath}' encountered. Last rule wins.`,
                path: rulePath,
            });
        }
        current.constraints = rule.constraints;
    }

    const name = resolveIdentifier(
        options.rootName,
        'AeonDocument',
        diagnostics,
        'INVALID_ROOT_NAME',
        'rootName'
    );

    const body = root.children.size === 0
        ? '{\n}'
        : renderNodeType('$', root, '', diagnostics, options);

    const blocks: string[] = [];
    blocks.push(`export interface ${name} ${body}`);

    if (options.emitRuntimeBinder) {
        blocks.push(buildRuntimeBinderBlock(schema, name, options, diagnostics));
    }

    return {
        code: `${blocks.join('\n\n')}\n`,
        diagnostics,
    };
}
