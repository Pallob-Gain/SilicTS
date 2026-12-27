// SilicTS supported standard-library declarations. Project license not selected.
// S1a groundwork: activate with noLib and the compiler's trusted-library checks.
// These declarations do not establish numeric-kind invariance or flow proofs.
// Host timers/console and SilicTS Buffer/PackedArray/native kinds remain SDK-owned.

type PropertyKey = string | NativeNumeric | symbol;
type IntersectionOf<T> = (T extends T ? (value: T) => void : never) extends (value: infer I) => void ? I : never;
type Partial<T> = { [P in keyof T]?: T[P] };
type Required<T> = { [P in keyof T]-?: T[P] };
type Readonly<T> = { readonly [P in keyof T]: T[P] };
type Pick<T, K extends keyof T> = { [P in K]: T[P] };
type Record<K extends PropertyKey, T> = { [P in K]: T };
type Exclude<T, U> = T extends U ? never : T;
type Extract<T, U> = T extends U ? T : never;
type Omit<T, K extends PropertyKey> = Pick<T, Exclude<keyof T, K>>;
type NonNullable<T> = T & {};
type Parameters<T> = T extends (...args: infer P) => infer R ? P : never;
type ConstructorParameters<T> = T extends abstract new (...args: infer P) => infer R ? P : never;
type ReturnType<T> = T extends (...args: infer P) => infer R ? R : never;
type InstanceType<T> = T extends abstract new (...args: infer P) => infer R ? R : never;
type ThisParameterType<T> = T extends (this: infer U, ...args: infer A) => infer R ? U : never;
type OmitThisParameter<T> = T extends (...args: infer A) => infer R ? (...args: A) => R : T;
/** Only genuine Promise values are supported; custom thenables are rejected by S1a. */
type Awaited<T> = T extends Promise<infer U> ? U extends object | string | number | boolean | bigint | null | undefined | void ? Awaited<U> : never : T;
interface ThisType<T> {}
/** Use a typed rest parameter to access arguments. */
interface IArguments { readonly length: int }

interface Object {
	toString(): string;
	valueOf(): Object;
	hasOwnProperty(key: PropertyKey): boolean;
	isPrototypeOf(value: object): boolean;
	propertyIsEnumerable(key: PropertyKey): boolean;
}
interface Function {
	readonly length: int;
	readonly name: string;
	call<T, A extends readonly A[int][], R>(this: (this: T, ...args: A) => R, thisArg: T, ...args: A): R;
	apply<T, R>(this: (this: T) => R, thisArg: T): R;
	apply<T, A extends readonly A[int][], R>(this: (this: T, ...args: A) => R, thisArg: T, args: A): R;
}
interface CallableFunction extends Function {}
interface NewableFunction extends Function {}

interface ObjectConstructor {
	keys(value: object): string[];
	hasOwn(value: object, key: PropertyKey): boolean;
	getPrototypeOf(value: object): object | null;
	/** S1a permits only a null prototype. */
	create<T>(prototype: null): Record<string, T | undefined>;
	assign<T extends object, U extends object>(target: T, source: U): T & U;
	assign<T extends object, U extends object, V extends object>(target: T, source: U, source2: V): T & U & V;
	assign<T extends object, S extends readonly object[]>(target: T, ...sources: S): T & IntersectionOf<S[int]>;
}
declare const Object: ObjectConstructor;

