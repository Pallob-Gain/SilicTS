// SilicTS native typed-view map windows. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';

const fixture = `
function gain(input: PackedArray<f32>) {
	return input.map(v => v * 2);
}
function increment(input: PackedArray<u64>) {
	return input.map(v => v + 1);
}
function levels(input: Uint8ClampedArray) {
	return input.map((v, i) => v * 1.5 - i);
}
function bytes(input: Uint8Array) {
	return input.map((v, i) => v + i);
}
function floatMap(input: Float32Array) {
	return input.map(v => v * 2);
}
function guarded(input: Uint8Array) {
	try { return input.map(v => v + 2); } catch { return input; }
}
function conditional(input: Uint8Array) {
	return input.map(v => v > 1 ? v + 1 : 0);
}
function mutation(input: Uint8Array) {
	return input.map((v, i, array) => {
		if (i === 0) array[1] = 7;
		return v + 1;
	});
}
const data = new Float32Array([99, 1, -1.25, 4.5, 99]);
const source = new PackedArray<f32>(data.buffer, 4, 3);
const scaled = gain(source);
console.log('gain', scaled.join(','), data.join(','));
console.log('empty', gain(new PackedArray<f32>(0)).length);
const second = new PackedArray<f32>([-7, 5, 0, 0.5]);
console.log('again', gain(second).join(','), scaled.join(','));
const wide = new PackedArray<u64>([u64(1), u64('18446744073709551615'), u64('9007199254740992')]);
console.log('wide', increment(wide).join(','));
console.log('levels', levels(new Uint8ClampedArray([1, 2, 3, 0, 255, 7])).join(','));
console.log('bytes', bytes(new Uint8Array([2, 255, 5, 252])).join(','));
console.log('float', floatMap(data).join(','));
const samples = new PackedArray<f32>(4);
function mapped() {
	const out = samples.map(x => x * 2);
	return out[3];
}
samples[3] = f32(6);
console.log('rebind', mapped());
const mutable = new Uint8Array([1, 2, 3]);
console.log('guarded', guarded(mutable).join(','), conditional(mutable).join(','));
console.log('mutation', mutation(mutable).join(','), mutable.join(','));
`;

