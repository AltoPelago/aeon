import test from 'node:test';
import assert from 'node:assert/strict';
import { getCodeActions, getCompletionItems, getDiagnostics, getHover } from './language-service.js';

function hoverTextValue(hover: ReturnType<typeof getHover>): string {
    if (!hover) return '';
    const contents = hover.contents;
    if (Array.isArray(contents)) {
        return contents.map((item) => typeof item === 'string' ? item : item.value).join(' ');
    }
    return typeof contents === 'string' ? contents : contents.value;
}

test('diagnostics mirror compile errors for invalid documents', () => {
    const diagnostics = getDiagnostics('a = {\n');
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]?.source, 'aeon-lsp');
});

test('diagnostics suppress cascades inside likely multiline quoted strings', () => {
    const diagnostics = getDiagnostics([
        'schema:string = "//# AEOS schema: use AEOS Composer to set up custom rules.',
        '//# This starter schema requires contact, contact.name, and contact.status.',
        'aeos:schema = {',
        '  id:string = \\"playground.required\\"',
        '  version:string = \\"1\\"',
        '}',
        '"',
        '',
    ].join('\n'));

    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]?.code, 'UNTERMINATED_STRING');
    assert.equal(diagnostics[0]?.range.start.line, 0);
});

test('diagnostics preserve lexer errors inside likely multiline quoted strings', () => {
    const diagnostics = getDiagnostics([
        'schema:string = "bad \\q escape',
        'id:string = \\"still inside intended string\\"',
        '"',
        '',
    ].join('\n'));

    assert.ok(diagnostics.some((diagnostic) => diagnostic.code === 'UNTERMINATED_STRING'));
    assert.ok(diagnostics.some((diagnostic) => diagnostic.code === 'INVALID_ESCAPE'));
});

test('diagnostics do not suppress errors between quotes inside comments', () => {
    const diagnostics = getDiagnostics([
        '// " comment text is not a string opener',
        'broken = {',
        '  inner =',
        '}',
        '// " another comment quote',
        '',
    ].join('\n'));

    assert.ok(
        diagnostics.some((diagnostic) => diagnostic.code === 'SYNTAX_ERROR' && diagnostic.range.start.line === 3),
        'syntax error after incomplete binding should remain visible',
    );
});

test('hover reports datatype annotations', () => {
    const text = 'coords:tuple<int32, int32> = (1, 2)\n';
    const hover = getHover(text, { line: 0, character: 9 });
    assert.ok(hover);
    assert.match(hoverTextValue(hover), /Datatype/);
    assert.match(hoverTextValue(hover), /tuple<int32, int32>/);
});

test('hover reports datatype clarifiers', () => {
    const text = 'version:sep["."] = ^1.2.3\n';
    const hover = getHover(text, { line: 0, character: 10 });
    assert.ok(hover);
    assert.match(hoverTextValue(hover), /sep\["\."\]/);
    assert.match(hoverTextValue(hover), /Clarifiers: "\."/);
});

test('hover reports reference targets', () => {
    const text = 'config = { host = "localhost" }\nserver = ~config.host\n';
    const hover = getHover(text, { line: 1, character: 11 });
    assert.ok(hover);
    assert.match(hoverTextValue(hover), /Clone reference/);
    assert.match(hoverTextValue(hover), /\$\.config\.host/);
});

test('completion suggests header fields', () => {
    const items = getCompletionItems('aeon:pro\n', { line: 0, character: 8 });
    assert.ok(items.some((item) => item.label === 'profile'));
});

test('completion suggests reference paths from known bindings', () => {
    const text = 'config = { host = "localhost" }\nserver = ~con\n';
    const items = getCompletionItems(text, { line: 1, character: 13 });
    assert.ok(items.some((item) => item.label === 'config.host'));
});

test('completion suggests binding keys', () => {
    const text = 'alpha = 1\nbeta = 2\na\n';
    const items = getCompletionItems(text, { line: 2, character: 1 });
    assert.ok(items.some((item) => item.label === 'alpha'));
});

test('completion suggests GP security convention ids inside header conventions', () => {
    const text = [
        'aeon:header = {',
        '  conventions:conventionSet = [',
        '    "aeon.gp.si',
        '  ]',
        '}',
        '',
    ].join('\n');
    const items = getCompletionItems(text, { line: 2, character: 15 });
    assert.ok(items.some((item) => item.label === 'aeon.gp.signature.v1'));
});

test('completion suggests missing GP envelope sections', () => {
    const text = [
        'close:envelope = {',
        '  integ',
        '}',
        '',
    ].join('\n');
    const items = getCompletionItems(text, { line: 1, character: 7 });
    assert.ok(items.some((item) => item.label === 'integrity'));
});

