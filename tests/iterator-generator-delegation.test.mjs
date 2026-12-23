// SilicTS private delegated generator checks. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import ts from 'typescript';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

const privateRanges = `
function* samples(first:i32, end:i32, increment:i32, mask:i32): Generator<i32,void,undefined> {
	for (let i = first; i < end; i += increment) {
		const offset = i - first;
		if ((offset & mask) === 0) yield offset + increment;
	}
}
function* relay(end:i32, delta:i32, start:i32): Generator<i32,void,undefined> {
	yield* samples(start, end, delta, 1);
}
function* stream(step:i32, limit:i32): Generator<i32,void,undefined> {
	yield* relay(limit, step, -2);
}
function arg(n:i32) { console.log('arg', n); return n; }
function consume(limit:i32, step:i32) {
	const keep: (() => i32)[] = [];
	let total = 0;
	for (const n of stream(arg(step++), arg(limit++))) {
		step = 0; limit = -1;
		if (n === 3) continue;
		keep.push(() => n);
		total += n;
	}
	console.log('run', total, step, limit, keep.length);
	if (keep.length) console.log('first', keep[0]());
}
consume(-3, 1);
consume(6, 1);
consume(9, 2);
for (const item of relay(4, 0, 2)) { console.log('zero', item); break; }
async function peer() {
	for (let i = 0; i < 12; ++i) { await 0; console.log('peer', i); }
}
async function read(end:i32, mode:i32) {
	try {
		for await (const item of stream(1, end)) {
			console.log('read', item);
			if (mode === 1) break;
			if (mode === 2) return item;
			if (mode === 3) throw new Error('stop');
		}
	} catch (e) { if (e instanceof Error) console.log('caught', e.message); else throw e; }
	finally { console.log('done', mode); }
	return -1;
}
const pending = peer();
for (let i = 0; i < 4; ++i) console.log('result', await read(i, i));
await pending;
`;

function instructions(source) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'delegation.ts' });
	return new Map(sourceMap.functions.map(({ name, id }) => {
		const start = instructionOffset(binary, id);
		return [name, Array.from({ length: binary.readUInt32LE(start - 4) }, (_, pc) => binary[start + pc * 8])];
	}));
}

test('fresh delegated integer ranges share a polled loop and keep both async turns', () => {
	const functions = instructions(privateRanges);
	for (const name of ['samples', 'relay', 'stream']) assert.ok(!functions.has(name), name);
	for (const name of ['startup', 'consume', 'read']) {
		const ops = functions.get(name);
		assert.ok(ops.includes(OP.POLL), name);
		assert.ok(!ops.includes(OP.GENERATOR_CALL) && !ops.includes(OP.GENERATOR_RESUME), name);
	}
	// Two await sites per step (including exhaustion), plus two for abrupt close.
	assert.equal(functions.get('read').filter(op => op === OP.AWAIT).length, 4);
});

test('private delegates match Node across changing inputs, captures, peer jobs and abrupt exits', t => {
	const js = ts.transpileModule(privateRanges, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
	});
	const oracle = spawnSync(process.execPath, ['--input-type=module', '-e', js.outputText],
		{ encoding: 'utf8', windowsHide: true, timeout: 5000 });
	assert.ifError(oracle.error);
	assert.equal(oracle.status, 0, oracle.stderr);
	return compareTyped(t, privateRanges, oracle.stdout.trimEnd().split(/\r?\n/), ir => {
		assert.doesNotMatch(ir, /call i32 @uvm_aot_generator_/);
	});
});

