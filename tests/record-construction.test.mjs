// SilicTS sealed record construction parity. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';

const plain = ir => (ir.match(/%object_\d+ = call ptr @uvm_aot_alloc_scalar\(ptr %ctx, i32 \d{1,4},/g) ?? []).length;
// Bit 16 of the destination asks for a body on a shared page.
const paged = ir => (ir.match(/%object_\d+ = call ptr @uvm_aot_alloc_scalar\(ptr %ctx, i32 (?:6553[6-9]|655[4-9]\d|65[6-9]\d\d),/g) ?? []).length;

test('records pushed onto an array ask for a page and a local record does not', { timeout: 300000 }, async t => {
	await compareTyped(t, { expandCalls: false, source: `
class Point { x: int; y: int; constructor(x: int, y: int) { this.x = x; this.y = y; } }
class Tint { r: f32; on: boolean; constructor(r: f32, on: boolean) { this.r = r; this.on = on; } }
function make(x: int): Point { if (x > 1000) return make(x - 1); const made = new Point(x, 6); if (x > 100) made.y += x; return made; }
function run(count: int): void {
	const points: Point[] = [], tints: Tint[] = [];
	for (let i = 0; i < count; i++) {
		points.push(new Point(i, i * 3));
		const tint = new Tint(f32(i) * f32(0.5), i % 3 === 0);
		tints.push(tint);
	}
	const spare = make(points.length + 95), other = make(5);
	let total: int = 0, lit: int = 0;
	for (let i = 0; i < points.length; i++) { const p = points[i]; total += p.x * 1000 + p.y; }
	for (let i = 0; i < tints.length; i++) { const c = tints[i]; if (c.on) lit += int(c.r * f32(2)); }
	for (let i = 1; i < points.length; i += 3) { points[i] = points[0]; const p = points[i]; p.x = 77; }
	console.log(points.length, tints.length, total, lit, spare.x, spare.y, other.y, points[0].x);
}
run(40);
run(9);
` }, ['40 40 782340 273 135 141 6 77', '9 9 36108 9 104 110 6 77'], ir => {
		assert.equal(paged(ir), 2, 'both pushed records');
		assert.equal(plain(ir), 1, 'the returned record');
	});
});

test('a push which exceeds the container quota fails at the same record', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class Point { x: int; y: int; constructor(x: int, y: int) { this.x = x; this.y = y; } }
function grow(count: int): int {
	const list: Point[] = [];
	for (let i = 0; i < count; i++) {
		if (i % 341 === 0 || i > 1021) console.log(i, list.length);
		list.push(new Point(i, count));
	}
	return list.length;
}
console.log(grow(600));
console.log(grow(700));
console.log(grow(2000));
`, ['0 0', '341 341', '600', '0 0', '341 341', '682 682', '700', '0 0', '341 341', '682 682', '1022 1022', '1023 1023'], ir => assert.equal(paged(ir), 1), 'ordinary object/array/collection/iterator limit exceeded (1024)');
});

const runs = ir => [...ir.matchAll(/%page_\d+ = call ptr @uvm_aot_try_emplace_run\(/g)].length;

test('a full page accepts any scalar field value and keeps every local exact', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class Body { x: f32; id: int; on: boolean; constructor(x: f32, id: int, on: boolean) { this.x = x; this.id = id; this.on = on; } }
class Wide { n: i64; r: f64; k: u8; constructor(n: i64, r: f64, k: u8) { this.n = n; this.r = r; this.k = k; } }
const bodies: Body[] = [], wides: Wide[] = [];
function sumBodies(): void {
	let x: f32 = f32(0), ids: int = 0, lit: int = 0;
	for (let i = 0; i < bodies.length; i++) { const b = bodies[i]; x += b.x; ids = (ids * 31 + b.id) & 0xffffff; lit = lit * 2 % 1000003; if (b.on) lit += 1; }
	console.log(bodies.length, x, ids, lit);
}
function expressions(count: int, scale: f32): void {
	for (let i = 0; i < count; i++) bodies[i] = new Body(f32(i) * scale, i * i - 7, (i & 3) === 1);
	sumBodies();
}
function carried(count: int): void {
	let seed: int = 77;
	for (let i = 0; i < count; i++) {
		seed = (seed * 109 + 853) & 0xfff;
		bodies[i] = new Body(f32(seed) / f32(8), seed, seed > 2000);
	}
	console.log(seed);
	sumBodies();
}
function wide(count: int, base: i64): void {
	let last: i64 = i64(3);
	for (let i = 0; i < count; i++) {
		wides[i] = new Wide(last, f64(i) / 8, i & 127);
		last += base;
	}
	let n: i64 = i64(0), r: f64 = 0, k: int = 0;
	for (let i = 0; i < wides.length; i++) { const w = wides[i]; n += w.n; r += w.r; k += w.k; }
	console.log(last, n, r, k);
}
function run(count: int): void {
	for (let i = bodies.length; i < count; i++) { bodies.push(new Body(f32(-1), -3, true)); wides.push(new Wide(i64(5), 5, u8(5))); }
	const kept = bodies[9];
	expressions(count, f32(0.5));
	carried(count);
	expressions(count - 5, f32(-2));
	expressions(-4, f32(1));
	wide(count, i64('5000000000'));
	console.log(kept.x, kept.id, kept.on);
}
run(23);
run(100);
`, [
		'23 126.5 7780790 236956', '3072', '23 5351.875 13815817 396355', '23 1019.75 8750997 236957',
		'23 1019.75 8750997 236957', '115000000003 1265000000069 31.625 253', '-1 -3 true',
		'100 2475 8435158 800831', '1977', '100 24702.75 10383218 704736', '100 -6991.625 3743301 800849',
		'100 -6991.625 3743301 800849', '500000000003 24750000000300 618.75 4950', '-18 74 true',
	], ir => {
		assert.equal(runs(ir), 3, 'arithmetic, a carried value and wide fields');
	});
});