interface ArrayLike<T> { readonly length: int; readonly [index: int]: T }
interface ReadonlyArray<T> {
	readonly length: int;
	readonly [index: int]: T;
	/** Option form; ordinary indexed access is checked by the typed compiler. */
	at(index: int): T | undefined;
	lastIndexOf(value: T, fromIndex?: int): int;
	slice(start?: int, end?: int): T[];
	concat(...items: (T | readonly T[])[]): T[];
	indexOf(value: T, fromIndex?: int): int;
	includes(value: T, fromIndex?: int): boolean;
	join(separator?: string): string;
	map<U>(callback: (this: void, value: T, index: int, array: readonly T[]) => U): U[];
	map<U, This>(callback: (this: This, value: T, index: int, array: readonly T[]) => U, thisArg: This): U[];
	filter<S extends T>(callback: (this: void, value: T, index: int, array: readonly T[]) => value is S): S[];
	filter<S extends T, This>(callback: (this: This, value: T, index: int, array: readonly T[]) => value is S, thisArg: This): S[];
	filter(callback: (this: void, value: T, index: int, array: readonly T[]) => boolean): T[];
	filter<This>(callback: (this: This, value: T, index: int, array: readonly T[]) => boolean, thisArg: This): T[];
	forEach(callback: (this: void, value: T, index: int, array: readonly T[]) => void): void;
	forEach<This>(callback: (this: This, value: T, index: int, array: readonly T[]) => void, thisArg: This): void;
	some(callback: (this: void, value: T, index: int, array: readonly T[]) => boolean): boolean;
	some<This>(callback: (this: This, value: T, index: int, array: readonly T[]) => boolean, thisArg: This): boolean;
	every(callback: (this: void, value: T, index: int, array: readonly T[]) => boolean): boolean;
	every<This>(callback: (this: This, value: T, index: int, array: readonly T[]) => boolean, thisArg: This): boolean;
	find<S extends T>(callback: (this: void, value: T, index: int, array: readonly T[]) => value is S): S | undefined;
	find<S extends T, This>(callback: (this: This, value: T, index: int, array: readonly T[]) => value is S, thisArg: This): S | undefined;
	find(callback: (this: void, value: T, index: int, array: readonly T[]) => boolean): T | undefined;
	find<This>(callback: (this: This, value: T, index: int, array: readonly T[]) => boolean, thisArg: This): T | undefined;
	findIndex(callback: (this: void, value: T, index: int, array: readonly T[]) => boolean): int;
	findIndex<This>(callback: (this: This, value: T, index: int, array: readonly T[]) => boolean, thisArg: This): int;
	reduce(callback: (previous: T, current: T, index: int, array: readonly T[]) => T): T;
	reduce<U>(callback: (previous: U, current: T, index: int, array: readonly T[]) => U, initialValue: U): U;
	keys(): ArrayIterator<int>;
	values(): ArrayIterator<T>;
	entries(): ArrayIterator<[int, T]>;
	[Symbol.iterator](): ArrayIterator<T>;
}
interface Array<T> {
	length: int;
	[index: int]: T;
	at(index: int): T | undefined;
	lastIndexOf(value: T, fromIndex?: int): int;
	push(...items: T[]): int;
	unshift(...items: T[]): int;
	pop(): T | undefined;
	shift(): T | undefined;
	slice(start?: int, end?: int): T[];
	splice(start?: int, deleteCount?: int, ...items: T[]): T[];
	concat(...items: (T | readonly T[])[]): T[];
	indexOf(value: T, fromIndex?: int): int;
	includes(value: T, fromIndex?: int): boolean;
	join(separator?: string): string;
	reverse(): T[];
	fill(value: T, start?: int, end?: int): this;
	map<U>(callback: (this: void, value: T, index: int, array: T[]) => U): U[];
	map<U, This>(callback: (this: This, value: T, index: int, array: T[]) => U, thisArg: This): U[];
	filter<S extends T>(callback: (this: void, value: T, index: int, array: T[]) => value is S): S[];
	filter<S extends T, This>(callback: (this: This, value: T, index: int, array: T[]) => value is S, thisArg: This): S[];
	filter(callback: (this: void, value: T, index: int, array: T[]) => boolean): T[];
	filter<This>(callback: (this: This, value: T, index: int, array: T[]) => boolean, thisArg: This): T[];
	forEach(callback: (this: void, value: T, index: int, array: T[]) => void): void;
	forEach<This>(callback: (this: This, value: T, index: int, array: T[]) => void, thisArg: This): void;
	some(callback: (this: void, value: T, index: int, array: T[]) => boolean): boolean;
	some<This>(callback: (this: This, value: T, index: int, array: T[]) => boolean, thisArg: This): boolean;
	every(callback: (this: void, value: T, index: int, array: T[]) => boolean): boolean;
	every<This>(callback: (this: This, value: T, index: int, array: T[]) => boolean, thisArg: This): boolean;
	find<S extends T>(callback: (this: void, value: T, index: int, array: T[]) => value is S): S | undefined;
	find<S extends T, This>(callback: (this: This, value: T, index: int, array: T[]) => value is S, thisArg: This): S | undefined;
	find(callback: (this: void, value: T, index: int, array: T[]) => boolean): T | undefined;
	find<This>(callback: (this: This, value: T, index: int, array: T[]) => boolean, thisArg: This): T | undefined;
	findIndex(callback: (this: void, value: T, index: int, array: T[]) => boolean): int;
	findIndex<This>(callback: (this: This, value: T, index: int, array: T[]) => boolean, thisArg: This): int;
	reduce(callback: (previous: T, current: T, index: int, array: T[]) => T): T;
	reduce<U>(callback: (previous: U, current: T, index: int, array: T[]) => U, initialValue: U): U;
	keys(): ArrayIterator<int>;
	values(): ArrayIterator<T>;
	entries(): ArrayIterator<[int, T]>;
	[Symbol.iterator](): ArrayIterator<T>;
}
interface ArrayConstructor {
	/** The soundness pass rejects length-only allocations that create holes. */
	new<T>(length?: int): T[];
	new<T>(...items: T[]): T[];
	/** A runtime array-kind check does not prove a mutable element type. */
	isArray<T>(value: T): value is (T extends readonly (infer E)[] ? T : never);
}
declare const Array: ArrayConstructor;

interface Symbol { toString(): string; valueOf(): symbol }
interface SymbolConstructor {
	readonly iterator: unique symbol;
	readonly asyncIterator: unique symbol;
	readonly hasInstance: unique symbol;
	readonly toPrimitive: unique symbol;
	readonly toStringTag: unique symbol;
}
declare const Symbol: SymbolConstructor;
interface IteratorYieldResult<TYield> { readonly done?: false; readonly value: TYield }
interface IteratorReturnResult<TReturn> { readonly done: true; readonly value: TReturn }
type IteratorResult<T, TReturn = undefined> = IteratorYieldResult<T> | IteratorReturnResult<TReturn>;
/** Consumers such as for-of observe yielded values, not the terminal payload. */
interface IteratorCompleteResult { readonly done: true }
/** Type-only marker: a consuming Iterable does not expose a terminal payload. */
declare const __silictsIteratorCompletionUnobserved: unique symbol;
interface IteratorCompletionUnobserved { readonly [__silictsIteratorCompletionUnobserved]: true }
type IterationResult<T> = IteratorYieldResult<T> | IteratorCompleteResult;
/** A consumer cannot resume a cursor that requires an input or inspect its completion. */
interface IterableCursor<T, TNext = undefined> { next(...args: IteratorArguments<TNext>): IterationResult<T> }
interface AsyncIterableCursor<T, TNext = undefined> { next(...args: IteratorArguments<TNext>): Promise<IterationResult<T>> }
/** Omitting an argument is valid only when undefined is a declared alternative. */
type IteratorArguments<TNext> = undefined extends TNext ? [] | [TNext] : [TNext];
interface Iterator<T, TReturn = undefined, TNext = undefined> {
	next(...args: IteratorArguments<TNext>): IteratorResult<T, TReturn>;
	return?(...args: IteratorArguments<TReturn>): IteratorResult<T, TReturn>;
	throw?(error: Error): IteratorResult<T, TReturn>;
}
interface Iterable<T, TReturn = IteratorCompletionUnobserved, TNext = undefined> {
	[Symbol.iterator](): [TReturn] extends [IteratorCompletionUnobserved] ? IterableCursor<T, TNext> : Iterator<T, TReturn, TNext>;
}
interface IterableIterator<T, TReturn = undefined, TNext = undefined> extends Iterator<T, TReturn, TNext> {
	[Symbol.iterator](): IterableIterator<T, TReturn, TNext>;
}
interface IteratorObject<T, TReturn = undefined, TNext = undefined> extends Iterator<T, TReturn, TNext> {
	[Symbol.iterator](): IteratorObject<T, TReturn, TNext>;
}
interface ArrayIterator<T> extends IteratorObject<T, undefined, undefined> {}
interface MapIterator<T> extends IteratorObject<T, undefined, undefined> {}
interface SetIterator<T> extends IteratorObject<T, undefined, undefined> {}
interface StringIterator<T> extends IteratorObject<T, undefined, undefined> {}
interface Generator<T, TReturn = undefined, TNext = undefined> {
	/** A completed generator returns undefined on subsequent next calls. */
	next(...args: IteratorArguments<TNext>): IteratorResult<T, TReturn | undefined>;
	return(value: TReturn): IteratorResult<T, TReturn>;
	/** IteratorClose and explicit return(undefined) can create an absent completion. */
	return(value?: TReturn): IteratorResult<T, TReturn | undefined>;
	throw(error: Error): IteratorResult<T, TReturn | undefined>;
	[Symbol.iterator](): Generator<T, TReturn, TNext>;
}
interface AsyncIterator<T, TReturn = undefined, TNext = undefined> {
	next(...args: IteratorArguments<TNext>): Promise<IteratorResult<T, TReturn>>;
	return?(...args: IteratorArguments<TReturn | Promise<TReturn>>): Promise<IteratorResult<T, TReturn>>;
	throw?(error: Error): Promise<IteratorResult<T, TReturn>>;
}
interface AsyncIterable<T, TReturn = IteratorCompletionUnobserved, TNext = undefined> {
	[Symbol.asyncIterator](): [TReturn] extends [IteratorCompletionUnobserved] ? AsyncIterableCursor<T, TNext> : AsyncIterator<T, TReturn, TNext>;
}
interface AsyncIterableIterator<T, TReturn = undefined, TNext = undefined> extends AsyncIterator<T, TReturn, TNext> {
	[Symbol.asyncIterator](): AsyncIterableIterator<T, TReturn, TNext>;
}
interface AsyncGenerator<T, TReturn = undefined, TNext = undefined> {
	next(...args: IteratorArguments<TNext>): Promise<IteratorResult<T, TReturn | undefined>>;
	/** A rejected input Promise may resume a pending absent completion through finally. */
	return(value?: TReturn | Promise<TReturn>): Promise<IteratorResult<T, TReturn | undefined>>;
	throw(error: Error): Promise<IteratorResult<T, TReturn | undefined>>;
	[Symbol.asyncIterator](): AsyncGenerator<T, TReturn, TNext>;
}

