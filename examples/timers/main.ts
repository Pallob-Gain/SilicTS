// SilicTS asynchronous timers and clocks example. No project license selected.
import { timer } from '@silicts/system';

async function pause(milliseconds: number): Promise<void> {
	await new Promise<void>(resolve => setTimeout(resolve, milliseconds));
}

console.log('Started:', new Date().toISOString());
const started = timer.getMicroseconds();

const cancelled = setTimeout(() => console.error('This timeout should not run'), 100);
clearTimeout(cancelled);

let ticks = 0;
const interval = setInterval(() => {
	ticks++;
	console.log('Interval tick:', ticks);
	if (ticks === 3) clearInterval(interval);
}, 100);

async function work(): Promise<void> {
	try {
		console.log('Waiting without blocking other callbacks');
		await pause(400);
		console.log('Elapsed microseconds:', timer.getMicroseconds() - started);
	} finally {
		await pause(10);
		console.log('Async cleanup complete');
	}
}

await work();
console.log('Finished:', Date.now());
