import type { Span } from '@altopelago/aeon-lexer';

export type HostDirectiveKind = 'format' | 'unknown';

export interface HostDirective {
    readonly raw: string;
    readonly kind: HostDirectiveKind;
    readonly value: string | null;
}

export interface FilePreambleInfo {
    readonly shebang: string | null;
    readonly hostDirective: HostDirective | null;
    readonly format: string | null;
    readonly span: {
        readonly shebang?: Span;
        readonly hostDirective?: Span;
    };
}

interface LineInfo {
    readonly raw: string;
    readonly span: Span;
    readonly nextOffset: number;
}

export function inspectFilePreamble(source: string, target: 'header-prose' | 'legacy' = 'header-prose'): FilePreambleInfo {
    if (target !== 'header-prose' && target !== 'legacy') throw new TypeError('Unsupported AEON grammar target');
    const revised = target === 'header-prose';
    if (!revised) source = stripLeadingBom(source);
    const firstLine = readLine(source, revised && source.startsWith('\uFEFF') ? 1 : 0, 1, revised);
    if (!firstLine) {
        return { shebang: null, hostDirective: null, format: null, span: {} };
    }

    let shebang: string | null = null;
    let shebangSpan: Span | undefined;
    let hostDirectiveLine: LineInfo | null = null;

    if (firstLine.raw.startsWith('#!')) {
        shebang = firstLine.raw;
        shebangSpan = firstLine.span;
        hostDirectiveLine = readLine(source, firstLine.nextOffset, 2, revised);
    } else if (firstLine.raw.startsWith('//!')) {
        hostDirectiveLine = firstLine;
    }

    if (!hostDirectiveLine && shebangSpan) {
        const secondLine = readLine(source, firstLine.nextOffset, 2, revised);
        if (secondLine && secondLine.raw.startsWith('//!')) {
            hostDirectiveLine = secondLine;
        }
    }

    let hostDirective: HostDirective | null = null;
    let format: string | null = null;
    let hostDirectiveSpan: Span | undefined;

    if (hostDirectiveLine && hostDirectiveLine.raw.startsWith('//!')) {
        hostDirective = parseHostDirective(hostDirectiveLine.raw, revised);
        hostDirectiveSpan = hostDirectiveLine.span;
        if (hostDirective.kind === 'format') {
            format = hostDirective.value;
        }
    }

    return {
        shebang,
        hostDirective,
        format,
        span: {
            ...(shebangSpan ? { shebang: shebangSpan } : {}),
            ...(hostDirectiveSpan ? { hostDirective: hostDirectiveSpan } : {}),
        },
    };
}

function stripLeadingBom(source: string): string {
    return source.startsWith('\uFEFF') ? source.slice(1) : source;
}

function parseHostDirective(raw: string, revised: boolean): HostDirective {
    if (revised) {
        const format = /^\/\/! format:([A-Za-z0-9][A-Za-z0-9._-]*)[ \t]*$/.exec(raw);
        return { raw, kind: format ? 'format' : 'unknown', value: format?.[1] ?? null };
    }
    const formatPrefix = '//! format:';
    if (raw.startsWith(formatPrefix)) {
        const value = raw.slice(formatPrefix.length).trim();
        return {
            raw,
            kind: 'format',
            value: value.length > 0 ? value : null,
        };
    }
    return {
        raw,
        kind: 'unknown',
        value: null,
    };
}

function readLine(source: string, offset: number, line: number, revised: boolean): LineInfo | null {
    let startOffset = offset;
    if (startOffset >= source.length) {
        return null;
    }

    if (!revised && line > 1 && source[startOffset] === '\n') {
        startOffset += 1;
    }
    if (startOffset >= source.length) {
        return null;
    }

    let endOffset = startOffset;
    while (endOffset < source.length && source[endOffset] !== '\n') {
        endOffset += 1;
    }

    let rawEndOffset = endOffset;
    if ((!revised || endOffset < source.length) && rawEndOffset > startOffset && source[rawEndOffset - 1] === '\r') {
        rawEndOffset -= 1;
    }

    return {
        raw: source.slice(startOffset, rawEndOffset),
        span: {
            start: { line, column: 1, offset: startOffset },
            end: { line, column: rawEndOffset - startOffset + 1, offset: rawEndOffset },
        },
        nextOffset: endOffset < source.length ? endOffset + 1 : endOffset,
    };
}
