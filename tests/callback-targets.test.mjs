// SilicTS direct calls of callbacks. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { compareAll } from './compare-programs.mjs';
import { instructionOffset, patchInstruction } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

/** The functions of a program with their instructions. */
function compile(source, options) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts', ...options });
	const functions = sourceMap.functions.map(({ id, name }) => {
		const start = instructionOffset(binary, id);
		return { id, name, code: Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => {
			const at = start + i * 8;
			return [binary[at], binary[at + 1], binary.readUInt16LE(at + 2), binary.readUInt32LE(at + 4)];
		}) };
	});
	return { binary, functions, count: (...ops) => functions.reduce((sum, { code }) => sum + code.filter(([op]) => ops.includes(op)).length, 0) };
}

/** Run packages with the interpreter. */
async function interpreter(t) {
	const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'callback-targets-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return async binary => {
		const input = join(dir, 'app.uvm');
		await writeFile(input, binary);
		const run = spawnSync(runtime, [input], { input: 'quit\n', encoding: 'latin1', timeout: 20000, windowsHide: true }), frames = decodeOutput(run.stdout);
		return { logs: frames.flatMap(frame => frame.logs), failure: frames.find(frame => frame.faulted)?.failure, status: run.status };
	};
}

// Title, program, the number of functions that its calls compare and its lines.
const forms = [
	['a list', `
const handlers: ((v: i32) => void)[] = [];
let sum: i32 = 0;
handlers.push(v => { sum += v; });
handlers.push(v => { sum -= v >> 1; });
for (let i: i32 = 0; i < 100; i++) for (const h of handlers) h(i);
console.log(sum);`, 2, '2500'],
	['a field', `
class Button { onChange: (v: i32) => void; count: i32 = 0; constructor(f: (v: i32) => void) { this.onChange = f; }
	press(v: i32): void { this.count++; this.onChange(v); } }
let sum: i32 = 0;
const a = new Button(v => { sum += v; }), b = new Button(v => { sum -= v; });
for (let i: i32 = 0; i < 100; i++) { a.press(i); b.press(i >> 1); }
console.log(sum, a.count);`, 6, '2500 100'],
	['an optional field', `
class Slider { value: i32 = 0; onChange: ((v: i32) => void) | null = null; set(v: i32): void { this.value = v; this.onChange?.(v); } }
const s = new Slider(); let seen: i32 = 0;
for (let i: i32 = 0; i < 3; i++) { s.set(i); s.onChange = v => { seen += v; }; }
console.log(seen, s.value);`, 2, '3 2'],
	['a parameter', `
export function each(xs: i32[], cb: (v: i32) => void): void { for (const x of xs) cb(x); }
let sum: i32 = 0;
each([1, 2, 3], v => { sum += v; }); each([4, 5], v => { sum -= v * 2; });
console.log(sum);`, 2, '-12'],
	['a generic parameter', `
export function each<T>(xs: T[], cb: (v: T) => i32): i32 { let n: i32 = 0; for (const x of xs) n += cb(x); return n; }
console.log(each([1, 2, 3] as i32[], v => v * 2), each(['a', 'bcd'], v => v.length));`, 2, '12 4'],
	['a Map', `
const m = new Map<string, (v: i32) => i32>([['a', v => v + 1], ['b', v => v * 2]]);
let sum: i32 = 0;
for (const [, f] of m) sum += f(5);
for (const k of ['a', 'b', 'a']) sum += m.get(k)!(4);
console.log(sum);`, 4, '34'],
	['a returned function', `
const adder = (n: i32) => (v: i32): i32 => v + n;
const a = adder(3), b = adder(10); let sum: i32 = 0;
for (let i: i32 = 0; i < 4; i++) { sum += a(i); sum += b(i); }
console.log(sum);`, 2, '64'],
	['a variable that changes', `
function f(i: i32): i32 { return i + 1; }
function g(i: i32): i32 { return i * 2; }
let pick = f, sum: i32 = 0;
for (let i: i32 = 0; i < 6; i++) { sum += pick(i); if (i === 2) pick = g; }
console.log(sum);`, 2, '30'],
	['a table with a computed key', `
const ops = { add: (a: i32, b: i32): i32 => a + b, sub: (a: i32, b: i32): i32 => a - b };
let sum: i32 = 0;
for (const k of ['add', 'sub', 'add'] as ('add' | 'sub')[]) sum += ops[k](7, 2);
console.log(sum);`, 2, '23'],
	['an array method', `
export function each(xs: i32[], f: (v: i32) => void): void { xs.forEach(f); }
let a: i32 = 0, b: i32 = 0;
each([1, 2], v => { a += v; }); each([3, 4], v => { b += v; });
console.log(a, b);`, 2, '3 7'],
	['an emitter', `
class Emitter { handlers: ((v: i32) => void)[] = [];
	on(f: (v: i32) => void): void { this.handlers.push(f); }
	emit(v: i32): void { for (const h of this.handlers) h(v); } }
const e = new Emitter(); let sum: i32 = 0, calls: i32 = 0;
e.on(v => { sum += v; }); e.on(() => { calls++; });
for (let i: i32 = 0; i < 50; i++) e.emit(i);
console.log(sum, calls);`, 4, '1225 50'],
	['async callbacks', `
const steps: ((v: i32) => Promise<i32>)[] = [async v => v + 1, async v => { await Promise.resolve(); return v * 2; }];
let sum: i32 = 0;
for (const step of steps) for (let i: i32 = 0; i < 3; i++) sum += await step(i);
console.log(sum);`, 2, '12'],
	['more functions than it compares', `
const five: ((v: i32) => i32)[] = [v => v, v => v + 1, v => v + 2, v => v + 3, v => v + 4];
let sum: i32 = 0;
for (const f of five) sum += f(1);
console.log(sum);`, 0, '15'],
	['a call outside of a loop', `
const two: ((v: i32) => i32)[] = [v => v, v => v + 1];
console.log(two[0](1) + two[1](1));`, 0, '3'],
	['spread and rest', `
const all: ((...v: i32[]) => i32)[] = [(...v) => v.length, (...v) => v[0]];
let sum: i32 = 0; const xs: i32[] = [4, 5];
for (const f of all) { sum += f(1, 2, 3); sum += f(...xs); }
console.log(sum);`, 0, '10'],
];

