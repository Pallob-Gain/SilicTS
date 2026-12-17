// Offline board-kit ownership parity tests. Project license not selected.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compileFile } from '../compiler/index.mjs';
import { analyze, ownershipParity, plan } from '../tools/board-kit.mjs';
import { imageEnvironment, ownershipSource, root, sha256, validateManifest } from '../tools/board-kit-images.mjs';
import { analyzeControl, controlJob } from '../tools/board-kit-controls.mjs';

const trial = { trial: true, proof: sha256('test proof'), emitterSha256: sha256('test emitter'),
	packageSha256: sha256('package') };
function config() {
	const c = JSON.parse(readFileSync(join(root, 'tools/board-kit.example.json')));
	return { ...c, diagnostics: [], workloads: [], controls: ['ownership'], suites: [c.suites[1]], gates: [] };
}

test('ownership trial isolates the compiler, control images, Display restore and verifier', () => {
	const c = config(), { images, probes: [job] } = plan(c);
	const spec = images.get(job.name);
	assert.deepEqual(job, controlJob('ownership'));
	assert.equal(spec.source, ownershipSource);
	assert.equal(spec.commit, c.commits.candidate);
	const env = { Path: 'tools', SILICTS_D7: '1', silicts_d7: 'trial' };
	for (const item of images.values()) {
		assert.deepEqual(imageEnvironment(item, false, env), { Path: 'tools' });
		assert.deepEqual(imageEnvironment(item, true, env), item === spec ?
			{ Path: 'tools', SILICTS_D7: 'trial' } : { Path: 'tools' });
	}
	assert.equal(env.SILICTS_D7, '1');
	const m = { format: 'uvm-firmware-v1', target: spec.target, mode: 'aot', nativeDispatch: 'fast-only',
		console: { transport: 'usb' }, profiling: false, testMode: false, buildOptions: {
			cpuFrequencyMHz: 240, performance: { profile: 'speed' } },
		packageSha256: sha256('package'), ownershipAudit: trial };
	validateManifest(m, spec);
	for (const ownershipAudit of [undefined, { ...trial, trial: false }, { ...trial, proof: '' },
		{ ...trial, emitterSha256: 'bad' }, { ...trial, packageSha256: sha256('other package') }]) {
		assert.throws(() => validateManifest({ ...m, ownershipAudit }, spec), /ownership trial/);
	}
	const production = { policy: 'checked-receiver-loans-v2', proof: trial.proof,
		emitterSha256: trial.emitterSha256, deviceSha256: sha256('device') };
	for (const image of images.values()) {
		if (image === spec) continue;
		const regular = { ...m, testMode: !!image.testMode, ownershipAudit: undefined };
		validateManifest(regular, image);
		for (const ownershipAudit of [trial, production, null]) {
			assert.throws(() => validateManifest({ ...regular, ownershipAudit }, image), /Unexpected ownership/);
		}
	}
	assert.throws(() => plan({ ...c, board: { port: 'COM8', profile: 'uvm-esp32s3-reference' } }), /ES3C28P/);
	assert.throws(() => plan({ ...c, suites: [{ ...c.suites[0], source: ownershipSource }] }), /standalone/);
});

// Execute only the TS arithmetic with a synthetic microsecond clock. No
// simulator process or COM port participates in the evidence harness.
function fixture() {
	const source = readFileSync(join(root, ownershipSource), 'utf8');
	const { outputText } = ts.transpileModule(source, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
	});
	const lines = [];
	let clock = 0;
	runInNewContext(outputText, {
		exports: {}, require(id) {
			assert.equal(id, '@silicts/system');
			return { timer: { getMicroseconds: () => clock += 256 } };
		},
		console: { log: text => lines.push('console.log: ' + text) }, setTimeout: callback => callback(), f64: Number,
	}, { timeout: 2000 });
	return Buffer.from(lines.join('\r\n') + '\r\n');
}

