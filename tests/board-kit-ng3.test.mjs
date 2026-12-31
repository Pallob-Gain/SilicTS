// SilicTS host checks for the NG3 board probes. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compileFile } from '../compiler/index.mjs';
import { plan } from '../tools/board-kit.mjs';
import { imageEnvironment, root } from '../tools/board-kit-images.mjs';
import { analyzeNg3, ng3Jobs } from '../tools/board-kit-ng3.mjs';
import { encodeFrame, FRAME, FrameReader } from '../tools/protocol.mjs';
import { execute, runtime } from './thread-fixtures.mjs';

test('NG3 uses only candidate test-mode images with isolated PSRAM placement', () => {
	const config = JSON.parse(readFileSync(join(root, 'tools/board-kit.example.json')));
	config.controls = ['ng3'];
	const { images } = plan(config);
	for (const job of ng3Jobs()) {
		const spec = images.get(job.name);
		assert.equal(spec.testMode, true);
		assert.equal(spec.profile, false);
		assert.equal(spec.commit, config.commits.candidate);
		for (const firmware of [false, true]) {
			const env = imageEnvironment(spec, firmware, { uvm_test_control_psram: '1' });
			assert.deepEqual(env, firmware && job.ng3 === 'psram' ? { UVM_TEST_CONTROL_PSRAM: '1' } : {});
		}
	}
	assert.throws(() => plan({ ...config, controls: ['ng3', 'ng3'] }), /Repeated/);
	assert.throws(() => plan({ ...config, suites: [{ ...config.suites[0], source: 'examples/benchmark/src/ng3-internal.ts' }] }), /standalone/);
});

test('counted rounds use separate profiling images and leave paired timing untouched', () => {
	const config = JSON.parse(readFileSync(join(root, 'tools/board-kit.example.json')));
	const { images, batches } = plan({ ...config, controls: ['counts'] });
	for (const entry of ['main', 'extended', 'async']) {
		const image = images.get('counted-' + entry);
		assert.equal(image.source, images.get(entry + '-candidate').source);
		assert.ok(image.profile && image.testMode && image.accounting);
		assert.equal(image.commit, config.commits.candidate);
		assert.ok(!batches.some(batch => batch.images.includes(image.name)));
	}
});

const ready = 'console.log: NG3 ready 16384\n';
function reports(job) {
	const external = job.ng3 === 'psram';
	let lines = ready;
	for (const { mode, seed, traffic } of job.capture.trials) {
		let x = seed;
		const next = () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x >>> 0; };
		const delay = next() % 20001;
		next();
		const gap = mode === 'race' ? next() % 101 : 0;
		const word = mode === 'cancel' ? 1 : mode === 'expire' ? 2 : 3;
		const fault = word === 1 ? 'application execution cancelled' : 'application watchdog timeout';
		lines += 'console.error: RuntimeError: ' + fault + ' (serial in spin, pc 9)\n';
		lines += 'console.info: test-control seed=' + seed + ' external=' + external + ' delay_us=' + delay +
			' gap_cycles=' + gap + ' copies=' + (traffic ? 4 : 0) + ' timer_error=0 cancel_us=' + (word & 1 ? 50 : 0) +
			' expire_us=' + (word & 2 ? 50 : 0) + ' observed_us=53 observed_word=' + word + ' final_word=' + word +
			' fault=' + fault + '\n' + ready;
	}
	if (external) lines += 'console.error: RuntimeError: primitive integer division by zero (async in spin, pc 9)\n';
	return lines;
}

for (const job of ng3Jobs()) test(job.entry + ' matches real startup counts and rejects invalid control trials', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'silicts-ng3-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, 'probe.uvm');
	writeFileSync(file, compileFile(join(root, 'examples/benchmark/src/' + job.entry + '.ts'), { target: 'ES3C28P' }));
	const args = [file, '--budget', '100000000'];
	const result = spawnSync(runtime, args, { timeout: 12000, windowsHide: true, input: 'quit\n' });
	const psram = job.ng3 === 'psram';
	assert.equal(result.status, 0, result.error?.message ?? result.stderr?.toString());
	if (psram) {
		// Wait through an idle timer tick before arming the worker.
		let count = 0;
		const { snapshots } = await execute(runtime, args, {
			fault: true,
			onSnapshot(snapshot, child) {
				if (++count === 2) {
					assert.equal(snapshot.faulted, false);
					child.stdin.write('serial 1 0102\n');
				}
			},
		});
		const failure = snapshots.at(-1).failure;
		assert.equal(failure.message, 'primitive integer division by zero');
		assert.equal(failure.function, 'spin');
		assert.equal(failure.phase, 'async');
	}
	let initial;
	new FrameReader({ onFrame: (frame, type, payload) => {
		assert.equal(type, FRAME.SNAPSHOT);
		initial ??= encodeFrame(type, payload);
	} }).push(result.stdout);
	const run = text => analyzeNg3(Buffer.concat([initial, Buffer.from(text)]), job.ng3);
	const lines = reports(job);
	const report = run(lines);
	assert.equal(report.workerFailure, psram);
	assert.equal(report.latency.length, 8);
	assert.ok(report.latency.every(row => row.samples === 16 && row.max === 3));
	for (const bad of [lines.replace('timer_error=0', 'timer_error=1'), lines.replace('copies=4', 'copies=0'),
		lines.replace('observed_us=53', 'observed_us=49'), lines.replace('final_word=3', 'final_word=1'),
		lines.replace('external=' + psram, 'external=' + !psram), lines.replace('seed=1 ', 'seed=9 '),
		lines.replace('fault=application watchdog timeout', 'fault=application execution cancelled'),
		lines.replace(ready, ''), lines.slice(0, -10), lines + 'console.error: invalid command\n']) {
		assert.throws(() => run(bad), /Invalid NG3/);
	}
});
