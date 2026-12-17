// SilicTS private stepped generator loops. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import ts from 'typescript';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

const source = `
function* scaled(begin:i32, end:i32, stride:i32, mask:i32): Generator<i32, void, undefined> {
	for (let i=begin; i<end; i+=stride) yield ((i-begin)*2) & mask;
}
function* descending(end:i32, stride:i32, begin:i32): Generator<i32, void, undefined> {
	for (let i=begin; end<=i; i-=stride) yield i;
}
function* fractional(begin:f32, end:f32, stride:f32): Generator<f32, void, undefined> {
	let i=begin;
	while (i<end) { yield i; i=i+stride; }
}
function* negative(): Generator<i32, void, undefined> {
	for (let i:i32=2; i>=-2; i+=-2) yield i;
}
function* prefix(end:i32): Generator<i32, void, undefined> {
	let i:i32 = -1;
	while (i < end) yield ++i;
}
function* countdown(n:i32): Generator<i32, void, undefined> {
	while (n > 0) yield n--;
}
function* filtered(n:i32): Generator<i32,void,undefined> {
	for (let i=0; i<n; ++i) {
		const delta = i - 2;
		if (delta < 0) continue;
		yield delta * 2;
	}
}
function showFractions() {
	for (const x of fractional(-0.5,0.5,0.25)) console.log('fraction',x);
	for (const x of fractional(1,4,0)) { console.log('zero',x); break; }
}
function arg(x:i32) { console.log('arg', x); return x; }
function run() {
	let i=1, end=10, stride=2, mask=7;
	const callbacks: (() => i32)[] = [];
	for (const x of scaled(arg(i++), arg(end++), arg(stride++), arg(mask++))) {
		i=99; end=0; stride=0; mask=0;
		if (x === 4) continue;
		callbacks.push(() => x);
	}
	console.log('kept',callbacks[0](),callbacks[1](),callbacks[2]());
	for (const x of descending(0,2,6)) console.log('down',x);
	for (const x of descending(0,-1,2)) { console.log('wrong sign',x); if (x === 4) break; }
	showFractions();
	for (const x of negative()) console.log('negative',x);
	for (const x of prefix(2)) console.log('prefix',x);
	for (const x of countdown(3)) console.log('postfix',x);
	for (const x of filtered(6)) console.log('filtered',x);
}
async function ticks() {
	for (let k=0; k<16; k++) { await 0; console.log('tick',k); }
}
async function consume() {
	for await (const x of descending(1,0,0)) console.log('unexpected',x);
	console.log('empty');
	for await (const x of countdown(3)) { console.log('item',x); if (x === 2) break; }
	console.log('closed');
	for await (const x of descending(0,0,2)) return x;
	return -1;
}
run();
const pending = ticks();
console.log('returned',await consume());
await pending;
`;

test('closed stepped loops remove the generator activation and preserve the two async turns', () => {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'ranges.ts' });
	const ops = name => {
		const { id } = sourceMap.functions.find(fn => fn.name === name);
		const start = instructionOffset(binary, id);
		return Array.from({length: binary.readUInt32LE(start - 4)}, (_, pc) => binary[start + pc * 8]);
	};
	for (const name of ['run','consume']) {
		const code = ops(name);
		assert.ok(!code.includes(OP.GENERATOR_CALL) && !code.includes(OP.GENERATOR_RESUME), name);
		assert.ok(code.includes(OP.POLL), name);
	}
	assert.equal(ops('consume').filter(op => op === OP.AWAIT).length, 12);
	// Only the width-proven integer ranges can use the i32 induction variable.
	assert.equal(ops('showFractions').filter(op => op === OP.GENERATOR_CALL).length, 2);
	const names = new Set(['scaled','descending','negative','prefix','countdown','filtered']);
	assert.ok(!sourceMap.functions.some(fn => names.has(fn.name)));
});

