// SilicTS supported standard-library declarations. Project license not selected.
// S1a groundwork: activate with noLib and the compiler's trusted-library checks.
// These declarations do not establish numeric-kind invariance or flow proofs.
// Host timers/console and SilicTS Buffer/PackedArray/native kinds remain SDK-owned.

type PropertyKey = string | number | symbol;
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
type Awaited<T> = T extends Promise<infer U> ? Awaited<U> : T;
interface ThisType<T> {}
/** Use a typed rest parameter to access arguments. */
interface IArguments { readonly length: number }

interface Object {
	toString(): string;
	valueOf(): Object;
	hasOwnProperty(key: PropertyKey): boolean;
	isPrototypeOf(value: object): boolean;
	propertyIsEnumerable(key: PropertyKey): boolean;
}
interface Function {
	readonly length: number;
	readonly name: string;
	call<T, A extends readonly A[number][], R>(this: (this: T, ...args: A) => R, thisArg: T, ...args: A): R;
	apply<T, R>(this: (this: T) => R, thisArg: T): R;
	apply<T, A extends readonly A[number][], R>(this: (this: T, ...args: A) => R, thisArg: T, args: A): R;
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
	assign<T extends object, S extends readonly object[]>(target: T, ...sources: S): T & IntersectionOf<S[number]>;
}
declare const Object: ObjectConstructor;

