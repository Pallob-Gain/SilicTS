// SilicTS explicit real threads and synchronized storage. Project license not yet selected.
import * as native from './native';
import type { Frozen, NativeThreadHandle, QueueOptions, SharedData, ThreadOptions, ThreadReturn } from './types';
export type { Frozen, QueueOptions, SharedData, SharedScalar, SharedValue, ThreadCore, ThreadOptions, ThreadPriority, ThreadReturn } from './types';

function timeout(value: number): number {
	if (!Number.isFinite(value) || value % 1 !== 0 || value < -1 || value > 2147483647)
		throw new Error('Thread timeout must be -1 (wait indefinitely) or 0..2147483647 milliseconds');
	return value;
}
// Literal assertions at a call site are not a runtime check.
function validateScheduling(core: number, priority: number): void {
	if (core !== -1 && core !== 0 && core !== 1) throw new Error('Thread core must be auto, 0 or 1');
	if (priority !== 0 && priority !== 1 && priority !== 2) throw new Error('Invalid thread priority');
}
function completed(value: boolean): asserts value {
	if (!value) throw new Error('Thread operation timed out or the channel was closed');
}

/** A running real thread. join() never blocks the caller's async scheduler. */
export class ThreadResult<T> {
	constructor(private handle: NativeThreadHandle<T>) {}
	/** The returned arrays and objects arrive frozen: read-only and shared without copying. */
	async join(): Promise<Frozen<T>> { return await native.join(this.handle); }
	/** Request cooperative cancellation and wake blocked native waits. */
	requestStop(): void { native.requestStop(this.handle); }
}

export class Thread {
	static readonly Priority = { low: 0 as const, normal: 1 as const, high: 2 as const };
	/** The result crosses to the joining owner, so it must be plain data (or void). */
	static spawn<T>(callback: () => T & ThreadReturn<T>, options: ThreadOptions = {}): ThreadResult<Awaited<T>> {
		const core = options.core === undefined || options.core === 'auto' ? -1 : options.core;
		const priority = options.priority === undefined ? 1 : options.priority;
		validateScheduling(core, priority);
		return new ThreadResult<Awaited<T>>(native.spawn<T>(callback, core, priority));
	}
	/** Block only this real thread; its own async jobs also wait until this returns. */
	static sleep(milliseconds: number): void {
		if (!Number.isFinite(milliseconds) || milliseconds % 1 !== 0 || milliseconds < 0 || milliseconds > 2147483647)
			throw new Error('Thread sleep must be an integer in 0..2147483647 milliseconds');
		native.sleep(milliseconds);
	}
	/** OS scheduling hint; unlike scheduler.yield(), this does not service platform work. */
	static yield(): void { native.yieldThread(); }
	static shouldStop(): boolean { return native.shouldStop(); }
}

/**
 * .value/read/write synchronize individual operations; update protects the whole change.
 * T is plain data (scalars, bytes, Dates, arrays and objects of them). A write freezes one
 * snapshot that every read shares in place, so reads are cheap and read-only: change a
 * structure by writing a new value, or by returning one from update().
 */
export class Shared<T> {
	private handle: NativeThreadHandle<T>;
	constructor(value: SharedData<T>) { this.handle = native.sharedCreate<T>(value); }
	get value(): Frozen<T> { return this.read(); }
	set value(value: SharedData<T>) { this.write(value); }
	read(): Frozen<T> { return native.sharedRead(this.handle); }
	write(value: SharedData<T>): void { native.sharedWrite(this.handle, value); }
	/** Synchronous callback only. Returns the newly stored value. */
	update(callback: (value: Frozen<T>) => SharedData<T>): Frozen<T> {
		completed(native.sharedLock(this.handle, -1));
		try {
			const value = callback(this.read());
			this.write(value);
			return this.read();
		} finally { native.sharedUnlock(this.handle); }
	}
}

/** A Promise result maps to never: the lock must not be held across an await. */
type Synchronous<T> = T extends PromiseLike<infer R> ? never : T;

/** Mutexes protect explicitly shared data; an ordinary variable stays thread-local. */
export class Mutex {
	private handle: NativeThreadHandle;
	constructor() { this.handle = native.mutexCreate(); }
	lock(timeoutMs = -1): void { completed(native.mutexLock(this.handle, timeout(timeoutMs))); }
	unlock(): void { native.mutexUnlock(this.handle); }
	/** Keep the callback synchronous; the lock is released on ordinary throws/returns. */
	withLock<T>(callback: () => T & Synchronous<T>, timeoutMs = -1): T {
		this.lock(timeoutMs);
		try { return callback(); } finally { this.unlock(); }
	}
}

/**
 * One retained pending notification. Repeated notifications coalesce.
 * wait() blocks its thread; on the main thread use `await next()`, which never blocks.
 */
export class Notify {
	private handle: NativeThreadHandle;
	constructor() { this.handle = native.notifyCreate(); }
	notify(): void { native.notify(this.handle); }
	wait(timeoutMs = -1): void { completed(native.notifyWait(this.handle, timeout(timeoutMs))); }
	/** Resolves at the next notification, consuming it, while this thread keeps running. */
	next(): Promise<void> { return native.notifyNext(this.handle); }
}

/**
 * Latest-value mailbox. signal replaces the unread value; wait or next consumes it once.
 * wait() blocks its thread; on the main thread use `await next()`, which never blocks.
 */
export class Signal<T> {
	private handle: NativeThreadHandle<T>;
	constructor() { this.handle = native.signalCreate<T>(); }
	signal(value: SharedData<T>): void { native.signal(this.handle, value); }
	/** The received value is frozen: read-only and shared without copying. */
	wait(timeoutMs = -1): Frozen<T> {
		const result = native.signalWait(this.handle, timeout(timeoutMs));
		completed(result[0]); return result[1];
	}
	/** Resolves with the next signalled value (frozen) while this thread keeps running. */
	next(): Promise<Frozen<T>> { return native.signalNext(this.handle); }
}

/**
 * Bounded FIFO. push() blocks when full and pop() when empty. On the main thread
 * use `await send()` and `await receive()`, which wait without blocking it.
 */
export class SignalQueue<T> {
	private handle: NativeThreadHandle<T>;
	constructor(options: QueueOptions) {
		if (!Number.isFinite(options.capacity) || options.capacity % 1 !== 0 || options.capacity < 1 || options.capacity > 256)
			throw new Error('SignalQueue capacity must be an integer in 1..256');
		this.handle = native.queueCreate<T>(options.capacity);
	}
	static create<T>(options: QueueOptions): SignalQueue<T> { return new SignalQueue<T>(options); }
	push(value: SharedData<T>, timeoutMs = -1): void { completed(native.queuePush(this.handle, value, timeout(timeoutMs))); }
	/** The received value is frozen: read-only and shared without copying. */
	pop(timeoutMs = -1): Frozen<T> {
		const result = native.queuePop(this.handle, timeout(timeoutMs));
		completed(result[0]); return result[1];
	}
	/** Resolves once the value is queued, waiting for room; rejects if the queue is closed. */
	send(value: SharedData<T>): Promise<void> { return native.queueSend(this.handle, value); }
	/** Resolves with the next message (frozen); rejects once the queue is closed and empty. */
	receive(): Promise<Frozen<T>> { return native.queueReceive(this.handle); }
	/** Wake waiters; remaining queued messages can still be drained. */
	close(): void { native.queueClose(this.handle); }
}
