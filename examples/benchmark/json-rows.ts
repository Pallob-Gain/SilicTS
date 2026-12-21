// SilicTS changing JSON control. Project license not selected.
// Separate from the pinned suites. Vary payloads and key order without
// timing string construction, result validation or serial output.
import { timer } from '@silicts/system';
import type { JsonValue } from '@silicts/json';

interface Sensor {
	id: int;
	name: string;
	on: boolean;
}

let round = 0;
function report(name: string, elapsed: i64, count: int): void {
	console.log('BENCH ' + round + ' ' + name + ' ' + Math.round(f64(elapsed) * 1000 / count) / f64(1000));
}

function measure(ordered: string[], rotated: string[], expected: int): void {
	const count = ordered.length;
	let row: JsonValue = null;
	let start = timer.getMicroseconds();
	for (let i = 0; i < count; i++) row = JSON.parse(rotated[i]);
	let elapsed = timer.getMicroseconds() - start;
	if (typeof row !== 'object' || row === null || !('id' in row) || row.id !== f64(expected) ||
		!('name' in row) || row.name !== 'unit-' + expected || !('on' in row) || row.on !== true) throw new Error('JSON key order');
	report('raw-rotated', elapsed, count);

	start = timer.getMicroseconds();
	for (let i = 0; i < count; i++) row = JSON.parse(ordered[i]);
	elapsed = timer.getMicroseconds() - start;
	if (typeof row !== 'object' || row === null || !('id' in row) || row.id !== f64(expected) ||
		!('name' in row) || row.name !== 'unit-' + expected || !('on' in row) || row.on !== true) throw new Error('JSON payload');
	report('raw-ordered', elapsed, count);

	start = timer.getMicroseconds();
	let sensor = JSON.parse<Sensor>(ordered[0]);
	for (let i = 1; i < count; i++) sensor = JSON.parse<Sensor>(ordered[i]);
	elapsed = timer.getMicroseconds() - start;
	if (sensor.id !== expected || sensor.name !== 'unit-' + expected || !sensor.on) throw new Error('Typed JSON payload');
	report('typed-ordered', elapsed, count);
}

function runRound(): void {
	round++;
	const ordered: string[] = [];
	const rotated: string[] = [];
	for (let i = 0; i < 32; i++) {
		const id = round * 32 + i;
		const suffix = '"name":"unit-' + id + '","on":' + (i % 2 === 1 ? 'true' : 'false');
		const json = '{"id":' + id + ',' + suffix + '}';
		ordered.push(json);
		rotated.push(i % 2 === 0 ? json : '{' + suffix + ',"id":' + id + '}');
	}
	measure(ordered, rotated, round * 32 + 31);
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(runRound, 60);
}

// Let native USB reconnect after flashing before the first short round.
setTimeout(runRound, 1500);