interface ArrayLike<T> { readonly length: number; readonly [index: number]: T }
interface ReadonlyArray<T> {
	readonly length: number;
	readonly [index: number]: T;
	/** Option form; ordinary indexed access is checked by the typed compiler. */
	at(index: number): T | undefined;
	slice(start?: number, end?: number): T[];
	concat(...items: (T | readonly T[])[]): T[];
	indexOf(value: T, fromIndex?: number): number;
	includes(value: T, fromIndex?: number): boolean;
	join(separator?: string): string;
	map<U>(callback: (this: void, value: T, index: number, array: readonly T[]) => U): U[];
	map<U, This>(callback: (this: This, value: T, index: number, array: readonly T[]) => U, thisArg: This): U[];
	filter<S extends T>(callback: (this: void, value: T, index: number, array: readonly T[]) => value is S): S[];
	filter<S extends T, This>(callback: (this: This, value: T, index: number, array: readonly T[]) => value is S, thisArg: This): S[];
	filter(callback: (this: void, value: T, index: number, array: readonly T[]) => boolean): T[];
	filter<This>(callback: (this: This, value: T, index: number, array: readonly T[]) => boolean, thisArg: This): T[];
	forEach(callback: (this: void, value: T, index: number, array: readonly T[]) => void): void;
	forEach<This>(callback: (this: This, value: T, index: number, array: readonly T[]) => void, thisArg: This): void;
	some(callback: (this: void, value: T, index: number, array: readonly T[]) => boolean): boolean;
	some<This>(callback: (this: This, value: T, index: number, array: readonly T[]) => boolean, thisArg: This): boolean;
	every(callback: (this: void, value: T, index: number, array: readonly T[]) => boolean): boolean;
	every<This>(callback: (this: This, value: T, index: number, array: readonly T[]) => boolean, thisArg: This): boolean;
	find<S extends T>(callback: (this: void, value: T, index: number, array: readonly T[]) => value is S): S | undefined;
	find<S extends T, This>(callback: (this: This, value: T, index: number, array: readonly T[]) => value is S, thisArg: This): S | undefined;
	find(callback: (this: void, value: T, index: number, array: readonly T[]) => boolean): T | undefined;
	find<This>(callback: (this: This, value: T, index: number, array: readonly T[]) => boolean, thisArg: This): T | undefined;
	findIndex(callback: (this: void, value: T, index: number, array: readonly T[]) => boolean): number;
	findIndex<This>(callback: (this: This, value: T, index: number, array: readonly T[]) => boolean, thisArg: This): number;
	reduce(callback: (previous: T, current: T, index: number, array: readonly T[]) => T): T;
	reduce<U>(callback: (previous: U, current: T, index: number, array: readonly T[]) => U, initialValue: U): U;
	keys(): ArrayIterator<number>;
	values(): ArrayIterator<T>;
	entries(): ArrayIterator<[number, T]>;
	[Symbol.iterator](): ArrayIterator<T>;
}
interface Array<T> {
	length: number;
	[index: number]: T;
	at(index: number): T | undefined;
	push(...items: T[]): number;
	unshift(...items: T[]): number;
	pop(): T | undefined;
	shift(): T | undefined;
	slice(start?: number, end?: number): T[];
	splice(start?: number, deleteCount?: number, ...items: T[]): T[];
	concat(...items: (T | readonly T[])[]): T[];
	indexOf(value: T, fromIndex?: number): number;
	includes(value: T, fromIndex?: number): boolean;
	join(separator?: string): string;
	reverse(): T[];
	fill(value: T, start?: number, end?: number): this;
	map<U>(callback: (this: void, value: T, index: number, array: T[]) => U): U[];
	map<U, This>(callback: (this: This, value: T, index: number, array: T[]) => U, thisArg: This): U[];
	filter<S extends T>(callback: (this: void, value: T, index: number, array: T[]) => value is S): S[];
	filter<S extends T, This>(callback: (this: This, value: T, index: number, array: T[]) => value is S, thisArg: This): S[];
	filter(callback: (this: void, value: T, index: number, array: T[]) => boolean): T[];
	filter<This>(callback: (this: This, value: T, index: number, array: T[]) => boolean, thisArg: This): T[];
	forEach(callback: (this: void, value: T, index: number, array: T[]) => void): void;
	forEach<This>(callback: (this: This, value: T, index: number, array: T[]) => void, thisArg: This): void;
	some(callback: (this: void, value: T, index: number, array: T[]) => boolean): boolean;
	some<This>(callback: (this: This, value: T, index: number, array: T[]) => boolean, thisArg: This): boolean;
	every(callback: (this: void, value: T, index: number, array: T[]) => boolean): boolean;
	every<This>(callback: (this: This, value: T, index: number, array: T[]) => boolean, thisArg: This): boolean;
	find<S extends T>(callback: (this: void, value: T, index: number, array: T[]) => value is S): S | undefined;
	find<S extends T, This>(callback: (this: This, value: T, index: number, array: T[]) => value is S, thisArg: This): S | undefined;
	find(callback: (this: void, value: T, index: number, array: T[]) => boolean): T | undefined;
	find<This>(callback: (this: This, value: T, index: number, array: T[]) => boolean, thisArg: This): T | undefined;
	findIndex(callback: (this: void, value: T, index: number, array: T[]) => boolean): number;
	findIndex<This>(callback: (this: This, value: T, index: number, array: T[]) => boolean, thisArg: This): number;
	reduce(callback: (previous: T, current: T, index: number, array: T[]) => T): T;
	reduce<U>(callback: (previous: U, current: T, index: number, array: T[]) => U, initialValue: U): U;
	keys(): ArrayIterator<number>;
	values(): ArrayIterator<T>;
	entries(): ArrayIterator<[number, T]>;
	[Symbol.iterator](): ArrayIterator<T>;
}
interface ArrayConstructor {
	/** The soundness pass rejects length-only allocations that create holes. */
	new<T>(length?: number): T[];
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
	all<T extends readonly T[number][] | []>(values: T): Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }>;
	race<T extends readonly T[number][]>(values: T): Promise<Awaited<T[number]>>;
	allSettled<T extends readonly T[number][] | []>(values: T): Promise<{ -readonly [P in keyof T]: PromiseSettledResult<Awaited<T[P]>> }>;
	any<T extends readonly T[number][]>(values: T): Promise<Awaited<T[number]>>;
}
declare const Promise: PromiseConstructor;

