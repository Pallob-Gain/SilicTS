// SilicTS changing-key collection controls. Project license not selected.
// Separate from the pinned suites. Keys are neither consecutive nor known to
// the compiler, except in the dense cases, which overwrite consecutive rows.
// Each timed span covers 512 operations unless it builds a table.
import { timer } from '@silicts/system';

let round = 0;

function report(name: string, size: int, elapsed: i64, operations: int, check: int): void {
	const label = round + ' ' + name + '-' + size + ' ';
	console.log('BENCH ' + label + Math.round(f64(elapsed) * 1000 / operations) / f64(1000));
	console.log('CHECK ' + label + check);
}

function ids(size: int): void {
	// Every other identifier is absent. The order of the queries rotates.
	const known: int[] = [];
	const absent: int[] = [];
	for (let i = 0; i < size; i++) {
		const id = ((i * 37 + round) & (size - 1)) * 7919 + 1000003;
		known.push(id);
		absent.push(id + 1);
	}
	const passes = 512 / size;
	const map = new Map<int, int>();
	const set = new Set<int>();
	let total: int = 0;

	let start = timer.getMicroseconds();
	for (let i = 0; i < size; i++) map.set(known[i], i);
	report('id-set', size, timer.getMicroseconds() - start, size, map.size);

	start = timer.getMicroseconds();
	for (let i = 0; i < size; i++) set.add(known[i]);
	report('id-add', size, timer.getMicroseconds() - start, size, set.size);

	start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (let i = 0; i < size; i++) total += map.get(known[i]) ?? 1000;
	}
	report('id-get', size, timer.getMicroseconds() - start, 512, total);

	total = 0;
	start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (let i = 0; i < size; i++) total += map.get(absent[i]) ?? 3;
	}
	report('id-get-miss', size, timer.getMicroseconds() - start, 512, total);

	total = 0;
	start = timer.getMicroseconds();
	for (let p = 0; p < passes; p += 2) {
		for (let i = 0; i < size; i++) {
			if (set.has(known[i])) total++;
			if (set.has(absent[i])) total += 1000;
		}
	}
	report('id-has', size, timer.getMicroseconds() - start, 512, total);

	start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (let i = 0; i < size; i++) {
			const id = known[i];
			map.set(id, (map.get(id) ?? 0) + 1);
		}
	}
	const elapsed = timer.getMicroseconds() - start;
	report('id-count', size, elapsed, 512, map.get(known[0]) ?? 0);
}

function names(size: int): void {
	// Queries use separate strings, as text read from a message would.
	const known: string[] = [];
	const query: string[] = [];
	const absent: string[] = [];
	for (let i = 0; i < size; i++) {
		const id = ((i * 37 + round) & (size - 1)) * 31 + 100;
		known.push('sensor-' + id);
		query.push('sensor-' + id);
		absent.push('sensor_' + id);
	}
	const passes = 512 / size;
	const map = new Map<string, int>();
	const set = new Set<string>();
	let total: int = 0;

	let start = timer.getMicroseconds();
	for (let i = 0; i < size; i++) map.set(known[i], i);
	report('name-set', size, timer.getMicroseconds() - start, size, map.size);

	start = timer.getMicroseconds();
	for (let i = 0; i < size; i++) set.add(known[i]);
	report('name-add', size, timer.getMicroseconds() - start, size, set.size);

	start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (let i = 0; i < size; i++) total += map.get(query[i]) ?? 1000;
	}
	report('name-get', size, timer.getMicroseconds() - start, 512, total);

	total = 0;
	start = timer.getMicroseconds();
	for (let p = 0; p < passes; p += 2) {
		for (let i = 0; i < size; i++) {
			if (set.has(query[i])) total++;
			if (set.has(absent[i])) total += 1000;
		}
	}
	report('name-has', size, timer.getMicroseconds() - start, 512, total);

	start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (let i = 0; i < size; i++) {
			const name = query[i];
			map.set(name, (map.get(name) ?? 0) + 1);
		}
	}
	const elapsed = timer.getMicroseconds() - start;
	report('name-count', size, elapsed, 512, map.get(known[0]) ?? 0);

	// The body reads the text, so the traversal cannot fold into a sum.
	total = 0;
	start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (const [name, value] of map) if (value > passes) total += name.length;
	}
	report('name-each', size, timer.getMicroseconds() - start, 512, total);
}

function each(size: int): void {
	const map = new Map<int, int>();
	const set = new Set<int>();
	for (let i = 0; i < size; i++) {
		map.set(i * 7919 + round, i);
		set.add(i * 7919 + round);
	}
	const passes = 512 / size;
	let low: int = 0;
	let high: int = 0;
	let start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (const [key, value] of map) {
			if (value < p) low += value; else high += key & 255;
		}
	}
	report('map-each', size, timer.getMicroseconds() - start, 512, low + high);

	low = 0;
	start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (const item of set) if ((item & 1) === 0) low++;
	}
	report('set-each', size, timer.getMicroseconds() - start, 512, low);
}

function replace(size: int): void {
	// Every write finds its row, so no table grows.
	const dense = new Map<int, int>();
	const sparse = new Map<int, int>();
	const set = new Set<int>();
	for (let i = 0; i < size; i++) {
		dense.set(i, 0);
		sparse.set(i * 7919 + round, 0);
		set.add(i);
	}
	const passes = 512 / size;
	let start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (let i = 0; i < size; i++) dense.set(i, i + p);
	}
	report('dense-replace', size, timer.getMicroseconds() - start, 512, (dense.get(size - 1) ?? 0) + dense.size);

	start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (let i = 0; i < size; i++) set.add(i);
	}
	report('dense-readd', size, timer.getMicroseconds() - start, 512, set.size);

	start = timer.getMicroseconds();
	for (let p = 0; p < passes; p++) {
		for (let i = 0; i < size; i++) sparse.set(i * 7919 + round, i + p);
	}
	report('id-replace', size, timer.getMicroseconds() - start, 512, (sparse.get(round) ?? 0) + sparse.size);
}

function runRound(): void {
	round++;
	for (const size of [8, 64]) {
		ids(size);
		names(size);
		each(size);
		replace(size);
	}
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(runRound, 60);
}

runRound();
