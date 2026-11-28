// uVM executable system SDK. Project license not yet selected.
import { yieldExecution, start, feed, stop, getMicroseconds } from './native';

export type { Watchdog, WatchdogOptions } from './types';

/** Give the platform scheduler a chance to run without feeding any watchdog. */
export function yieldToHost(): void {
	yieldExecution();
}

export const scheduler = { yield: yieldToHost };
export const watchdog = { start, feed, stop };
/** Monotonic microseconds, independent of changes to the wall clock. */
export const timer = { getMicroseconds };
