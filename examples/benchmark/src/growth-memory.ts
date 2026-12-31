// SilicTS Map growth memory control. Project license not selected.
// Uses the workloads of growth.ts. BENCH values are bytes, not times. Bind
// heap/heap.h first, as the README shows.
import { heapProbeHeld, heapProbeLargest, heapProbePeak, heapProbeStart, heapProbeStop } from '@silicts-libs/benchmark-heap';
import { fillDoubles, fillNames, fillWords, keys, names } from './growth-cases';

let round = 0;

function report(name: string, bytes: u32, check: int): void {
	const label = round + ' ' + name + ' ';
	console.log('BENCH ' + label + bytes);
	console.log('CHECK ' + label + check);
}

/** The caller must use its table again afterwards, so that it is still alive here. */
function finish(kind: string, size: int, rows: int): void {
	const internalPeak = heapProbePeak(false), externalPeak = heapProbePeak(true);
	const internalHeld = heapProbeHeld(false), externalHeld = heapProbeHeld(true);
	const internalBlock = heapProbeLargest(false);
	heapProbeStop();
	const name = kind + '-' + size;
	report(name + '-internal-peak', internalPeak, rows);
	report(name + '-internal-held', internalHeld, rows);
	report(name + '-internal-block', internalBlock, rows);
	report(name + '-external-peak', externalPeak, rows);
	report(name + '-external-held', externalHeld, rows);
}

function words(size: int, list: int[]): void {
	heapProbeStart();
	const map = new Map<int, int>();
	fillWords(map, list);
	finish('words', size, map.size);
	if (map.size !== size) throw new Error('words');
}

function doubles(size: int, list: int[]): void {
	heapProbeStart();
	const map = new Map<int, f64>();
	fillDoubles(map, list);
	finish('doubles', size, map.size);
	if (map.size !== size) throw new Error('doubles');
}

function texts(size: int, list: string[]): void {
	heapProbeStart();
	const map = new Map<string, int>();
	fillNames(map, list);
	finish('names', size, map.size);
	if (map.size !== size) throw new Error('names');
}

function run(): void {
	round++;
	for (let size = 64; size <= 4096; size *= 4) {
		const list = keys(size, round);
		words(size, list);
		doubles(size, list);
		texts(size, names(list));
	}
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(run, 60);
}

setTimeout(run, 60);
