// SilicTS values and native code of try blocks. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { nativeFunctions } from './native-ir.mjs';
import { compareTyped } from './typed-executors.mjs';

// `fail` throws at another place in each round.
const failing = `
const seen: f64[] = [];
let limit: i32 = 0;
function fail(v: f64): void { seen.push(v); if (seen.length > 6) seen.length = 0; if (seen.length === limit) throw new Error('stop ' + v); }
`;
// A program that keeps its calls, so each loop stands in the function that wrote it.
const kept = source => ({ source, expandCalls: false });
const report = calls => `
for (limit = 0; limit < 8; limit++) { seen.length = 0; console.log([${calls.map(call => `String(${call})`).join(', ')}].join(' ')); }
`;

test('a counted loop keeps its integer version when an error leaves it', { timeout: 420000 }, t => compareTyped(t, kept(`${failing}
function leave(n: f64): string { let sum: f64 = 0, i: f64 = 0; try { for (; i < n; i++) { sum += i; fail(i); } } catch (e) { return 'left ' + i + ' ' + sum; } return 'done ' + i + ' ' + sum; }
function fixed(): f64 { let sum: f64 = 0; try { for (let i: f64 = 0; i < 20; i++) { fail(i); sum += i; } } catch (e) { return sum * 3; } return sum; }
${report(['leave(3)', 'leave(16)', 'fixed()'])}`), [
	'done 3 3 left 3 6 45',
	'left 0 0 left 6 21 45',
	'left 1 1 left 6 21 45',
	'left 2 3 left 6 21 45',
	'done 3 3 left 0 0 45',
	'done 3 3 left 1 1 45',
	'done 3 3 left 2 3 45',
	'done 3 3 done 16 120 190',
], ir => {
	// One guarded loop with a bound from outside and one that needs no guard.
	assert.equal(ir.match(/^ng1_x\d+_catch_\d+_\d+:/gm)?.length, 2);
}));

test('a loop converts what the handler of a throw reads only for the error', { timeout: 420000 }, t => compareTyped(t, `
let limit: i32 = 0, seen: i32 = 0;
function fail(v: f64): void { if (++seen === limit) throw new Error('stop ' + v); }
function leave(): string { let sum: f64 = 0, i: f64 = 0; try { for (; i < 9; i++) { fail(i); sum += i; } } catch (e) { return 'left ' + i + ' ' + sum; } return 'done ' + sum; }
function keep(): string { let sum: f64 = 0, bad: f64 = 0; for (let i: f64 = 0; i < 9; i++) { try { fail(i); sum += i; } catch (e) { bad += i; } } return sum + '/' + bad; }
for (limit = 0; limit < 12; limit += 3) { seen = 0; const text = leave(); seen = 0; console.log(text, keep()); }`, [
	'done 36 36/0', 'left 2 1 34/2', 'left 5 10 31/5', 'left 8 28 28/8',
], ir => {
	// The bodies of all functions stand in one. No loop there adds or compares in binary64.
	assert.equal(nativeFunctions(ir).size, 1);
	assert.match(ir, /%spill_\d+_\d+_value = sitofp i32/);
	assert.doesNotMatch(ir, / = f(?:add|sub|cmp) /);
}));

test('a handler inside a counted loop belongs to its integer version', { timeout: 420000 }, t => compareTyped(t, kept(`${failing}
function keep(n: f64): string { let sum: f64 = 0, bad: f64 = 0; for (let i: f64 = 0; i < n; i++) { try { fail(i); sum += i; } catch (e) { bad += i; } } return sum + '/' + bad; }
function nest(): string { let sum: f64 = 0, bad: f64 = 0; for (let i: f64 = 0; i < 9; i++) { try { for (let j: f64 = 0; j < 5; j++) { sum += j; fail(j); } sum += 100; } catch (e) { bad += i; } } return sum + '/' + bad; }
function stop(n: f64): string { let sum: f64 = 0, i: f64 = 0; for (; i < n; i++) { try { fail(i); sum += i; } catch (e) { break; } } return sum + '/' + i; }
${report(['keep(3)', 'keep(30)', 'nest()', 'stop(20)'])}`), [
	'3/0 381/54 445/20 15/6',
	'3/0 377/58 447/20 15/6',
	'2/1 373/62 450/20 15/6',
	'1/2 369/66 454/20 15/6',
	'3/0 365/70 553/16 0/1',
	'3/0 360/75 554/16 0/1',
	'3/0 385/50 444/20 15/6',
	'3/0 435/0 990/0 190/20',
], ir => {
	assert.ok(ir.match(/^catch_\d+_\d+\.i:/gm)?.length >= 2);
}));

