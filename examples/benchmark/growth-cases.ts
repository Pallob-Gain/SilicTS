// SilicTS Map growth workloads. Project license not selected.
// Shared by the time control and the memory control. Keys are sparse, so the
// compiler cannot tell the runtime how many rows a loop will insert.

/** Keys in an order that changes every round. */
export function keys(size: int, round: int): int[] {
	const list: int[] = [];
	for (let i = 0; i < size; i++) list.push(((i * 37 + round) & (size - 1)) * 7919 + 1000003);
	return list;
}

export function names(list: int[]): string[] {
	const texts: string[] = [];
	for (let i = 0; i < list.length; i++) texts.push('sensor-' + list[i]);
	return texts;
}

/** 16-byte rows. */
export function fillWords(map: Map<int, int>, list: int[]): void {
	for (let i = 0; i < list.length; i++) map.set(list[i], i);
}

/** 24-byte rows. */
export function fillDoubles(map: Map<int, f64>, list: int[]): void {
	for (let i = 0; i < list.length; i++) map.set(list[i], i / 2.0);
}

/** General rows that own their keys. */
export function fillNames(map: Map<string, int>, list: string[]): void {
	for (let i = 0; i < list.length; i++) map.set(list[i], i);
}
