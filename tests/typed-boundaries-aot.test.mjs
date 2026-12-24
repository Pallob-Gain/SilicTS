// SilicTS UVM40 boundary and direct-call parity of native code. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { OP, crc32 } from '../compiler/bytecode.mjs';
import { REP } from '../compiler/types.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { compile, source } from './typed-boundary-programs.mjs';

const expected = ['42 x 7 missing 12 14', 'true 1 true true false', '17 7 3 7 7 3 1 2 21', '90 6 1', '7 8', '9 31 false', '8 -3', 'ok fallback'];

// Every test builds its own executables. Only the first build calls Cargo.
let built = false;

async function workspace(t) {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		t.skip('LLVM is unavailable'); return;
	}
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'typed-contracts-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm'), output = join(dir, process.platform === 'win32' ? 'app.exe' : 'app.native');
	const emitIr = join(dir, 'fixed.ll');
	const publish = async bytes => {
		bytes.writeUInt32LE(crc32(bytes.subarray(16)), 12);
		await writeFile(input, bytes);
	};
	const build = async (options = {}) => {
		const result = await buildAot({ input, output, clang, fixedShape: true, ...options }, { quiet: true, build: !built });
		built = true;
		return result;
	};
	return { input, output, emitIr, publish, build };
}

function execute(exe, args) {
	const run = spawnSync(exe, args, { input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 15000 });
	assert.ifError(run.error);
	return run;
}

function frame(exe, args) {
	const run = execute(exe, args);
	const [reply] = decodeOutput(run.stdout);
	assert.ok(reply, run.stderr);
	return reply;
}

test('checked and native executors agree, and the loader rejects forged signatures and polls', { timeout: 300000 }, async t => {
	const files = await workspace(t);
	if (!files) return;
	const { input, output, emitIr, publish, build } = files;
	const { binary, functions, body } = compile(source);
	await publish(binary);
	const { runtime } = await build({ emitIr });
	const ir = await readFile(emitIr, 'utf8');
	const id = functions.find(f => f.name === 'accumulate').id;
	assert.ok(!ir.includes(`@uvm_aot_fn_${id}_strict(`));
	assert.match(ir, /entry_trap_1:/);
	const capture = body('makeOffset').find(i => i.op === OP.CLOSURE).b;
	for (const name of ['makeOffset', 'makeScaled']) {
		const target = body(name).find(i => i.op === OP.CLOSURE).b;
		assert.ok(ir.includes(`define i32 @uvm_aot_scalar_adapter_${target}(`), name);
	}
	assert.deepEqual(frame(runtime, [input]).logs, expected);
	assert.deepEqual(frame(output, []).logs, expected);
	const forgedCapture = Buffer.from(binary);
	forgedCapture.writeUInt16LE(REP.BOOL, functions[capture].signature + 4);
	await publish(forgedCapture);
	assert.match(execute(runtime, [input, '--unchecked-types']).stderr, /signature mismatch/);
	const forged = Buffer.from(binary);
	forged.writeUInt16LE(REP.STRING, functions.find(f => f.name === 'twice').signature + 4);
	await publish(forged);
	assert.match(execute(runtime, [input, '--unchecked-types']).stderr, /signature mismatch/);
	const noPoll = Buffer.from(binary), poll = body('sum').find(i => i.op === OP.POLL);
	noPoll[poll.offset] = OP.JUMP;
	noPoll.writeUInt32LE(poll.pc + 1, poll.offset + 4);
	await publish(noPoll);
	assert.match(execute(runtime, [input]).stderr, /POLL/);
});

test('a call window with a wrong argument traps at the entry check of its callee', { timeout: 300000 }, async t => {
	const files = await workspace(t);
	if (!files) return;
	const { input, output, publish, build } = files;
	const { binary: wrongArgument, body } = compile(source);
	// Redirect the opaque call window to the two adjacent Number arguments.
	// The second assertion must trap at PC 1, even in the fused prologue.
	const invoke = body('applyLoop').find(i => i.op === OP.INVOKE);
	assert.equal(invoke.c >>> 16, 2);
	wrongArgument.writeUInt16LE(1, invoke.offset + 4);
	await publish(wrongArgument);
	const { runtime } = await build();
	for (const reply of [frame(runtime, [input]), frame(output, [])]) {
		assert.deepEqual(reply.logs, expected.slice(0, -2));
		assert.equal(reply.failure.function, 'accumulate');
		assert.equal(reply.failure.message, 'panic: typed violation');
		assert.equal(reply.failure.pc, 1);
	}
});