test('a loop outside of a try block keeps its integer version beside a loop with one', { timeout: 420000 }, t => compareTyped(t, kept(`
let ticks: i32 = 0;
function tick(a: f64): f64 { if (++ticks % 7 === 0) throw new Error('t' + a); return a; }
function outside(n: f64, m: f64): f64 {
	let r: f64 = 0.5;
	for (let i: f64 = 0; i < n; i++) { let s: f64 = 0; for (let j: f64 = 0; j < m; j++) s += j * 3; try { r = r * 0.5 + tick(s); } catch (e) { r = 1; } }
	return r;
}
function two(n: f64, m: f64): f64 {
	let r: f64 = 0;
	for (let i: f64 = 0; i < n; i++) { try { tick(i + 0); tick(i + 1); tick(i + 2); tick(i + 3); r = i; } catch (e) { r = 1; } }
	for (let i: f64 = 0; i < m; i++) { r = i * 3; tick(i + 0); tick(i + 1); tick(i + 2); }
	return r;
}
console.log(outside(6, 10), outside(5, 20)); ticks = 0; console.log(outside(5, 9));
try { console.log(two(6, 10)); } catch (e) { console.log(e.message); }
for (let m: f64 = 0; m < 4; m++) { ticks = 0; try { console.log(two(6, m), ticks); } catch (e) { console.log(e.message, ticks); } }`), [
	'265.7890625 1068.8125',
	'209.265625',
	't2',
	'1 21',
	'0 24',
	'3 27',
	't2 28',
], ir => {
	// The outer loop of `outside` calculates in floats, and both loops of
	// `two` together exceed the size of all copies in one function.
	// Neither has a copy with a handler. The third loop is the last one above.
	assert.equal(ir.match(/^ng1_pre_\d+:/gm)?.length, 3);
	assert.doesNotMatch(ir, /^catch_\d+_\d+\.i:/m);
}));

test('a loop that only an error can enter leaves the size of all copies to the others', { timeout: 420000 }, t => compareTyped(t, `
const bytes = Buffer.alloc(20);
for (let i: i32 = 0; i < 20; i++) bytes[i] = i * 3;
function check(value: f64): void { if (value > 9) throw new Error('large'); }
function sum(m: f64): f64 {
	let s: f64 = 0;
	try { check(m); } catch (error) { for (let i: f64 = 0; i < m; i++) s += bytes[i] + bytes[i + 1] * 3; }
	for (let i: f64 = 0; i < m; i++) s -= bytes[i] * 2 + bytes[i + 1];
	return s;
}
console.log(sum(3), sum(12), sum(16));`, [
	'-36 270 456',
], ir => {
	// The copies of both loops together are too large. The loop in the handler comes first in the code and ends before instruction 40.
	assert.deepEqual([...ir.matchAll(/^ng1_pre_(\d+):/gm)].map(([, pc]) => Number(pc) > 39), [true]);
}));

test('expanded methods keep their own handlers and the order of effects', { timeout: 420000 }, t => compareTyped(t, `
const log: string[] = [];
class Meter {
	sum: i32 = 0; last: i32 = 0;
	guard(by: i32): i32 { try { if (by % 4 === 3) throw new Error('g' + by); this.sum += by; } catch (error) { log.push(error.message); this.last = by; } return this.sum; }
	close(by: i32): i32 { try { if (by % 5 === 2) throw new Error('c' + by); if (by === 4) return -1; this.sum++; } finally { this.last++; } return this.last; }
	async later(by: i32): Promise<i32> { try { if (by % 3 === 1) throw new Error('l' + by); this.sum += 2; } catch (error) { log.push(error.message); if (by === 7) throw error; } return this.sum; }
}
const meter = new Meter();
function run(n: i32): i32 {
	let all = 0;
	for (let i = 0; i < n; i++) { all += meter.guard(i); try { all += meter.close(i); } catch (error) { log.push('out ' + error.message); all += meter.guard(i + 1); } }
	return all;
}
async function wait(n: i32): Promise<i32> {
	let all = 0;
	for (let i = 0; i < n; i++) try { all += await meter.later(i); } catch (error) { log.push('late ' + error.message); all += 100; }
	return all;
}
console.log(run(9), meter.sum, meter.last, log.join(' ')); log.length = 0;
wait(9).then(all => console.log(all, meter.sum, meter.last, log.join(' ')));`, [
	'185 40 9 out c2 g3 g3 g7 out c7',
	'470 52 9 l1 l4 l7 late l7',
], () => {}));

