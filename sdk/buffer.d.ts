// uVM binary memory APIs. Project license not yet selected.
/// <reference path="./primitives.d.ts" />
type BufferEncoding = 'utf8' | 'utf-8' | 'hex' | 'base64' | 'latin1' | 'binary' | 'ascii' | 'utf16le' | 'utf-16le' | 'ucs2' | 'ucs-2';

/** A mutable byte view; slice/subarray share memory, while Buffer.from(view) copies. */
interface Buffer extends Uint8Array<ArrayBuffer> {
	slice(start?: int, end?: int): Buffer;
	subarray(start?: int, end?: int): Buffer;
	toString(encoding?: BufferEncoding, start?: int, end?: int): string;
	fill(value: u8 | string | Uint8Array | Buffer, start?: int | BufferEncoding, end?: int | BufferEncoding, encoding?: BufferEncoding): this;
	write(string: string, encoding?: BufferEncoding): int;
	write(string: string, offset: int, encoding?: BufferEncoding): int;
	write(string: string, offset: int, length: int, encoding?: BufferEncoding): int;
	copy(target: Uint8Array | Buffer, targetStart?: int, sourceStart?: int, sourceEnd?: int): int;
	equals(other: Uint8Array | Buffer): boolean;
	compare(other: Uint8Array | Buffer): int;
	readUInt8(offset?: int): u8;
	readUint8(offset?: int): u8;
	readInt8(offset?: int): i8;
	readUInt16LE(offset?: int): u16;
	readUInt16BE(offset?: int): u16;
	readUint16LE(offset?: int): u16;
	readUint16BE(offset?: int): u16;
	readInt16LE(offset?: int): i16;
	readInt16BE(offset?: int): i16;
	readUInt32LE(offset?: int): u32;
	readUInt32BE(offset?: int): u32;
	readUint32LE(offset?: int): u32;
	readUint32BE(offset?: int): u32;
	readInt32LE(offset?: int): i32;
	readInt32BE(offset?: int): i32;
	readUInt64LE(offset?: int): u64;
	readUInt64BE(offset?: int): u64;
	readInt64LE(offset?: int): i64;
	readInt64BE(offset?: int): i64;
	readFloatLE(offset?: int): f32;
	readFloatBE(offset?: int): f32;
	readDoubleLE(offset?: int): f64;
	readDoubleBE(offset?: int): f64;
	writeUInt8(value: u8, offset?: int): int;
	writeUint8(value: u8, offset?: int): int;
	writeInt8(value: i8, offset?: int): int;
	writeUInt16LE(value: u16, offset?: int): int;
	writeUInt16BE(value: u16, offset?: int): int;
	writeUint16LE(value: u16, offset?: int): int;
	writeUint16BE(value: u16, offset?: int): int;
	writeInt16LE(value: i16, offset?: int): int;
	writeInt16BE(value: i16, offset?: int): int;
	writeUInt32LE(value: u32, offset?: int): int;
	writeUInt32BE(value: u32, offset?: int): int;
	writeUint32LE(value: u32, offset?: int): int;
	writeUint32BE(value: u32, offset?: int): int;
	writeInt32LE(value: i32, offset?: int): int;
	writeInt32BE(value: i32, offset?: int): int;
	writeUInt64LE(value: u64, offset?: int): int;
	writeUInt64BE(value: u64, offset?: int): int;
	writeInt64LE(value: i64, offset?: int): int;
	writeInt64BE(value: i64, offset?: int): int;
	writeFloatLE(value: f32, offset?: int): int;
	writeFloatBE(value: f32, offset?: int): int;
	writeDoubleLE(value: f64, offset?: int): int;
	writeDoubleBE(value: f64, offset?: int): int;
}
interface BufferConstructor {
	[Symbol.hasInstance]<T>(value: T): value is T & Buffer;
	alloc(size: int, fill?: u8 | string | Uint8Array, encoding?: BufferEncoding): Buffer;
	from(value: string, encoding?: BufferEncoding): Buffer;
	from(value: ArrayLike<u8> | import('@uvm/hardware').SerialBuffer): Buffer;
	from(value: ArrayBufferLike, byteOffset?: int, length?: int): Buffer;
	concat(list: readonly (Uint8Array | Buffer)[], totalLength?: int): Buffer;
	byteLength(value: string | ArrayBufferLike | ArrayBufferView | import('@uvm/hardware').SerialBuffer, encoding?: BufferEncoding): int;
	isBuffer<T>(value: T): value is T & Buffer;
	compare(first: Uint8Array | Buffer, second: Uint8Array | Buffer): int;
}
declare const Buffer: BufferConstructor;

/** Exact 64-bit access without conversion through JavaScript number. */
interface DataView<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> {
	getU64(byteOffset: int, littleEndian?: boolean): u64;
	getI64(byteOffset: int, littleEndian?: boolean): i64;
	setU64(byteOffset: int, value: u64, littleEndian?: boolean): void;
	setI64(byteOffset: int, value: i64, littleEndian?: boolean): void;
}
type UvmBuffer = Buffer;
type UvmBufferEncoding = BufferEncoding;
declare module '@uvm/buffer' {
	export const Buffer: BufferConstructor;
	export type Buffer = UvmBuffer;
	export type BufferEncoding = UvmBufferEncoding;
}
