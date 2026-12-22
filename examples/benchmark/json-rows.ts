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
// The board kit compares the check with its own value. It covers every member
// of the last row that the timer produced.
function report(name: string, elapsed: i64, count: int, id: f64, unit: string, on: boolean): void {
	let check = id * 2 + (on ? 1 : 0);
	for (let i = 0; i < unit.length; i++) check += unit.charCodeAt(i) * (i + 1);
	console.log('BENCH ' + round + ' ' + name + ' ' + Math.round(f64(elapsed) * 1000 / count) / f64(1000));
	console.log('CHECK ' + round + ' ' + name + ' ' + check);
}

function reportRow(name: string, elapsed: i64, count: int, row: JsonValue): void {
	if (typeof row !== 'object' || row === null || !('id' in row) || !('name' in row) || !('on' in row)) throw new Error('JSON keys');
	const id = row.id;
	const unit = row.name;
	const on = row.on;
	if (typeof id !== 'number' || typeof unit !== 'string' || typeof on !== 'boolean') throw new Error('JSON payload');
	report(name, elapsed, count, id, unit, on);
}

function measure(ordered: string[], rotated: string[]): void {
	const count = ordered.length;
	let row: JsonValue = null;
	let start = timer.getMicroseconds();
	for (let i = 0; i < count; i++) row = JSON.parse(rotated[i]);
	let elapsed = timer.getMicroseconds() - start;
	reportRow('raw-rotated', elapsed, count, row);

	start = timer.getMicroseconds();
	for (let i = 0; i < count; i++) row = JSON.parse(ordered[i]);
	elapsed = timer.getMicroseconds() - start;
	reportRow('raw-ordered', elapsed, count, row);

	start = timer.getMicroseconds();
	let sensor = JSON.parse<Sensor>(ordered[0]);
	for (let i = 1; i < count; i++) sensor = JSON.parse<Sensor>(ordered[i]);
	elapsed = timer.getMicroseconds() - start;
	report('typed-ordered', elapsed, count, f64(sensor.id), sensor.name, sensor.on);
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
	measure(ordered, rotated);
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(runRound, 60);
}

// Let native USB reconnect after flashing before the first short round.
setTimeout(runRound, 1500);
