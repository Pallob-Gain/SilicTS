// SilicTS calls of async functions that do not wait. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

// The host proved that the callee contains no await and that the next
// instruction awaits its result (bits 30 and 31 of the function operand).
const plain = /@uvm_aot_async_call\(ptr %ctx, i32 \d+, i32 32212\d{5},/;

// The expected lines come from Node, so they also fix the order of the tasks.
test('a call of an async function that never waits keeps results, errors and task order', { timeout: 420000 }, t => compareTyped(t, `
interface Item { id: i32; name: string; }
class Box {
	total: i32 = 0;
	last: Item = { id: 0, name: 'none' };
	async add(n: i32): Promise<i32> { this.total += n; return this.total; }
	async keep(item: Item): Promise<Item> { const old = this.last; this.last = item; return old; }
	async check(n: i32): Promise<i32> { if (n % 3 === 2) throw new Error('bad ' + n); return this.add(n); }
	async quiet(n: i32): Promise<void> { if (n < 0) return; this.total--; }
}
const order: string[] = [];
function other(name: string, steps: i32): void {
	let p = Promise.resolve(0);
	for (let i = 0; i < steps; i++) p = p.then(() => { order.push(name + i); return 0; });
}
async function same(item: Item): Promise<Item> { return item; }
async function pick(a: Item, b: Item, first: boolean): Promise<Item> { return first ? a : b; }
async function text(n: i32): Promise<string> { return 'n' + n; }
async function list(n: i32): Promise<i32[]> { const out: i32[] = []; for (let i = 0; i < n; i++) out.push(i * n); return out; }
async function fail(n: i32): Promise<Item> { if (n > 1) throw new Error('fail ' + n); return { id: n, name: 'ok' }; }
async function caught(n: i32): Promise<string> { try { if (n > 1) throw new Error('in ' + n); return 'fine'; } catch (e) { return e.message; } finally { order.push('f' + n); } }
async function through(n: i32): Promise<i32> { const p = wait(n); return p; }
async function wait(n: i32): Promise<i32> { await 0; return n + 1; }
async function maybe(n: i32): Promise<string | null> { return n % 2 === 0 ? null : 'odd' + n; }
async function deep(n: i32): Promise<i32> { if (n === 0) return 0; const p = deep(n - 1); order.push('d' + n); return (await p) + 1; }
async function starter(box: Box): Promise<i32> { const p = box.add(5); order.push('s'); const q = box.add(6); return (await p) * 100 + await q; }

async function round(box: Box, k: i32): Promise<void> {
	const item: Item = { id: k, name: 'item' + k };
	other('a', 6);
	order.push('x' + await box.add(k));
	order.push((await same(item)).name + (await pick(item, box.last, k % 2 === 0)).id);
	order.push((await box.keep(item)).name + box.last.name);
	other('b', 9);
	order.push(await text(k) + (await list(k)).join('.'));
	try { order.push('c' + await box.check(k)); } catch (e) { order.push(e.message); }
	try { const it = await fail(k); order.push(it.name + it.id); } catch (e) { order.push(e.message); }
	order.push(await caught(k));
	other('t', 8);
	order.push('t' + await through(k));
	order.push(await maybe(k) ?? 'null');
	await box.quiet(k - 1);
	order.push('d' + await deep(3) + ' ' + await starter(box) + ' ' + box.total);
	const pending = fail(k), all = await Promise.all([box.add(1), wait(2), through(3)]);
	try { const it = await pending; order.push(it.name); } catch (e) { order.push('late ' + e.message); }
	order.push(all.join('/'));
	console.log(order.join(' '));
	order.length = 0;
}
async function main(): Promise<void> {
	const box = new Box();
	for (let k: i32 = 0; k < 4; k++) await round(box, k);
	await wait(0);
	let sum: i32 = 0;
	for (let i: i32 = 0; i < 100; i++) { sum += await box.add(i); if (i % 10 === 0) await box.quiet(i); try { sum += await box.check(i); } catch (e) { sum -= i; } }
	console.log(sum, box.total);
	const texts: string[] = [];
	for (let i: i32 = 0; i < 20; i++) texts.push(await text(i));
	console.log(texts.join(''));
	fail(5).then(() => console.log('no'), (e: Error) => console.log('rejected', e.message));
	await box.check(5);
}
main().catch((e: Error) => console.log('end', e.message));
`, [
	'a0 x0 a1 a2 item00 a3 noneitem0 a4 b0 a5 b1 n0 b2 b3 b4 c0 b5 ok0 f0 b6 fine b7 t0 b8 t1 t2 t1 t3 null t4 d1 d2 d3 t5 t6 t7 s d3 511 11 ok 12/3/4',
	'a0 x13 a1 a2 item10 a3 item0item1 a4 b0 a5 b1 n10 b2 b3 b4 c14 b5 ok1 f1 b6 fine b7 t0 b8 t1 t2 t2 t3 odd1 t4 d1 d2 d3 t5 t6 t7 s d3 1824 24 ok 25/3/4',
	'a0 x27 a1 a2 item22 a3 item1item2 a4 b0 a5 b1 n20.2 b2 bad 2 b3 fail 2 f2 b4 in 2 b5 t0 b6 t1 b7 t2 t3 b8 t3 null t4 d1 d2 d3 t5 t6 t7 s d3 3137 37 late fail 2 38/3/4',
	'a0 x41 a1 a2 item32 a3 item2item3 a4 b0 a5 b1 n30.3.6 b2 b3 b4 c44 b5 fail 3 f3 b6 in 3 b7 t0 b8 t1 t2 t4 t3 odd3 t4 d1 d2 d3 t5 t6 t7 s d3 4854 54 late fail 3 55/3/4',
	'466780 8295',
	'n0n1n2n3n4n5n6n7n8n9n10n11n12n13n14n15n16n17n18n19',
	'rejected fail 5',
	'end bad 5',
], ir => assert.match(ir, plain)));

test('async members are called directly', { timeout: 420000 }, t => compareTyped(t, `
abstract class Base {
	total: i32 = 0;
	async add(n: i32): Promise<i32> { this.total += n; await 0; return this.total; }
	async twice(n: i32): Promise<i32> { return await this.add(n) + await this.add(n); }
	abstract name(): string;
	async show(): Promise<string> { const n = this.name(); await 0; return \`\${n}:\${this.total}\`; }
}
class Left extends Base {
	override name(): string { return 'left'; }
	override async add(n: i32): Promise<i32> { const r = await super.add(n * 2); return r + 1; }
}
class Right extends Base {
	override name(): string { return 'right'; }
	async fail(n: i32): Promise<i32> { if (n > 2) throw new Error('late ' + n); this.total--; return n; }
}
class Plain {
	static count: i32 = 0;
	static async tick(): Promise<i32> { this.count++; return this.count; }
	async none(a: i32, b: string): Promise<string> { return b + a; }
	get later(): Promise<i32> { return this.pure(4); }
	async pure(a: i32): Promise<i32> { return a * 2; }
}
async function step(b: Base, n: i32): Promise<i32> { return b.add(n); }
async function main(): Promise<void> {
	const l = new Left(), r = new Right(), p = new Plain();
	console.log(await l.twice(3), l.total, await r.twice(5), r.total);
	for (let i: i32 = 0; i < 4; i++) {
		const b: Base = i % 2 === 0 ? l : r;
		console.log(await b.add(i), await b.show(), await step(b, i));
		try { console.log(await r.fail(i)); } catch (e) { console.log(e.message); }
	}
	console.log(await p.none(1, 'x'), await Plain.tick(), await Plain.tick(), await p.later);
	const all = await Promise.all([l.add(1), r.add(1), p.pure(7)]);
	console.log(all.join(','));
	const pending = r.fail(9);
	console.log('before');
	try { await pending; } catch (e) { console.log('caught', e.message); }
	l.add(100).then(v => console.log('then', v));
	console.log('last', l.total);
	const m = p.none;
	console.log(await m.call(p, 3, 'm'));
}
await main();
`, [
	'20 12 15 10',
	'13 left:12 13',
	'0',
	'10 right:10 11',
	'1',
	'17 left:16 21',
	'2',
	'12 right:12 15',
	'late 3',
	'x1 1 2 8',
	'23,16,14',
	'before',
	'caught late 9',
	'last 222',
	'm3',
	'then 223',
], ir => {
	assert.match(ir, plain);
	// 13 calls and accessor bodies name their target. Only a receiver of
	// two classes, a stored function and the Promise members look one up.
	assert.ok(ir.match(/call i32 @uvm_aot_async_call\(/g).length >= 13);
}));

test('objects that async functions receive and return keep direct fields', { timeout: 420000 }, t => compareTyped(t, `
class Pid {
	private sum: f32 = 0;
	private last: f32 = 0;
	constructor(readonly kp: f32, readonly ki: f32) {}
	step(error: f32): f32 {
		this.sum += error;
		const out = this.kp * error + this.ki * this.sum - this.last;
		this.last = error;
		return out;
	}
}
interface Range { low: i32; high: i32; }
const errors: f32[] = [1, 2.5, -4, 8];
async function passed(pid: Pid, list: f32[]): Promise<f32> {
	let total: f32 = 0;
	for (const x of list) total += pid.step(x);
	return total;
}
async function waited(pid: Pid, list: f32[], scale: f32, on: boolean): Promise<f32> {
	let total: f32 = 0;
	for (const x of list) total += pid.step(x);
	await 0;
	for (const x of list) total += pid.step(x) * scale;
	if (on) await 0;
	return on ? total : -total;
}
async function make(k: f32): Promise<Pid> { if (k > 5) await 0; return new Pid(k, 0.5); }
async function range(n: i32): Promise<Range> { if (n > 2) await 0; return { low: -n, high: n * 2 }; }
async function received(list: f32[]): Promise<f32> {
	const pid = await make(2);
	let total: f32 = 0;
	for (const x of list) total += pid.step(x);
	return total;
}
async function width(n: i32): Promise<i32> {
	const r = await range(n);
	let sum: i32 = 0;
	for (let i: i32 = r.low; i < r.high; i++) sum += r.high - r.low;
	return sum;
}
async function main(): Promise<void> {
	console.log(await passed(new Pid(1.5, 0.25), errors), await waited(new Pid(1.5, 0.25), errors, 2, true));
	console.log(await waited(new Pid(1, 0.25), errors, 3, false), await received(errors));
	console.log(await width(1), await width(5));
}
main();
`, ['14.625 42.875', '-42 21.25', '9 225'], ir => {
	// Bit 24 admits an ordinary object, such as an instance of Pid. Without
	// it the runtime would read every field.
	const views = [...ir.matchAll(/call ptr @uvm_aot_record_view\(ptr %ctx, i32 \d+, i32 (\d+)\)/g)];
	assert.ok(views.filter(([, layout]) => layout & 1 << 24).length >= 5);
}));

test('an async function with scalar work only runs like an ordinary scalar function', { timeout: 420000 }, t => compareTyped(t, { expandCalls: false, source: `
let calls = 0;
function clamp(x: i32, hi: i32): i32 { if (x < 0) return 0; return x > hi ? hi : x; }
function twice(x: i32): i32 { return clamp(x * 2, 40); }
function loud(x: i32): i32 { calls++; return x; }
function deep(n: i32): i32 { return n < 1 ? 0 : deep(n - 1) + 1; }
async function viaCall(x: i32): Promise<i32> { return twice(x) + clamp(x, 3) % 5; }
async function odd(x: i32): Promise<boolean> { return x % 2 !== 0; }
async function ratio(a: f64, b: f64): Promise<f64> { return a / b + Math.sqrt(a); }
async function toByte(x: f64): Promise<u8> { return Math.trunc(x); }
async function viaLoud(x: i32): Promise<i32> { return loud(x) + 1; }
async function viaDeep(n: i32): Promise<i32> { return deep(n); }
const order: string[] = [];
async function watch(): Promise<void> { for (let i = 0; i < 4; i++) { order.push('w' + i); await 0; } }
async function main(): Promise<void> {
	const other = watch();
	let s = 0, r = 0.0, b = 0;
	for (let i = 0; i < 9; i++) {
		s += await viaCall(i);
		if (await odd(i)) s += 100;
		r += await ratio(i, i + 1);
		b += await toByte(i * 20.7);
		s += await viaLoud(i) + await viaDeep(i);
		if (i < 2) order.push('m' + i);
	}
	await other;
	console.log(s, r, b, calls, order.join());
}
await main();` }, ['574 22.47703227206747 741 9 w0,w1,w2,w3,m0,m1'], ir => {
	// Only the calls with an effect and the recursion keep the async form.
	const targets = new Set([...ir.matchAll(/@uvm_aot_async_call\(ptr %ctx, i32 \d+, i32 (\d+),/g)].map(match => match[1] % 2 ** 30));
	assert.equal(targets.size, 4);
}));

test('a division by zero in an async function still ends the program there', { timeout: 420000 }, t => compareTyped(t, `
async function part(a: i32, b: i32): Promise<i32> { return a % b; }
for (let i = 3; i >= 0; i--) { try { console.log(await part(7, i)); } catch (e) { console.log('caught'); } }`,
['1', '1', '0'], () => {}, 'primitive integer division by zero'));

test('a small async method is expanded at an awaited call and keeps the task order', { timeout: 420000 }, t => compareTyped(t, `
class Sensor {
	total: i32 = 0; gain: f32 = 1.5; name = 'n'; list: i32[] = [3, 5];
	async read(k: i32): Promise<i32> { this.total += k; return this.total; }
	async scale(x: f32): Promise<f32> { if (x < 0) return 0; this.gain = this.gain * x; return this.gain; }
	async label(): Promise<string> { return this.name + this.total; }
	async at(i: i32): Promise<i32> { return this.list[i]; }
	async clear(): Promise<void> { this.total = 0; }
	async check(n: i32): Promise<i32> { if (n > 6) throw new Error('high ' + n); return n; }
}
class Queue { next: Promise<i32> = Promise.resolve(7); async later(): Promise<i32> { return this.next; } }
const order: string[] = [];
async function watch(): Promise<void> { for (let i = 0; i < 40; i++) { order.push('w' + i); await 0; } }
async function round(d: Sensor): Promise<void> {
	const queue = new Queue(); let sum = 0, text = '';
	for (let i = 0; i < 9; i++) {
		sum += await d.read(i); order.push('r' + i);
		const kept = d.read(1); sum += await kept; sum += await kept;
		await d.scale(i % 2 === 0 ? 0.5 : 2);
		text += await d.label(); order.push('l' + i);
		sum += await d.at(i % 2);
		if (i === 4) await d.clear();
		sum += await queue.later(); order.push('p' + i);
		try { sum += await d.check(i); } catch (e) { order.push(e.message); }
	}
	console.log(sum, text, d.total, f64(d.gain));
}
const other = watch(); await round(new Sensor()); await other;
console.log(order.join(' '));
`, [
	'425 n1n3n6n10n15n6n13n21n30 30 0.75',
	'w0 w1 r0 w2 w3 w4 w5 l0 w6 w7 w8 w9 p0 w10 w11 r1 w12 w13 w14 w15 l1 w16 w17 w18 w19 p1 w20 w21 r2 w22 w23 w24 w25 l2 w26 w27 w28 w29 p2 w30 w31 r3 w32 w33 w34 w35 l3 w36 w37 w38 w39 p3 r4 l4 p4 r5 l5 p5 r6 l6 p6 r7 l7 p7 high 7 r8 l8 p8 high 8',
], ir => {
	// Left are main and watch, a kept Promise, a returned Promise and a body that throws.
	const calls = [...ir.matchAll(/@uvm_aot_async_call\(ptr %ctx, i32 \d+, i32 (\d+),/g)].map(match => match[1] % 2 ** 30);
	assert.equal(new Set(calls).size, 5);
}));

test('an error of an expanded async method reaches its handler after the same turn', { timeout: 420000 }, t => compareTyped(t, `
class Dev { v: i32 = 0; name = 'd';
	async read(k: i32): Promise<i32> { if (k % 5 === 3) throw new Error('high ' + k); this.v += k; return this.v; }
	async write(k: i32): Promise<void> { if (k > 6) { this.v = 0; throw new Error('w' + k); } this.v = k; }
	async never(k: i32): Promise<i32> { this.v -= k; throw new Error('never ' + this.v); } }
const order: string[] = [];
async function watch(): Promise<void> { for (let i = 0; i < 60; i++) { order.push('w' + i); await 0; } }
async function one(d: Dev): Promise<i32> { let s = 0; for (let i = 0; i < 9; i++) { s += await d.read(i); order.push('one' + i); } return s; }
async function two(d: Dev): Promise<i32> {
	let s = 0;
	for (let i = 0; i < 9; i++) {
		try { s += await d.read(i); order.push('r' + i); await d.write(i); order.push('v' + d.v); s += await d.never(i); }
		catch (e) { order.push(e.message); s += 100; }
		finally { s++; order.push('f' + i); }
		try { try { await d.write(i + 3); } finally { order.push('in' + i); } } catch (e) { order.push('out ' + e.message); }
	}
	return s;
}
const w = watch();
one(new Dev()).then(v => order.push('done ' + v), (e: Error) => order.push('lost ' + e.message));
order.push('two ' + await two(new Dev()));
await w; console.log(order.join(' '));
`, ['w0 w1 one0 r0 w2 one1 v0 w3 one2 never 0 f0 w4 in0 w5 lost high 3 r1 w6 v1 w7 never 0 f1 w8 in1 w9 r2 w10 v2 w11 never 0 f2 w12 in2 w13 high 3 f3 w14 in3 w15 r4 w16 v4 w17 never 0 f4 w18 in4 out w7 w19 r5 w20 v5 w21 never 0 f5 w22 in5 out w8 w23 r6 w24 v6 w25 never 0 f6 w26 in6 out w9 w27 r7 w28 w7 f7 w29 in7 out w10 w30 high 8 f8 w31 in8 out w11 w32 two 947 w33 w34 w35 w36 w37 w38 w39 w40 w41 w42 w43 w44 w45 w46 w47 w48 w49 w50 w51 w52 w53 w54 w55 w56 w57 w58 w59'], ir => {
	// Only main, the two loops and their observer are still called.
	assert.match(ir, /@uvm_aot_async_call/);
	const calls = [...ir.matchAll(/@uvm_aot_async_call\(ptr %ctx, i32 \d+, i32 (\d+),/g)].map(match => match[1] % 2 ** 30);
	assert.equal(new Set(calls).size, 3);
}));

// The body can also fail in a call or a callback. It then needs a handler that takes the turn.
const failing = `
const order: string[] = [];
async function watch(): Promise<void> { for (let i = 0; i < 40; i++) { order.push('w' + i); await 0; } }
function risky(n: i32): i32 { if (n % 4 === 3) throw new Error('n' + n); let s = 1; for (let i = 0; i < n; i++) s = s * 2 + i; return s; }
async function call(n: i32): Promise<i32> { order.push('in' + n); const r = risky(n); order.push('out' + n); return r + 1; }
async function own(n: i32): Promise<i32> {
	let r = 0;
	try { r = risky(n); } catch (e) { order.push('own ' + e.message); r = 1; } finally { order.push('fin' + n); }
	if (n === 6) throw new Error('six');
	return r + risky(n + 2);
}
async function run(f: (n: i32) => i32, n: i32): Promise<i32> { return f(n) * 2; }
async function text(n: i32): Promise<string> { switch (n % 3) { case 0: return 'zero'; case 1: throw new Error('one'); default: return 't' + risky(n); } }
class Meter { total: i32 = 0;
	check(n: i32): i32 { if (n > 5) throw new Error('over ' + n); this.total += n; let k = 0; for (let i = 0; i < 3; i++) k += i * n; return k; }
	async add(n: i32): Promise<i32> { this.total++; const v = this.check(n); this.total++; return v + this.total; } }
async function lost(m: Meter): Promise<i32> { let s = 0; for (let i = 0; i < 9; i++) { s += await call(i); s += await m.add(i); order.push('l' + s); } return s; }
async function all(m: Meter, f: (n: i32) => i32): Promise<string> {
	let s = 0, out = '';
	for (let i = 0; i < 8; i++) {
		try { s += await own(i); s += await call(i); } catch (e) { order.push('c ' + e.message); s++; } finally { order.push('f' + i); }
		try { try { s += await run(f, i); } finally { order.push('in' + i); } out += await text(i); } catch (e) { order.push('out ' + e.message); }
		if (i === 3) continue;
		try { s += await m.add(i); } catch (e) { order.push(e.message); if (i > 6) break; }
	}
	return s + out + m.total;
}
const w = watch();
lost(new Meter()).then(v => order.push('done ' + v), (e: Error) => order.push('lost ' + e.message));
order.push(await all(new Meter(), n => { if (n === 2 || n > 6) throw new Error('f' + n); return n + 1; }));
await w; console.log(order.join(' '));
`;
test('an async body that fails in a call is expanded and keeps the task order', { timeout: 420000 }, t => compareTyped(t, failing, [
	'w0 in0 out0 fin0 w1 in0 out0 w2 l4 in1 out1 f0 w3 in0 w4 l15 in2 out2 w5 fin1 w6 l36 in3 c n3 f1 w7 in1 w8 lost n3 out one w9 fin2 w10 in2 out2 w11 f2 w12 in2 out f2 w13 own n3 fin3 w14 in3 w15 c n3 f3 w16 in3 w17 fin4 w18 in4 out4 w19 f4 w20 in4 w21 out one w22 fin5 w23 c n7 f5 w24 in5 w25 w26 fin6 w27 c six f6 w28 in6 w29 w30 over 6 own n7 fin7 w31 in7 w32 c n7 f7 w33 in7 out f7 w34 over 7 w35 1440zerozerot58zero24 w36 w37 w38 w39',
], ir => {
	const calls = [...ir.matchAll(/@uvm_aot_async_call\(ptr %ctx, i32 \d+, i32 (\d+),/g)].map(match => match[1] % 2 ** 30);
	assert.equal(new Set(calls).size, 3, 'only watch, lost and all are called');
}));

// A body without an await runs in the frame of its caller. Its own Promise is
// made at the end, but it counts against the limit from the start.
const crowded = (count, code, body = 'const p = execute(3); console.log(await p);') => `${code}
const keep: Promise<i32>[] = [];
for (let i = 0; i < ${count}; ++i) keep.push(new Promise<i32>(() => {}));
console.log('full', keep.length);
${body} console.log(keep.length);`; // Without this read, the first wait frees the list.
const full = 'live promise limit exceeded (256)';
// The program keeps this Promise, so only the first mark is set.
const observed = /@uvm_aot_async_call\(ptr %ctx, i32 \d+, i32 10737418\d\d,/;
const limits = [
	['an executor', 254, `async function execute(n: i32): Promise<i32> { return new Promise<i32>(resolve => { console.log('started'); resolve(n); }); }`,
		['full 254'], full],
	['a Promise that the body drops', 254, `const nap = (v: i32): Promise<i32> => Promise.resolve(v);
async function execute(n: i32): Promise<i32> { nap(n); console.log('made'); return 7; }`, ['full 254'], full],
	['nested calls', 253, `async function execute(n: i32): Promise<i32> { console.log('deep', n); if (n > 0) { execute(n - 1); console.log('back', n); } return n; }`,
		['full 253', 'deep 3', 'deep 2'], full],
	// The program itself counts as one more after its first wait. A call that
	// ends with an error gives its place back.
	['nothing after many caught errors', 253, `async function fail(n: i32): Promise<i32> { if (n > 0) throw new Error('high'); return n; }
async function execute(n: i32): Promise<i32> { console.log('in'); return n; }
for (let i = 0; i < 600; i++) { try { await fail(i % 2); } catch (e) { if (i === 599) console.log(e.message); } }`,
		['high', 'full 253', 'in', '3', '253'], undefined],
	// The interpreter still holds the Promise of the last call here. Native code
	// makes none for an awaited call, except close to the limit. A body that runs
	// inside of its caller needs none at all, so this program keeps its calls.
	['awaited calls', 254, `let sum: i32 = 0;
async function execute(n: i32): Promise<i32> { console.log('in', n); return n + 1; }`, ['full 254', 'in 0', 'out 1'], full,
		`for (let i: i32 = 0; i < 3; i++) { sum += await execute(i); console.log('out', sum); }`, { expandCalls: false, checkExpanded: false }],
	['Promises in a list of the body', 253, `const nap = (v: i32): Promise<i32> => Promise.resolve(v);
async function execute(n: i32): Promise<i32> { const own: Promise<i32>[] = []; for (let i = 0; i < n; i++) { own.push(nap(i)); console.log('nap', i); } return own.length; }`,
		['full 253', 'nap 0', '1'], full, `console.log(await execute(1)); console.log(await execute(2));`],
];
for (const [name, count, code, logs, trap, body, options] of limits) {
	test(`the Promise limit stops ${name} in an async function at the same place`, { timeout: 420000 }, t =>
		compareTyped(t, { source: crowded(count, code, body), ...options }, logs, ir => assert.match(ir, body ? plain : observed), trap));
}
