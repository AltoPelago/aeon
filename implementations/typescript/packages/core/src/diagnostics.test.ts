import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

test('large diagnostic batches preserve order and spans on a small stack', () => {
    // Exercise the argument-count limit without allocating a huge source document.
    const script = `
        import assert from 'node:assert/strict';
        import { compile } from ${JSON.stringify(new URL('./index.js', import.meta.url).href)};
        const source = '🌱'.repeat(14_000);
        for (const [target, width, code] of [
            ['legacy', 1, 'UNEXPECTED_CHARACTER'],
            ['header-prose', 2, 'SYNTAX_ERROR'],
        ]) {
            const { errors, events } = compile(source, { target, recovery: false });
            assert.equal(events.length, 0);
            assert.equal(errors.length, source.length / width);
            for (const [index, error] of errors.entries()) {
                assert.equal(error.code, code);
                assert.equal(error.span.start.offset, index * width);
                assert.equal(error.span.end.offset, (index + 1) * width);
            }

            const size = 13_000;
            const list = '[' + Array(size).fill(':number="a"').join(',') + ']';
            const result = compile('x:list=[' + list + ',' + list + ']', { target });
            assert.equal(result.events.length, 0);
            assert.equal(result.errors.length, size * 2);
            for (const [index, error] of result.errors.entries()) {
                assert.equal(error.code, 'DATATYPE_LITERAL_MISMATCH');
                assert.equal(error.path, '$.x[' + Math.floor(index / size) + '][' + (index % size) + ']');
            }
        }
    `;
    execFileSync(process.execPath, ['--stack-size=192', '--input-type=module', '-e', script]);
});
