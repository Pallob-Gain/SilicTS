// SilicTS seeded UVM38 differential checks. Project license not selected.
// Run with node --test tools/typed-fuzz.mjs. Set SILICTS_FUZZ_SEED to replay.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import ts from 'typescript';
import { compareTyped } from '../tests/typed-executors.mjs';
import { loopFixture } from '../tests/integer-loop-fixtures.mjs';

const seed = Number(process.env.SILICTS_FUZZ_SEED ?? 0x51c738);
assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff, 'Expected a 32-bit unsigned seed');

// Build one package per seed. Keep values in the common JavaScript/TS
// domain so Node supplies an independent oracle even for exceptional paths.
function fixture(initial) {
	let state = initial;
	const pick = n => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 8) % n;
	};
	const cases = [];
	for (let id = 0; id < 6; id++) {
		const limit = 6 + pick(19), trigger = pick(limit), stride = 1 + pick(3);
		const start = [0, 1, 2147483646, 4294967293, -2, 0.5][id];
		const field = pick(2) ? 'x' : 'y';
		const operation = ['+', '-', '*'][pick(3)];
		const key = ['i', 'i % 3', 'i % 8', 'i % 9'][pick(4)];
		cases.push(`
function sample${id}() {
	const points: Point[] = [];
	const values = new Map<number, number>();
	let sum = ${start};
	for (let i = 0; i < ${limit}; i += ${stride}) {
		const point = new Point(i, i + ${pick(7)});
		sum += point.x ${operation} point.y;
		points.push(point);
		values.set(${key}, sum);
	}
	const keep = points[0];
	points[0] = new Point(0, 0);
	keep.${field} += ${trigger};
	let hash = 0;
	for (const [k, v] of values) {
		if (k === ${trigger}) values.delete(k);
		hash += choose(v, k) + (values.get(k) ?? -1);
	}
	const bytes = new Uint8Array(${limit});
	for (let i = 0; i < bytes.length; i++) bytes[i] = i * ${1 + pick(128)};
	console.log(${id}, sum, hash, keep.x, keep.y, points[0].${field}, bytes[${trigger}]);
}
sample${id}();`);
	}
	const count = 5 + pick(11), pause = 1 + pick(count - 1);
	return `
class Point {
	x: number;
	y: number;
	constructor(x: number, y: number) { this.x = x; this.y = y; }
}
function abs(n: number) { return n < 0 ? -n : n; }
function choose(n: number, k: number) { return n < k ? abs(n - k) : abs(n + k); }
${cases.join('\n')}

async function drain() {
	let cursor = 0;
	const source = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<number, undefined>> {
				if (cursor === ${count}) return { done: true, value: undefined };
				return { done: false, value: cursor++ };
			} };
		}
	};
	let total = 0;
	for await (const value of source) {
		total += value;
		if (value === ${pause}) Promise.resolve(value).then(n => console.log('queued', n));
	}
	console.log('finished', cursor, total);
}
const pending = drain();
console.log('started');
await pending;
`;
}

test(`typed differential seed ${seed}`, { timeout: 360000 }, async t => {
	const source = fixture(seed);
	const { outputText } = ts.transpileModule(source, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
	});
	const oracle = spawnSync(process.execPath, ['--input-type=module'], {
		input: outputText, encoding: 'utf8', windowsHide: true, timeout: 10000,
	});
	assert.ifError(oracle.error);
	assert.equal(oracle.status, 0, oracle.stderr);
	await compareTyped(t, source, oracle.stdout.trimEnd().split(/\r?\n/), ir => {
		assert.match(ir, /call i32 @uvm_aot_await\(/);
	});
});

test(`integer loop shapes seed ${seed}`, { timeout: 360000 }, async t => {
	const source = loopFixture(seed);
	const { outputText } = ts.transpileModule(source, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
	});
	const oracle = spawnSync(process.execPath, ['--input-type=module'], {
		input: outputText, encoding: 'utf8', windowsHide: true, timeout: 10000,
	});
	assert.ifError(oracle.error);
	assert.equal(oracle.status, 0, oracle.stderr);
	await compareTyped(t, source, oracle.stdout.trimEnd().split(/\r?\n/), ir => {
		assert.match(ir, /^define i32 @uvm_aot_fn_\d+\(ptr %ctx\)/m);
	});
});
