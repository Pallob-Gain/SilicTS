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
		'guarded 3,4,5 0,3,4',
		'mutation 2,8,4 1,7,3',
	], ir => {
		assert.equal((ir.match(/call ptr @uvm_aot_packed_window\(/g) ?? []).length, 2);
		assert.equal((ir.match(/%write_ptr_\d+ = getelementptr/g) ?? []).length, 5);
		assert.match(ir, /store float %write_in_/);
		assert.match(ir, /store i64 %write_in_/);
		assert.match(ir, /%whole_\d+ = fcmp oeq double/);
	}));
