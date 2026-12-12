// SilicTS async iteration latency and throughput. Project license not selected.
import { timer } from '@silicts/system';

let round = 0;
function report(name: string, elapsed: number, operations: number): void {
	console.log('BENCH ' + round + ' ' + name + ' ' + Math.round(elapsed * 1000 / operations) / 1000);
}

async function run(): Promise<void> {
	round++;
	// Include the first await, even when there are no values. A timer
	// owner with an empty job queue may resume in the current frame.
	let emptyIndex = 0, emptySum = 0;
	const emptyStream = {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<number, undefined>> {
					if (emptyIndex === 0) return { done: true, value: undefined };
					return { done: false, value: emptyIndex++ };
				}
			};
		}
	};
	const emptyStart = timer.getMicroseconds();
	for await (const value of emptyStream) emptySum += value;
	const emptyTime = timer.getMicroseconds() - emptyStart;
	if (emptySum !== 0 || emptyIndex !== 0) throw new Error('empty iterator');

	// Now the owner has resumed this function. Measure a short stream and
	// a sustained stream separately, including the final done checkpoint.
	let shortIndex = 0, shortSum = 0;
	const shortStream = {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<number, undefined>> {
					if (shortIndex === 16) return { done: true, value: undefined };
					return { done: false, value: shortIndex++ };
				}
			};
		}
	};
	const shortStart = timer.getMicroseconds();
	for await (const value of shortStream) shortSum += value;
	const shortTime = timer.getMicroseconds() - shortStart;
	if (shortSum !== 120 || shortIndex !== 16) throw new Error('short iterator');
	let longIndex = 0, longSum = 0;
	const longStream = {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<number, undefined>> {
					if (longIndex === 512) return { done: true, value: undefined };
					return { done: false, value: longIndex++ };
				}
			};
		}
	};
	const longStart = timer.getMicroseconds();
	for await (const value of longStream) longSum += value;
	const longTime = timer.getMicroseconds() - longStart;
	if (longSum !== 130816 || longIndex !== 512) throw new Error('long iterator');

	report('async-first-us', emptyTime, 1);
	report('async-short-us', shortTime, 16);
	report('async-steady-us', longTime, 512);
	setTimeout(run, 60);
}

await run();
