// SilicTS checked allocation and unwind parity. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { sourceLocation } from '../tools/aot-debug.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const source = `
interface Pair { low: u32; high: u32; }
function rejected() {
	const transient: Pair[] = [];
	for (let n = 0; n < 16; n++) transient.push({low: u32(n), high: u32(0)});
	console.log('temporary', transient.length);
	throw new Error('release');
}
function reserve() {
	const live: Pair[] = [];
	for(let n = 0; n < 1024; n++) {
		if(n >= 1022) console.log('allocate', n, live.length);
		const pair: Pair = {low: u32(n), high: u32(1024 - n)};
		live.push(pair);
	}
	console.log('unexpected',live.length);
}
try { rejected(); } catch (e) { console.log(e.message); }
reserve();
`;

function check(file, args) {
	const result = spawnSync(file, args, { input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 30000 });
	assert.ifError(result.error);
	assert.equal(result.status, 1, result.stderr);
	const [frame] = decodeOutput(result.stdout);
	// One live array and 1,023 elements are allowed. Holding any root
	// from the unwound call would fail an earlier allocation instead.
	assert.deepEqual(frame.logs, ['temporary 16', 'release', 'allocate 1022 1022', 'allocate 1023 1023']);
	assert.equal(frame.failure.function, 'reserve');
	assert.match(frame.failure.message, /limit exceeded \(1024\)/);
	return frame.failure;
}

test('typed allocations after unwinding fail at the same allocation and PC across executors', { timeout: 300000 }, async t => {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		return t.skip('LLVM unavailable');
	}
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'quota-parity-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm');
	const output = join(dir, process.platform === 'win32' ? 'app.exe' : 'app.native');
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'quota.ts', packageVersion: 40 });
	await writeFile(input, binary);
	const app = await buildAot({ input, output, clang, fixedShape: true },
		{ quiet: true, build: process.env.UVM_TEST_AOT_NO_BUILD !== '1' });
	const expected = check(app.runtime, [input]);
	const location = sourceLocation(sourceMap, 'reserve', expected.pc);
	assert.match(source.split('\n')[location.line - 1], /const pair: Pair/);
	assert.deepEqual(check(output, []), expected);
	await buildAot({ input, output, clang }, { quiet: true, build: false });
	assert.deepEqual(check(output, ['--budget', '1000000']), expected);
});
