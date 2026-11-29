// SilicTS explicit real threads and synchronized storage. Project license not yet selected.
import * as native from './native';
import type { NativeThreadHandle, QueueOptions, SharedValue, ThreadOptions } from './types';
export type { QueueOptions, SharedValue, ThreadCore, ThreadOptions, ThreadPriority } from './types';

function timeout(value: number): number {
	if (!Number.isFinite(value) || value % 1 !== 0 || value < -1 || value > 2147483647)
		throw new Error('Thread timeout must be -1 (wait indefinitely) or 0..2147483647 milliseconds');
	return value;
}
function completed(value: boolean): void {
	if (!value) throw new Error('Thread operation timed out or the channel was closed');
}

/** A running real thread. join() never blocks the caller's async scheduler. */
export class ThreadResult<T> {
	constructor(private handle: NativeThreadHandle) {}
	async join(): Promise<T> { return await native.join(this.handle) as T; }
	/** Request cooperative cancellation and wake blocked native waits. */
	requestStop(): void { native.requestStop(this.handle); }
}

export class Thread {
	static readonly Priority = { low: 0 as const, normal: 1 as const, high: 2 as const };
	static spawn<T extends SharedValue | void | Promise<SharedValue | void>>(callback: () => T, options: ThreadOptions = {}): ThreadResult<Awaited<T>> {
		const core = options.core === undefined || options.core === 'auto' ? -1 : options.core;
		const priority = options.priority === undefined ? 1 : options.priority;
		if (core !== -1 && core !== 0 && core !== 1) throw new Error('Thread core must be auto, 0 or 1');
		if (priority !== 0 && priority !== 1 && priority !== 2) throw new Error('Invalid thread priority');
		return new ThreadResult<Awaited<T>>(native.spawn(callback, core, priority));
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

/** .value/read/write synchronize individual operations; update protects the whole change. */
export class Shared<T extends SharedValue> {
	private handle: NativeThreadHandle;
	constructor(value: T) { this.handle = native.sharedCreate(value); }
	get value(): T { return this.read(); }
	set value(value: T) { this.write(value); }
	read(): T { return native.sharedRead(this.handle) as T; }
	write(value: T): void { native.sharedWrite(this.handle, value); }
	/** Synchronous callback only. Returns the newly stored value. */
	update(callback: (value: T) => T): T {
		completed(native.sharedLock(this.handle, -1));
		try {
			const value = callback(this.read());
			this.write(value);
			return value;
		} finally { native.sharedUnlock(this.handle); }
	}
}

/** Mutexes protect explicitly shared data; an ordinary variable stays thread-local. */
export class Mutex {
	private handle: NativeThreadHandle;
	constructor() { this.handle = native.mutexCreate(); }
	lock(timeoutMs = -1): void { completed(native.mutexLock(this.handle, timeout(timeoutMs))); }
	unlock(): void { native.mutexUnlock(this.handle); }
	/** Keep the callback synchronous; the lock is released on ordinary throws/returns. */
	withLock<T extends SharedValue | void>(callback: () => T, timeoutMs = -1): T {
		this.lock(timeoutMs);
		try { return callback(); } finally { this.unlock(); }
	}
}

/** One retained pending notification. Repeated notifications coalesce. */
export class Notify {
	private handle: NativeThreadHandle;
	constructor() { this.handle = native.notifyCreate(); }
	notify(): void { native.notify(this.handle); }
	wait(timeoutMs = -1): void { completed(native.notifyWait(this.handle, timeout(timeoutMs))); }
}

/** Latest-value mailbox. signal replaces the unread value; wait consumes it once. */
export class Signal<T extends SharedValue> {
	private handle: NativeThreadHandle;
	constructor() { this.handle = native.signalCreate(); }
	signal(value: T): void { native.signal(this.handle, value); }
	wait(timeoutMs = -1): T {
		const result = native.signalWait(this.handle, timeout(timeoutMs));
		completed(result[0]); return result[1] as T;
	}
}

/** Bounded FIFO. Producers block when full; consumers block when empty. */
export class SignalQueue<T extends SharedValue> {
	private handle: NativeThreadHandle;
	constructor(options: QueueOptions) {
		if (!Number.isFinite(options.capacity) || options.capacity % 1 !== 0 || options.capacity < 1 || options.capacity > 256)
			throw new Error('SignalQueue capacity must be an integer in 1..256');
		this.handle = native.queueCreate(options.capacity);
	}
	static create<T extends SharedValue>(options: QueueOptions): SignalQueue<T> { return new SignalQueue<T>(options); }
	push(value: T, timeoutMs = -1): void { completed(native.queuePush(this.handle, value, timeout(timeoutMs))); }
	pop(timeoutMs = -1): T {
		const result = native.queuePop(this.handle, timeout(timeoutMs));
		completed(result[0]); return result[1] as T;
	}
	/** Wake waiters; remaining queued messages can still be drained. */
	close(): void { native.queueClose(this.handle); }
}
