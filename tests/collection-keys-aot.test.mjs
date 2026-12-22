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

// Every slot of these functions competes for the registers of the others. The
// general helpers must not return for any read or lookup of a machine number.
test('a list element that is only a key keeps its native read beside other values', {
	timeout: 360000,
}, t => compareTyped(t, `
	class Entry { constructor(readonly name: string, public hits: int) {} }
	function ids(size: int): int {
		const known: int[] = [], absent: int[] = [], entries: Entry[] = [];
		for (let i = 0; i < size; i++) {
			const id = ((i * 37) & (size - 1)) * 7919 + 1000003;
			known.push(id);
			absent.push(id + 1);
		}
		const map = new Map<int, int>(), set = new Set<int>();
		for (let i = 0; i < size; i++) map.set(known[i], i);
		for (let i = 0; i < size; i++) set.add(known[i]);
		entries.push(new Entry('first', map.size));
		let total: int = 0;
		for (let i = 0; i < size; i++) total += map.get(known[i]) ?? 1000;
		for (let i = 0; i < size; i++) total += map.get(absent[i]) ?? 3;
		entries.push(new Entry('second', total));
		for (let i = 0; i < size; i++) {
			if (set.has(known[i])) total++;
			if (set.has(absent[i])) total += 1000;
		}
		for (let i = 0; i < size; i++) {
			const id = known[i];
			map.set(id, (map.get(id) ?? 0) + 1);
		}
		let text = '';
		for (const entry of entries) { text += entry.name; total += entry.hits; }
		for (let i = 0; i < size; i++) total = (total * 5 + (map.get(known[size - 1 - i]) ?? 7)) % 10007;
		return total + text.length;
	}
	function given(known: int[], map: Map<int, int>, set: Set<int>): int {
		let total: int = 0;
		for (let i = 0; i < known.length; i++) total += map.get(known[i]) ?? 1000;
		for (let i = 0; i < known.length; i++) if (set.has(known[i])) total += 7;
		for (let i = 0; i < known.length; i++) map.set(known[i], known[known.length - 1 - i]);
		for (let i = 0; i < known.length; i++) { set.add(known[i] + 1); known[i] = i; }
		return total;
	}
	console.log(ids(1), ids(8), ids(32));
	const list: int[] = [5, -9, 70000, 5];
	const map = new Map<int, int>([[5, 50], [6, 60]]), set = new Set<int>([-9, 7]);
	console.log(given(list, map, set), given(list, map, set));
	console.log(map.size, set.size);
	for (const [key, value] of map) console.log(key, value);
	`, ['52 8534 7991', '2107 4000', '8 9', '5 5', '6 60', '-9 70000', '70000 -9', '0 3', '1 2', '2 1', '3 0'], ir => {
		const calls = name => [...ir.matchAll(new RegExp(`call i32 @uvm_aot_${name}\\(ptr %ctx`, 'g'))].length;
		assert.doesNotMatch(ir, /call i32 @uvm_aot_(?:map_get|map_get_scalar|set_has|set_has_scalar|map_set)\(ptr %ctx/);
		assert.deepEqual([calls('sequence_read'), calls('map_get_word'), calls('set_has_word')], [13, 5, 3]);
		// Only the list of objects and the constructor of a filled Set.
		assert.deepEqual([calls('seq_get'), calls('seq_get_open'), calls('set_add')], [0, 1, 1]);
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
