// SilicTS private async iteration with a conditional suspension. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP, REP } from '../compiler/opcodes.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

function instructions(source, name = 'consume') {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'steps.ts' });
	const base = instructionOffset(binary, sourceMap.functions.find(fn => fn.name === name).id);
	return Array.from({ length: binary.readUInt32LE(base - 4) }, (_, pc) => {
		const at = base + 8 * pc;
		return { op: binary[at], c: binary.readUInt32LE(at + 4) };
	});
}

const interleaved = `
async function consume(base: int, wait: boolean) {
	let pos = 0, delta = 3;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<int, undefined>> {
				if (pos === 4) return { done: true, value: undefined };
				if (pos === 1 && wait) await new Promise<void>(resolve => {
					console.log('pending');
					Promise.resolve(0).then(() => {
						console.log('release');
						resolve();
					});
				});
				return { done: false, value: base + pos++ + ++delta };
			} };
		}
	};
	for await (const n of stream) {
		console.log('step', n, pos, delta);
		if (n === base + 4) Promise.resolve(0).then(() => console.log('peer'));
	}
	console.log('end', base, pos, delta);
}
const delayed = consume(20, true);
const ready = consume(10, false);
console.log('start');
await delayed;
await ready;
`;

const rejection = `
async function consume() {
	let pos = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<int, undefined>> {
				if (pos === 3) return { done: true, value: undefined };
				if (pos === 1) await Promise.reject(new Error('stopped'));
				return { done: false, value: pos++ };
			} };
		}
	};
	try {
		for await (const n of stream) {
			console.log('yield', n);
			Promise.resolve(0).then(() => {
				console.log('peer');
				Promise.resolve(0).then(() => console.log('producer turn'));
			});
		}
	} catch (err) {
		console.log(err.message, pos);
	} finally {
		console.log('end', pos);
	}
}
await consume();
`;

test('the varying producer reaches the scalar await without loading a cell or invoking next', () => {
	const source = readFileSync(new URL('../examples/benchmark/src/async-controls.ts', import.meta.url), 'utf8');
	const code = instructions(source, 'vary');
	const top = code.findIndex(i => i.op === OP.POLL);
	const back = code.findIndex((i, pc) => pc > top && i.op === OP.JUMP && i.c === top);
	const call = code.findIndex(i => i.op === OP.ASYNC_CALL);
	assert.ok(top >= 0 && top < call && call < back);
	const cold = code.findIndex(i => i.op === OP.CELL);
	const gates = code.slice(top, cold).filter(i => i.op === OP.JUMP_FALSE && i.c > call);
	assert.equal(gates.length, 2);
	const ready = gates[0].c;
	assert.equal(gates[1].c, ready);
	const suspended = code.slice(cold, ready);
	assert.ok(suspended.some(i => i.op === OP.AWAIT));
	assert.ok(suspended.some(i => i.op === OP.UNBOX && i.c === REP.I32));
	const common = [...code.slice(top, cold), ...code.slice(ready, back)];
	assert.equal(common.filter(i => i.op === OP.AWAIT).length, 1);
	for (const op of [OP.CELL, OP.CELL_GET, OP.CELL_SET, OP.INVOKE_METHOD, OP.FIELD_GET, OP.VALUE_OP,
		OP.STRUCT_NEW, OP.CLOSURE, OP.ASYNC_CALL]) assert.ok(!common.some(i => i.op === op), 'unexpected opcode ' + op);
	assert.ok(!code.slice(0, top).some(i => [OP.CELL, OP.STRUCT_NEW, OP.CLOSURE, OP.INVOKE_METHOD].includes(i.op)));
});

test('writebacks follow successful suspension and keep distinct scalar state in each activation', () => {
	const code = instructions(interleaved), ops = code.map(i => i.op);
	assert.equal(ops.filter(op => op === OP.ASYNC_CALL).length, 1);
	assert.ok(!ops.includes(OP.INVOKE_METHOD));
	const resumed = ops.indexOf(OP.AWAIT);
	assert.ok(resumed > ops.indexOf(OP.ASYNC_CALL));
	assert.deepEqual(ops.slice(resumed + 1, resumed + 5), [OP.CELL_GET, OP.UNBOX, OP.CELL_GET, OP.UNBOX]);
	assert.ok(instructions(rejection).some(i => i.op === OP.ASYNC_CALL));
});

