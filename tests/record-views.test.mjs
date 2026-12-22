// SilicTS direct sealed record access parity. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';

const views = ir => (ir.match(/call ptr @uvm_aot_record_view\(/g) ?? []).length;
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
		assert.equal(views(ir), 2, 'check each layout once per iteration');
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
