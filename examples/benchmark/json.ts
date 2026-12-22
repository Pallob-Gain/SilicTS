// SilicTS changing JSON message controls. Project license not selected.
// Separate from the pinned suites. Every row changes its number and its text,
// including the long payloads that extended.ts repeats unchanged.
// floors/json.c performs the same work and prints the same checks.
import { timer } from '@silicts/system';

interface Device {
	id: int;
	name: string;
	on: boolean;
}

const COUNT = 64;
let round = 0;

function report(name: string, elapsed: i64, total: int, text: string): void {
	let check = total;
	for (let i = 0; i < text.length; i++) check = Math.imul(check, 31) + text.charCodeAt(i);
	console.log('BENCH ' + round + ' ' + name + ' ' + Math.round(f64(elapsed) * 1000 / COUNT) / f64(1000));
	console.log('CHECK ' + round + ' ' + name + ' ' + check);
}

// Sixteen payloads of one length. A leading letter differs in every row and
// round, so no result equals an earlier one.
function names(length: int, unit: string): string[] {
	const list: string[] = [];
	for (let i = 0; i < 16; i++) {
		let text = String.fromCharCode(97 + (round + i) % 26);
		while (text.length + unit.length <= length) text += unit;
		while (text.length < length) text += 'z';
		list.push(text);
	}
	return list;
}

function devices(list: string[]): Device[] {
	const rows: Device[] = [];
	for (let i = 0; i < 16; i++) rows.push({ id: (round * 16 + i) * 37 - 900, name: list[i], on: i % 2 === 1 });
	return rows;
}

function encode(name: string, rows: Device[]): void {
	let text = '';
	let total: int = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) {
		text = JSON.stringify(rows[i & 15])!;
		total += text.length;
	}
	const elapsed = timer.getMicroseconds() - start;
	report(name, elapsed, total, text);
}

function decode(name: string, rows: Device[]): void {
	const input: string[] = [];
	for (let i = 0; i < 16; i++) input.push(JSON.stringify(rows[i])!);
	let device = rows[0];
	let total: int = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) {
		device = JSON.parse<Device>(input[i & 15]);
		total += device.id;
	}
	const elapsed = timer.getMicroseconds() - start;
	if (device.name !== rows[15].name || !device.on) throw new Error('Typed JSON payload');
	report(name, elapsed, total, device.name);
}

// The usual outgoing message is a literal that nothing else observes.
function literal(name: string, list: string[]): void {
	const base = round * 100;
	let text = '';
	let total: int = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < COUNT; i++) {
		text = JSON.stringify<Device>({ id: base + i, name: list[i & 15], on: (i & 1) === 1 })!;
		total += text.length;
	}
	const elapsed = timer.getMicroseconds() - start;
	report(name, elapsed, total, text);
}

function runRound(): void {
	round++;
	const short = names(4, 'unit');
	const small = devices(short);
	const medium = devices(names(100, 'sensor-'));
	const large = devices(names(996, 'telemetry '));
	encode('json-encode-32B', small);
	encode('json-encode-128B', medium);
	encode('json-encode-1024B', large);
	encode('json-encode-escaped', devices(names(100, 'say "hi"\n\tC:\\tmp ')));
	literal('json-encode-literal', short);
	decode('json-decode-32B', small);
	decode('json-decode-128B', medium);
	decode('json-decode-1024B', large);
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(runRound, 60);
}

// Let native USB reconnect after flashing before the first short round.
setTimeout(runRound, 1500);
