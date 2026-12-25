// SilicTS scalar continuations and private IteratorResults. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import ts from 'typescript';
import { COLLECTION } from '../compiler/collections.mjs';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

const source = `
function* range(from:i32, until:i32, step:i32): Generator<i32,void,undefined> {
	for (let i = from; i < until; i += step) yield i - from;
}
function* relay(n:i32, offset:i32): Generator<i32,void,undefined> {
	const start = n + offset, end = start * 2;
	yield* range(start, end + 1, 2);
}
function* outer(n:i32): Generator<i32,void,undefined> {
	const delta = n & 3;
	yield* relay(n + 1, delta);
}
function collect(n:i32) {
	let sum = 0;
	for (const x of outer(n++)) { sum += x; n = -1; }
	console.log('sum', sum, n);
}
collect(-3);
collect(2);
collect(6);

async function ticks() {
	for (let i = 0; i < 12; ++i) { await 0; console.log('tick', i); }
}
async function consume(limit:i32) {
	let index = 0, total = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<i32,undefined>> {
				if (index === limit) return { done: true, value: undefined };
				return { done: false, value: index++ };
			} };
		}
	};
	for await (const x of stream) total += x;
	console.log('forward', total, index);
}
async function reverse(start:i32) {
	let diff = 13;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<i32,undefined>> {
				return start > 0 ? { done: false, value: start-- } : { done: true, value: undefined };
			} };
		}
	};
	for await (const x of stream) diff = x - diff;
	console.log('reverse', diff, start);
}
async function shared() {
	let index = 0, total = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IterationResult<i32>> {
				if (index < 5) return { value: index++ };
				return { done: true };
			} };
		}
	};
	Promise.resolve(4).then(n => { index = n; total = 8; });
	for await (const x of stream) total += x;
	console.log('shared', total, index);
}
async function adapted(n:i32) {
	for await (const x of outer(n)) { console.log('adapted', x); break; }
	console.log('closed');
}
const other = ticks();
await consume(0);
await consume(3);
await reverse(3);
await shared();
await adapted(3);
await other;

function* sample(first:i32): Generator<i32 | undefined, undefined, undefined> {
	yield first;
	yield undefined;
	yield first + 1;
}
async function snapshots() {
	const cursor = sample(8), alias = cursor;
	const initial = cursor.next(), saved = initial;
	await Promise.resolve(0).then(() => console.log('peer', alias.next().done));
	const later = cursor.next();
	const last = cursor.next();
	console.log('sample', initial.done, saved.value, later.done, later.value, last.done, last.value);
	const list = [2, 3].values();
	const step = list.next();
	console.log('list', list.next().value, step.done, step.value);
}
await snapshots();
function* completed(): Generator<i32,i32,undefined> {
	yield 1;
	return 42;
}
function* cleanup(): Generator<i32,i32 | undefined,undefined> {
	try { yield 2; } finally { yield 3; }
	return;
}
function visible() {
	const cursor = completed();
	const first = cursor.next(), second = cursor.next();
	console.log('returned', first.value, second.value);
	const partial = cleanup();
	console.log('suspended', partial.next().value, partial.return(9).value);
	const finish = partial.next();
	console.log('finish', finish.value, finish.done);
	const publicCursor = sample(2);
	const a = publicCursor.next(), b = publicCursor.next();
	console.log('identity', a === b, a.value);
}
visible();
`;

