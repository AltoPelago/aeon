import type { Span } from '@altopelago/aeon-lexer';
import type { Document, Binding, Value, ObjectNode, ListNode } from '@altopelago/aeon-parser';
import { formatMemberSegment } from './path-format.js';

/**
 * Canonical path to a binding
 */
export interface CanonicalPath {
    readonly segments: readonly PathSegment[];
}

/**
 * Path segment
 */
export type PathSegment =
    | { readonly type: 'root' }
    | { readonly type: 'header' }
    | { readonly type: 'member'; readonly key: string }
    | { readonly type: 'index'; readonly index: number };

/**
 * Create a root path ($)
 */
export function createRootPath(): CanonicalPath {
    return { segments: [{ type: 'root' }] };
}

/** Root of the AEON document header namespace. */
export function createHeaderRootPath(): CanonicalPath {
    return { segments: [{ type: 'root' }, { type: 'header' }] };
}

export function isHeaderPath(path: CanonicalPath): boolean {
    return path.segments[1]?.type === 'header';
}

/**
 * Extend a path with a member key
 */
export function extendPath(parent: CanonicalPath, key: string): CanonicalPath {
    return {
        segments: [...parent.segments, { type: 'member', key }],
    };
}

/**
 * Extend a path with an index segment
 */
export function extendPathIndex(parent: CanonicalPath, index: number): CanonicalPath {
    return {
        segments: [...parent.segments, { type: 'index', index }],
    };
}

/**
 * Format a canonical path as a string (e.g., "$.foo.bar")
 */
export function formatPath(path: CanonicalPath): string {
    let result = '';
    for (const segment of path.segments) {
        switch (segment.type) {
            case 'root':
                result = '$';
                break;
            case 'header':
                result += '.<"aeon">';
                break;
            case 'member':
                result += formatMemberSegment(segment.key);
                break;
            case 'index':
                result += `[${segment.index}]`;
                break;
        }
    }
    return result;
}

/** Preserve the v1 serialized address for consumers of legacy assignment paths. */
export function formatLegacyAssignmentPath(path: CanonicalPath): string {
    if (!isHeaderPath(path)) return formatPath(path);
    const [root, , field, ...descendants] = path.segments;
    if (root === undefined || field?.type !== 'member') return formatPath(path);
    return formatPath({ segments: [root, { type: 'member', key: `aeon:${field.key}` }, ...descendants] });
}

/**
 * Format a canonical path as a normalized SANSA selector path
 * (e.g., "$.contacts[3].email" -> "$.contacts.*.email").
 */
export function formatNormalizedPath(path: CanonicalPath): string {
    let result = '';
    for (const segment of path.segments) {
        switch (segment.type) {
            case 'root':
                result = '$';
                break;
            case 'header':
                result += '.<"aeon">';
                break;
            case 'member':
                result += formatMemberSegment(segment.key);
                break;
            case 'index':
                result += '.*';
                break;
        }
    }
    return result;
}

/**
 * A binding with its resolved canonical path
 */
export interface CanonicalBinding {
    readonly path: CanonicalPath;
    readonly binding: Binding;
    readonly span: Span;
    readonly sourcePlane: 'header' | 'body';
}

/**
 * Path resolution error - base class
 */
export class PathResolutionError extends Error {
    readonly span: Span;
    readonly code: string;

    constructor(message: string, span: Span, code: string = 'PATH_ERROR') {
        super(message);
        this.name = 'PathResolutionError';
        this.span = span;
        this.code = code;
    }
}

/**
 * Duplicate canonical path error
 */
export class DuplicateCanonicalPathError extends PathResolutionError {
    readonly path: string;
    readonly firstOccurrence: Span;

    constructor(path: string, span: Span, firstOccurrence: Span) {
        super(`Duplicate canonical path: '${path}'`, span, 'DUPLICATE_CANONICAL_PATH');
        this.name = 'DuplicateCanonicalPathError';
        this.path = path;
        this.firstOccurrence = firstOccurrence;
    }
}

/**
 * Path resolution result
 */
export interface PathResolutionResult {
    readonly bindings: readonly CanonicalBinding[];
    readonly errors: readonly PathResolutionError[];
}

export interface PathResolutionOptions {
    /** Enable indexed addressing for list/tuple elements. */
    readonly indexedPaths?: boolean;
}

/**
 * Resolve canonical paths for all bindings in a document
 */
export function resolvePaths(document: Document, options: PathResolutionOptions = {}): PathResolutionResult {
    const resolver = new PathResolver(options);
    return resolver.resolve(document);
}

/**
 * Path resolver - walks AST and assigns canonical paths to bindings
 */
class PathResolver {
    private readonly bindings: CanonicalBinding[] = [];
    private readonly errors: PathResolutionError[] = [];
    private readonly pathRegistry: Map<string, Span> = new Map();

    constructor(private readonly options: PathResolutionOptions = {}) { }

    resolve(document: Document): PathResolutionResult {
        // Resolve all top-level bindings under root path
        const rootPath = createRootPath();

        // Resolve header fields first (source order: header precedes body)
        if (document.header) {
            const headerRoot = createHeaderRootPath();
            for (const binding of document.header.bindings) {
                this.resolveBinding(binding, headerRoot, 'header');
            }
        }

        for (const binding of document.bindings) {
            this.resolveBinding(binding, rootPath, 'body');
        }

        return {
            bindings: this.bindings,
            errors: this.errors,
        };
    }

