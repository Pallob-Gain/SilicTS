// SilicTS native thread boundary. Project license not yet selected.
import type { Frozen, SharedData, NativeThreadHandle } from './types';

export function spawn<T>(callback: () => T, core: number, priority: number): NativeThreadHandle<Awaited<T>>;
export function join<T>(handle: NativeThreadHandle<T>): Promise<Frozen<T>>;
export function requestStop<T>(handle: NativeThreadHandle<T>): void;
export function shouldStop(): boolean;
export function sleep(milliseconds: number): void;
export function yieldThread(): void;
// Payloads are validated and copied by the runtime: plain data only.
export function sharedCreate<T>(value: SharedData<T>): NativeThreadHandle<T>;
export function sharedRead<T>(handle: NativeThreadHandle<T>): Frozen<T>;
export function sharedWrite<T>(handle: NativeThreadHandle<T>, value: SharedData<T>): void;
export function sharedLock<T>(handle: NativeThreadHandle<T>, timeoutMs: number): boolean;
export function sharedUnlock<T>(handle: NativeThreadHandle<T>): void;
export function mutexCreate(): NativeThreadHandle;
export function mutexLock(handle: NativeThreadHandle, timeoutMs: number): boolean;
export function mutexUnlock(handle: NativeThreadHandle): void;
export function notifyCreate(): NativeThreadHandle;
export function notify(handle: NativeThreadHandle): void;
export function notifyWait(handle: NativeThreadHandle, timeoutMs: number): boolean;
export function signalCreate<T>(): NativeThreadHandle<T>;
export function signal<T>(handle: NativeThreadHandle<T>, value: SharedData<T>): void;
export function signalWait<T>(handle: NativeThreadHandle<T>, timeoutMs: number): [false, undefined] | [true, Frozen<T>];
export function queueCreate<T>(capacity: number): NativeThreadHandle<T>;
export function queuePush<T>(handle: NativeThreadHandle<T>, value: SharedData<T>, timeoutMs: number): boolean;
export function queuePop<T>(handle: NativeThreadHandle<T>, timeoutMs: number): [false, undefined] | [true, Frozen<T>];
export function queueClose<T>(handle: NativeThreadHandle<T>): void;
// Promise forms: they settle on the caller's scheduler and never block its thread.
export function notifyNext(handle: NativeThreadHandle): Promise<void>;
export function signalNext<T>(handle: NativeThreadHandle<T>): Promise<Frozen<T>>;
export function queueReceive<T>(handle: NativeThreadHandle<T>): Promise<Frozen<T>>;
export function queueSend<T>(handle: NativeThreadHandle<T>, value: SharedData<T>): Promise<void>;
