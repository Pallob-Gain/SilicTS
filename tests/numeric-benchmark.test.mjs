// SilicTS N1 explicit-width controls. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { compileFile } from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { runtime } from './thread-fixtures.mjs';

// Round 1 of the same-width C++20 reference, with contraction disabled.
// Only check results and output units. Wall-clock timing is a board gate.
const checksums = {
	'num-u32-lcg': [419401765, 1707069494],
	'num-i32-mix': [-10087, -10160],
	'num-i32-div': [-45334695, -45337106],
	'num-i64-delta': [4095965, 4087758],
	'num-f32-axpy': [155115.359375, 181228.015625],
	'num-f32-const': [122035.203125, 128998.3984375],
	'num-cmp-mixed': [3590, 3584],
	'num-narrow-u8': [73, 133],
	'num-cast-proven': [411648, 481280],
	'num-cast-checked': [411648, 481280],
	'num-f32-to-int-exact': [8538112, 8607744],
	'num-f32-coord': [8486912, 8556544],
	'num-buffer-sum': [130523, 130506],
};

test('N1 numeric controls match the C++ results for both round-one seeds', t => {
	const directory = mkdtempSync(join(tmpdir(), 'silicts-numeric-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const binary = join(directory, 'numeric.uvm');
	writeFileSync(binary, compileFile(resolve('examples/benchmark/src/numeric.ts'), { target: 'ES3C28P' }));
	const result = spawnSync(runtime, [binary], {
		input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 30000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const [frame] = decodeOutput(result.stdout);
	assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
	let line = 0;
	for (const [index, suffix] of ['', '-vary'].entries()) {
		for (const [name, expected] of Object.entries(checksums)) {
			const prefix = '1 ' + name + suffix + ' ';
			const sample = frame.logs[line++];
			assert.ok(sample.startsWith('BENCH ' + prefix), sample);
			const time = Number(sample.split(' ')[3]);
			assert.ok(Number.isFinite(time) && time >= 0, sample);
			assert.equal(frame.logs[line++], 'CHECK ' + prefix + expected[index]);
		}
	}
	assert.equal(frame.logs.length, line);
});
