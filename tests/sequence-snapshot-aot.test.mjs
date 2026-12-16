// SilicTS native sequence length and map guards. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';

test('private sequence lengths keep counters native and dense map uses one window gate', { timeout: 300000 }, async t => {
	await compareTyped(t, `
function snapshot(bytes: Uint8Array) {
	const length = bytes.length;
	const saved = length;
	let sum = 0;
	for (let i = 0; i < saved; i++) sum += bytes[i];
	return sum;
}
function primitiveSnapshot(bytes: Uint8Array) {
	const saved = u32(bytes.length);
	let sum = 0;
	for (let i: u32 = u32(0); i < saved; i++) sum += bytes[i];
	return sum;
}
function adjusted(bytes: Uint8Array, trim: boolean) {
	let length: number = bytes.length;
	if (trim) length = 1.5;
	let sum = 0;
	for (let i = 0; i < length; i++) sum += bytes[i];
	return sum;
}
function transform() {
	const list: number[] = [3, 2, 1, 0, -7];
	const mapped = list.map((value, index) => value * 2 + index);
	return mapped[2] + mapped[4];
}
function fromList() {
	const list: number[] = [1, 2, 3, 4];
	const size = list.length;
	let sum = 0;
	for (let i = 0; i < size; i++) sum += list[i];
	return sum;
}
function empty() {
	const list: number[] = [];
	return list.map(x => x + 1).length;
}
const bytes = new Uint8Array([9, 4, 2, 1, 0, 12]).subarray(1, 5);
console.log(snapshot(bytes), snapshot(bytes.subarray(0, 0)), adjusted(bytes, true), adjusted(bytes, false));
console.log(primitiveSnapshot(bytes), primitiveSnapshot(bytes.subarray(0, 0)));
console.log(transform(), fromList(), empty());
`, ['7 0 6 7', '7 0', '-6 10 0'], ir => {
		const functions = ir.split(/define i32 @uvm_aot_fn_\d+\(/).slice(1).map(text => text.split('\n}')[0]);
		const snapshots = functions.filter(f => f.includes('call ptr @uvm_aot_byte_window('));
		assert.equal(snapshots.length, 2);
		for (const snapshot of snapshots) {
			assert.match(snapshot, /%byte_inside_\d+ = icmp ne i32 %byte_limit_\d+, 0/);
			assert.doesNotMatch(snapshot, /%byte_inside_\d+ = icmp ult/);
		}
		const list = functions.find(f => f.includes('call ptr @uvm_aot_number_window(') && !f.includes('%map_valid_'));
		for (const body of [snapshots[0], list]) {
			assert.ok(body);
			assert.match(body, /%scalar_\d+ = icmp ult i32/);
			assert.doesNotMatch(body, /call i32 @uvm_aot_lt\(/);
		}
		const map = functions.find(f => f.includes('%map_valid_'));
		assert.ok(map);
		assert.match(map, /%map_equal_\d+ = icmp eq i32/);
		assert.match(map, /%map_distinct_\d+ = icmp ne ptr/);
		const gates = [...map.matchAll(/%byte_inside_(\d+) = icmp ne i32 %byte_limit_\d+, 0/g)];
		assert.equal(gates.length, 1);
		assert.equal(map.split('br i1 %byte_inside_' + gates[0][1] + ',').length - 1, 2);
		assert.doesNotMatch(map, /%byte_inside_\d+ = icmp ult/);
	});
});

test('a length snapshot cannot prove another view is long enough', { timeout: 300000 }, async t => {
	await compareTyped(t, `
function add(bytes: Uint8Array, count: Uint8Array) {
	const length = count.length;
	let sum = 0;
	for (let i = 0; i < length; i++) sum += bytes[i];
	return sum;
}
console.log(add(new Uint8Array([5, 1]), new Uint8Array(3)));
`, [], ir => {
		assert.match(ir, /call ptr @uvm_aot_byte_window\(/);
		assert.match(ir, /%byte_inside_\d+ = icmp ult i32 %byte_index_\d+, %byte_limit_\d+/);
	}, 'panic: index 2.0 outside sequence of length 2');
});
