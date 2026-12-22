// SilicTS sealed record construction parity. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';

const plain = ir => (ir.match(/%object_\d+ = call ptr @uvm_aot_alloc_scalar\(ptr %ctx, i32 \d{1,4},/g) ?? []).length;
// Bit 16 of the destination asks for a body on a shared page.
const paged = ir => (ir.match(/%object_\d+ = call ptr @uvm_aot_alloc_scalar\(ptr %ctx, i32 (?:6553[6-9]|655[4-9]\d|65[6-9]\d\d),/g) ?? []).length;

test('records pushed onto an array ask for a page and a local record does not', { timeout: 300000 }, async t => {
	await compareTyped(t, `
class Point { x: int; y: int; constructor(x: int, y: int) { this.x = x; this.y = y; } }
class Tint { r: f32; on: boolean; constructor(r: f32, on: boolean) { this.r = r; this.on = on; } }
function make(x: int): Point { const made = new Point(x, 6); if (x > 100) made.y += x; return made; }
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
`, ['40 40 782340 273 135 141 6 77', '9 9 36108 9 104 110 6 77'], ir => {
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
