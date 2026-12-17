// SilicTS single-use record calls. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

const source = `
class Entry {
	constructor(public code: int, public label: string) {}
}
function entry(code: int) { return new Entry(code, 'a'); }
function consume(item: Entry) {
	const prev = item.label;
	item.label = 'ab';
	return item.code + item.label.length + prev.length;
}
let mixed = 0;
for (let j = 0; j < 32; j++) mixed += consume(entry(j));
console.log(mixed);
`;

function emitted(text) {
	const { binary, sourceMap } = compileSourceArtifact(text, { fileName: 'temporary.ts', packageVersion: 40 });
	const code = sourceMap.functions.flatMap(f => {
		const start = instructionOffset(binary, f.id);
		return Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => binary[start + 8 * i]);
	});
	return { names: sourceMap.functions.map(f => f.name), code };
}

test('private record producers feed fields straight to the consumer with the old string snapshot', () => {
	const { names, code } = emitted(source);
	assert.deepEqual(names, ['startup']);
	for (const op of [OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET, OP.CALL, OP.SEQ_OP]) assert.ok(!code.includes(op));
	const direct = emitted(source.replace(/function entry.*\n/, '').replace('entry(j)', 'new Entry(j, "test")'));
	assert.deepEqual(direct.names, ['startup']);
	assert.ok(!direct.code.includes(OP.STRUCT_NEW));
	assert.ok(!direct.code.includes(OP.SEQ_OP));
});

test('observable initialization, shared callers, escapes and extra effects keep their owners', () => {
	for (const text of [
		source.replace('string) {}', "string) { console.log('created'); }"),
		source.replace('return new Entry', "console.log('produced'); return new Entry"),
		source.replace('return item.code', "console.log(item.label); return item.code"),
		source.replace('consume(entry(j))', 'consume(saved)').replace('let mixed', 'const saved = entry(5); let mixed'),
		source.replace('const prev', 'if (item.code === 1) throw new Error("stop"); const prev')
	]) assert.ok(emitted(text).names.includes('consume'));
	const three = emitted(source.replace('consume(entry(j))', 'consume(entry(j))+consume(entry(j))+consume(entry(j))'));
	assert.ok(three.names.includes('consume'));
});

test('scalar erasure preserves evaluation, overwritten values and UTF-16 on both executors', t => {
	const dynamic = source.replace('entry(code: int)', 'entry(code: int, text: string)')
		.replace("new Entry(code, 'a')", 'new Entry(code, text)')
		.replace('entry(j)', "entry(j, (j & 1) === 0 ? 'a' : '😀')");
	assert.deepEqual(emitted(dynamic).names, ['startup']);
	const effects = `
		class Part { constructor(public amount:int, public label:string) {} }
		function take(p: Part) {
			const before = p.amount;
			p.amount = p.amount + 1;
			return before * p.amount + p.label.length;
		}
		function next(i:int) { console.log('next', i); return i; }
		function readName(i:int) { console.log('name', i); return 'a'; }
		for (let i = 0; i < 2; ++i) console.log(take(new Part(next(i), readName(i))));
	`;
	// The old field must remain the original byte while the new field
	// wraps before it is widened by the enclosing arithmetic.
	const narrow = `
		class Narrow { constructor(public code:u8, public label:string) {} }
		function consumeNarrow(row:Narrow) {
			const previous = row.code;
			row.code = row.code + 2;
			return previous * 100 + row.code * 10 + row.label.length;
		}
		for (let i = 254; i < 256; ++i) console.log(consumeNarrow(new Narrow(u8(i), 'a')));
	`;
	assert.deepEqual(emitted(narrow).names, ['startup']);
	return compareTyped(t, dynamic + effects + narrow,
		['608', 'next 0', 'name 0', '1', 'next 1', 'name 1', '3', '25401', '25511'], () => {});
});

