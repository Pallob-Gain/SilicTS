// uVM system capabilities. Project license not yet selected.
export interface WatchdogOptions {
	/** Whole milliseconds from 1 through 1073741823. */
	timeoutMs: number;
}

/** Opaque identity for one running application watchdog. */
export interface Watchdog {
	readonly __uvmWatchdog: unique symbol;
	/** Explicitly report application progress. Yielding does not feed the WDT. */
	feed(): void;
	/** Restore the host's default monitoring. The handle is invalid afterwards. */
	stop(): void;
}
