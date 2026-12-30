// SilicTS direct sealed record access parity. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';

const views = ir => (ir.match(/call ptr @uvm_aot_record_view\(/g) ?? []).length;
// A list read can check the layout of its record and open the view itself.
const opened = ir => (ir.match(/call i32 @uvm_aot_seq_get_open\(ptr %ctx, i32 \d+, i32 \d+, i32 %\w+, i32 [1-9]/g) ?? []).length;
const checkedStores = ir => (ir.match(/call i32 @uvm_aot_field_set\(/g) ?? []).length;
const direct = ir => (ir.match(/^view_fast_\d+:/gm) ?? []).length;

test('one view serves every field width of a fetched record', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class Small {
	a: i8; b: u8; c: i16; d: u16; e: boolean;
	constructor(a: i8, b: u8, c: i16, d: u16, e: boolean) { this.a = a; this.b = b; this.c = c; this.d = d; this.e = e; }
}
class Wide {
	a: int; b: u32; c: f32; d: f64; e: i64; f: u64;
	constructor(a: int, b: u32, c: f32, d: f64, e: i64, f: u64) { this.a = a; this.b = b; this.c = c; this.d = d; this.e = e; this.f = f; }
}
function run(count: int): void {
	const small: Small[] = [], wide: Wide[] = [];
	for (let i = 0; i < count; i++) {
		small.push(new Small(i8(-i), u8(250 + i), i16(-300 * i), u16(65530 + i), i % 2 === 1));
		wide.push(new Wide(-70000 * i, u32(4294967290) + u32(i), f32(i) * f32(-0.25), f64(i) / 8,
			i64(i) * i64('-4611686018427387904'), u64('18446744073709551610') + u64(i)));
	}
	for (let i = 0; i < count; i++) {
		const p = small[i];
		let sum: int = p.a + p.b;
		sum += p.c + p.d;
		if (p.e) sum += 1000000;
		const q = wide[i];
		const total: i64 = i64(q.a) + i64(q.b) + q.e;
		const real: f64 = f64(q.c) + q.d;
		console.log(sum, total, real, q.f, p.e, q.c, p.a);
	}
}
run(4);
`, [
		'65780 4294967290 0 18446744073709551610 false 0 0',
		'1065481 -4611686014132490613 -0.125 18446744073709551611 true -0.25 -1',
		'65182 -9223372032559948516 -0.25 18446744073709551612 false -0.5 -2',
		'1064883 4611686022722145197 -0.375 18446744073709551613 true -0.75 -3',
	], ir => {
		assert.ok(direct(ir) >= 9, 'read the fields directly');
		assert.equal(views(ir) + opened(ir), 2, 'check each layout once per iteration');
		assert.match(ir, /%view_value_\d+ = load i64, ptr %view_field_\d+, align 4/);
		assert.match(ir, /%view_value_\d+ = load i8, ptr %view_field_\d+, align 1/);
	});
});

test('a view ends with its owner and never caches field values', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class Cell { n: int; w: f64; on: boolean; constructor(n: int, w: f64, on: boolean) { this.n = n; this.w = w; this.on = on; } }
function run(count: int): void {
	const cells: Cell[] = [];
	for (let i = 0; i < count; i++) cells.push(new Cell(i, f64(i) * 0.5, false));
	const fixed = cells[1];
	let total: int = 0;
	for (let i = 0; i < 4; i++) { total += fixed.n; const q = cells[1]; q.n += 10; total += fixed.n * 100; }
	console.log(total, fixed.n, fixed.w, fixed.on);
	for (let i = 0; i < count; i++) {
		const q = cells[i], r = cells[(i + 1) % count];
		q.n += 3; q.w += 0.25;
		total += r.n + q.n + (q.w > 1 ? 1 : 0);
	}
	console.log(total, cells[1].w, cells[2].n);
}
run(3);
`, ['10464 41 0.5 false', '10563 0.75 5'], ir => {
		assert.ok(direct(ir) >= 11, 'read and write directly');
		assert.match(ir, /store (?:i32|double) %\S+, ptr %view_field_\d+, align 4/);
	});
});

test('a replaced array element keeps the record of its local alive', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class Cell { n: int; constructor(n: int) { this.n = n; } }
function run(count: int): void {
	const cells: Cell[] = [];
	for (let i = 0; i < count; i++) cells.push(new Cell(i));
	const kept = cells[2];
	let total: int = kept.n;
	for (let i = 0; i < count; i++) cells[i] = new Cell(50 + i);
	for (let i = 0; i < 20; i++) cells.push(new Cell(-1));
	total += kept.n * 10 + cells[2].n * 1000;
	console.log(total);
}
run(3);
`, ['52022'], ir => {
		assert.ok(direct(ir) >= 3);
	});
});

test('views stay local to one handler and suspension', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class Step { at: int; gain: f32; constructor(at: int, gain: f32) { this.at = at; this.gain = gain; } }
function guarded(limit: int): void {
	const steps: Step[] = [];
	for (let i = 0; i < 3; i++) steps.push(new Step(i + 1, f32(i) + f32(0.5)));
	let sum: int = 0;
	for (let i = 0; i < 3; i++) {
		const p = steps[i];
		try {
			sum += p.at;
			if (p.at > limit) throw new Error('over ' + String(p.at));
			const first = steps[0];
			sum += first.at * 10;
		} catch (error) {
			console.log(error.message, p.at, p.gain);
			sum += p.at * 100;
		} finally { sum += p.at * 1000; }
	}
	console.log(sum);
}
async function delayed(): Promise<int> {
	const steps: Step[] = [];
	for (let i = 0; i < 2; i++) steps.push(new Step(i + 1, f32(i) + f32(0.5)));
	let sum: int = 0;
	for (let i = 0; i < 2; i++) {
		const p = steps[i];
		sum += p.at;
		p.at += 1;
		const more = await Promise.resolve(i32(7));
		sum += p.at * more;
		await Promise.resolve(0);
		sum += p.at * 100;
	}
	return sum;
}
guarded(2);
console.log(await delayed());
`, ['over 3 3 2.5', '6326', '538'], ir => {
		assert.ok(direct(ir) >= 8);
	});
});

