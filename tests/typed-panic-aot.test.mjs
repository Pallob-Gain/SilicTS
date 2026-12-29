// SilicTS checked-operation parity. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileFileArtifact, compileSource } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { sourceLocation } from '../tools/aot-debug.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';

const cases = [
	['requireValue', 'unwrap of null or undefined', 'return value!'],
	['requireValue', 'unwrap of null or undefined', 'return value!'],
	['read', 'index 2.0 outside sequence of length 2', 'return values[index]'],
	['write', 'index 4.0 outside sequence of length 2', 'values[index] = 17'],
	['lookup', 'missing required key', 'return entries[key]'],
	['click_6', 'invalid array length 2.0 for length 1', 'pick().length = pick().length'],
	['absent', 'unwrap of null or undefined', 'return value! + 1'],
];

test('UVM40 direct access is distinct from optional access', () => {
	const source = `
		const list = [10, 20];
		list[list.length] = 30;
		console.log(list.at(-1), list[0], 'hi'.at(-1), 'hi'[0]);
		list.length = 0;
	`;
	function code(packageVersion) {
		const binary = compileSource(source, { fileName: 'main.ts', packageVersion });
		const start = instructionOffset(binary, 0);
		return Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => {
			const at = start + i * 8;
			return { op: binary[at], selector: binary.readUInt32LE(at + 4) };
		});
	}
	const typed = code(40);
	assert.equal(typed.filter(({ op }) => op === OP.SEQ_AT).length, 2);
	assert.equal(typed.filter(({ op }) => op === OP.SEQ_GET).length, 2);
	assert.equal(typed.filter(({ op }) => op === OP.SEQ_SET).length, 1);
	// The two literal entries each append one element. Keep initializer
	// writes distinct from a length read (zero) and a length assignment.
	const sequence = typed.filter(({ op }) => op === OP.SEQ_OP).map(({ selector }) => selector);
	assert.deepEqual(sequence.map(selector => selector >>> 16), [1, 1, 0, 0]);
	assert.equal(sequence[2], 0);
	assert.ok(sequence[3] > 0);
	assert.throws(() => code(38), /Package version/);
});

