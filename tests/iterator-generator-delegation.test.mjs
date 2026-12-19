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

test('observable results, parameter effects, captures, conversions and custom iterators retain delegation', () => {
	const functions = instructions(observable);
	for (const name of ['publicRange', 'effect', 'delayed', 'cleanup', 'narrow', 'capture', 'external', 'shadow'])
		assert.ok(functions.get(name)?.includes(OP.GENERATOR_YIELD), name);
});