test('a malformed async call fails before its first await', { timeout: 300000 }, async t => {
	const files = await workspace(t);
	if (!files) return;
	const { input, output, publish, build } = files;
	// A malformed async call must fail the second parameter on fresh entry.
	// AWAIT never starts, and the fatal check must not become a rejection.
	// The list hands the function to unknown callers, so it checks its input.
	const program = `
		async function checked(x: f64, ok: boolean) {
			await Promise.resolve();
			return ok ? x * 2 : -x;
		}
		const others = [checked];
		async function send(pad: f64, x: f64, ok: boolean) {
			return pad + await checked(x, ok);
		}
		console.log(await send(7, 2, true), others.length);
	`;
	const asyncCall = compile(program);
	const send = asyncCall.body('send').find(i => i.op === OP.ASYNC_CALL);
	assert.equal(send.c >>> 16, 2);
	asyncCall.binary.writeUInt16LE(0, send.offset + 4); // pad and x are both numbers
	await publish(asyncCall.binary);
	const { runtime } = await build();
	const reference = frame(runtime, [input]);
	const native = frame(output, []);
	for (const reply of [reference, native]) {
		assert.equal(reply.failure.function, 'checked');
		assert.equal(reply.failure.message, 'panic: typed violation');
		assert.equal(reply.failure.pc, 1);
	}
	assert.equal(native.metrics.instructions, reference.metrics.instructions);
	// With only direct calls the parameters have verified types and no checks.
	// Every loader then rejects the package.
	const direct = compile(program.replace('const others = [checked];', 'const others = [0];'));
	assert.ok(!direct.body('checked').some(i => i.op === OP.UNBOX));
	const call = direct.body('send').find(i => i.op === OP.ASYNC_CALL);
	direct.binary.writeUInt16LE(0, call.offset + 4);
	await publish(direct.binary);
	const loaded = execute(runtime, [input]);
	assert.notEqual(loaded.status, 0);
	assert.match(loaded.stderr, /UVM40 signature mismatch in checked/);
});

test('a reused register keeps a field value alive at a later suspension', { timeout: 300000 }, async t => {
	const files = await workspace(t);
	if (!files) return;
	const { input, output, emitIr, publish, build } = files;
	// Legal register reuse can make the direct input of a field store or
	// the result of a cached read live at a later, real suspension.
	for (const writing of [true, false]) {
		const program = compile(`
			interface Counter { n: i32 }
			const kept: Counter[] = [];
			async function roll() {
				const c: Counter = { n: 0 };
				kept.push(c);
				let x: i32 = 0, i: i32 = 0;
				do { ${writing ? 'x = i + 1; c.n = x;' : 'c.n = i + 1; x = c.n;'} i++; } while (i < 5);
				await 0;
				return x + 1;
			}
			const result = roll();
			console.log('queued');
			console.log(await result);
		`);
		const loop = program.body('roll');
		if (writing) {
			const store = loop.find(op => op.op === OP.FIELD_SET);
			const copy = loop[store.pc - 1];
			assert.equal(copy.op, OP.MOVE);
			assert.equal(copy.a, store.a);
			program.binary[store.offset + 1] = copy.b;
		} else {
			const load = loop.find(op => op.op === OP.FIELD_GET);
			const read = loop[loop.find(op => op.op === OP.AWAIT).pc + 1];
			assert.equal(read.op, OP.MOVE);
			program.binary.writeUInt16LE(load.a, read.offset + 2);
		}
		await publish(program.binary);
		const { runtime } = await build({ emitIr });
		if (writing) assert.match(await readFile(emitIr, 'utf8'), /call ptr @uvm_aot_scalar_field_slot/);
		for (const run of [execute(runtime, [input]), execute(output, [])]) {
			assert.equal(run.status, 0, run.stderr);
			const replies = decodeOutput(run.stdout);
			assert.ok(replies.every(reply => !reply.faulted));
			assert.deepEqual(replies.flatMap(reply => reply.logs), ['queued', '6']);
		}
	}
});

test('UNBOX traps when a wider predicate no longer proves its operand', { timeout: 300000 }, async t => {
	const files = await workspace(t);
	if (!files) return;
	const { input, output, publish, build } = files;
	const { binary, body } = compile(source);
	// Valid bytecode with a deliberately wider predicate. A Bool now reaches
	// the string-only UNBOX. The predicate no longer proves the conversion.
	const test = body('label').find(i => i.op === OP.TAG_TEST);
	const guard = body('label').find(i => i.op === OP.UNBOX);
	binary.writeUInt32LE(test.c | (1 << REP.BOOL), test.offset + 4);
	await publish(binary);
	function trap(exe, args) {
		const reply = frame(exe, args);
		assert.deepEqual(reply.logs, expected.slice(0, -1));
		assert.equal(reply.failure.message, 'panic: typed violation');
		assert.equal(reply.failure.pc, guard.pc);
		assert.equal(reply.failure.function, 'label');
	}
	for (const fixedShape of [true, false]) {
		const { runtime } = await build({ fixedShape });
		if (fixedShape) for (const args of [[input], [input, '--unchecked-types']]) trap(runtime, args);
		trap(output, fixedShape ? [] : ['--budget', '100000']);
	}
});
