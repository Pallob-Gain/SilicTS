// uVM executable RMT symbol helper. Project license not yet selected.
/** Pack two levels and 15-bit tick durations into the ESP32 RMT symbol format. */
export function symbol(level0: boolean, duration0: number, level1: boolean, duration1: number): number {
	if (duration0 < 1 || duration0 > 32767 || duration0 % 1 !== 0 ||
		duration1 < 1 || duration1 > 32767 || duration1 % 1 !== 0) {
		throw new Error('RMT durations must be integers from 1 to 32767 ticks');
	}
	return duration0 + (level0 ? 32768 : 0) + duration1 * 65536 + (level1 ? 2147483648 : 0);
}
