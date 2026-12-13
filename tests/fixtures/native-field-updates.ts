// ES3C28P offline S2–S5 check. Project license not yet selected.
import { scheduler, timer } from '@silicts/system';

class Meter {
	constructor(public n: number) {}
	set value(v: number) { this.n = v + 1; }
	get value() { return this.n * 2; }
	add(d: number) { this.n += d; return this.n; }
}
class Offset extends Meter {
	override set value(v: number) { this.n = v * 3; }
	override get value() { return this.n + 10; }
	override add(d: number) { this.n -= d; return this.n; }
}
class Next extends Offset {}
class Other extends Meter {}

function calc(on: boolean) {
	const x: Meter = on ? new Next(4) : new Other(7);
	x.value = 5;
	let total = 0;
	for (let i = 0; i < 4; i++) total += x.add(2);
	return total + x.value + x.n + (x instanceof Offset ? 100 : 0);
}

interface Counter { value: number }
function adjust(c: Counter, n: number, start: number) {
	const p = c;
	let total = 0;
	for (let i = 0; i < n; i++) {
		total += p.value;
		if ((i & 1) === start) p.value += 2;
		else p.value -= 1;
		total += p.value;
	}
	return total;
}
class Entry {
	constructor(public code: number, public label: string) {}
}
function entry(code: number) { return new Entry(code, 'a'); }
function consume(item: Entry) {
	const prev = item.label;
	item.label = 'ab';
	return item.code + item.label.length + prev.length;
}
function blend(src: Float32Array, offset: Uint16Array, dst: Float64Array) {
	for (let i: u32 = u32(0); i < u32(8); i++) dst[i] = src[i] + offset[i];
}
const src = new Float32Array([0, 1, 2, 3, 4, 5, 6, 7.5]);
const offset = new Uint16Array([1, 2, 3, 4, 5, 6, 7, 8]);
const dst = new Float64Array(8);
interface Message { head: { id: number; text: string }; payload: number[]; status: string }
function pick(s: string) { const head = JSON.parse<Message>(s).head; return head.id; }
const wire = '{"head":{"id":6,"text":"sample"},"payload":[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,41,42,43,44,45,46,47],"status":"ok"}';

for (let i = 0; i < 23; i++) {
	let local = 0;
	let mixed = 0;
	let parsed = 0;
	const c = { value: 1 };
	scheduler.yield();
	const t0 = timer.getMicroseconds();
	for (let j = 0; j < 64; j++) local += calc((j & 1) === 0);
	const t1 = timer.getMicroseconds();
	scheduler.yield();
	const t2 = timer.getMicroseconds();
	const live = adjust(c, 128, i & 1);
	const t3 = timer.getMicroseconds();
	scheduler.yield();
	const t4 = timer.getMicroseconds();
	for (let j = 0; j < 32; j++) mixed += consume(entry(j));
	const t5 = timer.getMicroseconds();
	scheduler.yield();
	const t6 = timer.getMicroseconds();
	for (let j = 0; j < 16; j++) blend(src, offset, dst);
	const t7 = timer.getMicroseconds();
	scheduler.yield();
	const t8 = timer.getMicroseconds();
	for (let j = 0; j < 8; j++) parsed += pick(wire);
	const t9 = timer.getMicroseconds();
	console.log('FIELDS', i, t1 - t0, t3 - t2, t5 - t4, t7 - t6, t9 - t8, local, live, c.value, mixed, dst[7], parsed);
}
console.log('FIELDS done');