interface ReadonlyMap<K, V> {
	readonly size: number;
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
	readonly size: number;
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
	readonly length: number;
	readonly [index: number]: string;
	at(index: number): string | undefined;
	charAt(index?: number): string;
	charCodeAt(index?: number): number;
	slice(start?: number, end?: number): string;
	substring(start?: number, end?: number): string;
	indexOf(search: string, position?: number): number;
	includes(search: string, position?: number): boolean;
	startsWith(search: string, position?: number): boolean;
	endsWith(search: string, endPosition?: number): boolean;
	trim(): string;
	toLowerCase(): string;
	toUpperCase(): string;
	repeat(count: number): string;
	split(separator?: string, limit?: number): string[];
	/** Capturing groups can insert undefined entries into regex split results. */
	split(separator: RegExp, limit?: number | string): (string | undefined)[];
	replace(search: string, replacement: string): string;
	replace(search: RegExp, replacement: string | ((match: string, ...capturesAndOffset: (string | number | undefined | Record<string, string | undefined>)[]) => string | number | boolean | null | undefined)): string;
	match(pattern?: RegExp | string): RegExpMatchArray | null;
	search(pattern?: RegExp | string): number;
	[Symbol.iterator](): StringIterator<string>;
}
interface StringConstructor { <T = undefined>(value?: T): string; fromCharCode(...codes: number[]): string }
declare const String: StringConstructor;
interface Number {}
interface NumberConstructor {
	<T = undefined>(value?: T): number;
	isFinite<T>(value: T): boolean;
	isNaN<T>(value: T): boolean;
	parseInt(value: string, radix?: number): number;
	parseFloat(value: string): number;
}
declare const Number: NumberConstructor;
interface Boolean { valueOf(): boolean }
interface BooleanConstructor { <T = undefined>(value?: T): boolean }
declare const Boolean: BooleanConstructor;
declare const NaN: number;
declare const Infinity: number;
declare function parseInt(value: string, radix?: number): number;
declare function parseFloat(value: string): number;
declare function isFinite<T>(value: T): boolean;
declare function isNaN<T>(value: T): boolean;
interface BigInt { toString(radix?: number): string; valueOf(): bigint }
interface BigIntConstructor {
	(value: string | number | bigint | boolean): bigint;
	asIntN(bits: number, value: bigint): bigint;
	asUintN(bits: number, value: bigint): bigint;
}
declare const BigInt: BigIntConstructor;
interface Math {
	readonly E: number; readonly LN2: number; readonly LN10: number;
	readonly LOG2E: number; readonly LOG10E: number; readonly PI: number;
	readonly SQRT1_2: number; readonly SQRT2: number;
	abs(value: number): number; floor(value: number): number; ceil(value: number): number;
	round(value: number): number; trunc(value: number): number; sqrt(value: number): number;
	sign(value: number): number; sin(value: number): number; cos(value: number): number;
	tan(value: number): number; log(value: number): number; exp(value: number): number;
	clz32(value: number): number; pow(base: number, exponent: number): number;
	imul(left: number, right: number): number; min(...values: number[]): number; max(...values: number[]): number;
}
declare const Math: Math;

