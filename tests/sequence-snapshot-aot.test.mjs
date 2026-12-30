// SilicTS native sequence length and map guards. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';
import { nativeFunctions } from './native-ir.mjs';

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
	let length: f32 = bytes.length;
	if (trim) length = 1.5;
	let sum = 0;
	for (let i = 0; i < length; i++) sum += bytes[i];
	return sum;
}
function transform() {
	const list: i32[] = [3, 2, 1, 0, -7];
	const mapped = list.map((value, index) => value * 2 + index);
	return mapped[2] + mapped[4];
}
function fromList() {
	const list: i32[] = [1, 2, 3, 4];
	const size = list.length;
	let sum = 0;
	for (let i = 0; i < size; i++) sum += list[i];
	return sum;
}
function empty() {
	const list: i32[] = [];
	return list.map(x => x + 1).length;
}
function singleton() {
	const list: u8[] = [200];
	const wide = list.map(x => i32(x) * 2);
	const twice = wide.map(x => x * 2);
	return twice[0] + wide[0] + i32(list[0]);
}
const bytes = new Uint8Array([9, 4, 2, 1, 0, 12]).subarray(1, 5);
console.log(snapshot(bytes), snapshot(bytes.subarray(0, 0)), adjusted(bytes, true), adjusted(bytes, false));
console.log(primitiveSnapshot(bytes), primitiveSnapshot(bytes.subarray(0, 0)));
console.log(transform(), fromList(), empty(), singleton());
`, ['7 0 6 7', '7 0', '-6 10 0 1400'], ir => {
		const functions = [...nativeFunctions(ir).values()];
		const views = functions.filter(f => f.includes('call ptr @uvm_aot_machine_view_window('));
		assert.equal(views.length, 3);
		const snapshots = views.filter(f => f.includes('%byte_inside_') && !/%byte_inside_\d+ = icmp ult/.test(f));
		assert.equal(snapshots.length, 2);
		for (const snapshot of snapshots) {
			assert.match(snapshot, /%byte_inside_\d+ = icmp ne i32 %byte_limit_\d+, 0/);
			assert.match(snapshot, /%packed_value_\d+ = load i8, ptr %packed_addr_\d+, align 1/);
		}
		const adjusted = views.find(f => !snapshots.includes(f));
		assert.match(adjusted, /%byte_inside_\d+ = icmp ult i32 %byte_index_\d+, %byte_limit_\d+/);
		const list = functions.find(f => f.includes('call ptr @uvm_aot_lane_list_window(') && !f.includes('%map_valid_'));
		assert.match(list, /%byte_inside_\d+ = icmp ne i32 %byte_limit_\d+, 0/);
		assert.match(snapshots[0], /%primitive_\d+ = icmp slt i32/);
		assert.match(snapshots[1], /%primitive_\d+ = icmp ult i32/);
		assert.match(list, /%primitive_\d+ = icmp slt i32/);
		for (const body of [...snapshots, list]) {
			assert.ok(body);
			assert.doesNotMatch(body, /call i32 @uvm_aot_lt\(/);
		}
		const map = functions.find(f => f.includes('%map_valid_'));
		assert.ok(map);
		assert.match(map, /%map_equal_\d+ = icmp eq i32/);
		assert.match(map, /%map_distinct_\d+ = icmp ne ptr/);
		const allocation = map.indexOf('call i32 @uvm_aot_primitive_list_new(');
		const opened = map.indexOf('%map_valid_');
		const firstRead = map.indexOf('call i32 @uvm_aot_seq_get_scalar(');
		assert.ok(allocation >= 0 && allocation < opened && opened < firstRead);
		assert.equal(map.match(/%map_valid_\d+ =/g)?.length, 1);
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
		assert.match(ir, /call ptr @uvm_aot_machine_view_window\(/);
		assert.match(ir, /%byte_inside_\d+ = icmp ult i32 %byte_index_\d+, %byte_limit_\d+/);
	}, 'panic: index 2 outside sequence of length 2');
});