interface Promise<T> {
	then<TResult1 = T, TResult2 = never>(onfulfilled?: ((value: T) => TResult1 | Promise<TResult1>) | null,
		onrejected?: ((reason: Error) => TResult2 | Promise<TResult2>) | null): Promise<TResult1 | TResult2>;
	catch<TResult = never>(onrejected?: ((reason: Error) => TResult | Promise<TResult>) | null): Promise<T | TResult>;
	finally(onfinally?: (() => void) | null): Promise<T>;
}
/** TypeScript async checking requires an interface; only genuine Promises are supported at execution boundaries. */
interface PromiseLike<T> extends Promise<T> {}
interface PromiseFulfilledResult<T> { status: 'fulfilled'; value: T }
interface PromiseRejectedResult { status: 'rejected'; reason: Error }
type PromiseSettledResult<T> = PromiseFulfilledResult<T> | PromiseRejectedResult;
/** A genuine resolver accepts no value only when its payload includes undefined. */
interface PromiseResolver<T> {
	(value: T | Promise<T>): void;
	(...args: undefined extends T ? [] : [value: T | Promise<T>]): void;
}
interface PromiseConstructor {
	new<T>(executor: (resolve: PromiseResolver<T>, reject: (reason: Error) => void) => void): Promise<T>;
	resolve(): Promise<undefined>;
	resolve<T>(value: T | Promise<T>): Promise<Awaited<T>>;
	reject<T = never>(reason: Error): Promise<T>;
	all<T extends readonly T[int][] | []>(values: T): Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }>;
	race<T extends readonly T[int][]>(values: T): Promise<Awaited<T[int]>>;
	allSettled<T extends readonly T[int][] | []>(values: T): Promise<{ -readonly [P in keyof T]: PromiseSettledResult<Awaited<T[P]>> }>;
	any<T extends readonly T[int][]>(values: T): Promise<Awaited<T[int]>>;
}
declare const Promise: PromiseConstructor;

