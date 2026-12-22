// SilicTS escaping records and interface dispatch. Project license not selected.
// Build separately from the pinned suites. Times include loop overhead.
// Input setup and result verification are outside each span.
import { timer } from '@silicts/system';

interface Position { x: int; y: int }
interface Entry { id: int; name: string; position: Position }

interface Shape { measure(k: int): int }

class Line implements Shape {
	private length: int;
	constructor(length: int) { this.length = length; }
	measure(k: int): int { return this.length + k; }
}

class Square implements Shape {
	private side: int;
	constructor(side: int) { this.side = side; }
	measure(k: int): int { return this.side * this.side - k; }
}

class Box implements Shape {
	private width: int;
	private height: int;
	constructor(width: int, height: int) { this.width = width; this.height = height; }
	measure(k: int): int { return (this.width + this.height) * 2 + k * 3; }
}

let round = 0;
const kept: Entry[] = [];

function report(name: string, elapsed: i64, operations: int, check: int): void {
	console.log('BENCH ' + round + ' ' + name + ' ' + Math.round(f64(elapsed) * 1000 / operations) / f64(1000));
	console.log('CHECK ' + round + ' ' + name + ' ' + check);
}

// Every record escapes into a ring of 64 and replaces an older one there.
function create(names: string[]): void {
	const start = timer.getMicroseconds();
	for (let i = 0; i < 512; i++)
		kept[i & 63] = { id: i + round, name: names[i & 15], position: { x: i * 2, y: round } };
	const elapsed = timer.getMicroseconds() - start;
	let check: int = 0;
	for (let i = 0; i < 64; i++) {
		const entry = kept[i];
		check += entry.id + entry.name.length * (i + 1) + entry.name.charCodeAt(6) + entry.position.x + entry.position.y;
	}
	report('record-create-nested', elapsed, 512, check);
}

function read(): void {
	let index = round & 63;
	let sum: int = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 1024; i++) {
		const entry = kept[index];
		sum += entry.id + entry.name.length + entry.position.x;
		index = (index + 5) & 63;
	}
	report('record-read-nested', timer.getMicroseconds() - start, 1024, sum);
}

function dispatch(shapes: Shape[]): void {
	let index = 0;
	let sum: int = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 1536; i++) {
		sum += shapes[index].measure(i & 7);
		if (++index === 48) index = 0;
	}
	report('interface-dispatch', timer.getMicroseconds() - start, 1536, sum);
}

function runRound(): void {
	round++;
	const names: string[] = [];
	for (let i = 0; i < 16; i++) names.push('entry-' + (round * 16 + i));
	const shapes: Shape[] = [];
	for (let i = 0; i < 48; i++) {
		const kind = (i + (i >> 2) + round) % 3;
		if (kind === 0) shapes.push(new Line(i + round));
		else if (kind === 1) shapes.push(new Square(i + 1));
		else shapes.push(new Box(i, round));
	}
	create(names);
	read();
	dispatch(shapes);
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(runRound, 60);
}

for (let i = 0; i < 64; i++) kept.push({ id: 0, name: 'initial', position: { x: 0, y: 0 } });
// Let native USB reconnect after flashing before the first short round.
setTimeout(runRound, 1500);
