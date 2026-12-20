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

const reductions = `
function* rising(begin:i32, end:i32, step:i32): Generator<i32,void,undefined> {
	for (let i=begin; i<end; i+=step) yield i;
}
function* falling(begin:i32, end:i32, step:i32): Generator<i32,void,undefined> {
	for (let i=begin; end<=i; i-=step) yield i;
}
function* relay(end:i32): Generator<i32,void,undefined> {
	yield* rising(1,end,2);
}
function* roundedLimit(): Generator<i32,void,undefined> {
	for (let n:i32=16777213; n<16777217.0; ++n) yield n;
}
function* roundedStep(): Generator<i32,void,undefined> {
	for (let n:i32=16777216; n<16777228; n+=3.0) yield n;
}
function rounded() {
	let byLimit:i32=0, byStep:i32=0;
	for (const n of roundedLimit()) byLimit += n;
	for (const n of roundedStep()) byStep += n;
	console.log(byLimit,byStep);
}
async function folds(limit:i32) {
	let sum:i32=2147483647;
	for (const n of rising(-2,10,3)) sum += n;
	let diff:i32=2;
	for (const n of falling(11,1,2)) { diff = n - diff; }
	let mask:i32=0;
	for (const n of rising(1,6,1)) mask ^= n;
	let product:i32=1;
	for (const n of relay(17)) product *= n;
	await 0;
	for (const n of rising(0,limit,1)) diff -= n;
	console.log(sum,diff,mask,product);
}
function* cleanup(end:i32): Generator<i32,void,undefined> {
	try { for (let i=0; i<end; ++i) yield i; }
	finally { console.log('closed'); }
}
function effect(x:i32) { console.log('input',x); return x; }
function boundaries() {
	let value:i32 = 0;
	for (const x of rising(2147483643,2147483647,1)) value += x;
	for (const x of falling(-2147483644,-2147483647,1)) value -= x;
	for (const x of rising(2147483647,2147483647,0)) value += x;
	console.log(value);
	for (const x of rising(-2147483648,1800000000,1200000000)) value ^= x;
	console.log(value);
	for (const x of falling(2147483647,-1800000000,1200000000)) value ^= x;
	console.log(value);
	for (const x of rising(0,effect(4),1)) value += x;
	for (const x of rising(4,0,-1)) value += x;
	for (const x of cleanup(4)) value -= x;
	console.log(value);
}
function fallback() {
	let narrow:u8 = 254;
	for (const x of rising(0,4,1)) narrow += x;
	let captured:i32 = 0;
	const saved: (() => i32)[] = [];
	saved.push(() => captured);
	for (const x of rising(0,4,1)) captured += x;
	for (const x of rising(1,1,1)) captured += effect(x);
	try {
		for (const x of rising(0,4,1)) {
			captured += effect(x);
			if (x === 1) break;
		}
	} finally { console.log('finally',saved[0](),narrow); }
}
await folds(7);
rounded();
boundaries();
fallback();
`;

test('private i32 reductions group only whole nonwrapping trips and poll every back edge', () => {
	const { binary, sourceMap } = compileSourceArtifact(reductions, { fileName: 'reductions.ts' });
	function loops(name) {
		const { id } = sourceMap.functions.find(fn => fn.name === name);
		const start = instructionOffset(binary, id);
		const code = Array.from({ length: binary.readUInt32LE(start - 4) }, (_, pc) => binary[start + pc * 8]);
		const bodies = [];
		for (const [pc, op] of code.entries()) {
			if (op !== OP.JUMP && op !== OP.JUMP_FALSE) continue;
			const target = binary.readUInt32LE(start + pc * 8 + 4);
			if (target > pc) continue;
			assert.equal(code[target], OP.POLL);
			bodies.push(code.slice(target, pc + 1));
		}
		return bodies;
	}
	const group = width => [OP.POLL, OP.PRIMITIVE, OP.JUMP_FALSE, ...Array(2 * width).fill(OP.PRIMITIVE), OP.JUMP];
	assert.deepEqual(loops('folds'), [4, 2, 1, 4, 1].map(group));
	// Both constants look integral, but the comparison and addition
	// must round at f32 width before the generator's next step.
	assert.deepEqual(loops('rounded').map(loop => loop.includes(OP.GENERATOR_RESUME)), [true, true]);
	const bounds = loops('boundaries');
	// Both large strides cross the signed boundary on the fourth update.
	// The actual exit is after seven values, so a group of four is unsafe.
	assert.deepEqual(bounds.slice(0, -1), [4, 4, 1, 1, 1, 1, 1].map(group));
	assert.ok(bounds.at(-1).includes(OP.GENERATOR_RESUME));
	const [narrow, captured] = loops('fallback');
	assert.ok(narrow.includes(OP.MOVE));
	assert.ok(captured.includes(OP.CELL_SET));
});

test('range reductions preserve wrap, reversed operands, effects, captured state and finally', t =>
	compareTyped(t, reductions, [
		'-2147483639 -25 1 2027025', '50331642 50331660',
		'-24', '-1216738328', '23', 'input 4', 'closed', '23',
		'input 0', 'input 1', 'finally 7 4',
	], () => {}));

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