// Other closures assign the variables, so each loop accesses the variables themselves.
test('a full page reads and writes captured variables in the order of its records', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class P { x: int; y: f64; on: boolean; constructor(x: int, y: f64, on: boolean) { this.x = x; this.y = y; this.on = on; } }
const list: P[] = [];
for (let i: int = 0; i < 40; i++) list.push(new P(0, 0, false));
let scale: int = 1, seed: int = 7, shift: f64 = 0.5, odd: boolean = false;
function change(): void { scale += 2; shift *= -3; odd = !odd; }
function show(name: string): void {
	let x: int = 0, y: f64 = 0, on: int = 0;
	for (let i: int = 0; i < list.length; i++) { const p = list[i]; x = (x * 31 + p.x) & 0xffffff; y += p.y * i; if (p.on) on += i; }
	console.log(name, x, y, on, seed, odd);
}
function reads(count: int): void { for (let i: int = 0; i < count; i++) list[i] = new P(i * scale, shift, odd); }
function writes(count: int): void {
	for (let i: int = 0; i < count; i++) {
		seed = (seed * 109 + 853) & 0xfff;
		list[i] = new P(seed, shift, odd);
		odd = seed > 2000;
	}
}
reads(40); show('reads');
change(); reads(33); show('reads');
writes(40); show('writes');
change(); writes(21); show('writes');
`, ['reads 981012 390 0 7 false', 'reads 13357044 -666 528 7 true', 'writes 2214548 -1170 389 1279 false', 'writes 9887420 90 343 1876 false'], ir => {
		assert.equal(runs(ir), 2, 'reads and writes');
	});
});

test('a page never crosses an effect, a trap or a loop it cannot count', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class P { x: int; y: int; constructor(x: int, y: int) { this.x = x; this.y = y; } }
const list: P[] = [], other: P[] = [], from: int[] = [];
let ticks: int = 0;
function next(x: int): int { ticks++; if (ticks % 40 === 0) console.log('tick', ticks); return x + ticks; }
function show(name: string): void {
	let h: int = 0, k: int = 0;
	for (let i = 0; i < list.length; i++) { const p = list[i]; h = (h * 31 + p.x * 7 + p.y) & 0xffffff; }
	for (let i = 0; i < other.length; i++) { const p = other[i]; k = (k * 31 + p.x * 7 + p.y) & 0xffffff; }
	console.log(name, h, k);
}
function effect(count: int): void { for (let i = 0; i < count; i++) list[i] = new P(next(i), i); }
function stepTwo(count: int): void { for (let i = 0; i < count; i += 2) list[i] = new P(i, i * 5); }
function skips(count: int): void { for (let i = 0; i < count; i++) { list[i] = new P(i, i * 9); i += i & 1; } }
function shrinks(count: int): void { let end: int = count; for (let i = 0; i < end; i++) { list[i] = new P(i, end); end = end - (i & 1); } }
function chooses(count: int): void { for (let i = 0; i < count; i++) list[i] = new P(i % 3 === 0 ? i * 2 : 4, i); }
function offset(count: int): void { for (let i = 0; i < count - 1; i++) list[i + 1] = new P(i * 2, i); }
function reads(count: int): void { for (let i = 0; i < count; i++) list[i] = new P(from[i] * 2, i); }
function pairs(count: int): void { for (let i = 0; i < count; i++) { list[i] = new P(i * 3, i); other[i] = new P(i, i * 4); } }
function leaves(count: int): void { for (let i = 0; i < count; i++) { if (i * i > 300) break; list[i] = new P(i * 6, i); } }
for (let i = 0; i < 64; i++) { list.push(new P(0, 0)); other.push(new P(1, 1)); from.push(i * 11); }
effect(64); show('effect');
stepTwo(64); show('two');
skips(64); show('skips');
shrinks(64); show('shrinks');
chooses(64); show('chooses');
offset(64); show('offset');
reads(64); show('reads');
pairs(64); show('pairs');
leaves(64); show('leaves');
`, [
		'tick 40', 'effect 7331296 4464640', 'two 12756576 4464640', 'skips 5464448 4464640',
		'shrinks 196602 4464640', 'chooses 1975918 4464640', 'offset 10731505 4464640',
		'reads 9524064 4464640', 'pairs 6980288 3490144', 'leaves 5542077 3490144',
	], ir => assert.equal(runs(ir), 0));
});

