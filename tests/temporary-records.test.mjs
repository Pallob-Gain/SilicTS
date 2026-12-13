// SilicTS single-use record calls. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

const source = `
class Entry {
	constructor(public code: number, public label: string) {}
}
function entry(code: number) { return new Entry(code, 'a'); }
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
	const { binary, sourceMap } = compileSourceArtifact(text, { fileName: 'temporary.ts', packageVersion: 38 });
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
	const dynamic = source.replace('entry(code: number)', 'entry(code: number, text: string)')
		.replace("new Entry(code, 'a')", 'new Entry(code, text)')
		.replace('entry(j)', "entry(j, (j & 1) === 0 ? 'a' : '😀')");
	assert.deepEqual(emitted(dynamic).names, ['startup']);
	const effects = `
		class Part { constructor(public amount:number, public label:string) {} }
		function take(p: Part) {
			const before = p.amount;
			p.amount = p.amount + 1;
			return before * p.amount + p.label.length;
		}
		function next(i:number) { console.log('next', i); return i; }
		function readName(i:number) { console.log('name', i); return 'a'; }
		for (let i = 0; i < 2; ++i) console.log(take(new Part(next(i), readName(i))));
	`;
	return compareTyped(t, dynamic + effects, ['608', 'next 0', 'name 0', '1', 'next 1', 'name 1', '3'], () => {});
});

test('a factory entered before its class keeps the original initialization error', t => {
	const entry = source.slice(source.indexOf('class Entry'), source.indexOf('function entry'));
	const hoisted = source.replace(entry, '') + entry;
	assert.ok(emitted(hoisted).code.includes(OP.CELL_GET));
	return compareTyped(t, hoisted, [], () => {}, 'Cannot access lexical variable before initialization');
});

test('a later factory argument cannot change the earlier value snapshot', t => {
	const text = source.replace('entry(code: number)', 'entry(code: number, label: string)')
		.replace("new Entry(code, 'a')", 'new Entry(code, label)')
		.replace('let mixed = 0;', 'let mixed = 0; let cursor = 0;')
		.replace('entry(j)', "entry(cursor, (++cursor & 1) === 0 ? 'a' : 'bc')");
	assert.deepEqual(emitted(text).names, ['startup']);
	return compareTyped(t, text, ['608'], () => {});
});
