// SilicTS ordered packed transforms and non-escaping mappers. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { compareTyped } from './typed-executors.mjs';

const fixture = `
function process(input:PackedArray<f32>, output:PackedArray<f32>) {
	for (let i:u32=u32(0); i<u32(3); i++) output[i] = input[i] * f32(2);
}
const input=new PackedArray<f32>([1,2,3,4]);
const output=new PackedArray<f32>(input.buffer,4,3);
process(input,output); console.log(input.join(','));
process(output,input); console.log(input.join(','));
process(input,input); console.log(input.join(','));
const independent = new PackedArray<f32>(3);
process(input, independent);
console.log(independent.join(','));
function shifted(input:PackedArray<u32>, output:PackedArray<u32>) {
	for (let i:u32=u32(0); i<u32(3); i++) output[i] = input[i] + 1;
}
const words=new PackedArray<u32>([1,20,30,40]);
shifted(words, new PackedArray<u32>(words.buffer,4,3));
console.log(words.join(','));
function guarded(input:PackedArray<f32>, output:PackedArray<f32>) {
	try {
		for (let i:u32=u32(0); i<u32(3); i++) output[i] = input[i] + 1;
	} catch { console.log('unexpected'); }
}
guarded(input,output);
console.log(input.join(','));
function channels() {
	const first = new PackedArray<f32>([1,2,3]);
	const second = new PackedArray<f32>([2,3,4]);
	let gain = f32(2);
	const scale = (value:f32):f32 => value * gain;
	const left = first.map(scale);
	gain = f32(3);
	const right = second.map(scale);
	console.log(left.join(','),right.join(','));
}
channels();
`;

test('overlapping packed views preserve forward read/write order and independent bounds', t =>
	compareTyped(t, fixture, [
		'1,2,4,8', '4,8,16,8', '8,16,32,8', '16,32,64', '1,2,3,4', '8,9,10,11', '2,4,6 6,9,12',
	], ir => {
		assert.equal((ir.match(/call void @uvm_aot_packed_windows\(/g) ?? []).length, 2);
		assert.match(ir, /store float %write_in_/);
		assert.match(ir, /store i32 %write_in_/);
	}));

test('a shorter overlapping output traps at its own boundary after a successful write', t =>
	compareTyped(t, `
		function copy(a:PackedArray<u32>, b:PackedArray<u32>) {
			for (let i:u32=u32(0); i<u32(4); i++) b[i] = a[i] + 1;
		}
		const a = new PackedArray<u32>([1,2,3,4]);
		copy(a, new PackedArray<u32>(a.buffer,4,3));
	`, [], ir => {
		assert.match(ir, /call void @uvm_aot_packed_windows\(/);
		assert.equal((ir.match(/%byte_inside_\d+ = icmp ult i32/g) ?? []).length, 2);
	}, 'panic: index 3.0 outside sequence of length 3'));

test('a second mapper use keeps captures live and expansion stays bounded', () => {
	const names = source => compileSourceArtifact(source, { fileName: 'pair.ts', packageVersion: 38 })
		.sourceMap.functions.map(f => f.name).filter(name => name.startsWith('callback_'));
	assert.deepEqual(names(fixture), []);
	const thirdUse = fixture.replace('const right = second.map(scale);',
		'const right = second.map(scale); first.map(scale);');
	assert.ok(names(thirdUse).length);
	const escape = fixture.replace('const right = second.map(scale);',
		'const right = second.map(scale); const box={scale}; console.log(box.scale(f32(4)));');
	assert.ok(names(escape).length);
});
