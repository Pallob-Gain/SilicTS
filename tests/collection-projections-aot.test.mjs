// SilicTS numeric table cursor projections. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('cursor arithmetic preserves projection order, mutation, nullish defaults and exhaustion', {
	timeout: 360000,
}, t => compareTyped(t, `
	function totals() {
		const table = new Map<f64, f64>();
		table.set(4, 8); table.set(9, 11); table.set(5, 3);
		let sum: f64 = 0;
		for (const [k, v] of table) sum += k - v;
		console.log(sum);
		for (const value of table.values()) sum += value;
		const items = new Set<f64>();
		items.add(4); items.add(7);
		for (const value of items) sum += value;
		const keys = table.keys();
		for (let i = 0; i < 4; i++) sum += keys.next().value ?? 7;
		console.log(sum, keys.next().done);
	}
	function replaceCursor() {
		const table = new Map<f64, f64>();
		table.set(2, 10); table.set(3, 20); table.set(5, 30);
		let it = table.keys();
		let total: f64 = 0;
		for (let i = 0; i < 4; i++) {
			if (i === 2) it = table.values();
			total += it.next().value ?? 0;
		}
		console.log(total, it.next().value);
	}
	function changes() {
		const table = new Map<f64, f64>();
		table.set(1, 3); table.set(2, 5); table.set(3, 9);
		let total: f64 = 0;
		for (const [k, v] of table) {
			total += k * v;
			if (total === 3) {
				table.delete(2);
				table.set(3, 7);
				table.set(4, 11);
			}
		}
		console.log(total);
		const nullable = new Map<f64, f64 | undefined>();
		nullable.set(0, 6); nullable.set(1, undefined); nullable.set(2, 1);
		const it = nullable.values();
		let defaults = 0;
		for (let i = 0; i < 4; i++) total += it.next().value ?? ++defaults;
		console.log(total, defaults, it.next().done);
	}
	function text() {
		const names = new Set<string>();
		names.add('one'); names.add('two');
		let result = '';
		for (const s of names) result += s;
		return result;
	}
	totals();
	replaceCursor();
	changes();
	console.log(text());
	`, ['-4', '54 true', '35 30', '68', '78 2 true', 'onetwo'], ir => {
		assert.match(ir, /call ptr @uvm_aot_cursor_numbers\(/);
		// On a miss project the key or advance the value cursor at the
		// original PC. A hit updates the accumulator and skips both calls.
		assert.match(ir, /ordinary_step_(\d+):[^:]*%value_\1 = call i32 @uvm_aot_cursor_key\(/);
		assert.match(ir, /ordinary_step_(\d+):[^:]*%value_\1 = call i32 @uvm_aot_cursor_next\(/);
		const hits = [...ir.matchAll(/^numeric_step_(\d+):\n([^:]+)\nordinary_step_\1:/gm)];
		assert.ok(hits.length > 0);
		for (const [, pc, step] of hits) {
			assert.ok(step.includes('ptr %acc_' + pc + ','));
			assert.match(step, /br label %pc_\d+$/);
			assert.doesNotMatch(step, /@uvm_aot_(?:move|cursor_)/);
		}
		assert.match(ir, /fsub double %item_\d+_0, %item_\d+_1/);
		assert.match(ir, /fmul double %item_\d+_0, %item_\d+_1/);
		assert.match(ir, /fadd double %item_\d+_2, %item_\d+_0/);
	}));
