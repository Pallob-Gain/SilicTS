// SilicTS native ordered numeric lookup loops. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('direct reads pin dense keys for just one stable pass, then recheck after mutations', {
	timeout: 360000,
}, t => compareTyped(t, `
	function sum(size: number) {
		const m = new Map<number, number>();
		const s = new Set<number>();
		for (let i = 0; i < size; i++) {
			m.set(i, i + 1);
			s.add(i);
		}
		let total = 0;
		for (let pass = 0; pass < 3; pass++) {
			for (let i = 0; i < size + 2; i++) total += m.get(i) ?? 4;
			for (let i = 0; i < size + 2; i++) if (m.has(i)) total++;
			for (let i = 0; i < size + 2; i++) if (s.has(i)) total++;
			if (pass === 0) {
				m.delete(1);
				s.delete(1);
			} else {
				m.clear();
				s.clear();
				m.set(-0, 9);
				m.set(1, 12);
				s.add(-0);
			}
		}
		// An opaque later reduction cannot contaminate the numeric prefix.
		console.log(total);
		total = 0;
		for (const v of s) total += v;
		return total;
	}
	console.log(sum(3));
	console.log(sum(0));
	`, ['76', '0', '40', '0'], ir => {
		assert.equal(ir.match(/call ptr @uvm_aot_dense_window\(/g)?.length, 3);
		assert.match(ir, /%payload_\d+ = load i64, ptr %address_\d+/);
		assert.match(ir, /%needs_receiver_\d+ = icmp eq/);
		assert.match(ir, /call i32 @uvm_aot_map_get_number\(/);
	}));

test('mutation, calls, skipped keys, non-unit progress and nonzero starts retain checked probes', {
	timeout: 360000,
}, t => compareTyped(t, `
	function remove(m: Map<number, number>, k: number) { m.delete(k); }
	function mixed(size: number) {
		const m = new Map<number, number>();
		for (let i = 0; i < size; i++) m.set(i, i * 2);
		let n = 0;
		for (let i = 1; i < size; i++) if (m.has(i)) n++;
		for (let i = 0; i < size; i += 2) if (m.has(i)) n++;
		for (let i = 0; i < size; i++) {
			if (i === 1) continue;
			if (m.has(i)) n++;
		}
		for (let i = 0; i < size; i++) {
			if (m.has(i)) n++;
			remove(m, i + 1);
		}
		return n;
	}
	console.log(mixed(5));
	`, ['12'], ir => {
		assert.doesNotMatch(ir, /call ptr @uvm_aot_dense_window\(/);
	}));
