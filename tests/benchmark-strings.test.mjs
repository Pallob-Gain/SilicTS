// SilicTS NG5 string controls. Project license not selected.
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

function labelChecksum(round, format) {
	const first = (round * 37) % 1000;
	const labels = Array.from({ length: 768 }, (_, i) => 'v=' + format(first + i));
	const total = labels.reduce((sum, label) => sum + label.length, 0);
	return [...labels.at(-1)].reduce((sum, c) => sum + c.charCodeAt(0), total * 100);
}

test('NG5 changing string inputs retain distinct collision keys and match JavaScript labels', t => {
	const directory = mkdtempSync(join(tmpdir(), 'silicts-strings-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const binary = join(directory, 'strings.uvm');
	writeFileSync(binary, compileFile(join(root, 'examples/benchmark/src/strings.ts'), { target: 'ES3C28P' }));
	const result = spawnSync(runtime, [binary], {
		input: '', encoding: 'latin1', windowsHide: true, timeout: 30000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const frames = decodeOutput(result.stdout);
	for (const frame of frames) assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
	const logs = frames.flatMap(frame => frame.logs);
	const capture = logs.map(line => 'console.log: ' + line).join('\r\n');
	const report = analyzeControl(capture, 'strings');
	assert.deepEqual(report.rounds, [2, 26]);
	assert.throws(() => analyzeControl(capture.replace('CHECK 26 ', 'CHECK 27 '), 'strings'), /Inconsistent/);
	assert.throws(() => analyzeControl(capture.replace('ROUNDEND 27', ''), 'strings'), /Inconsistent/);
	let line = 0;
	for (let round = 1; round <= 27; round++) {
		const checks = {
			'string-equals-changing': 256,
			'string-equals-changing-equal': 768,
			'string-equals-changing-prefix': 0,
			'string-equals-changing-collision': 0,
			'string-builder': 'ab'.repeat(32).charCodeAt(round) * 24 + round * 2,
			'label-format-int': labelChecksum(round, i => i % 1000),
			'label-format-double': labelChecksum(round, i => i * 0.5),
		};
		for (const [name, check] of Object.entries(checks)) {
			const prefix = round + ' ' + name + ' ';
			const sample = logs[line++];
			assert.ok(sample?.startsWith('BENCH ' + prefix), sample);
			const time = Number(sample.split(' ')[3]);
			assert.ok(Number.isFinite(time) && time >= 0, sample);
			assert.equal(logs[line++], 'CHECK ' + prefix + check);
		}
		assert.equal(logs[line++], 'ROUNDEND ' + round);
	}
	assert.equal(logs.length, line);
});
