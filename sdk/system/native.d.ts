// uVM system native contracts. Project license not yet selected.
import type { Watchdog, WatchdogOptions } from './types';

export function yieldExecution(): void;
export function start(options: WatchdogOptions): Watchdog;
export function feed(watchdog: Watchdog): void;
export function stop(watchdog: Watchdog): void;
export function getMicroseconds(): number;