interface Error { readonly name: string; readonly message: string }
/** Promise.any rejection; construction is not exposed by SilicTS. */
interface AggregateError extends Error { readonly errors: readonly Error[] }
declare const AggregateError: abstract new (...args: never[]) => AggregateError;
interface ErrorConstructor { new(message?: string): Error }
declare const Error: ErrorConstructor;
interface Date {
	getTime(): number;
	valueOf(): number;
	toISOString(): string;
	toJSON(): string | null;
	getUTCFullYear(): number; getUTCMonth(): number; getUTCDate(): number; getUTCDay(): number;
	getUTCHours(): number; getUTCMinutes(): number; getUTCSeconds(): number; getUTCMilliseconds(): number;
	getTimezoneOffset(): number;
}
interface DateConstructor {
	new(): Date;
	new(value: number | string | Date): Date;
	now(): number;
	parse(value: string): number;
	UTC(year: number, month?: number, day?: number, hours?: number, minutes?: number, seconds?: number, milliseconds?: number): number;
}
declare const Date: DateConstructor;
interface JSON {
	/** Untyped input still requires narrowing before use. */
	parse(text: string): import('../json/types').JsonValue;
	/** Validate against a concrete JSON data schema. Undeclared fields are stripped. */
	parse<T>(text: string): T;
	stringify(value: string | number | boolean | null): string;
	/** Objects may define toJSON returning undefined; do not promise a string. */
	stringify<T>(value: T): string | undefined;
}
declare const JSON: JSON;
interface RegExpExecArray extends Array<string | undefined> {
	0: string;
	index: number;
	input: string;
	groups?: Record<string, string | undefined>;
}
interface RegExpMatchArray extends Array<string | undefined> {
	0: string;
	index?: number;
	input?: string;
	groups?: Record<string, string | undefined>;
}
interface RegExp {
	lastIndex: number;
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

interface ArrayBuffer {
	readonly byteLength: number;
	slice(begin: number, end?: number): ArrayBuffer;
}
type ArrayBufferLike = ArrayBuffer;
interface ArrayBufferConstructor {
	new(byteLength: number): ArrayBuffer;
	isView<T>(value: T): value is T & ArrayBufferView;
}
declare const ArrayBuffer: ArrayBufferConstructor;
interface ArrayBufferView<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> {
	readonly buffer: TArrayBuffer;
	readonly byteLength: number;
	readonly byteOffset: number;
}
interface DataView<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	getInt8(byteOffset: number): number; getUint8(byteOffset: number): number;
	getInt16(byteOffset: number, littleEndian?: boolean): number; getUint16(byteOffset: number, littleEndian?: boolean): number;
	getInt32(byteOffset: number, littleEndian?: boolean): number; getUint32(byteOffset: number, littleEndian?: boolean): number;
	getFloat32(byteOffset: number, littleEndian?: boolean): number; getFloat64(byteOffset: number, littleEndian?: boolean): number;
	setInt8(byteOffset: number, value: number): void; setUint8(byteOffset: number, value: number): void;
	setInt16(byteOffset: number, value: number, littleEndian?: boolean): void; setUint16(byteOffset: number, value: number, littleEndian?: boolean): void;
	setInt32(byteOffset: number, value: number, littleEndian?: boolean): void; setUint32(byteOffset: number, value: number, littleEndian?: boolean): void;
	setFloat32(byteOffset: number, value: number, littleEndian?: boolean): void; setFloat64(byteOffset: number, value: number, littleEndian?: boolean): void;
}
interface DataViewConstructor {
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: number, byteLength?: number): DataView<TArrayBuffer>;
}
declare const DataView: DataViewConstructor;