const observable = `
function* sequence(n:i32): Generator<i32,void,undefined> {
	for (let i = 0; i < n; ++i) yield i;
}
function* publicRange(n:i32): Generator<i32,void,undefined> { yield* sequence(n); }
const publicCursor = publicRange(3);
const first = publicCursor.next(), second = publicCursor.next();
console.log('public', first === second, first.value, second.value);
console.log('return', publicCursor.return().done, publicCursor.next().done);
const other = publicRange(2);
console.log(other.next().value);
try { other.throw(new Error('thrown')); }
catch (e) { if (e instanceof Error) console.log(e.message); else throw e; }
function input() { console.log('input'); return 2; }
function* effect(): Generator<i32,void,undefined> { yield* sequence(input()); }
function* cleanup(n:i32): Generator<i32,void,undefined> {
	try { yield* sequence(n); } finally { console.log('close', n); }
}
function* delayed(n:i32 = input()): Generator<i32,void,undefined> { yield* sequence(n); }
function* narrow(n:f32): Generator<i32,void,undefined> { yield* sequence(n); }
let count = 2;
function* capture(): Generator<i32,void,undefined> { yield* sequence(count); }
function* external(n:i32): Generator<i32,void,undefined> {
	const iterable = {
		[Symbol.iterator]() {
			return {
				next() { return { get done():false { console.log('done'); return false; },
					get value() { console.log('value'); return n; } }; },
				return(): IteratorReturnResult<undefined> { console.log('closed'); return { done:true, value:undefined }; }
			};
		}
	};
	yield* iterable;
}
function* shadow(n:i32): Generator<i32,void,undefined> {
	function* sequence(n:i32): Generator<i32,void,undefined> { console.log('shadow'); yield n; }
	yield* sequence(n);
}
for (const n of effect()) console.log('effect', n);
for (const n of cleanup(4)) { console.log('cleanup', n); break; }
for (const n of delayed()) console.log('default', n);
for (const n of narrow(2.0)) console.log('narrow', n);
for (const n of capture()) { console.log('captured', n); count = 1; }
for (const n of shadow(3)) console.log('shadowed', n);
for (const n of external(3)) { console.log('external', n); break; }
`;

test('observable results, parameter effects, captures, conversions and custom iterators retain the outer generator', () => {
	const functions = instructions(observable);
	for (const name of ['publicRange', 'effect', 'delayed', 'cleanup', 'narrow', 'capture', 'external', 'shadow'])
		assert.ok(functions.get(name)?.includes(OP.GENERATOR_YIELD), name);
});

const publicRanges = `
function* series(limit:i32): Generator<i32,i32|undefined,undefined> {
	for (let i = 1; i <= limit; ++i) yield i;
	return undefined;
}
function* a(n:i32): Generator<i32,i32|undefined,undefined> { return yield* series(n); }
function* b(n:i32): Generator<i32,i32|undefined,undefined> { return yield* a(n); }
function* c(n:i32): Generator<i32,i32|undefined,undefined> { return yield* b(n); }
function* d(n:i32): Generator<i32,i32|undefined,undefined> { return yield* c(n); }
function bound(n:i32) { console.log('start', n); return n; }
function* visible(n:i32): Generator<i32,i32|undefined,undefined> {
	try { yield* d(bound(n)); }
	catch (e) { if (e instanceof Error) console.log('caught', e.message); else throw e; yield 17; }
	finally { yield 99; }
	return 42;
}
const one = visible(3), two = visible(2);
console.log('created');
const first = one.next(), second = one.next();
console.log('distinct', first === second, first.value, second.value);
console.log('early', one.return(7).value, one.next().value, one.next().done);
console.log('throw', two.next().value, two.throw(new Error('early')).value, two.next().value, two.next().value);
const three = visible(2);
console.log('complete', three.next().value, three.next().value, three.next().value, three.next().value);
function resume() {
	const cursor = visible(3);
	console.log('manual', cursor.next().value);
	for (const x of cursor) { console.log('rest', x); break; }
	console.log('closed', cursor.next().done);
}
resume();
function consume(n:i32) {
	let sum = 0;
	for (const x of d(n)) {
		if (x === 2) continue;
		sum += x;
	}
	console.log('sum', sum);
}
consume(0);
consume(7);
function sync(limit:i32) {
	let offset = 4;
	const stream = {
		[Symbol.iterator]() {
			let i = 0;
			return { next(): IteratorResult<i32, undefined> {
				if (i === limit) return { done: true, value: undefined };
				return { done: false, value: offset + i++ };
			} };
		}
	};
	const callbacks: (() => i32)[] = [];
	for (const value of stream) { offset++; callbacks.push(() => value); }
	for (const value of stream) { console.log('again', value); break; }
	console.log('captures', callbacks[0](), callbacks[1](), callbacks[2]());
}
sync(3);
async function peer() {
	for (let i = 0; i < 12; ++i) { await 0; console.log('peer', i); }
}
async function adapted(limit:i32, early:i32) {
	let index = 0;
	const input = {
		[Symbol.iterator]() {
			return { next(): IteratorResult<i32, undefined> {
				if (index === limit) return {done:true, value:undefined};
				return {done:false, value:index++};
			} };
		}
	};
	for await (const n of input) {
		console.log('value', n);
		if (early === 1) break;
	}
	console.log('end', index);
}
const other = peer();
await adapted(2, 1);
await adapted(2, 0);
await adapted(0, 0);
await other;
`;

