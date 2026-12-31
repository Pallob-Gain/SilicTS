// Offline board-kit ownership parity tests. Project license not selected.
import assert from 'node:assert/strict';
import { partitionTable } from './partition-table-fixtures.mjs';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compileFile } from '../compiler/index.mjs';
import { analyze, ownershipParity, plan } from '../tools/board-kit.mjs';
import { deviceDigest, trialReceipt } from '../tools/ownership-audit.mjs';
import { checkImage, imageEnvironment, imageRecord, ownershipSource, root, sha256, validateManifest } from '../tools/board-kit-images.mjs';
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
	const production = { policy: 'checked-receiver-loans-v4', proof: trial.proof,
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
		capture.replace('CHECK 1 ownership-grouped ', 'CHECK 1 ownership-grouped 0'),
		capture.replace('BENCH 27 ownership-grouped 2', 'BENCH 27 ownership-grouped 0'),
		capture.replace('ROUNDEND 27', ''), capture + 'console.error: failed']) {
		assert.throws(() => analyzeControl(bad, 'ownership'), /Inconsistent/);
	}
});

// The files exercise the same flash-segment, frozen-image and trial receipt
// readers as promotion. No executable or device is needed for these bytes.
async function frozenImage(device, spec, folder) {
	mkdirSync(device, { recursive: true });
	mkdirSync(join(folder, 'release'), { recursive: true });
	writeFileSync(join(folder, 'release', process.platform === 'win32' ? 'uvm-aot.exe' : 'uvm-aot'), 'test emitter');
	writeFileSync(join(folder, 'probe.uvm'), 'package');
	const receipt = trialReceipt(trial.proof, folder);
	writeFileSync(join(folder, 'checked.json'), JSON.stringify(receipt));
	const flashFiles = [{ file: 'boot.bin', offset: '0x0' }, { file: 'partitions.bin', offset: '0x8000' },
		{ file: 'firmware.bin', offset: '0x10000' }];
	const merged = Buffer.alloc(0x10000 + spec.name.length);
	for (const { file, offset } of flashFiles) {
		const bytes = file === 'partitions.bin' ? partitionTable('reference-3m') : Buffer.from(file === 'firmware.bin' ? spec.name : file);
		writeFileSync(join(device, file), bytes);
		bytes.copy(merged, Number(offset));
	}
	writeFileSync(join(device, 'firmware-merged.bin'), merged);
	writeFileSync(join(device, 'application.uvm'), 'package');
	writeFileSync(join(device, 'application.uvm.map.json'), JSON.stringify({
		packageSha256: receipt.packageSha256, files: [{ path: spec.source }],
	}));
	writeFileSync(join(device, 'firmware.json'), JSON.stringify({
		format: 'uvm-firmware-v1', target: spec.target, mode: 'aot', nativeDispatch: 'fast-only',
		console: { transport: 'usb' }, profiling: false, testMode: false, buildOptions: {
			cpuFrequencyMHz: 240, performance: { profile: 'speed', instructionCacheKiB: 32 } },
		packageSha256: receipt.packageSha256, ownershipAudit: receipt, hardware: spec.target, flashSizeMiB: 16, storage: [], flashLayout: 'reference-3m', flashFiles,
	}));
	const image = await imageRecord(device, spec);
	writeFileSync(join(device, 'image.json'), JSON.stringify(image));
	return image;
}

test('the source map must match the exact entry selected from the pinned commit', async t => {
	const folder = mkdtempSync(join(tmpdir(), 'silicts-ownership-'));
	t.after(() => rmSync(folder, { recursive: true, force: true }));
	const device = join(folder, 'device');
	const spec = plan(config()).images.get(controlJob('ownership').name);
	const flat = spec.source.replace('/src/', '/');
	await frozenImage(device, spec, folder);
	await assert.rejects(checkImage(device, spec, flat), /Wrong source/);
	await assert.rejects(imageRecord(device, spec, 'other.ts'), /Wrong board entry/);
	writeFileSync(join(device, 'application.uvm.map.json'), JSON.stringify({
		packageSha256: trial.packageSha256, files: [{ path: flat }],
	}));
	const earlier = await imageRecord(device, spec, flat);
	assert.equal(earlier.entry, flat);
	assert.deepEqual(earlier.spec, spec);
	writeFileSync(join(device, 'image.json'), JSON.stringify(earlier));
	assert.deepEqual(await checkImage(device, spec, flat), earlier);
	await assert.rejects(checkImage(device, spec, spec.source), /Wrong source/);
});