test('fixed typed map pins independent source and result, preserving conversion fallback and live mutation', t =>
	compareTyped(t, fixture, [
		'gain 2,-2.5,9 99,1,-1.25,4.5,99',
		'empty 0',
		'again -14,10,0,1 2,-2.5,9',
		'wide 2,0,9007199254740993',
		'levels 2,2,2,0,255,6',
		'bytes 2,0,7,255',
		'float 198,2,-2.5,9,198',
		'rebind 12',
		'guarded 3,4,5 0,3,4',
		'mutation 2,8,4 1,7,3',
	], ir => {
		// Seven pure maps acquire the input and output together. One of them is
		// in a try block that no error can leave. A branching or mutating loop
		// must still take the checked path.
		assert.equal((ir.match(/call void @uvm_aot_packed_windows\(/g) ?? []).length, 7);
		assert.equal((ir.match(/%view_raw_\d+ = load \w+, ptr %view_ptr_\d+, align 1/g) ?? []).length, 7);
		// The branching and the mutating loop write their new view through a window of its own.
		assert.equal((ir.match(/%write_ptr_\d+ = getelementptr/g) ?? []).length, 9);
		assert.equal((ir.match(/call ptr @uvm_aot_numeric_window\(/g) ?? []).length, 2);
		assert.match(ir, /store float %write_in_/);
		assert.match(ir, /store i64 %write_in_/);
		assert.match(ir, /%whole_(\d+) = fptoui float %bounded_\1 to i32/);
		assert.match(ir, /%tie_up_(\d+) = and i1 %halfway_\1, %odd_\1/);
		assert.match(ir, /store i8 %byte_out_\d+, ptr %write_ptr_/);
	}));

test('manual u32 transforms borrow immutable views and preserve aliasing and checked bounds', t =>
	compareTyped(t, `
		const input = new PackedArray<f32>(4);
		for (let i=0; i<input.length; i++) input[i] = f32(i+1);
		function scaled() {
			const n=u32(input.length);
			const out=new PackedArray<f32>(Number(n));
			for (let i:u32=u32(0); i<n; i++) out[i]=input[i]*f32(2);
			return out;
		}
		function sum() {
			const n=u32(input.length);
			let s=f32(0);
			for (let i:u32=u32(0); i<n; i++) s=s+input[i];
			return s;
		}
		function overlap() {
			const alias=new PackedArray<f32>(input.buffer, 4, 3);
			for (let i:u32=u32(0); i<u32(3); i++) alias[i]=input[i]*f32(2);
		}
		function shortOutput() {
			const out=new PackedArray<f32>(2);
			for (let i:u32=u32(0); i<u32(2); i++) out[i]=input[i]*f32(3);
			return out;
		}
		console.log(scaled().join(','),sum());
		overlap();
		console.log(scaled().join(','),sum());
		console.log(shortOutput().join(','));
	`, ['2,4,6,8 10','2,4,8,16 15','3,6'], ir => {
		assert.match(ir, /load float, ptr %packed_addr_/);
		// Each of the three transforms opens both of its windows with one
		// call. The sum and the setup loop keep a window of their own. Every
		// loop has a strip.
		assert.equal((ir.match(/call void @uvm_aot_packed_windows\(/g) ?? []).length, 3);
		assert.equal((ir.match(/call ptr @uvm_aot_machine_view_window\(/g) ?? []).length, 1);
		assert.equal((ir.match(/call ptr @uvm_aot_numeric_window\(/g) ?? []).length, 1);
		assert.equal((ir.match(/^strip_start_\d+:/gm) ?? []).length, 5);
		for (const suffix of ['', '\\.s'])
			assert.equal((ir.match(new RegExp('store float %write_in_\\d+' + suffix + ',', 'g')) ?? []).length, 4);
		// One comparison with the shorter length covers both accesses.
		assert.equal((ir.match(/%byte_inside_\d+ = icmp ult i32/g) ?? []).length, 4);
	}));

test('a packed transform checks output bounds independently after its first store', t =>
	compareTyped(t, `
		const input = new PackedArray<f32>(4);
		function shortOutput() {
			const out=new PackedArray<f32>(2);
			for (let i:u32=u32(0); i<u32(4); i++) out[i]=input[i]*f32(3);
			return out;
		}
		console.log(shortOutput().join(','));
	`, [], (ir, failure) => {
		assert.match(ir, /store float %write_in_/);
		// The strip gate tests the loop limit and the shorter of the two
		// windows. Outside the strip a miss closes both, and each access then
		// repeats its own check, so the trap reports the actual PC of the store.
		const store = /call void @uvm_aot_packed_windows\(.*, ptr %paired_(\d+)\)/.exec(ir)?.[1];
		const read = /%byte_inside_(\d+) = icmp ult i32/.exec(ir)?.[1];
		assert.ok(read && store, 'both accesses have a window');
		assert.equal((ir.match(/%strip_valid_\d+_[123] = icmp ult i32/g) ?? []).length, 2);
		assert.equal((ir.match(/%byte_inside_\d+ = icmp ult i32/g) ?? []).length, 1);
		assert.ok(ir.includes('%mix_limit_' + store + ' = select i1 %output_shorter_' + store));
		assert.ok(ir.includes('store i32 %mix_limit_' + store + ', ptr %byte_len_' + read));
		for (const pc of [read, store]) {
			assert.ok(ir.includes('br i1 %byte_inside_' + read + ', label %byte_load_' + pc + ', label %byte_checked_' + pc));
			assert.match(ir, new RegExp('^byte_checked_' + pc + ':\\n  store i32 0, ptr %byte_len_' + read + '\\n  store i32 0, ptr %byte_len_' + store + '\\n', 'm'));
		}
		assert.equal(failure.function, 'shortOutput');
		assert.equal(failure.pc, Number(store));
	}, 'panic: index 2.0 outside sequence of length 2'));
