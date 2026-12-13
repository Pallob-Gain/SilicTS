// SilicTS offline ES3C28P sequence and suspension check. Project license not selected.
import { scheduler, timer } from '@silicts/system';

function* stepped(begin: number, end: number, stride: number): Generator<number, void, undefined> {
	for (let i = begin; i < end; i += stride) yield (i * 2) & 31;
}
function sumRange(n: number) {
	let sum = 0;
	for (const x of stepped(1, n, 2)) sum += x;
	return sum;
}
async function sumAsync(n: number) {
	let sum = 0;
	for await (const x of stepped(1, n, 2)) sum += x;
	return sum;
}
function* readings(n: number): Generator<Promise<number>, void, undefined> {
	let i = 0;
	while (i < n) {
		yield Promise.resolve(i + 1);
		i++;
	}
}
async function sumReadings(n: number) {
	let sum = 0;
	for await (const x of readings(n)) sum += x;
	return sum;
}
function mapChannels(a: Float32Array, b: Uint16Array) {
	return a.map((v, i) => v + b[i]);
}
const a = new Float32Array(128);
const b = new Uint16Array(128);
for (let i = 0; i < 128; i++) {
	a[i] = i + 0.5;
	b[i] = i * 2;
}
for (let round = 0; round < 23; round++) {
	scheduler.yield();
	const t0 = timer.getMicroseconds();
	const x = sumRange(129);
	const t1 = timer.getMicroseconds();
	scheduler.yield();
	const t2 = timer.getMicroseconds();
	const y = await sumAsync(33);
	const t3 = timer.getMicroseconds();
	scheduler.yield();
	const t4 = timer.getMicroseconds();
	const z = await sumReadings(8);
	const t5 = timer.getMicroseconds();
	scheduler.yield();
	const t6 = timer.getMicroseconds();
	const out = mapChannels(a, b);
	const t7 = timer.getMicroseconds();
	console.log('SEQUENCE', round, t1 - t0, t3 - t2, t5 - t4, t7 - t6, x, y, z, out[0], out[127]);
}
console.log('SEQUENCE done');