// The object of the function supplies the captured variables.
const captures = [
	['counters', `
function counter(): () => i32 { let n: i32 = 0; return () => ++n; }
const a = counter(), b = counter(); let sum: i32 = 0;
for (let i: i32 = 0; i < 4; i++) { sum += a(); if (i & 1) sum += b() * 100; }
console.log(sum, a(), b());`, 2, '310 5 3'],
	['functions that a loop makes', `
const adders: ((v: i32) => i32)[] = [];
for (let i: i32 = 0; i < 4; i++) { let n = i; adders.push(v => (n += v)); }
let sum: i32 = 0;
for (let r: i32 = 0; r < 3; r++) for (const f of adders) sum += f(r);
console.log(sum);`, 1, '34'],
	['arrows with this', `
class A { n: i32 = 0; handlers: ((v: i32) => void)[] = [];
	init(): void { this.handlers.push(v => { this.n += v; }); this.handlers.push(v => { this.n -= v >> 1; }); }
	run(v: i32): void { for (const h of this.handlers) h(v); } }
const a = new A(), b = new A(); a.init(); b.init();
for (let i: i32 = 0; i < 5; i++) { a.run(i); b.run(i * 3); }
console.log(a.n, b.n);`, 6, '6 16'],
	['several captured values', `
interface Row { id: i32; name: string; }
function describe(row: Row, unit: string, scale: f64, on: boolean): (v: i32) => string {
	let calls: i32 = 0;
	return v => { calls++; row.id += v; return on ? row.name + unit + String(scale * v) + calls : unit + row.id; };
}
const a = describe({ id: 1, name: 'x' }, 'mm', 0.5, true), b = describe({ id: 10, name: 'y' }, 'cm', 2, false); let out = '';
for (let i: i32 = 0; i < 3; i++) { out += a(i) + ' '; out += b(i) + ' '; }
console.log(out);`, 2, 'xmm01 cm10 xmm0.52 cm11 xmm13 cm13 '],
	['a captured list that the callback changes', `
const row = (list: i32[], step: i32): (i: i32) => i32 => i => { list[i & 3] += step; return list[(i + 1) & 3]; };
const first: i32[] = [1, 2, 3, 4], second: i32[] = [10, 20, 30, 40], a = row(first, 1), b = row(second, 5); let sum: i32 = 0;
for (let i: i32 = 0; i < 9; i++) { sum += a(i); sum += b(i) + first[i & 3]; }
console.log(sum, first.join(), second.join());`, 2, '326 4,4,5,6 25,30,40,50'],
	['a constant list in a callback', `
const names = ['a', 'b', 'c'], sizes: i32[] = [3, 5, 7];
const read = (list: readonly i32[]): (i: i32) => string => i => names[i % 3] + list[i % 3];
const f = read(sizes), g = read([1, 2, 4]); let out = '';
for (let i: i32 = 0; i < 4; i++) { out += f(i); out += g(i) + sizes[i % 3] + ' '; }
console.log(out);`, 2, 'a3a13 b5b25 c7c47 a3a13 '],
];

