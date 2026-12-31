// SilicTS board-session isolation and provenance. Project license not selected.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyze, confirmDisplay, guardedSession, inspectPair, plan, stagePairs } from '../tools/board-kit.mjs';
import { allowed, existing, sha256, validateManifest, validateSource, writeJson } from '../tools/board-kit-images.mjs';

const config = () => JSON.parse(readFileSync(new URL('../tools/board-kit.example.json', import.meta.url)));
const sample = { format: 'uvm-firmware-v1', target: 'ES3C28P', mode: 'aot', console: { transport: 'usb' },
	buildOptions: { performance: { profile: 'speed' }, cpuFrequencyMHz: 240 }, profiling: false, testMode: false,
	packageSha256: '9'.repeat(64) };

test('plan separates production, placement and restore, pins hardware, rejects unsafe names', () => {
	const setup = config();
	setup.stages = [{ name: 'ng3', commit: 'first' }, { name: 'ng5', commit: 'second' }];
	const { batches, images, restore } = plan(setup);
	assert.deepEqual(stagePairs(setup, setup.suites[0]).map(pair => pair.images.slice(0, 2)),
		[['main-control', 'main-ng3'], ['main-ng3', 'main-ng5'], ['main-ng5', 'main-candidate']]);
	assert.deepEqual(batches[0].images, ['main-control', 'main-candidate', 'main-candidate', 'main-control']);
	assert.equal(images.get(restore).testMode, true);
	assert.equal(images.get('async-iram').placement, 'iram');
	assert.equal(images.get('profile-async-handoff').profile, true);
	assert.equal(images.get('control-only-dispatch').commit, setup.commits.candidate);
	assert.equal(images.get('control-only-strings').profile, false);
	assert.throws(() => plan({ ...setup, controls: ['constructor'] }), /Unknown stand-alone/);
	assert.equal(images.get('profile-async-handoff').commit, setup.commits.candidate);
	assert.equal(images.get('profile-main').source, images.get('main-candidate').source);
	assert.ok(!images.get('main-candidate').profile);
	assert.throws(() => plan({ ...setup, diagnostics: ['constructor'] }), /Unknown diagnostic/);
	assert.throws(() => plan({ ...setup, diagnostics: ['main', 'main'] }), /Repeated/);
	for (const text of ['VOICE_ASSISTANT', 'echo-bot', 'folder\\config.ts', 'x/voice-assistant/image.bin']) {
		assert.throws(() => allowed(text), /Forbidden/);
		assert.throws(() => validateManifest({ ...sample, extra: text }, { target: sample.target }), /Forbidden/);
	}
	assert.throws(() => validateSource('examples/music/src/main.ts'), /isolate/);
	assert.throws(() => validateSource('examples/../display/main.ts'), /Unsupported/);
	setup.board.port = 'COM8';
	assert.throws(() => plan(setup), /board profile/);
});

test('benchmark firmware cannot silently change instrumentation, clock, target or preparation', () => {
	const spec = { target: sample.target };
	validateManifest(sample, spec);
	for (const fields of [{ profiling: true }, { testMode: true }, { target: 'desktop' },
		{ console: { transport: 'uart' } }, { buildOptions: {} }]) {
		assert.throws(() => validateManifest({ ...sample, ...fields }, spec));
	}
	// Without a trial the builder chooses the placement from the free memory.
	for (const placement of ['flash', 'iram']) validateManifest({ ...sample, asyncHotPath: { placement } }, spec);
	const flash = { ...sample, asyncHotPath: { placement: 'flash' } };
	validateManifest(flash, spec);
	validateManifest(flash, { ...spec, placement: 'flash' });
	assert.throws(() => validateManifest(flash, { ...spec, placement: 'iram' }), /placement/);
	assert.throws(() => validateManifest(sample, { ...spec, placement: 'flash' }), /placement/);
	const a = { package: 'a', spec: { ...spec, source: 'async.ts', commit: 'a' }, cacheKiB: 32,
		trial: { placement: 'flash', fingerprint: 'f' } };
	const b = { ...a, trial: { placement: 'iram', fingerprint: 'f', bytes: 4096 } };
	inspectPair(a, b, true);
	assert.throws(() => inspectPair(a, { ...b, package: 'b' }, true));
	assert.throws(() => inspectPair(a, { ...b, trial: { ...b.trial, bytes: 4097 } }, true));
	assert.throws(() => inspectPair(a, { ...b, trial: { ...b.trial, fingerprint: 'g' } }, true));
	assert.throws(() => inspectPair(a, { ...b, cacheKiB: 16 }, true));
});

test('restore follows a failed flash or capture, but a replaced device is never flashed', async () => {
	const trace = [];
	const check = () => trace.push('check');
	const restore = () => trace.push('restore');
	await assert.rejects(guardedSession(check, touch => touch(() => { throw new Error('flash'); }), restore), /flash/);
	assert.deepEqual(trace, ['check', 'check', 'restore']);
	trace.length = 0;
	const denied = () => { throw new Error('mismatch'); };
	await assert.rejects(guardedSession(denied, touch => touch(assert.fail), restore), /mismatch/);
	assert.deepEqual(trace, []);
	let present = true;
	await assert.rejects(guardedSession(() => present || denied(), async touch => {
		await touch(() => { present = false; });
	}, restore), /mismatch/);
	assert.deepEqual(trace, []);
	assert.throws(() => confirmDisplay(Buffer.from('Tap here Reset count Brightness')), /not confirmed/);
});

test('offline analysis revalidates captures and refuses an unconfirmed session', t => {
	const dir = mkdtempSync(join(tmpdir(), 'silicts-board-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.throws(() => existing(dir, '..'), /outside/);
	const c = config();
	c.diagnostics = [];
	c.controls = [];
	c.suites = c.suites.slice(1, 2);
	c.gates = [];
	const { images, batches: [batch] } = plan(c);
	const seal = { config: sha256(JSON.stringify(c)), restored: false, images: {},
		drift: { historical: { passed: true }, repeat: { passed: true } } };
	const save = () => writeFileSync(join(dir, 'session.json'), JSON.stringify(seal));
	// A newly measured control pair only establishes a reference. It
	// cannot serve as a validated benchmark session.
	writeJson(join(dir, 'reference.json'), { ...seal, restored: true, drift: { repeat: { passed: true } } });
	assert.throws(() => analyze(c, dir));
	save();
	assert.throws(() => analyze(c, dir), /Unconfirmed/);
	for (const [i, name] of batch.images.entries()) {
		const id = 'extended-' + i, file = id + '.bin', binary = sha256(name);
		const bytes = Buffer.from(Array.from({ length: 27 }, (_, r) =>
			'BENCH ' + (r + 1) + ' case ' + (i === 0 || i === 3 ? 2 : 1) + '\nBENCH ' + (r + 1) + ' round-ms 3\n').join(''));
		seal.images[name] = { binary };
		writeFileSync(join(dir, file), bytes);
		writeJson(join(dir, id + '.json'), { name, file, binary, sha256: sha256(bytes), commit: images.get(name).commit });
	}
	seal.restored = true;
	save();
	assert.equal(analyze(c, dir).suites[0].geomean, 0.5);
	writeFileSync(join(dir, 'extended-2.bin'), 'changed');
	assert.throws(() => analyze(c, dir), /Capture changed/);
});
