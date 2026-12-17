// SilicTS shared normal/catch successor conformance. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { OP, REP } from '../compiler/opcodes.mjs';
import { encodeFixture } from './package-fixtures.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { root } from './thread-fixtures.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
const window = (start, count) => start | count << 16;

function fixture() {
	const application = { target: 'desktop', chip: 'desktop', revision: '1', buses: [], gpios: [], uarts: [], display: null };
	const constants = ['startup', 'probe', 'property', 'getter', undefined, null, 'value', 7, 1, 42, 'getter once', 'boom', { recordLayout: [['value', 11]] }];
	const functions = [
		{ name: 0, registers: 8, instructions: [
			[OP.CONST, 0, 12, 0], [OP.VALUE_OP, 1, 208, window(0, 1)],
			[OP.MOVE, 2, 1, 0], [OP.CONST, 3, 6, 0], [OP.CONST, 4, 9, 0],
			[OP.VALUE_OP, 5, 2, window(2, 3)], [OP.CALL, 6, 1, window(2, 2)], [OP.CALL, 6, 4, window(2, 2)],
			[OP.CONST, 0, 5, 0], [OP.VALUE_OP, 1, 0, window(0, 1)],
			[OP.MOVE, 2, 1, 0], [OP.CLOSURE, 4, 3, 0], [OP.CONST, 5, 4, 0],
			[OP.VALUE_OP, 6, 20, window(2, 4)], [OP.CALL, 7, 1, window(2, 2)],
			[OP.RETURN, 7, 0, 0],
		] },
		// Both a successful property result and a thrown getter continue at PC2.
		// Success must flush the new raw scalar; throw must retain the old value.
		{ name: 1, registers: 6, instructions: [
			[OP.CONST, 2, 7, 0], [OP.CALL, 2, 2, window(0, 2)], [OP.LOG, 2, 0, 0],
			[OP.CONST, 4, 8, 0], [OP.ADD, 5, 2, 4], [OP.LOG, 5, 0, 0], [OP.RETURN, 5, 0, 0],
		] },
		// Complete canonical compiler helper: recognition must check its behavior,
		// including invoking an accessor with the original receiver.
		{ name: 2, registers: 12, instructions: [
			[OP.MOVE, 2, 0, 0], [OP.MOVE, 3, 1, 0], [OP.VALUE_OP, 4, 18, window(2, 2)],
			[OP.CONST, 6, 4, 0], [OP.EQ, 5, 4, 6], [OP.JUMP_FALSE, 5, 0, 10],
			[OP.MOVE, 7, 0, 0], [OP.MOVE, 8, 1, 0], [OP.VALUE_OP, 9, 1, window(7, 2)], [OP.RETURN, 9, 0, 0],
			[OP.MOVE, 10, 0, 0], [OP.INVOKE_METHOD, 11, 4, window(10, 1)], [OP.RETURN, 11, 0, 0],
		] },
		{ name: 3, registers: 2, receivesThis: true, instructions: [
			[OP.CONST, 1, 10, 0], [OP.LOG, 1, 0, 0], [OP.CONST, 1, 11, 0], [OP.THROW, 1, 0, 0],
		] },
		// The same property on an ordinary success edge can fuse its adjacent
		// check. The previous shared catch destination cannot use that proof.
		{ name: 1, registers: 4, instructions: [
			[OP.CALL, 2, 2, window(0, 2)], [OP.UNBOX, 2, 2, REP.NUMBER],
			[OP.NEG, 3, 2, 0], [OP.LOG, 3, 0, 0], [OP.RETURN, 3, 0, 0],
		] },
	];
	return encodeFixture({ constants, functions, application,
		states: [], widgets: [], bindings: [], events: [], startup: 0,
		handlers: [{ function: 1, start: 1, end: 2, catchPC: 2, catchRegister: 3 }],
		assets: [], imageRefs: [], propertyBindings: [], progress: [], dataCallbacks: [], nativeImports: [],
		callables: [{ fn: 1, arity: 2 }, { fn: 2, arity: 2 }, { fn: 3, arity: 1 }, { fn: 4, arity: 2 }],
	});
}

function run(executable, args) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, encoding: 'latin1', input: 'quit\n', timeout: 20000 });
	assert.equal(result.error, undefined, result.error?.message);
	return { status: result.status, stderr: result.stderr,
		replies: decodeOutput(result.stdout) };
}

test('native property results preserve shared normal and catch successors', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 300000,
}, async () => {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'native-record-catch-'));
	const input = join(directory, 'shared-catch.uvm');
	writeFileSync(input, fixture());
	for (const opt of ['0', '2']) {
		const ir = join(directory, `O${opt}.ll`);
		const app = await buildAot({ input, output: join(directory, `O${opt}${process.platform === 'win32' ? '.exe' : '.native'}`),
			emitIr: ir, clang, opt }, { build: opt === '0' && process.env.UVM_TEST_AOT_NO_BUILD !== '1', quiet: true });
		const compare = (args = []) => {
			const interpreted = run(app.runtime, [input, ...args]), native = run(app.output, args);
			assert.deepEqual(native, interpreted, `O${opt} ${args.join(' ')}`);
			return native.replies[0];
		};
		const snapshot = compare();
		assert.equal(snapshot.faulted, false, JSON.stringify(snapshot.failure));
		assert.deepEqual(snapshot.logs, ['42', '43', '-42', 'getter once', '7', '8']);
		const code = readFileSync(ir, 'utf8');
		assert.match(code, /call i32 @uvm_aot_try_property_call\(ptr %ctx, i32 2, i32 2/);
		assert.match(code, /call i32 @uvm_aot_try_property_scalar\(ptr %ctx, i32 2, i32 2/);
		// Explicit budgets disable fast execution; every boundary must still agree
		// on instruction charges, the retained result, and exact failure location.
		for (let budget = 1; budget <= snapshot.metrics.instructions + 1; budget++) compare(['--budget', String(budget)]);
	}
});
