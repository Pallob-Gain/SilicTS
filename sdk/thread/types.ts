// SilicTS real-thread contracts. Project license not yet selected.
import type { Buffer } from '@silicts/buffer';

/** Shared payloads are copied at the boundary; ordinary objects are not shared. */
export type SharedValue = undefined | null | boolean | number | string | Buffer | Uint8Array | PackedArray<NativeNumeric>;
export type ThreadCore = 'auto' | 0 | 1;
export type ThreadPriority = 0 | 1 | 2;
export interface ThreadOptions {
	core?: ThreadCore;
	priority?: ThreadPriority;
}
export interface QueueOptions { capacity: number }

/** Trusted runtime identity. It is never a native pointer or application number. */
export interface NativeThreadHandle { readonly __threadHandle: unique symbol }
