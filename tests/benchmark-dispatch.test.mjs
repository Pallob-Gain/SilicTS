// SilicTS changing message dispatch. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileFile } from '../compiler/index.mjs';
import { analyzeControl } from '../tools/board-kit-controls.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { root, runtime } from './thread-fixtures.mjs';

test('typed JSON keeps the same dispatch result across if and switch with rotated records', t => {
	const directory = mkdtempSync(join(tmpdir(), 'silicts-dispatch-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const binary = join(directory, 'dispatch.uvm');
	writeFileSync(binary, compileFile(join(root, 'examples/benchmark/src/dispatch.ts'), { target: 'ES3C28P' }));
	const result = spawnSync(runtime, [binary], {
		input: '', encoding: 'latin1', windowsHide: true, timeout: 30000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const frames = decodeOutput(result.stdout);
	for (const frame of frames) assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
	const logs = frames.flatMap(frame => frame.logs);
	const capture = logs.map(line => 'console.log: ' + line).join('\r\n');
	const report = analyzeControl(capture, 'dispatch');
	assert.deepEqual(report.rounds, [2, 26]);
	assert.throws(() => analyzeControl(capture.replace('CHECK 26 ', 'CHECK 27 '), 'dispatch'), /Inconsistent/);
	assert.throws(() => analyzeControl(capture.replace('ROUNDEND 27', ''), 'dispatch'), /Inconsistent/);
	const order = [1, 2, 3, 4, 5, 6, 7, 8, 3, 1, 8, 4, 7, 2, 6, 5];
	const sum = order.reduce((total, code, index) => total + code * (index + 1), 0) * 48;
	let line = 0;
	for (let round = 1; round <= 27; round++) {
		for (const mode of ['if', 'switch']) {
			const prefix = round + ' message-dispatch-' + mode + ' ';
			const sample = logs[line++];
			assert.ok(sample?.startsWith('BENCH ' + prefix), sample);
			const time = Number(sample.split(' ')[3]);
			assert.ok(Number.isFinite(time) && time >= 0, sample);
			assert.equal(logs[line++], 'CHECK ' + prefix + sum);
		}
		assert.equal(logs[line++], 'ROUNDEND ' + round);
	}
	assert.equal(line, logs.length);
});
