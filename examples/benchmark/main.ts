// SilicTS microbenchmark: microseconds per basic language operation.
// Project license not selected.
import { timer } from '@silicts/system';
import type { JsonValue } from '@silicts/json';

// Each case grows its operation count until one timed run lasts at least
// TARGET_MICROS, so a round stays near two seconds on an ESP32-S3 and on a
// desktop alike. Repeated loop cases subtract the empty loop cost. The fixed
// map sample reports inclusive time per output element, allocation included.
// The integer loop cases (byte-scan, stepped-int16-sum, pcm-level) report
// inclusive time per byte, sample or level() call, loop overhead included,
// over data, run lengths, offsets and steps that change on every pass.
const TARGET_MICROS = 50000;
/** A multiple of ARRAY_SIZE, so array passes always cover whole arrays. */
const MAX_OPERATIONS = 1048576;
const ARRAY_SIZE = 256;
const ROUND_INTERVAL_MS = 3000;
/** One byte-scan message: a run of spaces ended by a marker that moves every pass. */
const SCAN_BYTES = 192;
/** The level() window: 512 16-bit samples, one 32 ms lip-sync chunk at 16 kHz. */
const PCM_BYTES = 1024;
/** level() reads about this many spread-out samples, as Voice Assistant does. */
const LEVEL_SAMPLES = 16;

interface Holder {
	count: int;
	left: string;
	right: string;
	word: string;
	key: string;
	text: string;
}

class Point {
	x: int;
	y: int;
	z: int;
	constructor(x: int, y: int, z: int) {
		this.x = x;
		this.y = y;
		this.z = z;
	}
}

class Scaler {
	twice(value: int): int {
		return value * 2;
	}
}

function twice(value: int): int {
	return value * 2;
}

const holder: Holder = {
	count: 3,
	left: 'hello',
	right: 'world',
	word: 'gamma',
	key: 'kitchen',
	text: '{"id":7,"name":"lamp","on":true}',
};
const point = new Point(1, 2, 3);
const scaler = new Scaler();
const values: int[] = [];
const scratch: int[] = [];
for (let index = 0; index < ARRAY_SIZE; index++) {
	values.push(index);
	scratch.push(0);
}
const stack: int[] = [];
const rooms = new Map<string, int>();
const roomNames = ['hall', 'office', 'kitchen', 'garage', 'porch', 'attic', 'cellar', 'garden'];
for (let index = 0; index < roomNames.length; index++) rooms.set(roomNames[index], index);
const bytes = Buffer.alloc(ARRAY_SIZE);
for (let index = 0; index < ARRAY_SIZE; index++) bytes[index] = u8(index);

/** Keeps every result live so no timed loop is dead code. */
let sink: f64 = 0;

function emptyLoop(count: int): i64 {
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) sum += i;
	const elapsed = timer.getMicroseconds() - started;
	sink += sum;
	return elapsed;
}

function directCall(count: int): i64 {
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) sum += twice(i);
	const elapsed = timer.getMicroseconds() - started;
	sink += sum;
	return elapsed;
}

function closureCall(count: int): i64 {
	let captured = 0;
	const add = (value: int): void => {
		captured += value;
	};
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) add(i);
	const elapsed = timer.getMicroseconds() - started;
	sink += captured;
	return elapsed;
}

function methodCall(count: int): i64 {
	const target = scaler;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) sum += target.twice(i);
	const elapsed = timer.getMicroseconds() - started;
	sink += sum;
	return elapsed;
}

function classFieldRead(count: int): i64 {
	const target = point;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) sum += target.x;
	const elapsed = timer.getMicroseconds() - started;
	sink += sum;
	return elapsed;
}

function classFieldWrite(count: int): i64 {
	const target = point;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) {
		target.y = i;
		sum += i;
	}
	const elapsed = timer.getMicroseconds() - started;
	sink += sum + target.y;
	return elapsed;
}

function objectFieldRead(count: int): i64 {
	const target = holder;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) sum += target.count;
	const elapsed = timer.getMicroseconds() - started;
	sink += sum;
	return elapsed;
}

function arrayIndexRead(count: int): i64 {
	const list = values;
	const passes = count / ARRAY_SIZE;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let pass = 0; pass < passes; pass++) {
		for (let i = 0; i < ARRAY_SIZE; i++) sum += list[i];
	}
	const elapsed = timer.getMicroseconds() - started;
	sink += sum;
	return elapsed;
}

