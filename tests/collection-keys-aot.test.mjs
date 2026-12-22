// SilicTS native Map and Set lookups with changing keys. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('keys read from lists stay native in repeated lookups and keep every table state', {
	timeout: 360000,
}, t => compareTyped(t, `
	function sparse(size: int) {
		const ids: int[] = [];
		const map = new Map<int, int>();
		const set = new Set<int>();
		for (let i = 0; i < size; i++) ids.push(((i * 37) & 63) * 7919 - 90001);
		let total: int = 0;
		for (const id of ids) if (map.has(id) || set.has(id)) total++;
		for (let i = 0; i < size; i++) { map.set(ids[i], i); set.add(ids[i]); }
		for (let p = 0; p < 3; p++) {
			for (let i = 0; i < size; i++) total += map.get(ids[i]) ?? 1000;
			for (let i = 0; i < size; i++) if (set.has(ids[i] + 1)) total += 5000;
			for (let i = 0; i < size; i++) if (set.has(ids[i])) total++;
			// Each pass moves one key and changes the row order.
			set.delete(ids[p]);
			map.delete(ids[p]);
			map.set(ids[p], 100 + p);
		}
		for (let i = 0; i < size; i++) map.set(ids[i], (map.get(ids[i]) ?? 0) * 2);
		let last: int = 0;
		for (const value of map.values()) last = last * 3 + value;
		return total * 7 + last;
	}
	console.log(sparse(5), sparse(8), sparse(9), sparse(40));
	function mixed(keys: f64[], map: Map<f64, int>) {
		let total: int = 0;
		for (let i = 0; i < keys.length; i++) total += map.get(keys[i]) ?? 1000;
		return total;
	}
	const wide = new Map<f64, int>([[0.5, 1], [-0, 2], [NaN, 3], [4294967296, 4]]);
	console.log(mixed([0, NaN, 0.5, 4294967296, 1], wide), wide.has(-0));
	`, ['5706 28179 74268 -1880097341', '1010 true'], ir => {
		assert.match(ir, /call i32 @uvm_aot_map_get_word\(/);
		assert.match(ir, /call i32 @uvm_aot_set_has_word\(/);
	}));

test('string keys compare by content and scalar results never replace an owned slot unchecked', {
	timeout: 360000,
}, t => compareTyped(t, `
	function names(size: int) {
		const known: string[] = [], query: string[] = [];
		const counts = new Map<string, int>();
		const labels = new Map<string, string>();
		const seen = new Set<string>();
		for (let i = 0; i < size; i++) {
			known.push('item-' + i * 7);
			query.push('item-' + i * 7);
		}
		let total: int = 0;
		for (let p = 0; p < 2; p++) {
			for (let i = 0; i < size; i++) total += counts.get(query[i]) ?? 1000;
			for (let i = 0; i < size; i++) {
				counts.set(known[i], (counts.get(known[i]) ?? 0) + i);
				labels.set(known[i], (labels.get(query[i]) ?? '') + i);
				if (seen.has(query[i])) total++;
				seen.add(known[i]);
			}
		}
		let text = '';
		for (let i = 0; i < size; i += 3) text += labels.get(query[i]) ?? '?';
		return text + total;
	}
	console.log(names(3), names(12));
	class Tag { constructor(readonly id: int) {} }
	function objects() {
		const first = new Tag(1), second = new Tag(2);
		const map = new Map<Tag, int>([[first, 10]]);
		const back = new Map<int, Tag>([[1, first], [2, second]]);
		const keys = [first, second, first];
		let total: int = 0;
		for (let i = 0; i < 3; i++) total += map.get(keys[i]) ?? 1;
		for (let i = 0; i < 3; i++) total += back.get(i)?.id ?? 100;
		return total;
	}
	console.log(objects());
	`, ['003006 0033669912078', '124'], ir => {
		// Text keys and object results need the checked managed path.
		assert.doesNotMatch(ir, /call i32 @uvm_aot_map_get_word\(/);
		assert.match(ir, /call i32 @uvm_aot_map_get_scalar\(|call i32 @uvm_aot_map_get\(/);
	}));