test('scalar async steps retain one checkpoint, one counter update and one reduction', () => {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts' });
	const code = name => {
		const { id } = sourceMap.functions.find(fn => fn.name === name);
		const base = instructionOffset(binary, id);
		return Array.from({ length: binary.readUInt32LE(base - 4) }, (_, pc) => {
			const p = base + pc * 8;
			return { op: binary[p], a: binary[p + 1], b: binary.readUInt16LE(p + 2), c: binary.readUInt32LE(p + 4) };
		});
	};
	for (const name of ['consume', 'reverse']) {
		const body = code(name);
		const start = body.findIndex(i => i.op === OP.POLL);
		const back = body.findIndex((i, pc) => pc > start && i.op === OP.JUMP && i.c === start);
		assert.ok(start > 0 && start < back);
		const loop = body.slice(start, back);
		const [guard, update, fold] = loop.filter(i => i.op === OP.PRIMITIVE);
		const waits = loop.filter(i => i.op === OP.AWAIT);
		assert.equal(waits.length, 1);
		assert.equal(waits[0].b, guard.a);
		assert.ok(loop.indexOf(update) < loop.indexOf(waits[0]) && loop.indexOf(waits[0]) < loop.indexOf(fold));
		assert.ok(fold.a === fold.b || fold.a === fold.c >>> 16);
		assert.ok(!loop.slice(loop.indexOf(waits[0])).some(i => i.op === OP.MOVE));
	}
	const shared = code('shared'), resume = shared.findIndex(i => i.op === OP.AWAIT);
	assert.ok(shared.slice(resume + 1).some(i => i.op === OP.CELL_GET));
	assert.ok(shared.slice(resume + 1).some(i => i.op === OP.CELL_SET));
	for (const name of ['range', 'relay', 'outer']) assert.ok(!sourceMap.functions.some(fn => fn.name === name));
	for (const name of ['collect', 'adapted']) assert.ok(code(name).some(i => i.op === OP.POLL));
	assert.equal(code('adapted').filter(i => i.op === OP.AWAIT).length, 4);
	const snapshots = code('snapshots');
	assert.deepEqual(snapshots.filter(i => i.op === OP.GENERATOR_RESUME).map(i => i.b), [3, 4, 3, 4, 3, 4]);
	assert.ok(!snapshots.some(i => i.op === OP.VALUE_OP && i.b === COLLECTION.NEXT));
	assert.ok(snapshots.some(i => i.op === OP.VALUE_OP && i.b === COLLECTION.CURSOR_DONE));
	assert.ok(!code('visible').some(i => i.op === OP.GENERATOR_RESUME));
});

test('mutable, captured, narrowed and effectful relay inputs keep their activation', () => {
	const { binary, sourceMap } = compileSourceArtifact(`
let offset = 1;
function read(n:i32) { console.log(n); return n; }
function* leaf(stop:i32): Generator<i32,void,undefined> {
	for (let i = 0; i < stop; ++i) yield i;
}
function* captured(n:i32): Generator<i32,void,undefined> {
	const stop = n + offset;
	yield* leaf(stop);
}
function* effects(n:i32): Generator<i32,void,undefined> {
	const stop = read(n);
	yield* leaf(stop);
}
function* mutable(n:i32): Generator<i32,void,undefined> {
	let stop = n;
	yield* leaf(++stop);
}
function* narrow(n:i32): Generator<i32,void,undefined> {
	const stop:u8 = n;
	yield* leaf(stop);
}
function* raw(): Generator<i32,void,undefined> { yield* [4, 5]; }
function check() {
	for (const n of captured(2)) console.log(n);
	for (const n of effects(2)) console.log(n);
	for (const n of mutable(3)) console.log(n);
	for (const n of narrow(258)) console.log(n);
	const cursor = raw();
	const step = cursor.next();
	console.log(step.done, step.value);
}
check();
`, { fileName: 'fixture.ts' });
	for (const name of ['captured', 'effects', 'mutable', 'narrow', 'raw'])
		assert.ok(sourceMap.functions.some(fn => fn.name === name), name);
	const base = instructionOffset(binary, sourceMap.functions.find(fn => fn.name === 'check').id);
	const count = binary.readUInt32LE(base - 4);
	assert.ok(Array.from({ length: count }, (_, i) => binary[base + 8 * i]).includes(OP.INVOKE_METHOD));
});

test('computed bounds, peer changes, injected returns and private result snapshots match Node',
	{ timeout: 360000 }, t => {
		const js = ts.transpileModule(source, {
			compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
		});
		const oracle = spawnSync(process.execPath, ['--input-type=module', '-e', js.outputText],
			{ encoding: 'utf8', windowsHide: true, timeout: 5000 });
		assert.ifError(oracle.error);
		assert.equal(oracle.status, 0, oracle.stderr);
		return compareTyped(t, source, oracle.stdout.trimEnd().split(/\r?\n/),
			ir => assert.match(ir, /call i32 @uvm_aot_generator_resume\(/));
	});
