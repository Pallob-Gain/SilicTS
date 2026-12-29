// SilicTS native calls that open no frame. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { compareAll } from './compare-programs.mjs';
import { compareTyped } from './typed-executors.mjs';

/** The output of the program in Node. */
function model(source) {
	const logs = [], wrap = (bits, signed) => value => signed ? value << 32 - bits >> 32 - bits : value & 2 ** bits - 1;
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } });
	runInNewContext(outputText, {
		console: { log: (...values) => logs.push(values.map(String).join(' ')) }, i32: wrap(32, true), u8: wrap(8), f32: Math.fround,
	});
	return logs;
}
const compare = (t, source, inspect = () => {}, expected = model(source)) =>
	compareTyped(t, { source, expandCalls: false }, expected, inspect);

/** The forms without a frame and the private forms with one, by function number. */
const forms = (ir, suffix) => new Map([...ir.matchAll(new RegExp(`^define internal ([^@\\n]*) @uvm_aot_fn_(\\d+)_${suffix}\\(([^\\n]*)\\) \\{\\n([\\s\\S]*?)^\\}`, 'gm'))]
	.map(([, type, id, parameters, text]) => [Number(id), { type, parameters, text }]));
const helpers = text => [...new Set([...text.matchAll(/@uvm_aot_(\w+)\(/g)].map(([, name]) => name.replace(/\d+/g, 'N')))].sort();
const allowed = ['account', 'attend', 'fn_N_bare', 'scalar_kernel_N'];
/** All functions but the entry work without a frame. */
function frameless(ir, count) {
	const bare = forms(ir, 'bare');
	assert.equal(bare.size, count);
	for (const { text } of bare.values()) assert.deepEqual(helpers(text).filter(name => !allowed.includes(name)), []);
	assert.equal(forms(ir, 'body').size, 0, 'nothing enters another form');
	assert.doesNotMatch(ir, /call i32 @uvm_aot_open_call\(/);
	return bare;
}

test('recursion with a captured counter keeps its values in registers', t => compare(t, `
let calls = 0;
function fib(n: i32): i32 { calls++; return n < 2 ? n : fib(n - 1) + fib(n - 2); }
function add(n: i32, by: i32): void { calls += n; if (by > 0) add(n, by - 1); }
console.log(fib(12), calls); add(3, 8); console.log(calls);
for (let i = 0; i < 9; i++) console.log(fib(i), calls);`, ir => {
	const [first, second] = frameless(ir, 2).values();
	assert.equal(first.type, '{ i32, i32 }');
	assert.match(first.parameters, /^ptr %ctx, ptr %control, i32 %depth, ptr %input_0, i32 %input_1$/);
	assert.equal(second.type, 'i32', 'a function without a result returns only its status');
}));

test('each kind of number and Boolean passes through a call', t => compare(t, `
let sum = 0.0, flag = false, big: i64 = 5, small: f32 = 0.5, byte: u8 = 250;
function f64s(n: i32, by: f64): f64 { sum += by; return n === 0 ? sum : f64s(n - 1, by * 1.5) - by; }
function bools(n: i32, on: boolean): boolean { flag = !flag; return n === 0 ? on !== flag : bools(n - 1, !on) || flag; }
function bigs(n: i32, by: i64): i64 { big = big * 3 + by; return n > 0 ? bigs(n - 1, big) + by : big; }
function f32s(n: i32, by: f32): f32 { small = small * 0.75 + by; return n > 0 ? f32s(n - 1, small) * by : small; }
function bytes(n: i32, by: u8): u8 { byte += by; if (n === 0) return byte; const got = bytes(n - 1, byte); return got; }
console.log(f64s(5, 0.1), sum, bools(4, true), bools(5, false), flag);
console.log(bigs(6, 7), big, f32s(4, 0.3), small, bytes(9, 77), byte);`, ir => {
	const types = [...frameless(ir, 5).values()].map(({ type }) => type);
	assert.deepEqual(types, ['{ i32, double }', '{ i32, i1 }', '{ i32, i64 }', '{ i32, float }', '{ i32, i8 }']);
	// Node has no f32 and no u8.
}, ['0.7593749999999999 2.078125 true true true', '97621 90112 3.1304219 6.3307624 0 0']));

test('functions that call each other reach the end of both', t => compare(t, `
let even = 0, odd = 0;
function isEven(n: i32): boolean { even++; return n === 0 ? true : isOdd(n - 1); }
function isOdd(n: i32): boolean { odd++; return n === 0 ? false : isEven(n - 1); }
console.log(isEven(7), isOdd(7), isEven(20), even, odd);`, ir => {
	frameless(ir, 2);
}));

test('the caller evaluates its operands around a call in order', t => compare(t, `
let log = 0;
function mark(digit: i32): i32 { log = log * 10 + digit; return digit; }
function three(a: i32, b: i32, c: i32): i32 { mark(7); return a * 100 + b * 10 + c + mark(8); }
console.log(three(mark(1), mark(2), mark(3)), log); log = 0;
let x = 1;
function bump(): i32 { x *= 2; return x; }
console.log(x + bump() + x * bump() + x, x); x = 3;
x += bump(); console.log(x); x = x + bump() * x; console.log(x);
function twice(n: i32): i32 { return bump() + n; }
for (let i = 0; i < 5; i++) { x = 1; const before = x; const got = twice(i); console.log(before, got, x); }`, ir => {
	const bare = forms(ir, 'bare');
	assert.ok(bare.size >= 3);
}));

test('results and statements in every place of a loop', t => compare(t, `
let count = 0, last = 0;
function note(n: i32): void { count++; if (n > last) last = n; }
function weigh(n: i32, odd: boolean): i32 { count += odd ? 2 : 1; return odd ? n * 3 : n + 1; }
function run(times: i32): i32 {
	const seen = new Int32Array(8); const list: i32[] = [];
	let total = 0;
	for (let i = 0; i < times; i++) { seen[i & 7] += weigh(i, (i & 1) === 1); note(seen[i & 7]); total += seen[i & 7]; if (i % 5 === 0) list.push(weigh(total, false)); }
	for (const item of list) { note(item); total ^= item; }
	return total;
}
console.log(run(0), run(10), run(33), count, last);`, ir => {
	assert.equal(forms(ir, 'bare').size, 2);
}));

test('arguments keep their place in a deep recursion', t => compare(t, `
let steps = 0;
function power(base: f64, n: i32): f64 { steps++; if (n === 0) return 1; const half = power(base, n >> 1); return n & 1 ? half * half * base : half * half; }
function gcd(a: i32, b: i32): i32 { steps++; return b === 0 ? a : gcd(b, a - b * Math.trunc(a / b)); }
function hanoi(n: i32, from: i32, to: i32, by: i32): i32 { steps++; if (n === 0) return 0; return hanoi(n - 1, from, by, to) + 1 + hanoi(n - 1, by, to, from) + (from === to ? 1000 : 0); }
function pass(a: i32, b: boolean, c: f64): f64 { return a > 0 ? pass(a - 1, b, c) + (b ? c : -c) : 0; }
console.log(power(1.5, 9), power(2, 30), gcd(1071, 462), hanoi(5, 1, 3, 2), steps, pass(5, true, 0.25), pass(4, false, 1.5));`, ir => {
	// The division of gcd() can fail, and pass() joins two kinds of values.
	assert.equal(forms(ir, 'bare').size, 2);
}));

test('a function value and a direct call share one function', t => compare(t, `
let hits = 0;
function hit(n: i32): i32 { hits += n; return hits; }
function each(list: i32[], f: (n: i32) => i32): i32 { let sum = 0; for (const n of list) sum += f(n); return sum; }
const fs = [hit, (n: i32) => hit(n) + 1, (n: i32) => n];
console.log(each([1, 2, 3], hit), hit(5), each([4, 5], fs[1]), hits);
for (const f of fs) console.log(f(2), hit(1));
let g = hit; console.log(g(1)); g = n => n * 2; console.log(g(21), hits);`, ir => {
	assert.equal(forms(ir, 'bare').size, 1);
	assert.ok(forms(ir, 'body').size > 0, 'a function value enters the other form');
}));

// Waiting, yielding, catching and throwing stay in the caller.
test('async functions, generators and handlers call functions without a frame', async t => {
	const parts = [`
let turns = 0;
function turn(n: i32): i32 { turns += n; return turns; }
function deep(n: i32): i32 { turns++; return n > 0 ? deep(n - 1) + n : 0; }
async function worker(id: i32): Promise<i32> { let sum = 0; for (let i = 0; i < 4; i++) { sum += turn(id); await null; sum += deep(i); } return sum; }
const all = await Promise.all([worker(1), worker(2), worker(3)]);
console.log(all.join(), turns);`, `
let taken = 0;
function take(n: i32): i32 { taken++; return n * n + taken; }
function* squares(n: i32): Generator<i32> { for (let i = 0; i < n; i++) { yield take(i); taken += 10; } }
let text = ''; for (const s of squares(5)) { text += s + ' '; take(1); } console.log(text, taken);`, `
let tries = 0;
function attempt(n: i32): boolean { tries++; return n % 3 !== 0; }
function check(n: i32): i32 { let got = -1; try { if (!attempt(n)) throw new Error('at ' + n); got = n; } catch (e) { got = tries; console.log(e.message); } finally { attempt(n + 1); } return got; }
for (let i = 0; i < 5; i++) console.log(check(i), tries);`];
	const source = parts.join('\n');
	const logs = ['68,82,100 54', '1 14 29 46 65  60', 'at 0', '1 2', '1 4', '2 6', 'at 3', '7 8', '4 10'];
	await compare(t, source, ir => assert.equal(forms(ir, 'bare').size, 4), logs);
});

// The same message, position, charges and output as the interpreter.
for (const [name, source] of [
	['itself', `let at = 0;
function down(n: i32): i32 { at++; return n === 0 ? 0 : down(n - 1) + 1; }
for (let i = 24; i < 40; i++) console.log(i, down(i), at);`],
	['a scalar kernel', `let at = 0;
function leaf(n: i32): i32 { let r = n; if (n & 1) r = n * 3 + 1; if (n & 2) r ^= 5; if (n & 4) r += r >> 2; if (n & 8) r -= 9; if (n & 16) r = r * 7 + (r >> 1); return r; }
function down(n: i32): i32 { at++; if (n === 0) return leaf(at); return down(n - 1) + 1; }
for (let i = 24; i < 40; i++) console.log(i, down(i), at);`],
	['a pair without results', `let at = 0;
function ping(n: i32): void { at++; if (n > 0) pong(n - 1); }
function pong(n: i32): void { at += 2; ping(n - 1); }
for (let i = 25; i < 40; i += 2) { ping(i); console.log(i, at); }`],
	['a function that has a frame', `let at = 0;
function leaf(n: i32): void { at += n; if (n > 90) leaf(n - 1); }
function down(n: i32, kept: i32[]): i32 { kept.push(n); if (n > 0) return down(n - 1, kept); leaf(n); return at; }
for (let i = 24; i < 40; i++) console.log(i, down(i, [1]), at);`],
])
	test(`${name} stops at the depth limit`, t => {
		const depth = name.startsWith('a pair') ? 31 : name === 'itself' ? 31 : 30;
		const logs = model(source).filter(line => Number.parseInt(line) < depth);
		// A function that its caller contains has no depth of its own.
		return compareTyped(t, { source, expandCalls: false, checkExpanded: false }, logs, ir => assert.ok(forms(ir, 'bare').size), 'call stack depth exceeds 32 frames');
	});

const passed = [
	['early results of calls', `
let hits = 0;
function count(n: i32, by: i32): i32 { hits += by; if (n > 0) return count(n - 1, by); return hits; }
function first(n: i32): i32 { hits++; if (n === 0) return 0; if (n % 2 === 0) return first(n - 1); return first(n - 1) + 1; }
console.log(count(9, 77), hits, first(12), hits);
const kept = count(3, 1); console.log(kept + 1, \`\${count(2, 1)}\`, [count(1, 1), first(5)].join());`, '770 770 6 783', '788 790 792,3'],
	['pairs of functions', `
let hits = 0;
function even(n: i32): boolean { hits++; if (n === 0) return true; return odd(n - 1); }
function odd(n: i32): boolean { hits++; if (n === 0) return false; return even(n - 1); }
console.log(even(7), odd(7), even(10), hits); if (even(4) && !odd(4)) console.log('both', hits);`, 'false true true 27', 'both 37'],
	['a function that only passes on', `
let hits = 0;
function a(n: i32): i32 { hits++; return b(n - 1); }
function b(n: i32): i32 { hits += 10; if (n > 0) return c(n); return hits; }
function c(n: i32): i32 { hits += 100; return a(n); }
console.log(a(7), hits); const r = a(3); console.log(r * 2, hits);`, '677 677', '1820 910'],
	['results of three kinds', `
let total = 0.5, flag = false, wide: i64 = 1;
function half(n: i32): f64 { total /= 2; if (n > 0) return half(n - 1); return total; }
function flip(n: i32): boolean { flag = !flag; if (n > 0) return flip(n - 1); return flag; }
function grow(n: i32): i64 { wide = wide * 5 + 1; if (n > 0) return grow(n - 1); return wide; }
console.log(half(6), total, flip(4), flip(3), flag, String(grow(20)), String(wide));
const f = half(1), g = flip(1), h = grow(1); console.log(f, g, String(h));`, '0.00390625 0.00390625 true true true 596046447753906 596046447753906', '0.0009765625 true 14901161193847656'],
	['nothing or a value', `
let hits = 0;
function down(n: i32): void { hits++; if (n === 0) return; down(n - 1); hits += 100; }
function up(n: i32): i32 | undefined { hits++; if (n > 5) return undefined; if (n === 3) return hits; return up(n + 1); }
down(5); console.log(hits); console.log(up(1), up(4), hits);`, '506', '509 undefined 512'],
	['a result that nobody reads', `
let hits = 0;
function count(n: i32): i32 { hits++; if (n > 0) return count(n - 1); return hits * 2; }
for (let i = 0; i < 40; i++) { count(i % 7); if (i % 11 === 0) console.log(hits, count(i % 5)); }`, '1 4', '44 92', '90 186', '139 286'],
	['calls inside of other code', `
let hits = 0;
function gcd(a: i32, b: i32): i32 { hits++; if (b === 0) return a; if (a < b) return gcd(b, a); return gcd(a - b, b); }
const list: i32[] = []; for (let i = 1; i < 12; i++) list.push(gcd(i * 6, 30 - i)); console.log(list.join(), hits);
const o = { v: gcd(12, 18), t: 'x' + gcd(8, 4) }; console.log(o.v, o.t, gcd(gcd(12, 18), gcd(9, 6)), hits);
const table = new Map<i32, string>(); for (let i = 1; i < 6; i++) table.set(gcd(i, 6), 'k' + i); console.log([...table.values()].join(), table.size);`, '1,4,9,2,5,12,1,2,3,20,1 127', '6 x4 3 155', 'k5,k4,k3 3'],
	['errors and waits around such calls', `
let hits = 0;
function walk(n: i32): i32 { hits++; if (n > 0) return walk(n - 1); return hits; }
async function work(id: i32): Promise<i32> { let sum = 0; for (let i = 0; i < 3; i++) { sum += walk(i); await null; } return sum + id; }
function risky(n: i32): i32 { try { if (walk(n) % 2 === 0) throw new Error('e' + hits); return walk(1); } catch (e) { return -walk(0); } finally { walk(2); } }
for (let i = 0; i < 5; i++) console.log(risky(i), hits);
console.log((await Promise.all([work(1), work(2)])).join(), hits);
function* steps(n: i32): Generator<i32> { for (let i = 0; i < n; i++) yield walk(i); }
console.log([...steps(5)].join(), hits);`, '3 6', '-9 12', '17 20', '-25 28', '35 38', '129,136 50', '51,53,56,60,65 65'],
	['classes', `
class Tree { hits = 0; seek(n: i32): i32 { this.hits++; if (n > 0) return this.seek(n - 1); return this.hits; } }
const t = new Tree(); console.log(t.seek(5), t.hits, t.seek(2));
let hits = 0; const dig = (n: i32): i32 => { hits++; if (n > 0) return dig(n - 1); return hits; }; console.log(dig(4), hits, [1, 2, 3].map(dig).join());`, '6 6 9', '5 5 7,10,14'],
	['a tree of calls', `
let hits = 0;
function paths(x: i32, y: i32): i32 { hits++; if (x === 0 || y === 0) return 1; return paths(x - 1, y) + paths(x, y - 1); }
function ack(m: i32, n: i32): i32 { hits++; if (m === 0) return n + 1; if (n === 0) return ack(m - 1, 1); return ack(m - 1, ack(m, n - 1)); }
console.log(paths(6, 6), hits, ack(2, 3), hits);`, '924 1847 9 1891'],
];
test('a function can return the result of another call', { timeout: 900000 }, t => compareAll(t, passed));

test('the result of a call has the kind of the other results', t => compare(t, `
let hits = 0, wide = 0.5;
function first(n: i32): i32 { hits++; if (n === 0) return hits; if (n % 2 === 0) return first(n - 1); return first(n - 1) + 1; }
function even(n: i32): boolean { hits++; if (n === 0) return true; return odd(n - 1); }
function odd(n: i32): boolean { hits++; if (n === 0) return false; return even(n - 1); }
function half(n: i32): f64 { wide /= 2; if (n > 0) return half(n - 1); return wide; }
function some(n: i32): i32 | null { hits++; if (n > 5) return null; return n === 3 ? hits : some(n + 1); }
console.log(first(9), even(6), odd(6), half(3), some(1), some(4), hits);`, ir => {
	const bare = [...forms(ir, 'bare').values()], types = [...ir.matchAll(/^define internal ([^@\n]*) @uvm_aot_fn_\d+_bare\(/gm)].map(([, type]) => type);
	assert.deepEqual(types.sort(), ['{ i32, double }', '{ i32, i1 }', '{ i32, i1 }', '{ i32, i32 }'], 'a null has another kind');
	for (const { text } of bare) assert.deepEqual(helpers(text).filter(name => !allowed.includes(name)), []);
}));

test('what an error, a list or a loop needs keeps the frame', t => compare(t, `
let at = 0;
const list: i32[] = [1, 2, 3];
function read(i: i32): i32 { at++; return list[i]; }
function part(n: i32, by: i32): i32 { at++; return n % by; }
function loop(n: i32): i32 { let sum = 0; for (let i = 0; i < n; i++) { sum += i; at++; } return sum; }
function check(n: i32): i32 { at++; if (n > 90) throw new Error('large'); return n; }
function text(n: i32): string { at++; return 'n' + n; }
function maybe(n: i32): i32 | undefined { at++; return n > 2 ? undefined : n; }
function through(n: i32): i32 { at++; return n > 0 ? through(n - 1) : read(2); }
let trace = '';
for (let i = 0; i < 4; i++) trace += [read(i % 3), part(i, 2), loop(i), check(i), text(i), maybe(i) ?? -1, through(i)].join() + ';';
console.log(trace, at);`, ir => assert.equal(forms(ir, 'bare').size, 0)));

test('a watchdog stops a recursion without a loop', { timeout: 120000 }, async t => {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		return t.skip('LLVM is unavailable');
	}
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'frameless-stop-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm'), output = join(dir, process.platform === 'win32' ? 'app.exe' : 'app.native'), emitIr = join(dir, 'app.ll');
	await writeFile(input, compileSource(`import { watchdog } from '@silicts/system';
let count = 0;
function tree(n: i32): i32 { count++; return n === 0 ? count & 1 : tree(n - 1) ^ tree(n - 1) ^ tree(n - 1); }
watchdog.start({ timeoutMs: 30 });
try { console.log(tree(29)); } catch (error) { console.log('must not catch'); } finally { console.log('must not finalize'); }`, { fileName: 'fixture.ts' }));
	for (const checkpointCountdown of [false, true]) {
		const app = await buildAot({ input, output, clang, emitIr, fixedShape: true, checkpointCountdown }, { quiet: true, build: process.env.UVM_TEST_AOT_NO_BUILD !== '1' });
		for (const [executable, args] of [[output, []], [app.runtime, [input]]]) {
			const result = spawnSync(executable, args, { input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 15000 });
			assert.ifError(result.error);
			assert.equal(result.status, 1, result.stderr);
			const [frame] = decodeOutput(result.stdout);
			assert.deepEqual([frame.faulted, frame.disposed, frame.failure.message, frame.failure.function, frame.logs],
				[true, true, 'application watchdog timeout', 'tree', []]);
		}
	}
});
