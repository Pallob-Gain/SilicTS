// SilicTS typed JSON writer control. Project license not selected.
// Build separately from the pinned suites. The rows change in every round.
// Row construction and result verification are outside each span.
import { timer } from '@silicts/system';

interface Sensor {
	id: int;
	name: string;
	on: boolean;
}

let round = 0;

function measure(name: string, rows: Sensor[]): void {
	let text: string | undefined = '';
	let size: int = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 32; i++) {
		text = JSON.stringify(rows[i]);
		if (text !== undefined) size += text.length;
	}
	const elapsed = timer.getMicroseconds() - start;
	// The check covers the length of every text and the characters of the last.
	let check: int = size * 1000;
	const last = text ?? '';
	for (let i = 0; i < last.length; i++) check += last.charCodeAt(i) * ((i & 7) + 1);
	console.log('BENCH ' + round + ' ' + name + ' ' + Math.round(f64(elapsed) * 1000 / 32) / f64(1000));
	console.log('CHECK ' + round + ' ' + name + ' ' + check);
}

function runRound(): void {
	round++;
	const plain: Sensor[] = [];
	const escaped: Sensor[] = [];
	for (let i = 0; i < 32; i++) {
		const id = round * 32 + i;
		plain.push({ id, name: 'unit-' + id, on: i % 2 === 1 });
		escaped.push({ id, name: 'unit "' + id + '"\n', on: i % 2 === 1 });
	}
	measure('stringify-plain', plain);
	measure('stringify-escaped', escaped);
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(runRound, 60);
}

// Let native USB reconnect after flashing before the first short round.
setTimeout(runRound, 1500);
