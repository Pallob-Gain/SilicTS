// SilicTS variable-input benchmark controls. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { root, runtime } from './thread-fixtures.mjs';

test('changing-input controls exercise every depth, message, deadline and iterator size', t => {
	const directory = mkdtempSync(join(tmpdir(), 'silicts-vary-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const binary = join(directory, 'vary.uvm');
	const fileName = join(root, 'examples', 'benchmark', 'vary.ts');
	const source = readFileSync(fileName, 'utf8');
	const bounded = source.replace('setTimeout(runRound, 60);', 'if (round < 4) setTimeout(runRound, 1);');
	assert.notEqual(bounded, source);
	writeFileSync(binary, compileSource(bounded, { fileName, target: 'ES3C28P' }));
	const result = spawnSync(runtime, [binary], {
		input: '', encoding: 'latin1', windowsHide: true, timeout: 30000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const frames = decodeOutput(result.stdout);
	for (const frame of frames) assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
	const logs = frames.flatMap(frame => frame.logs);
	// Check the work independently. Only the physical board measures latency.
	let line = 0;
	for (let round = 1; round <= 4; round++) {
		const expected = {
			'array-push-pop-vary': [0, 3, 17, 64][round - 1],
			'string-equals-vary': [256, 128, 384, 256][round - 1],
			'clock-read-vary': [2000, 4000, 8000, 16000][round - 1],
			'map-for-of-vary': 0,
			'generator-for-of-vary': 0,
		};
		for (let i = 0; i < 1024; i++) expected['array-push-pop-vary'] += (i * 7) ^ round;
		for (let i = 0; i < 512; i++) {
			expected['map-for-of-vary'] += 2 * (i % [8, 64, 256, 8][round - 1]) + round;
			expected['generator-for-of-vary'] += i % [4, 16, 256, 4][round - 1];
		}
		for (const [name, checksum] of Object.entries(expected)) {
			const prefix = round + ' ' + name + ' ';
			const sample = logs[line++];
			assert.ok(sample?.startsWith('BENCH ' + prefix), sample);
			const time = Number(sample.split(' ')[3]);
			assert.ok(Number.isFinite(time) && time >= 0, sample);
			assert.equal(logs[line++], 'CHECK ' + prefix + checksum);
		}
	}
	assert.equal(logs.length, line);
});
