// SilicTS timings of calls between functions. Project license not selected.
// Each callee changes a variable, an object or a list, takes or returns a
// record, or is only known while the program runs. A small callee can be copied
// into the loop. A large one (-large) needs a real call.
import { timer } from '@silicts/system';

const COUNT = 256;
const PASSES = 4;

interface Point { x: i32; y: i32; }
interface Shape { area(): i32; }
interface Task { gain: i32; run: (n: i32) => i32; }

let round = 0;
let calls = 0;
let seed: u32 = 1;
let place: Point = { x: 0, y: 0 };

class Meter {
	total = 0;
	peak = 0;
	add(n: i32): void { this.total += n; if (n > this.peak) this.peak = n; }
	// Too large for a copy in the loop.
	track(n: i32): i32 {
		const before = this.total;
		this.total = (this.total * 5 + n) & 0xffff;
		if (this.total > this.peak) this.peak = this.total;
		if (this.total < before) this.peak -= 3;
		if (n % 3 === 0) this.total ^= 21; else if (n % 3 === 1) this.total += 9; else this.total -= 4;
		if (this.total < 0) this.total = 0;
		return this.total + (this.peak & 7);
	}
}
class Counter {
	#total = 0;
	#add(n: i32): void { this.#total += n; }
	reset(): void { this.#total = 0; }
	fill(count: i32): i32 { for (let i = 0; i < count; i++) this.#add(i & 3); return this.#total; }
}
class Histogram {
	private readonly bins = new Int32Array(16);
	reset(): void { for (let i = 0; i < 16; i++) this.bins[i] = 0; }
	add(n: i32): void { this.bins[n & 15]++; }
	read(n: i32): i32 { return this.bins[n]; }
}
class Square implements Shape { constructor(readonly side: i32) {} area(): i32 { calls++; return this.side * this.side; } }
class Strip implements Shape { constructor(readonly length: i32) {} area(): i32 { return this.length * 2; } }
class Ring implements Shape {
	constructor(readonly outer: i32, readonly inner: i32) {}
	area(): i32 { return 3 * (this.outer * this.outer - this.inner * this.inner); }
}

const meter = new Meter();
const counter = new Counter();
const histogram = new Histogram();
const shapes: Shape[] = [];
const words: string[] = [];
const points: Point[] = [];
const steps: ((n: i32) => i32)[] = [n => n + 1, n => n * 2, n => { calls++; return n - 3; }, n => n ^ 5];
const task: Task = { gain: 3, run: n => { calls++; return n + 7; } };
for (let i = 0; i < 16; i++) {
	shapes.push(i % 3 === 0 ? new Square(i) : i % 3 === 1 ? new Strip(i) : new Ring(i, i - 1));
	words.push('word' + i);
	points.push({ x: i, y: 16 - i });
}

function prepare(): void {
	calls = 0;
	seed = u32(round);
	place = { x: round, y: 1 };
	meter.total = round;
	meter.peak = 0;
	counter.reset();
	histogram.reset();
	points[round % 16].x = round;
	task.gain = round;
}

function note(n: i32): i32 { calls++; return n + round; }
function random(n: i32): i32 {
	calls++;
	let h: u32 = seed ^ u32(n);
	h ^= h << 13;
	h ^= h >>> 17;
	h ^= h << 5;
	if (h & 1) h += 0x9e3779b9; else h ^= 0x85ebca6b;
	h ^= h >>> 16;
	h *= 0xc2b2ae35;
	h ^= h >>> 13;
	if (h === 0) h = 1;
	seed = h;
	return i32(h & 255);
}
function fib(n: i32): i32 { calls++; return n < 2 ? n : fib(n - 1) + fib(n - 2); }
function weigh(p: Point, n: i32): i32 {
	calls++;
	let w = p.x * 3 + p.y;
	if (n & 1) w += p.x; else w -= p.y;
	if (n & 2) w = w * 2 + p.x;
	if (n & 4) w ^= p.y;
	if (w > 100) w -= 100;
	if (w < 0) w = -w;
	return w + (n & p.x);
}
function measureWord(word: string, n: i32): i32 {
	calls++;
	let size = word.length + n;
	if (n & 1) size += word.length * 2; else size -= 1;
	if (n & 2) size ^= word.length;
	if (n & 4) size += 3;
	if (size > 200) size -= word.length;
	if (size < 0) size = -size;
	return size + (n & 7);
}
function pointAt(n: i32): Point { calls++; return { x: n + round, y: n * 2 }; }
function pathAt(n: i32): Point {
	calls++;
	let x = n + round, y = n * 2;
	if (n & 1) x += y; else y += x;
	if (n & 2) x ^= 3;
	if (n & 4) y -= x;
	if (x > 300) x -= 300;
	if (y < 0) y = -y;
	return { x, y };
}
function divide(n: i32, by: i32): [i32, i32] { return [i32.trunc(n / by), n % by]; }
function between(value: i32, low: i32 = 0, high: i32 = 100): i32 { return value < low ? low : value > high ? high : value; }

function moduleSmall(count: i32): i32 { let sum = 0; for (let i = 0; i < count; i++) sum += note(i); return sum + calls; }
function moduleLarge(count: i32): i32 { let sum = 0; for (let i = 0; i < count; i++) sum += random(i); return sum + calls; }
function methodSmall(count: i32): i32 { for (let i = 0; i < count; i++) meter.add(i); return meter.total + meter.peak; }
function methodLarge(count: i32): i32 { let sum = 0; for (let i = 0; i < count; i++) sum += meter.track(i); return sum; }
function viewField(count: i32): i32 { for (let i = 0; i < count; i++) histogram.add(i + round); return histogram.read(3); }
function recordArgument(count: i32): i32 { let sum = 0; for (let i = 0; i < count; i++) sum += weigh(points[i & 15], i); return sum; }
function textArgument(count: i32): i32 { let sum = 0; for (let i = 0; i < count; i++) sum += measureWord(words[i & 15], i); return sum; }
function recordResult(count: i32): i32 { let sum = 0; for (let i = 0; i < count; i++) { const { x, y } = pointAt(i); sum += x - y; } return sum; }
function recordLarge(count: i32): i32 { let sum = 0; for (let i = 0; i < count; i++) sum += pathAt(i).y; return sum; }
function recordKept(count: i32): i32 { for (let i = 0; i < count; i++) place = pointAt(i + place.x & 63); return place.x + place.y; }
function tupleResult(count: i32): i32 { let sum = 0; for (let i = 0; i < count; i++) { const [q, r] = divide(i + round, 7); sum += q * r; } return sum; }
function defaultArgument(count: i32): i32 { let sum = 0; for (let i = 0; i < count; i++) sum += between(i - round, 10); return sum; }
function classes(count: i32): i32 { let sum = 0; for (let i = 0; i < count; i++) sum += shapes[i & 15].area(); return sum; }
function callbackList(count: i32): i32 { let sum = round; for (let i = 0; i < count; i++) sum = steps[i & 3](sum) & 0xfff; return sum; }
function callbackField(count: i32): i32 { let sum = 0; for (let i = 0; i < count; i++) sum += task.run(i) + task.gain; return sum; }
function localFunction(count: i32): i32 {
	let sum = 0, odd = 0;
	const add = (n: i32) => { sum += n; if (n & 1) odd++; };
	for (let i = 0; i < count; i++) add(i + round);
	return sum + odd;
}

// One untimed pass loads the code. The result includes every pass.
function measure(name: string, operations: i32, run: () => i32): void {
	let check = run();
	const start = timer.getMicroseconds();
	for (let i = 0; i < PASSES; i++) check += run();
	const elapsed = timer.getMicroseconds() - start;
	console.log('BENCH ' + round + ' ' + name + ' ' + Math.round(f64(elapsed) * 1000 / (operations * PASSES)) / f64(1000));
	console.log('CHECK ' + round + ' ' + name + ' ' + check);
}

function runRound(): void {
	round++;
	prepare();
	measure('module-small', COUNT, () => moduleSmall(COUNT));
	measure('module-large', COUNT, () => moduleLarge(COUNT));
	measure('recursive', 465, () => fib(12));
	measure('method-small', COUNT, () => methodSmall(COUNT));
	measure('method-large', COUNT, () => methodLarge(COUNT));
	measure('method-private', COUNT, () => counter.fill(COUNT));
	measure('view-field', COUNT, () => viewField(COUNT));
	measure('record-argument', COUNT, () => recordArgument(COUNT));
	measure('text-argument', COUNT, () => textArgument(COUNT));
	measure('record-result', COUNT, () => recordResult(COUNT));
	measure('record-large', COUNT, () => recordLarge(COUNT));
	measure('record-kept', COUNT, () => recordKept(COUNT));
	measure('tuple-result', COUNT, () => tupleResult(COUNT));
	measure('default-argument', COUNT, () => defaultArgument(COUNT));
	measure('three-classes', COUNT, () => classes(COUNT));
	measure('callback-list', COUNT, () => callbackList(COUNT));
	measure('callback-field', COUNT, () => callbackField(COUNT));
	measure('local-function', COUNT, () => localFunction(COUNT));
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(runRound, 60);
}

runRound();