function arrayIndexWrite(count: int): i64 {
	const list = scratch;
	const passes = count / ARRAY_SIZE;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let pass = 0; pass < passes; pass++) {
		for (let i = 0; i < ARRAY_SIZE; i++) {
			list[i] = pass;
			sum += i;
		}
	}
	const elapsed = timer.getMicroseconds() - started;
	sink += sum + list[ARRAY_SIZE - 1];
	return elapsed;
}

function arrayPushPop(count: int): i64 {
	const list = stack;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) {
		list.push(i);
		sum += list.pop() ?? 0;
	}
	const elapsed = timer.getMicroseconds() - started;
	sink += sum;
	return elapsed;
}

function arrayForOf(count: int): i64 {
	const list = values;
	const passes = count / ARRAY_SIZE;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let pass = 0; pass < passes; pass++) {
		for (const value of list) sum += value;
	}
	const elapsed = timer.getMicroseconds() - started;
	sink += sum;
	return elapsed;
}

function arrayMap(): f64 {
	const input = values;
	const started = timer.getMicroseconds();
	const mapped = input.map((sample, index) => sample * 2 + index);
	const elapsed = timer.getMicroseconds() - started;
	if (mapped.length !== ARRAY_SIZE || mapped[ARRAY_SIZE - 1] !== (ARRAY_SIZE - 1) * 3)
		throw new Error('Invalid mapped samples');
	sink += mapped[0] + mapped[ARRAY_SIZE - 1];
	return f64(elapsed) / ARRAY_SIZE;
}

function readClock(count: int): i64 {
	let sum: int = 0;
	let last: i64 = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) {
		last = timer.getMicroseconds();
		sum += i;
	}
	const elapsed = timer.getMicroseconds() - started;
	sink += f64(sum + last);
	return elapsed;
}

function stringEquals(count: int): i64 {
	const word = holder.word;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) {
		if (word === 'gamma') sum += i;
	}
	const elapsed = timer.getMicroseconds() - started;
	sink += sum;
	return elapsed;
}

/** The word matches the last of six cases, so every comparison runs. */
function stringSwitch(count: int): i64 {
	const word = holder.word;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) {
		switch (word) {
			case 'alpha':
				sum += 1;
				break;
			case 'beta':
				sum += 2;
				break;
			case 'delta':
				sum += 3;
				break;
			case 'epsilon':
				sum += 4;
				break;
			case 'zeta':
				sum += 5;
				break;
			case 'gamma':
				sum += i;
				break;
		}
	}
	const elapsed = timer.getMicroseconds() - started;
	sink += sum;
	return elapsed;
}

function stringConcat(count: int): i64 {
	const left = holder.left;
	const right = holder.right;
	let joined = '';
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) {
		joined = left + right;
		sum += i;
	}
	const elapsed = timer.getMicroseconds() - started;
	sink += sum + joined.length;
	return elapsed;
}

function mapGet(count: int): i64 {
	const map = rooms;
	const key = holder.key;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) sum += map.get(key) ?? 0;
	const elapsed = timer.getMicroseconds() - started;
	sink += sum;
	return elapsed;
}

function bufferIndexRead(count: int): i64 {
	const data = bytes;
	const passes = count / ARRAY_SIZE;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let pass = 0; pass < passes; pass++) {
		for (let i = 0; i < ARRAY_SIZE; i++) sum += data[i];
	}
	const elapsed = timer.getMicroseconds() - started;
	sink += sum;
	return elapsed;
}

function bufferReadInt16(count: int): i64 {
	const data = bytes;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) sum += data.readInt16LE(4);
	const elapsed = timer.getMicroseconds() - started;
	sink += sum;
	return elapsed;
}

function classAllocation(count: int): i64 {
	let latest = point;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) {
		latest = new Point(i, 1, 2);
		sum += i;
	}
	const elapsed = timer.getMicroseconds() - started;
	sink += sum + latest.z;
	return elapsed;
}

function jsonParse(count: int): i64 {
	const text = holder.text;
	let latest: JsonValue = null;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) {
		latest = JSON.parse(text);
		sum += i;
	}
	const elapsed = timer.getMicroseconds() - started;
	// Validate the consumed field once, outside the timed parsing loop.
	if (typeof latest !== 'object' || latest === null || !('id' in latest) || typeof latest.id !== 'number') {
		throw new Error('Parsed benchmark device has no numeric id');
	}
	sink += sum + int(latest.id);
	return elapsed;
}