for (const [title, programs] of [['callbacks', forms], ['callbacks with captured variables', captures]])
	test(`calls of ${title} compare the functions that the program shows`, async t => {
		const run = await interpreter(t);
		for (const [name, source, tests, ...lines] of programs) {
			const direct = compile(source), plain = compile(source, { callbackHints: false });
			assert.equal(direct.count(OP.FUNCTION_TEST), tests, name);
			assert.equal(plain.count(OP.FUNCTION_TEST, OP.CLOSURE_CAPTURE), 0, name);
			// The ordinary call always stays.
			assert.ok(direct.count(OP.INVOKE, OP.INVOKE_METHOD, OP.INVOKE_ARRAY) >= Math.min(1, tests), name);
			for (const { binary } of [direct, plain]) assert.deepEqual(await run(binary), { logs: lines, failure: undefined, status: 0 }, name);
		}
	});

test('direct calls of callbacks print the same in native code', { timeout: 900000 }, t =>
	compareAll(t, [...forms, ...captures].filter(([name]) => name !== 'async callbacks').map(([name, source, , ...lines]) => [name, source, ...lines])));

// Each line tests a rule of the call itself: missing and further arguments, a
// receiver, errors, and what the callback can change before and while it runs.
const rules = [
	['missing and further arguments', `
const f: ((a: i32, b?: i32) => i32)[] = [(a, b = 7) => a * 10 + b, a => a, (a, b) => b === undefined ? -a : a + b];
let out = ''; let n: i32 = 0;
for (let i: i32 = 0; i < 2; i++) for (const g of f) { out += g(i + 1) + ' '; out += g(i + 1, ++n) + ' '; }
console.log(out);`, '17 11 1 1 -1 4 27 24 2 2 -2 8 '],
	['a receiver', `
interface Box { n: i32; f: (this: Box, v: i32) => i32; }
const make = (n: i32, times: boolean): Box => times ? { n, f: function (this: Box, v: i32) { return this.n * v; } } : { n, f: function (this: Box, v: i32) { return this.n + v; } };
const boxes = [make(3, true), make(4, false)]; let sum: i32 = 0;
for (const box of boxes) for (let i: i32 = 0; i < 3; i++) sum += box.f(i);
console.log(sum);`, '24'],
	['null between the functions', `
const f: (((v: i32) => i32) | null)[] = [v => v + 1, null, v => v * 3]; let sum: i32 = 0;
for (const g of f) if (g) sum += g(5);
console.log(sum);`, '21'],
	['a callback that removes itself', `
const f: ((v: i32) => void)[] = []; let out = '';
f.push(v => { out += 'a' + v; }); f.push(v => { out += 'b' + v; if (v === 1) { f.pop(); out += f.length; } });
for (let i: i32 = 0; i < 3; i++) for (const g of f) g(i);
console.log(out);`, 'a0b0a1b11a2'],
	['an argument that replaces the callback', `
let f = (v: i32): string => 'old' + v, out = '';
const change = (i: i32): i32 => { if (i === 1) f = v => 'new' + v; return i; };
for (let i: i32 = 0; i < 3; i++) out += f(change(i)) + ' ';
console.log(out, f(9));`, 'old0 old1 new2  new9'],
	['errors and finally', `
const f: ((v: i32) => i32)[] = [v => { if (v === 2) throw new Error('two'); return v; }, v => { try { if (v === 1) throw new Error('one'); return 5; } catch (e) { return e.message.length; } finally { out += 'f'; } }];
let out = '', sum: i32 = 0;
for (let i: i32 = 0; i < 4; i++) for (const g of f) try { sum += g(i); } catch (e) { out += e.message; } finally { out += '.'; }
console.log(out, sum);`, '.f..f.two.f..f. 22'],
	['a callback that changes its parameter and returns it', `
const f: ((s: string) => string)[] = [s => { s += '!'; return s; }, s => s]; let out = 'a';
for (let i: i32 = 0; i < 2; i++) for (const g of f) { const old = out; out = g(out); if (old === out) out += '?'; }
console.log(out);`, 'a!?!?'],
	['callbacks that call each other', `
const f: ((n: i32) => i32)[] = [];
f.push(n => n <= 0 ? 0 : 1 + f[1](n - 1)); f.push(n => n <= 0 ? 100 : 2 + f[0](n - 1));
let sum: i32 = 0;
for (let i: i32 = 0; i < 6; i++) sum += f[i % 2](i);
console.log(sum);`, '24'],
	['records, lists and results without a number', `
interface P { x: i32; tags: string[]; }
const f: ((p: P) => P | null)[] = [p => { p.x++; return p; }, p => p.x > 3 ? null : { x: p.x + 1, tags: [...p.tags, 'n'] }, p => ({ x: 0, tags: p.tags })];
let p: P = { x: 1, tags: [] }, out = '';
for (let i: i32 = 0; i < 3; i++) for (const g of f) { const q = g(p); if (q) p = q; else out += '-'; out += p.x + p.tags.join('') + ' '; }
console.log(out);`, '2 3n 0n 1n 2nn 0nn 1nn 2nnn 0nnn '],
	['methods of two classes', `
class A { n: i32 = 1; go(v: i32): i32 { this.n += v; return this.n; } }
class B extends A { override go(v: i32): i32 { return super.go(v) * 2; } }
const all: A[] = [new A(), new B()]; let sum: i32 = 0;
for (let i: i32 = 0; i < 3; i++) for (const a of all) { const go = (v: i32) => a.go(v); sum += go(i); }
console.log(sum, all[0].n, all[1].n);`, '21 4 4'],
	['functions with other types behind a test of the program', `
interface P { x: i32; }
type Handler = { kind: 'n'; f: (v: i32) => i32 } | { kind: 'p'; f: (p: P) => i32 } | { kind: 'l'; f: (l: i32[]) => i32 } | { kind: 's'; f: (s: string) => i32 };
const handlers: Handler[] = [{ kind: 'n', f: v => v * 2 + 1 }, { kind: 'p', f: p => p.x > 1 ? p.x : 0 }, { kind: 'l', f: l => l.length + l[0] }, { kind: 's', f: s => s.length }];
let sum: i32 = 0;
for (let i: i32 = 0; i < 3; i++) for (const h of handlers) sum += h.kind === 'n' ? h.f(i) : h.kind === 'p' ? h.f({ x: i }) : h.kind === 'l' ? h.f([i, 3]) : h.f('abc');
console.log(sum);`, '29'],
	['a callback of numbers beside one of records', `
interface Rec { n: i32; t: string; }
let next: (v: i32) => i32 = v => 2 - v, sum: i32 = 0;
const on: ((r: Rec) => Rec | null)[] = [r => r.n % 3 === 0 ? null : { n: 6 - r.n, t: r.t + 'k' }];
function run(): void { for (const i of [1, 5, 2, 8] as i32[]) { sum += next(i); if (i === 2) next = v => v + 3; } }
run();
for (let i: i32 = 0; i < 3; i++) for (const f of on) { const got = f({ n: i, t: 'q' }); if (got) sum += got.n; }
console.log(sum);`, '18'],
	// The name of a class is another variable inside of the class.
	['a method that uses the name of its class', `
let sum: i32 = 0;
class Bus { static #one: Bus | null = null; static get(): Bus { Bus.#one ??= new Bus(); return Bus.#one; } n: i32 = 0; send(v: i32): i32 { this.n += v; sum += v; return this.n; } }
function run(): i32 { let r: i32 = 0; for (let i: i32 = 0; i < 4; i++) r += Bus.get().send(i); return r; }
console.log(run(), sum);`, '10 6'],
	['callbacks with the name of their class', `
class Reg { static n: i32 = 0; static add: (v: i32) => i32 = v => { Reg.n += v; return Reg.n; }; static make(): (v: i32) => i32 { return v => { Reg.n -= v; return new Reg().v + Reg.n; }; } v: i32 = 5; }
const f: ((v: i32) => i32)[] = [Reg.add, Reg.make(), v => Reg.n * v]; let sum: i32 = 0;
for (let i: i32 = 0; i < 4; i++) for (const g of f) sum += g(i);
function later(): i32 { let r: i32 = 0; for (const g of f) r += g(2) + Reg.n; return r; }
console.log(sum, Reg.n, later());`, '26 0 9'],
	['a variable of a block', `
const f: (() => i32)[] = [];
{ let n: i32 = 1; const all = (): i32 => { let r: i32 = 0; for (const g of f) r += g() + n; return r; }; f.push(() => ++n); f.push(() => n * 2); console.log(all(), n); console.log(all(), n); }`, '10 2', '15 3'],
	['variables of a pattern', `
const { a, b } = { a: 3, b: 'x' }, [p, q] = [4, 5]; let t: i32 = 0, out = '';
const f: ((i: i32) => void)[] = [i => { t += a * i + p; }, i => { out += b + q; t -= q; }];
for (let i: i32 = 0; i < 3; i++) for (const g of f) { g(i); t += a; out += b; }
console.log(t, out);`, '24 xx5xxx5xxx5x'],
	['references for the general call', `
interface Cell { n: i32; tag: string; }
type Step = (a: Cell, b: Cell, n: i32) => i32;
const steps: Step[] = [(a, b, n) => a.n * n + b.n, (a, b, n) => { a.n += n; return b.n; }, (a, b, n) => n, (a, b, n) => { const c = a; return c.n - b.tag.length; }, (a, b, n) => a === b ? 1 : 2];
let a: Cell = { n: 1, tag: 'a' }, b: Cell = { n: 10, tag: 'bb' }, sum = 0, out = '';
const swap = (): Cell => { const old = a; a = b; b = old; return old; };
for (let i = 0; i < 3; i++) for (const step of steps) {
	let own = a;
	sum += step(own, (own = swap()), own.n); out += sum + ' ';
	sum += step(a, b, i); sum += step(own, own, i); out += sum + ' ';
}
console.log(out, a.n, b.n);`, '2 4 24 64 65 65 83 100 101 104 524 585 587 592 613 615 617 639 640 643 655 709 751 837 842 846 888 933 934 937  44 5'],
	['a receiver that changes', `
class Gear { constructor(public size: i32, public run: (this: Gear, n: i32) => i32) {} }
const twice = function (this: Gear, n: i32): i32 { return this.size * n; }, grow = function (this: Gear, n: i32): i32 { this.size += n; return this.size; };
const drop = function (this: Gear, n: i32): i32 { this.run = twice; return n; }, still = function (this: Gear, n: i32): i32 { return n + 1; };
const gears = [new Gear(2, twice), new Gear(3, grow), new Gear(4, drop), new Gear(5, still)]; let sum = 0;
for (let i = 0; i < 4; i++) for (const gear of gears) { sum += gear.run(i); let g = gear; sum += g.run(sum & 3) + g.size; g = gears[i]; sum += g.run(1); }
console.log(sum, gears.map(g => g.size).join());`, '370 2,24,4,5'],
	['a reference in a handler', `
interface Box { items: i32[]; }
const fs: ((box: Box, n: i32) => i32)[] = [(box, n) => box.items[n], (box, n) => { if (n > 1) throw new Error('at ' + n); box.items.push(n); return n; }, (box, n) => { box.items.pop(); return box.items.length; }];
let box: Box = { items: [1, 2, 3] }, out = '';
for (let i = 0; i < 4; i++) for (const f of fs) {
	const held = box;
	try { out += f(held, i % 3) + ' '; box = { items: [...held.items, i] }; out += f(box, 0) + ' '; }
	catch (e) { out += e.message + held.items.length + ' '; } finally { out += box.items.length + ';'; }
}
console.log(out);`, '1 1 4;0 0 7;6 6 6;2 1 7;1 0 10;9 9 9;3 1 10;at 210 10;9 9 9;1 1 10;0 0 13;12 12 12;'],
	['texts and lists', `
const say: ((word: string, list: string[]) => string)[] = [(w, l) => w + l.length, (w, l) => { l.push(w); return l.join('+'); }, w => w, (w, l) => l[0] + w];
let word = 'x', list = ['q'], out = '';
for (let i = 0; i < 3; i++) for (const f of say) { const now = word; out += f(now, list) + ' '; word = f(word, list).slice(0, 5); out += f(now, list).length + word + ' '; if (list.length > 5) list = [now]; }
console.log(out);`, 'x1 2x1 q+x1 10q+x1+ q+x1+ 5q+x1+ qq+x1+ 6qq+x1 qq+x14 6qq+x1 q+x1+x1+x1+qq+x1 28q+x1+ q+x1+ 5q+x1+ qq+x1q+x1+ 10qq+x1 qq+x11 6qq+x1 qq+x1+qq+x1 23qq+x1 qq+x1 5qq+x1 qq+x1qq+x1 10qq+x1 '],
	['nested choices', `
type Op = (v: { n: i32 }) => { n: i32 };
const ops: Op[] = [v => ({ n: v.n + 1 }), v => v, v => { v.n *= 2; return v; }]; let v = { n: 1 };
for (let i = 0; i < 4; i++) for (const f of ops) for (const g of ops) { v = f(g(v)); v.n &= 255; const w = v; v = g(f(w)); }
console.log(v.n);`, '320'],
	['waiting', `
interface Job { id: i32; }
const jobs: ((job: Job) => Promise<i32>)[] = [async job => job.id, async job => { await null; job.id++; return job.id; }, async job => { if (job.id > 5) throw new Error('late'); return -job.id; }];
let job: Job = { id: 1 }; const out: string[] = [];
for (let i = 0; i < 4; i++) for (const f of jobs) { const own = job; try { out.push('' + await f(own)); } catch (e) { out.push(e.message + own.id); } job = { id: own.id + 1 }; }
console.log(out.join());`, '1,3,-4,5,7,late8,9,11,late12,13,15,late16'],
];

