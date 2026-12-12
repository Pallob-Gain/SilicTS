// SilicTS recoverable JSON LLVM conformance. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { jsonCases } from './json-fixtures.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
function execute(executable, args = []) {
	const result = spawnSync(executable, [...args, '--budget', '8000000'], {
		cwd: root, windowsHide: true, encoding: 'latin1', timeout: 60000,
		input: 'reset\ndispose\nreset\nquit\n', maxBuffer: 8 * 1024 * 1024,
	});
	assert.equal(result.error, undefined, result.error?.message);
	assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
	return decodeOutput(result.stdout);
}

test('LLVM recoverable JSON preserves parsing, errors, limits, and cleanup at O0/O2', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 600000,
}, async context => {
	assert.ok(clang, missing);
	await mkdir(join(root, 'out'), { recursive: true });
	const directory = await mkdtemp(join(root, 'out', 'json-aot-'));
	let built = false;
	for (const [index, fixture] of jsonCases.entries()) await context.test(fixture.name, async () => {
		const binary = compileSource(fixture.source, { fileName: join(directory, `case-${index}.ts`), target: 'desktop' });
		const input = join(directory, `case-${index}.uvm`); await writeFile(input, binary);
		let interpreted;
		for (const opt of ['0', '2']) {
			const stem = join(directory, `case-${index}-${opt}`), ir = `${stem}.ll`;
			const app = await buildAot({ input, output: `${stem}${process.platform === 'win32' ? '.exe' : '.native'}`, clang, opt, emitIr: ir }, { build: !built, quiet: true });
			built = true;
			interpreted ??= execute(app.runtime, [input]);
			const native = execute(app.output);
			assert.deepEqual(native, interpreted, `native/interpreter mismatch at O${opt}`);
			assert.ok(native.every(reply => !reply.faulted));
			assert.deepEqual(native[0].logs, fixture.logs);
			assert.deepEqual(native[1].logs, fixture.logs);
			assert.equal(native[2].disposed, true);
			assert.deepEqual(native[3].logs, fixture.logs);
			const code = await readFile(ir, 'utf8');
			// tryParse passes the input string and JsonValue schema directly to
			// the recoverable decoder (210), without a temporary byte buffer.
			assert.match(code, /call i32 @uvm_aot_json_decode\(ptr %ctx, i32 \d+, i32 \d+, i32 \d+\)/);
			assert.doesNotMatch(code, /call i32 @uvm_aot_buffer_op/);
			assert.doesNotMatch(code, /@uvm_aot_interpret|@uvm_aot_dispatch/);
		}
	});
});
