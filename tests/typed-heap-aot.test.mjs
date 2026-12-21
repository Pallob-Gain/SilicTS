// SilicTS UVM40 scalar records and native field loops. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('native constructors forward stable fields and invalidate them on an alias write', { timeout: 300000 }, async t => {
	await compareTyped(t, `
		function repeat(x: i32, y: i32): i32 {
			let p = { x, y };
			const alias = p;
			const sum = p.x + p.y + alias.x + alias.y;
			return alias === p ? sum : 0;
		}
		function changed(x: i32, y: i32): i32 {
			let p = { x, y };
			const alias = p;
			const before = p.x + p.y;
			alias.x = y + 1;
			return alias === p ? before + p.x : 0;
		}
		console.log(repeat(3, 5), changed(3, 5));
	`, ['16 14'], ir => {
		assert.match(ir, /call ptr @uvm_aot_alloc_scalar/);
		assert.match(ir, /store i32 %init_src_\d+_\d+, ptr %r\d+/);
		assert.match(ir, /call i32 @uvm_aot_field_get/);
	});
});

const fixture = `
import { timer } from '@silicts/system';
class Ticks {
	#counter: u8;
	constructor(n: u8) { this.#counter = n; }
	get count(): u8 { return this.#counter; }
	set count(n: u8) { this.#counter = n; }
	read(): u8 { return this.#counter; }
}
class Point {
	x: f64; y: f64;
	constructor(x: f64, y: f64) { this.x = x; this.y = y; }
}
interface Size { width: f64; height: f64 }
function pixels(size: Size) { return size.width * size.height; }
function area(n: f64) {
	let sum: f64 = 0;
	for (let i = 0; i < n; i++) {
		const size: Size = { width: i, height: 2 };
		size.height++;
		sum += pixels(size);
	}
	return sum;
}
if (area(8) !== 84 || area(0) !== 0) throw new Error('bad promoted fields');
const start = timer.getMicroseconds();
const ticks = new Ticks(u8(255));
ticks.count++;
console.log('private', ticks.read(), ticks instanceof Ticks, timer.getMicroseconds() >= start);
const point = new Point(7, 12);
const record = { width: f64(3), name: 'mixed' };
function sum(n: f64) {
	const p = point;
	let total: f64 = 0;
	for (let i = 0; i < n; i++) total += p.x;
	return total;
}
function write(n: f64) {
	const p = point;
	for (let i = 0; i < n; i++) p.y = i;
	return p.y;
}
// Pass the record explicitly to exercise a stable cached field read even
// when a closed module literal could otherwise be folded to a constant.
function mixed(n: f64, record: { width: f64; name: string }) {
	const r = record;
	let total: f64 = 0;
	for (let i = 0; i < n; i++) total += r.width;
	return total;
}
console.log('loop', sum(0), sum(3), write(0), write(6), write(0), point.y, mixed(9, record));
point.x = 8;
console.log('again', sum(3), write(3), record.name);
const packed = { wide: u64(1), tiny: u8(255), fraction: f32(0.5), enabled: true };
packed.wide = u64('9007199254740993');
packed.tiny++;
function disable() { packed.enabled = false; }
disable();
const enabled = packed.enabled;
console.log('bits', packed.wide, packed.tiny, packed.fraction, enabled);

const narrow = { a: u8(7), ok: true, b: u16(515), c: f32(0.25) };
function writeBytes(n: f64) {
	const target = narrow;
	for (let i = 0; i < n; i++) target.a = u8(i);
	for (let i = 0; i < n; i++) target.c = f32(i);
}
function twoFields(n: f64) {
	const target = point;
	let total: f64 = 0;
	for (let i = 0; i < n; i++) total += target.x + target.y;
	return total;
}
writeBytes(249);
console.log('neighbors', narrow.a, narrow.ok, narrow.b, narrow.c, twoFields(3));
const counter: {value: f64; tiny: u8} = { value: 3, tiny: u8(254) };
function addToCounter(n: f64) {
	const p = counter;
	for (let i = 0; i < n; i++) {
		if (i > 0) p.value += i;
	}
	for (let i = 0; i < n; i++) p.tiny++;
	return p.value;
}
console.log('updated', addToCounter(0), addToCounter(1), addToCounter(5), counter.value, counter.tiny);
const observed = { value: 5 };
const alias = observed;
function change() { alias.value++; }
function withEffect(n: f64) {
	const p = observed;
	let total: f64 = 0;
	for (let i = 0; i < n; i++) { total += p.value; change(); }
	return total;
}
console.log('effect', withEffect(3), observed.value);

class Base { get value(): f64 { return 3; } }
class Derived extends Base { override get value(): f64 { return super.value + 2; } }
function read(p: Base) { return p.value; }
const derived = new Derived();
const visible = new Point(1, 2);
function* sequence(): Generator<f64 | undefined, f64, void> {
    try { yield 1; yield undefined; yield 3; return 7; }
    finally {console.log('closed');}
}
for (const value of sequence()) console.log('item', value);
for (const value of sequence()) { console.log('early',value); break; }
function* indirect() {yield* sequence();}
for(const value of indirect()) console.log('delegate',value);
console.log('prototype', read(derived), derived instanceof Base, visible instanceof Point, JSON.stringify(visible));
async function continuation(reject:boolean) {
	const left = {label:'kept on success'}, right = {label:'kept on reject'};
	const cleanup = {value:8};
	try {
		const n = await (reject ? Promise.reject<f64>(new Error('no')) : Promise.resolve(2));
		console.log('resume', left.label, n);
	} catch {
		console.log('reject', right.label);
	} finally {
		await Promise.resolve(0);
		console.log('finally', cleanup.value);
	}
}
await continuation(false);
await continuation(true);
`;
const expected = [
	'private 0 true true',
	'loop 0 21 12 5 5 5 27', 'again 24 2 mixed', 'bits 9007199254740993 0 0.5 false',
	'neighbors 248 true 515 248 30', 'updated 3 3 13 13 4', 'effect 18 8',
	'item 1', 'item undefined', 'item 3', 'closed', 'early 1', 'closed', 'delegate 1', 'delegate undefined', 'delegate 3', 'closed',
	'prototype 5 true true {"x":1,"y":2}',
	'resume kept on success 2', 'finally 8', 'reject kept on reject', 'finally 8',
];