const tasks = `
const order: string[] = [];
const steps: ((v: i32) => Promise<string>)[] = [async v => 's' + v, async v => { await 0; return 'w' + v; }, async v => { if (v === 1) throw new Error('no'); return 't' + v; }];
async function other(): Promise<void> { for (let i: i32 = 0; i < 6; i++) { await 0; order.push('o' + i); } }
async function run(): Promise<void> {
	for (let i: i32 = 0; i < 2; i++) for (const step of steps) try { order.push(await step(i)); } catch (e) { order.push(e.message); } finally { order.push('.'); }
	const later = steps[1](7); order.push('later'); order.push(await later);
}
await Promise.all([other(), run()]);
console.log(order.join(' '));`, taskOrder = 'o0 s0 . o1 o2 w0 . o3 t0 . o4 s1 . o5 w1 . no . later w7';

test('direct calls of callbacks keep the rules of the general call', { timeout: 900000 }, t =>
	compareAll(t, rules));

// One read of the function serves all tests, and the references wait for the general call.
test('a loop over callbacks asks once and copies nothing', { timeout: 900000 }, t =>
	compareTyped(t, `
let round: i32 = 1, calls: i32 = 0;
const steps: ((n: i32) => i32)[] = [n => n + 1, n => n * 2, n => { calls++; return n - 3; }, n => n ^ 5];
function run(count: i32): i32 { let sum = round; for (let i: i32 = 0; i < count; i++) sum = steps[i & 3](sum) & 0xfff; return sum; }
console.log(run(37), calls);`, ['511 9'], ir => {
		const body = ir.split(/^(?=define )/m).find(text => text.includes('call ptr @uvm_aot_open_closure('));
		const at = name => [...body.matchAll(new RegExp(`call [^@\\n]*@uvm_aot_${name}\\(`, 'g'))].map(match => match.index);
		assert.equal(at('closure_function').length, 1);
		assert.deepEqual([at('open_closure').length, at('move').length], [1, 1]);
		// Nothing but the general call lies behind the copy.
		assert.ok(at('move')[0] > body.lastIndexOf('icmp eq i32 %closure_') && at('move')[0] < at('open_closure')[0]);
	}));

