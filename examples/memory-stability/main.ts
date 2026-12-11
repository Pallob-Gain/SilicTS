// SilicTS owner-thread cycle collection stress. Project license not selected.
// Headless: no GUI, networking, filesystem or application worker threads.
import { scheduler, timer } from '@silicts/system';

class Sample {
	payload: Uint8Array;
	read: () => number;

	constructor(value: number) {
		const payload = new Uint8Array(64);
		payload[0] = value % 251;
		this.payload = payload;
		// Sample -> callback -> captured receiver -> Sample is a reference cycle.
		this.read = () => this.payload[0];
	}
}

function createAndRelease(value: number): number {
	const sample = new Sample(value);
	const result = sample.read();
	if (result !== value % 251) throw new Error('Transient cycle data changed');
	return result;
}

async function stress(): Promise<void> {
	const retained = new Sample(73);
	let heartbeats = 0;
	const heartbeat = setInterval(() => {
		if (retained.read() !== 73) throw new Error('Timer root was reclaimed');
		heartbeats++;
	}, 10);
	const started = timer.getMicroseconds();
	let checksum = 0;
	for (let index = 0; index < 20000; index++) {
		checksum += createAndRelease(index);
		if (index % 64 === 0) scheduler.yield();
		if ((index + 1) % 1000 === 0) {
			// Suspension retains both local data and the repeating timer callback.
			await new Promise<void>(resolve => setTimeout(resolve, 1));
			if (retained.read() !== 73) throw new Error('Await root was reclaimed');
			console.log('Memory stress cycles:', index + 1, 'checksum:', checksum);
		}
	}
	await new Promise<void>(resolve => setTimeout(resolve, 25));
	clearInterval(heartbeat);
	if (heartbeats === 0 || retained.read() !== 73) throw new Error('Live-root check failed');
	console.log('Memory stress passed:', 20000, 'cycles;', heartbeats, 'timer callbacks; checksum:', checksum);
	console.log('Elapsed microseconds:', timer.getMicroseconds() - started);
}

console.log('Memory stability stress started');
await stress();
scheduler.yield();
console.log('Memory stability stress complete');
