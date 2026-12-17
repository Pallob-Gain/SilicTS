// SilicTS global native numeric types. Project license not yet selected.
// Each primitive has its own optional brand for the TypeScript editor.
declare const __silictsNumericKind_u8: unique symbol;
type u8 = number & { readonly [__silictsNumericKind_u8]?: 'u8' };
declare const __silictsNumericKind_u16: unique symbol;
type u16 = number & { readonly [__silictsNumericKind_u16]?: 'u16' };
declare const __silictsNumericKind_u32: unique symbol;
type u32 = number & { readonly [__silictsNumericKind_u32]?: 'u32' };
declare const __silictsNumericKind_u64: unique symbol;
type u64 = number & { readonly [__silictsNumericKind_u64]?: 'u64' };
declare const __silictsNumericKind_i8: unique symbol;
type i8 = number & { readonly [__silictsNumericKind_i8]?: 'i8' };
declare const __silictsNumericKind_i16: unique symbol;
type i16 = number & { readonly [__silictsNumericKind_i16]?: 'i16' };
declare const __silictsNumericKind_i32: unique symbol;
type i32 = number & { readonly [__silictsNumericKind_i32]?: 'i32' };
declare const __silictsNumericKind_i64: unique symbol;
type i64 = number & { readonly [__silictsNumericKind_i64]?: 'i64' };
declare const __silictsNumericKind_f32: unique symbol;
type f32 = number & { readonly [__silictsNumericKind_f32]?: 'f32' };
declare const __silictsNumericKind_f64: unique symbol;
type f64 = number & { readonly [__silictsNumericKind_f64]?: 'f64' };
declare const __silictsNumericKind_usize: unique symbol;
type usize = number & { readonly [__silictsNumericKind_usize]?: 'usize' };
declare const __silictsNumericKind_isize: unique symbol;
type isize = number & { readonly [__silictsNumericKind_isize]?: 'isize' };
type int = i32;
type uint = u32;

/** Checked conversion to an exact integer. */
declare function u8(value: NativeNumeric | bigint | string): u8;
declare namespace u8 {
	const MAX: u8;
	const MIN: u8;
	function trunc(value: NativeNumeric | bigint): u8;
	function wrap(value: NativeNumeric | bigint): u8;
	function saturate(value: NativeNumeric | bigint): u8;
	function tryFrom(value: NativeNumeric | bigint): u8 | undefined;
	function parse(text: string, radix?: int): u8 | undefined;
}

/** Checked conversion to an exact integer. */
declare function u16(value: NativeNumeric | bigint | string): u16;
declare namespace u16 {
	const MAX: u16;
	const MIN: u16;
	function trunc(value: NativeNumeric | bigint): u16;
	function wrap(value: NativeNumeric | bigint): u16;
	function saturate(value: NativeNumeric | bigint): u16;
	function tryFrom(value: NativeNumeric | bigint): u16 | undefined;
	function parse(text: string, radix?: int): u16 | undefined;
}

/** Checked conversion to an exact integer. */
declare function u32(value: NativeNumeric | bigint | string): u32;
declare namespace u32 {
	const MAX: u32;
	const MIN: u32;
	function trunc(value: NativeNumeric | bigint): u32;
	function wrap(value: NativeNumeric | bigint): u32;
	function saturate(value: NativeNumeric | bigint): u32;
	function tryFrom(value: NativeNumeric | bigint): u32 | undefined;
	function parse(text: string, radix?: int): u32 | undefined;
}

/** Checked conversion to an exact integer. */
declare function u64(value: NativeNumeric | bigint | string): u64;
declare namespace u64 {
	const MAX: u64;
	const MIN: u64;
	function trunc(value: NativeNumeric | bigint): u64;
	function wrap(value: NativeNumeric | bigint): u64;
	function saturate(value: NativeNumeric | bigint): u64;
	function tryFrom(value: NativeNumeric | bigint): u64 | undefined;
	function parse(text: string, radix?: int): u64 | undefined;
}

/** Checked conversion to an exact integer. */
declare function i8(value: NativeNumeric | bigint | string): i8;
declare namespace i8 {
	const MAX: i8;
	const MIN: i8;
	function trunc(value: NativeNumeric | bigint): i8;
	function wrap(value: NativeNumeric | bigint): i8;
	function saturate(value: NativeNumeric | bigint): i8;
	function tryFrom(value: NativeNumeric | bigint): i8 | undefined;
	function parse(text: string, radix?: int): i8 | undefined;
}

/** Checked conversion to an exact integer. */
declare function i16(value: NativeNumeric | bigint | string): i16;
declare namespace i16 {
	const MAX: i16;
	const MIN: i16;
	function trunc(value: NativeNumeric | bigint): i16;
	function wrap(value: NativeNumeric | bigint): i16;
	function saturate(value: NativeNumeric | bigint): i16;
	function tryFrom(value: NativeNumeric | bigint): i16 | undefined;
	function parse(text: string, radix?: int): i16 | undefined;
}

/** Checked conversion to an exact integer. */
declare function i32(value: NativeNumeric | bigint | string): i32;
declare namespace i32 {
	const MAX: i32;
	const MIN: i32;
	function trunc(value: NativeNumeric | bigint): i32;
	function wrap(value: NativeNumeric | bigint): i32;
	function saturate(value: NativeNumeric | bigint): i32;
	function tryFrom(value: NativeNumeric | bigint): i32 | undefined;
	function parse(text: string, radix?: int): i32 | undefined;
}