test('escaping relays keep their own cursor and inline private ranges and plain custom steps', () => {
	const f = instructions(publicRanges);
	for (const name of ['a', 'b', 'c', 'd', 'series']) assert.ok(!f.has(name), name);
	assert.ok(f.get('visible').includes(OP.GENERATOR_YIELD));
	assert.ok(!f.get('visible').includes(OP.GENERATOR_CALL));
	assert.ok(f.get('startup').includes(OP.GENERATOR_CALL));
	assert.equal(f.get('resume').filter(op => op === OP.GENERATOR_RESUME).length, 2);
	assert.ok(!f.get('consume').includes(OP.GENERATOR_CALL));
	assert.ok(f.get('consume').includes(OP.POLL));
	// Each callback takes the constants of its item as values.
	assert.ok(f.get('sync').includes(OP.CLOSURE));
	assert.ok(!f.get('sync').includes(OP.CELL));
	assert.ok(!f.get('adapted').includes(OP.INVOKE_METHOD));
	// Two turns on every step and one on abrupt close without return().
	assert.equal(f.get('adapted').filter(op => op === OP.AWAIT).length, 3);
});

test('an escaping relay preserves caller-sent return, throw, cleanup and AsyncFromSync job order', t => {
	const js = ts.transpileModule(publicRanges, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
	});
	const oracle = spawnSync(process.execPath, ['--input-type=module', '-e', js.outputText],
		{ encoding: 'utf8', windowsHide: true, timeout: 5000 });
	assert.ifError(oracle.error);
	assert.equal(oracle.status, 0, oracle.stderr);
	return compareTyped(t, publicRanges, oracle.stdout.trimEnd().split(/\r?\n/), ir => {
		assert.match(ir, /call i32 @uvm_aot_generator_yield\(/);
	});
});

test('observable completion values, return methods and aliases retain their original calls', () => {
	const f = instructions(`
function* returnsLimit(limit:i32): Generator<i32,i32,undefined> {
	for (let i = 0; i < limit; ++i) yield i;
	return limit;
}
function* receiver(limit:i32): Generator<i32,i32,undefined> {
	return yield* returnsLimit(limit);
}
const iterator = receiver(1);
console.log('result', iterator.next().value, iterator.next().value);
function delegated() {
	const cursor = receiver(2);
	for (const n of cursor) console.log(n);
}
delegated();
function guarded() {
	let n = 0;
	const source = {
		[Symbol.iterator]() {
			return {
				next(): IteratorResult<i32, undefined> { return { done:false, value:n++ }; },
				return(): IteratorReturnResult<undefined> { console.log('close', n); return { done:true, value:undefined }; }
			};
		}
	};
	for (const x of source) { console.log(x); break; }
}
guarded();
function aliased() {
	const stream = {
		[Symbol.iterator]() {
			let i = 0;
			return { next(): IteratorResult<i32,undefined> {
				return i < 2 ? {done:false, value:i++} : {done:true, value:undefined};
			} };
		}
	};
	const alias = stream;
	console.log(alias === stream);
	for (const n of stream) console.log(n);
}
aliased();
`);
	assert.ok(f.get('receiver').includes(OP.GENERATOR_CALL));
	assert.ok(!f.get('delegated').includes(OP.GENERATOR_RESUME));
	for (const name of ['delegated', 'guarded', 'aliased']) assert.ok(f.get(name).includes(OP.INVOKE_METHOD));
});
