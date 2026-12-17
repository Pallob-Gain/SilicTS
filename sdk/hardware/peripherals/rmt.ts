// uVM executable RMT symbol helper. Project license not yet selected.
/** Pack two levels and 15-bit tick durations into the ESP32 RMT symbol format. */
export function symbol(level0: boolean, duration0: int, level1: boolean, duration1: int): u32 {
	if (duration0 < 1 || duration0 > 32767 ||
		duration1 < 1 || duration1 > 32767) {
		throw new Error('RMT durations must be integers from 1 to 32767 ticks');
	}
	return u32(duration0 + (level0 ? 32768 : 0)) | (u32(duration1 + (level1 ? 32768 : 0)) << 16);
}
