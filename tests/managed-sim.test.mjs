// SilicTS portable host and project isolation tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { compileFile, compileSource } from '../compiler/index.mjs';
import { runSimulation, verifyPackage } from '../tools/managed-sim.mjs';

const engineRoot = resolve(import.meta.dirname, '..');
const runtime = resolve(engineRoot, process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
	process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');

async function fixture(t) {
	const projectRoot = await mkdtemp(join(tmpdir(), 'SilicTS simulation '));
	t.after(() => rm(projectRoot, { recursive: true, force: true }));
	const outputDir = join(projectRoot, 'out', 'preview');
	await mkdir(outputDir, { recursive: true });
	return { engineRoot, projectRoot, outputDir, packageFile: join(outputDir, 'Touch Counter.uvm'), runtime, headless: true };
}

test('the prebuilt VM verifies Touch Counter and only clicks when explicitly requested', async t => {
	const request = await fixture(t);
	const entry = join(engineRoot, 'templates/touch-counter/src/main.ts');
	await writeFile(request.packageFile, compileFile(entry, { target: 'ES3C28P' }));
	assert.deepEqual(await verifyPackage(request), {
		target: 'ES3C28P', chip: 'esp32s3', display: { width: 320, height: 240 },
	});
	const initial = await runSimulation(request);
	assert.equal(initial.snapshots.length, 1);
	const { id } = initial.snapshots[0].widgets.find(widget => widget.kind === 'Button' && widget.text === 'Tap here');
	const { snapshots } = await runSimulation({ ...request, click: id });
	assert.deepEqual(snapshots.map(snapshot => snapshot.states[0].value), [0, 1]);
	assert.deepEqual(snapshots.map(snapshot => snapshot.widgets.find(widget => /^\d+$/.test(widget.text)).text), ['0', '1']);
	await assert.rejects(runSimulation({ ...request, click: 4095 }), /widget/i);
	assert.deepEqual(await readdir(request.outputDir), ['Touch Counter.uvm']);
});

test('headless startup terminates with a live interval and supports cancellation', async t => {
	const request = await fixture(t);
	const options = { fileName: join(request.projectRoot, 'main.ts'), target: 'desktop' };
	await writeFile(request.packageFile, compileSource("console.log('ready'); setInterval(() => console.log('tick'), 60000);", options));
	const { snapshots } = await runSimulation({ ...request, signal: AbortSignal.timeout(5000) });
	assert.deepEqual(snapshots[0].logs, ['ready']);
	await writeFile(request.packageFile, compileSource('while (true) {}', options));
	const controller = new AbortController();
	const run = runSimulation({ ...request, signal: controller.signal });
	const timer = setTimeout(() => controller.abort(), 200);
	try { await assert.rejects(run, { name: 'AbortError' }); }
	finally { clearTimeout(timer); }
});

test('a custom GUI gets the normal package, native registry and preview GTK environment', async t => {
	const request = await fixture(t);
	const packageFile = join(request.outputDir, 'host probe.cjs');
	const registry = join(request.outputDir, 'native registry.tsv');
	await writeFile(packageFile, `
		console.log(JSON.stringify({
			ok: true, gtkSignalsVerified: true, resetVerified: true,
			args: process.argv.slice(1), gtk: process.env.GTK_DATA_PREFIX,
			home: process.env.HOME, cache: process.env.XDG_CACHE_HOME, data: process.env.XDG_DATA_HOME,
		}));
	`);
	const report = await runSimulation({ ...request, packageFile, registry, simulator: process.execPath,
		mode: 'preview', headless: false, smoke: true });
	assert.deepEqual(report.args, [packageFile, '--gui', '--smoke-test', '--native-registry', registry]);
	if (process.platform === 'win32') {
		assert.equal(report.gtk, engineRoot);
		assert.equal(report.home, undefined);
		assert.equal(report.cache, request.outputDir);
		assert.equal(report.data, request.outputDir);
	}
});

test('managed hosts reject missing tools, invalid modes, corrupt packages and misplaced output', async t => {
	const request = await fixture(t);
	await writeFile(request.packageFile, 'bad package');
	await assert.rejects(verifyPackage(request), /uvm-runtime/i);
	await assert.rejects(verifyPackage({ ...request, runtime: 'uvm-runtime' }), /absolute/);
	await assert.rejects(runSimulation({ ...request, runtime: join(request.projectRoot, 'missing') }), { code: 'ENOENT' });
	await assert.rejects(runSimulation({ ...request, smoke: true }), /either/);
	await assert.rejects(runSimulation({ ...request, click: '4\nreset' }), /widget ID/);
	await assert.rejects(runSimulation({ ...request, outputDir: request.projectRoot }), /project output/);
});
