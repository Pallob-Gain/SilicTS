// SilicTS synchronous generator cursor parity. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';

const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
	process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');

async function check(t, source, pairs, awaits) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'cursor.ts' });
	const cursors = [];
	let suspensions = 0;
	for (const { id } of sourceMap.functions) {
		const base = instructionOffset(binary, id), count = binary.readUInt32LE(base - 4);
		for (let pc = 0; pc < count; pc++) {
			const p = base + pc * 8;
			if (binary[p] === OP.AWAIT) suspensions++;
			if (binary[p] === OP.GENERATOR_RESUME && binary.readUInt16LE(p + 2) >= 3)
				cursors.push([binary.readUInt16LE(p + 2), binary.readUInt32LE(p + 4)]);
		}
	}
	if (awaits !== undefined) assert.equal(suspensions, awaits);
	assert.equal(cursors.length, pairs * 2);
	for (let i = 0; i < cursors.length; i += 2) {
		const window = cursors[i][1];
		assert.equal(window >>> 16, 1);
		assert.deepEqual(cursors.slice(i, i + 2), [[3, window], [4, window]]);
	}
	const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
	const oracle = spawnSync(process.execPath, ['--input-type=module', '-e', js.outputText], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
	assert.ifError(oracle.error);
	assert.equal(oracle.status, 0, oracle.stderr);
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'generator-cursor-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, 'app.uvm');
	await writeFile(file, binary);
	const result = spawnSync(runtime, [file], { input: 'reset\nquit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const frames = decodeOutput(result.stdout);
	const expected = oracle.stdout.trimEnd().split(/\r?\n/);
	for (const frame of frames) assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
	if (awaits !== undefined) {
		// Async work may emit several snapshots per run.
		assert.deepEqual(frames.flatMap(f => f.logs), [...expected, ...expected]);
	} else {
		assert.equal(frames.length, 2);
		for (const frame of frames) assert.deepEqual(frame.logs, expected);
	}
}

test('immutable generator aliases, captures and direct nested calls preserve identity and order', t => check(t, `
let offset = 5;
function arg(x: i32) { console.log('arg', x); return x; }
function* pair(a: i32, b: i32): Generator<i32, void, undefined> {
	try { yield offset + a; yield offset + b; } finally { console.log('close', a); }
}
for (const x of (pair(arg(1), arg(2)))) { console.log('start', x); break; }
const make = pair;
const cursor = make(3, 4), alias = cursor;
console.log('identity', cursor[Symbol.iterator]() === alias);
console.log('manual', cursor.next().value);
offset = 10;
for (const x of alias) console.log('rest', x);
console.log('end', cursor.next().done);
function outer(n: i32) {
	function* nested(x: i32, y: i32): Generator<i32, void, undefined> {
		yield x * y + n;
	}
	for (const x of nested(2, 3)) console.log('nested', x);
}
outer(5);
const fn = function* (n: i32): Generator<i32 | undefined, void, undefined> {
	yield undefined;
	yield n;
};
function* containing(): Generator<i32, void, undefined> {
	function* nested(): Generator<i32, void, undefined> { yield* [4, 9]; }
	yield 1;
}
for (const x of containing()) console.log('plain', x);
for (const x of fn(42)) console.log('expr', x);
`, 5));

test('generator cursors preserve public return and throw across yielding cleanup and abrupt close', t => check(t, `
function* values(): Generator<i32, i32 | undefined, undefined> {
	try { yield 1; yield 2; } finally { yield 3; console.log('cleanup'); }
	return 7;
}
const it = values();
for (const x of it) { console.log('break', x); break; }
console.log('close done', it.next().done);
const partial = values();
console.log(partial.next().value, partial.return(9).value);
for (const x of partial) console.log('unexpected', x);
console.log('completed', partial.next().done);
const injected = values();
console.log('injected', injected.next().value, injected.throw(new Error('sent')).value);
try { for (const x of injected) console.log('unexpected', x); }
catch (e) { if (e instanceof Error) console.log('caught', e.message); else throw e; }
function* failing(): Generator<i32, void, undefined> {
	try { yield 1; } finally { throw new Error('cleanup-failure'); }
}
const throwing = failing();
try { for (const x of throwing) throw new Error('original'); }
catch (e) { if (e instanceof Error) console.log('caught', e.message); else throw e; }
function leave() {
	const cursor = failing();
	try { for (const x of cursor) return x; }
	catch (e) { if (e instanceof Error) console.log('caught', e.message); else throw e; }
	return 0;
}
console.log('result', leave());
`, 5));


// Integer bounds admit direct induction. Keep the fractional variant as a
// separate control so the fast path cannot truncate or round an f32 bound.
for (const [kind, bound, pairs] of [['i32', 2, 2], ['f32', 1.25, 5]])
test('private count generators preserve argument snapshots and per-item bindings for ' + kind, t => check(t, `
function* forward(end: ${kind}): Generator<i32, void, undefined> {
	for (let i = 0; i < end; i++) yield i;
}
function* back(end: i32): Generator<i32, void, undefined> {
	for (let i = 4; i >= end; --i) { yield i; }
}
let end = 5;
const callbacks: (() => i32)[] = [];
for (const i of forward(end++)) {
	end = 0;
	if (i === 2) continue;
	callbacks.push(() => i);
}
console.log(callbacks[0](), callbacks[3](), end);
for (const i of back(2)) console.log(i);
for (const i of forward(${bound})) console.log(i);
for (const i of back(9)) console.log('unexpected', i);
for (const i of forward(5)) { if (i === 2) break; console.log(i); }
const publicCursor = forward(4);
console.log(publicCursor.next().value);
for (const i of publicCursor) console.log(i);
function* withEffects(n: i32): Generator<i32, void, undefined> {
	for (let i = 0; i < n; ++i) { console.log('side effect'); yield i; }
}
for (const i of withEffects(1)) console.log(i);
`, pairs));

// Both steps emit the same values. A floating induction variable still
// needs the cursor protocol for both the synchronous and async consumers.
for (const [kind, step, pairs, awaits] of [['i32', 1, 0, 11], ['f32', 0.5, 2, 14]])
test('private numeric filters preserve captures and await emitted items for ' + kind, t => check(t, `
function* choose(start:i32, stop:i32, stride:i32, mask:i32): Generator<i32,void,undefined> {
	for (let i=start; i<stop; i+=stride) {
		const bits = i & mask, shifted = i + 7;
		const score:i32 = shifted * 2;
		if (bits === 0) { yield score + i; }
	}
}
function* down(start:${kind}, stride:${kind}): Generator<${kind},void,undefined> {
	for (let i=start; i>=0; i-=stride) {
		if (i % 3 !== 0) continue;
		yield i;
	}
}
function* offset(stop:i32): Generator<i32,void,undefined> {
	for (let i=0; i<stop; ++i) {
		const value = i * 3;
		yield value - 1;
	}
}
function run() {
	let end=8, mask=1;
	const callbacks: (() => i32)[] = [];
	for (const value of choose(0, end, 1, mask)) {
		end=0; mask=7;
		if (value === 20) continue;
		callbacks.push(() => value);
	}
	console.log('kept',callbacks[0](),callbacks[1](),callbacks[2]());
	for (const n of down(10,1)) console.log('down',n);
	for (const n of choose(0,2,0,1)) { console.log('zero',n); break; }
	for (const n of offset(3)) console.log('offset',n);
}
async function consume() {
	for await (const n of choose(1,16,2,1)) console.log('unexpected',n);
	console.log('filtered');
	for await (const n of down(10,${step})) {
		console.log('item',n);
		if (n === 6) break;
	}
	console.log('closed');
}
async function ticks() {
	for (let k=0; k<12; ++k) { await 0; console.log('peer',k); }
}
run();
const pending = ticks();
await consume();
await pending;
`, pairs, awaits));

test('private async iterator retains one real await, successful steps and Promise identity', t => check(t, `
async function consume() {
	let index = 0;
	const promised = Promise.resolve(9);
	function same(value: i32 | Promise<i32>) { return value === promised; }
	const source = {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<Promise<i32>, undefined>> {
					if (index++ === 2) return { done: true, value: undefined };
					return { done: false, value: promised };
				}
			};
		}
	};
	for await (const item of source) console.log(index, same(item));
	console.log('end', index);
}
const pending = consume();
console.log('before jobs');
await pending;
console.log('complete');
`, 0, 2));

test('private async next keeps result accessors, abrupt completion and rejection order', t => check(t, `
async function consume() {
	let step = 0;
	const source = {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<i32, undefined>> {
					if (step++ > 0) throw new Error('stop');
					return { get done(): false { console.log('done'); return false; },
						get value() { console.log('value'); return 4; } };
				}
			};
		}
	};
	try { for await (const n of source) console.log('n', n); }
	catch (error) { if (error instanceof Error) console.log(error.message); else throw error; }
}
await consume();
console.log('complete');
`, 0, 2));

// One top-level await, ten generic sites including the rejection-only
// adapters, then next and return for the proven async iterator. The Node
// oracle checks the actual number and order of visible turns.
test('aliased sources retain protocol lookup and known async iterators still await close', t => check(t, `
async function consume() {
	const source = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<i32, undefined>> { return { done: false, value: 1 }; } };
		}
	};
	const alias = source;
	console.log(alias === source);
	for await (const n of source) { console.log(n); break; }
	const observable = {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<i32, undefined>> { return { done: false, value: 2 }; },
				async return(): Promise<IteratorReturnResult<undefined>> {
					console.log('returned'); return { done: true, value: undefined };
				}
			};
		}
	};
	for await (const n of observable) { console.log(n); break; }
}
await consume();
console.log('complete');
`, 0, 13));

test('async-from-sync defers thrown steps and cleanup, closing yielded rejections before peers', t => check(t, `
function* records(mode: i32): Generator<Promise<i32>, void, undefined> {
	if (mode === 0) throw new Error('next');
	try {
		if (mode === 1) yield Promise.reject(new Error('yield'));
		else yield Promise.resolve(7);
	} finally {
		console.log('closing', mode);
		if (mode === 2 || mode === 4) throw new Error('return');
		if (mode === 3) yield Promise.reject(new Error('close rejection'));
	}
}
async function tick(label: string) {
	await 0;
	console.log(label);
}
async function direct(mode: i32) {
	try {
		for await (const n of records(mode)) {
			console.log('item', n);
			tick('after body');
			if (mode === 4) throw new Error('body');
			break;
		}
	} catch (e) { if (e instanceof Error) console.log('caught', e.message); else throw e; }
}
async function generic(mode: i32) {
	const cursor = records(mode);
	try {
		for await (const n of cursor) {
			console.log('item', n);
			tick('after body');
			if (mode === 4) throw new Error('body');
			break;
		}
	} catch (e) { if (e instanceof Error) console.log('caught', e.message); else throw e; }
}
for (let i = 0; i < 6; i++) {
	const usingCursor = direct(i);
	console.log('direct', i);
	tick('peer');
	await usingCursor;
	const usingProtocol = generic(i);
	console.log('generic', i);
	tick('peer');
	await usingProtocol;
}
async function checkGetter() {
	const iterable = {
		[Symbol.iterator]() {
			return {
				next() { return { done: false as const, get value():i32 { throw new Error('getter'); } }; },
				return(): IteratorReturnResult<undefined> { console.log('getter cleanup'); throw new Error('close failed'); }
			};
		}
	};
	try { for await (const n of iterable) console.log('unexpected', n); }
	catch (e) { if (e instanceof Error) console.log('caught', e.message); else throw e; }
}
const getter = checkGetter();
console.log('getter caller');
await getter;
async function realAsync() {
	const iterable = {
		[Symbol.asyncIterator]() {
			return { next(): Promise<IteratorResult<i32, undefined>> { throw new Error('direct throw'); } };
		}
	};
	try { for await (const n of iterable) console.log('unexpected', n); }
	catch (e) { if (e instanceof Error) console.log('caught', e.message); else throw e; }
}
const real = realAsync();
console.log('real caller');
await real;
`, 1, 42));

test('shadowed protocol symbols and generator helpers use their own definitions', t => check(t, `
const key: typeof Symbol.asyncIterator = Symbol.asyncIterator;
function* numbers(limit: i32): Generator<i32, void, undefined> {
	for (let i = 0; i < limit; ++i) yield i;
}
async function run() {
	const Symbol: { asyncIterator: typeof key } = { asyncIterator: key };
	const stream: AsyncIterable<i32> = {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<i32, undefined>> {
					return { done: false, value: 8 };
				}
			};
		}
	};
	for await (const n of stream) { console.log(n); break; }
	const numbers = (end: i32) => [end + 1, end + 2];
	for (const n of numbers(2)) console.log(n);
}
await run();
`, 0, 11));

test('private async iterator preserves capture mutations, nested awaits, continue, and early return', t => check(t, `
async function consume() {
	let value = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<i32, undefined>> {
					await Promise.resolve();
					console.log('step', value);
					return { done: false, value: ++value };
				}
			};
		}
	};
	try {
		for await (const item of stream) {
			if (item === 1) { value = 7; continue; }
			return item;
		}
	} finally {
		console.log('finally', value);
	}
	return -1;
}
console.log(await consume());
`, 0, 3));

test('mutable factories, delegated yields and custom iterator methods stay on the protocol path', t => check(t, `
function* base(): Generator<i32, void, undefined> { yield 1; }
function* delegate(): Generator<i32, void, undefined> { yield* [2, 3]; }
let make = base;
make = delegate;
for (const x of make()) console.log('dynamic', x);
const alias = delegate;
const cursor = alias();
for (const x of cursor) console.log('delegated', x);
let other = base();
other = delegate();
for (const x of other) console.log('variable', x);
const wrapper = (): Generator<i32, void, undefined> => delegate();
for (const x of wrapper()) console.log('wrapped', x);
const own = { [Symbol.iterator](){ console.log('custom'); return [8].values(); } };
for (const x of own) console.log('custom', x);
`, 0));
