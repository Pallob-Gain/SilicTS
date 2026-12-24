// SilicTS timings of ordinary and async functions. Project license not selected.
// The word async must cost nothing. Only an await may take time. Each loop runs
// in an ordinary function, in an async function and after a real wait. Each call
// comes from an ordinary caller, from an async caller and through an await. The
// tried forms do the same work inside a try block.
import { timer } from '@silicts/system';

const COUNT = 256;
const PASSES = 4;

interface Item { id: i32; on: boolean; }
interface Point { x: i32; y: i32; }
class Pid {
	private sum: f32 = 0;
	private last: f32 = 0;
	constructor(readonly kp: f32, readonly ki: f32, readonly kd: f32) {}
	step(error: f32, dt: f32): f32 {
		this.sum += error * dt;
		const out = this.kp * error + this.ki * this.sum + this.kd * (error - this.last) / dt;
		this.last = error;
		return Math.max(-100, Math.min(100, out));
	}
}
class Meter {
	constructor(private total: i32) {}
	add(n: i32): i32 { if (n > 1000000) throw new Error('range'); this.total += n; return this.total; }
	async addLater(n: i32): Promise<i32> { if (n > 1000000) throw new Error('range'); this.total += n; return this.total; }
}

let round = 0;
let elapsed: i64 = 0;
let calls = 0;
const bytes = new Uint8Array(COUNT);
const floats: f32[] = [];
const items: Item[] = [];
for (let i = 0; i < COUNT; i++) {
	bytes[i] = u8.wrap(i * 7 + 3);
	floats.push(f32(i % 17) - 8);
	items.push({ id: i, on: i % 3 === 0 });
}

function wait(): Promise<void> { return new Promise<void>(resolve => { setTimeout(resolve, 1); }); }
function report(name: string, operations: i32, check: i32): void {
	console.log('BENCH ' + round + ' ' + name + ' ' + Math.round(f64(elapsed) * 1000 / operations) / f64(1000));
	console.log('CHECK ' + round + ' ' + name + ' ' + check);
}

// The three forms of one loop have the same text.
function bytesSync(data: Uint8Array): i32 {
	const start = timer.getMicroseconds();
	let sum = 0;
	for (let pass = 0; pass < PASSES; pass++) for (let i = 0; i < data.length; i++) sum += data[i];
	elapsed = timer.getMicroseconds() - start;
	return sum;
}
async function bytesAsync(data: Uint8Array): Promise<i32> {
	const start = timer.getMicroseconds();
	let sum = 0;
	for (let pass = 0; pass < PASSES; pass++) for (let i = 0; i < data.length; i++) sum += data[i];
	elapsed = timer.getMicroseconds() - start;
	return sum;
}
async function bytesWaited(data: Uint8Array): Promise<i32> {
	await wait();
	const start = timer.getMicroseconds();
	let sum = 0;
	for (let pass = 0; pass < PASSES; pass++) for (let i = 0; i < data.length; i++) sum += data[i];
	elapsed = timer.getMicroseconds() - start;
	return sum;
}
function controlSync(list: f32[]): i32 {
	const start = timer.getMicroseconds();
	const pid = new Pid(1.25, 0.125, 0.0625);
	let total: f32 = 0;
	for (const x of list) total += pid.step(x, 0.25);
	elapsed = timer.getMicroseconds() - start;
	return i32.trunc(total * 100);
}
async function controlAsync(list: f32[]): Promise<i32> {
	const start = timer.getMicroseconds();
	const pid = new Pid(1.25, 0.125, 0.0625);
	let total: f32 = 0;
	for (const x of list) total += pid.step(x, 0.25);
	elapsed = timer.getMicroseconds() - start;
	return i32.trunc(total * 100);
}
async function controlWaited(list: f32[]): Promise<i32> {
	await wait();
	const start = timer.getMicroseconds();
	const pid = new Pid(1.25, 0.125, 0.0625);
	let total: f32 = 0;
	for (const x of list) total += pid.step(x, 0.25);
	elapsed = timer.getMicroseconds() - start;
	return i32.trunc(total * 100);
}
function recordsSync(list: Item[]): i32 {
	const start = timer.getMicroseconds();
	let sum = 0;
	for (const item of list) if (item.on) sum += item.id;
	elapsed = timer.getMicroseconds() - start;
	return sum;
}
async function recordsAsync(list: Item[]): Promise<i32> {
	const start = timer.getMicroseconds();
	let sum = 0;
	for (const item of list) if (item.on) sum += item.id;
	elapsed = timer.getMicroseconds() - start;
	return sum;
}
async function recordsWaited(list: Item[]): Promise<i32> {
	await wait();
	const start = timer.getMicroseconds();
	let sum = 0;
	for (const item of list) if (item.on) sum += item.id;
	elapsed = timer.getMicroseconds() - start;
	return sum;
}
function textSync(list: Item[]): i32 {
	const start = timer.getMicroseconds();
	let size = 0;
	for (const item of list) size += ('v=' + item.id).length;
	elapsed = timer.getMicroseconds() - start;
	return size;
}
async function textAsync(list: Item[]): Promise<i32> {
	const start = timer.getMicroseconds();
	let size = 0;
	for (const item of list) size += ('v=' + item.id).length;
	elapsed = timer.getMicroseconds() - start;
	return size;
}
async function textWaited(list: Item[]): Promise<i32> {
	await wait();
	const start = timer.getMicroseconds();
	let size = 0;
	for (const item of list) size += ('v=' + item.id).length;
	elapsed = timer.getMicroseconds() - start;
	return size;
}

