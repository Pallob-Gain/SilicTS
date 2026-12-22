// SilicTS retained scalar layouts. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('array-published scalar instances keep distinct identity across replacement and reset', { timeout: 300000 }, async t => {
	await compareTyped(t, `
		class Point {
			constructor(public x: f64, public y: f64, public z: f64) {}
		}
		function retain() {
			const entries: Point[] = [];
			for (let i = 0; i < 24; i++) entries[i] = new Point(i, 1, 2);
			const fifth = entries[5], sixth = entries[6], ninth = entries[9];
			let total: f64 = 0;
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
		// A growing target declines the direct path. For replacement, any
		// saved aliases must still retain their old, distinct object.
		assert.match(ir, /call ptr @uvm_aot_try_emplace_scalar\(/);
		assert.match(ir, /br i1 %placed_\d+, label %pc_\d+, label %fallback_store_/);
		const stores = [...ir.matchAll(/%value_(\d+) = call i32 @uvm_aot_seq_set\(ptr %ctx, i32 \d+, i32 %store_index_\1, i32 (\d+)\)/g)];
		assert.equal(stores.length, 2);
		for (const [, pc, flags] of stores) {
			assert.equal(Number(flags) >>> 16, 3);
			assert.ok(!ir.includes('%flushed_status_' + pc + '_'));
		}
		// The conditional replacement joins an edge that did not consume
		// the temporary. Only the unconditional append can erase the release.
		const releases = ([, pc, flags]) => {
			const block = ir.split('\npc_' + (Number(pc) + 1) + ':\n')[1].split('; silicts-pc')[0];
			const slot = Number(flags) & 0xffff;
			return [...block.matchAll(/call void @uvm_aot_release\(ptr %ctx, i32 (\d+), i32 (\d+)\)/g)]
				.some(([, first, dead]) => slot >= first && slot - first < 32 && (Number(dead) >>> (slot - first) & 1));
		};
		assert.deepEqual(stores.map(releases), [false, true]);
	});
});

test('bounded pages retain aliased rows, negative guards, partial tails and instruction counts', { timeout: 300000 }, async t => {
	await compareTyped(t, `
		class RecordPoint {
			constructor(public x: int, public y: int, public z: int) {}
		}
		function rows() {
			const points: RecordPoint[] = [];
			const initial = new RecordPoint(-1, -1, -1);
			for (let i = 0; i < 68; i++) points.push(initial);
			for (let i = 0; i < 67; i++) points[i] = new RecordPoint(i, 1, 2);
			const alias = points[19];
			let sum = 0;
			for (let j = 0; j < 67; j++) sum += points[j].x + points[j].y + points[j].z;
			for (let i = 1; i < 63; i++) points[i] = new RecordPoint(i, i, 9);
			points[18].z = 20;
			console.log(sum, alias.x, alias.y, alias === points[19], points[19].y, points[19].z,
				points[0].z, points[62].z, points[63].z, points[67] === initial);
			let calls = 0;
			for (let i = 0; i < 35; i++) points[i] = new RecordPoint(i, calls++, 2);
			console.log(calls, points[34].y, points[35].y);
		}
		rows();
	`, ['2412 19 1 false 19 9 2 9 2 true', '35 34 35'], ir => {
		// The last loop carries a local count from one record to the next.
		assert.equal([...ir.matchAll(/call ptr @uvm_aot_try_emplace_run\(/g)].length, 3);
		assert.match(ir, /icmp ugt i32 %run_index_/);
		assert.match(ir, /%run_due_\d+ = icmp ugt i32/);
	});
});
