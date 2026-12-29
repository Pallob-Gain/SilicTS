// SilicTS indexed array loop parity. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { buildAot, findClang } from '../tools/aot.mjs';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';
import { fixture as threads, execute, runtime } from './thread-fixtures.mjs';
import { compareTyped } from './typed-executors.mjs';

const fixture = `
interface Item { name: string; on: boolean; count: i32; }
function sum(v: i32[]): i32 { let total: i32 = 0; for (const x of v) total += x; return total; }
function mean(v: readonly f32[]): f32 { let total: f32 = 0; for (const x of v) total += x; return total / v.length; }
function wide(v: f64[]): f64 { let total: f64 = 0; for (let x of v) { x += 1; total += x; } return total; }
function count(v: boolean[]): i32 { let total: i32 = 0; for (const x of v) if (x) total++; return total; }
function text(v: string[]): string { let all = ''; for (const x of v) all += x + ';'; return all; }
function items(v: Item[]): i32 {
	let total: i32 = 0;
	for (const x of v) if (x.on && x.name !== 'b') total += x.count;
	return total;
}
function maybe(v: (i32 | undefined)[]): string {
	let all = '';
	for (const x of v) all += x === undefined ? '-' : 'v' + x;
	return all;
}
function pair(v: [i32, i32]): i32 { let total: i32 = 0; for (const x of v) total = total * 10 + x; return total; }
function each<T>(v: T[], seen: (x: T) => void): void { for (const x of v) seen(x); }
function big(v: i64[]): i64 { let total: i64 = 0; for (const x of v) total += x; return total; }
const numbers: i32[] = [1, 2, 3, 4];
console.log(sum(numbers), sum([]), mean([0.5, 1.5]), wide([1, 2.5]), count([true, false, true]));
console.log(text(['a', 'b']), items([{ name: 'a', on: true, count: 4 }, { name: 'b', on: true, count: 8 }, { name: 'c', on: false, count: 1 }]));
console.log(maybe([1, undefined, 3]), pair([4, 7]), big([5, 6]));
let generic = '';
each<string | undefined>(['x', undefined], x => { generic += x ?? '?'; });
each<i32>(numbers, x => { generic += x; });
console.log(generic);

// The body can change the array that the loop reads.
function changing(v: i32[]): string {
	let seen = '';
	for (const x of v) {
		seen += x;
		if (x === 2) v.push(9);
		if (x === 3) v[3] = 8;
		if (x === 9 && v.length < 7) v.push(5, 6);
	}
	return seen;
}
function shrinking(v: i32[]): string {
	let seen = '';
	for (const x of v) { seen += x; if (x === 2) v.pop(); }
	return seen;
}
function replaced(v: i32[]): string {
	let seen = '';
	for (const x of v) { seen += x; v = [7, 7, 7, 7, 7, 7]; }
	return seen + v.length;
}
let shared: i32[] = [1, 2, 3];
function swap(): void { shared = [6]; }
function global(): string { let seen = ''; for (const x of shared) { seen += x; swap(); } return seen + shared.length; }
console.log(changing([1, 2, 3, 4]), shrinking([1, 2, 3, 4]), replaced([1, 2, 3]), global());

// Every exit runs its finalizers in order.
function exits(v: i32[], stop: i32): string {
	let seen = '';
	outer: for (const x of v) {
		try {
			if (x === stop) break;
			if (x === 2) continue;
			for (const y of v) {
				if (y === 3) continue outer;
				if (x === 4) return seen + 'r';
				seen += x * 10 + y;
			}
		} finally { seen += 'f'; }
		seen += '!';
	}
	return seen;
}
function thrown(v: string[]): string {
	let seen = '';
	try { for (const x of v) { seen += x; if (x === 'b') throw new Error(seen); } }
	catch (error) { return error.message + '?'; }
	return seen;
}
console.log(exits([1, 2, 3, 4], 9), exits([1, 2, 3], 1), thrown(['a', 'b', 'c']), thrown(['a']));

const readers: (() => i32)[] = [];
for (const x of numbers) readers.push(() => x * x);
let total: i32 = 0;
for (const read of readers) total = total * 3 + read();
const rows: f32[][] = [[1, 2], [3], []];
let cells: f32 = 0;
for (const row of rows) for (const cell of row) cells = cells * 2 + cell;
let kept: i32 = 0;
for (kept of numbers) if (kept === 3) break;
const taken: string[] = [];
for (const { name, count } of [{ name: 'p', count: i32(1) }, { name: 'q', count: i32(2) }]) taken.push(name + count);
for (const [key, value] of [['k', 'v'], ['l', 'w']]) taken.push(key + value);
console.log(total, cells, kept, taken.join());
`;
const logs = ['10 0 1 5.5 2', 'a;b; 4', 'v1-v3 47 11', 'x?1234', '1238956 123 1236 1231',
	'1112ff3132fr f ab? a', '106 11 3 p1,q2,kv,lw'];

