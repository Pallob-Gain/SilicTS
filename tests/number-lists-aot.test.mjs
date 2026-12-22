// SilicTS native number list parity. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';

const fixture = `
const items: i32[] = [];
const other = items;
for (let i = 0; i < 8; i++) items.push(i);
function read() {
	const local = items;
	let sum = 0;
	for (let i = 0; i < 8; i++) sum += local[i];
	return sum;
}
function fill() {
	const local = other;
	for (let i = 0; i < 8; i++) local[i] = i;
}
function iterate() {
	const local = other;
	let sum = 0;
	for (const value of local) sum += value;
	return sum;
}
function weighted() {
	const local = other;
	return local.reduce((sum, x, i) => sum + x * (i + 1), -4);
}
console.log(read(), weighted());
const mapped = items.map((sample, index) => sample * 2 + index);
other[0] = -4;
console.log(mapped.length, mapped[0], mapped[1], mapped[7]);
console.log(iterate());
fill();
console.log(read());
// Grow through the cached limit, then verify the new backing via the alias.
other.length = 0;
items.push(0, 1);
fill();
console.log(other.length, read(), items[7]);
other.length = 0;
items.push(0, 1);
items[items.length] = 9;
let total = 0;
for (const item of other) {
	if (item === 1) items.push(11);
	total += item;
}
console.log(total, items.length, items.pop(), other.at(-1));
items.length = 0;
console.log(other.pop() ?? 13, items.length);
const bytes = Buffer.from([254, 255, 2, 128, 0, 1]);
const words = new DataView(bytes.buffer, bytes.byteOffset + 1, 5);
function readBytes() {
	const local = bytes;
	let sum = 0;
	for (let i = 0; i < 5; i++) sum += local.readInt16LE(i);
	return sum;
}
function readWords(limit: i32) {
	const local = words;
	let sum: f32 = 0;
	for (let i = 0; i < limit; i++) sum += local.getUint16(i, false);
	return sum;
}
const floats = Buffer.alloc(12);
floats.writeFloatBE(-1.5, 4);
function readFloats() {
	const local = floats;
	let sum: f32 = 0;
	for (let i = 0; i < 12; i += 4) sum += local.readFloatBE(i);
	return sum;
}
console.log(readBytes(), readWords(0), readWords(4), readFloats());
const out = Buffer.alloc(16);
const view = new DataView(out.buffer, out.byteOffset + 1, 9);
function storeLE(n: i32) {
	const local = out;
	for (let i = 0; i < n; i++) local.writeUInt16LE(i, i);
}
function storeBE() {
	const local = view;
	for (let i = 0; i < 6; i += 2) local.setUint16(i, 515, false);
}
function writeFloat() {
	const local = out;
	for (let i = 1; i < 10; i += 4) local.writeFloatLE(1.25, i);
}
function writeWrapped() {
	const local = view;
	for (let i = 0; i < 8; i++) local.setInt8(i, 255);
}
function retainedOffset() {
	const local = out; let result = 0;
	for(let i = 0; i < 4; i++) result += local.writeUInt16LE(i, i);
	return result;
}
storeLE(0);
storeLE(9);
console.log('writes', out.readUInt16LE(7), out.readUInt16LE(8), out.readUInt16LE(10));
storeBE();
console.log('offset view', out[0], out.readUInt16BE(1), out.readUInt16BE(5), out[7]);
writeFloat();
console.log('float', out.readFloatLE(1), out.readFloatLE(9));
writeWrapped();
console.log('wrap', view.getInt8(0), view.getInt8(7), retainedOffset());
`;