/** Checked conversion to an exact integer. */
declare function i64(value: NativeNumeric | bigint | string): i64;
declare namespace i64 {
	const MAX: i64;
	const MIN: i64;
	function trunc(value: NativeNumeric | bigint): i64;
	function wrap(value: NativeNumeric | bigint): i64;
	function saturate(value: NativeNumeric | bigint): i64;
	function tryFrom(value: NativeNumeric | bigint): i64 | undefined;
	function parse(text: string, radix?: int): i64 | undefined;
}

/** Round once to the destination precision. */
declare function f32(value: NativeNumeric | bigint | string): f32;
declare namespace f32 {
	const MAX: f32;
	const MIN_POSITIVE: f32;
	const EPSILON: f32;
	function parse(text: string): f32 | undefined;
}

/** Round once to the destination precision. */
declare function f64(value: NativeNumeric | bigint | string): f64;
declare namespace f64 {
	const MAX: f64;
	const MIN_POSITIVE: f64;
	const EPSILON: f64;
	function parse(text: string): f64 | undefined;
}

/** Checked conversion to an exact integer. */
declare function usize(value: NativeNumeric | bigint | string): usize;
declare namespace usize {
	const MAX: usize;
	const MIN: usize;
	function trunc(value: NativeNumeric | bigint): usize;
	function wrap(value: NativeNumeric | bigint): usize;
	function saturate(value: NativeNumeric | bigint): usize;
	function tryFrom(value: NativeNumeric | bigint): usize | undefined;
	function parse(text: string, radix?: int): usize | undefined;
}

/** Checked conversion to an exact integer. */
declare function isize(value: NativeNumeric | bigint | string): isize;
declare namespace isize {
	const MAX: isize;
	const MIN: isize;
	function trunc(value: NativeNumeric | bigint): isize;
	function wrap(value: NativeNumeric | bigint): isize;
	function saturate(value: NativeNumeric | bigint): isize;
	function tryFrom(value: NativeNumeric | bigint): isize | undefined;
	function parse(text: string, radix?: int): isize | undefined;
}

/** Checked conversion to an exact integer. */
declare function int(value: NativeNumeric | bigint | string): int;
declare namespace int {
	const MAX: int;
	const MIN: int;
	function trunc(value: NativeNumeric | bigint): int;
	function wrap(value: NativeNumeric | bigint): int;
	function saturate(value: NativeNumeric | bigint): int;
	function tryFrom(value: NativeNumeric | bigint): int | undefined;
	function parse(text: string, radix?: int): int | undefined;
}

/** Checked conversion to an exact integer. */
declare function uint(value: NativeNumeric | bigint | string): uint;
declare namespace uint {
	const MAX: uint;
	const MIN: uint;
	function trunc(value: NativeNumeric | bigint): uint;
	function wrap(value: NativeNumeric | bigint): uint;
	function saturate(value: NativeNumeric | bigint): uint;
	function tryFrom(value: NativeNumeric | bigint): uint | undefined;
	function parse(text: string, radix?: int): uint | undefined;
}

/** The concrete native element kinds supported by PackedArray. */
type NativeNumeric = u8 | i8 | u16 | i16 | u32 | i32 | u64 | i64 | f32 | f64 | usize | isize;

/**
 * Contiguous native-width numeric storage. The concrete type argument is reified
 * by the compiler. Integer stores are checked; arithmetic retains its wrapping
 * primitive semantics. Multi-byte elements use the package target's byte order.
 */
interface PackedArray<T extends NativeNumeric> extends ArrayBufferView<ArrayBuffer> {
	readonly length: int;
	readonly BYTES_PER_ELEMENT: int;
	[index: int]: T;
	at(index: int): T | undefined;
	includes(value: T, fromIndex?: int): boolean;
	indexOf(value: T, fromIndex?: int): int;
	lastIndexOf(value: T, fromIndex?: int): int;
	/** Preserves the native element width; stores use the usual checked conversion. */
	map(callback: (this: void, value: T, index: int, array: PackedArray<T>) => T): PackedArray<T>;
	map<This>(callback: (this: This, value: T, index: int, array: PackedArray<T>) => T, thisArg: This): PackedArray<T>;
	filter(callback: (this: void, value: T, index: int, array: PackedArray<T>) => boolean): PackedArray<T>;
	filter<This>(callback: (this: This, value: T, index: int, array: PackedArray<T>) => boolean, thisArg: This): PackedArray<T>;
	reduce(callback: (previous: T, current: T, index: int, array: PackedArray<T>) => T): T;
	reduce<U>(callback: (previous: U, current: T, index: int, array: PackedArray<T>) => U, initialValue: U): U;
	/** Copies elements into independent storage. */
	slice(start?: int, end?: int): PackedArray<T>;
	/** Creates a view sharing this array's backing storage. */
	subarray(start?: int, end?: int): PackedArray<T>;
	fill(value: T, start?: int, end?: int): this;
	set(source: ArrayLike<T>, offset?: int): void;
	copyWithin(target: int, start: int, end?: int): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<int>;
	values(): ArrayIterator<T>;
	entries(): ArrayIterator<[int, T]>;
	[Symbol.iterator](): ArrayIterator<T>;
}
interface PackedArrayConstructor {
	new<T extends NativeNumeric>(length?: int): PackedArray<T>;
	new<T extends NativeNumeric>(source: ArrayLike<T>): PackedArray<T>;
	new<T extends NativeNumeric>(buffer: ArrayBuffer, byteOffset?: int, length?: int): PackedArray<T>;
}
declare const PackedArray: PackedArrayConstructor;