interface ReadonlyMap<K, V> {
	readonly size: int;
	get(key: K): V | undefined;
	has(key: K): boolean;
	forEach(callback: (this: void, value: V, key: K, map: ReadonlyMap<K, V>) => void): void;
	forEach<This>(callback: (this: This, value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg: This): void;
	keys(): MapIterator<K>;
	values(): MapIterator<V>;
	entries(): MapIterator<[K, V]>;
	[Symbol.iterator](): MapIterator<[K, V]>;
}
interface Map<K, V> extends ReadonlyMap<K, V> {
	set(key: K, value: V): this;
	delete(key: K): boolean;
	clear(): void;
	forEach(callback: (this: void, value: V, key: K, map: Map<K, V>) => void): void;
	forEach<This>(callback: (this: This, value: V, key: K, map: Map<K, V>) => void, thisArg: This): void;
}
interface MapConstructor { new<K, V>(entries?: Iterable<readonly [K, V]> | null): Map<K, V> }
declare const Map: MapConstructor;
interface ReadonlySet<T> {
	readonly size: int;
	has(value: T): boolean;
	forEach(callback: (this: void, value: T, value2: T, set: ReadonlySet<T>) => void): void;
	forEach<This>(callback: (this: This, value: T, value2: T, set: ReadonlySet<T>) => void, thisArg: This): void;
	keys(): SetIterator<T>;
	values(): SetIterator<T>;
	entries(): SetIterator<[T, T]>;
	[Symbol.iterator](): SetIterator<T>;
}
interface Set<T> extends ReadonlySet<T> {
	add(value: T): this;
	delete(value: T): boolean;
	clear(): void;
	forEach(callback: (this: void, value: T, value2: T, set: Set<T>) => void): void;
	forEach<This>(callback: (this: This, value: T, value2: T, set: Set<T>) => void, thisArg: This): void;
}
interface SetConstructor { new<T>(values?: Iterable<T> | null): Set<T> }
declare const Set: SetConstructor;

interface String {
	readonly length: int;
	readonly [index: int]: string;
	at(index: int): string | undefined;
	charAt(index?: int): string;
	charCodeAt(index?: int): u16;
	slice(start?: int, end?: int): string;
	substring(start?: int, end?: int): string;
	indexOf(search: string, position?: int): int;
	includes(search: string, position?: int): boolean;
	startsWith(search: string, position?: int): boolean;
	endsWith(search: string, endPosition?: int): boolean;
	trim(): string;
	toLowerCase(): string;
	toUpperCase(): string;
	repeat(count: int): string;
	split(separator?: string, limit?: int): string[];
	/** Capturing groups can insert undefined entries into regex split results. */
	split(separator: RegExp, limit?: NativeNumeric | string): (string | undefined)[];
	replace(search: string, replacement: string): string;
	replace(search: RegExp, replacement: string | ((match: string, ...capturesAndOffset: (string | int | undefined | Record<string, string | undefined>)[]) => string | NativeNumeric | boolean | null | undefined)): string;
	match(pattern?: RegExp | string): RegExpMatchArray | null;
	search(pattern?: RegExp | string): int;
	[Symbol.iterator](): StringIterator<string>;
}
interface StringConstructor { <T = undefined>(value?: T): string; fromCharCode(...codes: u16[]): string }
declare const String: StringConstructor;
interface Number {}
interface NumberConstructor {
	<T = undefined>(value?: T): f64;
	isFinite<T>(value: T): boolean;
	isNaN<T>(value: T): boolean;
	parseInt(value: string, radix?: int): f64;
	parseFloat(value: string): f64;
}
declare const Number: NumberConstructor;
interface Boolean { valueOf(): boolean }
interface BooleanConstructor { <T = undefined>(value?: T): boolean }
declare const Boolean: BooleanConstructor;
declare const NaN: f32;
declare const Infinity: f32;
declare function parseInt(value: string, radix?: int): f64;
declare function parseFloat(value: string): f64;
declare function isFinite<T>(value: T): boolean;
declare function isNaN<T>(value: T): boolean;
interface BigInt { toString(radix?: int): string; valueOf(): bigint }
interface BigIntConstructor {
	(value: string | NativeNumeric | bigint | boolean): bigint;
	asIntN(bits: int, value: bigint): bigint;
	asUintN(bits: int, value: bigint): bigint;
}
declare const BigInt: BigIntConstructor;
type __silictsNumericValue<T extends NativeNumeric> = T extends NativeNumeric
	? keyof T extends keyof Number ? NativeNumeric extends T ? f64 : `${T}` extends `${bigint}` ? int : f32 : T
	: never;
type __silictsSign<T extends NativeNumeric> = typeof __silictsNumericKind_f32 extends keyof T ? f32
	: typeof __silictsNumericKind_f64 extends keyof T ? f64
	: keyof T extends keyof Number ? f64 : int;
type __silictsMathKind<T extends NativeNumeric> = T extends NativeNumeric
	? keyof T extends keyof Number ? NativeNumeric extends T ? 'f64' : 'literal'
	: NonNullable<T[Exclude<keyof T, keyof Number>]> : never;
type __silictsReal<K> = 'f64' extends K ? f64 : f32;
type __silictsCommon<T extends NativeNumeric, K = __silictsMathKind<T>> =
	'f64' extends K ? f64 : 'f32' extends K ? f32 :
	'f32' extends __silictsMathKind<__silictsNumericValue<T>> ? f32 :
	'u64' extends K ? u64 : 'usize' extends K ? 'i64' extends K ? i64 | usize : usize :
	'i64' extends K ? i64 : 'isize' extends K ? 'u32' extends K ? u32 | isize : isize :
	'u32' extends K ? u32 : [K] extends ['u8'] ? u8 : [K] extends ['i8'] ? i8 :
	[K] extends ['u16'] ? u16 : [K] extends ['i16'] ? i16 : int;
interface Math {
	readonly E: f32; readonly LN2: f32; readonly LN10: f32;
	readonly LOG2E: f32; readonly LOG10E: f32; readonly PI: f32;
	readonly SQRT1_2: f32; readonly SQRT2: f32;
	abs<T extends NativeNumeric>(value: T): __silictsNumericValue<T>; floor<T extends NativeNumeric>(value: T): __silictsNumericValue<T>; ceil<T extends NativeNumeric>(value: T): __silictsNumericValue<T>;
	round<T extends NativeNumeric>(value: T): __silictsNumericValue<T>; trunc<T extends NativeNumeric>(value: T): __silictsNumericValue<T>; sqrt<T extends NativeNumeric>(value: T): __silictsReal<__silictsMathKind<T>>;
	sign<T extends NativeNumeric>(value: T): __silictsSign<__silictsNumericValue<T>>; sin<T extends NativeNumeric>(value: T): __silictsReal<__silictsMathKind<T>>; cos<T extends NativeNumeric>(value: T): __silictsReal<__silictsMathKind<T>>;
	tan<T extends NativeNumeric>(value: T): __silictsReal<__silictsMathKind<T>>; log<T extends NativeNumeric>(value: T): __silictsReal<__silictsMathKind<T>>; exp<T extends NativeNumeric>(value: T): __silictsReal<__silictsMathKind<T>>;
	clz32(value: u32): int; pow<A extends NativeNumeric, B extends NativeNumeric>(base: A, exponent: B): __silictsReal<__silictsMathKind<A> | __silictsMathKind<B>>;
	imul(left: i32, right: i32): int; min<T extends [NativeNumeric, ...NativeNumeric[]]>(...values: T): __silictsCommon<T[int]>; max<T extends [NativeNumeric, ...NativeNumeric[]]>(...values: T): __silictsCommon<T[int]>;
}
declare const Math: Math;

interface Error { readonly name: string; readonly message: string }
/** Promise.any rejection; construction is not exposed by SilicTS. */
interface AggregateError extends Error { readonly errors: readonly Error[] }
declare const AggregateError: abstract new (...args: never[]) => AggregateError;
interface ErrorConstructor { new(message?: string): Error }
declare const Error: ErrorConstructor;
interface Date {
	getTime(): f64;
	valueOf(): f64;
	toISOString(): string;
	toJSON(): string | null;
	getUTCFullYear(): int; getUTCMonth(): int; getUTCDate(): int; getUTCDay(): int;
	getUTCHours(): int; getUTCMinutes(): int; getUTCSeconds(): int; getUTCMilliseconds(): int;
	getTimezoneOffset(): int;
}
interface DateConstructor {
	new(): Date;
	new(value: NativeNumeric | string | Date): Date;
	now(): i64;
	parse(value: string): f64;
	UTC(year: int, month?: int, day?: int, hours?: int, minutes?: int, seconds?: int, milliseconds?: int): f64;
}
declare const Date: DateConstructor;
interface JSON {
	/** Untyped input still requires narrowing before use. */
	parse(text: string): import('../json/types').JsonValue;
	/** Validate against a concrete JSON data schema. Undeclared fields are stripped. */
	parse<T>(text: string): T;
	stringify(value: string | NativeNumeric | boolean | null): string;
	/** Objects may define toJSON returning undefined; do not promise a string. */
	stringify<T>(value: T): string | undefined;
}
declare const JSON: JSON;
interface RegExpExecArray extends Array<string | undefined> {
	0: string;
	index: int;
	input: string;
	groups?: Record<string, string | undefined>;
}
interface RegExpMatchArray extends Array<string | undefined> {
	0: string;
	index?: int;
	input?: string;
	groups?: Record<string, string | undefined>;
}
interface RegExp {
	/** The exact cursor is retained until an operation needs a UTF-16 offset. */
	lastIndex: f64;
	readonly source: string;
	readonly flags: string;
	readonly global: boolean;
	readonly ignoreCase: boolean;
	readonly multiline: boolean;
	readonly dotAll: boolean;
	readonly unicode: boolean;
	readonly sticky: boolean;
	readonly hasIndices: false;
	readonly unicodeSets: false;
	test(value: string): boolean;
	exec(value: string): RegExpExecArray | null;
}
interface RegExpConstructor {
	/** Pattern and flags must be build-time constants. */
	new(pattern?: string, flags?: string): RegExp;
	(pattern?: string, flags?: string): RegExp;
}
declare const RegExp: RegExpConstructor;

declare const __silictsArrayBuffer: unique symbol;
interface ArrayBuffer {
	readonly [__silictsArrayBuffer]: true;
	readonly byteLength: int;
	slice(begin: int, end?: int): ArrayBuffer;
}
type ArrayBufferLike = ArrayBuffer;
interface ArrayBufferConstructor {
	new(byteLength: int): ArrayBuffer;
	isView<T>(value: T): value is T & ArrayBufferView;
}
declare const ArrayBuffer: ArrayBufferConstructor;
interface ArrayBufferView<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> {
	readonly buffer: TArrayBuffer;
	readonly byteLength: int;
	readonly byteOffset: int;
}
interface DataView<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	getInt8(byteOffset: int): i8; getUint8(byteOffset: int): u8;
	getInt16(byteOffset: int, littleEndian?: boolean): i16; getUint16(byteOffset: int, littleEndian?: boolean): u16;
	getInt32(byteOffset: int, littleEndian?: boolean): i32; getUint32(byteOffset: int, littleEndian?: boolean): u32;
	getFloat32(byteOffset: int, littleEndian?: boolean): f32; getFloat64(byteOffset: int, littleEndian?: boolean): f64;
	setInt8(byteOffset: int, value: i8): void; setUint8(byteOffset: int, value: u8): void;
	setInt16(byteOffset: int, value: i16, littleEndian?: boolean): void; setUint16(byteOffset: int, value: u16, littleEndian?: boolean): void;
	setInt32(byteOffset: int, value: i32, littleEndian?: boolean): void; setUint32(byteOffset: int, value: u32, littleEndian?: boolean): void;
	setFloat32(byteOffset: int, value: f32, littleEndian?: boolean): void; setFloat64(byteOffset: int, value: f64, littleEndian?: boolean): void;
}
interface DataViewConstructor {
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: int, byteLength?: int): DataView<TArrayBuffer>;
}
declare const DataView: DataViewConstructor;

