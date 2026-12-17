// SilicTS extended ESP32-S3 microbenchmarks. Project license not selected.
// Build this entry separately from main.ts. Results include loop overhead.
// Setup and assertions are outside the timed spans unless indicated.
import { timer } from '@silicts/system';
import type { JsonValue } from '@silicts/json';

let round = 0;

function report(name: string, elapsed: i64, operations: int): void {
	console.log('BENCH ' + round + ' ' + name + ' ' + Math.round(f64(elapsed) * 1000 / operations) / f64(1000));
}

function collections(size: int): void {
	const map = new Map<int, int>();
	const set = new Set<int>();
	const passes = 512 / size;
	const expected = size * (size - 1) / 2;
	const suffix = '-' + size;
	let total: int = 0;

	// Include table growth and initial index construction.
	let start = timer.getMicroseconds();
	for (let i = 0; i < size; i++) map.set(i, i + 1);
	let elapsed = timer.getMicroseconds() - start;
	if (map.size !== size) throw new Error('Map size');
	report('map-set' + suffix, elapsed, size);

	start = timer.getMicroseconds();
	for (let i = 0; i < size; i++) set.add(i);
	elapsed = timer.getMicroseconds() - start;
	if (set.size !== size) throw new Error('Set size');
	report('set-add' + suffix, elapsed, size);

	start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (let i = 0; i < size; i++) total += map.get(i) ?? 0;
	}
	elapsed = timer.getMicroseconds() - start;
	if (total !== passes * (expected + size)) throw new Error('Map lookup');
	report('map-get' + suffix, elapsed, size * passes);

	// Alternate a full pass of hits with a full pass of misses.
	total = 0;
	start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (let i = 0; i < size * 2; i++) if (map.has(i)) total++;
	}
	elapsed = timer.getMicroseconds() - start;
	if (total !== size * passes) throw new Error('Map presence');
	report('map-has' + suffix, elapsed, size * 2 * passes);

	total = 0;
	start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (let i = 0; i < size * 2; i++) if (set.has(i)) total++;
	}
	elapsed = timer.getMicroseconds() - start;
	if (total !== size * passes) throw new Error('Set presence');
	report('set-has' + suffix, elapsed, size * 2 * passes);

	iterate(map, set, size, passes, expected, suffix);
}

function iterate(map: Map<int, int>, set: Set<int>, size: int, passes: int, expected: int, suffix: string): void {
	let total: int = 0;
	let start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (const [key, value] of map) total += key + value;
	}
	let elapsed = timer.getMicroseconds() - start;
	if (total !== passes * size * size) throw new Error('Map entries');
	report('map-for-of' + suffix, elapsed, size * passes);

	total = 0;
	start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (const item of set) total += item;
	}
	elapsed = timer.getMicroseconds() - start;
	if (total !== passes * expected) throw new Error('Set iteration');
	report('set-for-of' + suffix, elapsed, size * passes);

	// Public iterator with a private projection. The checked sum consumes every key.
	const keys = map.keys();
	total = 0;
	start = timer.getMicroseconds();
	for (let i = 0; i < size; i++) total += keys.next().value ?? 0;
	elapsed = timer.getMicroseconds() - start;
	if (total !== expected || !keys.next().done) throw new Error('Public iterator');
	report('map-keys-next' + suffix, elapsed, size);
}

class LocalPoint {
	x: int;
	y: int;
	z: int;
	constructor(x: int, y: int, z: int) {
		this.x = x;
		this.y = y;
		this.z = z;
	}
}

// Distinct allocation sites prevent retained instances from interfering
// with the local constructor's escape analysis.
class RetainedPoint {
	x: int;
	y: int;
	z: int;
	constructor(x: int, y: int, z: int) {
		this.x = x;
		this.y = y;
		this.z = z;
	}
}

function points(): void {
	const count = 256;
	const expected = count * (count - 1) / 2 + 3 * count;
	let total: int = 0;
	let start = timer.getMicroseconds();
	for (let i = 0; i < count; i++) {
		const point = new LocalPoint(i, 1, 2);
		total += point.x + point.y + point.z;
	}
	let elapsed = timer.getMicroseconds() - start;
	if (total !== expected) throw new Error('Local points');
	report('class-local-read', elapsed, count);

	const retained: RetainedPoint[] = [];
	const initial = new RetainedPoint(0, 0, 0);
	for (let i = 0; i < count; i++) retained.push(initial);
	start = timer.getMicroseconds();
	for (let i = 0; i < count; i++) retained[i] = new RetainedPoint(i, 1, 2);
	elapsed = timer.getMicroseconds() - start;
	total = 0;
	for (let i = 0; i < count; i++) {
		const point = retained[i];
		total += point.x + point.y + point.z;
	}
	if (total !== expected || retained[0] === retained[1]) throw new Error('Retained points');
	report('class-escaping-store', elapsed, count);
}

interface Device {
	id: int;
	name: string;
	on: boolean;
}

// Vary string length with the same schema to isolate payload costs.
// ASCII input lengths equal the UTF-8 byte counts printed in the labels.
function parseDevice(length: int): void {
	let value = '';
	for (let i = 0; i < length; i++) value += 'a';
	const json = '{"id":7,"name":"' + value + '","on":true}';
	const suffix = '-' + json.length + 'B';
	const count = 64;
	let raw: JsonValue = null;
	let start = timer.getMicroseconds();
	for (let i = 0; i < count; i++) raw = JSON.parse(json);
	let elapsed = timer.getMicroseconds() - start;
	if (typeof raw !== 'object' || raw === null || !('id' in raw) || raw.id !== 7 ||
		!('name' in raw) || raw.name !== value || !('on' in raw) || raw.on !== true) throw new Error('Raw JSON');
	report('json-parse' + suffix, elapsed, count);
	let device = JSON.parse<Device>(json);
	start = timer.getMicroseconds();
	for (let i = 0; i < count; i++) device = JSON.parse<Device>(json);
	elapsed = timer.getMicroseconds() - start;
	if (device.id !== 7 || device.name !== value || !device.on) throw new Error('Typed JSON');
	report('json-typed' + suffix, elapsed, count);
}

function* sequence(limit: int): Generator<int, void, undefined> {
	for (let i = 0; i < limit; i++) yield i;
}

async function iterators(): Promise<void> {
	let sum: int = 0;
	const start = timer.getMicroseconds();
	for (const value of sequence(128)) sum += value;
	const elapsed = timer.getMicroseconds() - start;
	if (sum !== 8128) throw new Error('Generator');
	report('generator-for-of', elapsed, 128);

	let index = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<int, undefined>> {
					if (index === 16) return { done: true, value: undefined };
					return { done: false, value: index++ };
				}
			};
		}
	};
	sum = 0;
	const before = timer.getMicroseconds();
	for await (const value of stream) sum += value;
	const duration = timer.getMicroseconds() - before;
	if (sum !== 120) throw new Error('Async iterator');
	report('async-for-await', duration, 16);
}

async function runRound(): Promise<void> {
	round++;
	const started = timer.getMicroseconds();
	collections(8);
	collections(64);
	collections(256);
	points();
	parseDevice(4);
	parseDevice(100);
	parseDevice(996);
	await iterators();
	report('round-ms', timer.getMicroseconds() - started, 1000);
	// Schedule only after completion so slow asynchronous iterations never overlap.
	setTimeout(runRound, 1500);
}

await runRound();
