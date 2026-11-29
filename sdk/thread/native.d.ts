// SilicTS native thread boundary. Project license not yet selected.
import type { NativeThreadHandle, SharedValue } from './types';

export function spawn(callback: () => unknown, core: number, priority: number): NativeThreadHandle;
export function join(handle: NativeThreadHandle): Promise<unknown>;
export function requestStop(handle: NativeThreadHandle): void;
export function shouldStop(): boolean;
export function sleep(milliseconds: number): void;
export function yieldThread(): void;
export function sharedCreate(value: SharedValue): NativeThreadHandle;
export function sharedRead(handle: NativeThreadHandle): SharedValue;
export function sharedWrite(handle: NativeThreadHandle, value: SharedValue): void;
export function sharedLock(handle: NativeThreadHandle, timeoutMs: number): boolean;
export function sharedUnlock(handle: NativeThreadHandle): void;
export function mutexCreate(): NativeThreadHandle;
export function mutexLock(handle: NativeThreadHandle, timeoutMs: number): boolean;
export function mutexUnlock(handle: NativeThreadHandle): void;
export function notifyCreate(): NativeThreadHandle;
export function notify(handle: NativeThreadHandle): void;
export function notifyWait(handle: NativeThreadHandle, timeoutMs: number): boolean;
export function signalCreate(): NativeThreadHandle;
export function signal(handle: NativeThreadHandle, value: SharedValue): void;
export function signalWait(handle: NativeThreadHandle, timeoutMs: number): [boolean, SharedValue];
export function queueCreate(capacity: number): NativeThreadHandle;
export function queuePush(handle: NativeThreadHandle, value: SharedValue, timeoutMs: number): boolean;
export function queuePop(handle: NativeThreadHandle, timeoutMs: number): [boolean, SharedValue];
export function queueClose(handle: NativeThreadHandle): void;