test('code action adds GP security conventions to aeon:header', () => {
    const text = [
        'close:envelope = {',
        '  integrity:integrityBlock = {',
        '    alg:string = "sha-256"',
        '    hash:string = "deadbeef"',
        '  }',
        '}',
        '',
    ].join('\n');
    const diagnostics = getDiagnostics(text);
    const actions = getCodeActions(text, diagnostics);
    const action = actions.find((item) => item.title === 'Add GP security conventions to aeon:header');
    assert.ok(action);
});

test('code action adds missing signatures section', () => {
    const text = [
        'aeon:header = {',
        '  conventions:conventionSet = [',
        '    "aeon.gp.security.v1"',
        '    "aeon.gp.integrity.v1"',
        '    "aeon.gp.signature.v1"',
        '  ]',
        '}',
        '',
        'close:envelope = {',
        '  integrity:integrityBlock = {',
        '    alg:string = "sha-256"',
        '    hash:string = "deadbeef"',
        '  }',
        '}',
        '',
    ].join('\n');
    const diagnostics = getDiagnostics(text);
    const actions = getCodeActions(text, diagnostics);
    const action = actions.find((item) => item.title === 'Add signatures section');
    assert.ok(action);
});

test('diagnostics warn when aeon.gp.document.v1 is declared without header document block', () => {
    const diagnostics = getDiagnostics([
        'aeon:header = {',
        '  conventions:conventionSet = [',
        '    "aeon.gp.document.v1"',
        '  ]',
        '}',
        '',
        'a = 1',
        '',
    ].join('\n'));
    assert.ok(diagnostics.some((diag) => diag.code === 'GP_DOCUMENT_BLOCK_MISSING'));
});

test('code action adds missing document metadata block', () => {
    const text = [
        'aeon:header = {',
        '  conventions:conventionSet = [',
        '    "aeon.gp.document.v1"',
        '  ]',
        '}',
        '',
        'a = 1',
        '',
    ].join('\n');
    const diagnostics = getDiagnostics(text);
    const actions = getCodeActions(text, diagnostics);
    const action = actions.find((item) => item.title === 'Add document metadata block to aeon:header');
    assert.ok(action);
});

test('completion suggests document metadata fields inside header document block', () => {
    const text = [
        'aeon:header = {',
        '  conventions:conventionSet = [',
        '    "aeon.gp.document.v1"',
        '  ]',
        '  document = {',
        '    tit',
        '  }',
        '}',
        '',
    ].join('\n');
    const items = getCompletionItems(text, { line: 5, character: 7 });
    assert.ok(items.some((item) => item.label === 'title'));
});

test('completion suggests GP context attribute keys when context convention is declared', () => {
    const text = [
        'aeon:header = {',
        '  conventions:conventionSet = [',
        '    "aeon.gp.context.v1"',
        '  ]',
        '}',
        '',
        'value@{do',
        '',
    ].join('\n');
    const items = getCompletionItems(text, { line: 6, character: 9 });
    assert.ok(items.some((item) => item.label === 'domain'));
});

test('completion suggests GP convention attribute keys when convention v1 is declared', () => {
    const text = [
        'aeon:header = {',
        '  conventions:conventionSet = [',
        '    "aeon.gp.convention.v1"',
        '  ]',
        '}',
        '',
        'type@{n',
        '',
    ].join('\n');
    const items = getCompletionItems(text, { line: 6, character: 7 });
    assert.ok(items.some((item) => item.label === 'ns'));
});

test('completion suggests namespace values for ns attribute', () => {
    const text = [
        'aeon:header = {',
        '  conventions:conventionSet = [',
        '    "aeon.gp.convention.v1"',
        '  ]',
        '}',
        '',
        'type@{ns="ae',
        '',
    ].join('\n');
    const items = getCompletionItems(text, { line: 6, character: 11 });
    assert.ok(items.some((item) => item.label === 'aeon'));
});

test('diagnostics warn when convention attributes are used without aeon.gp.convention.v1', () => {
    const diagnostics = getDiagnostics('type@{unit="kg"} = "weight"\n');
    assert.ok(diagnostics.some((diag) => diag.code === 'GP_CONVENTION_DECLARATION_MISSING'));
});

test('diagnostics warn when context attributes are used without aeon.gp.context.v1', () => {
    const diagnostics = getDiagnostics('title@{role="headline"} = "Quarterly report"\n');
    assert.ok(diagnostics.some((diag) => diag.code === 'GP_CONTEXT_CONVENTION_MISSING'));
});

test('code action adds aeon.gp.convention.v1 when convention attributes are used', () => {
    const text = 'type@{unit="kg"} = "weight"\n';
    const diagnostics = getDiagnostics(text);
    const actions = getCodeActions(text, diagnostics);
    const action = actions.find((item) => item.title === 'Add aeon.gp.convention.v1 to aeon:header');
    assert.ok(action);
});

