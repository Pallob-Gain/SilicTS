// SilicTS constant numeric lists in firmware flash. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { compareCountdown, compareTyped } from './typed-executors.mjs';

// A program keeps its lists in the image from this many elements on.
const MINIMUM = 64;
const flashLists = { flashLists: true };

// One more list that nothing can change, long enough for the whole program.
const padding = Array.from({ length: MINIMUM }, (_, i) => i * 37 % 101 + 1);
const padded = source => `
	const padding: int[] = [${padding}];
	function pad(index: int): int { return padding[index]; }
	if (pad(1) !== 38) console.log('wrong padding');
	${source}`;

// Element values of every other literal that the firmware IR keeps in the image.
function tables(ir) {
	const all = kept(ir), at = all.indexOf(`32 ${padding.join(' ')}`);
	assert.ok(at >= 0, 'the padding is in the image');
	return all.toSpliced(at, 1);
}
function kept(ir) {
	const words = new Map([...ir.matchAll(/^(@uvm_table_\d+_\d+)_words = internal unnamed_addr constant \[\d+ x i(\d+)\] \[([^\]]*)\]/gm)]
		.map(([, name, bits, items]) => [name, [Number(bits), ...items.split(', ').map(item => BigInt.asUintN(64, BigInt(item.split(' ')[1])))]]));
	for (const name of words.keys()) {
		assert.match(ir, new RegExp(`^${name} = internal unnamed_addr constant \\{ ptr, ptr, i32, i32, i32, i32 \\}`, 'm'));
		assert.equal(ir.split(`call i32 @uvm_aot_list_table(ptr %ctx, ptr ${name},`).length, 2);
	}
	return [...words.values()].map(items => items.map(Number).join(' ')).sort();
}

test('lists that only hand out elements stay in the image', { timeout: 360000 }, t => compareTyped(t, padded(`
	const wave: int[] = [3, -1, 4, 1, 5];
	const small: i8[] = [-128, 127, 0, 1];
	const half: u16[] = [65535, 1, 2, 3];
	const single: f32[] = [0.5, -0.0, 1e10, 3];
	const wide: u64[] = [9007199254740991, 1, 4294967296, 0];
	function pick(index: int): int { return wave[index]; }
	function total(): int {
		let sum = 0;
		for (let i = 0; i < wave.length; i++) sum += wave[i];
		for (const item of wave) sum += item;
		return sum;
	}
	const one = (index: int) => single[index];
	const big = (index: int) => wide[index];
	function local(index: int): int {
		const steps: int[] = [10, 20, 30, 40];
		const alias = steps;
		return alias[index] + steps.length;
	}
	const read = (index: int) => small[index] + half[index];
	const reads = [read];
	console.log(pick(1), total(), local(2), reads[0](0), reads[0](1));
	console.log(one(0), 1 / one(1), one(2), String(big(0)), String(big(2)));
	let sum = 0;
	for (let i = 0; i < 300; i++) sum += local(i & 3) + total();
	console.log(sum);
	try { pick(5); } catch (error) { console.log('never'); }
`), ['-1 24 34 65407 128', '0.5 -Infinity 10000000000 9007199254740991 4294967296', '15900'], ir => {
	// `local` stands in the loop and has a call. The linked image holds equal tables once.
	assert.deepEqual([...new Set(tables(ir))], [
		'16 65535 1 2 3', '32 10 20 30 40', '32 1056964608 2147483648 1343554297 1077936128',
		'32 3 4294967295 4 1 5', '64 9007199254740991 1 4294967296 0', '8 128 127 0 1',
	].sort());
}, 'panic: index 5.0 outside sequence of length 5', undefined, flashLists));

test('long literals keep their charges in loops, handlers and async bodies', { timeout: 360000 }, t => {
	const long = Array.from({ length: 300 }, (_, i) => i * 919 % 1000), expected = [
		`${long.reduce((sum, item, i) => sum + item * (i % 7), 0)}`, '1310', '60 caught', '26',
	];
	return compareTyped(t, padded(`
		function weighted(): int {
			const table: int[] = [${long}];
			let sum = 0;
			for (let i = 0; i < table.length; i++) sum += table[i] * (i % 7);
			return sum;
		}
		function nested(rounds: int): int {
			let sum = 0;
			for (let round = 0; round < rounds; round++) {
				const steps: i16[] = [1, 2, 4, 8, 16, 100];
				for (let i = 0; i < steps.length; i++) sum += steps[i];
			}
			return sum;
		}
		function guarded(fail: boolean): int {
			let sum = 0;
			try {
				const steps: int[] = [10, 20, 30, 40];
				for (let i = 0; i < 3; i++) sum += steps[i];
				if (fail) throw new Error('caught');
			} catch (error) { console.log(sum, error.message); }
			return sum;
		}
		async function later(): Promise<int> {
			const steps: int[] = [5, 6, 7, 8];
			let sum = 0;
			for (let i = 0; i < 4; i++) { sum += steps[i]; await null; }
			return sum;
		}
		console.log(weighted());
		console.log(nested(10));
		guarded(true);
		later().then(sum => console.log(sum));
	`), expected, ir => {
		assert.deepEqual(tables(ir), [`32 ${long.join(' ')}`, '16 1 2 4 8 16 100', '32 10 20 30 40', '32 5 6 7 8'].sort());
		assert.match(ir, /^@uvm_table_\d+_\d+_polls = internal unnamed_addr constant \[[12] x i32\]/m);
	}, undefined, app => compareCountdown(app, expected), flashLists);
});

