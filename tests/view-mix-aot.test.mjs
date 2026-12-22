// SilicTS packed channel transforms. Project license not yet selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

const zip = `
function zip(left: PackedArray<f32>, right: PackedArray<f32>) {
	return left.map((v, i) => v + right[i]);
}
`;

const fixture = `
function mix(left: PackedArray<f32>, right: PackedArray<f32>, output: PackedArray<f32>) {
	for (let i: u32 = u32(0); i < u32(4); i++) output[i] = left[i] + right[i];
}
const a = new PackedArray<f32>([1,2,3,4,5,6]);
const b = new PackedArray<f32>(a.buffer, 4, 4);
const dst = new PackedArray<f32>(a.buffer, 8, 4);
mix(a, b, dst); console.log(a.join(','));
mix(dst, b, a); console.log(a.join(','));
mix(a, a, a); console.log(a.join(','));

${zip}
console.log(zip(b, a).join(','));
console.log(zip(new PackedArray<f32>(0), new PackedArray<f32>(0)).length);

function blend(left: PackedArray<u8>, right: PackedArray<u16>, dst: PackedArray<u32>) {
	for (let i: u32 = u32(0); i < u32(4); i++) dst[i] = u32(left[i]) + u32(right[i]);
}
const l = new PackedArray<u8>([1,2,3,4]);
const r = new PackedArray<u16>([100,200,300,400]);
const total = new PackedArray<u32>(4);
blend(l, r, total); console.log(total.join(','));

function skew(left: PackedArray<f32>, right: PackedArray<f32>, dst: PackedArray<f32>) {
	for (let i: u32 = u32(0); i < u32(3); i++) dst[i] = left[i] + right[i + u32(1)];
}
const numbers = new PackedArray<f32>([1,2,3,4]);
skew(numbers, numbers, numbers); console.log(numbers.join(','));

function changed(left: PackedArray<f32>, right: PackedArray<f32>, out: PackedArray<f32>) {
	for (let i: u32 = u32(0); i < u32(3); i++) {
		out[i] = left[i] + right[i];
		if (i === u32(0)) right = left;
	}
}
changed(b, a, numbers); console.log(numbers.join(','));
`;

test('packed mixes preserve overlapping writes, widen inputs and guard a shared index once', t =>
	compareTyped(t, fixture, [
		'1,2,3,5,8,13', '5,8,13,21,8,13', '10,16,26,42,8,13',
		'26,42,68,50', '0', '101,202,303,404', '3,5,7,4', '26,52,84,4',
	], ir => {
		// Three equal-index loops plus one shifted channel. The loop with the
		// changing receiver has shared windows for its other two arrays.
		assert.equal((ir.match(/call void @uvm_aot_packed_mix\(/g) ?? []).length, 4);
		assert.equal((ir.match(/%mix_limit_\d+ = select/g) ?? []).length, 3);
		assert.equal((ir.match(/%byte_inside_\d+ = icmp ult i32/g) ?? []).length, 8);
		assert.match(ir, /zext i8 %left_\d+ to i32/);
		assert.match(ir, /zext i16 %left_\d+ to i32/);
		assert.match(ir, /store i32 %write_in_/);
	}));

const typedMix = `
function combine(left: Float32Array, right: Uint16Array) {
	return left.map((value, i) => value + right[i]);
}
function bytes(left: Buffer, right: Uint8Array) {
	const sum = (value: u8, i: i32): u8 => value + right[i];
	return left.map(sum);
}
function clamp(left: Uint8ClampedArray, right: Float32Array) {
	return left.map((value, i) => value + right[i]);
}

console.log(combine(new Float32Array([0.5,-1.5,0,2.25]), new Uint16Array([1,2,65535,100])).join(','));
console.log(combine(new Float32Array(0), new Uint16Array(0)).length);
const buffer = Buffer.from([1,2,4,8,250]);
console.log(bytes(buffer.subarray(0,4), new Uint8Array(buffer.buffer,1,4)).join(','), buffer.join(','));
console.log(clamp(new Uint8ClampedArray([0,2,3,200]), new Float32Array([-1,0.5,0.5,100])).join(','));
`;

test('ordinary view maps share the channel bound and preserve overlapping Buffer reads and clamp ties', t =>
	compareTyped(t, typedMix, [
		'1.5,0.5,65535,102.25', '0', '3,6,12,2 1,2,4,8,250', '0,2,4,255'
	], ir => {
		assert.equal((ir.match(/call void @uvm_aot_packed_mix\(/g) ?? []).length, 3);
		assert.equal((ir.match(/%mix_limit_\d+ = select/g) ?? []).length, 3);
		assert.equal((ir.match(/%byte_inside_\d+ = icmp ult i32/g) ?? []).length, 3);
		assert.match(ir, /%view_raw_\d+ = load i16,/);
		assert.match(ir, /%view_raw_\d+ = load float,/);
		assert.match(ir, /%whole_\d+ = fptoui float %bounded_\d+ to i32/);
		assert.match(ir, /%halfway_\d+ = fcmp oeq float %bounded_\d+, %middle_\d+/);
		assert.match(ir, /%tie_up_\d+ = and i1 %halfway_\d+, %odd_\d+/);
	}));

test('a shorter captured numeric view keeps the original missing-index failure', t =>
	compareTyped(t, `
		function mix(a: Float32Array, b: Uint16Array) {
			return a.map((v, i) => v + b[i]);
		}
		console.log(mix(new Float32Array([1,2,3]), new Uint16Array([4,5])).join(','));
	`, [], ir => {
		assert.match(ir, /call void @uvm_aot_packed_mix\(/);
		assert.equal((ir.match(/%byte_inside_\d+ = icmp ult i32/g) ?? []).length, 1);
	}, 'panic: index 2 outside sequence of length 2'));

test('a short captured packed channel fails on its first missing index', t =>
	compareTyped(t, zip + `
		const a = new PackedArray<f32>([1,2,3,4,5,6]);
		const b = new PackedArray<f32>(a.buffer, 4, 4);
		console.log(zip(a, b).join(','));
	`, [], ir => {
		assert.match(ir, /call void @uvm_aot_packed_mix\(/);
		assert.equal((ir.match(/%byte_inside_\d+ = icmp ult i32/g) ?? []).length, 1);
	}, 'panic: index 4 outside sequence of length 4'));