// Numeric typed arrays are distinct constructors; Buffer/PackedArray augment these elsewhere.
interface Int8Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: int;
	readonly BYTES_PER_ELEMENT: int;
	[index: int]: i8;
	at(index: int): i8 | undefined;
	includes(value: i8, fromIndex?: int): boolean;
	indexOf(value: i8, fromIndex?: int): int;
	lastIndexOf(value: i8, fromIndex?: int): int;
	map(callback: (this: void, value: i8, index: int, array: Int8Array<TArrayBuffer>) => i8): Int8Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: i8, index: int, array: Int8Array<TArrayBuffer>) => i8, thisArg: This): Int8Array<ArrayBuffer>;
	filter(callback: (this: void, value: i8, index: int, array: Int8Array<TArrayBuffer>) => boolean): Int8Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: i8, index: int, array: Int8Array<TArrayBuffer>) => boolean, thisArg: This): Int8Array<ArrayBuffer>;
	reduce(callback: (previous: i8, current: i8, index: int, array: Int8Array<TArrayBuffer>) => i8): i8;
	reduce<U>(callback: (previous: U, current: i8, index: int, array: Int8Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: int, end?: int): Int8Array<ArrayBuffer>;
	subarray(start?: int, end?: int): Int8Array<TArrayBuffer>;
	fill(value: i8, start?: int, end?: int): this;
	set(source: ArrayLike<i8>, offset?: int): void;
	copyWithin(target: int, start: int, end?: int): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<int>;
	values(): ArrayIterator<i8>;
	entries(): ArrayIterator<[int, i8]>;
	[Symbol.iterator](): ArrayIterator<i8>;
}
interface Int8ArrayConstructor {
	readonly BYTES_PER_ELEMENT: int;
	new(length?: int): Int8Array<ArrayBuffer>;
	new(source: ArrayLike<i8>): Int8Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: int, length?: int): Int8Array<TArrayBuffer>;
	of(...items: i8[]): Int8Array<ArrayBuffer>;
	from(source: ArrayLike<i8>): Int8Array<ArrayBuffer>;
}
declare const Int8Array: Int8ArrayConstructor;
interface Uint8Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: int;
	readonly BYTES_PER_ELEMENT: int;
	[index: int]: u8;
	at(index: int): u8 | undefined;
	includes(value: u8, fromIndex?: int): boolean;
	indexOf(value: u8, fromIndex?: int): int;
	lastIndexOf(value: u8, fromIndex?: int): int;
	map(callback: (this: void, value: u8, index: int, array: Uint8Array<TArrayBuffer>) => u8): Uint8Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: u8, index: int, array: Uint8Array<TArrayBuffer>) => u8, thisArg: This): Uint8Array<ArrayBuffer>;
	filter(callback: (this: void, value: u8, index: int, array: Uint8Array<TArrayBuffer>) => boolean): Uint8Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: u8, index: int, array: Uint8Array<TArrayBuffer>) => boolean, thisArg: This): Uint8Array<ArrayBuffer>;
	reduce(callback: (previous: u8, current: u8, index: int, array: Uint8Array<TArrayBuffer>) => u8): u8;
	reduce<U>(callback: (previous: U, current: u8, index: int, array: Uint8Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: int, end?: int): Uint8Array<ArrayBuffer>;
	subarray(start?: int, end?: int): Uint8Array<TArrayBuffer>;
	fill(value: u8, start?: int, end?: int): this;
	set(source: ArrayLike<u8>, offset?: int): void;
	copyWithin(target: int, start: int, end?: int): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<int>;
	values(): ArrayIterator<u8>;
	entries(): ArrayIterator<[int, u8]>;
	[Symbol.iterator](): ArrayIterator<u8>;
}
interface Uint8ArrayConstructor {
	readonly BYTES_PER_ELEMENT: int;
	new(length?: int): Uint8Array<ArrayBuffer>;
	new(source: ArrayLike<u8>): Uint8Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: int, length?: int): Uint8Array<TArrayBuffer>;
	of(...items: u8[]): Uint8Array<ArrayBuffer>;
	from(source: ArrayLike<u8>): Uint8Array<ArrayBuffer>;
}
declare const Uint8Array: Uint8ArrayConstructor;
interface Uint8ClampedArray<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: int;
	readonly BYTES_PER_ELEMENT: int;
	[index: int]: u8;
	at(index: int): u8 | undefined;
	includes(value: u8, fromIndex?: int): boolean;
	indexOf(value: u8, fromIndex?: int): int;
	lastIndexOf(value: u8, fromIndex?: int): int;
	map(callback: (this: void, value: u8, index: int, array: Uint8ClampedArray<TArrayBuffer>) => u8): Uint8ClampedArray<ArrayBuffer>;
	map<This>(callback: (this: This, value: u8, index: int, array: Uint8ClampedArray<TArrayBuffer>) => u8, thisArg: This): Uint8ClampedArray<ArrayBuffer>;
	filter(callback: (this: void, value: u8, index: int, array: Uint8ClampedArray<TArrayBuffer>) => boolean): Uint8ClampedArray<ArrayBuffer>;
	filter<This>(callback: (this: This, value: u8, index: int, array: Uint8ClampedArray<TArrayBuffer>) => boolean, thisArg: This): Uint8ClampedArray<ArrayBuffer>;
	reduce(callback: (previous: u8, current: u8, index: int, array: Uint8ClampedArray<TArrayBuffer>) => u8): u8;
	reduce<U>(callback: (previous: U, current: u8, index: int, array: Uint8ClampedArray<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: int, end?: int): Uint8ClampedArray<ArrayBuffer>;
	subarray(start?: int, end?: int): Uint8ClampedArray<TArrayBuffer>;
	fill(value: u8, start?: int, end?: int): this;
	set(source: ArrayLike<u8>, offset?: int): void;
	copyWithin(target: int, start: int, end?: int): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<int>;
	values(): ArrayIterator<u8>;
	entries(): ArrayIterator<[int, u8]>;
	[Symbol.iterator](): ArrayIterator<u8>;
}
interface Uint8ClampedArrayConstructor {
	readonly BYTES_PER_ELEMENT: int;
	new(length?: int): Uint8ClampedArray<ArrayBuffer>;
	new(source: ArrayLike<u8>): Uint8ClampedArray<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: int, length?: int): Uint8ClampedArray<TArrayBuffer>;
	of(...items: u8[]): Uint8ClampedArray<ArrayBuffer>;
	from(source: ArrayLike<u8>): Uint8ClampedArray<ArrayBuffer>;
}
declare const Uint8ClampedArray: Uint8ClampedArrayConstructor;
interface Int16Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: int;
	readonly BYTES_PER_ELEMENT: int;
	[index: int]: i16;
	at(index: int): i16 | undefined;
	includes(value: i16, fromIndex?: int): boolean;
	indexOf(value: i16, fromIndex?: int): int;
	lastIndexOf(value: i16, fromIndex?: int): int;
	map(callback: (this: void, value: i16, index: int, array: Int16Array<TArrayBuffer>) => i16): Int16Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: i16, index: int, array: Int16Array<TArrayBuffer>) => i16, thisArg: This): Int16Array<ArrayBuffer>;
	filter(callback: (this: void, value: i16, index: int, array: Int16Array<TArrayBuffer>) => boolean): Int16Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: i16, index: int, array: Int16Array<TArrayBuffer>) => boolean, thisArg: This): Int16Array<ArrayBuffer>;
	reduce(callback: (previous: i16, current: i16, index: int, array: Int16Array<TArrayBuffer>) => i16): i16;
	reduce<U>(callback: (previous: U, current: i16, index: int, array: Int16Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: int, end?: int): Int16Array<ArrayBuffer>;
	subarray(start?: int, end?: int): Int16Array<TArrayBuffer>;
	fill(value: i16, start?: int, end?: int): this;
	set(source: ArrayLike<i16>, offset?: int): void;
	copyWithin(target: int, start: int, end?: int): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<int>;
	values(): ArrayIterator<i16>;
	entries(): ArrayIterator<[int, i16]>;
	[Symbol.iterator](): ArrayIterator<i16>;
}
interface Int16ArrayConstructor {
	readonly BYTES_PER_ELEMENT: int;
	new(length?: int): Int16Array<ArrayBuffer>;
	new(source: ArrayLike<i16>): Int16Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: int, length?: int): Int16Array<TArrayBuffer>;
	of(...items: i16[]): Int16Array<ArrayBuffer>;
	from(source: ArrayLike<i16>): Int16Array<ArrayBuffer>;
}
declare const Int16Array: Int16ArrayConstructor;
interface Uint16Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: int;
	readonly BYTES_PER_ELEMENT: int;
	[index: int]: u16;
	at(index: int): u16 | undefined;
	includes(value: u16, fromIndex?: int): boolean;
	indexOf(value: u16, fromIndex?: int): int;
	lastIndexOf(value: u16, fromIndex?: int): int;
	map(callback: (this: void, value: u16, index: int, array: Uint16Array<TArrayBuffer>) => u16): Uint16Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: u16, index: int, array: Uint16Array<TArrayBuffer>) => u16, thisArg: This): Uint16Array<ArrayBuffer>;
	filter(callback: (this: void, value: u16, index: int, array: Uint16Array<TArrayBuffer>) => boolean): Uint16Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: u16, index: int, array: Uint16Array<TArrayBuffer>) => boolean, thisArg: This): Uint16Array<ArrayBuffer>;
	reduce(callback: (previous: u16, current: u16, index: int, array: Uint16Array<TArrayBuffer>) => u16): u16;
	reduce<U>(callback: (previous: U, current: u16, index: int, array: Uint16Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: int, end?: int): Uint16Array<ArrayBuffer>;
	subarray(start?: int, end?: int): Uint16Array<TArrayBuffer>;
	fill(value: u16, start?: int, end?: int): this;
	set(source: ArrayLike<u16>, offset?: int): void;
	copyWithin(target: int, start: int, end?: int): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<int>;
	values(): ArrayIterator<u16>;
	entries(): ArrayIterator<[int, u16]>;
	[Symbol.iterator](): ArrayIterator<u16>;
}
interface Uint16ArrayConstructor {
	readonly BYTES_PER_ELEMENT: int;
	new(length?: int): Uint16Array<ArrayBuffer>;
	new(source: ArrayLike<u16>): Uint16Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: int, length?: int): Uint16Array<TArrayBuffer>;
	of(...items: u16[]): Uint16Array<ArrayBuffer>;
	from(source: ArrayLike<u16>): Uint16Array<ArrayBuffer>;
}
declare const Uint16Array: Uint16ArrayConstructor;
interface Int32Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: int;
	readonly BYTES_PER_ELEMENT: int;
	[index: int]: i32;
	at(index: int): i32 | undefined;
	includes(value: i32, fromIndex?: int): boolean;
	indexOf(value: i32, fromIndex?: int): int;
	lastIndexOf(value: i32, fromIndex?: int): int;
	map(callback: (this: void, value: i32, index: int, array: Int32Array<TArrayBuffer>) => i32): Int32Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: i32, index: int, array: Int32Array<TArrayBuffer>) => i32, thisArg: This): Int32Array<ArrayBuffer>;
	filter(callback: (this: void, value: i32, index: int, array: Int32Array<TArrayBuffer>) => boolean): Int32Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: i32, index: int, array: Int32Array<TArrayBuffer>) => boolean, thisArg: This): Int32Array<ArrayBuffer>;
	reduce(callback: (previous: i32, current: i32, index: int, array: Int32Array<TArrayBuffer>) => i32): i32;
	reduce<U>(callback: (previous: U, current: i32, index: int, array: Int32Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: int, end?: int): Int32Array<ArrayBuffer>;
	subarray(start?: int, end?: int): Int32Array<TArrayBuffer>;
	fill(value: i32, start?: int, end?: int): this;
	set(source: ArrayLike<i32>, offset?: int): void;
	copyWithin(target: int, start: int, end?: int): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<int>;
	values(): ArrayIterator<i32>;
	entries(): ArrayIterator<[int, i32]>;
	[Symbol.iterator](): ArrayIterator<i32>;
}
interface Int32ArrayConstructor {
	readonly BYTES_PER_ELEMENT: int;
	new(length?: int): Int32Array<ArrayBuffer>;
	new(source: ArrayLike<i32>): Int32Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: int, length?: int): Int32Array<TArrayBuffer>;
	of(...items: i32[]): Int32Array<ArrayBuffer>;
	from(source: ArrayLike<i32>): Int32Array<ArrayBuffer>;
}
declare const Int32Array: Int32ArrayConstructor;
interface Uint32Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: int;
	readonly BYTES_PER_ELEMENT: int;
	[index: int]: u32;
	at(index: int): u32 | undefined;
	includes(value: u32, fromIndex?: int): boolean;
	indexOf(value: u32, fromIndex?: int): int;
	lastIndexOf(value: u32, fromIndex?: int): int;
	map(callback: (this: void, value: u32, index: int, array: Uint32Array<TArrayBuffer>) => u32): Uint32Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: u32, index: int, array: Uint32Array<TArrayBuffer>) => u32, thisArg: This): Uint32Array<ArrayBuffer>;
	filter(callback: (this: void, value: u32, index: int, array: Uint32Array<TArrayBuffer>) => boolean): Uint32Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: u32, index: int, array: Uint32Array<TArrayBuffer>) => boolean, thisArg: This): Uint32Array<ArrayBuffer>;
	reduce(callback: (previous: u32, current: u32, index: int, array: Uint32Array<TArrayBuffer>) => u32): u32;
	reduce<U>(callback: (previous: U, current: u32, index: int, array: Uint32Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: int, end?: int): Uint32Array<ArrayBuffer>;
	subarray(start?: int, end?: int): Uint32Array<TArrayBuffer>;
	fill(value: u32, start?: int, end?: int): this;
	set(source: ArrayLike<u32>, offset?: int): void;
	copyWithin(target: int, start: int, end?: int): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<int>;
	values(): ArrayIterator<u32>;
	entries(): ArrayIterator<[int, u32]>;
	[Symbol.iterator](): ArrayIterator<u32>;
}
interface Uint32ArrayConstructor {
	readonly BYTES_PER_ELEMENT: int;
	new(length?: int): Uint32Array<ArrayBuffer>;
	new(source: ArrayLike<u32>): Uint32Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: int, length?: int): Uint32Array<TArrayBuffer>;
	of(...items: u32[]): Uint32Array<ArrayBuffer>;
	from(source: ArrayLike<u32>): Uint32Array<ArrayBuffer>;
}
declare const Uint32Array: Uint32ArrayConstructor;
interface Float32Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: int;
	readonly BYTES_PER_ELEMENT: int;
	[index: int]: f32;
	at(index: int): f32 | undefined;
	includes(value: f32, fromIndex?: int): boolean;
	indexOf(value: f32, fromIndex?: int): int;
	lastIndexOf(value: f32, fromIndex?: int): int;
	map(callback: (this: void, value: f32, index: int, array: Float32Array<TArrayBuffer>) => f32): Float32Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: f32, index: int, array: Float32Array<TArrayBuffer>) => f32, thisArg: This): Float32Array<ArrayBuffer>;
	filter(callback: (this: void, value: f32, index: int, array: Float32Array<TArrayBuffer>) => boolean): Float32Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: f32, index: int, array: Float32Array<TArrayBuffer>) => boolean, thisArg: This): Float32Array<ArrayBuffer>;
	reduce(callback: (previous: f32, current: f32, index: int, array: Float32Array<TArrayBuffer>) => f32): f32;
	reduce<U>(callback: (previous: U, current: f32, index: int, array: Float32Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: int, end?: int): Float32Array<ArrayBuffer>;
	subarray(start?: int, end?: int): Float32Array<TArrayBuffer>;
	fill(value: f32, start?: int, end?: int): this;
	set(source: ArrayLike<f32>, offset?: int): void;
	copyWithin(target: int, start: int, end?: int): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<int>;
	values(): ArrayIterator<f32>;
	entries(): ArrayIterator<[int, f32]>;
	[Symbol.iterator](): ArrayIterator<f32>;
}
interface Float32ArrayConstructor {
	readonly BYTES_PER_ELEMENT: int;
	new(length?: int): Float32Array<ArrayBuffer>;
	new(source: ArrayLike<f32>): Float32Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: int, length?: int): Float32Array<TArrayBuffer>;
	of(...items: f32[]): Float32Array<ArrayBuffer>;
	from(source: ArrayLike<f32>): Float32Array<ArrayBuffer>;
}
declare const Float32Array: Float32ArrayConstructor;
interface Float64Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: int;
	readonly BYTES_PER_ELEMENT: int;
	[index: int]: f64;
	at(index: int): f64 | undefined;
	includes(value: f64, fromIndex?: int): boolean;
	indexOf(value: f64, fromIndex?: int): int;
	lastIndexOf(value: f64, fromIndex?: int): int;
	map(callback: (this: void, value: f64, index: int, array: Float64Array<TArrayBuffer>) => f64): Float64Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: f64, index: int, array: Float64Array<TArrayBuffer>) => f64, thisArg: This): Float64Array<ArrayBuffer>;
	filter(callback: (this: void, value: f64, index: int, array: Float64Array<TArrayBuffer>) => boolean): Float64Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: f64, index: int, array: Float64Array<TArrayBuffer>) => boolean, thisArg: This): Float64Array<ArrayBuffer>;
	reduce(callback: (previous: f64, current: f64, index: int, array: Float64Array<TArrayBuffer>) => f64): f64;
	reduce<U>(callback: (previous: U, current: f64, index: int, array: Float64Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: int, end?: int): Float64Array<ArrayBuffer>;
	subarray(start?: int, end?: int): Float64Array<TArrayBuffer>;
	fill(value: f64, start?: int, end?: int): this;
	set(source: ArrayLike<f64>, offset?: int): void;
	copyWithin(target: int, start: int, end?: int): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<int>;
	values(): ArrayIterator<f64>;
	entries(): ArrayIterator<[int, f64]>;
	[Symbol.iterator](): ArrayIterator<f64>;
}
interface Float64ArrayConstructor {
	readonly BYTES_PER_ELEMENT: int;
	new(length?: int): Float64Array<ArrayBuffer>;
	new(source: ArrayLike<f64>): Float64Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: int, length?: int): Float64Array<TArrayBuffer>;
	of(...items: f64[]): Float64Array<ArrayBuffer>;
	from(source: ArrayLike<f64>): Float64Array<ArrayBuffer>;
}
declare const Float64Array: Float64ArrayConstructor;