function small(value: i32): i32 { calls++; if (value > 1000000) throw new Error('range'); return value + 1; }
async function smallLater(value: i32): Promise<i32> { calls++; if (value > 1000000) throw new Error('range'); return value + 1; }
function move(p: Point, n: i32): Point { return { x: p.x + n, y: p.y - n }; }
async function moveLater(p: Point, n: i32): Promise<Point> { return { x: p.x + n, y: p.y - n }; }

async function valueAwait(): Promise<i32> {
	let sum = round;
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) sum += await i;
	elapsed = timer.getMicroseconds() - start;
	return sum;
}
function functionSync(): i32 {
	let value = round;
	calls = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) value = small(value);
	elapsed = timer.getMicroseconds() - start;
	return value + calls;
}
async function functionAsync(): Promise<i32> {
	let value = round;
	calls = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) value = small(value);
	elapsed = timer.getMicroseconds() - start;
	return value + calls;
}
async function functionAwait(): Promise<i32> {
	let value = round;
	calls = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) value = await smallLater(value);
	elapsed = timer.getMicroseconds() - start;
	return value + calls;
}
function recordSync(): i32 {
	let p: Point = { x: round, y: 0 };
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) p = move(p, i);
	elapsed = timer.getMicroseconds() - start;
	return p.x - p.y;
}
async function recordAsync(): Promise<i32> {
	let p: Point = { x: round, y: 0 };
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) p = move(p, i);
	elapsed = timer.getMicroseconds() - start;
	return p.x - p.y;
}
async function recordAwait(): Promise<i32> {
	let p: Point = { x: round, y: 0 };
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) p = await moveLater(p, i);
	elapsed = timer.getMicroseconds() - start;
	return p.x - p.y;
}
function methodSync(): i32 {
	const meter = new Meter(round);
	let value = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) value = meter.add(i);
	elapsed = timer.getMicroseconds() - start;
	return value;
}
async function methodAsync(): Promise<i32> {
	const meter = new Meter(round);
	let value = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) value = meter.add(i);
	elapsed = timer.getMicroseconds() - start;
	return value;
}
async function methodAwait(): Promise<i32> {
	const meter = new Meter(round);
	let value = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) value = await meter.addLater(i);
	elapsed = timer.getMicroseconds() - start;
	return value;
}

// The same loops with the call or the await in a try block. No error is thrown.
function functionTried(): i32 {
	let value = round;
	calls = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) { try { value = small(value); } catch (error) { value = error.message.length; } }
	elapsed = timer.getMicroseconds() - start;
	return value + calls;
}
async function valueTried(): Promise<i32> {
	let sum = round;
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) { try { sum += await i; } catch (error) { sum = error.message.length; } }
	elapsed = timer.getMicroseconds() - start;
	return sum;
}
async function valueFinally(): Promise<i32> {
	let sum = round;
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) { try { sum += await i; } finally { sum++; } }
	elapsed = timer.getMicroseconds() - start;
	return sum;
}
async function functionAwaitTried(): Promise<i32> {
	let value = round;
	calls = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) { try { value = await smallLater(value); } catch (error) { value = error.message.length; } }
	elapsed = timer.getMicroseconds() - start;
	return value + calls;
}
async function recordAwaitTried(): Promise<i32> {
	let p: Point = { x: round, y: 0 };
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) { try { p = await moveLater(p, i); } catch (error) { p.x = error.message.length; } }
	elapsed = timer.getMicroseconds() - start;
	return p.x - p.y;
}
async function methodAwaitTried(): Promise<i32> {
	const meter = new Meter(round);
	let value = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) { try { value = await meter.addLater(i); } catch (error) { value = error.message.length; } }
	elapsed = timer.getMicroseconds() - start;
	return value;
}

async function runRound(): Promise<void> {
	round++;
	bytes[round] = u8.wrap(round);
	floats[round] = f32(round);
	items[round * 2].on = round % 2 === 0;
	let check = 0;
	check = bytesSync(bytes);
	report('bytes-sync', COUNT * PASSES, check);
	check = await bytesAsync(bytes);
	report('bytes-async', COUNT * PASSES, check);
	check = await bytesWaited(bytes);
	report('bytes-waited', COUNT * PASSES, check);
	check = controlSync(floats);
	report('control-sync', COUNT, check);
	check = await controlAsync(floats);
	report('control-async', COUNT, check);
	check = await controlWaited(floats);
	report('control-waited', COUNT, check);
	check = recordsSync(items);
	report('records-sync', COUNT, check);
	check = await recordsAsync(items);
	report('records-async', COUNT, check);
	check = await recordsWaited(items);
	report('records-waited', COUNT, check);
	check = textSync(items);
	report('text-sync', COUNT, check);
	check = await textAsync(items);
	report('text-async', COUNT, check);
	check = await textWaited(items);
	report('text-waited', COUNT, check);
	check = await valueAwait();
	report('value-await', COUNT, check);
	check = functionSync();
	report('function-sync', COUNT, check);
	check = await functionAsync();
	report('function-async', COUNT, check);
	check = await functionAwait();
	report('function-await', COUNT, check);
	check = recordSync();
	report('record-sync', COUNT, check);
	check = await recordAsync();
	report('record-async', COUNT, check);
	check = await recordAwait();
	report('record-await', COUNT, check);
	check = methodSync();
	report('method-sync', COUNT, check);
	check = await methodAsync();
	report('method-async', COUNT, check);
	check = await methodAwait();
	report('method-await', COUNT, check);
	check = functionTried();
	report('function-tried', COUNT, check);
	check = await valueTried();
	report('value-await-tried', COUNT, check);
	check = await valueFinally();
	report('value-await-finally', COUNT, check);
	check = await functionAwaitTried();
	report('function-await-tried', COUNT, check);
	check = await recordAwaitTried();
	report('record-await-tried', COUNT, check);
	check = await methodAwaitTried();
	report('method-await-tried', COUNT, check);
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(runRound, 40);
}

await runRound();
