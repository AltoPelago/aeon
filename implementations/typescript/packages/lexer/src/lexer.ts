import {
    type CommentMetadata,
    type CommentForm,
    type Token,
    type Position,
    TokenType,
    createPosition,
    createSpan,
    createToken,
} from './tokens.js';
import {
    LexerError,
    UnexpectedCharacterError,
    UnterminatedStringError,
    InvalidSymbolicLiteralError,
    InvalidEscapeSequenceError,
    InvalidNumberError,
    InvalidTimeError,
    InvalidDateError,
    InvalidDateTimeError,
    UnterminatedBlockCommentError,
    InvalidStructuralIdentityError,
} from './errors.js';

/**
 * Lexer options
 */
export interface LexerOptions {
    /** Preserve line and escape extents under the development grammar. */
    readonly target?: 'header-prose';
    /** Include comment tokens in output (default: false) */
    readonly includeComments?: boolean;
    /** Include newline tokens in output (default: false) */
    readonly includeNewlines?: boolean;
}

/**
 * Result of lexing
 */
export interface LexResult {
    readonly tokens: readonly Token[];
    readonly errors: readonly LexerError[];
}

/**
 * Keywords mapping
 */
const KEYWORDS: ReadonlyMap<string, TokenType> = new Map([
    ['true', TokenType.True],
    ['false', TokenType.False],
    ['yes', TokenType.Yes],
    ['no', TokenType.No],
    ['on', TokenType.On],
    ['off', TokenType.Off],
]);

/**
 * Check if character is a letter
 */
function isLetter(c: string): boolean {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
}

/**
 * Check if character is a digit
 */
function isDigit(c: string): boolean {
    return c >= '0' && c <= '9';
}

/**
 * Check if character is a hex digit
 */
