// uVM imported helper used by the native compilation example. No license selected.
export function checksum(iterations: number): number {
	let index = 0;
	let value = 0;
	while (index < iterations) {
		value = (value + index * 17) % 65521;
		index++;
	}
	return value;
}