test('the compiled ownership control has complete results for all 27 rounds and both conditional paths', () => {
	const probe = compileFile(join(root, ownershipSource), { target: 'ES3C28P' });
	assert.ok(probe.length > 0 && probe.length * 2 < 32700, 'trial package fits the build environment');
	const capture = fixture().toString('utf8');
	const report = analyzeControl(capture, 'ownership');
	assert.deepEqual(report.rounds, [2, 26]);
	assert.deepEqual(Object.keys(report.cases), controlJob('ownership').capture.cases);
	for (const bad of [capture.replace('CHECK 1 ownership-mixed -', 'CHECK 1 ownership-mixed '),
		capture.replace('BENCH 2 ownership-repeat 2', 'BENCH 2 ownership-repeat 0'),
		capture.replace('CHECK 27 ownership-conditional ', 'CHECK 27 ownership-conditional 0'),
		capture.replace('ROUNDEND 27', ''), capture + 'console.error: failed']) {
		assert.throws(() => analyzeControl(bad, 'ownership'), /Inconsistent/);
	}
});

test('parity requires the live capture and an unmodified, successful, restored session', t => {
	const dir = mkdtempSync(join(tmpdir(), 'silicts-ownership-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const c = config();
	c.workloads = [{ name: 'widgets', source: 'examples/widgets/main.ts', durationSec: 3, profileIntervalMs: 1000 }];
	const { batches: [batch], images, probes: [job], workloads: [work] } = plan(c);
	const seal = { config: sha256(JSON.stringify(c)), images: {}, restored: false,
		drift: { historical: { passed: true }, repeat: { passed: true } } };
	const save = (id, value) => writeFileSync(join(dir, id + '.json'), JSON.stringify(value));
	function record(id, name, bytes) {
		const spec = images.get(name), file = id + '.bin', binary = sha256(name);
		writeFileSync(join(dir, file), bytes);
		save(id, { name, commit: spec.commit, file, binary, sha256: sha256(bytes) });
		return seal.images[name] = { binary, spec };
	}
	for (const [i, name] of batch.images.entries()) {
		record(batch.name + '-' + i, name, Buffer.from(Array.from({ length: 27 }, (_, r) =>
			'BENCH ' + (r + 1) + ' sample ' + (i === 0 || i === 3 ? 2 : 1) + '\nBENCH ' + (r + 1) + ' round-ms 3\n').join('')));
	}
	const bytes = fixture();
	const snapshots = Buffer.from('console.info: Physical memory bytes: internal_free=80 largest=50 minimum=69 psram_free=640 main_stack_min_free=36\r\n' +
		'console.info: Physical memory bytes: internal_free=88 largest=48 minimum=61 psram_free=688 main_stack_min_free=31\r\n');
	for (const [i, name] of work.images.entries()) record(work.name + '-' + i, name, snapshots);
	const image = Object.assign(record(job.id, job.name, bytes), { package: sha256('package'), ownershipAudit: trial });
	save('session', seal);
	assert.throws(() => ownershipParity(c, dir, image, bytes), /Unconfirmed/);
	seal.restored = true;
	save('session', seal);
	assert.deepEqual(analyze(c, dir).workloadMemory.widgets.candidate,
		{ samples: 2, minInternalFree: 61, minStackFree: 31, minSampledPsramFree: 640, finalInternalFree: 88 });
	writeFileSync(join(dir, 'widgets-1.bin'), 'tampered');
	assert.throws(() => ownershipParity(c, dir, image, bytes), /Capture changed/);
	writeFileSync(join(dir, 'widgets-1.bin'), snapshots);
	assert.deepEqual(ownershipParity(c, dir, image, bytes), { proof: trial.proof, emitterSha256: trial.emitterSha256,
		packageSha256: image.package, capture: bytes.toString('utf8'), restored: true });
	assert.throws(() => ownershipParity(c, dir, image, Buffer.from('changed')), /live capture/);
	assert.throws(() => ownershipParity(c, dir, { ...image, binary: 'other' }, bytes), /live capture/);
	const gate = { ...c, gates: [{ case: 'sample', cycles: 1 }] };
	save('session', { ...seal, config: sha256(JSON.stringify(gate)) });
	assert.throws(() => ownershipParity(gate, dir, image, bytes), /successful ownership/);
	save('session', seal);
	writeFileSync(join(dir, job.id + '.bin'), 'tampered');
	assert.throws(() => ownershipParity(c, dir, image, bytes), /Capture changed/);
});