test('dense lists preserve aliasing, iteration growth and last-element reads across reset', { timeout: 300000 }, async t => {
	await compareTyped(t, fixture, ['28 164', '8 0 3 21', '24', '28', '8 28 7', '21 4 11 9', '13 0', '-31617 0 98691 -1.5',
		'writes 2055 8 0', 'offset view 0 515 515 7', 'float 1.25 1.25', 'wrap -1 -1 14'], ir => {
		assert.match(ir, /call ptr @uvm_aot_lane_list_window\(/);
		assert.match(ir, /^strip_start_\d+:/m);
		assert.match(ir, /load i32, ptr %list_addr_/);
		assert.match(ir, /getelementptr i32, ptr %byte_ptr_/);
		assert.equal((ir.match(/call ptr @uvm_aot_byte_window\(/g) ?? []).length, 3);
		// Offset reads keep the machine width through the byte-order swap.
		assert.match(ir, /%offset_bits_\d+ = load i16, ptr %offset_addr_\d+, align 1/);
		assert.match(ir, /sext i16 %\w+ to i32/);
		assert.doesNotMatch(ir, /%raw_value_\d+ = sitofp i16/);
		assert.match(ir, /%offset_float_\d+ = bitcast i32/);
		// The returned offset in retainedOffset remains observable.
		assert.equal((ir.match(/call ptr @uvm_aot_byte_store_window\(/g) ?? []).length, 4);
		// Each write stores its machine value at once, swapped where needed.
		assert.match(ir, /store i16 %write_in_\d+(\.s)?, ptr %write_ptr_\d+\1, align 1/);
		assert.match(ir, /store i16 %write_swap_\d+(\.s)?, ptr %write_ptr_\d+\1, align 1/);
		assert.match(ir, /store i32 %write_bits_\d+(\.s)?, ptr %write_ptr_\d+\1, align 1/);
		assert.equal(ir.match(/^strip_start_\d+:/gm)?.length, 12);
		assert.match(ir, /%write_in_\d+ = load float/);
		assert.doesNotMatch(ir, /%raw_f32_\d+ = fptrunc double/);
	});
});

test('counted PackedArray reads retain exact widths, subview offsets and alias effects', { timeout: 300000 }, async t => {
	const cases = [
		['u8', 255, 2, '1'], ['i8', 127, 1, '-128'],
		['u16', 65535, 2, '1'], ['i16', -3, 1, '-2'],
		['u32', 4294967295, 4, '3'], ['i32', -2147483648, -1, '2147483647'],
		['u64', "'9007199254740993'", 1, '9007199254740994'],
		['i64', "'-9007199254740993'", -1, '-9007199254740994'],
		['f32', 16777216, 1, '16777216'], ['f64', 1.5, -2, '-0.5'],
	];
	const totals = cases.map(([type, a, b]) => `
		function total_${type}(src: PackedArray<${type}>) {
			let s = ${type}(0);
			for (let i = 0; i < src.length; i++) s += src[i];
			return s;
		}
		console.log(total_${type}(new PackedArray<${type}>([${type}(${a}), ${type}(${b})])));
	`).join('\n');
	const alias = `
		const values = new PackedArray<u16>([u16(200), u16(5), u16(6), u16(300)]);
		const part = values.subarray(1, 3);
		function mutate(src: PackedArray<u16>, dst: PackedArray<u16>) {
			let sum = u16(0);
			for (let i = 0; i < src.length; i++) {
				sum += src[i];
				dst[1] = u16(17);
			}
			return sum;
		}
		console.log(total_u16(part), mutate(part, part), total_u16(part), total_u16(part.subarray(1, 1)));
	`;
	await compareTyped(t, totals + alias, [...cases.map(row => row[3]), '11 22 22 0'], ir => {
		// The mutating loop reads through a window too, beside one for its writes.
		assert.equal((ir.match(/call ptr @uvm_aot_machine_view_window\(/g) ?? []).length, cases.length + 1);
		assert.equal((ir.match(/call ptr @uvm_aot_numeric_window\(/g) ?? []).length, 1);
		assert.equal((ir.match(/%byte_inside_\d+ = icmp ne i32 %byte_limit_\d+, 0/g) ?? []).length, cases.length + 1);
		assert.deepEqual([...ir.matchAll(/%packed_value_\d+ = load (\w+), ptr %packed_addr_\d+, align 1/g)].map(m => m[1]),
			['i8', 'i8', 'i16', 'i16', 'i32', 'i32', 'i64', 'i64', 'float', 'double', 'i16']);
		for (const [, body] of ir.matchAll(/byte_load_\d+:([\s\S]*?)byte_checked_\d+:/g))
			assert.doesNotMatch(body, /\bcall\b/);
	});
});

test('checked byte reads reuse a view across conditional arithmetic and retain late traps', { timeout: 300000 }, async t => {
	await compareTyped(t, `
		function distance(src: Buffer, start: int, count: int, stride: int, center: f32): f32 {
			let sum: f32 = 0;
			for (let i = 0; i < count; i += stride) {
				const delta = src.readInt16LE(start + i * 2) - center;
				sum += delta < 0 ? -delta : delta;
			}
			return sum;
		}
		function jumped(src: Buffer, count: int) {
			let offset = 1;
			let sum = 0;
			for (let i = 0; i < count; i++) {
				const sample = src.readInt16LE(offset);
				sum += sample;
				offset = sample < 0 ? 5 : 10;
			}
			return sum;
		}
		function skipped(src: Buffer, count: int) {
			let sum = 0;
			for (let i = 0; i < count; i++) {
				if (i === 0) continue;
				sum += src.readInt8(i * 4 - 3);
			}
			return sum;
		}
		const src = Buffer.from([0, 253, 255, 0, 0, 7, 0, 0, 0, 2, 0]);
		console.log(distance(src, 1, 5, 2, 2), distance(src, -1, 0, 2, 2), skipped(src, 4), jumped(src, 2));
		// The branch selects offsets 1, 5, then 10. Only one byte remains at 10.
		console.log(jumped(src, 3));
	`, ['10 0 6 4'], ir => {
		// A branch can skip the read, so its window opens at the first one that runs.
		assert.equal((ir.match(/call ptr @uvm_aot_byte_window\(/g) ?? []).length, 3);
		assert.match(ir, /%byte_inside_\d+ = icmp ult i32 %byte_index_\d+, %byte_limit_\d+/);
		assert.match(ir, /%offset_bound_\d+ = sub i32 %offset_bytes_\d+, 1/);
		assert.equal((ir.match(/%offset_bits_\d+ = load i16, ptr %offset_addr_\d+, align 1/g) ?? []).length, 2);
	}, 'numeric buffer offset is out of bounds');
});