    private resolveBinding(binding: Binding, parentPath: CanonicalPath, sourcePlane: 'header' | 'body'): void {
        // Create path for this binding
        const path = extendPath(parentPath, binding.key);
        const pathString = formatPath(path);

        // Check for duplicate path
        const existingSpan = this.pathRegistry.get(pathString);
        if (existingSpan) {
            this.errors.push(new DuplicateCanonicalPathError(
                pathString,
                binding.span,
                existingSpan
            ));
            // Do not register or traverse duplicate bindings; first occurrence wins.
            return;
        }

        this.pathRegistry.set(pathString, binding.span);

        // Register this binding
        this.bindings.push({
            path,
            binding,
            span: binding.span,
            sourcePlane,
        });

        // Recursively resolve bindings in value (if object or list containing objects)
        this.resolveValue(binding.value, path, sourcePlane);
    }

    private resolveValue(value: Value, parentPath: CanonicalPath, sourcePlane: 'header' | 'body'): void {
        switch (value.type) {
            case 'TypedValue':
                this.resolveValue(value.value, parentPath, sourcePlane);
                break;

            case 'ObjectNode':
                this.resolveObject(value, parentPath, sourcePlane);
                break;

            case 'ListNode':
                this.resolveList(value, parentPath, sourcePlane);
                break;

            case 'TupleLiteral':
                this.resolveTuple(value, parentPath, sourcePlane);
                break;

            case 'NodeLiteral':
                this.resolveNode(value, parentPath, sourcePlane);
                break;

            // All other value types do NOT produce paths
            // (literals, references, etc.)
            default:
                // No paths for non-container values
                break;
        }
    }

    private resolveObject(obj: ObjectNode, parentPath: CanonicalPath, sourcePlane: 'header' | 'body'): void {
        // Object bindings extend the parent path
        for (const binding of obj.bindings) {
            this.resolveBinding(binding, parentPath, sourcePlane);
        }
    }

    private resolveList(list: ListNode, parentPath: CanonicalPath, sourcePlane: 'header' | 'body'): void {
        // Core v1: list elements introduce indexed canonical paths.
        if (this.options.indexedPaths || sourcePlane === 'header') {
            for (let index = 0; index < list.elements.length; index++) {
                const element = list.elements[index]!;
                const indexedPath = extendPathIndex(parentPath, index);
                this.registerSyntheticValueBinding(String(index), element, indexedPath, sourcePlane);
                this.resolveValue(unwrapTypedValue(element), indexedPath, sourcePlane);
            }
            return;
        }

        // Compatibility mode behavior: objects in lists extend parent path without indexes.
        for (const element of list.elements) {
            const value = unwrapTypedValue(element);
            if (value.type === 'ObjectNode') {
                this.resolveObject(value, parentPath, sourcePlane);
            } else if (value.type === 'ListNode') {
                this.resolveList(value, parentPath, sourcePlane);
            } else if (value.type === 'TupleLiteral') {
                this.resolveTuple(value, parentPath, sourcePlane);
            }
        }
    }

    private resolveTuple(tuple: Extract<Value, { type: 'TupleLiteral' }>, parentPath: CanonicalPath, sourcePlane: 'header' | 'body'): void {
        if (!this.options.indexedPaths && sourcePlane !== 'header') {
            // Compatibility gate: tuples should not be emitted into AES path space.
            return;
        }

        for (let index = 0; index < tuple.elements.length; index++) {
            const element = tuple.elements[index]!;
            const indexedPath = extendPathIndex(parentPath, index);
            this.registerSyntheticValueBinding(String(index), element, indexedPath, sourcePlane);
            this.resolveValue(unwrapTypedValue(element), indexedPath, sourcePlane);
        }
    }

    private resolveNode(node: Extract<Value, { type: 'NodeLiteral' }>, parentPath: CanonicalPath, sourcePlane: 'header' | 'body'): void {
        if (!this.options.indexedPaths && sourcePlane !== 'header') {
            return;
        }

        for (let index = 0; index < node.children.length; index++) {
            const child = node.children[index]!;
            const indexedPath = extendPathIndex(parentPath, index);
            this.registerSyntheticValueBinding(String(index), child, indexedPath, sourcePlane);
            this.resolveValue(unwrapTypedValue(child), indexedPath, sourcePlane);
        }
    }

    private registerSyntheticValueBinding(key: string, value: Value, path: CanonicalPath, sourcePlane: 'header' | 'body'): void {
        const datatype = value.type === 'TypedValue' ? value.datatype : null;
        const attributes = value.type === 'TypedValue' ? value.attributes : [];
        const bindingValue = unwrapTypedValue(value);
        const pathString = formatPath(path);
        const existingSpan = this.pathRegistry.get(pathString);
        if (existingSpan) {
            this.errors.push(new DuplicateCanonicalPathError(pathString, value.span, existingSpan));
            return;
        }

        this.pathRegistry.set(pathString, value.span);
        const syntheticBinding: Binding = {
            type: 'Binding',
            key,
            structuralId: value.type === 'TypedValue' ? value.structuralId : null,
            value: bindingValue,
            datatype,
            attributes,
            span: value.span,
        };
        this.bindings.push({
            path,
            binding: syntheticBinding,
            span: value.span,
            sourcePlane,
        });
    }
}

function unwrapTypedValue(value: Value): Value {
    return value.type === 'TypedValue' ? value.value : value;
}