test('code action adds aeon.gp.context.v1 when context attributes are used', () => {
    const text = 'title@{role="headline"} = "Quarterly report"\n';
    const diagnostics = getDiagnostics(text);
    const actions = getCodeActions(text, diagnostics);
    const action = actions.find((item) => item.title === 'Add aeon.gp.context.v1 to aeon:header');
    assert.ok(action);
});

test('diagnostics warn when security envelope is present without GP conventions', () => {
    const diagnostics = getDiagnostics([
        'close:envelope = {',
        '  integrity:integrityBlock = {',
        '    alg:string = "sha-256"',
        '    hash:string = "deadbeef"',
        '  }',
        '}',
        '',
    ].join('\n'));
    assert.ok(diagnostics.some((diag) => diag.code === 'GP_SECURITY_CONVENTIONS_MISSING'));
});

test('diagnostics warn when declared GP signature convention is missing envelope section', () => {
    const diagnostics = getDiagnostics([
        'aeon:header = {',
        '  conventions:conventionSet = [',
        '    "aeon.gp.security.v1"',
        '    "aeon.gp.integrity.v1"',
        '    "aeon.gp.signature.v1"',
        '  ]',
        '}',
        '',
        'close:envelope = {',
        '  integrity:integrityBlock = {',
        '    alg:string = "sha-256"',
        '    hash:string = "deadbeef"',
        '  }',
        '}',
        '',
    ].join('\n'));
    assert.ok(diagnostics.some((diag) => diag.code === 'GP_SIGNATURE_SECTION_MISSING'));
});


test('identity annotations and embedded selectors retain compiler diagnostics and descriptive hover', () => {
    const text = String.raw`items = [ \item1\ = { name\name1\ = "Widget" } ]
chosen:sansa = $.items.\item1\.\name1\
copy = ~items[0].name
`;
    assert.deepEqual(getDiagnostics(text), []);
    const annotation = getHover(text, {line: 0, character: 13});
    assert.match(hoverTextValue(annotation), /Structural identity/);
    assert.match(hoverTextValue(annotation), /resolved paths remain structural/);
    assert.equal(annotation?.range?.start.character, 10);
    const literal = getHover(text, {line: 1, character: 25});
    assert.match(hoverTextValue(literal), /SANSA address literal/);
    assert.match(hoverTextValue(literal), /non-exact/);
    assert.match(hoverTextValue(getHover(text, {line: 2, character: 12})), /Clone reference/);
});

test('identity-like text in comments and quoted keys is not occurrence metadata', () => {
    const text = String.raw`"\\item1\\" = "hello"
// \comment1\
`;
    assert.equal(getHover(text, {line: 0, character: 4}), null);
    assert.equal(getHover(text, {line: 1, character: 6}), null);
});

test('identity reference and path errors remain compiler errors; reference completion stays structural', () => {
    for (const marker of ['~', '~>']) {
        assert.ok(getDiagnostics(String.raw`items = [ \item1\ = "hello" ]
bad = ${marker}$.items.\item1\ `.trimEnd()).length > 0);
    }
    const text = String.raw`items = [ \item1\ = { name\name1\ = "Widget" } ]
copy = ~it`;
    const items = getCompletionItems(text, {line: 1, character: 10});
    assert.ok(items.some(item => item.label === 'items[0].name'));
    assert.ok(items.every(item => !item.label.includes('\\')));
});

test('GP Document completions prefer symbols and preserve existing delimiters and cursor ranges', () => {
    const start = ':aeon = { conventions = ["aeon.gp.document.v1"], ';
    for (const field of ['document = { ns ', 'document = {} }\nclient @{ns', 'document = {} }\nclient @{\n  ns:symbol ']) {
        for (const delimiter of ['', '|', '"']) {
            const before = start + field + '= ' + (delimiter ? delimiter + 'ae' : '');
            const line = before.split('\n').length - 1;
            const character = before.length - before.lastIndexOf('\n') - 1;
            const items = getCompletionItems(before + (delimiter ? 'on' + delimiter : '') + '}', { line, character });
            const item = items.find(entry => entry.label === 'aeon');
            assert.equal(item?.detail, 'GP convention namespace', before);
            assert.deepEqual(item.textEdit, {
                range: {
                    start: { line, character: character - (delimiter ? 2 : 0) },
                    end: { line, character: character + (delimiter ? 2 : 0) },
                },
                newText: delimiter ? 'aeon' : '|aeon|',
            });
        }
    }
});

