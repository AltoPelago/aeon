import { describe, it } from 'node:test';
import assert from 'node:assert';
import { tokenize, TokenType } from './index.js';

describe('Lexer', () => {
    describe('basic tokens', () => {
        it('should tokenize empty input', () => {
            const result = tokenize('');
            assert.strictEqual(result.tokens.length, 1);
            assert.strictEqual(result.tokens[0]!.type, TokenType.EOF);
            assert.strictEqual(result.errors.length, 0);
        });

        it('should tokenize structural tokens', () => {
            const result = tokenize('{}[]()');
            const types = result.tokens.map(t => t.type);
            assert.deepStrictEqual(types, [
                TokenType.LeftBrace,
                TokenType.RightBrace,
                TokenType.LeftBracket,
                TokenType.RightBracket,
                TokenType.LeftParen,
                TokenType.RightParen,
                TokenType.EOF,
            ]);
        });

        it('should tokenize operators', () => {
            const result = tokenize('= : , . @ ~ ~>');
            const types = result.tokens.map(t => t.type);
            assert.deepStrictEqual(types, [
                TokenType.Equals,
                TokenType.Colon,
                TokenType.Comma,
                TokenType.Dot,
                TokenType.At,
                TokenType.Tilde,
                TokenType.TildeArrow,
                TokenType.EOF,
            ]);
        });

        it('should tokenize printable symbols not reserved as core tokens', () => {
            const result = tokenize('/ +');
            const tokens = result.tokens.filter(t => t.type !== TokenType.EOF);
            assert.deepStrictEqual(tokens.map(t => t.type), [
                TokenType.Symbol,
                TokenType.Symbol,
            ]);
            assert.deepStrictEqual(tokens.map(t => t.value), ['/', '+']);
        });

        it('should tokenize structural identities', () => {
            const result = tokenize('\\A1\\ \\item-42\\ \\item_42\\');
            const tokens = result.tokens.filter(t => t.type !== TokenType.EOF);
            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(tokens.map(t => t.type), [
                TokenType.StructuralIdentity,
                TokenType.StructuralIdentity,
                TokenType.StructuralIdentity,
            ]);
            assert.deepStrictEqual(tokens.map(t => t.value), ['A1', 'item-42', 'item_42']);
        });

        it('should reject malformed structural identities', () => {
            const result = tokenize('\\bad.dot\\');
            assert.strictEqual(result.tokens.filter(t => t.type !== TokenType.EOF).length, 0);
            assert.strictEqual(result.errors[0]?.code, 'INVALID_STRUCTURAL_IDENTITY');
        });

        it('should reject empty structural identities', () => {
            const result = tokenize('\\\\');
            assert.strictEqual(result.tokens.filter(t => t.type !== TokenType.EOF).length, 0);
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]?.code, 'INVALID_STRUCTURAL_IDENTITY');
        });
    });

    describe('identifiers and keywords', () => {
        it('should tokenize identifiers', () => {
            const result = tokenize('foo bar_baz test123');
            const tokens = result.tokens.filter(t => t.type === TokenType.Identifier);
            assert.strictEqual(tokens.length, 3);
            assert.strictEqual(tokens[0]!.value, 'foo');
            assert.strictEqual(tokens[1]!.value, 'bar_baz');
            assert.strictEqual(tokens[2]!.value, 'test123');
        });

        it('should tokenize boolean keywords', () => {
            const result = tokenize('true false');
            assert.strictEqual(result.tokens[0]!.type, TokenType.True);
            assert.strictEqual(result.tokens[1]!.type, TokenType.False);
        });

        it('should tokenize toggle keywords', () => {
            const result = tokenize('yes no on off');
            const types = result.tokens.slice(0, 4).map(t => t.type);
            assert.deepStrictEqual(types, [
                TokenType.Yes,
                TokenType.No,
                TokenType.On,
                TokenType.Off,
            ]);
        });
    });

    describe('string literals', () => {
        it('should tokenize double-quoted strings', () => {
            const result = tokenize('"hello world"');
            assert.strictEqual(result.tokens[0]!.type, TokenType.String);
            assert.strictEqual(result.tokens[0]!.value, 'hello world');
        });

        it('should tokenize single-quoted strings', () => {
            const result = tokenize("'hello'");
            assert.strictEqual(result.tokens[0]!.type, TokenType.String);
            assert.strictEqual(result.tokens[0]!.value, 'hello');
        });

        it('should tokenize backtick strings with newlines', () => {
            const result = tokenize('`line1\nline2`');
            assert.strictEqual(result.tokens[0]!.type, TokenType.String);
            assert.strictEqual(result.tokens[0]!.value, 'line1\nline2');
        });

        it('ends the unterminated literal span before CR, LF or CRLF', () => {
            for (const quote of ['"', "'", '|']) {
                for (const end of ['\n', '\r', '\r\n', '']) {
                    const prefix = 'v = ' + quote + 'café';
                    const result = tokenize(prefix + end, { target: 'header-prose' });
                    const error = result.errors[0]!;
                    assert.strictEqual(error.code, quote === '|' ? 'UNTERMINATED_SYMBOLIC_LITERAL' : 'UNTERMINATED_STRING');
                    assert.strictEqual(error.span.start.offset, 4);
                    assert.strictEqual(error.span.end.offset, prefix.length);
                    assert.strictEqual(error.span.end.line, 1);
                }
            }
        });

        it('rejects raw LF, CR, and CRLF in non-backtick quoted strings', () => {
            for (const quote of ['"', "'"]) {
                for (const newline of ['\n', '\r', '\r\n']) {
                    const result = tokenize(`${quote}a${newline}b${quote}`);
                    assert.ok(result.errors.some(error => error.code === 'UNTERMINATED_STRING'));
                    assert.ok(!result.tokens.some(token => token.type === TokenType.String));
                }
            }
            const escaped = tokenize('"a\\rb"');
            assert.equal(escaped.errors.length, 0);
            assert.equal(escaped.tokens[0]!.value, 'a\rb');
        });

        it('should handle escapes inside backtick strings', () => {
            const result = tokenize('`\\``');
            assert.strictEqual(result.tokens[0]!.type, TokenType.String);
            assert.strictEqual(result.tokens[0]!.value, '`');
        });

        it('should handle escape sequences', () => {
            const result = tokenize('"hello\\nworld\\t!"');
            assert.strictEqual(result.tokens[0]!.value, 'hello\nworld\t!');
        });

        it('should handle unicode escapes', () => {
            const result = tokenize('"\\u0041"');
            assert.strictEqual(result.tokens[0]!.value, 'A');
        });

        it('should handle extended unicode escapes', () => {
            const result = tokenize('"\\u{1F600}"');
            assert.strictEqual(result.tokens[0]!.value, '😀');
        });

        it('should handle surrogate-pair unicode escapes', () => {
            const result = tokenize('"\\uD83D\\uDE00"');
            assert.strictEqual(result.tokens[0]!.value, '😀');
        });

        it('should reject unpaired surrogate unicode escapes', () => {
            const result = tokenize(String.raw`"\uD800"`);
            const nonEofTokens = result.tokens.filter(token => token.type !== TokenType.EOF);
            assert.strictEqual(nonEofTokens.length, 0);
            assert.strictEqual(result.errors[0]?.code, 'INVALID_ESCAPE');
        });

        it('should reject surrogate code points in braced unicode escapes', () => {
            for (const source of [
                String.raw`"\u{D800}"`,
                String.raw`"\u{DFFF}"`,
                String.raw`"\u{D800}\uDC00"`,
            ]) {
                const result = tokenize(source);
                const nonEofTokens = result.tokens.filter(token => token.type !== TokenType.EOF);
                assert.strictEqual(nonEofTokens.length, 0);
                assert.strictEqual(result.errors[0]?.code, 'INVALID_ESCAPE');
            }
        });
    });

    describe('numeric literals', () => {
        it('should tokenize integers', () => {
            const result = tokenize('42 0 123');
            const tokens = result.tokens.filter(t => t.type === TokenType.Number);
            assert.strictEqual(tokens.length, 3);
            assert.strictEqual(tokens[0]!.value, '42');
            assert.strictEqual(tokens[1]!.value, '0');
            assert.strictEqual(tokens[2]!.value, '123');
        });

        it('should tokenize decimals', () => {
            const result = tokenize('3.14 0.5 .5');
            const tokens = result.tokens.filter(t => t.type === TokenType.Number);
            assert.strictEqual(tokens[0]!.value, '3.14');
            assert.strictEqual(tokens[1]!.value, '0.5');
            assert.strictEqual(tokens[2]!.value, '.5');
        });

        it('should tokenize exponents', () => {
            const result = tokenize('1e10 3.14e-2');
            const tokens = result.tokens.filter(t => t.type === TokenType.Number);
            assert.strictEqual(tokens[0]!.value, '1e10');
            assert.strictEqual(tokens[1]!.value, '3.14e-2');
        });

        it('should tokenize zero-mantissa exponents', () => {
            const result = tokenize('0e0 +0e2 -0e-2');
            const tokens = result.tokens.filter(t => t.type === TokenType.Number);
            assert.strictEqual(tokens[0]!.value, '0e0');
            assert.strictEqual(tokens[1]!.value, '+0e2');
            assert.strictEqual(tokens[2]!.value, '-0e-2');
        });

        it('should allow underscore separators', () => {
            const result = tokenize('1_000_000');
            assert.strictEqual(result.tokens[0]!.value, '1_000_000');
        });

        it('should tokenize negative numbers', () => {
            const result = tokenize('-42 -3.14 -.5 +.5');
            const tokens = result.tokens.filter(t => t.type === TokenType.Number);
            assert.strictEqual(tokens[0]!.value, '-42');
            assert.strictEqual(tokens[1]!.value, '-3.14');
            assert.strictEqual(tokens[2]!.value, '-.5');
            assert.strictEqual(tokens[3]!.value, '+.5');
        });
    });

    describe('special literals', () => {
        it('should tokenize hex literals', () => {
            const result = tokenize('#FF00AA');
            assert.strictEqual(result.tokens[0]!.type, TokenType.HexLiteral);
            assert.strictEqual(result.tokens[0]!.value, '#FF00AA');
        });

        it('should reject hex literals with double underscore', () => {
            const result = tokenize('#F__f');
            assert.strictEqual(result.errors.length, 1);
        });

        it('should tokenize radix literals', () => {
            const result = tokenize('%1011');
            assert.strictEqual(result.tokens[0]!.type, TokenType.RadixLiteral);
            assert.strictEqual(result.tokens[0]!.value, '%1011');
        });

        it('should tokenize radix literals with sign, decimal, underscores, and extended digits', () => {
            const result = tokenize('%+9&.!');
            assert.strictEqual(result.tokens[0]!.type, TokenType.RadixLiteral);
            assert.strictEqual(result.tokens[0]!.value, '%+9&.!');
        });

        it('should tokenize leading-dot radix literals', () => {
            for (const source of ['%.1', '%+.1', '%-.3']) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 0, source);
                assert.strictEqual(result.tokens[0]!.type, TokenType.RadixLiteral, source);
                assert.strictEqual(result.tokens[0]!.value, source, source);
            }
        });

        it('should terminate radix literals at non-radix boundary characters', () => {
            for (const source of ['%1/2', '%1=2']) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 0, source);
                assert.strictEqual(result.tokens[0]!.type, TokenType.RadixLiteral, source);
                assert.strictEqual(result.tokens[0]!.value, '%1', source);
            }
        });

        it('should reject invalid radix underscore and decimal placement', () => {
            for (const source of ['%1_', '%1__1', '%1.']) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 1, source);
            }
        });

        it('should treat invalid radix starts as ordinary tokens', () => {
            for (const source of ['%_1']) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 0, source);
                assert.strictEqual(result.tokens[0]!.type, TokenType.Percent, source);
            }
        });

        it('should tokenize encoding literals', () => {
            const result = tokenize('&QmFzZTY0IQ==');
            assert.strictEqual(result.tokens[0]!.type, TokenType.EncodingLiteral);
            assert.strictEqual(result.tokens[0]!.value, '&QmFzZTY0IQ==');
        });

        it('should tokenize padded base64url encoding literals', () => {
            const result = tokenize('&abc-_==');
            assert.strictEqual(result.tokens[0]!.type, TokenType.EncodingLiteral);
            assert.strictEqual(result.tokens[0]!.value, '&abc-_==');
        });

        it('should reject standard base64 alphabet characters in encoding literals', () => {
            const result = tokenize('&abc+/==');
            assert.strictEqual(result.errors.length, 1);
        });

        it('should reject dotted encoding literals', () => {
            const result = tokenize('&QmF.zZTY0IQ==');
            assert.strictEqual(result.errors.length, 1);
        });

        it('should terminate encoding literals at non-encoding boundary characters', () => {
            const result = tokenize('&abc,');
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.tokens[0]!.type, TokenType.EncodingLiteral);
            assert.strictEqual(result.tokens[0]!.value, '&abc');
        });

        it('should reject invalid encoding start and padding placement', () => {
            const badPadding = tokenize('&abc=a=');
            assert.strictEqual(badPadding.errors.length, 1);

            const badStart = tokenize('&=abc');
            assert.strictEqual(badStart.errors.length, 0);
            assert.strictEqual(badStart.tokens[0]!.type, TokenType.Ampersand);
        });

        it('should tokenize standalone $ as a SANSA address literal', () => {
            const result = tokenize('$');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SansaAddressLiteral);
            assert.strictEqual(result.tokens[0]!.value, '$');
        });

        it('should tokenize standalone ? as a SANSA address literal', () => {
            const result = tokenize('?');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SansaAddressLiteral);
            assert.strictEqual(result.tokens[0]!.value, '?');
        });

        it('should tokenize $-prefixed text as a SANSA address literal', () => {
            const result = tokenize('$abc');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SansaAddressLiteral);
            assert.strictEqual(result.tokens[0]!.value, '$abc');
        });

        it('should tokenize root-qualified paths through Dollar and Dot', () => {
            const result = tokenize('~$.a.b');
            assert.strictEqual(result.tokens[0]!.type, TokenType.Tilde);
            assert.strictEqual(result.tokens[1]!.type, TokenType.Dollar);
            assert.strictEqual(result.tokens[2]!.type, TokenType.Dot);
            assert.strictEqual(result.tokens[3]!.type, TokenType.Identifier);
            assert.strictEqual(result.tokens[3]!.value, 'a');
        });

        it('should tokenize rich SANSA address selectors as one literal', () => {
            const result = tokenize('$.items.*#text%stringLiteral.("item?*")');
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.tokens[0]!.type, TokenType.SansaAddressLiteral);
            assert.strictEqual(result.tokens[0]!.value, '$.items.*#text%stringLiteral.("item?*")');

            const escaped = tokenize('$.items.("item\\\\*")');
            assert.strictEqual(escaped.errors.length, 0);
            assert.strictEqual(escaped.tokens[0]!.type, TokenType.SansaAddressLiteral);
            assert.strictEqual(escaped.tokens[0]!.value, '$.items.("item\\\\*")');
        });

        it('should tokenize SANSA parent and position range selectors as one literal', () => {
            const parent = tokenize('$.items[1].^.sku');
            assert.strictEqual(parent.errors.length, 0);
            assert.strictEqual(parent.tokens[0]!.type, TokenType.SansaAddressLiteral);
            assert.strictEqual(parent.tokens[0]!.value, '$.items[1].^.sku');

            const range = tokenize('$.items[0..1]');
            assert.strictEqual(range.errors.length, 0);
            assert.strictEqual(range.tokens[0]!.type, TokenType.SansaAddressLiteral);
            assert.strictEqual(range.tokens[0]!.value, '$.items[0..1]');
        });

        it('should terminate SANSA address literals at comma and whitespace outside nested payloads', () => {
            const comma = tokenize('$.inventory:csv[","], next');
            assert.strictEqual(comma.tokens[0]!.type, TokenType.SansaAddressLiteral);
            assert.strictEqual(comma.tokens[0]!.value, '$.inventory:csv[","]');
            assert.strictEqual(comma.tokens[1]!.type, TokenType.Comma);

            const space = tokenize('?.name next');
            assert.strictEqual(space.tokens[0]!.type, TokenType.SansaAddressLiteral);
            assert.strictEqual(space.tokens[0]!.value, '?.name');
            assert.strictEqual(space.tokens[1]!.type, TokenType.Identifier);
        });

        it('should terminate SANSA address literals before comments and container boundaries', () => {
            const lineComment = tokenize('$.name// hello', { includeComments: true });
            assert.strictEqual(lineComment.errors.length, 0);
            assert.strictEqual(lineComment.tokens[0]!.type, TokenType.SansaAddressLiteral);
            assert.strictEqual(lineComment.tokens[0]!.value, '$.name');
            assert.strictEqual(lineComment.tokens[1]!.type, TokenType.LineComment);

            const blockComment = tokenize('$.name/* hello */', { includeComments: true });
            assert.strictEqual(blockComment.errors.length, 0);
            assert.strictEqual(blockComment.tokens[0]!.type, TokenType.SansaAddressLiteral);
            assert.strictEqual(blockComment.tokens[0]!.value, '$.name');
            assert.strictEqual(blockComment.tokens[1]!.type, TokenType.BlockComment);

            const list = tokenize('[$.name]');
            assert.strictEqual(list.tokens[1]!.type, TokenType.SansaAddressLiteral);
            assert.strictEqual(list.tokens[1]!.value, '$.name');
            assert.strictEqual(list.tokens[2]!.type, TokenType.RightBracket);

            const tuple = tokenize('($.name)');
            assert.strictEqual(tuple.tokens[1]!.type, TokenType.SansaAddressLiteral);
            assert.strictEqual(tuple.tokens[1]!.value, '$.name');
            assert.strictEqual(tuple.tokens[2]!.type, TokenType.RightParen);
        });

        it('should tokenize separator literals', () => {
            const result = tokenize('^300x250');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, '^300x250');
        });

        it('should tokenize bare caret as Caret when separator payload is split away', () => {
            const result = tokenize('^\n0.0');
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.tokens[0]!.type, TokenType.Caret);
            assert.strictEqual(result.tokens[0]!.value, '^');
        });

        it('should terminate separator literal on structural comma', () => {
            const result = tokenize('^one,two');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, '^one');
            assert.strictEqual(result.tokens[1]!.type, TokenType.Comma);
            assert.strictEqual(result.tokens[2]!.type, TokenType.Identifier);
            assert.strictEqual(result.tokens[2]!.value, 'two');
        });

        it('should keep semicolon inside raw separator payload', () => {
            const result = tokenize('^one;two');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, '^one;two');
            assert.strictEqual(result.tokens[1]!.type, TokenType.EOF);
        });

        it('should keep semicolon inside quoted separator payload', () => {
            const result = tokenize("^'one;two'");
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, "^'one;two'");
            assert.strictEqual(result.tokens[1]!.type, TokenType.EOF);
        });
    });

    describe('date/time literals', () => {
        it('should tokenize date literals', () => {
            const result = tokenize('2025-01-01');
            assert.strictEqual(result.tokens[0]!.type, TokenType.Date);
            assert.strictEqual(result.tokens[0]!.value, '2025-01-01');
        });

        it('should tokenize reduced-granularity date literals', () => {
            for (const source of ['2024-', '2024-02', '2024-02-29']) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 0, source);
                assert.strictEqual(result.tokens[0]!.type, TokenType.Date, source);
                assert.strictEqual(result.tokens[0]!.value, source, source);
            }
        });

        it('should tokenize datetime literals', () => {
            const result = tokenize('2025-01-01T10:00:00Z');
            assert.strictEqual(result.tokens[0]!.type, TokenType.DateTime);
            assert.strictEqual(result.tokens[0]!.value, '2025-01-01T10:00:00Z');
        });

        it('should tokenize reduced-date datetime and wtc literals', () => {
            for (const source of [
                '2024-T10:10:00',
                '2024-12T10:10:00Z',
                '2024-T10:10:00&Europe',
                '2024-12T10:&Europe',
            ]) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 0, source);
                assert.strictEqual(result.tokens[0]!.type, TokenType.DateTime, source);
                assert.strictEqual(result.tokens[0]!.value, source, source);
            }
        });

        it('should tokenize time literals', () => {
            const result = tokenize('09:30:00');
            assert.strictEqual(result.tokens[0]!.type, TokenType.Time);
            assert.strictEqual(result.tokens[0]!.value, '09:30:00');
        });

        it('should preserve arbitrary fractional-second digits and trailing zeroes', () => {
            for (const source of [
                '23:59:59.34',
                '23:59:59.340000',
                '2027-01-31T23:59:59.340000000Z',
                '2027-01-31T23:59:59.34+11:00',
                '2027-01-31T23:59:59.340000&local',
            ]) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 0, source);
                assert.strictEqual(result.tokens[0]!.value, source, source);
            }
        });

        it('should accept structural second 60 in UTC, offset, and WTC projections', () => {
            for (const source of [
                '23:59:60',
                '23:59:60.5',
                '2016-12-31T23:59:60Z',
                '2016-12-31T18:59:60-05:00',
                '2017-01-01T12:59:60+13:00',
                '2017-01-01T10:59:60+11:00&Australia/Melbourne',
            ]) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 0, source);
                assert.strictEqual(result.tokens[0]!.value, source, source);
            }
        });

        it('should tokenize time literals with timezone offsets', () => {
            const result = tokenize('09:30:00+02:40');
            assert.strictEqual(result.tokens[0]!.type, TokenType.Time);
            assert.strictEqual(result.tokens[0]!.value, '09:30:00+02:40');
        });

        it('should tokenize reduced-precision zoned time literals', () => {
            for (const source of ['09:30Z', '09:+02:00', '09:30+02:00']) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 0, source);
                assert.strictEqual(result.tokens[0]!.type, TokenType.Time, source);
                assert.strictEqual(result.tokens[0]!.value, source, source);
            }
        });

        it('should tokenize reduced-precision zoned datetime literals', () => {
            for (const source of [
                '2025-01-01T09Z',
                '2025-01-01T09+02:00',
                '2025-01-01T09:30Z',
                '2025-01-01T09:30+02:00',
                '2025-01-01T09:+02:00',
            ]) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 0, source);
                assert.strictEqual(result.tokens[0]!.type, TokenType.DateTime, source);
                assert.strictEqual(result.tokens[0]!.value, source, source);
            }
        });

        it('should tokenize reduced-precision wtc datetime literals', () => {
            for (const source of [
                '2025-01-01T09&Europe/Belgium/Brussels',
                '2025-01-01T09Z&Europe/Belgium/Brussels',
                '2025-01-01T09+02:00&Europe/Belgium/Brussels',
                '2025-01-01T09:30&Europe/Belgium/Brussels',
                '2025-01-01T09:30Z&Europe/Belgium/Brussels',
                '2025-01-01T09:30+02:00&Europe/Belgium/Brussels',
                '2025-01-01T09:+02:00&Europe/Belgium/Brussels',
                '2025-01-01T09:30Z&local',
                '2025-01-01T09:30Z&America/Port-au-Prince',
                '2025-01-01T09:30Z&GB-Eire',
                '2025-01-01T09:30Z&Etc/GMT-1',
                '2025-01-01T09:30Z&Etc/GMT+1',
            ]) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 0, source);
                assert.strictEqual(result.tokens[0]!.type, TokenType.DateTime, source);
                assert.strictEqual(result.tokens[0]!.value, source, source);
            }
        });

        it('should accept valid leap-day and bounded temporal literals', () => {
            for (const source of ['09:', '09:30', '23:59:59', '23:59:60', '0001-01-01', '9999-12-31', '2024-02-29', '2024-02-29T09:30:00']) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 0, source);
                assert.notStrictEqual(result.tokens[0]!.type, TokenType.EOF, source);
            }
        });

        it('bounds hour-only datetimes with every suffix', () => {
            for (const date of ['2024-', '2024-02', '2024-02-29']) {
                for (const suffix of ['', 'Z', '+01:00', '&A']) {
                    for (const hour of ['00', '23', '24', '99']) {
                        const source = `${date}T${hour}${suffix}`;
                        const result = tokenize(source);
                        assert.equal(result.errors.length, Number(Number(hour) > 23), source);
                    }
                }
            }
        });

        it('should reject temporal literals with invalid ranges', () => {
            for (const source of [
                '24:00',
                '99:99',
                '23:59:61',
                '23:59:59.',
                '23:59:59..1',
                '09:+24:99',
                '2025-01-01T09:+24:99',
                '2025-13-40',
                '2025-02-29',
                '0000-01-01',
                '0000-',
                '2025-00',
                '2025-13',
                '2025-1',
                '2025-13-40T99:99:99',
                '2025-02-29T09:30:00',
                '2025-01-01T09:30Z&/',
                '2025-01-01T09:30Z&Europe//Brussels',
                '2025-01-01T09:30Z&Europe/Belgium/',
            ]) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 1, source);
                assert.strictEqual(result.tokens[0]!.type, TokenType.EOF, source);
            }
        });

        it('should report temporal-specific codes for invalid temporal literals', () => {
            const cases: Array<[string, string]> = [
                ['2025-13-40', 'INVALID_DATE'],
                ['2025-02-29', 'INVALID_DATE'],
                ['24:00', 'INVALID_TIME'],
                ['2025-13-40T99:99:99', 'INVALID_DATETIME'],
                ['0000-T10:10', 'INVALID_DATETIME'],
                ['2024-00T10:10', 'INVALID_DATETIME'],
                ['2024-13T10:10', 'INVALID_DATETIME'],
                ['2024-2T10:10', 'INVALID_DATETIME'],
                ['2025-01-01T09:30Z&/', 'INVALID_DATETIME'],
            ];
            for (const [source, expectedCode] of cases) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 1, source);
                assert.strictEqual(result.errors[0]!.code, expectedCode, source);
            }
        });

        it('spans the attempted datetime up to a structural or comment boundary', () => {
            const options = { target: 'header-prose' } as const;
            for (const [literal, boundary] of [
                ['2025-01-01t09:30z', ','],
                ['2025-01-01T09:30z', '// comment'],
                ['2025-01-01t09Z&Area/City', ']'],
                ['2025-01-01T09:30Z&Area/City!', '\r\n'],
                ['2025-01-01T09Z&Area!/City', ')'],
            ] as const) {
                const result = tokenize('dt = ' + literal + boundary, options);
                assert.strictEqual(result.errors.length, 1, literal);
                const error = result.errors[0]!;
                assert.strictEqual(error.code, 'SYNTAX_ERROR');
                assert.strictEqual(error.span.start.offset, 5);
                assert.strictEqual(error.span.end.offset, 5 + literal.length);
            }
            assert.deepStrictEqual(tokenize('2025-01-01T09Z&Area/City,', options).errors, []);
        });

        it('should not treat lowercase z as a timezone marker', () => {
            for (const source of ['09:30z', '2025-01-01T09z', '2025-01-01T09:30z']) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 0, source);
                assert.notStrictEqual(result.tokens[0]!.type, TokenType.EOF, source);
                assert.strictEqual(result.tokens.at(-2)!.type, TokenType.Identifier, source);
                assert.strictEqual(result.tokens.at(-2)!.value, 'z', source);
            }
        });

        it('should tokenize WTC literals', () => {
            const result = tokenize('2025-12-02T02:00:00Z&Asia/Tokyo');
            assert.strictEqual(result.tokens[0]!.type, TokenType.DateTime);
            assert.strictEqual(result.tokens[0]!.value, '2025-12-02T02:00:00Z&Asia/Tokyo');
        });

        it('accepts WTC references with slash-separated non-empty segments', () => {
            const result = tokenize('2025-01-01T00:00:00Z&Europe/Belgium/Brussels');
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.tokens[0]!.type, TokenType.DateTime);
            assert.strictEqual(result.tokens[0]!.value, '2025-01-01T00:00:00Z&Europe/Belgium/Brussels');
        });

        it('preserves convention-defined named-place WTC references', () => {
            const source = '2026-01-01T09:10:00+01:00&+/Antarctica/Elisabeth';
            const result = tokenize(source);
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.tokens[0]!.type, TokenType.DateTime);
            assert.strictEqual(result.tokens[0]!.value, source);
        });

        it('accepts WTC geographic coordinate references', () => {
            const result = tokenize('2035-01-01T09:00&-36.7590183/144.2826718');
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.tokens[0]!.type, TokenType.DateTime);
            assert.strictEqual(result.tokens[0]!.value, '2035-01-01T09:00&-36.7590183/144.2826718');
        });

        it('requires exact lowercase local for the reserved WTC reference', () => {
            for (const source of [
                '2025-01-01T00:00:00Z&Local',
                '2025-01-01T00:00:00Z&LOCAL',
            ]) {
                const result = tokenize(source);
                assert.strictEqual(result.errors.length, 1, source);
                assert.strictEqual(result.tokens[0]!.type, TokenType.EOF, source);
            }
        });

        it('rejects WTC references that start with a slash', () => {
            const result = tokenize('2025-01-01T00:00:00Z&/Belgium/Brussels');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.tokens[0]!.type, TokenType.EOF);
        });

        it('rejects WTC references that end with a slash', () => {
            const result = tokenize('2025-01-01T00:00:00Z&Europe/Belgium/');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.tokens[0]!.type, TokenType.EOF);
        });

        it('rejects WTC references with double slashes', () => {
            const result = tokenize('2025-01-01T00:00:00Z&Belgium//Brussels');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.tokens[0]!.type, TokenType.EOF);
        });
    });

    describe('comments', () => {
        it('should skip line comments by default', () => {
            const result = tokenize('foo // comment\nbar');
            const identifiers = result.tokens.filter(t => t.type === TokenType.Identifier);
            assert.strictEqual(identifiers.length, 2);
        });

        it('should include comments when option is set', () => {
            const result = tokenize('foo // comment', { includeComments: true });
            assert.ok(result.tokens.some(t => t.type === TokenType.LineComment));
        });

        it('should handle block comments', () => {
            const result = tokenize('foo /* block */ bar');
            const identifiers = result.tokens.filter(t => t.type === TokenType.Identifier);
            assert.strictEqual(identifiers.length, 2);
        });

        it('should classify structured line comment channels', () => {
            const result = tokenize('//! host\n//# doc\n//@ ann\n//? hint\n//{ structure\n//[ profile\n//( instructions\n// plain', {
                includeComments: true,
            });
            const comments = result.tokens.filter(t => t.type === TokenType.LineComment);
            const channels = comments.map(t => t.comment?.channel);
            assert.deepStrictEqual(channels, [
                'host',
                'doc',
                'annotation',
                'hint',
                'structure',
                'profile',
                'instructions',
                'plain',
            ]);
            assert.ok(comments.every(t => t.comment && !('subtype' in t.comment)));
        });

        it('should accept a leading shebang as a plain first-line comment', () => {
            const result = tokenize('#!/usr/bin/env aeon\nvalue = 1', { includeComments: true });
            const comments = result.tokens.filter(t => t.type === TokenType.LineComment);
            const identifiers = result.tokens.filter(t => t.type === TokenType.Identifier);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(comments.length, 1);
            assert.strictEqual(comments[0]?.value, '#!/usr/bin/env aeon');
            assert.strictEqual(comments[0]?.comment?.channel, 'plain');
            assert.deepStrictEqual(identifiers.map(token => token.value), ['value']);
        });

        it('should classify //! as host on the second line when preceded by a leading shebang', () => {
            const result = tokenize('#!/usr/bin/env aeon\n//! format:aeon.test.v1\nvalue = 1', {
                includeComments: true,
            });
            const comments = result.tokens.filter(t => t.type === TokenType.LineComment);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(comments[0]?.comment?.channel, 'plain');
            assert.strictEqual(comments[1]?.comment?.channel, 'host');
        });

        it('should treat //! as plain when it appears after the allowed file-header slot', () => {
            const result = tokenize('a = 1\n//! late host', { includeComments: true });
            const comments = result.tokens.filter(t => t.type === TokenType.LineComment);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(comments.length, 1);
            assert.strictEqual(comments[0]?.comment?.channel, 'plain');
        });

        it('should classify slash-channel structured block comment channels', () => {
            const result = tokenize('/# doc #/ /@ ann @/ /? hint ?/ /{ s }/ /[ p ]/ /( f )/ /* plain */', {
                includeComments: true,
            });
            const comments = result.tokens.filter(t => t.type === TokenType.BlockComment);
            const channels = comments.map(t => t.comment?.channel);
            assert.deepStrictEqual(channels, [
                'doc',
                'annotation',
                'hint',
                'structure',
                'profile',
                'instructions',
                'plain',
            ]);
            assert.ok(comments.every(t => t.comment && !('subtype' in t.comment)));
        });

        it('should treat plain block comments as plain', () => {
            const result = tokenize('/* doc */ /* ann */ /* hint */', { includeComments: true });
            const comments = result.tokens.filter(t => t.type === TokenType.BlockComment);
            assert.deepStrictEqual(comments.map((t) => t.comment?.channel), ['plain', 'plain', 'plain']);
        });
    });

    describe('span tracking', () => {
        it('should track correct line and column', () => {
            const result = tokenize('foo\nbar');
            const tokens = result.tokens.filter(t => t.type === TokenType.Identifier);

            assert.strictEqual(tokens[0]!.span.start.line, 1);
            assert.strictEqual(tokens[0]!.span.start.column, 1);

            assert.strictEqual(tokens[1]!.span.start.line, 2);
            assert.strictEqual(tokens[1]!.span.start.column, 1);
        });

        it('should expose JavaScript UTF-16 offsets and columns without claiming byte offsets', () => {
            const result = tokenize('"😀" alpha');
            const identifier = result.tokens.find(token => token.type === TokenType.Identifier);

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(identifier?.span.start, { line: 1, column: 6, offset: 5 });
            assert.deepStrictEqual(identifier?.span.end, { line: 1, column: 11, offset: 10 });
        });

        it('should retain a leading BOM in native coordinates while skipping it as syntax', () => {
            const result = tokenize('\uFEFF#!/usr/bin/env aeon\r\nvalue = 1', { includeComments: true });
            const comment = result.tokens.find(token => token.type === TokenType.LineComment);
            const identifier = result.tokens.find(token => token.type === TokenType.Identifier);

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(comment?.span.start, { line: 1, column: 2, offset: 1 });
            assert.deepStrictEqual(identifier?.span.start, { line: 2, column: 1, offset: 22 });
        });
    });

    describe('complete binding', () => {
        it('should tokenize a complete binding', () => {
            const result = tokenize('name = "Patrik"');
            const types = result.tokens.map(t => t.type);
            assert.deepStrictEqual(types, [
                TokenType.Identifier,
                TokenType.Equals,
                TokenType.String,
                TokenType.EOF,
            ]);
        });

        it('should tokenize typed binding', () => {
            const result = tokenize('age:int32 = 49');
            const types = result.tokens.map(t => t.type);
            assert.deepStrictEqual(types, [
                TokenType.Identifier,
                TokenType.Colon,
                TokenType.Identifier,
                TokenType.Equals,
                TokenType.Number,
                TokenType.EOF,
            ]);
        });

        it('should tokenize reference', () => {
            const result = tokenize('b = ~a');
            const types = result.tokens.map(t => t.type);
            assert.deepStrictEqual(types, [
                TokenType.Identifier,
                TokenType.Equals,
                TokenType.Tilde,
                TokenType.Identifier,
                TokenType.EOF,
            ]);
        });

        it('should tokenize pointer reference', () => {
            const result = tokenize('b = ~>a');
            const types = result.tokens.map(t => t.type);
            assert.deepStrictEqual(types, [
                TokenType.Identifier,
                TokenType.Equals,
                TokenType.TildeArrow,
                TokenType.Identifier,
                TokenType.EOF,
            ]);
        });
    });

    // ============================================
    // SPEC CONFORMANCE TESTS (Red Team Review)
    // ============================================

    describe('numeric underscore validation', () => {
        it('should accept valid underscore separators', () => {
            const result = tokenize('1_000_000');
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.tokens[0]!.value, '1_000_000');
        });

        it('should accept underscores in decimal part', () => {
            const result = tokenize('3.14_15_92');
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.tokens[0]!.value, '3.14_15_92');
        });

        it('should accept underscores in exponent digits', () => {
            const result = tokenize('1e1_0');
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.tokens[0]!.value, '1e1_0');
        });

        it('should accept underscores across mantissa and exponent digits', () => {
            const result = tokenize('1_1_1.2_2e3_3');
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.tokens[0]!.value, '1_1_1.2_2e3_3');
        });

        it('should reject trailing underscore: 1_', () => {
            const result = tokenize('1_');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_NUMBER');
        });

        it('should reject underscore before decimal: 1_.2', () => {
            const result = tokenize('1_.2');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_NUMBER');
        });

        it('should reject underscore after decimal: 1._2', () => {
            const result = tokenize('1._2');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_NUMBER');
        });

        it('should reject underscore after exponent: 1e_10', () => {
            const result = tokenize('1e_10');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_NUMBER');
        });

        it('should reject underscore after exponent sign: 1e+_10', () => {
            const result = tokenize('1e+_10');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_NUMBER');
        });

        it('should reject consecutive underscores: 1__0', () => {
            const result = tokenize('1__0');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_NUMBER');
        });

        it('should reject signed leading-zero decimals: +00.5', () => {
            const result = tokenize('+00.5');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_NUMBER');
        });

        it('should reject signed leading-zero decimals: -00.5', () => {
            const result = tokenize('-00.5');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_NUMBER');
        });

        it('should reject leading-zero exponent mantissas: 00e2', () => {
            const result = tokenize('00e2');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_NUMBER');
        });

        it('should reject hyphen-separated malformed number tails: 1-1', () => {
            const result = tokenize('1-1');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_NUMBER');
        });

        it('should reject single-digit hour time candidates with INVALID_TIME: 9:00', () => {
            const result = tokenize('9:00');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_TIME');
        });
    });

    describe('separator literal payload rules', () => {
        it('should terminate at newline outside quotes', () => {
            const result = tokenize('^content\nmore');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, '^content');
        });

        it('should terminate at comma outside quotes', () => {
            const result = tokenize('^content,more');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, '^content');
        });

        it('should terminate at closing bracket outside quotes', () => {
            const result = tokenize('^content]');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, '^content');
            assert.strictEqual(result.tokens[1]!.type, TokenType.RightBracket);
        });

        it('should preserve quoted segments with spaces and punctuation', () => {
            const result = tokenize('^"hello world"|"this, [is] fine",end');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, '^"hello world"|"this, [is] fine"');
        });

        it('should preserve single-quoted segments too', () => {
            const result = tokenize("^'hello world'|tail,end");
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, "^'hello world'|tail");
        });

        it('should handle escaped quotes inside quoted section', () => {
            const result = tokenize('^"a\\"b;c",end');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, '^"a\\"b;c"');
        });

        it('should handle nested quote types', () => {
            const result = tokenize('^"a\'b;c\'d",end');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, '^"a\'b;c\'d"');
        });

        it('should reject unterminated quoted sections inside separator literals', () => {
            const result = tokenize('^"a,b');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'UNTERMINATED_STRING');
        });

        it('should reject carriage returns inside quoted separator sections', () => {
            const result = tokenize('^"a' + '\r' + 'b"');
            assert.ok(result.errors.length >= 1);
            assert.strictEqual(result.errors[0]!.code, 'UNTERMINATED_STRING');
        });

        it('should terminate before a line comment opener outside quotes', () => {
            const result = tokenize('^aaa// hello', { includeComments: true });
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, '^aaa');
            assert.strictEqual(result.tokens[1]!.type, TokenType.LineComment);
            assert.strictEqual(result.tokens[1]!.value, '// hello');
        });

        it('should stop before raw whitespace outside quotes', () => {
            const result = tokenize('^aaa bbb');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, '^aaa');
            assert.strictEqual(result.tokens[1]!.type, TokenType.Identifier);
            assert.strictEqual(result.tokens[1]!.value, 'bbb');
        });

        it('should stop before raw slash characters', () => {
            const result = tokenize('^root/main');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, '^root');
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.tokens[1]!.type, TokenType.Symbol);
            assert.strictEqual(result.tokens[1]!.value, '/');
        });

        it('should stop before raw backslashes and reject an empty structural identity', () => {
            const result = tokenize('^aaa\\\\bbb');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, '^aaa');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]?.code, 'INVALID_STRUCTURAL_IDENTITY');
            assert.strictEqual(result.tokens[1]!.type, TokenType.Identifier);
            assert.strictEqual(result.tokens[1]!.value, 'bbb');
        });

        it('should reject empty raw payloads before line comments', () => {
            const result = tokenize('^// hello', { includeComments: true });
            assert.strictEqual(result.tokens[0]!.type, TokenType.Caret);
            assert.strictEqual(result.tokens[1]!.type, TokenType.LineComment);
        });

        it('should treat raw commas as grammar boundaries, not payload', () => {
            const result = tokenize('^1,2,3');
            assert.strictEqual(result.tokens[0]!.type, TokenType.SeparatorLiteral);
            assert.strictEqual(result.tokens[0]!.value, '^1');
            assert.strictEqual(result.tokens[1]!.type, TokenType.Comma);
        });
    });

    describe('identifier tokenization', () => {
        it('should tokenize underscore-prefixed bare keys as identifiers', () => {
            const result = tokenize('_hello = 0');
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.tokens[0]!.type, TokenType.Identifier);
            assert.strictEqual(result.tokens[0]!.value, '_hello');
        });
    });

    describe('unterminated block comment error', () => {
        it('should produce error for unterminated block comment', () => {
            const result = tokenize('foo /* unterminated');
            assert.strictEqual(result.errors.length, 1);
            assert.strictEqual(result.errors[0]!.code, 'UNTERMINATED_BLOCK_COMMENT');
        });

        it('should have correct span for unterminated block comment', () => {
            const result = tokenize('x /* oops');
            assert.strictEqual(result.errors.length, 1);
            // Span should start at the /* position
            assert.strictEqual(result.errors[0]!.span.start.column, 3);
        });

        it('should still include token when includeComments is true', () => {
            const result = tokenize('/* unterminated', { includeComments: true });
            assert.strictEqual(result.errors.length, 1);
            assert.ok(result.tokens.some(t => t.type === TokenType.BlockComment));
        });
    });

    describe('header token patterns', () => {
        it('should tokenize aeon:version = 2.0', () => {
            const result = tokenize('aeon:version = 2.0');
            const types = result.tokens.map(t => t.type);
            assert.deepStrictEqual(types, [
                TokenType.Identifier,  // aeon
                TokenType.Colon,
                TokenType.Identifier,  // version
                TokenType.Equals,
                TokenType.Number,      // 2.0
                TokenType.EOF,
            ]);
            assert.strictEqual(result.tokens[0]!.value, 'aeon');
            assert.strictEqual(result.tokens[2]!.value, 'version');
        });

        it('should tokenize aeon:header = {}', () => {
            const result = tokenize('aeon:header = {}');
            const types = result.tokens.map(t => t.type);
            assert.deepStrictEqual(types, [
                TokenType.Identifier,  // aeon
                TokenType.Colon,
                TokenType.Identifier,  // header
                TokenType.Equals,
                TokenType.LeftBrace,
                TokenType.RightBrace,
                TokenType.EOF,
            ]);
        });

        it('should tokenize aeon:mode = "strict"', () => {
            const result = tokenize('aeon:mode = "strict"');
            const types = result.tokens.map(t => t.type);
            assert.deepStrictEqual(types, [
                TokenType.Identifier,  // aeon
                TokenType.Colon,
                TokenType.Identifier,  // mode
                TokenType.Equals,
                TokenType.String,      // "strict"
                TokenType.EOF,
            ]);
        });

        it('should tokenize aeon:profile = "core"', () => {
            const result = tokenize('aeon:profile = "core"');
            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.tokens[2]!.value, 'profile');
            assert.strictEqual(result.tokens[4]!.value, 'core');
        });
    });

    describe('CRLF span handling', () => {
        it('should track correct line after CRLF', () => {
            const result = tokenize('foo\r\nbar');
            const tokens = result.tokens.filter(t => t.type === TokenType.Identifier);

            assert.strictEqual(tokens[0]!.span.start.line, 1);
            assert.strictEqual(tokens[0]!.span.start.column, 1);

            // After \r\n, bar should be on line 2
            assert.strictEqual(tokens[1]!.span.start.line, 2);
            assert.strictEqual(tokens[1]!.span.start.column, 1);
        });

        it('should handle mixed LF and CRLF', () => {
            const result = tokenize('a\r\nb\nc');
            const tokens = result.tokens.filter(t => t.type === TokenType.Identifier);

            assert.strictEqual(tokens[0]!.span.start.line, 1);
            assert.strictEqual(tokens[1]!.span.start.line, 2);
            assert.strictEqual(tokens[2]!.span.start.line, 3);
        });

        it('should not produce weird column values with CRLF', () => {
            const result = tokenize('xx\r\nyy');
            const tokens = result.tokens.filter(t => t.type === TokenType.Identifier);

            // Column should always be positive and reasonable
            assert.ok(tokens[1]!.span.start.column >= 1);
            assert.strictEqual(tokens[1]!.span.start.column, 1);
        });
    });
});

describe('Symbolic literals', () => {
    it('decodes string-style content between pipes', () => {
        const result = tokenize('|approved| |this has spaces| |left\\|right|');
        assert.deepStrictEqual(result.errors, []);
        assert.deepStrictEqual(
            result.tokens.filter(token => token.type === TokenType.SymbolicLiteral).map(token => [token.value, token.raw]),
            [
                ['approved', '|approved|'],
                ['this has spaces', '|this has spaces|'],
                ['left|right', '|left\\|right|'],
            ]
        );
    });

    it('rejects empty, unterminated, and raw multiline symbols', () => {
        assert.equal(tokenize('||').errors[0]?.code, 'INVALID_SYMBOLIC_LITERAL');
        assert.equal(tokenize('|open').errors[0]?.code, 'UNTERMINATED_SYMBOLIC_LITERAL');
        assert.equal(tokenize('|one\ntwo|').errors[0]?.code, 'UNTERMINATED_SYMBOLIC_LITERAL');
        assert.equal(tokenize('|one\rtwo|').errors[0]?.code, 'UNTERMINATED_SYMBOLIC_LITERAL');
    });
});
