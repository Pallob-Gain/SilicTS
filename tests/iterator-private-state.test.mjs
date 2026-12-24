// SilicTS scalar iterator setup and generator projection checks. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import ts from 'typescript';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { MACHINE_OP } from '../compiler/numeric-bytecode.mjs';
import { COLLECTION } from '../compiler/collections.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

const source = `
async function maskSteps(start:i32, stop:i32, mask:i32) {
	const job = Promise.resolve(0).then(() => { mask = 1; });
	const values = {
		[Symbol.asyncIterator]() {
			let i = start;
			return {
				async next(): Promise<IterationResult<i32>> {
					if (i >= stop) return { done: true };
					return { value: i++ & mask };
				}
			};
		}
	};
	let total = 0;
	const add = (x:i32) => { total += x; return total; };
	for await (const x of values) add(x);
	await job;
	console.log('masked', total, mask);
}
await maskSteps(2, 6, 7);
async function collect() {
	let seed = 1;
	const source = {
		[Symbol.asyncIterator]() {
			let index = seed++;
			const limit = index + 3;
			return {
				async next(): Promise<IterationResult<i32>> {
					if (index === limit) return { done: true };
					return { value: index++ * 2 };
				}
			};
		}
	};
	const alias = source;
	seed = 2;
	const job = Promise.resolve(3).then(n => { console.log('interleaved', seed); seed += n; });
	for (let pass = 0; pass < 2; ++pass) {
		let index = 70;
		for await (const x of (alias)) {
			if (x === 14) continue;
			console.log(pass, x, ++index);
			if (x === 6) break;
		}
	}
	await job;
	console.log('after', seed);
}
const task = collect();
console.log('caller');
await task;

function* forward(begin: i32, end: i32): Generator<i32, void, undefined> {
	for (let i = begin; i < end; i++) yield (i - begin) * 2 + end;
}
function* backward(begin: i32, end: i32): Generator<i32, void, undefined> {
	for (let i = begin; i >= end; --i) yield i * 3;
}
function* fractional(begin: f32, end: f32): Generator<f32, void, undefined> {
	for (let i = begin; i >= end; --i) yield i * 3;
}
function* squares(end: i32): Generator<i32, void, undefined> {
	for (let i = 0; i < end; ++i) yield i * i;
}
function showFractions() {
	for (const i of fractional(2.5, 0)) {
		console.log('back', i);
		if (i < 5) break;
	}
}
function ranges() {
	let begin = 2, end = 6;
	const kept: (() => i32)[] = [];
	for (const i of forward(begin++, end++)) {
		begin = 99; end = 100;
		if (i === 8) continue;
		kept.push(() => i);
	}
	console.log('kept', kept[0](), kept[1](), kept[2](), begin, end);
	showFractions();
	for (const i of squares(3)) console.log('square', i);
}
ranges();

async function ticks() {
	for (let i = 0; i < 24; ++i) { await 0; console.log('tick', i); }
}
async function projected() {
	for await (const i of forward(9, 9)) console.log('unreachable', i);
	console.log('empty');
	for await (const i of squares(2)) {
		console.log('square', i);
		continue;
	}
	console.log('finished');
	for await (const i of backward(4, 2)) {
		console.log('leaving', i);
		break;
	}
	console.log('closed');
	try {
		for await (const x of forward(1, 3)) throw new Error(String(x));
	} catch (e) { if (e instanceof Error) console.log('caught', e.message); else throw e; }
	for await (const i of squares(1)) return i;
	return -1;
}
const jobs = ticks();
console.log('returned', await projected());
await jobs;

function* effectful(n: i32): Generator<i32, void, undefined> {
	let shift = 0;
	for (let i = 0; i < n; ++i) yield i + (++shift);
}
function initial() { console.log('factory'); return 1; }
async function retain() {
	const stream = {
		[Symbol.asyncIterator]() {
			let n = initial();
			return { async next(): Promise<IterationResult<i32>> {
				if (n === 3) return { done: true };
				return { value: n++ };
			} };
		}
	};
	const alias = stream;
	console.log('created');
	for await (const x of alias) console.log('next', x);
	const borrowed = {
		[Symbol.asyncIterator]() {
			let index = 1;
			return { async next(): Promise<IterationResult<i32>> {
				return index === 3 ? { done: true } : { value: index++ };
			} };
		}
	};
	const first = borrowed;
	const escaped = { first };
	console.log('same', escaped.first === first);
	for await (const x of first) console.log('retained', x);
	for (const x of effectful(2)) console.log('effect', x);
}
await retain();

async function snapshots() {
	const items: (i32 | undefined)[] = [undefined, 2, 3];
	const cursor = items.values();
	for (let pass = 0; pass < 2; pass++) {
		const initial = cursor.next();
		const copy = initial, nested = copy, sibling = initial;
		await Promise.resolve(pass).then(n => {
			console.log('advance', cursor.next().done);
			if (n === 0) items[2] = 7;
		});
		console.log('snapshot', initial.done, nested.value, sibling.done);
	}
}
function visible() {
	const cursor = [5].values();
	for (let i = 0; i < 1; i++) {
		const result = cursor.next();
		const first = result, other = result;
		const box = { other };
		console.log('identity', first.value, box.other === result, box.other.value);
	}
}
await snapshots();
visible();
`;