test('a division in a grouped field traps at its own record', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class P { x: int; y: int; constructor(x: int, y: int) { this.x = x; this.y = y; } }
const list: P[] = [];
function divide(count: int, by: int): void { for (let i = 0; i < count; i++) list[i] = new P(i, 100 / (by - i)); }
for (let i = 0; i < 32; i++) list.push(new P(-1, -1));
divide(32, 40);
console.log(list[0].y, list[31].y);
divide(32, 19);
`, ['2 11'], ir => assert.equal(runs(ir), 0), 'primitive integer division by zero');
});

test('a class keeps direct fields when its list field starts with elements', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class Lamp {
	name: string = 'lamp'; levels: i32[] = [10, 20, 30]; marks: boolean[] = [true, false]; on: boolean = false;
	at(i: i32): i32 { return this.levels[i]; }
	raise(): void { for (let i = 0; i < this.levels.length; i++) this.levels[i] += 1; this.on = !this.on; }
}
class Pair {
	items: i32[]; names: string[]; sizes: f32[];
	constructor(a: i32, b: i32) { this.items = [a, b, a * b]; this.names = ['p', 'q']; this.sizes = [f32(a) / f32(2), 0.25]; }
	sum(): i32 { let total: i32 = 0; for (const v of this.items) total += v; return total; }
}
class Ring {
	head: i32 = 0; items: i32[] = [0, 0, 0, 0];
	push(value: i32): void { this.items[this.head] = value; this.head = (this.head + 1) % this.items.length; }
}
let calls: i32 = 0;
function next(): i32 { calls++; console.log('argument', calls); return calls; }
const a = new Lamp(), b = new Lamp();
a.raise(); b.levels.push(7); b.marks[1] = true;
console.log(a.at(0), b.at(0), a.levels.length, b.levels.length, b.at(3), a.on, b.on, a.marks[1], b.marks[1], a.name);
const p = new Pair(next(), next()), q = new Pair(5, 6);
p.items[0] = 100;
console.log(p.sum(), q.sum(), p.names[1], q.names.length, p.sizes[0], q.sizes[0] + q.sizes[1]);
const ring = new Ring();
for (let i: i32 = 1; i < 7; i++) ring.push(i * i);
console.log(ring.head, ring.items.join());
`, ['11 10 3 4 7 true false false true lamp', 'argument 1', 'argument 2', '104 41 q 2 0.5 2.75', '2 25,36,9,16'], ir =>
		// Only the unused body of Pair's constructor keeps its three stores.
		assert.equal((ir.match(/call [^\n]*@uvm_aot_property_set\w*\(/g) ?? []).length, 3, 'every executed store is direct'));
});

test('a constructor that does more than set its fields keeps its order', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class Bank {
	items: i32[] = [1, 2]; size: i32;
	constructor(size: i32) { this.size = size; console.log('made', this.items.length); this.items.push(size); }
	last(): i32 { return this.items[this.items.length - 1]; }
}
const one = new Bank(5), two = new Bank(6);
one.items.push(9);
console.log(one.last(), two.last(), one.items.join(), two.items.join());
class Child extends Bank { extra: i32[] = [4, 5]; constructor(size: i32) { super(size); } }
const child = new Child(8);
child.extra[0] = 1;
console.log(child.last(), child.extra.join(), new Child(9).extra.join());
`, ['made 2', 'made 2', '9 6 1,2,5,9 1,2,6', 'made 2', 'made 2', '8 1,5 4,5'], () => {});
});

// The board stores eight records in one run. The next read of the list needs the new one.
test('a run of stores ends an earlier load of an element', { timeout: 300000 }, t => compareTyped(t, `
type P = { x: i32, y: i32 };
class Rows { rows: P[] = []; constructor(n: i32) { for (let i: i32 = 0; i < n; i++) this.rows.push({ x: i, y: 0 }); } }
function work(rows: P[], turns: i32): i32 {
	let sum: i32 = 0;
	for (let t: i32 = 0; t < turns; t++) {
		const r = rows[0];
		sum = sum * 3 + r.x;
		for (let i: i32 = 0; i < 8; i++) rows[i] = { x: i + t * 10 + 1, y: t };
	}
	return sum;
}
const some = new Rows(8), rows = some.rows;
console.log(work(rows, 6));
console.log(rows[0].x, rows[7].x);
`, ['701', '51 58'], ir => {
	assert.ok(runs(ir) > 0, 'a run');
	assert.match(ir, /^run_done_\d+:\n(?:  .*\n)*?  store i1 false, ptr %staged_\d+\n/m);
}));
