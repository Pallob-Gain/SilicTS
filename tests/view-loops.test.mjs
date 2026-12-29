// SilicTS for-of loops over typed arrays, and over lists beside a generator. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { validateSourceMap } from '../tools/aot-debug.mjs';
import { packageSections } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

/** The operations of one function without its constants and moves. */
function operations(source, name) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'views.ts', expandCalls: false });
	let at = packageSections(binary).functions + 2;
	for (const fn of validateSourceMap(sourceMap, binary).functions) {
		const count = binary.readUInt32LE(at + 4), found = [];
		if (fn.name === name) for (let pc = 0; pc < count; pc++) {
			const op = binary[at + 8 + pc * 8], selector = binary.readUInt16LE(at + 10 + pc * 8);
			if (op === OP.VALUE_OP || op === OP.BUFFER_OP) found.push(`${op}:${selector}`);
			else if (op !== OP.MOVE && op !== OP.CONST) found.push(String(op));
		}
		if (fn.name === name) return found;
		at += 8 + count * 8;
	}
}

test('a loop over a typed array reads each element like an index loop', () => {
	const loop = (type, head) => operations(`function f(l: ${type}): i32 { let n: i32 = 0; ${head} if (x > x) n++; } return n; }
console.log(f(new ${type}(2)));`, 'f');
	for (const [type, read] of [['Int8Array', 59], ['Uint8Array', 58], ['Uint8ClampedArray', 58], ['Int16Array', 61], ['Uint16Array', 60],
		['Int32Array', 63], ['Uint32Array', 62], ['Float32Array', 66], ['Float64Array', 67], ['PackedArray<f32>', 66], ['PackedArray<i64>', 65]]) {
		const each = loop(type, 'for (const x of l) {'), indexed = loop(type, 'for (let i: i32 = 0; i < l.length; i++) { const x = l[i];');
		assert.ok(each.includes(`${OP.BUFFER_OP}:${read}`), `${type} ${each}`);
		assert.ok(!each.some(name => name.startsWith(`${OP.VALUE_OP}:`)), `${type} ${each}`);
		assert.deepEqual(each.toSorted(), indexed.toSorted(), type);
	}
});

test('a generator in the program does not change a loop over a list', () => {
	const program = extra => `interface P { x: i32; name: string }
${extra}
function rows(l: P[]): i32 { let s: i32 = 0; for (const p of l) s += p.x; return s; }
function texts(l: string[]): i32 { let s: i32 = 0; for (const p of l) s += p.length; return s; }
function table(m: Map<string, i32>): i32 { let s: i32 = 0; for (const [k, v] of m) s += v + k.length; return s; }
function bytes(l: Uint8Array): i32 { let s: i32 = 0; for (const p of l) s += p; return s; }
function copy(l: P[]): P[] { return [...l, { x: 3, name: 'c' }]; }
function pair(l: string[]): string { const [a, b] = l; return a + b; }
const l: P[] = [{ x: 1, name: 'a' }, { x: 2, name: 'bc' }];
console.log(rows(l), texts(l.map(p => p.name)), table(new Map([['q', 4]])), bytes(new Uint8Array([5, 6])), copy(l).length, pair(['x', 'y']), new Set(l).size);`;
	const use = 'let all: i32 = 0; for (const x of count()) all += x; console.log(all);';
	const plain = program(''), generator = program('function* count(): Generator<i32> { yield 1; yield 2; }') + use;
	const own = program(`class Three { *[Symbol.iterator](): Generator<i32> { yield 1; yield 2; } }
function count(): Three { return new Three(); }`) + use;
	for (const name of ['rows', 'texts', 'table', 'bytes', 'copy', 'pair']) for (const other of [generator, own])
		assert.deepEqual(operations(other, name), operations(plain, name), name);
});

test('loops over typed arrays keep the source, the order and the values of Node', { timeout: 600000 }, t => compareTyped(t, `
const kept: (() => u8)[] = [];
for (const b of new Uint8Array([4, 5, 6])) kept.push(() => b);
console.log(kept.map(f => f()).join());
function f(l: Int32Array): i32 {
	let s: i32 = 0;
	outer: for (const x of l) {
		try { for (const y of l) { if (y === x) continue outer; if (y < 0) throw new Error('neg'); s += y; } }
		catch (e) { s += 1000; if (x === 9) break; }
		finally { s++; }
	}
	return s;
}
console.log(f(new Int32Array([1, 2, 3])), f(new Int32Array([3, -1, 9, 4])), f(new Int32Array(0)));
let v = new Float32Array([1, 2, 3]), n: i32 = 0;
for (const x of v) { n++; v = new Float32Array(9); v[0] = x; }
console.log(n, v[0], v.length);
function shift(l: Uint16Array): i32 { let t: i32 = 0, i: i32 = 0; for (const x of l) { i++; if (i < l.length) l[i] = x + 1; t += x; } return t; }
const w = new Uint16Array([65535, 0, 0, 7]); console.log(shift(w), w.join());
let last: f64 = 0;
for (last of new Int16Array([3, -4])) n++;
for (let x of new PackedArray<i16>([7, -8])) { x = x + 1; last += x; }
console.log(last, n);
class Bank { constructor(readonly data: Float64Array) {} swap(): f64 { let s: f64 = 0; for (const x of this.data) { this.data[0] = 9; this.data[1] = 2; s += x; } return s; } }
console.log(new Bank(new Float64Array([0.5, 1.25, 3])).swap());
async function run(l: Uint8Array): Promise<i32> { let t: i32 = 0; for (const x of l) { await Promise.resolve(); t = t * 3 + x; } return t; }
console.log(await run(new Uint8Array([1, 2, 3, 4])));
`, ['4,5,6', '7 1009 0', '3 3 9', '65538 65535,0,1,2', '-3 5', '5.5', '58'], () => {}));
