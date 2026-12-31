// SilicTS Map growth control. Project license not selected.
// Separate from the pinned suites. `grow` fills a new table. `refill` clears
// that table and inserts the same keys again. The cleared table keeps its rows'
// memory, so both do the same insertions and only `grow` enlarges the rows.
import { timer } from '@silicts/system';
import { fillDoubles, fillNames, fillWords, keys, names } from './growth-cases';

let round = 0;

function report(name: string, size: int, elapsed: i64, check: int): void {
	const label = round + ' ' + name + '-' + size + ' ';
	console.log('BENCH ' + label + Math.round(f64(elapsed) * 1000 / size) / f64(1000));
	console.log('CHECK ' + label + check);
}

function words(size: int, list: int[]): void {
	let start = timer.getMicroseconds();
	const map = new Map<int, int>();
	fillWords(map, list);
	report('words-grow', size, timer.getMicroseconds() - start, map.size);
	map.clear();
	start = timer.getMicroseconds();
	fillWords(map, list);
	report('words-refill', size, timer.getMicroseconds() - start, map.get(list[size - 1]) ?? -1);
}

function doubles(size: int, list: int[]): void {
	let start = timer.getMicroseconds();
	const map = new Map<int, f64>();
	fillDoubles(map, list);
	report('doubles-grow', size, timer.getMicroseconds() - start, map.size);
	map.clear();
	start = timer.getMicroseconds();
	fillDoubles(map, list);
	report('doubles-refill', size, timer.getMicroseconds() - start, int((map.get(list[size - 1]) ?? -1) * 2));
}

function texts(size: int, list: string[]): void {
	let start = timer.getMicroseconds();
	const map = new Map<string, int>();
	fillNames(map, list);
	report('names-grow', size, timer.getMicroseconds() - start, map.size);
	map.clear();
	start = timer.getMicroseconds();
	fillNames(map, list);
	report('names-refill', size, timer.getMicroseconds() - start, map.get(list[size - 1]) ?? -1);
}

function run(): void {
	round++;
	for (let size = 64; size <= 4096; size *= 4) {
		const list = keys(size, round);
		words(size, list);
		doubles(size, list);
		texts(size, names(list));
	}
	console.log('ROUNDEND ' + round);
	if (round < 27) setTimeout(run, 60);
}

setTimeout(run, 60);