interface Device { id: int; name: string; on: boolean }
function jsonTyped(count: int): i64 {
	const text = holder.text;
	let latest = JSON.parse<Device>(text);
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) {
		latest = JSON.parse<Device>(text);
		sum += i;
	}
	const elapsed = timer.getMicroseconds() - started;
	if (latest.id !== 7 || latest.name !== 'lamp' || !latest.on) throw new Error('Invalid typed device');
	sink += sum + latest.id;
	return elapsed;
}

/**
 * Integer loop cases fill their buffers before timing. runRound's interval
 * callback is at the limit of 32 captured values, so these cases use no
 * module-level buffers and are selected by number rather than passed as
 * function values (see measureLoopCase).
 */
function spaces(): Buffer {
	const data = Buffer.alloc(SCAN_BYTES);
	for (let index = 0; index < SCAN_BYTES; index++) data[index] = 32;
	return data;
}

/** 16-bit samples with room for the moving start offsets of the stepped and level cases. */
function samples(): Buffer {
	const data = Buffer.alloc(PCM_BYTES + 64);
	for (let index = 0; index + 1 < data.length; index += 2) data.writeInt16LE(((index * 977) & 0x7fff) - 16384, index);
	return data;
}

/** Skips leading spaces of messages whose space runs change every pass; count bytes in all. */
function byteScan(count: int): i64 {
	const data = spaces();
	const n = SCAN_BYTES;
	let scanned = 0;
	let pass = 0;
	const started = timer.getMicroseconds();
	while (scanned < count) {
		const run = Math.min(64 + ((pass * 37) & 63), count - scanned);
		// writeUInt8, not data[run] = 46: an element write with this computed
		// index currently stops methodCall above from selecting its direct
		// target (an inlined MUL) in the UVM38 lowering.
		data.writeUInt8(46, run);
		let i = 0;
		while (i < n && data[i] === 32) i++;
		data.writeUInt8(32, run);
		scanned += i;
		pass++;
	}
	const elapsed = timer.getMicroseconds() - started;
	sink += scanned;
	return elapsed;
}

/** Sums 64 samples per pass with a start offset and step that change every pass. */
function steppedInt16Sum(count: int): i64 {
	const data = samples();
	const passes = count / 64;
	let sum: int = 0;
	const started = timer.getMicroseconds();
	for (let pass = 0; pass < passes; pass++) {
		const step = 1 + ((pass * 2) & 6);
		const start = (pass & 15) * 2;
		const samples = 64 * step;
		for (let i = 0; i < samples; i += step) sum += data.readInt16LE(start + i * 2);
	}
	const elapsed = timer.getMicroseconds() - started;
	sink += sum;
	return elapsed;
}

/** Voice Assistant's level(): mean absolute deviation of about 16 spread-out samples. */
function level(samplesBuffer: Buffer, start: int, bytes: int): f32 {
	const samples = bytes / 2;
	if (samples < 1) return 0;
	const step = samples > LEVEL_SAMPLES ? (samples / LEVEL_SAMPLES) | 1 : 1;
	let sum: int = 0;
	let count = 0;
	for (let index = 0; index < samples; index += step) {
		sum += samplesBuffer.readInt16LE(start + index * 2);
		count++;
	}
	const mean = f32(sum) / f32(count);
	let deviation: f32 = 0;
	for (let index = 0; index < samples; index += step) {
		const value = samplesBuffer.readInt16LE(start + index * 2) - mean;
		deviation += value < 0 ? -value : value;
	}
	return deviation / f32(count);
}

/** One level() per call over a window whose first sample, offset and length change every call. */
function pcmLevel(count: int): i64 {
	const data = samples();
	let total: f32 = 0;
	const started = timer.getMicroseconds();
	for (let i = 0; i < count; i++) {
		const start = (i & 15) * 2;
		data.writeInt16LE(((i * 40503) & 0xffff) - 32768, start);
		total += level(data, start, PCM_BYTES - (i & 31) * 2);
	}
	const elapsed = timer.getMicroseconds() - started;
	sink += f64(total);
	return elapsed;
}

