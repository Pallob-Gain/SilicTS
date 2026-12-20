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
