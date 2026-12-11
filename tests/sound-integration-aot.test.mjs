// SilicTS source-proof/native parity regression. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { findClang, buildAot } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

test('sound source lowering preserves checked records, native words and optional access through LLVM', { timeout: 240000 }, async t => {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		t.skip('LLVM is unavailable'); return;
	}
	const source = `
		function id(text: string) {
			const parsed = JSON.parse(text);
			if (typeof parsed !== 'object' || parsed === null || !('id' in parsed) || typeof parsed.id !== 'number') return -1;
			return parsed.id;
		}
		console.log(id('{"id":7}'), id('{"id":false}'));
		const bytes = new Uint8Array([3, 5, 7]);
		console.log(bytes.at(-1), bytes.at(3), bytes.at(-4));
		const values = new PackedArray<u64>([u64('18446744073709551615')]);
		console.log(String(values.at(0)), values.at(1) === undefined);
		const list = [2, 4, 6];
		let reads = 0;
		function take() { reads++; list.pop(); return -1; }
		console.log(list.at(take()), reads);
		class Meter { value = 3; read() { return this.value; } }
		const meter = new Meter();
		console.log(meter.read());
		class Failure { readonly name = 'Failure'; constructor(readonly message: string) {} }
		function describe(error: Error) { return error.name + ':' + error.message; }
		const failure = new Failure('preserved');
		try { throw failure; } catch (error) { console.log(error === failure, describe(error)); }
	`;
	await mkdir(resolve('out'), { recursive: true });
	const directory = await mkdtemp(resolve('out', 'sound-native-'));
	const input = join(directory, 'app.uvm');
	await writeFile(input, compileSource(source, { fileName: join(directory, 'main.ts') }));
	const expected = ['7 -1', '7 undefined undefined', '18446744073709551615 true', '4 1', '3', 'true Failure:preserved'];
	const execute = (file, args = []) => {
		const result = spawnSync(file, args, { input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 15000 });
		assert.equal(result.error, undefined);
		assert.equal(result.status, 0, result.stderr);
		const frames = decodeOutput(result.stdout);
		assert.ok(frames.every(frame => !frame.faulted), JSON.stringify(frames));
		return frames;
	};
	let interpreted;
	for (const opt of ['0', '2']) {
		const native = await buildAot({ input, output: join(directory, 'app-O' + opt + (process.platform === 'win32' ? '.exe' : '.native')), clang, opt }, { build: opt === '0', quiet: true });
		interpreted ??= execute(native.runtime, [input]);
		assert.deepEqual(interpreted.flatMap(frame => frame.logs ?? []), expected);
		assert.deepEqual(execute(native.output), interpreted);
	}
});
