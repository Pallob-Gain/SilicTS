// SilicTS typed collection cursors. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP, REP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';

const reads = `
const numbers = new Map<i32, i32 | null>();
numbers.set(1, 3);
numbers.set(2, null);
const members = new Set<i32>();
members.add(1);
function invariant(length: i32) {
	const alias = numbers;
	const key = 1;
	let sum: i32 = 0;
	for (let i = 0; i < length; i++) sum += alias.get(key) ?? 7;
	return sum;
}
function guarded(length: i32) {
	let sum: i32 = 0;
	for (let i = 0; i < length; i++) if (i > 0) sum += numbers.get(2) ?? 7;
	return sum;
}
function present(length: i32) {
	let sum: i32 = 0;
	for (let i = 0; i < length; i++) if (members.has(1)) sum++;
	return sum;
}
function varying(length: i32) {
	let sum: i32 = 0;
	for (let i = 0; i < length; i++) sum += numbers.get(i) ?? 7;
	for (let i = 0; i < length; i++) if (members.has(i)) sum++;
	for (let i = 0; i < length; i++) if (numbers.has(i)) sum++;
	return sum;
}
console.log(invariant(3), invariant(0), guarded(3), guarded(0), present(3), varying(3));
function mutate() {
	const alias = numbers;
	let sum: i32 = 0;
	for (let i = 0; i < 3; i++) {
		sum += numbers.get(1) ?? 7;
		alias.set(1, i + 4);
	}
	return sum;
}
function update() { members.clear(); }
function callback() {
	let sum: i32 = 0;
	for (let i = 0; i < 3; i++) {
		if (members.has(1)) sum++;
		update();
	}
	return sum;
}
function outer() {
	let sum: i32 = 0;
	for (let j = 0; j < 3; j++) {
		numbers.set(1, j);
		for (let i = 0; i < 2; i++) sum += numbers.get(1) ?? 7;
	}
	return sum;
}
console.log(mutate(), callback(), outer());
function mixed() {
	const table = new Map<string, i32 | string>();
	table.set('key', 'ok');
	let sum = '';
	for (let i = 0; i < 2; i++) sum += table.get('key') ?? 7;
	return sum;
}
console.log(mixed());
function escaped() {
	const m = new Map<i32, i32>();
	const object = { m };
	object.m.set(1, 4);
	let sum: i32 = 0;
	for (let i = 0; i < 2; i++) sum += m.get(1) ?? 7;
	return sum;
}
function generic(table: Map<i32, i32>) {
	let sum: i32 = 0;
	for (let i = 0; i < 2; i++) sum += table.get(1) ?? 7;
	return sum;
}
function width() {
	const m = new Map<i32, i32>();
	const v: u8 = 9;
	m.set(1, v);
	return m.get(1) ?? 7;
}
function erased(n: i32) {
	const m = new Map<i32, i32>();
	m.set(1, n);
	return m.get(1) ?? 7;
}
console.log(escaped(), generic(new Map<i32, i32>()), width(), erased(10));
`;

test('typed loop lookup caching excludes effects, changing keys and non-scalar values', () => {
	const { sourceMap, binary } = compileSourceArtifact(reads, { fileName: 'read-loops.ts' });
	function lookupGuard(name, selector) {
		const fn = sourceMap.functions.find(fn => fn.name === name);
		const start = instructionOffset(binary, fn.id);
		const code = Array.from({length: binary.readUInt32LE(start - 4)}, (_, pc) => {
			const at = start + 8 * pc;
			return {op: binary[at], a: binary[at + 1], b: binary.readUInt16LE(at + 2), c: binary.readUInt32LE(at + 4)};
		});
		const read = code.findIndex(i => i.op === OP.VALUE_OP && i.b === selector);
		assert.ok(read > 0, name);
		if (name === 'invariant') assert.ok(!code.some(i => i.op === OP.BOX));
		// A map read remains optional. Only its non-nullish branch may
		// refine the value to the machine width used by the accumulator.
		if (['escaped', 'generic', 'width', 'erased'].includes(name)) {
			const result = code[read].a;
			const check = code.findIndex(i => i.op === OP.TAG_TEST && i.b === result);
			const unbox = code.findIndex(i => i.op === OP.UNBOX && i.b === result && i.c === REP.I32);
			assert.ok(check > read && unbox > check, name);
		}
		return code.slice(0, read).some(i => i.op === OP.JUMP_FALSE && i.c > read &&
			code[i.c - 1].op === OP.CONST && code[i.c - 1].a === i.a);
	}
	for (const name of ['invariant', 'guarded', 'outer']) assert.ok(lookupGuard(name, 161), name);
	assert.ok(lookupGuard('present', 169));
	for (const name of ['varying', 'mutate', 'mixed', 'escaped', 'generic', 'width', 'erased']) assert.equal(lookupGuard(name, 161), false, name);
	assert.equal(lookupGuard('callback', 169), false);
});