test('a resumed generator resolves its record again', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class Step { at: int; constructor(at: int) { this.at = at; } }
function* walk(): Generator<int, void, void> {
	const steps: Step[] = [];
	for (let i = 0; i < 3; i++) steps.push(new Step(i + 1));
	for (let i = 0; i < 3; i++) { const p = steps[i]; yield p.at; p.at += 3; yield p.at * 2; }
}
for (const v of walk()) console.log(v);
`, ['1', '8', '2', '10', '3', '12'], ir => {
		assert.ok(direct(ir) >= 2);
	});
});

// No all-scalar layout declares these destinations. Their store keeps the
// ordinary helper, which reads the frame instead of the native local.
test('a store into a record with a string field sees the first view read', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class Point { x: int; constructor(x: int) { this.x = x; } }
class Total { name: string; total: int; constructor(name: string, total: int) { this.name = name; this.total = total; } }
const sum = new Total('sum', 0);
const list: Point[] = [];
function run(count: int): void {
	for (let i = 0; i < count; i++) list.push(new Point(i + 100));
	for (let i = 0; i < count; i++) { const p = list[i]; sum.total = p.x; }
	console.log(sum.name, sum.total);
}
run(7);
`, ['sum 106'], ir => {
		assert.ok(direct(ir) >= 1, 'keep the direct read');
		assert.ok(checkedStores(ir) >= 1);
	});
});