function operations(source, files) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'loops.ts', files });
	return sourceMap.functions.flatMap(({ id }) => {
		const base = instructionOffset(binary, id);
		return Array.from({ length: binary.readUInt32LE(base - 4) }, (_, pc) =>
			({ op: binary[base + pc * 8], b: binary.readUInt16LE(base + pc * 8 + 2) }));
	});
}
const isArray = i => i.op === OP.VALUE_OP && i.b === 47;

test('a loop over a checked array type reads elements by index', () => {
	const loop = `export function sum(v: i32[]): i32 { let total: i32 = 0; for (const x of v) total += x; return total; }`;
	const direct = operations(loop + 'console.log(sum([1, 2]));');
	assert.ok(!direct.some(isArray));
	assert.equal(direct.filter(i => i.op === OP.SEQ_GET).length, 1);
	const absent = operations(`function f(v: (i32 | undefined)[]): i32 { let n: i32 = 0; for (const x of v) if (x === undefined) n++; return n; }
		console.log(f([1, undefined]));`);
	assert.ok(!absent.some(isArray));
	assert.equal(absent.filter(i => i.op === OP.SEQ_AT).length, 1);
	// No program can give an array its own iterator, so a generator changes nothing.
	assert.ok(!operations(loop + 'function* one(): Generator<i32, void, void> { yield 1; } const v: i32[] = [2]; for (const x of one()) console.log(x, sum(v), JSON.stringify(v));').some(isArray));
	// JavaScript source has no checked element type.
	assert.ok(operations(`import { join } from './join.js'; console.log(join(['a', 'b']));`,
		{ 'join.js': '/** @param {string[]} v */ export function join(v) { let s = ""; for (const x of v) s += x; return s; }' }).some(isArray));
});

test('indexed array loops keep iteration semantics', { timeout: 180_000 }, t => compareTyped(t, fixture, logs, () => {}));

// A received block is frozen. Its elements are read in place.
test('indexed array loops read frozen blocks', { timeout: 180_000 }, async t => {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		return t.skip('LLVM is unavailable');
	}
	const files = threads();
	t.after(() => files.close());
	const { file } = files.compile(`
		interface Track { readonly title: string; readonly seconds: i32; }
		function sum(v: readonly i32[]): i32 { let total: i32 = 0; for (const x of v) total += x; return total; }
		function titles(v: readonly Track[]): string { let all = ''; for (const x of v) all += x.title + x.seconds; return all; }
		const levels = new Shared<i32[]>([1, 2, 3]);
		const tracks = new Shared<Track[]>([{ title: 'a', seconds: 4 }, { title: 'b', seconds: 5 }]);
		const worker = Thread.spawn(() => titles(tracks.value) + sum(levels.value));
		console.log(await worker.join(), sum([4, 5]), sum(levels.value));
		console.log('done');`);
	const expected = ['a4b56 9 6', 'done'];
	assert.deepEqual((await execute(runtime, [file])).logs, expected);
	const app = await buildAot({ input: file, clang, output: join(files.directory, 'loops.exe') },
		{ build: process.env.UVM_TEST_AOT_NO_BUILD !== '1', quiet: true });
	assert.deepEqual((await execute(app.output, [])).logs, expected);
});