// Numeric typed arrays are distinct constructors; Buffer/PackedArray augment these elsewhere.
interface Int8Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: number;
	readonly BYTES_PER_ELEMENT: number;
	[index: number]: number;
	at(index: number): number | undefined;
	map(callback: (this: void, value: number, index: number, array: Int8Array<TArrayBuffer>) => number): Int8Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: number, index: number, array: Int8Array<TArrayBuffer>) => number, thisArg: This): Int8Array<ArrayBuffer>;
	filter(callback: (this: void, value: number, index: number, array: Int8Array<TArrayBuffer>) => boolean): Int8Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: number, index: number, array: Int8Array<TArrayBuffer>) => boolean, thisArg: This): Int8Array<ArrayBuffer>;
	reduce(callback: (previous: number, current: number, index: number, array: Int8Array<TArrayBuffer>) => number): number;
	reduce<U>(callback: (previous: U, current: number, index: number, array: Int8Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: number, end?: number): Int8Array<ArrayBuffer>;
	subarray(start?: number, end?: number): Int8Array<TArrayBuffer>;
	fill(value: number, start?: number, end?: number): this;
	set(source: ArrayLike<number>, offset?: number): void;
	copyWithin(target: number, start: number, end?: number): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<number>;
	values(): ArrayIterator<number>;
	entries(): ArrayIterator<[number, number]>;
	[Symbol.iterator](): ArrayIterator<number>;
}
interface Int8ArrayConstructor {
	readonly BYTES_PER_ELEMENT: number;
	new(length?: number): Int8Array<ArrayBuffer>;
	new(source: ArrayLike<number>): Int8Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: number, length?: number): Int8Array<TArrayBuffer>;
	of(...items: number[]): Int8Array<ArrayBuffer>;
	from(source: ArrayLike<number>): Int8Array<ArrayBuffer>;
}
declare const Int8Array: Int8ArrayConstructor;
interface Uint8Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: number;
	readonly BYTES_PER_ELEMENT: number;
	[index: number]: number;
	at(index: number): number | undefined;
	map(callback: (this: void, value: number, index: number, array: Uint8Array<TArrayBuffer>) => number): Uint8Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: number, index: number, array: Uint8Array<TArrayBuffer>) => number, thisArg: This): Uint8Array<ArrayBuffer>;
	filter(callback: (this: void, value: number, index: number, array: Uint8Array<TArrayBuffer>) => boolean): Uint8Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: number, index: number, array: Uint8Array<TArrayBuffer>) => boolean, thisArg: This): Uint8Array<ArrayBuffer>;
	reduce(callback: (previous: number, current: number, index: number, array: Uint8Array<TArrayBuffer>) => number): number;
	reduce<U>(callback: (previous: U, current: number, index: number, array: Uint8Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: number, end?: number): Uint8Array<ArrayBuffer>;
	subarray(start?: number, end?: number): Uint8Array<TArrayBuffer>;
	fill(value: number, start?: number, end?: number): this;
	set(source: ArrayLike<number>, offset?: number): void;
	copyWithin(target: number, start: number, end?: number): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<number>;
	values(): ArrayIterator<number>;
	entries(): ArrayIterator<[number, number]>;
	[Symbol.iterator](): ArrayIterator<number>;
}
interface Uint8ArrayConstructor {
	readonly BYTES_PER_ELEMENT: number;
	new(length?: number): Uint8Array<ArrayBuffer>;
	new(source: ArrayLike<number>): Uint8Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: number, length?: number): Uint8Array<TArrayBuffer>;
	of(...items: number[]): Uint8Array<ArrayBuffer>;
	from(source: ArrayLike<number>): Uint8Array<ArrayBuffer>;
}
declare const Uint8Array: Uint8ArrayConstructor;
interface Uint8ClampedArray<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: number;
	readonly BYTES_PER_ELEMENT: number;
	[index: number]: number;
	at(index: number): number | undefined;
	map(callback: (this: void, value: number, index: number, array: Uint8ClampedArray<TArrayBuffer>) => number): Uint8ClampedArray<ArrayBuffer>;
	map<This>(callback: (this: This, value: number, index: number, array: Uint8ClampedArray<TArrayBuffer>) => number, thisArg: This): Uint8ClampedArray<ArrayBuffer>;
	filter(callback: (this: void, value: number, index: number, array: Uint8ClampedArray<TArrayBuffer>) => boolean): Uint8ClampedArray<ArrayBuffer>;
	filter<This>(callback: (this: This, value: number, index: number, array: Uint8ClampedArray<TArrayBuffer>) => boolean, thisArg: This): Uint8ClampedArray<ArrayBuffer>;
	reduce(callback: (previous: number, current: number, index: number, array: Uint8ClampedArray<TArrayBuffer>) => number): number;
	reduce<U>(callback: (previous: U, current: number, index: number, array: Uint8ClampedArray<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: number, end?: number): Uint8ClampedArray<ArrayBuffer>;
	subarray(start?: number, end?: number): Uint8ClampedArray<TArrayBuffer>;
	fill(value: number, start?: number, end?: number): this;
	set(source: ArrayLike<number>, offset?: number): void;
	copyWithin(target: number, start: number, end?: number): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<number>;
	values(): ArrayIterator<number>;
	entries(): ArrayIterator<[number, number]>;
	[Symbol.iterator](): ArrayIterator<number>;
}
interface Uint8ClampedArrayConstructor {
	readonly BYTES_PER_ELEMENT: number;
	new(length?: number): Uint8ClampedArray<ArrayBuffer>;
	new(source: ArrayLike<number>): Uint8ClampedArray<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: number, length?: number): Uint8ClampedArray<TArrayBuffer>;
	of(...items: number[]): Uint8ClampedArray<ArrayBuffer>;
	from(source: ArrayLike<number>): Uint8ClampedArray<ArrayBuffer>;
}
declare const Uint8ClampedArray: Uint8ClampedArrayConstructor;
interface Int16Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: number;
	readonly BYTES_PER_ELEMENT: number;
	[index: number]: number;
	at(index: number): number | undefined;
	map(callback: (this: void, value: number, index: number, array: Int16Array<TArrayBuffer>) => number): Int16Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: number, index: number, array: Int16Array<TArrayBuffer>) => number, thisArg: This): Int16Array<ArrayBuffer>;
	filter(callback: (this: void, value: number, index: number, array: Int16Array<TArrayBuffer>) => boolean): Int16Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: number, index: number, array: Int16Array<TArrayBuffer>) => boolean, thisArg: This): Int16Array<ArrayBuffer>;
	reduce(callback: (previous: number, current: number, index: number, array: Int16Array<TArrayBuffer>) => number): number;
	reduce<U>(callback: (previous: U, current: number, index: number, array: Int16Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: number, end?: number): Int16Array<ArrayBuffer>;
	subarray(start?: number, end?: number): Int16Array<TArrayBuffer>;
	fill(value: number, start?: number, end?: number): this;
	set(source: ArrayLike<number>, offset?: number): void;
	copyWithin(target: number, start: number, end?: number): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<number>;
	values(): ArrayIterator<number>;
	entries(): ArrayIterator<[number, number]>;
	[Symbol.iterator](): ArrayIterator<number>;
}
interface Int16ArrayConstructor {
	readonly BYTES_PER_ELEMENT: number;
	new(length?: number): Int16Array<ArrayBuffer>;
	new(source: ArrayLike<number>): Int16Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: number, length?: number): Int16Array<TArrayBuffer>;
	of(...items: number[]): Int16Array<ArrayBuffer>;
	from(source: ArrayLike<number>): Int16Array<ArrayBuffer>;
}
declare const Int16Array: Int16ArrayConstructor;
interface Uint16Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: number;
	readonly BYTES_PER_ELEMENT: number;
	[index: number]: number;
	at(index: number): number | undefined;
	map(callback: (this: void, value: number, index: number, array: Uint16Array<TArrayBuffer>) => number): Uint16Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: number, index: number, array: Uint16Array<TArrayBuffer>) => number, thisArg: This): Uint16Array<ArrayBuffer>;
	filter(callback: (this: void, value: number, index: number, array: Uint16Array<TArrayBuffer>) => boolean): Uint16Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: number, index: number, array: Uint16Array<TArrayBuffer>) => boolean, thisArg: This): Uint16Array<ArrayBuffer>;
	reduce(callback: (previous: number, current: number, index: number, array: Uint16Array<TArrayBuffer>) => number): number;
	reduce<U>(callback: (previous: U, current: number, index: number, array: Uint16Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: number, end?: number): Uint16Array<ArrayBuffer>;
	subarray(start?: number, end?: number): Uint16Array<TArrayBuffer>;
	fill(value: number, start?: number, end?: number): this;
	set(source: ArrayLike<number>, offset?: number): void;
	copyWithin(target: number, start: number, end?: number): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<number>;
	values(): ArrayIterator<number>;
	entries(): ArrayIterator<[number, number]>;
	[Symbol.iterator](): ArrayIterator<number>;
}
interface Uint16ArrayConstructor {
	readonly BYTES_PER_ELEMENT: number;
	new(length?: number): Uint16Array<ArrayBuffer>;
	new(source: ArrayLike<number>): Uint16Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: number, length?: number): Uint16Array<TArrayBuffer>;
	of(...items: number[]): Uint16Array<ArrayBuffer>;
	from(source: ArrayLike<number>): Uint16Array<ArrayBuffer>;
}
declare const Uint16Array: Uint16ArrayConstructor;
interface Int32Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: number;
	readonly BYTES_PER_ELEMENT: number;
	[index: number]: number;
	at(index: number): number | undefined;
	map(callback: (this: void, value: number, index: number, array: Int32Array<TArrayBuffer>) => number): Int32Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: number, index: number, array: Int32Array<TArrayBuffer>) => number, thisArg: This): Int32Array<ArrayBuffer>;
	filter(callback: (this: void, value: number, index: number, array: Int32Array<TArrayBuffer>) => boolean): Int32Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: number, index: number, array: Int32Array<TArrayBuffer>) => boolean, thisArg: This): Int32Array<ArrayBuffer>;
	reduce(callback: (previous: number, current: number, index: number, array: Int32Array<TArrayBuffer>) => number): number;
	reduce<U>(callback: (previous: U, current: number, index: number, array: Int32Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: number, end?: number): Int32Array<ArrayBuffer>;
	subarray(start?: number, end?: number): Int32Array<TArrayBuffer>;
	fill(value: number, start?: number, end?: number): this;
	set(source: ArrayLike<number>, offset?: number): void;
	copyWithin(target: number, start: number, end?: number): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<number>;
	values(): ArrayIterator<number>;
	entries(): ArrayIterator<[number, number]>;
	[Symbol.iterator](): ArrayIterator<number>;
}
interface Int32ArrayConstructor {
	readonly BYTES_PER_ELEMENT: number;
	new(length?: number): Int32Array<ArrayBuffer>;
	new(source: ArrayLike<number>): Int32Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: number, length?: number): Int32Array<TArrayBuffer>;
	of(...items: number[]): Int32Array<ArrayBuffer>;
	from(source: ArrayLike<number>): Int32Array<ArrayBuffer>;
}
declare const Int32Array: Int32ArrayConstructor;
interface Uint32Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: number;
	readonly BYTES_PER_ELEMENT: number;
	[index: number]: number;
	at(index: number): number | undefined;
	map(callback: (this: void, value: number, index: number, array: Uint32Array<TArrayBuffer>) => number): Uint32Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: number, index: number, array: Uint32Array<TArrayBuffer>) => number, thisArg: This): Uint32Array<ArrayBuffer>;
	filter(callback: (this: void, value: number, index: number, array: Uint32Array<TArrayBuffer>) => boolean): Uint32Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: number, index: number, array: Uint32Array<TArrayBuffer>) => boolean, thisArg: This): Uint32Array<ArrayBuffer>;
	reduce(callback: (previous: number, current: number, index: number, array: Uint32Array<TArrayBuffer>) => number): number;
	reduce<U>(callback: (previous: U, current: number, index: number, array: Uint32Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: number, end?: number): Uint32Array<ArrayBuffer>;
	subarray(start?: number, end?: number): Uint32Array<TArrayBuffer>;
	fill(value: number, start?: number, end?: number): this;
	set(source: ArrayLike<number>, offset?: number): void;
	copyWithin(target: number, start: number, end?: number): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<number>;
	values(): ArrayIterator<number>;
	entries(): ArrayIterator<[number, number]>;
	[Symbol.iterator](): ArrayIterator<number>;
}
interface Uint32ArrayConstructor {
	readonly BYTES_PER_ELEMENT: number;
	new(length?: number): Uint32Array<ArrayBuffer>;
	new(source: ArrayLike<number>): Uint32Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: number, length?: number): Uint32Array<TArrayBuffer>;
	of(...items: number[]): Uint32Array<ArrayBuffer>;
	from(source: ArrayLike<number>): Uint32Array<ArrayBuffer>;
}
declare const Uint32Array: Uint32ArrayConstructor;
interface Float32Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: number;
	readonly BYTES_PER_ELEMENT: number;
	[index: number]: number;
	at(index: number): number | undefined;
	map(callback: (this: void, value: number, index: number, array: Float32Array<TArrayBuffer>) => number): Float32Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: number, index: number, array: Float32Array<TArrayBuffer>) => number, thisArg: This): Float32Array<ArrayBuffer>;
	filter(callback: (this: void, value: number, index: number, array: Float32Array<TArrayBuffer>) => boolean): Float32Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: number, index: number, array: Float32Array<TArrayBuffer>) => boolean, thisArg: This): Float32Array<ArrayBuffer>;
	reduce(callback: (previous: number, current: number, index: number, array: Float32Array<TArrayBuffer>) => number): number;
	reduce<U>(callback: (previous: U, current: number, index: number, array: Float32Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: number, end?: number): Float32Array<ArrayBuffer>;
	subarray(start?: number, end?: number): Float32Array<TArrayBuffer>;
	fill(value: number, start?: number, end?: number): this;
	set(source: ArrayLike<number>, offset?: number): void;
	copyWithin(target: number, start: number, end?: number): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<number>;
	values(): ArrayIterator<number>;
	entries(): ArrayIterator<[number, number]>;
	[Symbol.iterator](): ArrayIterator<number>;
}
interface Float32ArrayConstructor {
	readonly BYTES_PER_ELEMENT: number;
	new(length?: number): Float32Array<ArrayBuffer>;
	new(source: ArrayLike<number>): Float32Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: number, length?: number): Float32Array<TArrayBuffer>;
	of(...items: number[]): Float32Array<ArrayBuffer>;
	from(source: ArrayLike<number>): Float32Array<ArrayBuffer>;
}
declare const Float32Array: Float32ArrayConstructor;
interface Float64Array<TArrayBuffer extends ArrayBufferLike = ArrayBufferLike> extends ArrayBufferView<TArrayBuffer> {
	readonly length: number;
	readonly BYTES_PER_ELEMENT: number;
	[index: number]: number;
	at(index: number): number | undefined;
	map(callback: (this: void, value: number, index: number, array: Float64Array<TArrayBuffer>) => number): Float64Array<ArrayBuffer>;
	map<This>(callback: (this: This, value: number, index: number, array: Float64Array<TArrayBuffer>) => number, thisArg: This): Float64Array<ArrayBuffer>;
	filter(callback: (this: void, value: number, index: number, array: Float64Array<TArrayBuffer>) => boolean): Float64Array<ArrayBuffer>;
	filter<This>(callback: (this: This, value: number, index: number, array: Float64Array<TArrayBuffer>) => boolean, thisArg: This): Float64Array<ArrayBuffer>;
	reduce(callback: (previous: number, current: number, index: number, array: Float64Array<TArrayBuffer>) => number): number;
	reduce<U>(callback: (previous: U, current: number, index: number, array: Float64Array<TArrayBuffer>) => U, initialValue: U): U;
	slice(start?: number, end?: number): Float64Array<ArrayBuffer>;
	subarray(start?: number, end?: number): Float64Array<TArrayBuffer>;
	fill(value: number, start?: number, end?: number): this;
	set(source: ArrayLike<number>, offset?: number): void;
	copyWithin(target: number, start: number, end?: number): this;
	reverse(): this;
	join(separator?: string): string;
	toString(): string;
	keys(): ArrayIterator<number>;
	values(): ArrayIterator<number>;
	entries(): ArrayIterator<[number, number]>;
	[Symbol.iterator](): ArrayIterator<number>;
}
interface Float64ArrayConstructor {
	readonly BYTES_PER_ELEMENT: number;
	new(length?: number): Float64Array<ArrayBuffer>;
	new(source: ArrayLike<number>): Float64Array<ArrayBuffer>;
	new<TArrayBuffer extends ArrayBufferLike>(buffer: TArrayBuffer, byteOffset?: number, length?: number): Float64Array<TArrayBuffer>;
	of(...items: number[]): Float64Array<ArrayBuffer>;
	from(source: ArrayLike<number>): Float64Array<ArrayBuffer>;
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
