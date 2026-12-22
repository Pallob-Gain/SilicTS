// SilicTS JSON message controls. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileFile } from '../compiler/index.mjs';
import { findClang } from '../tools/aot.mjs';
import { analyzeControl, controlJob } from '../tools/board-kit-controls.mjs';
import { roadmapCoverage } from '../tools/board-kit-roadmap.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { root, runtime } from './thread-fixtures.mjs';

test('changing JSON messages match JavaScript in SilicTS and in the C reference', t => {
	const directory = mkdtempSync(join(tmpdir(), 'silicts-json-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const binary = join(directory, 'json.uvm');
	writeFileSync(binary, compileFile(join(root, 'examples/benchmark/json.ts'), { target: 'ES3C28P' }));
	const run = (file, args) => {
		const result = spawnSync(file, args, { input: '', encoding: 'latin1', windowsHide: true, timeout: 60000 });
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		return result.stdout;
	};
	const frames = decodeOutput(run(runtime, [binary]));
	for (const frame of frames) assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
	const capture = frames.flatMap(frame => frame.logs).map(line => 'console.log: ' + line).join('\r\n');
	const report = analyzeControl(capture, 'json');
	assert.deepEqual(Object.keys(report.cases), controlJob('json').capture.cases);
	assert.throws(() => analyzeControl(capture.replace(/CHECK 9 json-encode-literal /, '$&1'), 'json'), /Inconsistent/);
	assert.throws(() => analyzeControl(capture.replace('ROUNDEND 27', ''), 'json'), /Inconsistent/);

	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		return t.diagnostic('LLVM is unavailable');
	}
	const app = join(directory, process.platform === 'win32' ? 'json.exe' : 'json');
	run(clang, ['-std=c11', '-O2', join(root, 'examples/benchmark/floors/json.c'), '-o', app]);
	analyzeControl(run(app, []), 'json');
});

test('typed stringify is held to 1.5 times the C reference', () => {
	const stage = cycles => roadmapCoverage([], { json: { cases: { 'json-encode-32B': { cycles } } } }).byStage
		.find(({ stage }) => stage === 'NG9');
	assert.deepEqual([stage(2298).met, stage(2298).measured, stage(2298).total], [1, 1, 10]);
	assert.equal(stage(2299).met, 0);
	assert.equal(roadmapCoverage([]).byStage.find(({ stage }) => stage === 'NG9').measured, 0);
});
