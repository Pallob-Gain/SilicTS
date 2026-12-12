// SilicTS retained scalar layouts. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('array-published scalar instances keep distinct identity across replacement and reset', { timeout: 300000 }, async t => {
	await compareTyped(t, `
		class Point {
			constructor(public x: number, public y: number, public z: number) {}
		}
		function retain() {
			const entries: Point[] = [];
			for (let i = 0; i < 24; i++) entries[i] = new Point(i, 1, 2);
			const fifth = entries[5], sixth = entries[6], ninth = entries[9];
			let total = 0;
			for (let i = 0; i < entries.length; i++) {
				total += entries[i].x;
				if (i % 4 !== 1) entries[i] = new Point(i, 3, 4);
			}
			entries[5].x++;
			sixth.y = 7;
			console.log(total, fifth === entries[5], sixth === entries[6], fifth === sixth, ninth === entries[9],
				entries[5].x, sixth.y, entries[6].y);
		}
		retain();
	`, ['276 true false false true 6 7 3'], ir => {
		// Both new Point() sites publish directly into an array. The hint is
		// emitted even when the linked runtime opts out of grouped allocation.
		const allocs = [...ir.matchAll(/call ptr @uvm_aot_alloc_scalar\(ptr %ctx, i32 (\d+),/g)];
		assert.equal(allocs.filter(([, dst]) => (Number(dst) & (1 << 16)) !== 0).length, 2);
	});
});
