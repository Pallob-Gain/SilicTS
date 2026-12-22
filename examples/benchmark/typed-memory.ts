// SilicTS packed bytes and changing collection keys. Project license not selected.
// Build separately from the pinned suites. Byte cases report one pass over
// 1024 bytes. Input setup and result verification are outside each span.
import { timer } from '@silicts/system';

let round = 0;
const source = new Uint8Array(1024);
const target = new Uint8Array(1024);

function report(name: string, elapsed: i64, operations: int, check: int): void {
	console.log('BENCH ' + round + ' ' + name + ' ' + Math.round(f64(elapsed) * 1000 / operations) / f64(1000));
	console.log('CHECK ' + round + ' ' + name + ' ' + check);
}

function checksum(): int {
	let check: int = 0;
	for (let i = 0; i < 1024; i++) check += target[i] * ((i & 15) + 1);
	return check;
}

// Each pass changes one source byte, so no pass can reuse an earlier result.
function bytes(): void {
	for (let i = 0; i < 1024; i++) source[i] = u8((i * 31 + round) & 255);
	let start = timer.getMicroseconds();
	for (let pass = 0; pass < 64; pass++) {
		source[pass * 3] = u8((pass + round) & 255);
		target.set(source);
	}
	let elapsed = timer.getMicroseconds() - start;
	report('u8-set-1024', elapsed, 64, checksum());

	start = timer.getMicroseconds();
	for (let pass = 0; pass < 8; pass++) {
		source[pass * 5] = u8((pass * 7 + round) & 255);
		for (let i = 0; i < 1024; i++) target[i] = source[i];
	}
	elapsed = timer.getMicroseconds() - start;
	report('u8-copy-loop-1024', elapsed, 8, checksum());

	let sum: int = 0;
	start = timer.getMicroseconds();
	for (let pass = 0; pass < 8; pass++) {
		source[pass * 7] = u8((pass * 11 + round) & 255);
		for (let i = 0; i < 1024; i++) sum += source[i];
	}
	elapsed = timer.getMicroseconds() - start;
	report('u8-sum-1024', elapsed, 8, sum);
}

function integerKeys(): void {
	const counts = new Map<int, int>();
	let start = timer.getMicroseconds();
	for (let i = 0; i < 512; i++) {
		const key = ((i * 37 + round * 11) & 127) + round * 128;
		counts.set(key, (counts.get(key) ?? 0) + i);
	}
	let elapsed = timer.getMicroseconds() - start;
	let check: int = counts.size;
	for (const [key, value] of counts) check += (key & 7) * value;
	report('map-int-update', elapsed, 512, check);

	const seen = new Set<int>();
	let hits: int = 0;
	start = timer.getMicroseconds();
	for (let i = 0; i < 512; i++) {
		const key = ((i * 53 + round * 7) & 127) + round * 128;
		if (seen.has(key)) hits += i;
		else seen.add(key);
	}
	elapsed = timer.getMicroseconds() - start;
	report('set-int-update', elapsed, 512, hits + seen.size);
}

// The key strings are new in each round. Their first lookup hashes the text.
function stringKeys(keys: string[]): void {
	const counts = new Map<string, int>();
	let start = timer.getMicroseconds();
	for (let i = 0; i < 512; i++) {
		const key = keys[(i * 37 + round * 11) & 63];
		counts.set(key, (counts.get(key) ?? 0) + i);
	}
	let elapsed = timer.getMicroseconds() - start;
	let check: int = counts.size;
	for (const [key, value] of counts) check += (key.charCodeAt(key.length - 1) & 7) * value;
	report('map-string-update', elapsed, 512, check);

	const seen = new Set<string>();
	let hits: int = 0;
	start = timer.getMicroseconds();
	for (let i = 0; i < 512; i++) {
		const key = keys[(i * 53 + round * 7) & 63];
		if (seen.has(key)) hits += i;
		else seen.add(key);
	}
	elapsed = timer.getMicroseconds() - start;
	report('set-string-update', elapsed, 512, hits + seen.size);
}

function runRound(): void {
	round++;
	bytes();
	integerKeys();
	const keys: string[] = [];
	for (let i = 0; i < 64; i++) keys.push('sensor/' + (round * 64 + i));
	stringKeys(keys);
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(runRound, 60);
}

// Let native USB reconnect after flashing before the first short round.
setTimeout(runRound, 1500);