interface TemplateStringsArray extends ReadonlyArray<string> { readonly raw: readonly string[] }
type Uppercase<S extends string> = intrinsic;
type Lowercase<S extends string> = intrinsic;
type Capitalize<S extends string> = intrinsic;
type Uncapitalize<S extends string> = intrinsic;
type NoInfer<T> = intrinsic;

// Modern decorators. Explicit type arguments give access/initializer callbacks
// their receiver and member types; unresolved types are rejected before emission.
interface ClassDecoratorContext<Class extends abstract new (...args: never[]) => object> {
	readonly kind: 'class';
	readonly name: string | undefined;
	addInitializer(initializer: (this: Class) => void): void;
}
interface ClassMethodDecoratorContext<This, Value extends Function> {
	readonly kind: 'method'; readonly name: string | symbol; readonly static: boolean; readonly private: boolean;
	readonly access: { has(object: This): boolean; get(object: This): Value };
	addInitializer(initializer: (this: This) => void): void;
}
interface ClassGetterDecoratorContext<This, Value> {
	readonly kind: 'getter'; readonly name: string | symbol; readonly static: boolean; readonly private: boolean;
	readonly access: { has(object: This): boolean; get(object: This): Value };
	addInitializer(initializer: (this: This) => void): void;
}
interface ClassSetterDecoratorContext<This, Value> {
	readonly kind: 'setter'; readonly name: string | symbol; readonly static: boolean; readonly private: boolean;
	readonly access: { has(object: This): boolean; set(object: This, value: Value): void };
	addInitializer(initializer: (this: This) => void): void;
}
interface ClassFieldDecoratorContext<This, Value> {
	readonly kind: 'field'; readonly name: string | symbol; readonly static: boolean; readonly private: boolean;
	readonly access: { has(object: This): boolean; get(object: This): Value; set(object: This, value: Value): void };
	addInitializer(initializer: (this: This) => void): void;
}
interface ClassAccessorDecoratorContext<This, Value> {
	readonly kind: 'accessor'; readonly name: string | symbol; readonly static: boolean; readonly private: boolean;
	readonly access: { has(object: This): boolean; get(object: This): Value; set(object: This, value: Value): void };
	addInitializer(initializer: (this: This) => void): void;
}
interface ClassAccessorDecoratorTarget<This, Value> {
	get(this: This): Value;
	set(this: This, value: Value): void;
}
interface ClassAccessorDecoratorResult<This, Value> {
	get?(this: This): Value;
	set?(this: This, value: Value): void;
	init?(this: This, value: Value): Value;
}