test('direct calls of async callbacks keep the order of tasks', { timeout: 900000 }, t =>
	compareTyped(t, tasks, [taskOrder], ir => {
		assert.match(ir, /call i32 @uvm_aot_closure_function\(ptr %ctx, i32 \d+\)/);
		assert.doesNotMatch(ir.split(/^define internal i32 @uvm_aot_fn_\d+_strict/m)[0], /call i32 @uvm_aot_function_test\(/);
	}));

// The compiler only guesses the functions. Any other choice must print the same,
// also where the wrong function cannot take the arguments of the call.
const others = (expected, all) => all.filter(node => !expected.includes(node)).slice(0, 4);
test('a wrong guess changes nothing', { timeout: 900000 }, async t => {
	const run = await interpreter(t);
	for (const [name, source, ...lines] of [...rules, ...[...forms, ...captures].map(([name, source, , ...lines]) => [name, source, ...lines]), ['tasks', tasks, taskOrder]])
		assert.deepEqual((await run(compile(source, { callbackHints: others }).binary)).logs, lines, name);
	const files = Object.fromEntries(rules.map(([, source], i) => [`p${i}.ts`, source]));
	await compareTyped(t, { source: rules.map((_, i) => `import './p${i}.js';`).join(' '), files, callbackHints: others }, rules.flatMap(([, , ...lines]) => lines), () => {});
});

test('functions that the program drops do not move a comparison', async t => {
	const run = await interpreter(t), source = `
function unused1(v: i32): i32 { return v; }
const f: ((v: i32) => i32)[] = [];
function unused2(v: i32): (v: i32) => i32 { return x => x + v; }
f.push(v => v + 1);
class Unused { go(v: i32): i32 { return v; } }
f.push(v => v * 3);
let sum: i32 = 0;
for (let i: i32 = 0; i < 5; i++) for (const g of f) sum += g(i);
console.log(sum);`;
	for (const options of [{}, { prune: false }, { expandCalls: false }, { expandCalls: false, prune: false }]) {
		const { binary, functions, count } = compile(source, options), names = new Set();
		assert.equal(count(OP.FUNCTION_TEST), 2);
		const made = functions.flatMap(({ code }) => code.filter(([op]) => op === OP.CLOSURE).map(([, , id]) => id));
		for (const { code } of functions) for (const [op, , , id] of code) if (op === OP.FUNCTION_TEST) {
			assert.ok(made.includes(id));
			names.add(id);
		}
		assert.equal(names.size, 2);
		assert.deepEqual((await run(binary)).logs, ['45']);
	}
});

test('a function without enough registers keeps the general calls', async t => {
	const run = await interpreter(t), names = (count, letter) => Array.from({ length: count }, (_, i) => letter + i);
	const source = count => `
function make(${names(10, 'a').map(name => name + ': i32').join(', ')}): (${names(8, 'p').map(name => name + ': i32').join(', ')}) => i32 {
	return (${names(8, 'p').map(name => name + ': i32').join(', ')}) => { a0 += p0; return ${names(10, 'a').map((name, i) => `${name} * p${i % 8}`).join(' + ')}; };
}
export function run(n: i32, s: i32): i32 {
	const list = [make(1, 2, 3, 4, 5, 6, 7, 8, 9, 10), make(3, 2, 3, 4, 5, 6, 7, 8, 9, 10)];
	${names(count, 'v').map((name, i) => `let ${name}: i32 = s + ${i};`).join(' ')}
	for (let i: i32 = 0; i < n; i++) for (const f of list) { v0 += f(${names(8, 'v').join(', ')}) % 100; v1 += f(${names(16, 'v').slice(8).join(', ')}) % 100; }
	return ${names(count, 'v').join(' + ')};
}
console.log(run(3, 1), run(2, 5));`;
	for (const [count, tests, line] of [[200, 2, '20860 21222'], [230, 0, '27325 27807']]) {
		const { binary, count: used } = compile(source(count));
		assert.equal(used(OP.FUNCTION_TEST), tests, `${count} variables`);
		assert.deepEqual((await run(binary)).logs, [line]);
	}
});

test('captured variables keep their type', () => {
	// Only the callbacks read `total`. An untyped variable needs a check at each read.
	const source = `
let total: i32 = 0;
const f: ((v: i32) => void)[] = [v => { total += v; }, v => { total = total * 2 - v; }];
for (let i: i32 = 0; i < 9; i++) for (const g of f) g(i);
console.log(total);
function counter(): () => i32 { let n: i32 = 0; return () => { n += 2; return n; }; }
const a = counter();
for (let i: i32 = 0; i < 3; i++) total += a();
console.log(total);`;
	for (const callbackHints of [true, false]) {
		const { functions } = compile(source, { callbackHints });
		for (const { name, code } of functions) for (const [pc, [op, dst]] of code.entries())
			if (op === OP.CELL_GET) assert.ok(!code.slice(pc + 1, pc + 3).some(([next, , from]) => next === OP.UNBOX && from === dst), `${name} ${pc}`);
	}
});

test('a package with a false function or capture is refused', async t => {
	const run = await interpreter(t);
	const { binary, functions } = compile(`
const adders: ((v: i32) => i32)[] = [];
for (let i: i32 = 0; i < 4; i++) { let n = i; adders.push(v => (n += v)); adders.push(v => (n -= v)); }
let sum: i32 = 0;
for (const f of adders) sum += f(1);
console.log(sum);`);
	const find = wanted => {
		for (const { id, code } of functions) for (const [pc, instruction] of code.entries()) if (instruction[0] === wanted) return { id, pc, instruction };
		assert.fail('The program has no such instruction');
	};
	assert.deepEqual((await run(binary)).logs, ['16']);
	const last = functions.length, startup = functions.find(({ name }) => name === 'startup').id;
	const test = find(OP.FUNCTION_TEST), capture = find(OP.CLOSURE_CAPTURE), made = capture.instruction[3] & 0xffff;
	for (const [{ id, pc, instruction }, c] of [
		// No such function, and a function that no value can hold.
		[test, last], [test, 0xffffffff], [test, startup], [capture, last], [capture, startup],
		// The function has one captured variable.
		[capture, 1 << 16 | made], [capture, (0xffff << 16 | made) >>> 0],
	]) {
		const { logs, status } = await run(patchInstruction(binary, id, pc, [...instruction.slice(0, 3), c]));
		assert.notEqual(status, 0, `${instruction[0]} ${c}`);
		assert.deepEqual(logs, []);
	}
	// The capture itself checks its closure. Here the test before it accepts the other function.
	const { id, pc, instruction: [op, a, b] } = test, other = functions[id].code.find(([next, , , c]) => next === op && c !== made)[3];
	const { logs, failure } = await run(patchInstruction(binary, id, pc, [op, a, b, other]));
	assert.deepEqual(logs, []);
	assert.match(failure.message, /closure capture count mismatch/);
});
