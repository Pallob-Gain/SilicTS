// SilicTS async timing controls. Project license not selected.
import { timer } from '@silicts/system';

let round = 0;
let seed: u32 = 73;
function report(name: string, elapsed: i64, operations: int): void {
	console.log('BENCH ' + round + ' ' + name + ' ' + Math.round(f64(elapsed) * 1000 / operations) / f64(1000));
}

async function step(n: int): Promise<int> {
	// Include a real suspension. Total latency includes the host timer.
	await new Promise<void>(resolve => setTimeout(resolve, 1));
	return n + 1;
}

async function run(): Promise<void> {
	round++;
	let count = 0;
	const empty = {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<int, undefined>> {
					if (count === 0) return { done: true, value: undefined };
					return { done: false, value: count++ };
				}
			};
		}
	};
	const first = timer.getMicroseconds();
	for await (const n of empty) count += n;
	const warm = timer.getMicroseconds();
	for await (const n of empty) count += n;
	const end = timer.getMicroseconds();
	if (count !== 0) throw new Error('empty iterators');
	report('async-first-us', warm - first, 1);
	report('async-first-warm-us', end - warm, 1);

	seed = (seed * 1664525 + 1013904223) >>> 0;
	const length = 8 + int(seed % 57);
	let sum: int = 0;
	const alternating = timer.getMicroseconds();
	for (let n = 0; n < length; n++) {
		if (n & 1) sum += await Promise.resolve<int>(n);
		else sum += await int(n);
	}
	const alternatingTime = timer.getMicroseconds() - alternating;
	if (sum !== length * (length - 1) / 2) throw new Error('alternating awaits');
	report('async-alternating-us', alternatingTime, length);

	await vary(int(seed % 256));
	setTimeout(run, 60);
}

async function vary(offset: int): Promise<void> {
	const delayed = round % 4 === 0;
	let index = 0, streamSum = 0;
	const varying = {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<int, undefined>> {
					if (index === 512) return { done: true, value: undefined };
					if (index === 0 && delayed) await new Promise<void>(resolve => setTimeout(resolve, 1));
					return { done: false, value: offset + index++ };
				}
			};
		}
	};
	const stream = timer.getMicroseconds();
	for await (const n of varying) streamSum += n;
	const streamTime = timer.getMicroseconds() - stream;
	if (streamSum !== 130816 + offset * 512 || index !== 512) throw new Error('varying iterator');
	report('async-steady-vary-us', streamTime, 512);

	let value = 0;
	const handoff = timer.getMicroseconds();
	for (let i = 0; i < 16; i++) value = await step(value);
	const handoffTime = timer.getMicroseconds() - handoff;
	if (value !== 16) throw new Error('continuation handoff');
	report('async-handoff-us', handoffTime, 16);
	// This image has no asynchronous peripheral. Avoid importing a driver
	// just to measure a completion that the application never uses.
	console.log('BENCH ' + round + ' async-native-rt-us n/a');
}

await run();
