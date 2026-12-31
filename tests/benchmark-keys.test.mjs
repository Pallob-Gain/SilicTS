// SilicTS changing Map and Set keys. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileFile } from '../compiler/index.mjs';
import { analyzeControl, controlJob } from '../tools/board-kit-controls.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { root, runtime } from './thread-fixtures.mjs';

test('sparse and string keys keep their totals in every round of the key control', t => {
	const directory = mkdtempSync(join(tmpdir(), 'silicts-keys-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const binary = join(directory, 'keys.uvm');
	writeFileSync(binary, compileFile(join(root, 'examples/benchmark/src/keys.ts'), { target: 'ES3C28P' }));
	const result = spawnSync(runtime, [binary], {
		input: '', encoding: 'latin1', windowsHide: true, timeout: 120000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const frames = decodeOutput(result.stdout);
	for (const frame of frames) assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
	const capture = frames.flatMap(frame => frame.logs).map(line => 'console.log: ' + line).join('\r\n');
	const report = analyzeControl(capture, 'keys');
	assert.deepEqual(report.rounds, [2, 26]);
	assert.equal(controlJob('keys').capture.cases.length, 34);
	assert.throws(() => analyzeControl(capture.replace('CHECK 26 ', 'CHECK 27 '), 'keys'), /Inconsistent/);
	assert.throws(() => analyzeControl(capture.replace('ROUNDEND 27', ''), 'keys'), /Inconsistent/);
});
