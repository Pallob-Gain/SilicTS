// SilicTS call-free Map and Set loops. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compareTyped } from './typed-executors.mjs';

// Node is a third executor. The fixtures stay inside exact integers.
function model(source) {
	const logs = [];
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } });
	runInNewContext(outputText, {
		console: { log: (...values) => logs.push(values.join(' ')) },
		u8: value => value & 255, u32: value => value >>> 0, i64: value => value, f32: Math.fround,
	});
	return logs;
}

const compare = (t, source, inspect) => compareTyped(t, source, model(source), inspect);

/** Labels of the emitted strips and the runtime calls that each one contains. */
function strips(ir) {
	return [...ir.matchAll(/^strip_start_(\d+):\n([\s\S]*?)^strip_done_\1:/gm)]
		.map(([, head, text]) => ({ head, text, calls: [...text.matchAll(/@uvm_aot_(?!scalar_kernel)\w+/g)].map(m => m[0]) }));
}

test('counted reads stay inside the table and membership tests also answer every miss without a call', {
	timeout: 360000,
}, t => compare(t, `
	function sums(map: Map<int, int>, set: Set<int>, limit: int) {
		let total: int = 0, present: int = 0;
		for (let i = 0; i < limit; i++) total += map.get(i) ?? -7;
		for (let i = 0; i < limit; i++) if (map.has(i)) present++;
		for (let i = 0; i < limit; i++) if (set.has(i)) present += 1000; else present -= 3;
		return total * 3 + present;
	}
	function early(map: Map<int, int>, size: int, stop: int) {
		let total: int = 0, last: int = -1;
		for (let i = 0; i < size; i++) {
			const value = map.get(i) ?? 0;
			if (value === stop) break;
			if ((value & 1) === 0) continue;
			total += value;
			last = i;
		}
		return total * 100 + last;
	}
	const map = new Map<int, int>(), set = new Set<int>();
	console.log(sums(map, set, 0), sums(map, set, 5));
	for (let i = 0; i < 90; i++) { map.set(i, i * 7 - 40); set.add(i); }
	console.log(sums(map, set, 0), sums(map, set, 1), sums(map, set, 89), sums(map, set, 90), sums(map, set, 131));
	console.log(early(map, 90, 100), early(map, 90, -40), early(map, 95, 1000));
	// A deletion ends the dense order. A new write in place keeps it.
	map.set(4, 1000);
	console.log(sums(map, set, 95));
	map.delete(4);
	set.delete(17);
	console.log(sums(map, set, 95));
	map.set(4, -1);
	console.log(sums(map, set, 95), early(map, 90, 100));
	function passes(map: Map<int, int>, size: int) {
		let total: int = 0;
		for (let p = 0; p < 4; p++) for (let i = 0; i < size; i++) total = total * 3 % 10007 + (map.get(i) ?? 0);
		return total;
	}
	console.log(passes(map, 90), passes(map, 95));
	`, ir => {
		const found = strips(ir);
		assert.equal(found.length, 5);
		for (const { calls } of found) assert.deepEqual(calls, []);
		assert.ok(found.some(({ text }) => /%word_\d+\.s = load i32, ptr %address/.test(text)));
		assert.equal(found.filter(({ text }) => /%hit_\d+\.s = icmp ult i32/.test(text)).length, 2);
	}));

test('strips keep the exact lane of keys and values and never replace an owned slot', {
	timeout: 360000,
}, t => compare(t, `
	function unsigned(map: Map<u32, u8>, limit: u32) {
		let total: u32 = 0;
		for (let i: u32 = 0; i < limit; i++) total += map.get(i) ?? 9;
		return total;
	}
	function wide(map: Map<int, i64>) {
		let total: i64 = 0;
		for (let i = 0; i < 40; i++) total += map.get(i) ?? i64(1);
		return total;
	}
	function single(map: Map<int, f32>) {
		let total: f32 = 0;
		for (let i = 0; i < 40; i++) total += map.get(i) ?? f32(0.25);
		return total;
	}
	function double(map: Map<int, f64>) {
		let total: f64 = 0;
		for (let i = 0; i < 40; i++) total += map.get(i) ?? 0.5;
		return total;
	}
	function binary(map: Map<f64, f64>) {
		let total: f64 = 0;
		for (let i: f64 = 0; i < 40; i++) total += map.get(i) ?? 0.5;
		return total;
	}
	// One table holds text, the next one numbers, behind the same slots.
	function text(names: Map<int, string>, map: Map<int, int>) {
		let result = '', total: int = 0;
		for (let i = 0; i < 6; i++) result += names.get(i) ?? '-';
		for (let i = 0; i < 40; i++) total += map.get(i) ?? 1;
		for (let i = 0; i < 6; i++) result += names.get(i) ?? '+';
		return result + total;
	}
	const bytes = new Map<u32, u8>(), longs = new Map<int, i64>(), floats = new Map<int, f32>();
	const doubles = new Map<int, f64>(), numbers = new Map<f64, f64>();
	const names = new Map<int, string>(), words = new Map<int, int>();
	for (let i = 0; i < 37; i++) {
		bytes.set(u32(i), u8(i * 7));
		longs.set(i, i64(i) * i64(5000000000));
		floats.set(i, f32(i) + f32(0.5));
		doubles.set(i, i / 8.0);
		numbers.set(i, i * 1.5);
		words.set(i, -i);
	}
	for (let i = 0; i < 4; i++) names.set(i, 'n' + i);
	console.log(unsigned(bytes, 0), unsigned(bytes, 50), wide(longs), single(floats), double(doubles), binary(numbers));
	console.log(text(names, words), text(names, words));
	`, ir => {
		const found = strips(ir);
		assert.equal(found.length, 4);
		for (const { calls } of found) assert.deepEqual(calls, []);
	}));

test('writes, calls and other keys keep the checked lookup', { timeout: 360000 }, t => compare(t, `
	function moves(map: Map<int, int>) {
		let total: int = 0;
		for (let i = 0; i < 30; i++) {
			total += map.get(i) ?? 100;
			if (i === 11) map.delete(13);
			if (i === 20) map.set(25, 5);
		}
		return total;
	}
	let seen: int = 0;
	function note(value: int) { seen += value; if (seen > 90) throw new Error('at ' + value); }
	function calls(map: Map<int, int>) {
		for (let i = 0; i < 30; i++) note(map.get(i) ?? 0);
	}
	function strides(map: Map<int, int>) {
		let total: int = 0;
		for (let i = 0; i < 30; i += 2) total += map.get(i) ?? 100;
		for (let i = 29; i >= 0; i--) total = total * 3 % 10007 + (map.get(i) ?? 100);
		for (let i = 3; i < 30; i++) total += map.get(i * 2) ?? 100;
		return total;
	}
	const map = new Map<int, int>();
	for (let i = 0; i < 30; i++) map.set(i, i);
	console.log(strides(map));
	console.log(moves(map), map.size);
	try { calls(map); } catch (error) { console.log(error.message, seen); }
	`, ir => {
		for (const { text } of strips(ir)) assert.doesNotMatch(text, /dense_data/);
	}));
