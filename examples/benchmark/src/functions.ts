// SilicTS timings of ordinary application code. Project license not selected.
// The pinned suites keep their lists and objects inside one function. Real
// programs pass them to functions, keep them in class fields and share module
// variables. Each case here crosses at least one of these borders.
import { timer } from '@silicts/system';

const COUNT = 256;
const PASSES = 4;

interface Point { x: f32; y: f32; }
interface Item { id: i32; name: string; on: boolean; }
type Mode = 'idle' | 'run' | 'stop';

class Pid {
	private sum: f32 = 0;
	private last: f32 = 0;
	constructor(readonly kp: f32, readonly ki: f32, readonly kd: f32) {}
	reset(): void { this.sum = 0; this.last = 0; }
	step(error: f32, dt: f32): f32 {
		this.sum += error * dt;
		const out = this.kp * error + this.ki * this.sum + this.kd * (error - this.last) / dt;
		this.last = error;
		return Math.max(-100, Math.min(100, out));
	}
}

class Ring {
	private readonly data = new Int16Array(64);
	private head = 0;
	private size = 0;
	reset(): void { this.head = 0; this.size = 0; }
	push(value: i32): void {
		this.data[this.head] = i16.wrap(value);
		this.head = (this.head + 1) % 64;
		if (this.size < 64) this.size++;
	}
	mean(): f32 {
		let sum = 0;
		for (let i = 0; i < this.size; i++) sum += this.data[i];
		return this.size ? f32(sum) / f32(this.size) : 0;
	}
}

let round = 0;
let shared = 0;
let mode: Mode = 'idle';
let text = '';
let csv = '';
const ints: i32[] = [];
const order: i32[] = [];
const floats: f32[] = [];
const points: Point[] = [];
const items: Item[] = [];
const holes: (i32 | undefined)[] = [];
const names: string[] = [];
const grid: f32[][] = [];
const bytes = new Uint8Array(COUNT);
const ages = new Map<string, i32>();
const controller = new Pid(1.25, 0.125, 0.0625);
const ring = new Ring();

for (let i = 0; i < COUNT; i++) {
	ints.push(i * 7 % 97);
	order.push(i * 2);
	floats.push(f32(i) * 0.5);
	points.push({ x: f32(i), y: 0.5 });
	items.push({ id: i, name: i % 3 ? 'left' : 'right', on: i % 2 === 0 });
	holes.push(i % 4 ? i : undefined);
	bytes[i] = u8.wrap(i * 31);
}
for (let i = 0; i < 16; i++) {
	const row: f32[] = [];
	for (let j = 0; j < 16; j++) row.push(f32(i * 2 + j));
	grid.push(row);
	names.push('key' + i);
}

// Change some inputs in each round, so that no result repeats.
function prepare(): void {
	text = '';
	csv = '';
	for (let i = 0; i < COUNT; i++) {
		text += (i + round) % 5 === 2 ? ' ' : 'a';
		if (i < 64) csv += (i ? ',' : '') + (i * 7 + round);
	}
	ints[round] = round * 3;
	order[round * 4] = round;
	floats[round] = f32(round) * 2;
	points[round].x = f32(round) * 4;
	items[round * 2].name = round % 2 ? 'left' : 'none';
	holes[round * 4] = round;
	bytes[round] = u8.wrap(round);
	grid[round % 16][round % 7] = f32(round) * 3;
	for (const name of names) ages.set(name, name.length + round);
	controller.reset();
	ring.reset();
	shared = 0;
	mode = 'idle';
}

function charCode(t: string): i32 {
	let n = 0;
	for (let i = 0; i < t.length; i++) if (t.charCodeAt(i) === 32) n++;
	return n;
}
function charOf(t: string): i32 {
	let n = 0;
	for (const c of t) if (c === 'a') n++;
	return n;
}
function charIndex(t: string): i32 {
	let n = 0;
	for (let i = 0; i < t.length; i++) if (t[i] === 'a') n++;
	return n;
}
function charSearch(t: string): i32 {
	let n = 0, at = t.indexOf(' ');
	while (at >= 0) { n += at; at = t.indexOf(' ', at + 1); }
	return n;
}
function charBuild(count: i32): i32 {
	let s = '';
	for (let i = 0; i < count; i++) s += String.fromCharCode(65 + (i + round) % 26);
	return s.length * 1000 + s.charCodeAt(count - 1);
}
function format(count: i32): i32 {
	let n = 0;
	for (let i = 0; i < count; i++) n += `v=${i + round} t=${i * 10}`.length;
	return n;
}
function slices(t: string): i32 {
	let n = 0;
	for (let i = 0; i < 64; i++) if (t.slice(i, i + 4) === 'aaaa') n++;
	return n;
}
function splitParse(t: string): i32 {
	let sum = 0;
	for (const part of t.split(',')) sum += i32.trunc(parseInt(part));
	return sum;
}
function joined(list: string[]): i32 { return list.join(',').length; }