test('copies of a finally block keep the order of all effects', { timeout: 420000 }, t => compareTyped(t, `
const log: string[] = [];
let count: i32 = 0;
function check(value: i32, bad: i32): i32 { if (value === bad) throw new Error('e' + value); return value; }
function ways(n: i32, bad: i32): string {
	let all: i32 = 0;
	outer: for (let i: i32 = 0; i < n; i++) {
		try {
			for (let j: i32 = 0; j < 4; j++) {
				try {
					if (j === 1) continue;
					if (i === 3) break;
					if (i === 5) continue outer;
					if (i === 6) return 'early ' + all;
					all += check(i * 4 + j, bad);
				} finally { let steps: i32 = 0; while (steps < j) steps++; all += steps; count++; }
			}
			try { all += check(i, bad - 7); } catch (error) { log.push('in ' + error.message); if (i === 2) throw error; } finally { try { check(i, 4); } catch (error) { log.push('f ' + error.message); } }
		} catch (error) { log.push('out ' + error.message); all += 1000; } finally { all += 100; count += 10; }
	}
	return 'end ' + all;
}
function replace(kind: i32): i32 { for (;;) { try { if (kind === 0) throw new Error('lost'); return kind; } finally { if (kind < 2) break; } } return -1; }
async function later(n: i32, bad: i32): Promise<string> {
	let all: i32 = 0;
	for (let i: i32 = 0; i < n; i++) {
		try { all += await check(i, bad); if (i === 4) return 'early ' + all; } catch (error) { await null; log.push(error.message); } finally { await null; all += 10; count++; }
	}
	return 'end ' + all;
}
for (let k: i32 = 0; k < 12; k++) console.log(ways(k, k + 3), count);
console.log(log.join(' ')); log.length = 0;
console.log(replace(0), replace(1), replace(2), replace(3));
for (let k: i32 = 0; k < 7; k++) console.log(await later(k, k - 3), count, log.join(' '));`, [
	'end 0 0',
	'end 111 14',
	'end 235 42',
	'end 1355 83',
	'end 1467 136',
	'end 1600 200',
	'end 1736 278',
	'early 1709 366',
	'early 1721 455',
	'early 738 544',
	'early 738 633',
	'early 738 722',
	'out e6 in e0 out e7 in e1 out e8 f e4 in e2 out e2 f e4 out e10 in e3 f e4 out e11 in e4 f e4 f e4 f e4 f e4',
	'-1 -1 2 3',
	'end 0 722 ',
	'end 10 723 ',
	'end 21 725 ',
	'end 33 728 e0',
	'end 45 732 e0 e1',
	'early 48 737 e0 e1 e2',
	'early 47 742 e0 e1 e2 e3',
], () => {}));

test('copies of a string switch keep their own table', { timeout: 420000 }, t => compareTyped(t, `
class Meter {
	sum: i32 = 0;
	add(by: i32, u0: string, u1: string, u2: string, u3: string, u4: string, u5: string): i32 { this.sum += by; return this.sum; }
	sub(by: i32, u0: string, u1: string, u2: string, u3: string): i32 { this.sum -= by; return this.sum; }
}
const meter = new Meter();
function fill(n: i32): i32 {
	for (let i: i32 = 0; i < n; i++) { meter.add(i, 'unit 0', 'unit 1', 'unit 2', 'unit 3', 'unit 4', 'unit 5'); meter.sub(1, 'part 0', 'part 1', 'part 2', 'part 3'); }
	return meter.sum;
}
console.log(fill(4));
class Reader {
	errors: i32 = 0;
	plain(word: string): i32 { switch (word) { case 'green': return 21; case 'cyan': return 22; case 'red': return 23; case 'blue': return 24; default: return 20; } }
	code(word: string): i32 {
		try {
			if (word.length > 6) throw new Error('long ' + word);
			switch (word) { case 'red': return 1; case 'green': return 2; case 'blue': return 3; case 'cyan': return 4; default: return 0; }
		} catch (error) { this.errors++; return -1; }
	}
	size(word: string): i32 {
		try {
			if (word.length > 6) throw new Error('large ' + word);
			switch (word) { case 'cyan': return 11; case 'blue': return 12; case 'red': return 13; case 'green': return 14; default: return 10; }
		} catch (error) { this.errors++; return -2; }
	}
}
const reader = new Reader();
let last: i32 = 0;
function weigh(word: string, limit: i32): i32 {
	let all: i32 = 0;
	for (let i: i32 = 0; i < 4; i++) {
		try { if (i === limit) return all; if (word.length === i + 2) continue; all += i; }
		finally { switch (word) { case 'blue': last = 31; break; case 'red': last = 32; break; case 'cyan': last = 33; break; case 'green': last = 34; break; default: last = 30; } all += last; }
	}
	return -all;
}
for (const word of ['red', 'green', 'magenta', 'cyan', 'none', 'blue'])
	console.log(reader.plain(word), reader.code(word), reader.size(word), reader.errors, weigh(word, 2), weigh(word, 9), last);`, [
	'2',
	'23 1 13 0 64 -133 32',
	'21 2 14 0 69 -139 34',
	'20 -1 -2 2 61 -126 30',
	'22 4 11 2 67 -136 33',
	'20 0 10 2 61 -124 30',
	'24 3 12 2 63 -128 31',
], () => {}));

