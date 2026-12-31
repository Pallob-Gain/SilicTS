// SilicTS stand-alone board control checks. Project license not selected.
// Compiles each control and compares the interpreter with the independent
// results of the board kit. Desktop times are never used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { compileFile } from '../compiler/index.mjs';
import { analyzeControl, analyzePairCapture, captureEnd, controlJob } from '../tools/board-kit-controls.mjs';
import { validateSource } from '../tools/board-kit-images.mjs';
import { FrameReader } from '../tools/protocol.mjs';
import { runtime } from './thread-fixtures.mjs';

const directory = mkdtempSync(join(tmpdir(), 'silicts-controls-'));
test.after(() => rmSync(directory, { recursive: true, force: true }));

function run(name) {
	const source = 'examples/benchmark/src/' + name + '.ts', file = join(directory, name + '.uvm');
	validateSource(source);
	writeFileSync(file, compileFile(resolve(source), { target: 'ES3C28P' }));
	// The limit only stops a hang. The unoptimized interpreter needs half a minute.
	const result = spawnSync(runtime, [file], { input: '', windowsHide: true, timeout: 240000, maxBuffer: 64 << 20 });
	assert.ifError(result.error);
	const logs = [];
	new FrameReader({ onFrame(frame) {
		assert.ok(!frame.faulted, JSON.stringify(frame.failure));
		logs.push(...frame.logs);
	} }).push(result.stdout);
	assert.equal(result.status, 0, result.stderr.toString());
	return logs.join('\r\n') + '\r\n';
}

for (const name of ['json-rows', 'records', 'typed-memory', 'json-stringify', 'functions', 'calls', 'async-parity'])
	test(name + ' prints 27 rounds with the results that the kit computes itself', () => {
		const capture = run(name), { cases } = controlJob(name).capture;
		assert.deepEqual(Object.keys(analyzeControl(capture, name).cases), cases);
		// A changed, missing or repeated result refuses the whole capture.
		const last = cases.at(-1), row = new RegExp('CHECK 26 ' + last + ' (\\d+)');
		const value = Number(row.exec(capture)[1]);
		const suite = { source: 'examples/benchmark/src/' + name + '.ts', name: 'paired', final: 'BENCH 27 ' + last };
		assert.equal(captureEnd(suite), 'ROUNDEND 27');
		assert.equal(captureEnd({ ...suite, source: 'examples/benchmark/src/main.ts' }), suite.final);
		assert.deepEqual(Object.keys(analyzePairCapture(capture, suite).cases), cases);
		assert.throws(() => analyzePairCapture(capture.split('CHECK 27 ' + last)[0], suite), /Inconsistent/);
		assert.throws(() => analyzePairCapture(capture.replace(row, 'CHECK 26 ' + last + ' ' + (value + 1)), suite), /Inconsistent/);
		for (const bad of [capture.replace(row, 'CHECK 26 ' + last + ' ' + (value + 1)), capture.replace(row, ''),
			capture.replace('ROUNDEND 27', ''), capture.replace('BENCH 3 ' + last, 'BENCH 4 ' + last), capture + capture])
			assert.throws(() => analyzeControl(bad, name), /Inconsistent/);
	});