/** Returns microseconds per operation from the first run reaching TARGET_MICROS. */
function measure(run: (count: int) => i64, first: int): f64 {
	let count = first;
	while (true) {
		const elapsed = run(count);
		if (elapsed >= TARGET_MICROS || count >= MAX_OPERATIONS) return f64(elapsed) / count;
		let grow = 100;
		if (elapsed > 0) grow = int(Math.ceil(f32(TARGET_MICROS) * 1.2 / f32(elapsed)));
		grow = Math.max(2, Math.min(100, grow));
		count = Math.min(count * grow, MAX_OPERATIONS);
	}
}

let round = 0;

function report(name: string, micros: f64): void {
	console.log('BENCH ' + round + ' ' + name + ' ' + Math.round(micros * 1000) / f64(1000));
}

function runLoopCase(id: int, count: int): i64 {
	if (id === 0) return byteScan(count);
	if (id === 1) return steppedInt16Sum(count);
	return pcmLevel(count);
}

/** measure() for the integer loop cases, which direct calls select by id. */
function measureLoopCase(id: int, first: int): f64 {
	let count = first;
	while (true) {
		const elapsed = runLoopCase(id, count);
		if (elapsed >= TARGET_MICROS || count >= MAX_OPERATIONS) return f64(elapsed) / count;
		let grow = 100;
		if (elapsed > 0) grow = int(Math.ceil(f32(TARGET_MICROS) * 1.2 / f32(elapsed)));
		grow = Math.max(2, Math.min(100, grow));
		count = Math.min(count * grow, MAX_OPERATIONS);
	}
}

function runIntegerLoopCases(): void {
	report('byte-scan', measureLoopCase(0, ARRAY_SIZE));
	report('stepped-int16-sum', measureLoopCase(1, ARRAY_SIZE));
	report('pcm-level', measureLoopCase(2, 16));
}

// Group the timed callbacks so a timer tick captures one stable reference.
const cases = {
	stringEquals, stringSwitch, stringConcat, mapGet,
	bufferIndexRead, bufferReadInt16, classAllocation, jsonParse,
	jsonTyped, readClock, emptyLoop, directCall,
	closureCall, methodCall, classFieldRead, classFieldWrite,
	objectFieldRead, arrayIndexRead, arrayIndexWrite, arrayPushPop,
	arrayForOf,
};

function runDataCases(loop: f64): void {
	report('string-equals', measure(cases.stringEquals, 16) - loop);
	report('string-switch-6', measure(cases.stringSwitch, 16) - loop);
	report('string-concat', measure(cases.stringConcat, 16) - loop);
	report('map-get', measure(cases.mapGet, 16) - loop);
	report('buffer-index-read', measure(cases.bufferIndexRead, ARRAY_SIZE) - loop);
	report('buffer-readInt16LE', measure(cases.bufferReadInt16, 16) - loop);
	report('class-allocation', measure(cases.classAllocation, 16) - loop);
	report('json-parse', measure(cases.jsonParse, 16) - loop);
	report('json-typed', measure(cases.jsonTyped, 16) - loop);
	report('array-map-inclusive', arrayMap());
	report('clock-read', measure(cases.readClock, 16) - loop);
}

function runRound(): void {
	round++;
	const started = timer.getMicroseconds();
	const loop = measure(cases.emptyLoop, 16);
	report('empty-loop', loop);
	report('direct-call', measure(cases.directCall, 16) - loop);
	report('closure-call', measure(cases.closureCall, 16) - loop);
	report('method-call', measure(cases.methodCall, 16) - loop);
	report('class-field-read', measure(cases.classFieldRead, 16) - loop);
	report('class-field-write', measure(cases.classFieldWrite, 16) - loop);
	report('object-field-read', measure(cases.objectFieldRead, 16) - loop);
	report('array-index-read', measure(cases.arrayIndexRead, ARRAY_SIZE) - loop);
	report('array-index-write', measure(cases.arrayIndexWrite, ARRAY_SIZE) - loop);
	report('array-push-pop', measure(cases.arrayPushPop, 16) - loop);
	report('array-for-of', measure(cases.arrayForOf, ARRAY_SIZE) - loop);
	runDataCases(loop);
	runIntegerLoopCases();
	report('round-ms', f64(timer.getMicroseconds() - started) / 1000);
}

runRound();
setInterval(runRound, ROUND_INTERVAL_MS);