test('a finally block in a constructor leaves the fields before it alone', { timeout: 420000 }, t => compareTyped(t, `
let count: i32 = 41;
function check(value: i32): i32 { if (value === 3) throw new Error('three'); return value; }
class Leaf { a: i32 = count; b: i32 = 2; name: string = 'leaf'; constructor(k: i32) { try { this.a += check(k); } finally { count++; } } }
class Twig extends Leaf {
	c: i32 = 7; d: string = 'd'; e: i32[] = [1, count];
	constructor(k: i32) { super(k); try { if (k === 1) return; this.c += check(k + 1); } catch (error) { this.d += error.message; } finally { this.d += 'x'; count += 2; } }
}
class Root {
	static first: i32 = count; static second: i32 = 5; static text: string = 'root';
	static { const k: i32 = count & 1; try { Root.first += k; } finally { Root.second++; count++; } }
	left: i32 = 1; right: i32 = 2;
	constructor() { for (let i: i32 = 0; i < 3; i++) { try { if (i === 1) continue; this.left += i; } finally { this.right += this.left; } } }
}
for (let k: i32 = 0; k < 4; k++) {
	try { const leaf = new Leaf(k); console.log(leaf.a, leaf.b, leaf.name, count); } catch (error) { console.log(error.message, count); }
	try { const twig = new Twig(k); console.log(twig.a, twig.b, twig.name, twig.c, twig.d, twig.e.join('.'), count); } catch (error) { console.log(error.message, count); }
}
const root = new Root(); console.log(Root.first, Root.second, Root.text, root.left, root.right, count);`, [
	'42 2 leaf 43',
	'43 2 leaf 8 dx 1.44 46',
	'47 2 leaf 47',
	'48 2 leaf 7 dx 1.48 50',
	'52 2 leaf 51',
	'53 2 leaf 7 dthreex 1.52 54',
	'three 55',
	'three 56',
	'42 6 root 3 7 56',
], () => {}));

test('a large finally block runs once on each way out', { timeout: 420000 }, t => compareTyped(t, `
function bad(n: i32, k: i32): i32 { if (n === k) throw new Error('bad' + n); return n; }
function mix(n: i32, k: i32): string {
	let a: i32 = 1, b: i32 = 2, c: i32 = 3, s = '';
	for (let i: i32 = 0; i < n; i++) {
		try {
			if (i === 2) continue;
			if (i === 7) break;
			if (i === k + 1) return 'r' + i + s;
			a += bad(i, k);
		} catch (error) { s += 'c'; if (k === 4) throw new Error('again'); }
		finally {
			a = a * 3 + b; b = b ^ a; c = (c + b) & 1023; a = a & 4095;
			a = a * 5 + c; b = (b ^ a) & 65535; c = (c + b * 3) & 1023; a = a & 4095;
			for (let j: i32 = 0; j < 3; j++) { c += j * a; if (c & 1) c = c >> 1; else c = c + 7; }
			a = a * 7 + b; b = (b ^ a) & 65535; c = (c + b * 5) & 1023; a = a & 4095;
			s += i + ':' + (a & 7) + ',';
		}
	}
	return s + a + '/' + b + '/' + c;
}
for (let k: i32 = -2; k < 9; k++) { try { console.log(mix(9, k)); } catch (error) { console.log(error.message); } }`, [
	'0:1,1:6,2:2,3:1,4:5,5:2,6:0,7:0,3288/41394/393',
	'r0',
	'r1c0:1,',
	'0:1,c1:5,2:7,3:2,4:2,5:7,6:1,7:3,2147/16495/144',
	'r30:1,1:6,2:2,',
	'r40:1,1:6,2:2,c3:2,',
	'again',
	'r60:1,1:6,2:2,3:1,4:5,c5:1,',
	'0:1,1:6,2:2,3:1,4:5,5:2,c6:6,7:6,1078/4160/213',
	'0:1,1:6,2:2,3:1,4:5,5:2,6:0,7:0,3288/41394/393',
	'0:1,1:6,2:2,3:1,4:5,5:2,6:0,7:0,3288/41394/393',
], () => {}));

