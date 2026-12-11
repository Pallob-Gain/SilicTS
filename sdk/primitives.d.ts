// SilicTS global native numeric types. Project license not yet selected.
// Optional brands retain editor type identity while accepting numeric literals.
// The SilicTS compiler enforces representation, conversions and arithmetic.
declare const __silictsNumericKind: unique symbol;

/** Unsigned 8-bit integer. Arithmetic wraps modulo 2^8. */
type u8 = number & { readonly [__silictsNumericKind]?: 'u8' };
/** Unsigned 16-bit integer. Arithmetic wraps modulo 2^16. */
type u16 = number & { readonly [__silictsNumericKind]?: 'u16' };
/** Unsigned 32-bit integer. Arithmetic wraps modulo 2^32. */
type u32 = number & { readonly [__silictsNumericKind]?: 'u32' };
/** Exact unsigned 64-bit integer. Arithmetic wraps modulo 2^64. */
type u64 = number & { readonly [__silictsNumericKind]?: 'u64' };
/** Signed two's-complement 8-bit integer, with defined wrapping arithmetic. */
type i8 = number & { readonly [__silictsNumericKind]?: 'i8' };
/** Signed two's-complement 16-bit integer, with defined wrapping arithmetic. */
type i16 = number & { readonly [__silictsNumericKind]?: 'i16' };
/** Signed two's-complement 32-bit integer, with defined wrapping arithmetic. */
type i32 = number & { readonly [__silictsNumericKind]?: 'i32' };
/** Exact signed two's-complement 64-bit integer, with defined wrapping arithmetic. */
type i64 = number & { readonly [__silictsNumericKind]?: 'i64' };
/** IEEE 754 single precision; every arithmetic operation rounds to binary32. */
type f32 = number & { readonly [__silictsNumericKind]?: 'f32' };
/** IEEE 754 double precision, explicitly retained as a native numeric type. */
type f64 = number & { readonly [__silictsNumericKind]?: 'f64' };
/** Unsigned target-width integer: 32 bits for ESP32-S3, 64 bits for desktop. */
type usize = number & { readonly [__silictsNumericKind]?: 'usize' };
/** Signed target-width integer: 32 bits for ESP32-S3, 64 bits for desktop. */
type isize = number & { readonly [__silictsNumericKind]?: 'isize' };

/** Checked conversion: the input must be integral and within the target range. */
declare function u8(value: number | string): u8;
/** Checked conversion: the input must be integral and within the target range. */
declare function u16(value: number | string): u16;
/** Checked conversion: the input must be integral and within the target range. */
declare function u32(value: number | string): u32;
/** Checked conversion. Use a decimal string to preserve constants above 2^53. */
declare function u64(value: number | string): u64;
/** Checked conversion: the input must be integral and within the target range. */
declare function i8(value: number | string): i8;
/** Checked conversion: the input must be integral and within the target range. */
declare function i16(value: number | string): i16;
/** Checked conversion: the input must be integral and within the target range. */
declare function i32(value: number | string): i32;
/** Checked conversion. Use a decimal string for exact large signed constants. */
declare function i64(value: number | string): i64;
/** Explicit conversion to binary32, rounding according to IEEE 754. */
declare function f32(value: number | string): f32;
/** Explicit conversion to binary64, rounding large integer values if necessary. */
declare function f64(value: number | string): f64;
/** Checked conversion to the unsigned width of the compiled target. */
declare function usize(value: number | string): usize;
/** Checked conversion to the signed width of the compiled target. */
declare function isize(value: number | string): isize;

/** The concrete native element kinds supported by PackedArray. */
type NativeNumeric = u8 | i8 | u16 | i16 | u32 | i32 | u64 | i64 | f32 | f64 | usize | isize;

/**
 * Contiguous native-width numeric storage. The concrete type argument is reified
 * by the compiler. Integer stores are checked; arithmetic retains its wrapping
 * primitive semantics. Multi-byte elements use the package target's byte order.
 */
interface PackedArray<T extends NativeNumeric> extends ArrayBufferView<ArrayBuffer> {
	readonly length: number;
	readonly BYTES_PER_ELEMENT: number;
	[index: number]: T;
	at(index: number): T | undefined;
	/** Preserves the native element width; stores use the usual checked conversion. */
	map(callback: (this: void, value: T, index: number, array: PackedArray<T>) => T): PackedArray<T>;
	map<This>(callback: (this: This, value: T, index: number, array: PackedArray<T>) => T, thisArg: This): PackedArray<T>;
	filter(callback: (this: void, value: T, index: number, array: PackedArray<T>) => boolean): PackedArray<T>;
	filter<This>(callback: (this: This, value: T, index: number, array: PackedArray<T>) => boolean, thisArg: This): PackedArray<T>;
	reduce(callback: (previous: T, current: T, index: number, array: PackedArray<T>) => T): T;
	reduce<U>(callback: (previous: U, current: T, index: number, array: PackedArray<T>) => U, initialValue: U): U;
	/** Copies elements into independent storage. */
	slice(start?: number, end?: number): PackedArray<T>;
	/** Creates a view sharing this array's backing storage. */
	subarray(start?: number, end?: number): PackedArray<T>;
	fill(value: T, start?: number, end?: number): this;
	set(source: ArrayLike<T>, offset?: number): void;
	copyWithin(target: number, start: number, end?: number): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<number>;
	values(): ArrayIterator<T>;
	entries(): ArrayIterator<[number, T]>;
	[Symbol.iterator](): ArrayIterator<T>;
}
interface PackedArrayConstructor {
	new<T extends NativeNumeric>(length?: number): PackedArray<T>;
	new<T extends NativeNumeric>(source: ArrayLike<T>): PackedArray<T>;
	new<T extends NativeNumeric>(buffer: ArrayBuffer, byteOffset?: number, length?: number): PackedArray<T>;
}
declare const PackedArray: PackedArrayConstructor;