test('shared cells, effectful tests, later declarations and close hooks stay on the original method path', () => {
	for (const source of [
		rejection.replace("console.log('peer')", "console.log('peer', pos)"),
		rejection.replace("Promise.reject(new Error('stopped'))", "new Promise<void>(resolve => { pos++; resolve(); })"),
		rejection.replace('pos === 1', 'pos++ === 1'),
		rejection.replace('pos === 1', 'pos === 1 && ++pos > 0'),
		rejection.replace('let pos = 0;', '').replace('try {', 'let pos = 0; try {'),
		rejection.replace('} };', '}, async return(): Promise<IteratorResult<int, undefined>> { console.log(pos); return { done: true, value: undefined }; } };'),
	]) {
		const ops = instructions(source).map(i => i.op);
		assert.ok(ops.includes(OP.INVOKE_METHOD));
		assert.ok(!ops.includes(OP.ASYNC_CALL));
	}
});

test('a suspended next reserves its own Promise slot before invoking the executor', async t => {
	const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	const dir = await mkdtemp(join(tmpdir(), 'silicts-private-next-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, 'steps.uvm');
	// Startup, consume and next occupy the remaining three slots. Compare
	// against an observable source that must use ordinary method dispatch.
	const full = `
async function consume() {
	// Each reaction keeps one Promise. No long list slows a debug build down.
	const never = new Promise<int>(() => {});
	for (let i = 0; i < 65531; i++) never.then(n => n);
	let pos = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<int, undefined>> {
				if (pos === 2) return {done:true, value:undefined};
				if (pos === 0) await new Promise<void>(resolve => { console.log('executor'); resolve(); });
				return {done:false, value:pos++};
			} };
		}
	};
	console.log('full');
	for await (const n of stream) console.log('yield', n);
	console.log('end');
}
await consume();
`;
	for (const source of [full, full.replace("console.log('full');",
		"const alias = stream; if (alias === stream) console.log('full');")]) {
		const { binary } = compileSourceArtifact(source, { fileName: 'quota.ts' });
		await writeFile(file, binary);
		const result = spawnSync(runtime, [file], { input: 'reset\nquit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
		assert.ifError(result.error);
		assert.equal(result.status, 1, result.stderr);
		const frames = decodeOutput(result.stdout);
		assert.deepEqual(frames.flatMap(frame => frame.logs), ['full', 'full']);
		for (const frame of frames.filter(frame => frame.faulted))
			assert.equal(frame.failure.message, 'live promise limit exceeded (65535)');
	}
});

test('consecutive cold steps release their temporary cells before the next suspension', async t => {
	const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	const dir = await mkdtemp(join(tmpdir(), 'silicts-step-cells-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, 'steps.uvm');
	// Retain 65534 distinct mutable cells to leave exactly one slot for pos.
	const stream = `
function hold(i: int, next: () => int): () => int {
	let x = i, y = i, z = i;
	return () => { x++; y++; z++; return x < 0 ? next() : x + y + z; };
}
function pair(): () => int { let x = 1, y = 2; return () => { x++; y++; return x + y; }; }
async function consume() {
	let keep = pair();
	for (let i = 0; i < 21844; i++) keep = hold(i, keep);
	let pos = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<int, undefined>> {
				if (pos === 4) return {done:true, value:undefined};
				if (pos < 3) await 0;
				return {done:false, value:pos++};
			} };
		}
	};
	console.log('cells');
	for await (const n of stream) console.log('yield', n);
	console.log('after', keep());
}
await consume();
`;
	const logs = ['cells', 'yield 0', 'yield 1', 'yield 2', 'yield 3', 'after 65532'];
	for (const full of [false, true]) {
		const source = full ? stream.replace('i < 21844', 'i < 21845') : stream;
		const { binary } = compileSourceArtifact(source, { fileName: 'cells.ts' });
		await writeFile(file, binary);
		const result = spawnSync(runtime, [file], { input: 'reset\nquit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
		assert.ifError(result.error);
		assert.equal(result.status, full ? 1 : 0, result.stderr);
		const frames = decodeOutput(result.stdout);
		if (full) {
			assert.equal(frames.find(frame => frame.faulted)?.failure.message, 'live captured variable limit exceeded (65535)');
		} else {
			assert.deepEqual(frames.flatMap(frame => frame.logs), [...logs, ...logs]);
		}
	}
});

test('native private steps preserve peer turns, rejection, finally and reset across the guarded call',
	{ timeout: 360000 }, t => compareTyped(t, interleaved + rejection.replaceAll('consume', 'fail'), [
		'start', 'step 24 1 4', 'pending', 'step 14 1 4', 'peer', 'release', 'peer',
		'step 16 2 5', 'step 18 3 6', 'step 26 2 5', 'step 20 4 7', 'step 28 3 6',
		'end 10 4 7', 'step 30 4 7', 'end 20 4 7',
		'yield 0', 'peer', 'producer turn', 'stopped 1', 'end 1',
	], ir => {
		assert.match(ir, /call i32 @uvm_aot_async_call\(/);
		// The captured variables have proven kinds. Other
		// operands are checked in place, and a call only reports a mismatch.
		assert.doesNotMatch(ir, /call i32 @uvm_aot_(?:cell_get|try_get_primitive)\(/);
		assert.equal(ir.match(/call i32 @uvm_aot_unbox_scalar\(/g)?.length, ir.match(/^unbox_call_\d+:/gm)?.length);
		assert.match(ir, /call i32 @uvm_aot_await\(/);
	}));

test('private await preserves NaN comparisons and signed zero with and without an earlier peer',
	{ timeout: 360000 }, t => compareTyped(t, `
async function echo32(value: f32, peer: boolean): Promise<f32> {
	if (peer) Promise.resolve(1).then(n => console.log('peer', n));
	return value;
}
async function echo64(value: f64): Promise<f64> {
	console.log('wide input', Number.isNaN(value));
	return value;
}
await 0;
const first = await echo32(NaN, false);
const second = await echo32(first, true);
const wide = await echo64(second);
const negativeZero = await echo32(-0.0, false);
console.log('same', first == first, first === first, first != first, first !== first);
console.log('pair', first == second, first === second, Number.isNaN(second));
console.log('wide', wide == wide, wide === wide, Number.isNaN(wide));
console.log('zero', negativeZero === 0, 1.0 / negativeZero < 0);
`, [
		'peer 1', 'wide input true', 'same false false true true', 'pair false false true',
		'wide false false true', 'zero true true',
	], ir => {
		const calls = [...ir.matchAll(/call i32 @uvm_aot_async_call\(ptr %ctx, i32 \d+, i32 (-?\d+),/g)];
		assert.deepEqual(calls.map(([, encoded]) => Number(encoded) >>> 31), [1, 1, 1, 1]);
	}));

test('private child handoff preserves object identity, eager entry, peer order and nested rejection',
	{ timeout: 360000 }, t => {
		const source = `
interface Sample { id: int; text: string }
async function immediateWord(n: int, peer: boolean): Promise<int> {
	console.log('word', n);
	if (peer) Promise.resolve(n).then(value => console.log('queued', value));
	return n + 1;
}
async function sample(id: int, pause: boolean): Promise<Sample> {
	console.log('enter', id);
	if (pause) await 0;
	console.log('return', id);
	return { id: id + 1, text: 'sample' };
}
async function rejectChild(): Promise<int> {
	await 0;
	throw new Error('child rejected');
}
async function relay(): Promise<int> {
	await 0;
	return await rejectChild();
}
await 0;
const directWord = await immediateWord(41, false);
console.log('direct word', directWord);
const afterPeer = await immediateWord(99, true);
console.log('after peer', afterPeer);
const first = await sample(4, true);
const immediate = await sample(8, false);
console.log('direct', first.text, first.id, immediate.id);
const visible = sample(12, true);
visible.then(value => console.log('observer', value.id));
const result = await visible;
console.log('identity', result === await visible);
try {
	console.log('unexpected', await relay());
} catch (error) {
	console.log('caught', error.message);
} finally {
	console.log('cleanup', first.id);
}
Promise.resolve(0).then(() => console.log('peer'));
const after = await sample(16, true);
console.log('after', after.id);
`;
		const { sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts' });
		return compareTyped(t, source, [
			'word 41', 'direct word 42', 'word 99', 'queued 99', 'after peer 100',
			'enter 4', 'return 4', 'enter 8', 'return 8', 'direct sample 5 9',
			'enter 12', 'return 12', 'observer 13', 'identity true',
			'caught child rejected', 'cleanup 5', 'enter 16', 'peer', 'return 16', 'after 17',
		], ir => {
			const calls = [...ir.matchAll(/call i32 @uvm_aot_async_call\(ptr %ctx, i32 \d+, i32 (-?\d+),/g)]
				.map(([, encoded]) => Number(encoded) >>> 0);
			function privateFlags(name) {
				const id = sourceMap.functions.find(fn => fn.name === name).id;
				return calls.filter(b => (b & 0x3fffffff) === id).map(b => Boolean(b >>> 31));
			}
			// Only direct, immediately awaited calls with a dead completion
			// may share storage. The visible Promise escapes to an observer.
			assert.deepEqual(privateFlags('immediateWord'), [true, true]);
			assert.deepEqual(privateFlags('sample'), [true, true, false, true]);
			// The handler of the caller receives the rejection at the await,
			// so the call in the try block uses a private handoff as well.
			assert.deepEqual(privateFlags('relay'), [true]);
			assert.deepEqual(privateFlags('rejectChild'), [true]);
		});
	});
