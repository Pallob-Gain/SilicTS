// SilicTS numeric benchmark kernels. Project license not yet selected.
import { scheduler } from '@silicts/system';

// Keep the recurrence, number semantics, and yield locations identical to library.cpp.
// The seed arrives at runtime and each result depends on the preceding iteration.
export function checksum(seed: number, iterations: number): number {
	let value = seed;
	for (let i = 0; i < iterations; i++) {
		value = (value * 17 + i) % 65521;
	}
	return value;
}

export function yieldingChecksum(seed: number, iterations: number, every: number): number {
	let value = seed;
	for (let i = 0; i < iterations; i++) {
		value = (value * 17 + i) % 65521;
		if (i % every === 0) scheduler.yield();
	}
	return value;
}