test('stores with and without a view share one record read', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class Left { x: int; y: int; constructor(x: int, y: int) { this.x = x; this.y = y; } }
class Right { z: f64; x: int; constructor(z: f64, x: int) { this.z = z; this.x = x; } }
class Named { name: string; total: int; constructor(name: string) { this.name = name; this.total = 0; } }
class Wide { n: int; w: f64; big: i64; on: boolean;
	constructor(n: int, w: f64, big: i64, on: boolean) { this.n = n; this.w = w; this.big = big; this.on = on; } }
class Mixed { name: string; count: int; real: f64; long: i64; flag: boolean;
	constructor(name: string, count: int, real: f64, long: i64, flag: boolean) {
		this.name = name; this.count = count; this.real = real; this.long = long; this.flag = flag; } }
const named = new Named('kept');
function union(count: int): void {
	const list: (Left | Right)[] = [];
	for (let i = 0; i < count; i++) {
		if (i % 3 === 0) list.push(new Right(0.5, 500 + i)); else list.push(new Left(100 + i, 1));
	}
	for (let i = 0; i < count; i++) { const p = list[i]; named.total = p.x; console.log(named.total); }
	console.log(named.name);
}
const mixed = new Mixed('mixed', 0, 0, i64(0), false);
function both(count: int): void {
	const list: Wide[] = [];
	for (let i = 0; i < count; i++) list.push(new Wide(i * 7 + 1, f64(i) / 4 + 0.125, i64(i + 1) * i64('5000000000'), i % 2 === 1));
	for (let i = 0; i < count; i++) {
		const p = list[i], q = list[(i + 2) % count];
		if (i > 0) { mixed.count = p.n; mixed.real = p.w; mixed.long = p.big; mixed.flag = p.on; }
		q.n = p.n; q.w = p.w; q.big = p.big; q.on = p.on;
		console.log(mixed.name, mixed.count, mixed.real, mixed.long, mixed.flag);
		mixed.count = q.n += 3;
	}
	console.log(mixed.count);
}
union(7);
both(3);
`, ['500', '101', '102', '503', '104', '105', '506', 'kept',
		'mixed 0 0 0 false', 'mixed 8 0.375 10000000000 true', 'mixed 4 0.125 5000000000 false', '7'], ir => {
		assert.ok(direct(ir) >= 9, 'keep the direct reads and stores');
		assert.ok(checkedStores(ir) >= 5, 'mixed records keep the helper');
	});
});

test('a handler stores a view read which only the native code held', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class Point { x: int; r: f32; constructor(x: int, r: f32) { this.x = x; this.r = r; } }
class Last { name: string; at: int; gain: f32; constructor(name: string, at: int, gain: f32) { this.name = name; this.at = at; this.gain = gain; } }
const last = new Last('last', -1, f32(0));
function run(count: int): void {
	const list: Point[] = [];
	for (let i = 0; i < count; i++) list.push(new Point(i + 40, f32(i) * f32(0.5)));
	for (let i = 0; i < count; i++) {
		const p = list[i];
		const twice = p.x * 2;
		try {
			last.gain = p.r;
			if (i % 2 === 1) throw new Error('odd');
			last.at = p.x;
		} catch (error) { last.at = twice; last.gain = p.r; }
		console.log(last.name, last.at, last.gain);
	}
}
run(4);
`, ['last 40 0', 'last 82 0.5', 'last 42 1', 'last 86 1.5'], ir => {
		assert.ok(direct(ir) >= 2, 'keep the direct reads');
		assert.ok(checkedStores(ir) >= 3);
	});
});