test('a class or record that a try block replaces is the one used after it', { timeout: 420000 }, t => compareTyped(t, `
class A { run(): i32 { return 1; } }
class B extends A { override run(): i32 { return 2; } }
interface Reply { size: i32; }
const good: Reply = { size: 5 };
let failed: i32 = 0;
function check(flag: boolean): void { if (flag) { failed++; throw new Error('failed'); } }
function find(i: i32): Reply | null { return i % 3 === 0 ? null : good; }
function before(flag: boolean): i32 { let op = new A(); try { check(flag); op = new B(); } catch {} return op.run(); }
function after(flag: boolean): i32 { let op = new A(); try { op = new B(); check(flag); op = new A(); } catch {} return op.run(); }
function last(flag: boolean): i32 { let op = new A(); try { check(flag); } catch {} finally { op = new B(); } return op.run(); }
function loop(n: i32): i32 { let op = new A(), s: i32 = 0; for (let i: i32 = 0; i < n; i++) { try { check(i === 2); op = new B(); check(i === 3); op = new A(); } catch { s += 100; } s += op.run(); } return s; }
function reply(n: i32): string {
	let text = '';
	for (let i: i32 = 0; i < n; i++) { let r: Reply | null = null; try { r = find(i); check(i === 4); r = find(i + 1); } catch { text += '!'; } if (r) text += r.size; else text += '-'; }
	return text;
}
for (const flag of [true, false]) console.log(before(flag), after(flag), last(flag), failed);
console.log(loop(6), reply(8), failed);`, [
	'1 2 2 3',
	'2 1 2 3',
	'207 55-5!5-55 6',
], () => {}));

test('a value that only a removed handler could set stays empty', { timeout: 420000 }, t => compareTyped(t, `
interface Item { a: i32; b: i32; }
class Unit { v: i32 = 5; get(): i32 { return this.v; } }
const items: Item[] = [{ a: 1, b: 2 }, { a: 3, b: 4 }];
let n: i32 = 0, kept: Item | null = null, unit: Unit | null = null, last: i32 | null = null;
function find(k: i32): Item | null { return k > 5 ? null : items[k & 1]; }
function record(k: i32): i32 { let item: Item | null = null; try { n++; } catch { item = find(k); } if (item !== null) { item.b++; return item.b; } return -1; }
function captured(k: i32): i32 { try { n++; } catch { kept = find(k); } finally { if (kept) kept.b++; } return kept ? kept.b : -2; }
function object(k: i32): i32 { try { n++; } catch { unit = new Unit(); } if (unit) return unit.get() + unit.v; return -3 - k; }
function numeric(k: i32): i32 { let x: i32 | null = null; try { n++; } catch { x = k; last = k; } if (x !== null) return x + 1; return last === null ? -4 : last * 2; }
function result(k: i32): Item | undefined { try { n++; return undefined; } catch { return items[k & 1]; } }
async function waits(k: i32): Promise<i32> { let item: Item | null = null; try { n++; } catch { item = find(k); } const step = await k; if (item) item.a = step; return item ? item.a : step; }
function mixed(k: i32): string {
	let x: i32 | Item = k, y: i32 | Uint8Array = k, z: Item | bigint = { a: k, b: 1 }, w: i32 | bigint = k;
	try { n++; } catch { x = { a: k, b: k }; y = new Uint8Array(2); z = 5n; w = 5n; }
	return (typeof x === 'object' ? 'item' + x.a : 'x' + (x + 1)) + (typeof y === 'number' ? y * 2 : y[0]) + (typeof z === 'bigint' ? z < k : z.a > 0) + (typeof w === 'bigint' ? 'big' + (w + 1n) : w);
}
async function main(): Promise<void> { for (let k: i32 = 0; k < 3; k++) console.log(record(k), captured(k), object(k), numeric(k), result(k)?.a ?? -5, await waits(k), n, mixed(k)); }
main();`, [
	'-1 -2 -3 -4 -5 0 6 x10false0',
	'-1 -2 -4 -4 -5 1 13 x22true1',
	'-1 -2 -5 -4 -5 2 20 x34true2',
], () => {}));