const staged = `
class Tick { constructor(public code:int, public label:string) {} }
function pack(code:int,label:string) { return new Tick(code,label); }
function take(item:Tick) {
	const alias=item;
	const old=alias.label;
	item.label='xyz';
	alias.code=alias.code+2;
	return old.length*100 + item.code*10 + alias.label.length;
}
function nameFor(i:int): string {
	console.log('input',i);
	return i%2===0 ? '😀' : 'x';
}
let cursor=1;
let total=0;
for(let i=0;i<3;++i) {
	const row=pack(cursor,nameFor(i));
	const view=row;
	++cursor;
	console.log('before',i,cursor);
	const result=take(view);
	console.log('out',result);
	total+=result;
}
console.log(total);
`;
const literal = staged
	.replace('class Tick { constructor(public code:int, public label:string) {} }', 'interface Tick { code:int; label:string; }')
	.replace('return new Tick(code,label);', 'return {code,label};');

test('local const aliases preserve the original input slots for mixed factories and constructors', () => {
	const direct = staged.replace(/function pack.*\n/, '').replace('pack(cursor,nameFor(i))', 'new Tick(cursor,nameFor(i))');
	const shorthand = literal.replace(/function pack.*\n/, '').replace('const row=pack(cursor,nameFor(i));',
		'const code=cursor; const row={code,label:nameFor(i)};');
	for (const text of [staged, direct, literal, shorthand]) {
		const { names, code } = emitted(text.replace('const view=row;', 'const copy=row; const view=copy;'));
		assert.deepEqual(names, ['startup', 'nameFor']);
		for (const op of [OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET, OP.INVOKE, OP.INVOKE_METHOD])
			assert.ok(!code.includes(op));
		assert.equal(code.filter(op => op === OP.CALL).length, 1);
		assert.equal(code.filter(op => op === OP.SEQ_OP).length, 1);
		assert.ok(code.indexOf(OP.CALL) < code.indexOf(OP.LOG));
		assert.ok(code.indexOf(OP.LOG) < code.indexOf(OP.SEQ_OP));
	}
});

const repeated = source.replace('j < 32', 'j < 2').replace('mixed += consume(entry(j));',
	'{ const row = entry(j); for (let k = 0; k < 2; ++k) mixed += consume(row); }');

test('repeated, captured and mutable aliases keep the original owner', () => {
	assert.ok(emitted(repeated).names.includes('consume'));
	for (const body of [
		'const alias = row; mixed += consume(alias) + consume(alias);',
		'const later = () => consume(row); mixed += later() + later();',
		'let alias = row; mixed += consume(alias);',
		'row.label = "changed"; mixed += consume(row);',
		'try { mixed += consume(row); } catch (e) { mixed++; }',
	]) {
		const text = source.replace('mixed += consume(entry(j));', '{ const row = entry(j); ' + body + ' }');
		assert.ok(emitted(text).names.includes('consume'), body);
	}
});

test('deferred mixed values preserve effects, UTF-16 lengths and repeated mutation', async t => {
	const expected = ['input 0','before 0 2','out 233','input 1','before 1 3','out 143',
		'input 2','before 2 4','out 253','629'];
	await compareTyped(t, staged + repeated, [...expected, '16'], () => {});
	await compareTyped(t, literal, expected, () => {});
});

test('a factory entered before its class keeps the original initialization error', t => {
	const entry = source.slice(source.indexOf('class Entry'), source.indexOf('function entry'));
	const hoisted = source.replace(entry, '') + entry;
	assert.ok(emitted(hoisted).code.includes(OP.CELL_GET));
	return compareTyped(t, hoisted, [], () => {}, 'Cannot access lexical variable before initialization');
});

test('a later factory argument cannot change the earlier value snapshot', t => {
	const text = source.replace('entry(code: int)', 'entry(code: int, label: string)')
		.replace("new Entry(code, 'a')", 'new Entry(code, label)')
		.replace('let mixed = 0;', 'let mixed = 0; let cursor = 0;')
		.replace('entry(j)', "entry(cursor, (++cursor & 1) === 0 ? 'a' : 'bc')");
	assert.deepEqual(emitted(text).names, ['startup']);
	return compareTyped(t, text, ['608'], () => {});
});
