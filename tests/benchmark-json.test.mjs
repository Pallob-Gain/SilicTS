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
import { renderReport } from '../tools/board-kit-analysis.mjs';
import { roadmapCoverage } from '../tools/board-kit-roadmap.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { root, runtime } from './thread-fixtures.mjs';

test('changing JSON messages match JavaScript in SilicTS and in the C reference', t => {
	const directory = mkdtempSync(join(tmpdir(), 'silicts-json-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const binary = join(directory, 'json.uvm');
	writeFileSync(binary, compileFile(join(root, 'examples/benchmark/src/json.ts'), { target: 'ES3C28P' }));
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

test('a simulated C reference never decides whether a stringify limit was met', () => {
	const none = roadmapCoverage([]);
	assert.deepEqual(none.simulated, []);
	// Readings on both sides of 1.5 times the simulated cycles.
	for (const cycles of [1532, 2298, 2299, 5496]) {
		const roadmap = roadmapCoverage([], { json: { cases: { 'json-encode-32B': { cycles } } } });
		assert.deepEqual(roadmap.byStage, none.byStage);
		assert.deepEqual(roadmap.simulated, [{ case: 'json:json-encode-32B', reference: 1532, actual: cycles, ratio: cycles / 1532 }]);
		const text = renderReport({ board: 'COM46', passed: true, suites: [], gates: [], flags: [], drift: [], diagnostics: {}, controls: {}, roadmap });
		assert.match(text, /### Simulated C references[\s\S]*excluded from all limit counts[\s\S]*json:json-encode-32B/);
	}
	// A C image from the same session replaces the simulation and decides the goal.
	for (const [cycles, met] of [[1500, true], [1501, false]]) {
		const roadmap = roadmapCoverage([], { json: { cases: { 'json-encode-32B': { cycles } } } }, { json: { c: { 'json-encode-32B': 1000 } } });
		assert.deepEqual(roadmap.simulated, []);
		assert.deepEqual(roadmap.referenced, [{ case: 'json:json-encode-32B', ratio: cycles / 1000, goal: 1.5, met }]);
		assert.deepEqual(roadmap.byStage, none.byStage);
	}
	for (const cycles of [null, 0, NaN])
		assert.deepEqual(roadmapCoverage([], { json: { cases: { 'json-encode-32B': { cycles } } } }).simulated, []);
});