// Suspended frames and mixed bodies write native locals back at the next
// effect, so the literal has to publish the values that outlive it. Each list
// has one read with a computed index. Without it, registers hold the elements.
test('numbers computed before a literal survive it', { timeout: 720000 }, async t => {
	const expected = ['43 21 7 -2.5 true', 'late 3.75 26', '45 5', '2209 26 45', '40 47 6 false', '1060 0.5 true 3'];
	await compareTyped(t, padded(`
		function read(i: int): int { return i * 7; }
		function half(value: int): f64 { return value * 0.5; }
		async function scaled(y: int): Promise<int> {
			const x = read(y) + 1;
			const steps: int[] = [5, 6, 7, 8];
			await null;
			return x * 100 + steps[y - 2] + y;
		}
		async function mixed(y: int): Promise<int> {
			const ratio = half(y) + 0.25;
			const big = read(y) > 40;
			let sum = y + 12;
			try {
				const steps: int[] = [5, 6, 7, 8];
				await null;
				sum += steps[y - 5];
				if (big) throw new Error('late');
			} catch (error) {
				await null;
				console.log(error.message, ratio, sum);
			}
			return sum;
		}
		async function looped(rounds: int): Promise<int> {
			let sum = 0;
			let last = 0;
			for (let i = 0; i < rounds; i++) {
				const weight = read(i) + i;
				const steps: i16[] = [1, 2, 3, 4, 5];
				await null;
				sum += weight + steps[i] - i * 5;
				last = steps[i];
			}
			console.log(sum, last);
			return sum;
		}
		function* walk(start: int): Generator<int, void, undefined> {
			const x = read(start) + 5;
			const steps: int[] = [5, 6, 7, 8];
			yield x;
			yield x + steps[2];
		}
		function consumed(start: int): boolean {
			const base = read(start) * 50;
			const ratio = half(start - 2);
			const odd = start % 2 === 1;
			const steps: u8[] = [1, 2, 3, 4];
			let sum = 0;
			for (const item of walk(0)) sum += item * steps[1];
			sum -= 29;
			console.log(base + sum + steps[start] + 1, ratio, odd, steps[2]);
			return odd;
		}
		const base = read(3);
		let level = base * 2 + 1;
		const ratio = half(-5);
		const odd = level % 2 === 1;
		const steps: int[] = [5, 6, 7, 8];
		await null;
		console.log(level, base, steps[base - 19], ratio, odd);
		const results = await Promise.all([scaled(3), mixed(7), looped(5)]);
		console.log(results[0], results[1], results[2]);
		const items = walk(5);
		console.log(items.next().value, items.next().value, steps[1], items.next().done !== true);
		consumed(3);
	`), expected, ir => assert.equal(tables(ir).length, 6), undefined, app => compareCountdown(app, expected), flashLists);
});

test('lists that anything could change are built as before', { timeout: 360000 }, t => compareTyped(t, padded(`
	const written: int[] = [1, 0, 0, 0];
	const alias = written;
	function write(index: int): void { const again = alias; again[index] = 9; }
	const pushed: int[] = [2, 0, 0, 0];
	function grow(): int { return pushed.push(1); }
	const searched: int[] = [3, 0, 0, 0];
	function find(item: int): boolean { return searched.includes(item); }
	function own(index: int): int { const list: int[] = [4, 0, 0, 0]; list[index] = 9; return list[0] + list[1]; }
	function closures(): (() => int)[] {
		const captured: int[] = [5, 0, 0, 0];
		return [() => { captured[0] += 1; return captured[0]; }];
	}
	const short: int[] = [6, 0, 0];
	function third(index: int): int { return short[index]; }
	const mixed: int[] = [7, 0, 0, grow()];
	function last(index: int): int { return mixed[index]; }
	write(1);
	const next = closures()[0];
	next();
	console.log(written[1], pushed[4], find(3), find(4), own(1), next(), third(0), last(3));
`), ['9 1 true false 13 7 6 5'], ir => {
	assert.deepEqual(tables(ir), []);
	assert.equal(ir.match(/ call i32 @uvm_aot_list_table\(/g).length, 1);
	// Every one of them is a primitive list, so only the proof decides. The
	// skipped constructor of the padding is still in the text.
	assert.equal(ir.match(/ = call i32 @uvm_aot_primitive_list_new\(/g).length, 8);
	assert.doesNotMatch(ir, / = call i32 @uvm_aot_value_op\(ptr %ctx, i32 \d+, i32 219,/);
}, undefined, undefined, flashLists));

test('a program with few constant elements, or without the option, builds every list', { timeout: 180000 }, async t => {
	const emitter = resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'release', 'uvm-aot' + (process.platform === 'win32' ? '.exe' : ''));
	if (!existsSync(emitter)) {
		assert.notEqual(process.env.UVM_REQUIRE_LLVM, '1', `missing ${emitter}`);
		return t.skip('uvm-aot is not built');
	}
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'constant-lists-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm'), llvm = join(dir, 'app.ll');
	const emit = async (elements, ...options) => {
		const items = padding.slice(0, elements - 20);
		await writeFile(input, compileSource(`
			const first: int[] = [${items}];
			const second: u8[] = [${padding.slice(0, 20)}];
			// This one can change, so its elements do not count.
			const third: int[] = [${padding}];
			function read(index: int): int { third[index] = 0; return first[index] + second[index] + third[index]; }
			console.log(read(1), read(2));
		`, { fileName: 'fixture.ts' }));
		const result = spawnSync(emitter, [input, '--emit-llvm', llvm, '--fixed-shape', ...options], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
		assert.equal(result.status, 0, result.stderr);
		return kept(await readFile(llvm, 'utf8')).length;
	};
	assert.equal(await emit(MINIMUM, '--flash-lists'), 2);
	assert.equal(await emit(MINIMUM - 1, '--flash-lists'), 0);
	assert.equal(await emit(MINIMUM), 0);
});