// Reuse the runtime already built by the parity test. Each failure runs in
// a fresh interpreter process so neither trap masks another case.
async function checkBinaryIndices(runtime, dir) {
	const file = join(dir, 'binary-indices.uvm');
	// Machine arrays have an integer index signature. Keep the computed
	// key side effects and check the unsupported string key separately.
	assert.throws(() => compileSource("function key(): '0' { return '0'; } const a = [42]; console.log(a[key()]);",
		{ fileName: join(dir, 'string-key.ts') }), /can't be used to index/);
	const computed = compileSource(`
		let calls = 0;
		function sizeKey(): 'length' { calls++; return 'length'; }
		function indexKey(): int { calls++; return 0; }
		const list = [42, 43];
		console.log(list[sizeKey()], list[indexKey()], calls);
		list[sizeKey()] = 0;
		console.log(list.length, calls);
		console.log(list[indexKey()]);
	`, { fileName: join(dir, 'keys.ts') });
	await writeFile(file, computed);
	const keys = spawnSync(runtime, [file], { input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 15000 });
	assert.ifError(keys.error);
	const [failure] = decodeOutput(keys.stdout);
	assert.deepEqual(failure.logs, ['2 42 2', '0 3']);
	assert.equal(failure.failure.message, 'panic: index 0.0 outside sequence of length 0');

	// The checked UVM40 selector carries a view-kind hint. The panic PC
	// must still name the exact access that failed, including subtypes.
	for (const [initializer, read, write] of [
		['Buffer.alloc(2)', 58, 57],
		['new Uint16Array(2)', 60, 51],
		['new PackedArray<u16>(2)', 60, 37],
	]) {
		const setup = `import { Buffer } from '@silicts/buffer'; const values = ${initializer};`;
		const compile = (body, packageVersion = 40) =>
			compileSource(setup + body, { fileName: join(dir, 'indices.ts'), packageVersion });
		const execute = async (binary, status) => {
			await writeFile(file, binary);
			const result = spawnSync(runtime, [file], { input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 15000 });
			assert.ifError(result.error);
			assert.equal(result.status, status, initializer + ' ' + result.stderr);
			return decodeOutput(result.stdout)[0];
		};
		const valid = `
			values[1] = 17;
			console.log(String(values[1]), String(values.at(-1)), values.at(2) === undefined);
		`;
		{
			const binary = compile(valid);
			const start = instructionOffset(binary, 0), selectors = [];
			for (let pc = 0; pc < binary.readUInt32LE(start - 4); ++pc) {
				const offset = start + pc * 8;
				if (binary[offset] === OP.BUFFER_OP) selectors.push(binary.readUInt16LE(offset + 2));
			}
			assert.deepEqual(selectors.filter(b => [7, 8, 30, 57].includes(b) || (b >= 36 && b <= 66)),
				[write, read, 30, 30], initializer);
			assert.deepEqual((await execute(binary, 0)).logs, ['17 17 true'], initializer);
		}
		// The new typed read reports the integer directly. The write
		// selector still formats the original binary64 index.
		for (const [body, selector, index] of [['console.log(values[-1]);', read, '-1'], ['values[2] = 17;', write, '2.0']]) {
			const binary = compile(body);
			const fault = await execute(binary, 1);
			assert.ok(fault.faulted && fault.disposed, initializer);
			assert.equal(fault.failure.message, `panic: index ${index} outside sequence of length 2`, initializer);
			const offset = instructionOffset(binary, 0) + fault.failure.pc * 8;
			assert.equal(binary[offset], OP.BUFFER_OP);
			assert.equal(binary.readUInt16LE(offset + 2), selector);
		}
	}
}

test('UVM40 failure positions, handler bypass, success paths and resets agree across executors', { timeout: 300000 }, async t => {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		t.skip('LLVM is unavailable');
		return;
	}
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'typed-panic-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = resolve('tests/fixtures/typed-panic.tsx');
	const lines = (await readFile(file, 'utf8')).split(/\r?\n/);
	const input = join(dir, 'app.uvm');
	const commands = cases.map((_, i) => 'click ' + (i + 1) + '\nreset\n').join('') + 'quit\n';
	// A function that stands in its caller has the name of the caller. The line is that of the source either way.
	function run(file, args, { sourceMap, expandCalls }) {
		const run = spawnSync(file, args, { input: commands, encoding: 'latin1', windowsHide: true, timeout: 15000 });
		assert.ifError(run.error);
		assert.equal(run.status, 0, run.stderr);
		const frames = decodeOutput(run.stdout);
		assert.equal(frames.length, 1 + 2 * cases.length);
		assert.deepEqual(frames[0].logs, ['append 3 17', 'truncate 2 4 4', 'option undefined 4 b undefined 0', 'present 0 false  á']);
		return cases.map(([name, reason, expression], i) => {
			const fault = frames[i * 2 + 1], reset = frames[i * 2 + 2];
			assert.equal(fault.faulted, true);
			assert.equal(fault.disposed, true);
			assert.deepEqual(fault.logs, [], 'a panic bypasses catch and finally');
			assert.equal(fault.failure.kind, 'runtime');
			const owner = fault.failure.function;
			if (!expandCalls) assert.equal(owner, name);
			assert.equal(fault.failure.message, 'panic: ' + reason);
			const source = sourceLocation(sourceMap, owner, fault.failure.pc);
			assert.ok(lines[source.line - 1].includes(expression), JSON.stringify(source));
			assert.equal(reset.faulted, false);
			assert.deepEqual(reset.logs, frames[0].logs);
			return fault.failure;
		});
	}
	const output = join(dir, process.platform === 'win32' ? 'app.exe' : 'app.native');
	for (const expandCalls of [true, false]) {
		const { binary, sourceMap } = compileFileArtifact(file, { target: 'ES3C28P', expandCalls }), app = { sourceMap, expandCalls };
		await writeFile(input, binary);
		const native = await buildAot({ input, output, clang, fixedShape: true }, { quiet: true, build: expandCalls });
		const expected = run(native.runtime, [input], app);
		if (expandCalls) await checkBinaryIndices(native.runtime, dir);
		assert.deepEqual(run(output, [], app), expected);
		await buildAot({ input, output, clang }, { quiet: true, build: false });
		assert.deepEqual(run(output, ['--budget', '100000'], app), expected);
	}
});
