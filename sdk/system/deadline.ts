// SilicTS monotonic network deadlines. Project license not selected.
import { timer } from './index';

// A positive remainder must never become a zero (unlimited) socket timeout.
export function remainingMilliseconds(deadline: number): number {
	const now = timer.getMicroseconds();
	if (deadline <= now) return 0;
	const us = deadline - now;
	if (us >= 2147483647000) return 2147483647;
	return Math.ceil(us / 1000);
}