function isHexDigit(c: string): boolean {
    return isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

/**
 * Check if character is alphanumeric or underscore
 */
function isAlphanumeric(c: string): boolean {
    return isLetter(c) || isDigit(c) || c === '_';
}

function isEncodingChar(c: string): boolean {
    return isLetter(c)
        || isDigit(c)
        || c === '+'
        || c === '/'
        || c === '='
        || c === '-'
        || c === '_'
        || c === '.';
}

function isEncodingStartChar(c: string): boolean {
    return c !== '=' && isEncodingChar(c);
}

function isRadixChar(c: string): boolean {
    return isLetter(c)
        || isDigit(c)
        || c === '+'
        || c === '-'
        || c === '.'
        || c === '_'
        || c === '&'
        || c === '!';
}

function isRadixStartChar(c: string): boolean {
    return c === '+' || c === '-' || c === '.' || isLetter(c) || isDigit(c) || c === '&' || c === '!';
}

function isPrintableAscii(c: string): boolean {
    const code = c.charCodeAt(0);
    return code >= 0x21 && code <= 0x7e;
}

function isSlashChannelMarker(c: string): boolean {
    return c === '#' || c === '@' || c === '?' || c === '{' || c === '[' || c === '(';
}

function slashChannelClosingMarker(openMarker: string): string {
    if (openMarker === '{') return '}';
    if (openMarker === '[') return ']';
    if (openMarker === '(') return ')';
    return openMarker;
}

function isSeparatorRawChar(c: string): boolean {
    return /[A-Za-z0-9!#$%&*+\-.:;=?@^_|~<>]/.test(c);
}

function isStructuralIdentityChar(c: string): boolean {
    return isLetter(c) || isDigit(c) || c === '-' || c === '_';
}


/**
 * AEON Lexer
 * 
 * Hand-written lexer for AEON documents. Produces a stream of tokens
 * with accurate span information for error reporting.
 */
export class Lexer {
    private readonly input: string;
    private readonly options: LexerOptions;
    private offset: number = 0;
    private line: number = 1;
    private column: number = 1;
    private sawLeadingBom: boolean = false;
    private sawLeadingShebang: boolean = false;
    private readonly tokens: Token[] = [];
    private readonly errors: LexerError[] = [];

    constructor(input: string, options: LexerOptions = {}) {
        this.input = input;
        this.options = options;
    }

    /**
     * Tokenize the input
     */
    tokenize(): LexResult {
        while (!this.isAtEnd()) {
            this.scanToken();
        }

        // Add EOF token
        const pos = this.currentPosition();
        this.tokens.push(createToken(
            TokenType.EOF,
            '',
            createSpan(pos, pos)
        ));

        return {
            tokens: this.tokens,
            errors: this.errors,
        };
    }

    private isAtEnd(): boolean {
        return this.offset >= this.input.length;
    }

    private currentPosition(): Position {
        return createPosition(this.line, this.column, this.offset);
    }

    private peek(): string {
        if (this.isAtEnd()) return '\0';
        return this.input[this.offset]!;
    }

    private peekNext(): string {
        if (this.offset + 1 >= this.input.length) return '\0';
        return this.input[this.offset + 1]!;
    }

    private peekN(distance: number): string {
        const index = this.offset + distance - 1;
        if (index >= this.input.length) return '\0';
        return this.input[index]!;
    }

    private advance(): string {
        const c = this.input[this.offset]!;
        this.offset++;
        if (c === '\n') {
            this.line++;
            this.column = 1;
        } else {
            this.column++;
        }
        return c;
    }

    private match(expected: string): boolean {
        if (this.isAtEnd()) return false;
        if (this.input[this.offset] !== expected) return false;
        this.advance();
        return true;
    }

    private addToken(type: TokenType, value: string, start: Position): void {
        const end = this.currentPosition();
        this.tokens.push(createToken(type, value, createSpan(start, end)));
    }

    private scanToken(): void {
        const start = this.currentPosition();
        const c = this.advance();

        if (c === '\uFEFF' && start.offset === 0) {
            this.sawLeadingBom = true;
            return;
        }

        switch (c) {
            // Single character tokens
            case '{': this.addToken(TokenType.LeftBrace, c, start); break;
            case '}': this.addToken(TokenType.RightBrace, c, start); break;
            case '[': this.addToken(TokenType.LeftBracket, c, start); break;
            case ']': this.addToken(TokenType.RightBracket, c, start); break;
            case '(': this.addToken(TokenType.LeftParen, c, start); break;
            case ')': this.addToken(TokenType.RightParen, c, start); break;
            case '<': this.addToken(TokenType.LeftAngle, c, start); break;
            case '>': this.addToken(TokenType.RightAngle, c, start); break;
            case '=': this.addToken(TokenType.Equals, c, start); break;
            case ':': this.addToken(TokenType.Colon, c, start); break;
            case ',': this.addToken(TokenType.Comma, c, start); break;
            case '.':
                if (isDigit(this.peek())) {
                    this.scanNumber(c, start);
                } else {
                    this.addToken(TokenType.Dot, c, start);
                }
                break;
            case '@': this.addToken(TokenType.At, c, start); break;
            case '&':
                if (isEncodingStartChar(this.peek())) {
                    this.scanEncodingLiteral(start);
                } else {
                    this.addToken(TokenType.Ampersand, c, start);
                }
                break;
            case ';': this.addToken(TokenType.Semicolon, c, start); break;

            // Symbolic literal (|decoded symbolic value|)
            case '|':
                this.scanSymbolicLiteral(start);
                break;

            // Tilde (may be ~ or ~>)
            case '~':
                if (this.match('>')) {
                    this.addToken(TokenType.TildeArrow, '~>', start);
                } else {
                    this.addToken(TokenType.Tilde, '~', start);
                }
                break;

            // Separator literal (^content)
            case '^':
                this.scanSeparatorLiteral(start);
                break;

            // Hex literal (#FF00AA)
            case '#':
                if (this.isLeadingShebangStart(start) && this.peek() === '!') {
                    this.scanShebangComment(start);
                    break;
                }
                if (isHexDigit(this.peek())) {
                    this.scanHexLiteral(start);
                } else {
                    this.addToken(TokenType.Hash, c, start);
                }
                break;

            // Dollar/root marker
            case '$':
                if (this.shouldScanSansaAddressRoot()) {
                    this.scanSansaAddressLiteral(c, start);
                } else {
                    this.addToken(TokenType.Dollar, c, start);
                }
                break;

            // Contextual SANSA root marker
            case '?':
                this.scanSansaAddressLiteral(c, start);
                break;

            // Radix literal (%1011)
            case '%':
                if (isRadixStartChar(this.peek())) {
                    this.scanRadixLiteral(start);
                } else {
                    this.addToken(TokenType.Percent, c, start);
                }
                break;

            // Comment or division
            case '/':
                if (this.match('/')) {
                    this.scanLineComment(start);
                } else if (this.match('*')) {
                    this.scanBlockComment(start);
                } else if (isSlashChannelMarker(this.peek())) {
                    this.scanSlashChannelBlockComment(start);
                } else {
                    this.addToken(TokenType.Symbol, c, start);
                }
                break;

            // String literals
            case '"':
            case "'":
            case '`':
                this.scanString(c, start);
                break;

            // Structural identity (\identifier\)
            case '\\':
                if (this.hasStructuralIdentityTerminator()) {
                    this.scanStructuralIdentity(start);
                } else {
                    this.addToken(TokenType.Symbol, c, start);
                }
                break;

            // Newline
            case '\n':
                if (this.options.includeNewlines) {
                    this.addToken(TokenType.Newline, '\n', start);
                }
                break;

            // Whitespace
            case ' ':
            case '\t':
            case '\r':
                // Skip whitespace
                break;

            // Numbers (including negative)
            case '-':
            case '+':
                if (isDigit(this.peek())) {
                    this.scanNumber(c, start);
                } else if (this.peek() === '.' && isDigit(this.peekN(2))) {
                    this.advance(); // consume .
                    this.scanNumber(`${c}.`, start);
                } else {
                    this.addToken(TokenType.Symbol, c, start);
                }
                break;

            default:
                if (isDigit(c)) {
                    this.scanNumber(c, start);
                } else if (isLetter(c) || c === '_') {
                    this.scanIdentifierOrKeyword(c, start);
                } else if (isPrintableAscii(c)) {
                    this.addToken(TokenType.Symbol, c, start);
                } else {
                    const invalid = this.completeInvalidScalar(c);
                    this.errors.push(new UnexpectedCharacterError(invalid, createSpan(start, this.currentPosition())));
                }
                break;
        }
    }

    private scanString(delimiter: string, start: Position): void {
        const isMultiline = delimiter === '`';
        let value = '';
        const initialErrorCount = this.errors.length;

        while (!this.isAtEnd()) {
            const c = this.peek();

            if (c === delimiter) {
                this.advance();
                if (this.errors.length > initialErrorCount) {
                    return;
                }
                const end = this.currentPosition();
                this.tokens.push({
                    type: TokenType.String,
                    value,
                    span: createSpan(start, end),
                    quote: delimiter as '"' | "'" | '`',
                });
                return;
            }

            if ((c === '\n' || c === '\r') && !isMultiline) {
                this.errors.push(new UnterminatedStringError(delimiter, createSpan(start, this.currentPosition())));
                return;
            }

            if (c === '\\') {
                this.advance();
                const escaped = this.scanEscapeSequence(start);
                if (escaped !== null) {
                    value += escaped;
                }
            } else {
                value += this.advance();
            }
        }

        this.errors.push(new UnterminatedStringError(delimiter, createSpan(start, this.currentPosition())));
    }

    private scanSymbolicLiteral(start: Position): void {
        let value = '';
        let raw = '|';
        const initialErrorCount = this.errors.length;

        while (!this.isAtEnd()) {
            const c = this.peek();
            if (c === '|') {
                raw += this.advance();
                if (value.length === 0) {
                    this.errors.push(new InvalidSymbolicLiteralError(
                        'Symbolic literals must contain a value',
                        createSpan(start, this.currentPosition())
                    ));
                    return;
                }
                if (this.errors.length > initialErrorCount) return;
                this.tokens.push({
                    type: TokenType.SymbolicLiteral,
                    value,
                    raw,
                    span: createSpan(start, this.currentPosition()),
                });
                return;
            }
            if (c === '\n' || c === '\r') {
                this.errors.push(new InvalidSymbolicLiteralError(
                    'Unterminated symbolic literal',
                    createSpan(start, this.currentPosition()),
                    'UNTERMINATED_SYMBOLIC_LITERAL'
                ));
                return;
            }
            if (c === '\\') {
                raw += this.advance();
                if (this.isAtEnd()) break;
                if (this.peek() === '|') {
                    raw += this.advance();
                    value += '|';
                    continue;
                }
                const escapeStart = this.offset;
                const escaped = this.scanEscapeSequence(start);
                raw += this.input.slice(escapeStart, this.offset);
                if (escaped !== null) value += escaped;
                continue;
            }
            raw += this.advance();
            value += c;
        }

        this.errors.push(new InvalidSymbolicLiteralError(
            'Unterminated symbolic literal',
            createSpan(start, this.currentPosition()),
            'UNTERMINATED_SYMBOLIC_LITERAL'
        ));
    }

    private scanStructuralIdentity(start: Position): void {
        let value = '';

        while (!this.isAtEnd() && this.peek() !== '\\') {
            const c = this.peek();
            if (!isStructuralIdentityChar(c)) {
                value += this.advance();
                while (!this.isAtEnd() && this.peek() !== '\\') {
                    value += this.advance();
                }
                if (!this.isAtEnd()) {
                    value += this.advance();
                }
                this.errors.push(new InvalidStructuralIdentityError(`\\${value}`, createSpan(start, this.currentPosition())));
                return;
            }
            value += this.advance();
        }

        if (value.length === 0) {
            this.advance(); // consume the empty identity's closing \
            this.errors.push(new InvalidStructuralIdentityError('\\\\', createSpan(start, this.currentPosition())));
            return;
        }

        if (this.isAtEnd() || this.peek() !== '\\') {
            this.errors.push(new InvalidStructuralIdentityError(`\\${value}`, createSpan(start, this.currentPosition())));
            return;
        }

        this.advance(); // consume closing \
        this.tokens.push(createToken(TokenType.StructuralIdentity, value, createSpan(start, this.currentPosition())));
    }

    private hasStructuralIdentityTerminator(): boolean {
        const nextSlash = this.input.indexOf('\\', this.offset);
        return nextSlash >= this.offset;
    }

    private completeInvalidScalar(first: string): string {
        return this.options.target === 'header-prose' && /[\uD800-\uDBFF]/.test(first)
            && /[\uDC00-\uDFFF]/.test(this.peek()) ? first + this.advance() : first;
    }

    private scanEscapeSequence(_stringStart: Position): string | null {
        if (this.isAtEnd()) {
            return null;
        }

        const escapeStart = this.options.target === 'header-prose'
            ? createPosition(this.line, this.column - 1, this.offset - 1)
            : this.currentPosition();
        const c = this.completeInvalidScalar(this.advance());

        switch (c) {
            case '"': return '"';
            case "'": return "'";
            case '`': return '`';
            case '\\': return '\\';
            case 'n': return '\n';
            case 'r': return '\r';
            case 't': return '\t';
            case 'b': return '\b';
            case 'f': return '\f';
            case 'u':
                return this.scanUnicodeEscape(escapeStart);
            default:
                this.errors.push(new InvalidEscapeSequenceError(
                    `\\${c}`,
                    createSpan(escapeStart, this.currentPosition())
                ));
                return c;
        }
    }

    private scanUnicodeEscape(start: Position): string | null {
        // Check for \u{XXXXX} (1-6 hex digits)
        if (this.peek() === '{') {
            this.advance();
            let hex = '';
            while (!this.isAtEnd() && this.peek() !== '}') {
                if (isHexDigit(this.peek())) {
                    hex += this.advance();
                } else {
                    const invalid = this.peek();
                    if (this.options.target === 'header-prose' && this.peekNext() === '}') {
                        this.advance();
                        if (this.peek() === '}') this.advance();
                    }
                    this.errors.push(new InvalidEscapeSequenceError(
                        `\\u{${hex}${invalid}`,
                        createSpan(start, this.currentPosition())
                    ));
                    return null;
                }
            }
            if (this.isAtEnd() || this.peek() !== '}') {
                this.errors.push(new InvalidEscapeSequenceError(
                    `\\u{${hex}`,
                    createSpan(start, this.currentPosition())
                ));
                return null;
            }
            this.advance(); // consume }

            if (hex.length < 1 || hex.length > 6) {
                this.errors.push(new InvalidEscapeSequenceError(
                    `\\u{${hex}}`,
                    createSpan(start, this.currentPosition())
                ));
                return null;
            }

            const codePoint = parseInt(hex, 16);
            if (codePoint > 0x10FFFF || (codePoint >= 0xD800 && codePoint <= 0xDFFF)) {
                this.errors.push(new InvalidEscapeSequenceError(
                    `\\u{${hex}}`,
                    createSpan(start, this.currentPosition())
                ));
                return null;
            }
            return String.fromCodePoint(codePoint);
        }

        // Standard \uXXXX (4 hex digits)
        let hex = '';
        for (let i = 0; i < 4; i++) {
            if (this.isAtEnd() || !isHexDigit(this.peek())) {
                this.errors.push(new InvalidEscapeSequenceError(
                    `\\u${hex}`,
                    createSpan(start, this.currentPosition())
                ));
                return null;
            }
            hex += this.advance();
        }
        const codeUnit = parseInt(hex, 16);
        if (codeUnit >= 0xD800 && codeUnit <= 0xDBFF) {
            if (this.peek() !== '\\') {
                this.errors.push(new InvalidEscapeSequenceError(
                    `\\u${hex}`,
                    createSpan(start, this.currentPosition())
                ));
                return null;
            }
            const slashPos = this.currentPosition();
            this.advance();
            if (this.isAtEnd() || this.peek() !== 'u') {
                this.errors.push(new InvalidEscapeSequenceError(
                    `\\u${hex}`,
                    createSpan(start, slashPos)
                ));
                return null;
            }
            this.advance();
            let lowHex = '';
            for (let i = 0; i < 4; i++) {
                if (this.isAtEnd() || !isHexDigit(this.peek())) {
                    this.errors.push(new InvalidEscapeSequenceError(
                        `\\u${hex}`,
                        createSpan(start, this.currentPosition())
                    ));
                    return null;
                }
                lowHex += this.advance();
            }
            const lowCodeUnit = parseInt(lowHex, 16);
            if (lowCodeUnit < 0xDC00 || lowCodeUnit > 0xDFFF) {
                this.errors.push(new InvalidEscapeSequenceError(
                    `\\u${hex}\\u${lowHex}`,
                    createSpan(start, this.options.target === 'header-prose' ? slashPos : this.currentPosition())
                ));
                return null;
            }
            const codePoint = 0x10000 + ((codeUnit - 0xD800) << 10) + (lowCodeUnit - 0xDC00);
            return String.fromCodePoint(codePoint);
        }
        if (codeUnit >= 0xDC00 && codeUnit <= 0xDFFF) {
            this.errors.push(new InvalidEscapeSequenceError(
                `\\u${hex}`,
                createSpan(start, this.currentPosition())
            ));
            return null;
        }
        return String.fromCharCode(codeUnit);
    }

    private scanNumber(first: string, start: Position): void {
        let value = first;
        let hasError = false;
        const startsWithLeadingDot = value === '.' || value === '-.' || value === '+.';

        // Helper to scan digits with underscores (only between digits)
        // Returns false if underscore rules are violated
        const scanDigitsWithUnderscores = (allowUnderscores: boolean): boolean => {
            let lastWasUnderscore = false;
            let scannedAny = false;
            while (isDigit(this.peek()) || this.peek() === '_') {
                if (this.peek() === '_') {
                    if (!allowUnderscores) {
                        value += this.advance();
                        hasError = true;
                        continue;
                    }
                    // Check: must have a digit before (either in value or just scanned)
                    const lastChar = value[value.length - 1];
                    if (lastWasUnderscore || (lastChar !== undefined && !isDigit(lastChar))) {
                        // Consecutive underscores or underscore not after digit
                        value += this.advance(); // consume the bad underscore
                        hasError = true;
                        continue;
                    }
                    lastWasUnderscore = true;
                } else {
                    lastWasUnderscore = false;
                }
                value += this.advance();
                scannedAny = true;
            }
            // Cannot end with underscore
            if (lastWasUnderscore) {
                hasError = true;
            }
            return scannedAny || !lastWasUnderscore;
        };

        // Integer part
        scanDigitsWithUnderscores(true);

        // Check for time literal (HH:MM:SS with optional fractional seconds / zone)
        if (!hasError && !startsWithLeadingDot && first !== '+' && first !== '-' && this.peek() === ':' && !value.includes('_')) {
            this.scanTime(value, start);
            return;
        }

        // Check for date literal (YYYY-MM-DD)
        if (!hasError && !startsWithLeadingDot && this.peek() === '-' && value.length === 4 && !value.includes('_')) {
            this.scanDateOrDateTime(value, start);
            return;
        }

        if (!hasError && !startsWithLeadingDot && this.peek() === '-' && isDigit(this.peekNext()) && !value.includes('_')) {
            while (!this.isAtEnd()) {
                const ch = this.peek();
                if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',' || ch === ']' || ch === ')' || ch === '}') {
                    break;
                }
                value += this.advance();
            }
            this.errors.push(new InvalidNumberError(value, createSpan(start, this.currentPosition())));
            return;
        }

        // Fractional part - check for . followed by _ (invalid: 1._2)
        // or . followed by digit (valid: 1.2)
        if (!startsWithLeadingDot && this.peek() === '.') {
            const nextChar = this.peekNext();
            if (nextChar === '_') {
                // Invalid: 1._2
                value += this.advance(); // consume .
                value += this.advance(); // consume _
                hasError = true;
                // Continue scanning to consume the rest
                scanDigitsWithUnderscores(true);
            } else if (isDigit(nextChar)) {
                value += this.advance(); // consume .
                scanDigitsWithUnderscores(true);
            }
            // else: standalone . is not part of the number (e.g., 1.foo)
        }

        // Exponent
        if (this.peek() === 'e' || this.peek() === 'E') {
            value += this.advance();
            if (this.peek() === '+' || this.peek() === '-') {
                value += this.advance();
            }
            // After 'e', 'e+', or 'e-', next char must be digit, not underscore.
            // Once the exponent starts, underscores are allowed between digits.
            if (this.peek() === '_') {
                value += this.advance(); // consume the bad underscore
                hasError = true;
                // Continue scanning to consume the rest
                scanDigitsWithUnderscores(true);
            } else if (isDigit(this.peek())) {
                scanDigitsWithUnderscores(true);
            } else {
                // No digits after exponent - invalid
                hasError = true;
            }
        }

        if (hasError) {
            this.errors.push(new InvalidNumberError(value, createSpan(start, this.currentPosition())));
            return;
        }

        if (startsWithLeadingDot && !/\.\d/.test(value)) {
            this.errors.push(new InvalidNumberError(value, createSpan(start, this.currentPosition())));
            return;
        }

        // Validate: no leading zeros (except 0 itself, 0.xxx, or 0e...)
        const normalized = value.replace(/_/g, '');
        const normalizedBody = normalized[0] === '+' || normalized[0] === '-'
            ? normalized.slice(1)
            : normalized;
        if (
            normalizedBody.length > 1
            && normalizedBody[0] === '0'
            && normalizedBody[1] !== '.'
            && normalizedBody[1] !== 'e'
            && normalizedBody[1] !== 'E'
        ) {
            this.errors.push(new InvalidNumberError(value, createSpan(start, this.currentPosition())));
            return;
        }

        this.addToken(TokenType.Number, value, start);
    }

    private scanTime(hours: string, start: Position): void {
        let value = hours;

        while (isDigit(this.peek()) || this.peek() === ':' || this.peek() === '.') {
            value += this.advance();
        }

        if (this.peek() === 'Z') {
            value += this.advance();
        } else if (this.peek() === '+' || this.peek() === '-') {
            value += this.advance();
            while (isDigit(this.peek()) || this.peek() === ':') {
                value += this.advance();
            }
        }

        if (isValidTimeLiteral(value)) {
            this.addToken(TokenType.Time, value, start);
            return;
        }
        this.errors.push(new InvalidTimeError(value, createSpan(start, this.currentPosition())));
    }

    // A slash can begin a comment before '&', but belongs to a WTC context after it.
    private rejectDateTimeTail(start: Position, inContext: boolean): boolean {
        if (this.options.target !== 'header-prose') return false;
        const tail = this.offset;
        while (!this.isAtEnd() && !' \t\r\n,])}'.includes(this.peek())) {
            if (this.peek() === '/' && !inContext) break;
            if (this.peek() === '&') inContext = true;
            this.advance();
        }
        if (this.offset === tail) return false;
        this.errors.push(new LexerError('Invalid datetime literal', createSpan(start, this.currentPosition()), 'SYNTAX_ERROR'));
        return true;
    }

    private scanDateOrDateTime(year: string, start: Position): void {
        let value = year;

        // Consume -MM-DD
        value += this.advance(); // -
        for (let i = 0; i < 2 && isDigit(this.peek()); i++) {
            value += this.advance();
        }
        if (this.peek() === '-') {
            value += this.advance();
            for (let i = 0; i < 2 && isDigit(this.peek()); i++) {
                value += this.advance();
            }
        }

        if (this.peek() === 't' && this.rejectDateTimeTail(start, false)) return;
        // Check for T (datetime)
        if (this.peek() === 'T') {
            value += this.advance();
            // Time part
            while (isDigit(this.peek()) || this.peek() === ':' || this.peek() === '.') {
                value += this.advance();
            }
            // Timezone
            if (this.peek() === 'Z') {
                value += this.advance();
            } else if (this.peek() === '+' || this.peek() === '-') {
                value += this.advance();
                while (isDigit(this.peek()) || this.peek() === ':') {
                    value += this.advance();
                }
            }
            if (this.peek() === 'z' && this.rejectDateTimeTail(start, false)) return;
            // WTC temporal reference (& followed by reference id)
            if (this.peek() === '&') {
                value += this.advance();
                let zone = '';
                while (
                    isAlphanumeric(this.peek())
                    || this.peek() === '/'
                    || this.peek() === '_'
                    || this.peek() === '-'
                    || this.peek() === '+'
                    || this.peek() === '.'
                ) {
                    const ch = this.advance();
                    value += ch;
                    zone += ch;
                }
                if (this.rejectDateTimeTail(start, true)) return;
                if (!isValidWtcReference(zone)) {
                    this.errors.push(new InvalidDateTimeError(value, createSpan(start, this.currentPosition())));
                    return;
                }
            }
            if (isValidDateTimeLiteral(value)) {
                this.addToken(TokenType.DateTime, value, start);
            } else {
                this.errors.push(new InvalidDateTimeError(value, createSpan(start, this.currentPosition())));
            }
        } else {
            if (isValidDateLiteral(value)) {
                this.addToken(TokenType.Date, value, start);
            } else {
                this.errors.push(new InvalidDateError(value, createSpan(start, this.currentPosition())));
            }
        }
    }

    private scanHexLiteral(start: Position): void {
        let value = '#';

        while (isHexDigit(this.peek()) || this.peek() === '_') {
            value += this.advance();
        }

        if (value.length === 1) {
            this.errors.push(new UnexpectedCharacterError('#', createSpan(start, this.currentPosition())));
            return;
        }

        if (value.endsWith('_')) {
            this.errors.push(new InvalidNumberError(value, createSpan(start, this.currentPosition())));
            return;
        }

        if (!hasValidLiteralUnderscores(value)) {
            this.errors.push(new InvalidNumberError(value, createSpan(start, this.currentPosition())));
            return;
        }

        this.addToken(TokenType.HexLiteral, value, start);
    }

    private scanRadixLiteral(start: Position): void {
        let value = '%';

        while (isRadixChar(this.peek())) {
            value += this.advance();
        }

        if (value.length === 1) {
            this.errors.push(new UnexpectedCharacterError('%', createSpan(start, this.currentPosition())));
            return;
        }

        if (!isValidRadixPayload(value.slice(1))) {
            this.errors.push(new InvalidNumberError(value, createSpan(start, this.currentPosition())));
            return;
        }

        this.addToken(TokenType.RadixLiteral, value, start);
    }

    private shouldScanSansaAddressRoot(): boolean {
        const previous = this.tokens[this.tokens.length - 1];
        return previous?.type !== TokenType.Tilde && previous?.type !== TokenType.TildeArrow;
    }

    private scanSansaAddressLiteral(first: string, start: Position): void {
        let value = first;
        let angleDepth = 0;
        let bracketDepth = 0;
        let parenDepth = 0;
        let quote: '"' | null = null;
        let escaped = false;

        while (!this.isAtEnd()) {
            const ch = this.peek();

            if (quote) {
                value += this.advance();
                if (escaped) {
                    escaped = false;
                } else if (ch === '\\') {
                    escaped = true;
                } else if (ch === quote) {
                    quote = null;
                }
                continue;
            }

            if (ch === '"') {
                quote = '"';
                value += this.advance();
                continue;
            }

            if (
                angleDepth === 0
                && bracketDepth === 0
                && parenDepth === 0
                && (
                    ch === ','
                    || ch === ' '
                    || ch === '\t'
                    || ch === '\r'
                    || ch === '\n'
                    || ch === '/'
                    || ch === '}'
                    || ch === ']'
                    || ch === ')'
                )
            ) {
                break;
            }

            value += this.advance();

            if (ch === '<') {
                angleDepth++;
            } else if (ch === '>') {
                angleDepth = Math.max(0, angleDepth - 1);
            } else if (ch === '[') {
                bracketDepth++;
            } else if (ch === ']') {
                bracketDepth = Math.max(0, bracketDepth - 1);
            } else if (ch === '(') {
                parenDepth++;
            } else if (ch === ')') {
                parenDepth = Math.max(0, parenDepth - 1);
            }
        }

        this.addToken(TokenType.SansaAddressLiteral, value, start);
    }

    private scanEncodingLiteral(start: Position): void {
        let value = '&';

        if (!isEncodingStartChar(this.peek())) {
            this.addToken(TokenType.Ampersand, value, start);
            return;
        }

        while (!this.isAtEnd()) {
            const c = this.peek();
            if (isEncodingChar(c)) {
                value += this.advance();
            } else {
                break;
            }
        }

        if (value.length === 1) {
            this.errors.push(new UnexpectedCharacterError('&', createSpan(start, this.currentPosition())));
            return;
        }

        if (!isValidEncodingPayload(value.slice(1))) {
            this.errors.push(new InvalidNumberError(value, createSpan(start, this.currentPosition())));
            return;
        }

        this.addToken(TokenType.EncodingLiteral, value, start);
    }

    private scanSeparatorLiteral(start: Position): void {
        let value = '^';
        let sawPayload = false;

        while (!this.isAtEnd()) {
            const c = this.peek();

            if (c === '"' || c === "'") {
                const quote = this.advance();
                value += quote;
                sawPayload = true;

                while (!this.isAtEnd()) {
                    const inner = this.peek();
                    if (inner === '\n' || inner === '\r') {
                        this.errors.push(new UnterminatedStringError(quote, createSpan(start, this.currentPosition())));
                        return;
                    }
                    if (inner === '\\') {
                        value += this.advance();
                        if (!this.isAtEnd()) {
                            value += this.advance();
                        }
                        continue;
                    }
                    value += this.advance();
                    if (inner === quote) {
                        break;
                    }
                }

                if (!value.endsWith(quote)) {
                    this.errors.push(new UnterminatedStringError(quote, createSpan(start, this.currentPosition())));
                    return;
                }
                continue;
            }

            if (!isSeparatorRawChar(c)) {
                break;
            }

            value += this.advance();
            sawPayload = true;
        }

        if (!sawPayload) {
            this.addToken(TokenType.Caret, value, start);
            return;
        }

        if (!isValidSeparatorPayload(value.slice(1))) {
            this.errors.push(new InvalidNumberError(value, createSpan(start, this.currentPosition())));
            return;
        }

        this.addToken(TokenType.SeparatorLiteral, value, start);
    }

    private scanIdentifierOrKeyword(first: string, start: Position): void {
        let value = first;

        while (isAlphanumeric(this.peek())) {
            value += this.advance();
        }

        const keywordType = KEYWORDS.get(value);
        if (keywordType !== undefined) {
            this.addToken(keywordType, value, start);
        } else {
            this.addToken(TokenType.Identifier, value, start);
        }
    }

    private scanLineComment(start: Position): void {
        let value = '//';

        while (!this.isAtEnd() && this.peek() !== '\n'
            && !(this.options.target === 'header-prose' && this.peek() === '\r' && this.peekNext() === '\n')) {
            value += this.advance();
        }

        if (this.options.includeComments) {
            this.addCommentToken(TokenType.LineComment, value, start, this.classifyLineComment(value, start));
        }
    }

    private scanShebangComment(start: Position): void {
        let value = '#';
        value += this.advance(); // !

        while (!this.isAtEnd() && this.peek() !== '\n'
            && !(this.options.target === 'header-prose' && this.peek() === '\r' && this.peekNext() === '\n')) {
            value += this.advance();
        }

        this.sawLeadingShebang = true;
        if (this.options.includeComments) {
            this.addCommentToken(TokenType.LineComment, value, start, { channel: 'plain', form: 'line' });
        }
    }

    private scanBlockComment(start: Position): void {
        let value = '/*';

        while (!this.isAtEnd()) {
            if (this.peek() === '*' && this.peekNext() === '/') {
                value += this.advance(); // *
                value += this.advance(); // /
                if (this.options.includeComments) {
                    this.addCommentToken(TokenType.BlockComment, value, start, classifyComment(value, 'block'));
                }
                return;
            }
            value += this.advance();
        }

        // Unterminated block comment - emit error with span from start to EOF
        this.errors.push(new UnterminatedBlockCommentError(createSpan(start, this.currentPosition())));
        if (this.options.includeComments) {
            this.addCommentToken(TokenType.BlockComment, value, start, classifyComment(value, 'block'));
        }
    }

    private scanSlashChannelBlockComment(start: Position): void {
        const marker = this.advance();
        const closingMarker = slashChannelClosingMarker(marker);
        let value = `/${marker}`;

        while (!this.isAtEnd()) {
            if (this.peek() === closingMarker && this.peekNext() === '/') {
                value += this.advance(); // closing marker
                value += this.advance(); // /
                if (this.options.includeComments) {
                    this.addCommentToken(TokenType.BlockComment, value, start, classifyComment(value, 'block'));
                }
                return;
            }
            value += this.advance();
        }

        this.errors.push(new UnterminatedBlockCommentError(createSpan(start, this.currentPosition())));
        if (this.options.includeComments) {
            this.addCommentToken(TokenType.BlockComment, value, start, classifyComment(value, 'block'));
        }
    }

    private addCommentToken(type: TokenType.LineComment | TokenType.BlockComment, value: string, start: Position, comment: CommentMetadata): void {
        const end = this.currentPosition();
        this.tokens.push(createToken(type, value, createSpan(start, end), comment));
    }

    private isLeadingShebangStart(start: Position): boolean {
        return start.line === 1 && (
            (start.offset === 0 && start.column === 1)
            || (this.sawLeadingBom && start.offset === 1 && start.column === 2)
        );
    }

    private isHostDirectiveSlot(start: Position): boolean {
        if (this.options.target === 'header-prose' && this.sawLeadingBom && start.offset === 1) return true;
        if (start.column !== 1) {
            return false;
        }
        if (start.line === 1) {
            return true;
        }
        return start.line === 2 && this.sawLeadingShebang;
    }

    private classifyLineComment(value: string, start: Position): CommentMetadata {
        if (value.startsWith('//!') && !this.isHostDirectiveSlot(start)) {
            return { channel: 'plain', form: 'line' };
        }
        return classifyComment(value, 'line');
    }
}

function classifyComment(value: string, form: CommentForm): CommentMetadata {
    const marker = getStructuredMarker(value, form);
    if (marker === null) {
        return { channel: 'plain', form };
    }

    if (marker === '#') {
        return { channel: 'doc', form };
    }
    if (marker === '@') {
        return { channel: 'annotation', form };
    }
    if (marker === '?') {
        return { channel: 'hint', form };
    }
    if (marker === '!') {
        return { channel: 'host', form };
    }

    if (marker === '{') return { channel: 'structure', form };
    if (marker === '[') return { channel: 'profile', form };
    if (marker === '(') return { channel: 'instructions', form };

    return { channel: 'plain', form };
}

function getStructuredMarker(value: string, form: CommentForm): string | null {
    if (form === 'line') {
        if (!value.startsWith('//') || value.length < 3) {
            return null;
        }
        return value[2] ?? null;
    }

    if (value.length < 3 || value[0] !== '/') {
        return null;
    }
    if (value[1] === '*') {
        // All C-style block comments are plain in r6.
        return null;
    }
    if (!isSlashChannelMarker(value[1] ?? '')) {
        return null;
    }
    return value[1] ?? null;
}

function isValidDateLiteral(value: string): boolean {
    const yearOnly = /^(\d{4})-$/.exec(value);
    if (yearOnly) {
        const year = Number.parseInt(yearOnly[1]!, 10);
        return year >= 1 && year <= 9999;
    }
    const yearMonth = /^(\d{4})-(\d{2})$/.exec(value);
    if (yearMonth) {
        const year = Number.parseInt(yearMonth[1]!, 10);
        const month = Number.parseInt(yearMonth[2]!, 10);
        return year >= 1 && year <= 9999 && month >= 1 && month <= 12;
    }
    return isValidFullDateLiteral(value);
}

function isValidFullDateLiteral(value: string): boolean {
    if (value.length !== 10
        || value[4] !== '-'
        || value[7] !== '-'
        || !/^\d{4}$/.test(value.slice(0, 4))
        || !/^\d{2}$/.test(value.slice(5, 7))
        || !/^\d{2}$/.test(value.slice(8, 10))) {
        return false;
    }
    const year = Number.parseInt(value.slice(0, 4), 10);
    const month = Number.parseInt(value.slice(5, 7), 10);
    const day = Number.parseInt(value.slice(8, 10), 10);
    return year >= 1 && year <= 9999 && isValidDateParts(year, month, day);
}

function isValidTimeLiteral(value: string): boolean {
    return matchesTimeCore(value, true) || matchesZonedTime(value);
}

function isValidDateTimeLiteral(value: string): boolean {
    const tIndex = value.indexOf('T');
    if (tIndex === -1) return false;
    const date = value.slice(0, tIndex);
    const rest = value.slice(tIndex + 1);
    if (!isValidDateLiteral(date)) return false;
    if (matchesDateTimeTime(rest) || matchesDateTimeZonedTime(rest)) return true;
    const ampIndex = rest.indexOf('&');
    if (ampIndex === -1) return false;
    const base = rest.slice(0, ampIndex);
    const zone = rest.slice(ampIndex + 1);
    return zone.length > 0 && isValidWtcReference(zone) && (matchesDateTimeTime(base) || matchesDateTimeZonedTime(base));
}

function matchesTimeCore(value: string, allowHourPrecisionMarker: boolean): boolean {
    if (value.length === 3) {
        return allowHourPrecisionMarker
            && value[2] === ':'
            && /^\d{2}$/.test(value.slice(0, 2))
            && isValidHour(Number.parseInt(value.slice(0, 2), 10));
    }
    if (value.length === 5) {
        return value[2] === ':'
            && /^\d{2}$/.test(value.slice(0, 2))
            && /^\d{2}$/.test(value.slice(3, 5))
            && isValidHour(Number.parseInt(value.slice(0, 2), 10))
            && isValidMinuteOrSecond(Number.parseInt(value.slice(3, 5), 10));
    }
    return matchesHms(value);
}

function matchesDateTimeCore(value: string): boolean {
    if (value.length === 2) {
        return /^\d{2}$/.test(value) && isValidHour(Number.parseInt(value, 10));
    }
    return matchesTimeCore(value, false);
}

function matchesDateTimeTime(value: string): boolean {
    return matchesDateTimeCore(value) || matchesTimeCore(value, true);
}

function matchesHms(value: string): boolean {
    const match = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(value);
    if (match === null) return false;
    return isValidHour(Number.parseInt(match[1]!, 10))
        && isValidMinute(Number.parseInt(match[2]!, 10))
        && isValidSecond(Number.parseInt(match[3]!, 10));
}

function matchesZonedTime(value: string): boolean {
    if (matchesTimeCore(value, true)) return true;
    if (value.endsWith('Z')) {
        return matchesTimeCore(value.slice(0, -1), true);
    }
    const plusIndex = value.lastIndexOf('+');
    const minusIndex = value.lastIndexOf('-');
    const splitIndex = Math.max(plusIndex, minusIndex);
    if (splitIndex === -1) return false;
    const base = value.slice(0, splitIndex);
    const offset = value.slice(splitIndex + 1);
    return matchesTimeCore(base, true) && matchesOffset(offset);
}

function matchesDateTimeZonedTime(value: string): boolean {
    if (value.endsWith('Z')) {
        return matchesDateTimeTime(value.slice(0, -1));
    }
    const plusIndex = value.lastIndexOf('+');
    const minusIndex = value.lastIndexOf('-');
    const splitIndex = Math.max(plusIndex, minusIndex);
    if (splitIndex === -1) return false;
    const base = value.slice(0, splitIndex);
    const offset = value.slice(splitIndex + 1);
    return matchesDateTimeTime(base) && matchesOffset(offset);
}

function matchesOffset(value: string): boolean {
    return value.length === 5
        && value[2] === ':'
        && /^\d{2}$/.test(value.slice(0, 2))
        && /^\d{2}$/.test(value.slice(3, 5))
        && isValidHour(Number.parseInt(value.slice(0, 2), 10))
        && isValidMinute(Number.parseInt(value.slice(3, 5), 10));
}

function isValidDateParts(year: number, month: number, day: number): boolean {
    if (month < 1 || month > 12 || day < 1) {
        return false;
    }
    const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return day <= daysInMonth[month - 1]!;
}

function isLeapYear(year: number): boolean {
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function isValidHour(value: number): boolean {
    return value >= 0 && value <= 23;
}

function isValidMinuteOrSecond(value: number): boolean {
    return value >= 0 && value <= 59;
}

function isValidMinute(value: number): boolean {
    return isValidMinuteOrSecond(value);
}

function isValidSecond(value: number): boolean {
    return value >= 0 && value <= 60;
}

function isValidWtcReference(reference: string): boolean {
    if (reference.length === 0) return false;
    if (reference.toLowerCase() === 'local' && reference !== 'local') return false;
    if (reference.startsWith('/')) return false;
    if (reference.endsWith('/')) return false;
    if (reference.includes('//')) return false;
    if (reference.includes('/*')) return false;
    if (reference.includes('/[')) return false;
    return true;
}

function isValidSeparatorPayload(payload: string): boolean {
    if (payload.length === 0) return false;

    let index = 0;
    while (index < payload.length) {
        const c = payload[index]!;
        if (c === '"' || c === "'") {
            const quote = c;
            index += 1;
            while (index < payload.length) {
                const inner = payload[index]!;
                if (inner === '\n') {
                    return false;
                }
                if (inner === '\\') {
                    index += 2;
                    continue;
                }
                index += 1;
                if (inner === quote) {
                    break;
                }
            }
            if (index > payload.length || payload[index - 1] !== quote) {
                return false;
            }
            continue;
        }
        if (!isSeparatorRawChar(c)) {
            return false;
        }
        index += 1;
    }

    return true;
}

function isValidRadixDigit(c: string): boolean {
    return isLetter(c) || isDigit(c) || c === '&' || c === '!';
}

function isValidRadixPayload(payload: string): boolean {
    if (payload.length === 0) return false;

    let index = 0;
    if (payload[index] === '+' || payload[index] === '-') {
        index += 1;
    }
    if (index >= payload.length) return false;

    let sawDigit = false;
    let sawDecimal = false;
    let prevWasDigit = false;
    let prevWasUnderscore = false;

    for (; index < payload.length; index += 1) {
        const c = payload[index]!;
        if (isValidRadixDigit(c)) {
            sawDigit = true;
            prevWasDigit = true;
            prevWasUnderscore = false;
            continue;
        }
        if (c === '_') {
            if (!prevWasDigit || index + 1 >= payload.length || !isValidRadixDigit(payload[index + 1]!)) {
                return false;
            }
            prevWasDigit = false;
            prevWasUnderscore = true;
            continue;
        }
        if (c === '.') {
            if (sawDecimal || index + 1 >= payload.length || !isValidRadixDigit(payload[index + 1]!)) {
                return false;
            }
            sawDecimal = true;
            prevWasDigit = false;
            prevWasUnderscore = false;
            continue;
        }
        return false;
    }

    return sawDigit && !prevWasUnderscore && prevWasDigit;
}

function isValidEncodingPayload(payload: string): boolean {
    if (payload.length === 0) return false;
    if (!/^[A-Za-z0-9_-]+={0,2}$/.test(payload)) return false;
    const firstPadding = payload.indexOf('=');
    if (firstPadding === -1) return true;
    return payload.slice(firstPadding).split('').every((c) => c === '=');
}

function hasValidLiteralUnderscores(raw: string): boolean {
    const body = raw.slice(1);
    return body.length > 0 && !body.startsWith('_') && !body.endsWith('_') && !body.includes('__');
}

/**
 * Tokenize an AEON document
 */
export function tokenize(input: string, options?: LexerOptions): LexResult {
    const lexer = new Lexer(input, options);
    return lexer.tokenize();
}
