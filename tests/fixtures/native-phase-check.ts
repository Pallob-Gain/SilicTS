// ES3C28P offline performance control. Project license not yet selected.
import { scheduler, timer } from '@silicts/system';

function mix(left: PackedArray<f32>, right: PackedArray<f32>, output: PackedArray<f32>) {
	for (let i: u32 = u32(0); i < u32(256); i++) output[i] = left[i] + right[i];
}
function choose(flag: boolean, a: string, b: string) {
	if (flag) return a;
	return b;
}
function measureLength(x: boolean, a: string, b: string) {
	const reply = choose(x, b, a);
	let selected = a;
	if (x) selected = reply;
	return selected.length;
}
class Sensor { read() { return 10; } }
class Analog extends Sensor {}
class Digital extends Sensor { override read() { return 20; } }
function readSensor(sensor: Sensor) {
	if (!(sensor instanceof Digital)) return sensor.read();
	return sensor.read();
}
interface Packet { event: { reading: number; id: string }; samples: f32[]; label: string }
function extract(text: string) { return JSON.parse<Packet>(text).event.reading; }
async function immediate() {
	let sum = 0;
	for (let i = 0; i < 128; i++) {
		sum += await i;
		await (i + 1);
	}
	return sum;
}
const left = new PackedArray<f32>(256);
const right = new PackedArray<f32>(256);
const output = new PackedArray<f32>(256);
for (let i = 0; i < 256; i++) {
	left[i] = f32(i);
	right[i] = f32(i * 2);
}
const analog = new Analog();
const digital = new Digital();
const inputs = [
	'{"event":{"reading":2.5,"id":"a"},"samples":[1.25,2.5,0,98.125],"label":"b"}',
	'{"label":"b","samples":[1.25,2.5,0,98.125],"event":{"id":"b","reading":3.5}}',
];

for (let round = 0; round < 29; round++) {
	let sum = 0;
	scheduler.yield();
	const t0 = timer.getMicroseconds();
	for (let i = 0; i < 8; i++) mix(left, right, output);
	const t1 = timer.getMicroseconds();
	const last = output[255];
	scheduler.yield();
	const t2 = timer.getMicroseconds();
	for (let i = 0; i < 128; i++) sum += measureLength((i & 1) === 0, 'red', 'blue');
	const t3 = timer.getMicroseconds();
	scheduler.yield();
	const t4 = timer.getMicroseconds();
	for (let i = 0; i < 128; i++) sum += readSensor((i & 1) === 0 ? analog : digital);
	const t5 = timer.getMicroseconds();
	scheduler.yield();
	const t6 = timer.getMicroseconds();
	for (let i = 0; i < 32; i++) sum += extract(inputs[i & 1]);
	const t7 = timer.getMicroseconds();
	scheduler.yield();
	const t8 = timer.getMicroseconds();
	const result = await immediate();
	const t9 = timer.getMicroseconds();
	console.log('NATIVE', round, t1 - t0, t3 - t2, t5 - t4, t7 - t6, t9 - t8, last, sum, result);
}
console.log('NATIVE done');