test('private factory state and projected ranges omit iterator allocation only for closed uses', () => {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts' });
	const ops = (name, selector) => {
		const { id } = sourceMap.functions.find(fn => fn.name === name);
		const base = instructionOffset(binary, id);
		return Array.from({ length: binary.readUInt32LE(base - 4) }, (_, pc) => {
			const p = base + pc * 8;
			if (selector === OP.VALUE_OP) return binary[p] === selector && binary.readUInt16LE(p + 2);
			if (selector === OP.PRIMITIVE) return binary[p] === selector && binary.readUInt16LE(p + 4);
			return binary[p];
		});
	};
	const masks = ops('maskSteps');
	assert.equal(masks.filter(op => op === OP.CLOSURE).length, 1, 'only the queued mutation needs a closure');
	assert.ok(!masks.includes(OP.INVOKE_METHOD) && !masks.includes(OP.STRUCT_NEW));
	const snapshots = ops('snapshots', OP.VALUE_OP);
	assert.equal(snapshots.filter(n => n === COLLECTION.CURSOR_NEXT).length, 1);
	assert.equal(snapshots.filter(n => n === COLLECTION.CURSOR_DONE).length, 1);
	assert.ok(!snapshots.includes(COLLECTION.NEXT));
	assert.ok(ops('visible', OP.VALUE_OP).includes(COLLECTION.NEXT), 'escaping sibling preserves result identity');
	const collect = ops('collect');
	assert.equal(collect.filter(op => op === OP.AWAIT).length, 2, 'one await site for the loop and one for the reaction');
	assert.equal(collect.filter(op => op === OP.CELL).length, 1, 'only seed is shared with the queued reaction');
	assert.equal(collect.filter(op => op === OP.CLOSURE).length, 1);
	assert.ok(!collect.includes(OP.INVOKE_METHOD) && !collect.includes(OP.STRUCT_NEW));
	const ranges = ops('ranges');
	assert.ok(!ranges.includes(OP.GENERATOR_CALL) && !ranges.includes(OP.GENERATOR_RESUME));
	assert.ok(ranges.includes(OP.POLL));
	assert.equal(ops('ranges', OP.PRIMITIVE).filter(n => n === (MACHINE_OP.MUL << 8 | 6)).length, 2, 'two native i32 products');
	assert.equal(ops('showFractions').filter(op => op === OP.GENERATOR_CALL).length, 1, 'fractional bounds keep the cursor protocol');
	assert.ok(!sourceMap.functions.some(fn => ['squares', 'forward', 'backward'].includes(fn.name)));
	const projected = ops('projected');
	assert.ok(!projected.includes(OP.GENERATOR_CALL) && !projected.includes(OP.GENERATOR_RESUME));
	assert.ok(!projected.includes(OP.PROMISE_OP) && !projected.includes(OP.INVOKE_METHOD));
	assert.equal(projected.filter(op => op === OP.AWAIT).length, 16, 'two turns on next for five loops and on close for the three that can end early');
	const retained = ops('retain');
	assert.ok(retained.includes(OP.GENERATOR_CALL), 'effectful generator must keep its activation');
	assert.ok(retained.includes(OP.INVOKE_METHOD), 'effectful and escaping iterators keep actual methods');
	assert.ok(retained.filter(op => op === OP.AWAIT).length > 2, 'an escaped alias needs full protocol lookup');
});

test('iterator setup, repeated entry, microtasks, shadowing, range snapshots and callbacks match Node',
	{ timeout: 360000 }, t => {
		const js = ts.transpileModule(source, {
			compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
		});
		const oracle = spawnSync(process.execPath, ['--input-type=module', '-e', js.outputText],
			{ encoding: 'utf8', windowsHide: true, timeout: 5000 });
		assert.ifError(oracle.error);
		assert.equal(oracle.status, 0, oracle.stderr);
		return compareTyped(t, source, oracle.stdout.trimEnd().split(/\r?\n/), ir => assert.match(ir, /@uvm_aot_await\(/));
	});