const fixture = `
const rooms = new Map<string, i32>();
const ids = new Set<i32>();
for (let i = 0; i < 64; i++) {
	rooms.set("key" + i, i);
	ids.add(i);
}
console.log(rooms.get("key9"), rooms.has("key3"), ids.has(63), rooms.get("missing") ?? -1);
let sum: i32 = 0;
const callbacks: (() => string)[] = [];
const alias = rooms;
for (let [key, value] of alias) {
	if (value === 0) {
		rooms.delete("key0");
		rooms.delete("key3");
		rooms.set("key4", 40);
		rooms.set("key0", 64);
	}
	if (value <= 2) callbacks.push(() => key + ":" + value);
	sum += value;
}
console.log(sum, callbacks[0](), callbacks[1](), callbacks[2]());
const names = ids.entries();
let same = 0;
for (const [key, value] of names) {
	if (key === value) same++;
	if (key === 5) { ids.clear(); ids.add(127); }
}
console.log(same, names.next().done);
const cursor = new Set<i32>([4,5,6]).values();
const saved = cursor.next();
const later = cursor.next();
console.log(saved === later, saved.value, later.value, cursor.next().value, cursor.next().done, cursor.next().value);
let visited = 0;
const values = new Map<i32, i32 | undefined>();
values.set(1, undefined);
values.set(2, 10);
for (const item of values.values()) visited += item === undefined ? 1 : item;
console.log(visited);
const entries = rooms.entries();
const a = entries.next().value;
const b = entries.next().value;
console.log(a === b, a?.join(":"), b?.join(":"));
let total = 0;
rooms.forEach((value, key, map) => {
	if (key === "key1") map.delete("key2");
	total += value;
});
ids.forEach((value, key) => { if (value === key) total += 1; });
console.log(total);
const fresh = new Map([["a",1],["b",2]]);
for (const pair of fresh) { pair[1] = 999; console.log(pair[0], fresh.get(pair[0])); }
`;

test('typed map and set lookups and private steps preserve live iteration and pair identity',
	{ timeout: 300000 }, t => compareTyped(t, fixture + reads, [
		'9 true true -1', '2113 key0:0 key1:1 key2:2', '7 true', 'false 4 5 6 true undefined', '11', 'false key1:1 key2:2', '2112', 'a 1', 'b 2',
		'9 0 14 0 3 20', '12 1 6', 'okok', '8 14 9 10',
	], ir => {
		for (const op of ['map_new', 'map_set', 'set_new', 'set_add_i32', 'iterator_new', 'map_get', 'map_has', 'set_has', 'cursor_next', 'cursor_done', 'cursor_key', 'cursor_value'])
			assert.ok(ir.includes('call i32 @uvm_aot_' + op + '('), op);
		assert.doesNotMatch(ir, /call i32 @uvm_aot_value_op\(ptr %ctx, i32 \d+, i32 (?:16[0-37-9]|173|21[4-7]),/);
		for (const op of ['map_get', 'map_has', 'set_has']) {
			const calls = ir.split('\n').filter(line => line.includes('call i32 @uvm_aot_' + op + '_word('));
			assert.ok(calls.length, op + ' consumes a native numeric key');
			// A guarded integer loop version (AOT ABI v9, "Integer loop
			// versions") repeats a lookup in its copy, whose names end in .i;
			// both versions must consume the key natively.
			for (const line of calls) {
				const [, receiver, pc, copy = ''] = /i32 (\d+), i32 %lookup_key_(\d+)(\.i)?,/.exec(line);
				const start = ir.lastIndexOf('\npc_' + pc + copy + ':', ir.indexOf(line));
				assert.ok(start >= 0);
				const before = ir.slice(start, ir.indexOf(line));
				for (const setter of ['set_primitive', 'set_number']) {
					assert.ok(!before.includes('@uvm_aot_' + setter + '(ptr %ctx, i32 ' + (Number(receiver) + 1) + ','));
				}
			}
		}
		// Keeping the entire result still produces an ordinary object.
		assert.match(ir, /call i32 @uvm_aot_value_op\(ptr %ctx, i32 \d+, i32 174,/);
	}));