test('parity requires the live capture and an unmodified, successful, restored session', async t => {
	const waves = mkdtempSync(join(tmpdir(), 'silicts-ownership-'));
	t.after(() => rmSync(waves, { recursive: true, force: true }));
	const c = config(), dir = join(waves, c.freeze, 'live'), folder = join(waves, 'trial');
	mkdirSync(dir, { recursive: true });
	c.workloads = [{ name: 'widgets', source: 'examples/widgets/src/main.ts', durationSec: 3, profileIntervalMs: 1000 }];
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
	const device = join(waves, c.freeze, job.name, 'device');
	record(job.id, job.name, bytes);
	const image = seal.images[job.name] = await frozenImage(device, images.get(job.name), folder);
	save('session', seal);
	assert.throws(() => ownershipParity(c, dir, image, bytes), /Unconfirmed/);
	seal.restored = true;
	save('session', seal);
	assert.deepEqual(analyze(c, dir).workloadMemory.widgets.candidate,
		{ samples: 2, minInternalFree: 61, minStackFree: 31, minSampledPsramFree: 640, finalInternalFree: 88,
			minSampledLargestBlock: 48, minTouchStackFree: null });
	writeFileSync(join(dir, 'widgets-1.bin'), 'tampered');
	assert.throws(() => ownershipParity(c, dir, image, bytes), /Capture changed/);
	writeFileSync(join(dir, 'widgets-1.bin'), snapshots);
	const evidence = ownershipParity(c, dir, image, bytes);
	assert.deepEqual(evidence, { proof: trial.proof, emitterSha256: trial.emitterSha256,
		packageSha256: image.package, binarySha256: image.binary, freeze: c.freeze, session: 'live',
		sessionSha256: sha256(JSON.stringify(seal)), capture: bytes.toString('utf8'), captureSha256: sha256(bytes), restored: true });
	const publish = value => writeFileSync(join(folder, 'parity.json'), JSON.stringify(value));
	const digest = () => deviceDigest(folder, trial.proof, waves);
	publish(evidence);
	assert.equal(await digest(), sha256(JSON.stringify(evidence)));
	for (const mutation of [{ sessionSha256: sha256('another') }, { binarySha256: sha256('another') },
		{ captureSha256: sha256('another') }, { capture: evidence.capture + '\n' }]) {
		publish({ ...evidence, ...mutation });
		await assert.rejects(digest(), /mismatched ownership/);
	}
	publish(evidence);
	save('session', { ...seal, config: sha256('another') });
	await assert.rejects(digest(), /mismatched ownership/);
	save('session', seal);
	const firmware = join(device, 'firmware.bin');
	writeFileSync(firmware, 'changed');
	await assert.rejects(digest(), /differs from the verified merged image/);
	writeFileSync(firmware, job.name);
	assert.equal(await digest(), sha256(JSON.stringify(evidence)));
	assert.throws(() => ownershipParity(c, dir, { ...image, ownershipAudit: { ...image.ownershipAudit,
		proof: sha256('stale') } }, bytes), /sealed image/);
	assert.throws(() => ownershipParity(c, dir, image, Buffer.from('changed')), /live capture/);
	assert.throws(() => ownershipParity(c, dir, { ...image, binary: 'other' }, bytes), /live capture/);
	const gate = { ...c, gates: [{ case: 'sample', cycles: 1 }] };
	save('session', { ...seal, config: sha256(JSON.stringify(gate)) });
	assert.throws(() => ownershipParity(gate, dir, image, bytes), /successful ownership/);
	save('session', seal);
	writeFileSync(join(dir, job.id + '.bin'), 'tampered');
	assert.throws(() => ownershipParity(c, dir, image, bytes), /Capture changed/);
	await assert.rejects(digest(), /Capture changed/);
});
