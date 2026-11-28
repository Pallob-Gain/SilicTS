// uVM binary memory APIs. Project license not yet selected.
type BufferEncoding = 'utf8' | 'utf-8' | 'hex' | 'base64' | 'latin1' | 'binary' | 'ascii' | 'utf16le' | 'utf-16le' | 'ucs2' | 'ucs-2';

/** A mutable byte view; slice/subarray share memory, while Buffer.from(view) copies. */
interface Buffer extends Uint8Array<ArrayBuffer> {
	slice(start?: number, end?: number): Buffer;
	subarray(start?: number, end?: number): Buffer;
	toString(encoding?: BufferEncoding, start?: number, end?: number): string;
	fill(value: number | string | Uint8Array, start?: number | BufferEncoding, end?: number | BufferEncoding, encoding?: BufferEncoding): this;
	write(string: string, encoding?: BufferEncoding): number;
	write(string: string, offset: number, encoding?: BufferEncoding): number;
	write(string: string, offset: number, length: number, encoding?: BufferEncoding): number;
	copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
	equals(other: Uint8Array): boolean;
	compare(other: Uint8Array): number;
	readUInt8(offset?: number): number;
	readUint8(offset?: number): number;
	readInt8(offset?: number): number;
	readUInt16LE(offset?: number): number;
	readUInt16BE(offset?: number): number;
	readUint16LE(offset?: number): number;
	readUint16BE(offset?: number): number;
	readInt16LE(offset?: number): number;
	readInt16BE(offset?: number): number;
	readUInt32LE(offset?: number): number;
	readUInt32BE(offset?: number): number;
	readUint32LE(offset?: number): number;
	readUint32BE(offset?: number): number;
	readInt32LE(offset?: number): number;
	readInt32BE(offset?: number): number;
	readFloatLE(offset?: number): number;
	readFloatBE(offset?: number): number;
	readDoubleLE(offset?: number): number;
	readDoubleBE(offset?: number): number;
	writeUInt8(value: number, offset?: number): number;
	writeUint8(value: number, offset?: number): number;
	writeInt8(value: number, offset?: number): number;
	writeUInt16LE(value: number, offset?: number): number;
	writeUInt16BE(value: number, offset?: number): number;
	writeUint16LE(value: number, offset?: number): number;
	writeUint16BE(value: number, offset?: number): number;
	writeInt16LE(value: number, offset?: number): number;
	writeInt16BE(value: number, offset?: number): number;
	writeUInt32LE(value: number, offset?: number): number;
	writeUInt32BE(value: number, offset?: number): number;
	writeUint32LE(value: number, offset?: number): number;
	writeUint32BE(value: number, offset?: number): number;
	writeInt32LE(value: number, offset?: number): number;
	writeInt32BE(value: number, offset?: number): number;
	writeFloatLE(value: number, offset?: number): number;
	writeFloatBE(value: number, offset?: number): number;
	writeDoubleLE(value: number, offset?: number): number;
	writeDoubleBE(value: number, offset?: number): number;
}
interface BufferConstructor {
	[Symbol.hasInstance](value: unknown): boolean;
	alloc(size: number, fill?: number | string | Uint8Array, encoding?: BufferEncoding): Buffer;
	from(value: string, encoding?: BufferEncoding): Buffer;
	from(value: ArrayBufferLike, byteOffset?: number, length?: number): Buffer;
	from(value: ArrayLike<number> | import('@uvm/hardware').SerialBuffer): Buffer;
	concat(list: readonly Uint8Array[], totalLength?: number): Buffer;
	byteLength(value: string | ArrayBufferLike | ArrayBufferView | import('@uvm/hardware').SerialBuffer, encoding?: BufferEncoding): number;
	isBuffer(value: unknown): value is Buffer;
	compare(first: Uint8Array, second: Uint8Array): number;
}
declare const Buffer: BufferConstructor;
type UvmBuffer = Buffer;
type UvmBufferEncoding = BufferEncoding;
declare module '@uvm/buffer' {
	export const Buffer: BufferConstructor;
	export type Buffer = UvmBuffer;
	export type BufferEncoding = UvmBufferEncoding;
}
