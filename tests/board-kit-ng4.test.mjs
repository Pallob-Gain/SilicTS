// SilicTS NG4 board probe tests. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { plan } from '../tools/board-kit.mjs';
import { analyzeNg4, ng4Job } from '../tools/board-kit-ng4.mjs';
import { encodeFrame, FRAME, FrameReader } from '../tools/protocol.mjs';
import { root, runtime } from './thread-fixtures.mjs';

test('NG4 is a separate opt-in candidate image without profiling', () => {
	const config = JSON.parse(readFileSync(join(root, 'tools/board-kit.example.json')));
	const job = ng4Job();
	assert.ok(!plan(config).images.has(job.name));
	config.controls = ['ng4'];
	const { images, probes } = plan(config);
	const image = images.get(job.name);
	assert.equal(image.commit, config.commits.candidate);
	assert.equal(image.testMode, true);
	assert.equal(image.profile, false);
	assert.deepEqual(probes.filter(p => p.ng4), [job]);
	assert.throws(() => plan({ ...config, controls: ['ng4', 'ng4'] }), /Repeated/);
	assert.throws(() => plan({ ...config, suites: [{ ...config.suites[0], source: image.source }] }), /standalone/);
});

test('NG4 validates suspended, remounted and complete snapshots with real ready and timer work', t => {
	const dir = mkdtempSync(join(tmpdir(), 'silicts-ng4-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fileName = join(root, 'examples/benchmark/src/ng4-soak.ts');
	const file = join(dir, 'probe.uvm');
	// Run the real inner loop once. Shorten only the handshake and time limit.
	const source = readFileSync(fileName, 'utf8').replaceAll(', 3000)', ', 10)').replace('601000000', '1');
	writeFileSync(file, compileSource(source, { fileName, target: 'ES3C28P' }));
	const result = spawnSync(runtime, [file], { timeout: 15000, windowsHide: true, input: '' });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr.toString());
	const frames = new Map(), logs = [];
	const reader = new FrameReader({ onFrame(frame, type, payload) {
		assert.equal(type, FRAME.SNAPSHOT);
		assert.ok(!frame.faulted && !frame.disposed, JSON.stringify(frame.failure));
		frames.set(frame.states[0].value, encodeFrame(type, payload));
		logs.push(...frame.logs);
	} });
	reader.push(result.stdout);
	assert.deepEqual(logs.slice(0, 3), ['NG4 mounted', 'NG4 pending', 'NG4 active']);
	assert.match(logs[3], /^NG4 finished 1 \d+$/);

	const marker = text => Buffer.from('console.log: NG4 ' + text + '\r\n');
	const steps = Array.from({ length: 120 }, (_, i) => 'progress ' + (i + 1) + ' ' + (i + 1) * 5000000);
	const before = frames.get(1), after = frames.get(0), end = frames.get(2);
	const parts = ['mounted', 'pending', before, 'mounted', after, 'pending', 'active', ...steps, 'finished 121 601000000', end];
	const run = script => analyzeNg4(Buffer.concat(script.map(p => Buffer.isBuffer(p) ? p : marker(p))));
	const report = run(parts);
	assert.deepEqual(report, { elapsedUs: 601000000, batches: 121, progress: 120 });
	assert.deepEqual(run(parts.slice(1)), report);
	for (const [i, replacement] of [[2, after], [4, before], [8, steps[0]], [8, 'mounted'],
		[9, 'progress 5 23000000'], [parts.length - 2, 'finished 121 600000000'], [parts.length - 1, before]]) {
		const bad = [...parts];
		bad[i] = replacement;
		assert.throws(() => run(bad), /Invalid NG4/);
	}
	assert.throws(() => run(parts.slice(0, -1)), /Invalid NG4/);
});
