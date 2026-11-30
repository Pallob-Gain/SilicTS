// SilicTS proven-integer benchmark kernels. Project license not yet selected.
import { scheduler } from '@silicts/system';

// The runtime branch selects a bounded seed, so every intermediate fits u32.
// The public type remains number: integer lowering must prove the range itself.
export function checksum32(alternate: boolean): number {
	let value = alternate ? 23 : 17;
	for (let i = 0; i < 20000; i++) {
		value = (value * 17 + i) % 65521;
	}
	return value;
}

export function yieldingChecksum32(alternate: boolean): number {
	let value = alternate ? 23 : 17;
	for (let i = 0; i < 20000; i++) {
		value = (value * 17 + i) % 65521;
		if (i % 1000 === 0) scheduler.yield();
	}
	return value;
}
