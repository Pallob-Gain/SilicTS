// SilicTS ready-call timing probe. Project license not selected.
import { timer } from '@silicts/system';

let round = 0;

// Each loop carries a dependency and uses a changing input. Only the
// boundary changes. Keep logging, validation and timer waits outside.
function direct(value: int, salt: int): int {
	const mixed = (value * 33) ^ salt;
	return mixed + 17;
}

async function ready(value: int, salt: int): Promise<int> {
	const mixed = (value * 33) ^ salt;
	return mixed + 17;
}

function report(name: string, elapsed: i64): void {
	console.log('BENCH ' + round + ' ' + name + ' ' + f64(elapsed) / 256);
}

async function run(): Promise<void> {
	round++;
	const seed = round * 73;
	let plain = seed, called = seed, bare = seed, awaited = seed;
	// Enter the owner turn before timing any of the loops.
	await 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 256; i++) plain = ((plain * 33) ^ i) + 17;
	const afterPlain = timer.getMicroseconds();
	for (let i = 0; i < 256; i++) called = direct(called, i);
	const afterCall = timer.getMicroseconds();
	for (let i = 0; i < 256; i++) bare = await (((bare * 33) ^ i) + 17);
	const afterBare = timer.getMicroseconds();
	for (let i = 0; i < 256; i++) awaited = await ready(awaited, i);
	const afterReady = timer.getMicroseconds();
	if (plain !== called || plain !== bare || plain !== awaited) throw new Error('Ready call mismatch');
	report('inline-us', afterPlain - start);
	report('direct-us', afterCall - afterPlain);
	report('bare-await-us', afterBare - afterCall);
	report('ready-call-us', afterReady - afterBare);
	if (round < 27) setTimeout(run, 60);
}

await run();