test('a loop at the end of a handler releases the values of the try block once', { timeout: 420000 }, t => compareTyped(t, `
let failed: i32 = 0;
function check(text: string, k: i32): void { if (k % 3 === 0) { failed++; throw new Error(text + k); } }
async function tick(k: i32): Promise<i32> { return k; }
async function run(n: i32): Promise<string> {
	let sum: i32 = 0, all = '';
	for (let k: i32 = 0; k < n; k++) {
		const text = 'text ' + k, list: i32[] = [k, k + 1, k + 2];
		try { check(text, k); sum += list[1] + text.length; } catch (error) { for (let i: i32 = 0; i < list.length; i++) { sum = sum * 5 + list[i] & 0xffff; if (sum === 77) all += error.message; } }
		try { check(text + '!', k + 1); all += 'x'; } catch (error) { all += error.message.length; while (sum > 9000) sum -= 4000; }
		sum += await tick(k & 3);
	}
	return all + ' ' + sum + ' ' + failed;
}
async function first(n: i32): Promise<i32> {
	let sum: i32 = 0;
	for (let k: i32 = 0; k < n; k++) {
		try { check('late', k + 1); } catch { while (sum > 20) sum -= 4; }
		try { check('last', k); } catch (error) { for (const c of error.message) { if (c === 't') break; sum++; } }
		sum += await (k & 3);
	}
	return sum;
}
async function main(): Promise<void> { console.log(await run(4)); console.log(await run(9)); console.log(await first(30), failed); }
main();`, [
	'xx8x 3478 3',
	'xx8xx8xx8 8761 9',
	'21 29',
], () => {}));

// Owners that the ready await of each function clears, in source order.
// A probe names them in a list, or in a window that covers the first ones.
const bits = word => { let count = 0; for (let rest = word >>> 0; rest; rest &= rest - 1) count++; return count; };
const cleared = ir => [...ir.matchAll(/(?:%probe_\d+ = or i32 %work_\d+, (\d+)\n.*\n)?  %ready_\d+ = call i32 @uvm_aot_await\(ptr %ctx, i32 (\d+), i32 (\d+), i32 (%probe_)?(\d+)\)/g)]
	.map(([, variable, destination, operand, named, fixed]) => {
		const mode = Number(named ? variable : fixed) & ~(1 << 28), upper = destination >>> 16;
		if (mode === 1 || mode === 3) return operand >>> 24;
		if (mode === 4 || mode === 5) return 0;
		if (operand >>> 31) return bits(operand & 0x7fffffff) + (operand & 1 << 30 ? bits(upper) : upper ? 1 : 0);
		assert.ok(operand & 1 << 29, `no list for mode ${mode}`);
		return operand >>> 16 & 255;
	});
test('an await after a handler clears no more values than one without a try block', { timeout: 420000 }, t => compareTyped(t, `
let n: i32 = 0, text = '';
const list: i32[] = [1, 2, 3];
function check(what: string, k: i32): void { if (k % 5 === 4) throw new Error(what + k); }
function note(what: string, more: string): void { n++; text = what.length > more.length ? what : more; }
async function plain(k: i32): Promise<void> { for (let i: i32 = 0; i < 20; i++) { k++; check('late', k * 5); n += await (k & 3); } }
async function call(k: i32): Promise<void> { for (let i: i32 = 0; i < 20; i++) { k++; try { check('late', k); } catch (error) { note(error.message, text); } n += await (k & 3); } }
async function branch(k: i32): Promise<void> { for (let i: i32 = 0; i < 20; i++) { k++; try { check('late', k); } catch (error) { n++; if (error.message.length > 5) note(error.message, text); } n += await (k & 3); } }
async function loop(k: i32): Promise<void> { for (let i: i32 = 0; i < 20; i++) { k++; try { check('late', k); } catch (error) { for (const c of error.message) { if (c === '9') break; n++; } } n += await (k & 3); } }
async function join(k: i32): Promise<void> { for (let i: i32 = 0; i < 20; i++) { k++; try { check('late', k); } catch (error) { text = error.message + n; } n += await (k & 3); } }
async function open(k: i32): Promise<i32> {
	while (true) {
		k++; check('late', k * 5);
		for (let i: i32 = 0; i < 9; i++) n += await (i & 1);
		check('stop', k * 5); note('go' + k, text); if (k > 9) return k;
	}
}
async function again(k: i32): Promise<i32> {
	while (true) {
		k++;
		try { check('late', k); } catch (error) { for (const c of error.message) { if (c === 'x') n++; n += list[1]; } }
		for (let i: i32 = 0; i < 9; i++) n += await (i & 1);
		try { check('stop', k + 2); note('go' + k, text); } catch (error) { if (k > 9) return k; note(error.message, text); }
	}
}
async function main(): Promise<void> {
	for (const k of list) { await plain(k); await call(k); await branch(k); await loop(k); await join(k); console.log(await open(k), await again(k), n, text); }
}
main();`, [
	'10 12 299 late19176',
	'10 12 588 late19473',
	'10 12 867 late19759',
], ir => {
	const [plain, ...others] = cleared(ir);
	assert.equal(others.length, 6);
	assert.ok(plain > 0 && others.every(count => count <= plain), `${others} after ${plain}`);
}));

