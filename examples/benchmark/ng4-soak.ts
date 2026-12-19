// SilicTS NG4 ready-await and timer soak. Project license not selected.
import { state } from '@silicts/core';
import { timer } from '@silicts/system';

const phase = state(0);

async function stream(): Promise<void> {
	// The kit snapshots this suspended generation, resets it and verifies
	// the initial state before the replacement enters the same callback.
	phase.value = await 1;
	console.log('NG4 pending');
	await new Promise<void>(resolve => setTimeout(resolve, 3000));
	if (phase.value !== 1) throw new Error('stale NG4 callback');

	console.log('NG4 active');
	const start = timer.getMicroseconds();
	let last = 0;
	let batches = 0;
	while (true) {
		let sum: int = 0;
		for (let i = 0; i < 16384; i++) sum += await int(i);
		if (sum !== 134209536) throw new Error('NG4 checksum');
		await new Promise<void>(resolve => setTimeout(resolve, 2));
		batches++;
		const elapsed = int(timer.getMicroseconds() - start);
		// Leave a second of margin for the independent host clock.
		if (elapsed >= 601000000) {
			phase.value = 2;
			console.log('NG4 finished', batches, elapsed);
			return;
		}
		if (elapsed - last >= 5000000) {
			console.log('NG4 progress', batches, elapsed);
			last = elapsed;
		}
	}
}

console.log('NG4 mounted');
setTimeout(stream, 3000);