function listOf(list: i32[]): i32 {
	let sum = 0;
	for (const x of list) sum += x;
	return sum;
}
function listIndex(list: f32[]): f32 {
	let sum: f32 = 0;
	for (let i = 0; i < list.length; i++) sum += list[i];
	return sum;
}
function pointsOf(list: Point[]): f32 {
	let sum: f32 = 0;
	for (const p of list) sum += p.x * p.y;
	return sum;
}
function itemsOf(list: Item[]): i32 {
	let sum = 0;
	for (const item of list) if (item.on && item.name === 'left') sum += item.id;
	return sum;
}
function optionalOf(list: (i32 | undefined)[]): i32 {
	let sum = 0;
	for (const x of list) sum += x === undefined ? 1 : x;
	return sum;
}
function sort(list: i32[]): i32 {
	for (let i = 1; i < list.length; i++) {
		const x = list[i];
		let j = i - 1;
		while (j >= 0 && list[j] > x) { list[j + 1] = list[j]; j--; }
		list[j + 1] = x;
	}
	return list[0] + list[128] * 1000;
}
function matrix(m: f32[][]): f32 {
	let sum: f32 = 0;
	for (let i = 0; i < 16; i++) for (let j = 0; j < 16; j++) sum += m[i][j] * m[j][i];
	return sum;
}
function crc(data: Uint8Array): i32 {
	let c: u32 = 0xffffffff;
	for (let i = 0; i < data.length; i++) {
		c ^= data[i];
		for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
	}
	return i32(c >>> 8);
}
function forEach(list: i32[]): i32 {
	let sum = 0;
	list.forEach(x => { sum += x; });
	return sum;
}
function reduce(list: i32[]): i32 { return list.reduce((a, b) => a + b, 0); }
function filter(list: i32[]): i32 { return list.filter(x => x > 40).length; }
function findIndex(list: i32[]): i32 { return list.findIndex(x => x === 1000); }
function some(list: i32[]): i32 { return list.some(x => x > 1000) ? 1 : 0; }
function pushList(count: i32): i32 {
	const list: i32[] = [];
	for (let i = 0; i < count; i++) list.push(i * i);
	return list.length;
}
function mapString(keys: string[]): i32 {
	let sum = 0;
	for (let r = 0; r < 16; r++) for (const key of keys) sum += ages.get(key) ?? 0;
	return sum;
}

function state(count: i32): i32 {
	let n = 0;
	for (let i = 0; i < count; i++) {
		switch (mode) {
			case 'idle': mode = 'run'; break;
			case 'run': mode = 'stop'; n++; break;
			default: mode = 'idle';
		}
	}
	return n;
}
function moduleAdd(count: i32): i32 {
	for (let i = 0; i < count; i++) shared += i;
	return shared;
}
function pidStep(count: i32): i32 {
	let value: f32 = 0;
	for (let i = 0; i < count; i++) value = controller.step(f32(10 + round) - value, 0.25);
	return i32.trunc(value * 1000);
}
function ringPush(count: i32): i32 {
	for (let i = 0; i < count; i++) ring.push(i + round);
	return 1;
}
function ringMean(): i32 {
	let sum: f32 = 0;
	for (let i = 0; i < 4; i++) sum += ring.mean();
	return i32.trunc(sum);
}
function sine(count: i32): i32 {
	let sum: f32 = 0;
	for (let i = 0; i < count; i++) sum += Math.sin(f32(i) * 0.1) + 1;
	return i32.trunc(sum);
}
function floorAbs(count: i32): i32 {
	let sum: f32 = 0;
	for (let i = 0; i < count; i++) sum += Math.floor(f32(i) * 0.3) + Math.abs(f32(i - 20));
	return i32.trunc(sum);
}
function tryCatch(count: i32): i32 {
	let sum = 0;
	for (let i = 0; i < count; i++) {
		try {
			if (i === 1000) throw new Error('never');
			sum += i;
		} catch { sum--; }
	}
	return sum;
}
function wideSum(count: i32): i32 {
	let sum: i64 = 0;
	for (let i = 0; i < count; i++) sum += i64(i) * i;
	return i32(sum);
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

function texts(): void {
	measure('char-code', COUNT, () => charCode(text));
	measure('char-of', COUNT, () => charOf(text));
	measure('char-index', COUNT, () => charIndex(text));
	measure('char-search', 51, () => charSearch(text));
	measure('char-build', 64, () => charBuild(64));
	measure('format-ints', 64, () => format(64));
	measure('slice', 64, () => slices(text));
	measure('split-parse', 64, () => splitParse(csv));
	measure('join', 16, () => joined(names));
}
function lists(): void {
	measure('list-of', COUNT, () => listOf(ints));
	measure('list-index', COUNT, () => i32.trunc(listIndex(floats)));
	measure('points-of', COUNT, () => i32.trunc(pointsOf(points)));
	measure('items-of', COUNT, () => itemsOf(items));
	measure('optional-of', COUNT, () => optionalOf(holes));
	measure('matrix-cell', COUNT, () => i32.trunc(matrix(grid)));
	measure('crc-byte', COUNT, () => crc(bytes));
	measure('for-each', COUNT, () => forEach(ints));
	measure('reduce', COUNT, () => reduce(ints));
	measure('filter', COUNT, () => filter(ints));
	measure('find-index', COUNT, () => findIndex(ints));
	measure('some', COUNT, () => some(ints));
	measure('push-list', COUNT, () => pushList(COUNT));
	measure('map-string', COUNT, () => mapString(names));
	measure('sort', COUNT, () => sort(order));
}
function values(): void {
	measure('state-string', COUNT, () => state(COUNT));
	measure('module-add', COUNT, () => moduleAdd(COUNT));
	measure('pid-step', COUNT, () => pidStep(COUNT));
	measure('ring-push', COUNT, () => ringPush(COUNT));
	measure('ring-mean', COUNT, () => ringMean());
	measure('sine', COUNT, () => sine(COUNT));
	measure('floor-abs', COUNT, () => floorAbs(COUNT));
	measure('try-catch', COUNT, () => tryCatch(COUNT));
	measure('wide-sum', COUNT, () => wideSum(COUNT));
}

function runRound(): void {
	round++;
	prepare();
	texts();
	lists();
	values();
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(runRound, 60);
}

runRound();
