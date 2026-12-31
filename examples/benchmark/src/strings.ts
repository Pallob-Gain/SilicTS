// SilicTS NG5 changing-input string controls. Project license not selected.
// Separate from the pinned suites. Each timed span includes 768 operations.
import { timer } from '@silicts/system';

let round = 0;

function report(name: string, elapsed: i64, check: int): void {
	console.log('BENCH ' + round + ' ' + name + ' ' + Math.round(f64(elapsed) * 1000 / 768) / f64(1000));
	console.log('CHECK ' + round + ' ' + name + ' ' + check);
}

function compare(name: string, left: string[], right: string[], expected: int): void {
	const size = left.length;
	let index = round % size;
	let hits = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 768; i++) {
		if (left[index] === right[index]) hits++;
		if (++index === size) index = 0;
	}
	const elapsed = timer.getMicroseconds() - start;
	if (hits !== expected) throw new Error('string equality');
	report(name, elapsed, hits);
}

function comparisons(): void {
	// Build distinct equal strings at runtime. The equal-length collision
	// pair has FNV-1a 0x98d8fb86 in both directions.
	const heads = ['gam', 'gamm'];
	const tails = ['ma', 'a'];
	const near = ['mb', 'b'];
	const equal: string[] = [];
	const different: string[] = [];
	for (let i = 0; i < 2; i++) {
		equal.push(heads[i] + tails[i]);
		different.push(heads[i] + near[i]);
	}
	const literal = ['gamma', 'gamma'];
	const hashes = ['dsmmekes', 'vamkpxtr'];
	const swapped = ['vamkpxtr', 'dsmmekes'];
	compare('string-equals-changing',
		[equal[0], different[0], hashes[0], equal[1], different[1], hashes[1]],
		['gamma', 'gamma', swapped[0], 'gamma', 'gamma', swapped[1]], 256);
	compare('string-equals-changing-equal', equal, literal, 768);
	compare('string-equals-changing-prefix', different, literal, 0);
	compare('string-equals-changing-collision', hashes, swapped, 0);
}

function builder(): void {
	const initial = round % 32;
	const sample = round & 63;
	let text = '';
	for (let i = 0; i < initial; i++) text += 'ab';
	let sum: int = 0;
	const start = timer.getMicroseconds();
	for (let i = 0; i < 768; i++) {
		text += 'ab';
		if (text.length === 64) {
			sum += text.charCodeAt(sample);
			text = '';
		}
	}
	const elapsed = timer.getMicroseconds() - start;
	if (sum !== 24 * (97 + (sample & 1)) || text.length !== 2 * initial) throw new Error('string builder');
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) !== 97 + (i & 1)) throw new Error('builder tail');
	report('string-builder', elapsed, sum + text.length);
}

function labelCheck(total: int, label: string): int {
	let check = total * 100;
	for (let i = 0; i < label.length; i++) check += label.charCodeAt(i);
	return check;
}

function labels(): void {
	const first = round * 37 % 1000;
	const end = first + 768;
	let label = '';
	let total: int = 0;
	let start = timer.getMicroseconds();
	for (let i = first; i < end; i++) {
		label = 'v=' + (i % 1000);
		total += label.length;
	}
	let elapsed = timer.getMicroseconds() - start;
	report('label-format-int', elapsed, labelCheck(total, label));

	total = 0;
	label = '';
	start = timer.getMicroseconds();
	for (let i = first; i < end; i++) {
		label = 'v=' + (i * 0.5);
		total += label.length;
	}
	elapsed = timer.getMicroseconds() - start;
	report('label-format-double', elapsed, labelCheck(total, label));
}

function runRound(): void {
	round++;
	comparisons();
	builder();
	labels();
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(runRound, 60);
}

runRound();
