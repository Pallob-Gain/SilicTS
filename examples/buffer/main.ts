// SilicTS buffer examples: allocation, shared views, numeric data, text and packets.
// Project license not yet selected. No physical hardware is needed.
import { Buffer } from '@silicts/buffer';

function textBuffers(): void {
	const message = Buffer.from('Hello, uVM!', 'utf8');
	console.log('Text:', message.toString());
	console.log('UTF-8 bytes:', message.length, Buffer.byteLength('Hello, uVM!', 'utf8'));
	console.log('Hex:', message.toString('hex'));
	console.log('Base64:', message.toString('base64'));
	const decoded = Buffer.from(message.toString('base64'), 'base64');
	console.log('Round trip:', decoded.equals(message), Buffer.isBuffer(decoded));

	const writable = Buffer.alloc(8);
	const written = writable.write('uVM', 0, 8, 'utf8');
	console.log('Written bytes:', written, writable.toString('hex'));
	writable.fill(33, written);
	console.log('Filled:', writable.toString());
}

function sharedViews(): void {
	const storage = new ArrayBuffer(8);
	const bytes = new Uint8Array(storage);
	for (let i = 0; i < bytes.length; i++) bytes[i] = u8(i + 1);
	const view = bytes.subarray(2, 6);
	const copy = bytes.slice(2, 6);
	view[0] = 99;
	console.log('Shared write:', bytes[2], view[0], 'Independent copy:', copy[0]);
	console.log('View dimensions:', view.length, view.byteLength, view.byteOffset);
	console.log('Same storage:', view.buffer === storage, ArrayBuffer.isView(view));

	const separate = storage.slice(0, 4);
	new Uint8Array(separate)[0] = 42;
	console.log('ArrayBuffer copy:', bytes[0], new Uint8Array(separate)[0]);
	console.log('Storage bytes:', storage.byteLength);
}

function smallIntegerArrays(): void {
	const signed8 = new Int8Array([-1, 127, i8.wrap(128)]);
	const clamped = new Uint8ClampedArray([-5, 2.5, 3.5, 300]);
	const signed16 = new Int16Array([-1234, i16.wrap(32768)]);
	const unsigned16 = new Uint16Array([65535, u16.wrap(65536)]);
	console.log('Int8:', signed8[0], signed8[1], signed8[2]);
	console.log('Clamped:', clamped[0], clamped[1], clamped[2], clamped[3]);
	console.log('Int16:', signed16[0], signed16[1]);
	console.log('Uint16:', unsigned16[0], unsigned16[1]);
}

function wideNumericArrays(): void {
	const signed32 = new Int32Array([-2147483648, 2147483647]);
	const unsigned32 = new Uint32Array([4294967295, u32.wrap(4294967296)]);
	const float32 = new Float32Array([1.25, 2.5]);
	const float64 = new Float64Array([3.141592653589793]);
	console.log('Int32:', signed32[0], signed32[1]);
	console.log('Uint32:', unsigned32[0], unsigned32[1]);
	console.log('Floating point:', float32[0], float32[1], float64[0]);
}

function editArrays(): void {
	const values = new Uint8Array(6);
	values.set([10, 20, 30, 40], 1);
	values.fill(7, 0, 1);
	values.copyWithin(3, 1, 3);
	values.reverse();
	console.log('Edited bytes:', Buffer.from(values).toString('hex'));
	const converted = new Uint16Array(values);
	console.log('Converted element:', converted[1], 'Bytes per element:', converted.BYTES_PER_ELEMENT);
}

function binaryPackets(): void {
	const storage = new ArrayBuffer(12);
	const packet = new DataView(storage);
	packet.setUint16(0, 0x1234); // Big-endian by default.
	packet.setUint32(2, 0x12345678, true); // Explicit little-endian field.
	packet.setInt16(6, -1234, true);
	packet.setFloat32(8, 1.25, true);
	console.log('Packet hex:', Buffer.from(storage).toString('hex'));
	console.log('Packet fields:', packet.getUint16(0), packet.getUint32(2, true),
		packet.getInt16(6, true), packet.getFloat32(8, true));

	const buffer = Buffer.alloc(8);
	buffer.writeUInt16BE(0x1234, 0);
	buffer.writeInt16LE(-1234, 2);
	buffer.writeFloatLE(1.25, 4);
	console.log('Buffer fields:', buffer.readUInt16BE(0), buffer.readInt16LE(2), buffer.readFloatLE(4));
}

function slicesAndConcatenation(): void {
	const original = Buffer.from([10, 20, 30, 40]);
	const view = original.slice(1, 3); // Buffer.slice shares storage, unlike typed-array slice.
	const copy = Buffer.from(view);
	view[0] = 99;
	console.log('Buffer view:', original[1], 'Buffer copy:', copy[0]);
	const combined = Buffer.concat([Buffer.from('uvm:'), original, copy]);
	console.log('Concatenated:', combined.toString('hex'));
	const target = Buffer.alloc(6);
	const copied = original.copy(target, 1, 0, 3);
	console.log('Copied bytes:', copied, target.toString('hex'));
}

textBuffers();
sharedViews();
smallIntegerArrays();
wideNumericArrays();
editArrays();
binaryPackets();
slicesAndConcatenation();
console.log('Buffer example complete');