test('a suspended function stores a view read into a record with a string', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class Point { x: int; constructor(x: int) { this.x = x; } }
class Last { name: string; at: int; constructor(name: string) { this.name = name; this.at = -1; } }
const kept = [new Last('last')];
async function run(count: int): Promise<void> {
	const last = kept[0];
	const list: Point[] = [];
	for (let i = 0; i < count; i++) list.push(new Point(i + 40));
	for (let i = 0; i < count; i++) {
		const p = list[i];
		const x = p.x;
		last.at = x;
		console.log(last.at);
		const y = p.x + 1;
		const more = await Promise.resolve(i32(2));
		last.at = x + more;
		console.log(last.at, y);
		last.at = p.x;
	}
	console.log(last.name, last.at);
}
await run(3);
`, ['40', '42 41', '41', '43 42', '42', '44 43', 'last 42'], ir => {
		assert.ok(direct(ir) >= 1);
		assert.ok(checkedStores(ir) >= 3);
	});
});

const checkedReads = ir => (ir.match(/call i32 @uvm_aot_field_get_scalar\(/g) ?? []).length;
// The field reads which generated code does itself, except where a view is null.
const uncheckedReads = ir => direct(ir) - checkedStores(ir) - checkedReads(ir);
const OPEN = 1 << 24;
// The standalone method opens its receiver from a register. An expanded
// method can borrow the list slot directly. Both use the same layout mask.
const viewsByLayout = ir => {
	const registers = new Set(), slots = new Set();
	for (const [, kind, mask] of ir.matchAll(/call ptr @uvm_aot_(record|slot)_view\(ptr %ctx, [^,\n]+, i32 (\d+)\)/g))
		(kind === 'slot' ? slots : registers).add(Number(mask));
	return { registers, slots };
};

test('each class behind an interface has a view of its own', { timeout: 300000 }, async t => {
	await compareTyped(t, `
interface Shape { area(): i32; }
class Square implements Shape { constructor(readonly side: i32) {} area(): i32 { return this.side * this.side; } }
class Strip implements Shape { constructor(readonly length: i32) {} area(): i32 { return this.length * 2; } }
class Ring implements Shape {
	constructor(readonly outer: i32, readonly inner: i32) {}
	area(): i32 { return 3 * (this.outer * this.outer - this.inner * this.inner); }
}
const shapes: Shape[] = [];
for (let i = 0; i < 16; i++) shapes.push(i % 3 === 0 ? new Square(i) : i % 3 === 1 ? new Strip(i) : new Ring(i, i - 1));
function total(count: i32): i32 {
	let sum = 0;
	for (let i = 0; i < count; i++) sum += shapes[i & 15].area();
	return sum;
}
console.log(total(16), total(40));
`, ['790 1685'], ir => {
		const { registers, slots } = viewsByLayout(ir);
		assert.equal(registers.size, 3);
		assert.deepEqual(slots, registers, 'each inlined area method uses its class layout');
		// An instance is an ordinary object, so its view has to admit one.
		for (const mask of registers) assert.ok(mask & OPEN, String(mask));
		assert.equal(uncheckedReads(ir), 0);
	});
});

test('fields of all classes and of one class have separate views', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class Item { constructor(public x: i32, public y: i32) {} }
class Box extends Item { constructor(x: i32, y: i32, public w: i32, public h: i32) { super(x, y); } }
class Dot extends Item { constructor(x: i32, y: i32, public r: f64) { super(x, y); } }
class Tag extends Item { on = true; constructor(x: i32, y: i32, public text: string) { super(x, y); } }
const items: Item[] = [new Box(1, 2, 3, 4), new Dot(5, 6, 0.5), new Tag(7, 8, 'nine'), new Item(10, 11)];
function run(count: i32): f64 {
	let total = 0.0;
	for (let i = 0; i < count; i++) {
		const item = items[i & 3];
		total += item.x * item.y;
		if (item instanceof Box) { total += item.w * item.h; item.w++; }
		else if (item instanceof Dot) total += item.r * item.r;
		else if (item instanceof Tag) { total += item.text.length; item.on = !item.on; if (item.on) item.y++; }
		item.x++;
		total -= item.x;
	}
	return total;
}
console.log(run(4), run(41), items.map(item => item.x + ':' + item.y).join(' '));
`, ['187.25 3779.5 13:2 16:6 18:13 21:11'], ir => {
		const { slots } = viewsByLayout(ir);
		assert.ok(slots.size >= 4, 'separate layouts for shared fields, Box, Dot and Tag');
		assert.ok(direct(ir) >= 10, String(direct(ir)));
	});
});

test('a class test does not keep a view of a changed object', { timeout: 300000 }, async t => {
	await compareTyped(t, `
abstract class Part { opt?: i32; abstract get(): i32; }
class Left extends Part { constructor(public v: i32) { super(); } override get(): i32 { this.v++; return this.v + (this.opt ?? 1000); } }
class Right extends Part {
	constructor(public w: i32, public v: i32) { super(); }
	override get(): i32 { this.w--; if (this.w % 2 === 0) this.opt = this.w; else delete this.opt; return this.v * this.w; }
}
const parts: Part[] = [new Left(1), new Right(5, 6)];
const log: string[] = [];
for (let i = 0; i < 9; i++) {
	const part = parts[i % 2], got = part.get();
	if (i % 4 === 0) delete part.opt; else if (i % 4 === 2) part.opt = i;
	log.push(got + ':' + (part.opt ?? -1));
}
console.log(log.join());
`, ['1002:-1,24:4,1003:2,18:-1,6:-1,12:2,1005:6,6:-1,12:-1'],
		ir => {
			const { registers, slots } = viewsByLayout(ir);
			assert.equal(registers.size + slots.size, 0, 'an object whose fields come and go has no view');
		});
});
