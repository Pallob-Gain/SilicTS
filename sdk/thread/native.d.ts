// SilicTS native thread boundary. Project license not yet selected.
import type { NativeThreadHandle } from './types';

export function spawn(callback: () => unknown, core: number, priority: number): NativeThreadHandle;
export function join(handle: NativeThreadHandle): Promise<unknown>;
export function requestStop(handle: NativeThreadHandle): void;
export function shouldStop(): boolean;
export function sleep(milliseconds: number): void;
export function yieldThread(): void;
// Payloads are validated and copied by the runtime: plain data only.
export function sharedCreate(value: unknown): NativeThreadHandle;
export function sharedRead(handle: NativeThreadHandle): unknown;
export function sharedWrite(handle: NativeThreadHandle, value: unknown): void;
export function sharedLock(handle: NativeThreadHandle, timeoutMs: number): boolean;
export function sharedUnlock(handle: NativeThreadHandle): void;
export function mutexCreate(): NativeThreadHandle;
export function mutexLock(handle: NativeThreadHandle, timeoutMs: number): boolean;
export function mutexUnlock(handle: NativeThreadHandle): void;
export function notifyCreate(): NativeThreadHandle;
export function notify(handle: NativeThreadHandle): void;
export function notifyWait(handle: NativeThreadHandle, timeoutMs: number): boolean;
export function signalCreate(): NativeThreadHandle;
export function signal(handle: NativeThreadHandle, value: unknown): void;
export function signalWait(handle: NativeThreadHandle, timeoutMs: number): [boolean, unknown];
export function queueCreate(capacity: number): NativeThreadHandle;
export function queuePush(handle: NativeThreadHandle, value: unknown, timeoutMs: number): boolean;
export function queuePop(handle: NativeThreadHandle, timeoutMs: number): [boolean, unknown];
export function queueClose(handle: NativeThreadHandle): void;
// Promise forms: they settle on the caller's scheduler and never block its thread.
export function notifyNext(handle: NativeThreadHandle): Promise<void>;
export function signalNext(handle: NativeThreadHandle): Promise<unknown>;
export function queueReceive(handle: NativeThreadHandle): Promise<unknown>;
export function queueSend(handle: NativeThreadHandle, value: unknown): Promise<void>;
