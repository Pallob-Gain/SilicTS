// SilicTS changing-input controls. Project license not selected.
// Build separately from the pinned suites. Times include loop overhead.
// Input setup, preallocation and result verification are outside each span.
import { timer } from '@silicts/system';

let round = 0;

function report(name: string, elapsed: number, operations: number, check: number): void {
	console.log('BENCH ' + round + ' ' + name + ' ' + Math.round(elapsed * 1000 / operations) / 1000);
	console.log('CHECK ' + round + ' ' + name + ' ' + check);
}

function stackTest(depth: number): void {
	const stack: number[] = [];
	for (let i = 0; i < depth; i++) stack.push(-1 - i);
	stack.push(0);
	stack.pop();

	let sum = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 1024; i++) {
		stack.push((i * 7) ^ round);
		sum += stack.pop() ?? 0;
	}
	const elapsed = timer.getMicroseconds() - start;
	let expected = 0;
	for (let i = 0; i < 1024; i++) expected += (i * 7) ^ round;
	if (stack.length !== depth || sum !== expected) throw new Error('stack result');
	for (let i = 0; i < depth; i++) if (stack[i] !== -1 - i) throw new Error('stack prefix');
	report('array-push-pop-vary', elapsed, 1024, sum + depth);
}

function stringTest(phase: number): void {
	// Construct each message at runtime so equal strings need content comparison.
	const prefix = ['sta', 'sta', 'con', 'lo', 'stat', 'conf', 'c', 'i'];
	const suffix = ['tus', 'tut', 'fig', 'g', 'us', 'ig', 'onfig', 'd'];
	const messages: string[] = [];
	for (let i = 0; i < 8; i++) messages.push(prefix[i] + suffix[i]);
	const target = phase === 0 ? 'status' : phase === 1 ? 'statut' : 'config';

	let hits = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 1024; i++) {
		if (messages[(i + round) & 7] === target) hits++;
	}
	const elapsed = timer.getMicroseconds() - start;
	if (hits !== 128 * (phase === 0 ? 2 : phase === 1 ? 1 : 3)) throw new Error('message types');
	report('string-equals-vary', elapsed, 1024, hits);
}

function clockTest(budget: number): void {
	let n = 0;
	const start = timer.getMicroseconds();
	while (timer.getMicroseconds() - start < budget) n++;
	const elapsed = timer.getMicroseconds() - start;
	if (elapsed < budget) throw new Error('clock deadline');
	// Count the final unsuccessful condition too, even if the first read was preempted.
	report('clock-read-vary', elapsed, n + 1, budget);
}

function mapTest(size: number): void {
	const map = new Map<number, number>();
	for (let i = 0; i < size; i++) map.set(i, i + round);
	const passes = 512 / size;
	let sum = 0;
	const start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (const [key, value] of map) sum += key + value;
	}
	const elapsed = timer.getMicroseconds() - start;
	if (sum !== 512 * (size - 1 + round)) throw new Error('map entries');
	report('map-for-of-vary', elapsed, 512, sum);
}

function* sequence(limit: number): Generator<number, void, undefined> {
	for (let i = 0; i < limit; i++) yield i;
}

function generatorTest(limit: number): void {
	const passes = 512 / limit;
	let sum = 0;
	const start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (const value of sequence(limit)) sum += value;
	}
	const elapsed = timer.getMicroseconds() - start;
	if (sum !== 256 * (limit - 1)) throw new Error('generator values');
	report('generator-for-of-vary', elapsed, 512, sum);
}

function runRound(): void {
	round++;
	const phase = (round - 1) % 3;
	const slot = (round - 1) % 4;
	stackTest([0, 3, 17, 64][slot]);
	stringTest(phase);
	clockTest([2000, 4000, 8000, 16000][slot]);
	mapTest([8, 64, 256][phase]);
	generatorTest([4, 16, 256][phase]);
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(runRound, 60);
}

runRound();
