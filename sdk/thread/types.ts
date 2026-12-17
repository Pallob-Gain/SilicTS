// SilicTS real-thread contracts. Project license not yet selected.
import type { Buffer } from '@silicts/buffer';

/** Leaf values a shared payload may contain. Each read of a byte or Date leaf returns its own copy. */
export type SharedScalar<N extends NativeNumeric = f32> = undefined | null | boolean | N | string | Date | Buffer | Uint8Array | PackedArray<N>;
/**
 * Plain data sent across the thread boundary: scalars, bytes and Dates, nested in arrays and plain
 * objects. Arrays and objects are frozen once into one immutable block that receivers share.
 */
export type SharedValue<N extends NativeNumeric = f32> = SharedScalar<N> | readonly SharedValue<N>[] | { readonly [key: string]: SharedValue<N> };
// A concrete union lets the checker prove the identity branch of SharedData
// and Frozen before resolving their recursive object cases. Each arm keeps
// one invariant element kind, including the two target-sized aliases.
type SharedPacked =
	| PackedArray<u8> | PackedArray<u16> | PackedArray<u32> | PackedArray<u64>
	| PackedArray<i8> | PackedArray<i16> | PackedArray<i32> | PackedArray<i64>
	| PackedArray<usize> | PackedArray<isize> | PackedArray<f32> | PackedArray<f64>;
/**
 * The plain-data form of T, which T is assignable to when it is shared data, including interfaces,
 * tuples and received Frozen values. Functions, Map/Set, class instances with methods and
 * capabilities map to never, so passing them fails to type-check. The runtime also rejects class
 * instances, accessors and cycles. The sender keeps its own value: sending freezes a snapshot.
 */
export type SharedData<T> = T extends NativeNumeric | SharedPacked ? T
	: T extends SharedScalar<infer N> ? T
	: T extends (...args: never[]) => infer R ? never
	: T extends object ? { readonly [K in keyof T]: SharedData<T[K]> }
	: never;
/**
 * Received thread data. Arrays and plain objects are frozen once when sent; every receiver reads
 * that one block in place without copying, so they are deeply read-only. To change one, build a
 * new value (spread or copy the parts you keep) and send or write that. Sending a received value
 * again shares its block. Byte and Date leaves are returned as fresh copies on each read.
 */
export type Frozen<T> = T extends NativeNumeric | SharedPacked ? T
	: T extends SharedScalar<infer N> ? T
	: T extends (...args: never[]) => infer R ? never
	: T extends object ? { readonly [K in keyof T]: Frozen<T[K]> }
	: T;
/** A worker entry's result: void, shared data, or a Promise of either. */
export type ThreadReturn<T> = T extends PromiseLike<infer R> ? PromiseLike<SharedData<R> | void>
	: T extends void ? T : SharedData<T>;
export type ThreadCore = 'auto' | 0 | 1;
export type ThreadPriority = 0 | 1 | 2;
export interface ThreadOptions {
	core?: ThreadCore;
	priority?: ThreadPriority;
}
export interface QueueOptions { capacity: int }

/** Trusted runtime identity. It is never a native pointer or application number. */
export interface NativeThreadHandle<T = void> {
	readonly __threadHandle: unique symbol;
	/** Compile-time payload identity; no additional native data or field. */
	readonly __threadData: (value: T) => T;
}