test('ordinary ns fields and undeclared attributes do not opt in to GP labels', () => {
    const header = ':aeon = { conventions = ["aeon.gp.document.v1"] }';
    for (const text of [
        'client @{ns=|ae', 'note = "aeon.gp.document.v1"\nclient @{ns=|ae',
        header + '\nns=|ae', header + '\ndocument = { ns=|ae',
        header + '\nclient @{dns=|ae', header + '\nclient @{other={ns=|ae',
    ]) {
        const lines = text.split('\n');
        const items = getCompletionItems(text, { line: lines.length - 1, character: lines.at(-1)!.length });
        assert.ok(!items.some(item => item.detail === 'GP convention namespace'), text);
    }
    assert.ok(!getDiagnostics('client @{ns="application"} = "Bob"').some(d => d.code === 'GP_CONVENTION_DECLARATION_MISSING'));
});

test('shorthand headers and combined conventions support ns without matching comment text', () => {
    const header = ':conventions = ["aeon.gp.context.v1", "aeon.gp.document.v1"]\n';
    const complete = (line: string) => getCompletionItems(header + line, { line: 1, character: line.length });
    const label = complete(':document={ns=|ae').find(item => item.label === 'aeon');
    assert.equal(label?.textEdit?.newText, 'aeon|');
    assert.ok(complete('client @{n').some(item => item.label === 'ns'));
    assert.ok(!complete('client @{ // ns=|ae').some(item => item.label === 'aeon'));
});

const gpHeader = ':aeon={convention="aeon.gp.document.v1"}';

function revisedCompletions(marked: string) {
    const [left] = marked.split('^');
    const lines = left!.split('\n');
    return getCompletionItems(marked.replace('^', ''), {
        line: lines.length - 1, character: lines.at(-1)!.length,
    }, 'header-prose');
}

test('completion never splits the payload of an existing label', () => {
    for (const label of ['"aeon.v1"', '|aeon-2|', '|aeon 区|', '|aeon\\|one|', '"aeon\\"x"', '|aeon2|', '|aeon|']) {
        for (const target of ['header-prose', undefined] as const) {
            const header = target ? gpHeader : 'aeon:header={convention="aeon.gp.document.v1",document={}}';
            const line = 'x@{ns=' + label + '}=1';
            const result = getCompletionItems(header + '\n' + line, { line: 1, character: 9 }, target);
            const edit = result.find(item => item.label === 'aeon')?.textEdit;
            assert.ok(edit && 'range' in edit, label);
            const updated = line.slice(0, edit.range.start.character) + edit.newText + line.slice(edit.range.end.character);
            assert.equal(updated, 'x@{ns=' + label[0] + 'aeon' + label[0] + '}=1');
            assert.deepEqual(getDiagnostics(header + '\n' + updated, target), []);
        }
    }
});

test('a legacy header is a body binding in the revised grammar', () => {
    const body = gpHeader.replace(':aeon', 'aeon:header');
    assert.deepEqual(revisedCompletions(body + '\nx@{ns=|ae^on|}=1'), []);
});

test('the authoring template alone does not activate revised GP completions', () => {
    const template = gpHeader.replace('document.v1', 'convention.v1');
    assert.deepEqual(revisedCompletions(template + '\nx@{ns=|ae^on|}=1'), []);
});

test('namespace keys are offered only at key boundaries', () => {
    for (const field of ['title="my n^ote"', '// n^\n', '/* n^ */', 'title=|my n^ote|', 'title=n^']) {
        assert.deepEqual(revisedCompletions(gpHeader.slice(0, -1) + ',document={' + field + '}}'), [], field);
        assert.deepEqual(revisedCompletions(gpHeader + '\nx@{' + field + '}=1'), [], field);
    }
    assert.ok(revisedCompletions(gpHeader + '\nx@{n^}=1').some(item => item.label === 'ns'));
});

test('default reference completion remains available inside attribute values', () => {
    const text = 'host=2\nx@{note=~host}=1';
    for (const character of [9, 11]) {
        assert.ok(getCompletionItems(text, { line: 1, character }).some(item => item.label === 'host'));
    }
});

test('a newline can precede either a key or the value of an unfinished assignment', () => {
    for (const comment of ['', '// here', '/* here */']) {
        assert.deepEqual(revisedCompletions(gpHeader + '\nx@{title=' + comment + '\n ^"ok"}=1'), []);
        assert.ok(revisedCompletions(gpHeader + '\nx@{' + comment + '\n n^s=|aeon|}=1')
            .some(item => item.label === 'ns'));
    }
});

test('an unfinished block comment at EOF is not a key boundary', () => {
    for (const opener of ['/*', '/?', '/!']) {
        assert.deepEqual(revisedCompletions(gpHeader + '\nx@{' + opener + ' n^'), [], opener);
    }
    assert.ok(revisedCompletions(gpHeader + '\nx@{/* done */ n^').some(item => item.label === 'ns'));
});
