// SilicTS NG3 deterministic startup and bounded event loop. Project license not selected.
export function ready(): void {
	const table: int[] = [1, 3, 5, 7];
	let checksum: int = 0;
	for (let i: int = 0; i < 4096; i++) checksum += table[i & 3];
	console.log('NG3 ready', checksum);
}

export function spin(): void {
	// Longer than the writer's 20 ms maximum delay. A missed notification
	// must fail the trial without leaving the owner stuck in an endless loop.
	let checksum: int = 0;
	for (let i: int = 0; i < 4000000; i++) checksum ^= i;
	console.error('NG3 missed notification', checksum);
}
