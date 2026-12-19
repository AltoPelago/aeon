import { describe, it } from 'node:test';
import assert from 'node:assert';
import { tokenize } from '@altopelago/aeon-lexer';
import { parse } from './parser.js';

describe('Parser', () => {
    // ============================================
    // AST SHAPE TESTS
    // ============================================

    describe('simple bindings', () => {
        it('should parse a simple string binding', () => {
            const tokens = tokenize('name = "Patrik"').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.document);
            assert.strictEqual(result.document.bindings.length, 1);
            assert.strictEqual(result.document.bindings[0]!.key, 'name');
            assert.strictEqual(result.document.bindings[0]!.value.type, 'StringLiteral');
        });

        it('should parse a numeric binding', () => {
            const tokens = tokenize('age = 49').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.document);
            assert.strictEqual(result.document.bindings[0]!.key, 'age');
            assert.strictEqual(result.document.bindings[0]!.value.type, 'NumberLiteral');
        });

        it('should parse leading-dot decimal bindings', () => {
            const tokens = tokenize('ratio = .5\nnegative = -.5').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.value.type, 'NumberLiteral');
            assert.strictEqual(result.document!.bindings[1]!.value.type, 'NumberLiteral');
        });

        it('should parse trimticks and trim semantic indentation', () => {
            const tokens = tokenize([
                'class = {',
                '  text = >`',
                '           This policy applies when a request is retried.',
                '        The consumer must validate the signature again.',
                '           The cached response may be reused if it is still valid.',
                '         Otherwise, fetch a fresh copy.',
                '',
                '  `',
                '}',
            ].join('\n')).tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const root = result.document!.bindings[0]!;
            assert.strictEqual(root.value.type, 'ObjectNode');
            if (root.value.type !== 'ObjectNode') assert.fail('Expected ObjectNode');
            const text = root.value.bindings[0]!.value;
            assert.strictEqual(text.type, 'StringLiteral');
            if (text.type !== 'StringLiteral') assert.fail('Expected StringLiteral');
            assert.deepStrictEqual(text.trimticks, {
                rawValue: [
                    '',
                    '           This policy applies when a request is retried.',
                    '        The consumer must validate the signature again.',
                    '           The cached response may be reused if it is still valid.',
                    '         Otherwise, fetch a fresh copy.',
                    '',
                    '  ',
                ].join('\n'),
            });
            assert.strictEqual(text.value, [
                '   This policy applies when a request is retried.',
                'The consumer must validate the signature again.',
                '   The cached response may be reused if it is still valid.',
                ' Otherwise, fetch a fresh copy.',
            ].join('\n'));
        });

        it('should allow spaces between trimtick marker and backtick opener', () => {
            const tokens = tokenize('a = > ``').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'StringLiteral');
            if (value.type !== 'StringLiteral') assert.fail('Expected StringLiteral');
            assert.deepStrictEqual(value.trimticks, { rawValue: '' });
            assert.strictEqual(value.value, '');
        });

        it('should reject repeated trimtick markers', () => {
            const tokens = tokenize('a = > > ``').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should reject trimtick markers before non-backtick strings', () => {
            const tokens = tokenize('a = > ""').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should parse a boolean binding', () => {
            const tokens = tokenize('active = true').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.document);
            assert.strictEqual(result.document.bindings[0]!.value.type, 'BooleanLiteral');
        });

        it('should parse toggle literal as ToggleLiteral', () => {
            const tokens = tokenize('feature = yes').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.document);
            const value = result.document.bindings[0]!.value;
            assert.strictEqual(value.type, 'ToggleLiteral');
            if (value.type === 'ToggleLiteral') {
                assert.strictEqual(value.value, 'yes');
                assert.strictEqual(value.raw, 'yes');
            }
        });

        it('should parse literal words as keys in key contexts', () => {
            const tokens = tokenize([
                'yes:string = "top"',
                'copy:string = ~yes',
                'true@{no:string = "attr"}:string = "named true"',
                '<on:node(off)>',
                'group:object = {',
                '  false:boolean = true',
                '  off:toggle = yes',
                '}',
            ].join('\n')).tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.key, 'yes');
            assert.strictEqual(result.document!.bindings[2]!.key, 'true');
            assert.strictEqual(result.document!.bindings[2]!.attributes[0]!.entries.get('no')!.value.type, 'StringLiteral');
            const node = result.document!.bindings[3]!.value;
            assert.strictEqual(node.type, 'NodeLiteral');
            if (node.type !== 'NodeLiteral') assert.fail('Expected NodeLiteral');
            assert.strictEqual(node.tag, 'on');
            const group = result.document!.bindings[4]!.value;
            assert.strictEqual(group.type, 'ObjectNode');
            if (group.type !== 'ObjectNode') assert.fail('Expected ObjectNode');
            assert.strictEqual(group.bindings[0]!.key, 'false');
            assert.strictEqual(group.bindings[1]!.key, 'off');
        });

        it('should parse literal words as custom datatype names', () => {
            const tokens = tokenize([
                'a:yes = yes',
                'b:no = no',
                'c:on = on',
                'd:off = off',
                'e:true = true',
                'f:false = false',
                'g:list<yes> = [yes]',
            ].join('\n')).tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(
                result.document!.bindings.map((binding) => binding.datatype?.name),
                ['yes', 'no', 'on', 'off', 'true', 'false', 'list']
            );
            assert.deepStrictEqual(result.document!.bindings[6]!.datatype?.genericArgs, ['yes']);
        });

        it('should parse multiple bindings with newlines', () => {
            const tokens = tokenize('a = 1\nb = 2\nc = 3').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.document);
            assert.strictEqual(result.document.bindings.length, 3);
        });

        it('should parse multiple bindings with commas at the top level', () => {
            const tokens = tokenize('a = 1, b = 2, c = 3').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.document);
            assert.strictEqual(result.document.bindings.length, 3);
        });

        it('should reject space-only top-level binding separation', () => {
            const tokens = tokenize('a = 1 b = 2').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should parse typed binding', () => {
            const tokens = tokenize('count:int32 = 42').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.document);
            assert.ok(result.document.bindings[0]!.datatype);
            assert.strictEqual(result.document.bindings[0]!.datatype!.name, 'int32');
            assert.deepStrictEqual(result.document.bindings[0]!.datatype!.genericArgs, []);
        });

        it('should parse structural identity before attributes and datatype', () => {
            const tokens = tokenize('age\\A1\\@{source = "user"}:int32 = 42').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const binding = result.document!.bindings[0]!;
            assert.strictEqual(binding.key, 'age');
            assert.strictEqual(binding.structuralId, 'A1');
            assert.strictEqual(binding.attributes.length, 1);
            assert.strictEqual(binding.datatype?.name, 'int32');
        });

        it('should parse anonymous structural identities inside value containers', () => {
            const tokens = tokenize(String.raw`items = [\A1\ = "red", \B2\@{source = "user"}:string = "green"]`).tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'ListNode');
            if (value.type !== 'ListNode') assert.fail('Expected ListNode');
            assert.strictEqual(value.elements[0]!.type, 'TypedValue');
            assert.strictEqual(value.elements[1]!.type, 'TypedValue');
            if (value.elements[0]!.type !== 'TypedValue' || value.elements[1]!.type !== 'TypedValue') {
                assert.fail('Expected headed list values');
            }
            assert.strictEqual(value.elements[0]!.structuralId, 'A1');
            assert.strictEqual(value.elements[1]!.structuralId, 'B2');
            assert.strictEqual(value.elements[1]!.attributes.length, 1);
            assert.strictEqual(value.elements[1]!.datatype?.name, 'string');
        });

        it('should preserve structural identities on attribute-entry and node heads', () => {
            const tokens = tokenize(String.raw`<tag\NODE\@{source\META\:string = "user"}>`).tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const binding = result.document!.bindings[0]!;
            assert.strictEqual(binding.value.type, 'NodeLiteral');
            if (binding.value.type !== 'NodeLiteral') assert.fail('Expected NodeLiteral');
            assert.strictEqual(binding.value.structuralId, 'NODE');
            assert.strictEqual(binding.value.attributes[0]!.entries.get('source')!.structuralId, 'META');
        });

        it('should retain the exact node-head and attribute-entry ranges independently', () => {
            const source = String.raw`<"tag😀"\HEAD\@{role:string = "café"}:node("child")>`;
            const result = parse(tokenize(source).tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'NodeLiteral');
            if (value.type !== 'NodeLiteral') assert.fail('Expected NodeLiteral');
            assert.strictEqual(
                source.slice(value.headSpan!.start.offset, value.headSpan!.end.offset),
                String.raw`"tag😀"\HEAD\@{role:string = "café"}:node`,
            );
            const role = value.attributes[0]!.entries.get('role')!;
            assert.strictEqual(
                source.slice(role.span!.start.offset, role.span!.end.offset),
                'role:string = "café"',
            );
            assert.strictEqual(
                source.slice(value.span.start.offset, value.span.end.offset),
                String.raw`<"tag😀"\HEAD\@{role:string = "café"}:node("child")>`,
            );
        });

        it('should reject duplicate structural identities across attribute-entry and node heads', () => {
            const tokens = tokenize(String.raw`<tag\same\@{source\same\ = "user"}>`).tokens;
            const result = parse(tokens);

            assert.ok(result.errors.some(error => error.code === 'DUPLICATE_STRUCTURAL_IDENTITY'));
        });

        it('should reject duplicate structural identities document-wide', () => {
            const tokens = tokenize(String.raw`a\A1\ = 1
b = [\A1\ = 2]`).tokens;
            const result = parse(tokens);

            assert.ok(result.errors.some(error => error.code === 'DUPLICATE_STRUCTURAL_IDENTITY'));
        });

        it('should reject structural identity after attributes', () => {
            const tokens = tokenize(String.raw`age@{source = "user"}\A1\:int32 = 42`).tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should reject structural identity as a standalone scalar value', () => {
            const tokens = tokenize('id = \\A1\\').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should keep structural identity syntax literal inside quoted strings', () => {
            const tokens = tokenize(String.raw`id = "\\A1\\"`).tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'StringLiteral');
            if (value.type !== 'StringLiteral') assert.fail('Expected StringLiteral');
            assert.strictEqual(value.value, '\\A1\\');
        });

        it('should parse quoted top-level key', () => {
            const tokens = tokenize('"a.b" = 2').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.key, 'a.b');
        });

        it('should parse underscore-prefixed bare top-level keys', () => {
            const tokens = tokenize('_hello = 2').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.key, '_hello');
        });

        it('should parse empty quoted top-level key', () => {
            const tokens = tokenize('"" = 2').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
        });

        it('should preserve structured header bindings with quoted keys, datatypes, attributes, and nested values', () => {
            const tokens = tokenize([
                'aeon:header = {',
                '  \':\' = "hello"',
                '  mode:number = "strict"',
                '  a = { c:n = 0 }',
                '  b@{a:n = 2} = 2',
                '  n:list = [<a(<a(<a@{g:string = "h"}()>)>)>]',
                '}',
            ].join('\n')).tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.document?.header);

            const header = result.document!.header!;
            assert.strictEqual(header.bindings.length, 5);
            assert.strictEqual(header.bindings[0]!.key, ':');
            assert.strictEqual(header.bindings[1]!.key, 'mode');
            assert.strictEqual(header.bindings[1]!.datatype?.name, 'number');
            assert.strictEqual(header.bindings[2]!.value.type, 'ObjectNode');
            assert.strictEqual(header.bindings[3]!.attributes.length, 1);
            assert.strictEqual(header.bindings[4]!.value.type, 'ListNode');
        });

        it('should admit named node bindings in the structured header', () => {
            const result = parse(tokenize('aeon:header = { <extra("note")> }\n<extra("body")>').tokens);
            assert.deepEqual(result.errors, []);
            assert.deepEqual(result.document!.header!.bindings.map(binding => binding.key), ['extra']);
            assert.strictEqual(result.document!.header!.bindings[0]!.value.type, 'NodeLiteral');
            assert.deepEqual(result.document!.bindings.map(binding => binding.key), ['extra']);

            const duplicate = parse(tokenize('aeon:header = { <extra>, extra = 1 }').tokens);
            assert.equal(duplicate.errors[0]?.code, 'DUPLICATE_KEY');
        });

        it('should parse contiguous shorthand header bindings before body bindings', () => {
            const tokens = tokenize([
                'aeon:mode = "strict"',
                'aeon:profile = "aeon.gp.profile.v1"',
                'app = 1',
            ].join('\n')).tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.document?.header);
            assert.strictEqual(result.document!.header!.bindings.length, 2);
            assert.strictEqual(result.document!.bindings[0]!.key, 'app');
        });

        it('should reject structured headers that appear after body bindings', () => {
            const tokens = tokenize([
                'app = 1',
                'aeon:header = {',
                '  mode = "strict"',
                '}',
            ].join('\n')).tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
            assert.match(result.errors[0]!.message, /Structured headers must precede body bindings/);
        });

        it('should reject backtick-quoted key', () => {
            const tokens = tokenize('`a` = 2').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should parse generic typed binding in core v1', () => {
            const tokens = tokenize('coords:tuple<int32, int32> = (1, 2)').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const datatype = result.document!.bindings[0]!.datatype;
            assert.ok(datatype);
            assert.strictEqual(datatype!.name, 'tuple');
            assert.deepStrictEqual(datatype!.genericArgs, ['int32', 'int32']);
        });

        it('should parse parameterized object and node binding claims in core v1', () => {
            const tokens = tokenize([
                'scores:object<number> = { alice:number = 10 }',
                '<html:node<html>>',
                '<tag:node<node>>',
                'missing:null<number> = !none',
                'bad:nan<number> = NaN',
                'fast:infinity<speedofmass> = Infinity',
            ].join('\n')).tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.datatype?.name, 'object');
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype?.genericArgs, ['number']);
            assert.strictEqual(result.document!.bindings[1]!.value.type, 'NodeLiteral');
            const node1 = result.document!.bindings[1]!.value;
            assert.ok(node1.type === 'NodeLiteral');
            assert.deepStrictEqual(node1.datatype?.genericArgs, ['html']);
            assert.strictEqual(result.document!.bindings[2]!.value.type, 'NodeLiteral');
            const node2 = result.document!.bindings[2]!.value;
            assert.ok(node2.type === 'NodeLiteral');
            assert.deepStrictEqual(node2.datatype?.genericArgs, ['node']);
            assert.strictEqual(result.document!.bindings[3]!.datatype?.name, 'null');
            assert.deepStrictEqual(result.document!.bindings[3]!.datatype?.genericArgs, ['number']);
            assert.strictEqual(result.document!.bindings[4]!.datatype?.name, 'nan');
            assert.deepStrictEqual(result.document!.bindings[4]!.datatype?.genericArgs, ['number']);
            assert.strictEqual(result.document!.bindings[5]!.datatype?.name, 'infinity');
            assert.deepStrictEqual(result.document!.bindings[5]!.datatype?.genericArgs, ['speedofmass']);
        });

        it('should preserve reserved child datatype claims on ordinary node bindings', () => {
            const tokens = tokenize('<tag:node<string>>').tokens;
            const result = parse(tokens);

            assert.deepStrictEqual(result.errors, []);
            const node = result.document!.bindings[0]!.value;
            assert.ok(node.type === 'NodeLiteral');
            assert.deepStrictEqual(node.datatype?.genericArgs, ['string']);
        });

        it('should parse node<T> on node heads', () => {
            const tokens = tokenize('<title:node<string>("Hello")>').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const node = result.document!.bindings[0]!.value;
            assert.strictEqual(node.type, 'NodeLiteral');
            assert.strictEqual(node.datatype?.name, 'node');
            assert.deepStrictEqual(node.datatype?.genericArgs, ['string']);
        });

        it('should parse generic args on attribute type in core v1', () => {
            const tokens = tokenize('value@{meta:pair<int32, string> = "ok"} = 1').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const attr = result.document!.bindings[0]!.attributes[0]!;
            const entry = attr.entries.get('meta');
            assert.ok(entry);
            assert.ok(entry!.datatype);
            assert.strictEqual(entry!.datatype!.name, 'pair');
            assert.deepStrictEqual(entry!.datatype!.genericArgs, ['int32', 'string']);
        });

        it('should parse binding-attached attributes on list-valued bindings', () => {
            const tokens = tokenize('a@{b=1} = [0]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.attributes.length, 1);
        });

        it('should report duplicate attribute keys', () => {
            const tokens = tokenize('a@{x = 1, x = 2} = 3').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'DUPLICATE_KEY');
            assert.match(result.errors[0]!.message, /Duplicate key: 'x'/);
        });

        it('should reject repeated binding attribute blocks', () => {
            const tokens = tokenize('a@{unit:n=3}@{precision:n=2}:n = 3').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should reject postfix literal attributes', () => {
            const tokens = tokenize('a = [0]@{b=2}').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
        });

        it('should parse nested binding attributes inside containers', () => {
            const tokens = tokenize('a = [{x@{b=0}=1}]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const list = result.document!.bindings[0]!.value;
            if (list.type !== 'ListNode') {
                assert.fail(`Expected ListNode, got ${list.type}`);
            }
            const obj = list.elements[0]!;
            if (obj.type !== 'ObjectNode') {
                assert.fail(`Expected ObjectNode, got ${obj.type}`);
            }
            assert.strictEqual(obj.bindings[0]!.attributes.length, 1);
        });

        it('should parse generic type syntax as baseline core v1', () => {
            const tokens = tokenize('coords:tuple<int32, int32> = [1, 2]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
        });

        it('should parse nested generic type arguments', () => {
            const tokens = tokenize('t:tuple<tuple<n, n>, tuple<n, n>, tuple<n, n>> = ((1,2),(1,2),(1,2))').tokens;
            const result = parse(tokens, { maxGenericDepth: 8 });

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(
                result.document!.bindings[0]!.datatype!.genericArgs,
                ['tuple<n, n>', 'tuple<n, n>', 'tuple<n, n>']
            );
        });

        it('should enforce max_generic_depth for nested generic type arguments', () => {
            const tokens = tokenize('t:tuple<tuple<tuple<n, n>, n>, n> = (((1,2),3),4)').tokens;
            const result = parse(tokens, { maxGenericDepth: 1 });

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'GENERIC_DEPTH_EXCEEDED');
        });

        it('should allow nested generic type arguments at maxGenericDepth', () => {
            const tokens = tokenize('t:tuple<tuple<n, n>, tuple<n, n>> = ((1,2),(1,2))').tokens;
            const result = parse(tokens, { maxGenericDepth: 1 });

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype!.genericArgs, ['tuple<n, n>', 'tuple<n, n>']);
        });

        it('should enforce max_generic_arguments independently from generic depth', () => {
            const tokens = tokenize('t:tuple<n, n, n> = (1,2,3)').tokens;
            const result = parse(tokens, { maxGenericArguments: 2 });

            assert.strictEqual(result.errors[0]!.code, 'GENERIC_ARGUMENTS_EXCEEDED');
        });

        it('should enforce aggregate max_datatype_components', () => {
            const tokens = tokenize('t:tuple<n, n> = (1,2)').tokens;
            const result = parse(tokens, { maxDatatypeComponents: 2 });

            assert.strictEqual(result.errors[0]!.code, 'DATATYPE_COMPONENTS_EXCEEDED');
        });

        it('should reject malformed generic argument lists in core v1', () => {
            const tokens = tokenize('coords:tuple<, int32> = [1, 2]').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should reject empty generic argument lists in core v1', () => {
            const tokens = tokenize('coords:tuple<> = [1, 2]').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should reject trailing commas in generic argument lists in core v1', () => {
            const tokens = tokenize('coords:tuple<int32,> = [1, 2]').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });
    });

    describe('object bindings', () => {
        it('should parse empty object', () => {
            const tokens = tokenize('config = {}').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.document);
            assert.strictEqual(result.document.bindings[0]!.value.type, 'ObjectNode');
        });

        it('should parse object with single key', () => {
            const tokens = tokenize('user = { name = "Pat" }').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.ok(result.document);
            const obj = result.document.bindings[0]!.value;
            assert.strictEqual(obj.type, 'ObjectNode');
            if (obj.type === 'ObjectNode') {
                assert.strictEqual(obj.bindings.length, 1);
                assert.strictEqual(obj.bindings[0]!.key, 'name');
            }
        });

        it('should parse object with multiple keys', () => {
            const tokens = tokenize('user = { name = "Pat", age = 49 }').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const obj = result.document!.bindings[0]!.value;
            if (obj.type === 'ObjectNode') {
                assert.strictEqual(obj.bindings.length, 2);
            }
        });

        it('should reject space-only object binding separation', () => {
            const tokens = tokenize('user = { name = "Pat" age = 49 }').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should parse quoted object key', () => {
            const tokens = tokenize('obj = { "a.b" = 1 }').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const obj = result.document!.bindings[0]!.value;
            assert.strictEqual(obj.type, 'ObjectNode');
            if (obj.type === 'ObjectNode') {
                assert.strictEqual(obj.bindings[0]!.key, 'a.b');
            }
        });

        it('should parse empty quoted object key', () => {
            const tokens = tokenize('obj = { "" = 1 }').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
        });

        it('should parse nested objects', () => {
            const tokens = tokenize('config = { db = { host = "localhost" } }').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const outer = result.document!.bindings[0]!.value;
            assert.strictEqual(outer.type, 'ObjectNode');
            if (outer.type === 'ObjectNode') {
                const inner = outer.bindings[0]!.value;
                assert.strictEqual(inner.type, 'ObjectNode');
            }
        });
    });

    describe('list bindings', () => {
        it('should parse empty list', () => {
            const tokens = tokenize('items = []').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.value.type, 'ListNode');
        });

        it('should parse list with elements', () => {
            const tokens = tokenize('numbers = [1, 2, 3]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const list = result.document!.bindings[0]!.value;
            if (list.type === 'ListNode') {
                assert.strictEqual(list.elements.length, 3);
            }
        });

        it('should parse nested list', () => {
            const tokens = tokenize('matrix = [[1, 2], [3, 4]]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const outer = result.document!.bindings[0]!.value;
            if (outer.type === 'ListNode') {
                assert.strictEqual(outer.elements.length, 2);
                assert.strictEqual(outer.elements[0]!.type, 'ListNode');
            }
        });

        it('should parse mixed list', () => {
            const tokens = tokenize('mixed = [1, "two", true]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const list = result.document!.bindings[0]!.value;
            if (list.type === 'ListNode') {
                assert.strictEqual(list.elements[0]!.type, 'NumberLiteral');
                assert.strictEqual(list.elements[1]!.type, 'StringLiteral');
                assert.strictEqual(list.elements[2]!.type, 'BooleanLiteral');
            }
        });

        it('should parse tuple literal in core v1', () => {
            const tokens = tokenize('pair = (1, 2)').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const tuple = result.document!.bindings[0]!.value;
            assert.strictEqual(tuple.type, 'TupleLiteral');
            if (tuple.type === 'TupleLiteral') {
                assert.strictEqual(tuple.elements.length, 2);
            }
        });

        it('should parse tuple literal as baseline core v1', () => {
            const tokens = tokenize('pair = (1, 2)').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
        });
    });

    describe('reference bindings', () => {
        it('should parse clone reference', () => {
            const tokens = tokenize('a = 1\nb = ~a').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[1]!.value.type, 'CloneReference');
        });

        it('should parse pointer reference', () => {
            const tokens = tokenize('a = 1\nb = ~>a').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[1]!.value.type, 'PointerReference');
        });

        it('should parse dotted reference path', () => {
            const tokens = tokenize('config = { db = { host = "localhost" } }\ndbHost = ~config.db.host').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const ref = result.document!.bindings[1]!.value;
            if (ref.type === 'CloneReference') {
                assert.deepStrictEqual(ref.path, ['config', 'db', 'host']);
            }
        });

        it('should parse indexed reference path in core v1', () => {
            const tokens = tokenize('coords = [10, 20]\nsecond = ~coords[1]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const ref = result.document!.bindings[1]!.value;
            if (ref.type === 'CloneReference') {
                assert.deepStrictEqual(ref.path, ['coords', 1]);
            } else {
                assert.fail(`Expected CloneReference, got ${ref.type}`);
            }
        });

        it('should parse root-qualified reference path in core v1', () => {
            const tokens = tokenize('a = { b = 1 }\nv = ~$.a.b').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const ref = result.document!.bindings[1]!.value;
            if (ref.type === 'CloneReference') {
                assert.deepStrictEqual(ref.path, ['a', 'b']);
            } else {
                assert.fail(`Expected CloneReference, got ${ref.type}`);
            }
        });

        it('should parse quoted bracket segment in reference path', () => {
            const tokens = tokenize('"a.b" = 2\nv = ~$.["a.b"]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const ref = result.document!.bindings[1]!.value;
            if (ref.type === 'CloneReference') {
                assert.deepStrictEqual(ref.path, ['a.b']);
            } else {
                assert.fail(`Expected CloneReference, got ${ref.type}`);
            }
        });

        it('should reject quoted root-member traversal without an explicit dot after $', () => {
            const tokens = tokenize('"a.b" = 2\nv = ~$["a.b"]').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should parse quoted member traversal without an explicit root marker', () => {
            const tokens = tokenize('"a.b" = 2\nv = ~["a.b"]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const ref = result.document!.bindings[1]!.value;
            if (ref.type === 'CloneReference') {
                assert.deepStrictEqual(ref.path, ['a.b']);
            } else {
                assert.fail(`Expected CloneReference, got ${ref.type}`);
            }
        });

        it('should parse quoted root-member traversal with an explicit dot after $', () => {
            const tokens = tokenize('"a.b" = 2\nv = ~$.["a.b"]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const ref = result.document!.bindings[1]!.value;
            if (ref.type === 'CloneReference') {
                assert.deepStrictEqual(ref.path, ['a.b']);
            } else {
                assert.fail(`Expected CloneReference, got ${ref.type}`);
            }
        });

        it('should parse attribute segments in reference path', () => {
            const tokens = tokenize('a = 1\nv = ~a.@.meta.@.["x.y"]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const ref = result.document!.bindings[1]!.value;
            if (ref.type === 'CloneReference') {
                assert.deepStrictEqual(ref.path, ['a', { type: 'attr', key: 'meta' }, { type: 'attr', key: 'x.y' }]);
            } else {
                assert.fail(`Expected CloneReference, got ${ref.type}`);
            }
        });

        it('should parse empty quoted bracket segment in reference path', () => {
            const tokens = tokenize('a = 1\nv = ~[""]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
        });

        it('should parse empty quoted attribute segment in reference path', () => {
            const tokens = tokenize('a@{meta = 1} = 0\nv = ~a.@.[""]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
        });

        it('should parse quoted bracket member segment after dot in reference path', () => {
            const tokens = tokenize('a = { "b.c" = 1 }\nv = ~a.["b.c"]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const ref = result.document!.bindings[1]!.value;
            if (ref.type === 'CloneReference') {
                assert.deepStrictEqual(ref.path, ['a', 'b.c']);
            } else {
                assert.fail(`Expected CloneReference, got ${ref.type}`);
            }
        });

        it('should parse empty quoted bracket member segment after dot in reference path', () => {
            const tokens = tokenize('a = 1\nv = ~a.[""]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
        });

        it('should parse quoted bracket member segment after attribute selector in reference path', () => {
            const tokens = tokenize('a@{meta = { "x.y" = 1 }} = 0\nv = ~a.@.meta.["x.y"]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const ref = result.document!.bindings[1]!.value;
            if (ref.type === 'CloneReference') {
                assert.deepStrictEqual(ref.path, ['a', { type: 'attr', key: 'meta' }, 'x.y']);
            } else {
                assert.fail(`Expected CloneReference, got ${ref.type}`);
            }
        });
    });

    describe('integrity envelope', () => {
        it('should parse close:envelope binding as a typed binding', () => {
            const tokens = tokenize('close:envelope = { canonical_hash_alg = "sha-256" }').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.key, 'close');
            assert.strictEqual(result.document!.bindings[0]!.datatype?.name, 'envelope');
        });
    });

    describe('special literals', () => {
        it('should parse hex literal', () => {
            const tokens = tokenize('color = #FF00AA').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.value.type, 'HexLiteral');
        });

        it('should parse date literal', () => {
            const tokens = tokenize('birthday = 2025-01-01').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.value.type, 'DateLiteral');
        });

        it('should parse datetime literal', () => {
            const tokens = tokenize('created = 2025-01-01T10:00:00Z').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.value.type, 'DateTimeLiteral');
        });

        it('should parse time literal', () => {
            const tokens = tokenize('opens = 09:30:00').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.value.type, 'TimeLiteral');
        });

        it('should parse time literal with timezone offset', () => {
            const tokens = tokenize('opens = 09:30:00+02:40').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.value.type, 'TimeLiteral');
        });

        it('should parse separator literal', () => {
            const tokens = tokenize('size:dim["x"] = ^300x250').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.value.type, 'SeparatorLiteral');
        });

        it('should parse SANSA address literals', () => {
            const tokens = tokenize('address:sansa = $.inventory.items[2].sku').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'SansaAddressLiteral');
            if (value.type !== 'SansaAddressLiteral') assert.fail('Expected SansaAddressLiteral');
            assert.strictEqual(value.canonical, '$.inventory.items[2].sku');
            assert.strictEqual(value.address.selectors.length, 4);
        });

        it('should parse contextual SANSA address literals', () => {
            const tokens = tokenize('address:sansa = ?.name').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'SansaAddressLiteral');
            if (value.type !== 'SansaAddressLiteral') assert.fail('Expected SansaAddressLiteral');
            assert.strictEqual(value.canonical, '?.name');
            assert.strictEqual(value.address.root.kind, 'contextual');
        });

        it('should parse rich SANSA selector literals as one address', () => {
            const tokens = tokenize('address:sansa = $.items.*#text%stringLiteral.("item?*")').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'SansaAddressLiteral');
            if (value.type !== 'SansaAddressLiteral') assert.fail('Expected SansaAddressLiteral');
            assert.strictEqual(value.canonical, '$.items.*#text%stringLiteral.("item?*")');
            assert.strictEqual(value.address.selectors.length, 5);
        });

        it('should parse escaped SANSA name-pattern wildcard literals', () => {
            const tokens = tokenize('address:sansa = $.items.("item\\\\*")').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'SansaAddressLiteral');
            if (value.type !== 'SansaAddressLiteral') assert.fail('Expected SansaAddressLiteral');
            assert.strictEqual(value.canonical, '$.items.("item\\\\*")');
        });

        it('should parse SANSA parent and position range selector literals', () => {
            const tokens = tokenize(
                [
                    'parent:sansa = $.items[1].^.sku',
                    'bounded:sansa = $.items[0..1]',
                    'openEnd:sansa = $.items[1..]',
                    'openStart:sansa = $.items[..1]',
                    'max:sansa = $.items[999999]',
                ].join('\n')
            ).tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const values = result.document!.bindings.map((binding) => binding.value);
            assert.deepStrictEqual(
                values.map((value) => value.type),
                ['SansaAddressLiteral', 'SansaAddressLiteral', 'SansaAddressLiteral', 'SansaAddressLiteral', 'SansaAddressLiteral']
            );
            assert.deepStrictEqual(
                values.map((value) => value.type === 'SansaAddressLiteral' ? value.canonical : ''),
                ['$.items[1].^.sku', '$.items[0..1]', '$.items[1..]', '$.items[..1]', '$.items[999999]']
            );
        });

        it('should reject SANSA position indexes above the local configured limit', () => {
            const tokens = tokenize('tooHigh:sansa = $.items[1000000]').tokens;
            const result = parse(tokens);

            assert.deepStrictEqual(result.document?.bindings ?? [], []);
            assert.strictEqual(result.errors.length, 1);
            assert.match(result.errors[0]!.message, /less than or equal to 999999/);
        });

        it('should parse AEON-compatible qualified SANSA address literals', () => {
            const tokens = tokenize('address:sansa = $.path:tuple<x><y>').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'SansaAddressLiteral');
            if (value.type !== 'SansaAddressLiteral') assert.fail('Expected SansaAddressLiteral');
            const expression = value.address.qualifierExpression;
            assert.ok(expression);
            assert.strictEqual(expression.terms[0]!.name, 'tuple');
            assert.strictEqual(expression.terms[0]!.parameterGroups.length, 2);
        });

        it('should parse AEON separator and radix SANSA qualifiers', () => {
            const tokens = tokenize('a:sansa = $.field:sep["."]\nb:sansa = $.bits:radix[16]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.value.type, 'SansaAddressLiteral');
            assert.strictEqual(result.document!.bindings[1]!.value.type, 'SansaAddressLiteral');
        });

        it('should transport SANSA-qualified address forms outside AEON internal interpretation', () => {
            const tokens = tokenize('address:sansa = $.inventory:csv[","]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'SansaAddressLiteral');
            if (value.type !== 'SansaAddressLiteral') assert.fail('Expected SansaAddressLiteral');
            assert.strictEqual(value.canonical, '$.inventory:csv[","]');
        });

        it('should transport SANSA qualifiers that combine parameters and arguments', () => {
            const tokens = tokenize('address:sansa = $.value:type<type>["arg"]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'SansaAddressLiteral');
            if (value.type !== 'SansaAddressLiteral') assert.fail('Expected SansaAddressLiteral');
            assert.strictEqual(value.canonical, '$.value:type<type>["arg"]');
        });

        it('should parse SANSA address literals before comments and inside containers', () => {
            const tokens = tokenize([
                'a:sansa = $.name/* block */',
                'b:sansa = $.name// line',
                'c:list = [$.name]',
                '<tag:node($.name)>',
                'e:tuple = ($.name)',
            ].join('\n')).tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.value.type, 'SansaAddressLiteral');
            assert.strictEqual(result.document!.bindings[1]!.value.type, 'SansaAddressLiteral');

            const list = result.document!.bindings[2]!.value;
            assert.strictEqual(list.type, 'ListNode');
            if (list.type !== 'ListNode') assert.fail('Expected ListNode');
            assert.strictEqual(list.elements[0]!.type, 'SansaAddressLiteral');

            const node = result.document!.bindings[3]!.value;
            assert.strictEqual(node.type, 'NodeLiteral');
            if (node.type !== 'NodeLiteral') assert.fail('Expected NodeLiteral');
            assert.strictEqual(node.children[0]!.type, 'SansaAddressLiteral');

            const tuple = result.document!.bindings[4]!.value;
            assert.strictEqual(tuple.type, 'TupleLiteral');
            if (tuple.type !== 'TupleLiteral') assert.fail('Expected TupleLiteral');
            assert.strictEqual(tuple.elements[0]!.type, 'SansaAddressLiteral');
        });

        it('should reject bare caret when a separator literal payload is split by newline', () => {
            const tokens = tokenize('a =\n^\n0.0').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
            assert.match(result.errors[0]!.message, /Separator literals must contain a payload/);
        });

        it('should parse infinity literals', () => {
            const tokens = tokenize('top = Infinity\nbottom = -Infinity').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.value.type, 'InfinityLiteral');
            assert.strictEqual(result.document!.bindings[1]!.value.type, 'InfinityLiteral');
        });

        it('should parse nan literals', () => {
            const tokens = tokenize('top = NaN\nbottom = -NaN').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.value.type, 'NaNLiteral');
            assert.strictEqual(result.document!.bindings[1]!.value.type, 'NaNLiteral');
        });

        it('should parse reserved and reason-bearing null literals', () => {
            const tokens = tokenize('top = !none\nbottom = !"postponed"').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.value.type, 'NullLiteral');
            assert.strictEqual((result.document!.bindings[0]!.value as { mode: string }).mode, 'reserved');
            assert.strictEqual(result.document!.bindings[1]!.value.type, 'NullLiteral');
            assert.strictEqual((result.document!.bindings[1]!.value as { mode: string }).mode, 'reason');
        });

        it('should accept notSet as a reserved null sentinel', () => {
            const tokens = tokenize('value = !notSet').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.value.type, 'NullLiteral');
            assert.strictEqual((result.document!.bindings[0]!.value as { mode: string }).mode, 'reserved');
            assert.strictEqual((result.document!.bindings[0]!.value as { value: string }).value, 'notSet');
        });

        it('should reject colliding null reasons', () => {
            const tokens = tokenize('value = !"none"').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'INVALID_NULL_REASON_COLLISION');
        });

        it('should parse nested attribute heads when maxAttributeDepth allows it', () => {
            const tokens = tokenize('f@{ns@{origin:string = "core"}:string = "aeon"}:string = "fractal"').tokens;
            const result = parse(tokens, { maxAttributeDepth: 8 });

            assert.strictEqual(result.errors.length, 0);
            const binding = result.document!.bindings[0]!;
            const attr = binding.attributes[0]!;
            const entry = attr.entries.get('ns');
            assert.ok(entry);
            assert.strictEqual(entry?.attributes.length, 1);
            assert.ok(entry?.attributes[0]?.entries.has('origin'));
        });

        it('should reject repeated attribute heads on an attribute entry', () => {
            const tokens = tokenize('f@{ns@{y=1}@{z=2} = "aeon"} = "fractal"').tokens;
            const result = parse(tokens, { maxAttributeDepth: 8 });

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
            assert.match(result.errors[0]!.message, /Only one attribute block/);
        });

        it('should enforce max_attribute_depth for nested attribute heads', () => {
            const tokens = tokenize('f@{ns@{origin:string = "core"}:string = "aeon"}:string = "fractal"').tokens;
            const result = parse(tokens, { maxAttributeDepth: 1 });

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'ATTRIBUTE_DEPTH_EXCEEDED');
        });

        it('should keep quoted separator segments intact', () => {
            const tokens = tokenize('line:sep["|"] = ^"hello world"|"this, [is] fine"').tokens;
            const result = parse(tokens, { maxSeparatorDepth: 8 });

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'SeparatorLiteral');
            if (value.type === 'SeparatorLiteral') {
                assert.strictEqual(value.value, '"hello world"|"this, [is] fine"');
            }
        });

        it('should allow semicolon inside raw separator literal payload', () => {
            const tokens = tokenize('line:sep["|"] = ^0|0|0;0|0').tokens;
            const result = parse(tokens, { maxSeparatorDepth: 8 });

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'SeparatorLiteral');
            if (value.type === 'SeparatorLiteral') {
                assert.strictEqual(value.value, '0|0|0;0|0');
            }
        });

        it('should parse ordered string clarifiers', () => {
            const tokens = tokenize('matrix:grid["|", "x"] = 1').tokens;
            const result = parse(tokens, { maxSeparatorDepth: 8 });

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype!.clarifiers, ['|', 'x']);
        });

        it('should parse symbol clarifier strings', () => {
            const tokens = tokenize('matrix:grid["|", "<"] = 1').tokens;
            const result = parse(tokens, { maxSeparatorDepth: 8 });

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype!.clarifiers, ['|', '<']);
        });

        it('should parse caret clarifier strings', () => {
            const tokens = tokenize('matrix:grid["^"] = ^a^b').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype!.clarifiers, ['^']);
        });

        it('should reject unquoted bracket clarifier values', () => {
            const tokens = tokenize('x:sep[[] = ^1').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should reject unquoted comma clarifier values', () => {
            const tokens = tokenize('x:sep[,] = ^1').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should allow quoted semicolon clarifier strings', () => {
            const tokens = tokenize('x:t[";"] = ^1').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype!.clarifiers, [';']);
        });

        it('should allow quoted slash clarifier strings', () => {
            const tokens = tokenize('x:sep["/"] = ^1').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype!.clarifiers, ['/']);
        });

        it('should reject raw slash characters inside separator payloads', () => {
            const tokens = tokenize('x:t[|] = ^root/main').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should reject unquoted identifier clarifier values', () => {
            const tokens = tokenize('x:sep[ab] = ^1').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should accept numeric clarifier values', () => {
            const tokens = tokenize('x:t[2] = ^a2b').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype!.clarifiers.map(value => typeof value === 'object' ? value.value : value), ['2']);
        });

        it('should enforce max_clarifier_values policy', () => {
            const tokens = tokenize('matrix:grid["|", ">"] = 1').tokens;
            const result = parse(tokens, { maxClarifierValues: 1 });

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'CLARIFIER_VALUES_EXCEEDED');
        });

        it('should reject repeated clarifier brackets', () => {
            const tokens = tokenize('badSepType1:matrix[","][","] = ^1,2,3;4,5,6').tokens;
            const result = parse(tokens, { maxSeparatorDepth: 1 });

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should parse radix base brackets', () => {
            const tokens = tokenize('mask:radix[10] = %19').tokens;
            const result = parse(tokens, { maxSeparatorDepth: 8 });

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.datatype!.name, 'radix');
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype!.clarifiers.map(value => typeof value === 'object' ? value.value : value), ['10']);
        });

        it('should treat uppercase Radix brackets as custom datatype clarifiers', () => {
            const tokens = tokenize('mask:Radix[10] = %19').tokens;
            const result = parse(tokens, { maxSeparatorDepth: 8 });

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.datatype!.name, 'Radix');
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype!.clarifiers.map(value => typeof value === 'object' ? value.value : value), ['10']);
        });

        it('should reject a literal as a radix generic argument', () => {
            const tokens = tokenize('mask:radix<10> = %19').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should parse radix clarifier values outside 2..64 for validation layers', () => {
            const tokens = tokenize('mask:radix[65] = %19').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype!.clarifiers.map(value => typeof value === 'object' ? value.value : value), ['65']);
        });

        it('should reject empty radix base brackets', () => {
            const tokens = tokenize('mask:radix[] = %19').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should reject radix base brackets with leading zeroes', () => {
            const tokens = tokenize('mask:radix[03] = %19').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should reject non-decimal radix base brackets', () => {
            const tokens = tokenize('mask:radix[a] = %19').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should reject extra radix brackets after the base specifier', () => {
            const tokens = tokenize('mask:radix[2][2] = %19').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should preserve generics on reserved scalar datatypes', () => {
            const tokens = tokenize('a:n<string> = 3').tokens;
            const result = parse(tokens);

            assert.deepStrictEqual(result.errors, []);
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype!.genericArgs, ['string']);
        });

        it('should preserve generics on reserved boolean datatypes', () => {
            const tokens = tokenize('b:boolean<toggle> = true').tokens;
            const result = parse(tokens);

            assert.deepStrictEqual(result.errors, []);
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype!.genericArgs, ['toggle']);
        });

        it('should preserve clarifiers on reserved scalar datatypes without assigning meaning', () => {
            const tokens = tokenize('b:string[333] = "hello world"').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype!.clarifiers.map(value => typeof value === 'object' ? value.value : value), ['333']);
        });

        it('should preserve clarifiers on fixed-base radix aliases without assigning meaning', () => {
            const tokens = tokenize('r:radix2[4] = %111').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype!.clarifiers.map(value => typeof value === 'object' ? value.value : value), ['4']);
        });

        it('should preserve clarifiers on compact reserved aliases', () => {
            const tokens = tokenize('a:n[10] = 22').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            assert.strictEqual(result.document!.bindings[0]!.datatype!.name, 'n');
            assert.deepStrictEqual(result.document!.bindings[0]!.datatype!.clarifiers.map(value => typeof value === 'object' ? value.value : value), ['10']);
        });
    });

    // ============================================
    // ERROR CASE TESTS
    // ============================================

    describe('syntax errors', () => {
        it('should error on missing equals', () => {
            const tokens = tokenize('name "Patrik"').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should error on missing value', () => {
            const tokens = tokenize('name =').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
        });

        it('should reject unresolved asterisk-delimited preprocessor placeholders', () => {
            const tokens = tokenize('password = *secret-key*').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should error on unterminated object', () => {
            const tokens = tokenize('config = { name = "test"').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should error on unterminated list', () => {
            const tokens = tokenize('items = [1, 2, 3').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
        });
    });

    describe('duplicate key errors', () => {
        it('should error on duplicate key at the top level', () => {
            const tokens = tokenize('a = 1\na = 2').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'DUPLICATE_KEY');
        });

        it('should report canonical paths for duplicate quoted top-level keys', () => {
            const tokens = tokenize('"a.b" = 1\n"a.b" = 2').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'DUPLICATE_KEY');
            assert.strictEqual((result.errors[0] as { path?: string }).path, '$.["a.b"]');
        });

        it('should error on duplicate key in object', () => {
            const tokens = tokenize('config = { a = 1, a = 2 }').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'DUPLICATE_KEY');
        });

        it('should allow same key in different objects', () => {
            const tokens = tokenize('a = { x = 1 }\nb = { x = 2 }').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
        });

        it('should reject floating object attributes', () => {
            const tokens = tokenize('x = { @{meta=1} k = 2 }').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
            assert.match(result.errors[0]!.message, /Object attributes must be attached/);
        });
    });

    describe('node syntax', () => {
        it('should reject invalid non-introducer node syntax', () => {
            const tokens = tokenize('item = tag < ("x")').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('recovers past malformed node openings with bounded token reads', () => {
            for (const openerCount of [16, 64]) {
                const { tokens } = tokenize('<\n'.repeat(openerCount) + 'after = 1');
                let openerReads = 0;
                const observed = tokens.map((token) => token.value === '<' ? {
                    ...token,
                    get type() {
                        openerReads += 1;
                        return token.type;
                    },
                } : token);
                const result = parse(observed, { maxValueNestingDepth: 2 });
                assert.equal(result.errors.length, 1);
                assert.deepEqual(result.document?.bindings.map(binding => binding.key), ['after']);
                assert.ok(openerReads < 10 * openerCount, String(openerReads));
            }
        });

        it('recovers a standalone node whose tag starts on the next line', () => {
            const result = parse(tokenize('broken = nope\n<\n"next">\nafter = 1').tokens);
            assert.equal(result.errors.length, 1);
            assert.deepEqual(result.document?.bindings.map(binding => binding.key), ['next', 'after']);
        });

        it('distinguishes multiline node heads from following typed or attributed bindings during recovery', () => {
            for (const binding of ['good:n = 2', 'good@{x=1} = 2']) {
                const result = parse(tokenize(`broken = nope\n<\n${binding}\nafter = 1`).tokens);
                assert.equal(result.errors.length, 1);
                assert.deepEqual(result.document?.bindings.map(item => item.key), ['good', 'after']);
            }
            for (const head of ['good:node<number>', 'good@{x=1}', 'good@{x=1}:node']) {
                const result = parse(tokenize(`broken = nope\n<\n${head}>\nafter = 1`).tokens);
                assert.equal(result.errors.length, 1);
                assert.deepEqual(result.document?.bindings.map(binding => binding.key), ['good', 'after']);
            }
        });

        it('rejects external bindings and anonymous wrappers around node declarations', () => {
            for (const source of [
                'page:node = <page>',
                'doc = {page = <page>}',
                'host@{page = <page>} = 1',
                'list = [:node = <page>]',
                'list = [@{label = "x"} = <page>]',
            ]) {
                const result = parse(tokenize(source).tokens);
                assert.equal(result.errors[0]?.code, 'SYNTAX_ERROR', source);
                assert.match(result.errors[0]?.message ?? '', /carries its own tag and metadata/, source);
            }
        });

        it('should parse introducer node syntax', () => {
            const tokens = tokenize('<tag("x", ~a)>').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'NodeLiteral');
            if (value.type === 'NodeLiteral') {
                assert.strictEqual(value.tag, 'tag');
                assert.strictEqual(value.children.length, 2);
            }
        });

        it('should parse anonymous typed node children', () => {
            const tokens = tokenize('<page:node(:string = "hello", <tag>, :int32 = 3)>').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'NodeLiteral');
            if (value.type === 'NodeLiteral') {
                assert.strictEqual(value.children[0]!.type, 'TypedValue');
                assert.strictEqual(value.children[1]!.type, 'NodeLiteral');
                assert.strictEqual(value.children[2]!.type, 'TypedValue');
                if (value.children[0]!.type === 'TypedValue') {
                    assert.strictEqual(value.children[0]!.datatype?.name, 'string');
                    assert.strictEqual(value.children[0]!.attributes.length, 0);
                    assert.strictEqual(value.children[0]!.value.type, 'StringLiteral');
                }
                if (value.children[2]!.type === 'TypedValue') {
                    assert.strictEqual(value.children[2]!.datatype?.name, 'int32');
                    assert.strictEqual(value.children[2]!.attributes.length, 0);
                    assert.strictEqual(value.children[2]!.value.type, 'NumberLiteral');
                }
            }
        });

        it('should parse anonymous attributed container values', () => {
            const tokens = tokenize('values:list = [@{unit:string="cm"} = 3, @{unit:string="cm", precision:n=2}:n = 4]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'ListNode');
            if (value.type === 'ListNode') {
                assert.strictEqual(value.elements[0]!.type, 'TypedValue');
                assert.strictEqual(value.elements[1]!.type, 'TypedValue');
                if (value.elements[0]!.type === 'TypedValue') {
                    assert.strictEqual(value.elements[0]!.datatype, null);
                    assert.strictEqual(value.elements[0]!.attributes.length, 1);
                }
                if (value.elements[1]!.type === 'TypedValue') {
                    assert.strictEqual(value.elements[1]!.datatype?.name, 'n');
                    assert.strictEqual(value.elements[1]!.attributes.length, 1);
                    assert.strictEqual(value.elements[1]!.attributes[0]!.entries.size, 2);
                }
            }
        });

        it('should reject reserved attribute keys in binding and anonymous heads', () => {
            for (const source of [
                'a@{"@items":n=0}:list = [1]',
                'a:list = [@{"@items":n=0}:n = 4]',
                'a@{"@":n=0} = 1',
                'a@{"__proto__":n=0} = 1',
                'a@{"constructor":n=0} = 1',
                'a@{"prototype":n=0} = 1',
            ]) {
                const result = parse(tokenize(source).tokens);
                assert.ok(result.errors.length > 0, source);
                assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR', source);
                assert.match(result.errors[0]!.message, /Reserved attribute key/, source);
            }
        });

        it('should parse anonymous typed list and tuple elements', () => {
            const tokens = tokenize('values:list = [:int32 = 3, (:float64 = 10.5, :string = "x")]').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'ListNode');
            if (value.type === 'ListNode') {
                assert.strictEqual(value.elements[0]!.type, 'TypedValue');
                assert.strictEqual(value.elements[1]!.type, 'TupleLiteral');
                if (value.elements[1]!.type === 'TupleLiteral') {
                    assert.strictEqual(value.elements[1]!.elements[0]!.type, 'TypedValue');
                    assert.strictEqual(value.elements[1]!.elements[1]!.type, 'TypedValue');
                }
            }
        });

        it('should reject anonymous typed values at root and in objects', () => {
            const root = parse(tokenize(':string = "hello"').tokens);
            assert.ok(root.errors.length > 0);

            const object = parse(tokenize('a:object = { :int32 = 3 }').tokens);
            assert.ok(object.errors.length > 0);
        });

        it('should reject nested anonymous typed values', () => {
            const bindingValue = parse(tokenize('a:n = :n = 3').tokens);
            assert.ok(bindingValue.errors.length > 0);

            const listElement = parse(tokenize('a:list = [:n = :n = 3]').tokens);
            assert.ok(listElement.errors.length > 0);

            const malformedListHead = parse(tokenize('a:list[ :n = :n = 3 ]').tokens);
            assert.ok(malformedListHead.errors.length > 0);

            const malformedListHeadEntry = parse(tokenize('a:list[ n = 3 ]').tokens);
            assert.ok(malformedListHeadEntry.errors.length > 0);

            const malformedListHeadEmptyType = parse(tokenize('a:list[ : = 3 ]').tokens);
            assert.ok(malformedListHeadEmptyType.errors.length > 0);

            const malformedListHeadMissingElement = parse(tokenize('a:list[ = 3 ]').tokens);
            assert.ok(malformedListHeadMissingElement.errors.length > 0);

            const nodeChild = parse(tokenize('<tag:node(:n = :n = 3)>').tokens);
            assert.ok(nodeChild.errors.length > 0);

            const repeatedAttributeBlock = parse(tokenize('a:list = [@{unit:n=3}@{a:n=2}:n = 3]').tokens);
            assert.ok(repeatedAttributeBlock.errors.length > 0);
        });

        it('should reject same-line node children without comma separation', () => {
            const tokens = tokenize('<tag("x" ~a)>').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should parse empty node shorthand', () => {
            const tokens = tokenize('<tag>').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'NodeLiteral');
            if (value.type === 'NodeLiteral') {
                assert.strictEqual(value.tag, 'tag');
                assert.strictEqual(value.children.length, 0);
            }
        });

        it('should parse empty attributed node shorthand', () => {
            const tokens = tokenize('<span@{id="text"}:node>').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'NodeLiteral');
            if (value.type === 'NodeLiteral') {
                assert.strictEqual(value.attributes.length, 1);
                assert.strictEqual(value.datatype?.name, 'node');
                assert.strictEqual(value.children.length, 0);
            }
        });

        it('should reject repeated node head attribute blocks', () => {
            const tokens = tokenize('<span@{id="text"}@{class="body"}:node>').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should reject node syntax without a trailing closing angle', () => {
            const tokens = tokenize('<tag("x")').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.strictEqual(result.errors[0]!.code, 'SYNTAX_ERROR');
        });

        it('should parse node attributes and inline node datatype', () => {
            const tokens = tokenize('<span@{id="text"}:node("hello")>').tokens;
            const result = parse(tokens);

            assert.strictEqual(result.errors.length, 0);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'NodeLiteral');
            if (value.type === 'NodeLiteral') {
                assert.strictEqual(value.attributes.length, 1);
                assert.strictEqual(value.datatype?.name, 'node');
            }
        });

        it('should preserve generics and clarifiers on the same node head', () => {
            const tokens = tokenize('<tag:pair<int32,string>["x"]("x")>').tokens;
            const result = parse(tokens);

            assert.deepStrictEqual(result.errors, []);
            const value = result.document!.bindings[0]!.value;
            assert.strictEqual(value.type, 'NodeLiteral');
            assert.deepStrictEqual(value.datatype?.genericArgs, ['int32', 'string']);
            assert.deepStrictEqual(value.datatype?.clarifiers, ['x']);
        });
    });

    describe('span tracking', () => {
        it('should include span on parse errors', () => {
            const tokens = tokenize('name "missing equals"').tokens;
            const result = parse(tokens);

            assert.ok(result.errors.length > 0);
            assert.ok(result.errors[0]!.span);
            assert.ok(result.errors[0]!.span.start.line >= 1);
        });

        it('should track spans on AST nodes', () => {
            const tokens = tokenize('name = "test"').tokens;
            const result = parse(tokens);

            assert.ok(result.document);
            assert.ok(result.document.bindings[0]!.span);
            assert.strictEqual(result.document.bindings[0]!.span.start.line, 1);
        });
    });
});

describe('Parser (contract)', () => {
    it('parser stub returns null document and empty errors', () => {
        const tokens = tokenize('').tokens;
        const result = parse(tokens);
        // Current parser returns an empty Document (no bindings) rather than null.
        // Assert the current contract: empty document and no errors.
        assert.ok(result.document);
        assert.strictEqual(result.document!.bindings.length, 0);
        assert.strictEqual(result.errors.length, 0);
    });
});

describe('Symbolic literals', () => {
    it('parses decoded symbolic values with their raw spelling', () => {
        const lexed = tokenize('stage:symbol = |this has \\| spaces|');
        assert.deepStrictEqual(lexed.errors, []);
        const result = parse(lexed.tokens);
        assert.deepStrictEqual(result.errors, []);
        const value = result.document?.bindings[0]?.value;
        assert.equal(value?.type, 'SymbolicLiteral');
        if (value?.type === 'SymbolicLiteral') {
            assert.equal(value.value, 'this has | spaces');
            assert.equal(value.raw, '|this has \\| spaces|');
        }
    });
});
