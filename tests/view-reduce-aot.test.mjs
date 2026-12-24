// SilicTS typed-view reduction checks. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';

const fixture = `
function sum(input: PackedArray<f32>) {
	return input.reduce((a, v) => a + v, f32(0));
}
function wide(input: PackedArray<u64>) {
	return input.reduce((a, v) => a + v, u64(0));
}
function weighted(input: Uint8Array) {
	return input.reduce((a, v, index) => a + v * (index + 1), 5);
}
function fraction(input: Float64Array) {
	return input.reduce((a, v) => a + v, 0.5);
}
function guarded(input: Uint8Array) {
	try { return input.reduce((a, v) => a + v, 0); } catch { return -1; }
}
function unseeded(input: Uint8Array) {
	return input.reduce((a, v) => a + v);
}
function mutation(input: Uint8Array) {
	return input.reduce((a, v, i, live) => {
		if (i === 0) live[1] = 8;
		return a + v;
	}, 0);
}
const data = new Float32Array([99, 16777216, 1, -16777216, 99]);
const view = new PackedArray<f32>(data.buffer, 4, 3);
console.log('order', sum(view), sum(new PackedArray<f32>(0)), sum(new PackedArray<f32>([2.5, -1])));
console.log('wrap', wide(new PackedArray<u64>([u64('18446744073709551615'), u64(2), u64('9007199254740992')])));
const bytes = new Uint8Array([1, 2, 3]);
console.log('weighted', weighted(bytes), weighted(new Uint8Array(0)));
console.log('fraction', fraction(new Float64Array([1.5, 2, 3])));
console.log('fallback', guarded(bytes), unseeded(bytes), mutation(bytes), bytes.join(','));
try { unseeded(new Uint8Array(0)); } catch(e) { if (e instanceof Error) console.log(e.name); }
`;

test('fixed seeded reductions keep exact accumulators, offsets, order and fallback semantics', t =>
	compareTyped(t, fixture, [
		'order 0 0 1.5',
		'wrap 9007199254740993',
		'weighted 19 5',
		'fraction 7',
		'fallback 6 6 12 1,8,3',
		'TypeError',
	], full => {
		// UVM40 fixes the accumulator and indexing widths at compile time.
		// Each eligible reducer acquires one window and guards its own load.
		const loops = full.split(/define i32 @uvm_aot_fn_\d+\(ptr %ctx\)/)
			.map(part => part.split('\n}')[0]).filter(body => body.includes('call ptr @uvm_aot_machine_view_window('));
		// So do the mutating one, whose window shows its own writes, and the one
		// in a try block that no error can leave.
		assert.equal(loops.length, 6);
		for (const [kind, llvm] of [[9, 'float'], [7, 'i64'], [1, 'i8'], [10, 'double']]) {
			const loop = loops.find(body => new RegExp('@uvm_aot_machine_view_window\\(ptr %ctx, i32 \\d+, i32 ' + kind + ',').test(body));
			assert.ok(loop, llvm);
			assert.equal(loop.match(/call ptr @uvm_aot_machine_view_window\(/g).length, 1);
			assert.match(loop, /%byte_inside_\d+ = icmp ult i32 %byte_index_\d+, %byte_limit_/);
			assert.ok(loop.includes('load ' + llvm + ', ptr %packed_addr_'));
			if (kind === 1) assert.match(loop, / = mul i32 /);
			if (kind === 7) assert.match(loop, / = add i64 /);
		}
	}));