test('steps with calls, visible state, extra yields or cleanup keep the generator protocol', () => {
	const { sourceMap } = compileSourceArtifact(`
		function step() { console.log("step"); return 1; }
		function* effects(n:i32): Generator<i32,void,undefined> {
			for (let i=0; i<n; i+=step()) yield i;
		}
		function* extra(n:i32): Generator<i32,void,undefined> {
			let i=0;
			while (i<n) { yield i; yield i++; }
		}
		function* cleanup(n:i32): Generator<i32,void,undefined> {
			try { while (n>0) yield n--; } finally { console.log("close"); }
		}
		function* exposed(n:i32): Generator<i32,void,undefined> {
			while (n>0) yield n--;
		}
		function* predicate(n:i32): Generator<i32,void,undefined> {
			for (let i=0; i<n; i++) if (i < step()) yield i;
		}
		let cutoff=2;
		function* capture(n:i32): Generator<i32,void,undefined> {
			for (let i=0; i<n; i++) if (i < cutoff) yield i;
		}
		function* abrupt(n:i32): Generator<i32,void,undefined> {
			for (let i=0; i<n; i++) { if (i > 0) break; yield i; }
		}
		function* mutable(n:i32): Generator<i32,void,undefined> {
			for (let i=0; i<n; i++) { let j=i; yield ++j; }
		}
		for (const i of predicate(3)) console.log(i);
		for (const i of capture(3)) { console.log(i); cutoff=0; }
		for (const i of abrupt(3)) console.log(i);
		for (const i of mutable(3)) console.log(i);
		for (const i of effects(2)) console.log(i);
		for (const i of extra(2)) console.log(i);
		for (const i of cleanup(2)) break;
		const cursor = exposed(2);
		console.log(cursor.next().value);
		for (const i of cursor) console.log(i);
	`, { fileName: 'unfused.ts' });
	for (const name of ['effects','extra','cleanup','exposed','predicate','capture','abrupt','mutable'])
		assert.ok(sourceMap.functions.some(fn => fn.name === name), name);
});

const asyncCursor = `
function* readings(mode:i32): Generator<Promise<i32>,void,undefined> {
	try {
		yield Promise.resolve<i32>(3);
		if (mode === 1) yield Promise.reject(new Error('rejected'));
		else yield Promise.resolve<i32>(5);
	} finally {
		console.log('cleanup');
		if (mode === 4 || mode === 5) throw new Error('cleanup error');
	}
}
async function consumeCursor(mode:i32) {
	try {
		for await (const x of readings(mode)) {
			console.log('got',x);
			if (mode === 2 || mode === 5) break;
			if (mode === 3) return x;
			if (mode === 4) throw new Error('body error');
		}
		return 0;
	} catch (error) {
		if (error instanceof Error) console.log('caught',error.message);
		else throw error;
		return -1;
	}
}
function* explicit(): Generator<i32,Promise<i32>,undefined> {
	yield 9;
	return Promise.reject(new Error('completion'));
}
async function retainCompletion() {
	try {
		for await (const x of explicit()) console.log('explicit',x);
	} catch (error) {
		if (error instanceof Error) console.log('caught',error.message);
		else throw error;
	}
}
async function aliasCursor() {
	const cursor = readings(0);
	for await (const x of cursor) { console.log('alias',x); break; }
}
for (let mode=0; mode<=5; mode++) console.log('done',await consumeCursor(mode));
await retainCompletion();
await aliasCursor();
`;

test('for-await uses generator cursor pairs only for direct calls with unobservable completion', () => {
	const { binary, sourceMap } = compileSourceArtifact(asyncCursor, { fileName: 'cursor.ts' });
	const cursorModes = name => {
		const { id } = sourceMap.functions.find(fn => fn.name === name);
		const start = instructionOffset(binary, id), count = binary.readUInt32LE(start - 4);
		const modes = [];
		for (let pc = 0; pc < count; pc++) {
			const p = start + pc * 8;
			if (binary[p] === OP.GENERATOR_RESUME && binary.readUInt16LE(p + 2) >= 3)
				modes.push(binary.readUInt16LE(p + 2));
		}
		return modes;
	};
	assert.deepEqual(cursorModes('consumeCursor'), [3, 4]);
	assert.deepEqual(cursorModes('retainCompletion'), []);
	assert.deepEqual(cursorModes('aliasCursor'), []);
});

test('async generator consumption preserves rejection cleanup and abrupt exit precedence', t =>
	compareTyped(t, asyncCursor, [
		'got 3', 'got 5', 'cleanup', 'done 0',
		'got 3', 'cleanup', 'caught rejected', 'done -1',
		'got 3', 'cleanup', 'done 0',
		'got 3', 'cleanup', 'done 3',
		'got 3', 'cleanup', 'caught body error', 'done -1',
		'got 3', 'cleanup', 'caught cleanup error', 'done -1',
		'explicit 9', 'caught completion', 'alias 3', 'cleanup'
	], () => {}));

test('stepped ranges match Node for signs, snapshots, zero steps, breaks, returns and scheduling', t => {
	const js = ts.transpileModule(source, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
	});
	const oracle = spawnSync(process.execPath, ['--input-type=module', '-e', js.outputText],
		{ encoding: 'utf8', windowsHide: true, timeout: 5000 });
	assert.ifError(oracle.error);
	assert.equal(oracle.status, 0, oracle.stderr);
	return compareTyped(t, source, oracle.stdout.trimEnd().split(/\r?\n/), () => {});
});