test('dead values end before a loop with an await and never come from code that does not run', { timeout: 420000 }, t => compareTyped(t, `
let n: i32 = 0, text = 'start', total: f64 = 0;
function check(what: string, k: i32): void { if (k % 5 === 4) throw new Error(what + k); }
function join(a: string, b: string): string { return a.length > 20 ? b + 'x' : a + b; }
async function said(what: string): Promise<string> { return what.slice(0, 9); }
async function before(k: i32): Promise<void> {
	const a = join('late', 'a' + k), b = join(a, 'b' + n), c = join(b, a);
	text = join(join(c, b + a), join(a + 'q', b));
	for (let i: i32 = 0; i < 20; i++) n += await (i & 3);
}
async function inner(k: i32): Promise<void> {
	for (let i: i32 = 0; i < 20; i++) {
		try { check('late', i + k); } catch (error) {
			const a = join(error.message, 'a' + i), b = join(a, 'b' + k), c = join(b, a), d = join(c, b);
			try { check('next', i + n); n += k; } catch (inner) { text = join(a, b) + join(c, d) + error.message + inner.message; }
			for (let j: i32 = 0; j < 5; j++) n += await (j & 1);
		}
		n += await (i & 3);
	}
}
async function never(k: i32): Promise<void> {
	for (let i: i32 = 0; i < 20; i++) {
		try {
			try { check('first', i + k); } catch (error) { text = error.message; } finally { const a = join(text, 'a' + i), b = join(a, 'b' + n), c = join(b, a + 'c'); text = await said(join(c, a + b)); }
			check('last', i + n);
		} catch (error) { n++; }
		n += await (i & 3);
	}
}
async function work(k: i32): Promise<f64> {
	let sum: f64 = 0;
	for (let j: i32 = 0; j < 4; j++) {
		try { check('odd', k + j); } catch (error) {
			if (error.message.length > 2) { for (let i: f64 = 0; i < 1000; i++) { if (i > 500) sum -= i; else sum += i * 3; } }
		}
		sum += await (j & 1);
	}
	return sum;
}
async function main(): Promise<void> {
	for (let k: i32 = 0; k < 4; k++) { await before(k); console.log(n, text); await inner(k); console.log(n, text); await never(k); console.log(n, text); total += await work(k); console.log(total); }
}
main();`, [
	'30 latea0qlatea0b0x', '68 latea0qlatea0b0x', '100 first19a1', '2',
	'130 latea1qlatea1b100x', '172 latea1qlatea1b100x', '202 first19a1', '1504',
	'232 latea2qlatea2b202x', '278 latea2qlatea2b202x', '310 first19a1', '3006',
	'340 latea3qlatea3b310x', '390 latea3qlatea3b310x', '420 first19a1', '4508',
], ir => {
	const [before, handler, inner, never, work] = cleared(ir);
	assert.deepEqual([before, handler], [0, 0]);
	assert.ok(Math.max(inner, never, work) < 4, `${inner} ${never} ${work}`);
	// The loop in the handler of `work` lies in an `if` and still has its integer version.
	assert.equal(ir.match(/^ng1_pre_\d+:/gm)?.length, 1);
}));