test('UVM40 field loops preserve zero trips, exact bits, observable mutations and prototype identity', { timeout: 300000 }, async t => {
	await compareTyped(t, fixture, expected, ir => {
		assert.equal((ir.match(/call i32 @uvm_aot_clock_i64\(/g) ?? []).length, 2);
		assert.ok(/%seen_field_\d+ = load i1/.test(ir), 'cache the first successful read');
		assert.ok(ir.includes('call ptr @uvm_aot_scalar_field_slot'), 'resolve a writable slot once');
		assert.ok(/store double %stored_\d+, ptr %destination_/.test(ir), 'write the exact native value');
		assert.match(ir, /%field_value_\d+ = load double, ptr %source_/, 'read back the stored value on later iterations');
	});
});

test('nested inherited reads and scalar calls share only stable fields', async t => {
	await compareTyped(t, `
		class Sensor { constructor(public gain: f64) {} }
		class Probe extends Sensor {}
		const sensor = new Probe(3);
		function scale(value: f64) { return value * 2; }
		function sample(rounds: f64, size: f64) {
			const device = sensor;
			let total: f64 = 0;
			for (let i = 0; i < rounds; i++) {
				for (let j = 0; j < size; j++) total += scale(device.gain);
			}
			return total;
		}
		console.log(sample(0, 3), sample(4, 0), sample(2, 3));
		sensor.gain = 5;
		console.log(sample(2, 3));
	`, ['0 0 36', '60'], ir => {
		assert.match(ir, /%seen_field_\d+ = load i1/);
	});
});

test('an outer receiver assignment invalidates a nested read even with a pure scalar callee', async t => {
	await compareTyped(t, `
		class Sensor { constructor(public gain: f64) {} }
		class Probe extends Sensor {}
		const sensor = new Probe(5);
		const other = new Probe(8);
		function scale(value: f64) { return value * 2; }
		function changing(rounds: f64) {
			let device = sensor;
			let total: f64 = 0;
			for (let i = 0; i < rounds; i++) {
				for (let j = 0; j < 2; j++) total += scale(device.gain);
				device = other;
			}
			return total;
		}
		console.log(changing(2));
	`, ['52'], ir => {
		assert.doesNotMatch(ir, /%seen_field_\d+ = load i1/);
	});
});

test('conditional writes and repeated reads share a single native address for a stable field', async t => {
	await compareTyped(t, `
		interface Counter { value: f64 }
		function adjust(c: Counter, n: f64, start: f64) {
			const p = c;
			let total: f64 = 0;
			for (let i = 0; i < n; i++) {
				total += p.value;
				if ((i & 1) === start) p.value += 2;
				else p.value -= 1;
				total += p.value;
			}
			return total;
		}
		const c: Counter = { value: 1 };
		console.log(adjust(c, 0, 0), c.value);
		console.log(adjust(c, 4, 0), c.value);
		console.log(adjust(c, 4, 1), c.value);
	`, ['0 1', '22 3', '26 5'], ir => {
		const loads = [...ir.matchAll(/%source_\d+ = load ptr, ptr %field_ptr_(\d+)/g)];
		assert.ok(loads.length >= 4, 'each use reloads the current value after the first store');
		assert.equal(new Set(loads.map(m => m[1])).size, 1);
		assert.equal(ir.match(/%field_ptr_\d+ = alloca ptr/g)?.length, 1);
	});
});