test('a loop in front of a loop with an await stays free of releases', { timeout: 420000 }, t => compareTyped(t, `
let n: i32 = 0, text = '', failed: i32 = 0;
function check(what: string, k: i32): void { if (k % 2 === 1) { failed++; throw new Error(what + k); } }
async function list(k: i32, values: i32[], left: i32): Promise<i32> {
	const a = 'late' + k; text = a + a;
	let s: i32 = 0;
	for (const v of values) s += v;
	do { left--; n += await (left & 1); } while (left > 0);
	return s;
}
async function count(k: i32, left: i32): Promise<i32> {
	const a = 'more' + k; text = a + a;
	let s: i32 = 0, i: i32 = 0;
	do { if (i > 50) s -= i; else s += i * 3; i++; } while (i < 100);
	while (left > 0) { left--; n += await (left & 1); }
	while (left < 9) { left++; n += await (left & 1); }
	return s;
}
async function rows(k: i32, map: Map<string, i32>): Promise<void> {
	const a = 'rows' + k; text = a + a;
	for (const [key, v] of map) n += key.length + await v;
}
async function caught(k: i32, left: i32): Promise<void> {
	const a = 'try' + k; text = a + a;
	try { check(text, k); } catch { while (left > 0) { left--; n += await (left & 1); } }
}
async function first(unused: string, left: i32): Promise<void> { do { left--; n += await (left & 1); } while (left > 0); }
async function main(): Promise<void> {
	const map = new Map<string, i32>([['a', 1], ['bc', 2], ['def', 3]]);
	for (let k: i32 = 0; k < 3; k++) {
		const s = await list(k, [1, 2, 3, k], 5) + await count(k, 4); await rows(k, map); await caught(k, 6); await first('q' + k, 3);
		console.log(s, n, text, failed);
	}
}
main();`, [
	'156 22 try0try0 0', '157 47 try1try1 1', '158 69 try2try2 1',
], ir => {
	// The first loops of `list` and `count` run as strips, and the table loop of `rows` keeps its fused step.
	const functions = ir.split(/^define /m).slice(1), strips = functions.map(body => /^strip_start_/m.test(body));
	assert.equal(strips.filter(Boolean).length, 2);
	assert.equal(functions.filter(body => /call [^\n]*@uvm_aot_cursor_row\(/.test(body) && body.includes('@uvm_aot_await(')).length, 1);
	const [list, first, second, rows, caught, start] = cleared(ir);
	assert.deepEqual([list, first, second, caught, start], [0, 0, 0, 0, 0]);
	assert.ok(rows < 7, String(rows));
}));

test('the copy of a finally block for a return works on native numbers', { timeout: 420000 }, t => compareTyped(t, `
const map = new Map<i32, i32>([[1, 2], [3, 4]]), log: i32[] = [];
let n: i32 = 0, failed: i32 = 0;
function rare(k: i32): void { if (k === 7) { failed++; throw new Error('last'); } }
function run(k: i32): i32 {
	let s: i32 = 0;
	for (let i: i32 = 0; i < 50; i++) s = s + (map.get(i & 3) ?? 7) & 1023;
	try { if (k & 1 && k < 6) return 1; rare(k); } finally { const p = map.get(k & 3) ?? 7; log.push(k); n = ((n + p ^ 5) / ((k & 3) + 1) | 0) + 7 & 1023; }
	return s;
}
let sum: i32 = 0;
for (let k: i32 = 0; k < 10; k++) { try { sum = sum + run(k) & 65535; } catch (error) { sum += error.message.length; } }
console.log(sum, n, log.join(), failed);`, [
	'1501 25 0,1,2,3,4,5,6,7,8,9 1',
], ir => {
	const calls = name => ir.match(new RegExp(`call [^\\n]*@uvm_aot_${name}\\(`, 'g'))?.length ?? 0;
	// Only the copy for an error shares its slots.
	assert.equal(calls('map_get'), 1);
	assert.ok(calls('map_get_word') + calls('map_get_scalar') >= 3);
	assert.ok(calls('primitive_scalar') <= 1, String(calls('primitive_scalar')));
}));

test('lists, tables and records keep their direct access around an error', { timeout: 420000 }, t => compareTyped(t, `
interface Point { x: i32; y: f32; }
const points: Point[] = [{ x: 1, y: 2 }, { x: 3, y: 4 }], table = new Map<i32, i32>([[1, 5], [2, 7]]), rows: f32[][] = [[1, 2, 3], [4, 5, 6]];
const shared: i32[] = [1, 2, 3, 4];
let calls: i32 = 0;
function touch(at: i32): i32 {
	calls++;
	if (calls % 5 === 0) { shared.push(calls); points.push({ x: calls, y: 1 }); table.set(calls, 1); rows[0].push(9); throw new Error('at ' + at); }
	if (calls % 7 === 0) { shared.splice(3); rows[1] = [7, 8]; points[0] = { x: 50, y: 5 }; }
	return at;
}
function walk(n: i32): string {
	let sum = 0, failed = 0, total: f32 = 0;
	for (let k = 0; k < n; k++) {
		try { for (let i = 0; i < shared.length; i++) { sum += shared[i]; touch(i); if (i < shared.length) shared[i] = shared[i] + k; } } catch (error) { failed++; sum += shared[shared.length - 1]; }
		try { for (const p of points) { sum += p.x; p.x += touch(1); total += p.y; } } catch (error) { failed += 10; points[0].x++; }
		try { for (let i = 0; i < 9; i++) sum += (table.get(i) ?? 1) * touch(i); } catch (error) { failed += 100; sum += table.get(5) ?? 0; }
		try { for (let i = 0; i < rows.length; i++) for (let j = 0; j < rows[i].length; j++) { total += rows[i][j]; touch(j); } } catch (error) { failed += 1000; total += rows[0][0]; }
	}
	return sum + ' ' + failed + ' ' + total + ' ' + shared.join('.') + ' ' + table.size + ' ' + points.length + ' ' + rows[0].length;
}
console.log(walk(1), walk(4)); console.log(walk(3), calls);`, [
	'34 1110 25 1.2.3.15 5 5 6 421 4440 105 7.8.9.65.70.75 17 17 18',
	'648 3331 96 10.11.12.120.125 27 27 28 125',
], () => {}));
