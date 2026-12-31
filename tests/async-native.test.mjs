// SilicTS local native-completion diagnostic. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { parseCapture } from '../tools/board-kit-analysis.mjs';
import { validateSource } from '../tools/board-kit-images.mjs';
import { startHost } from './network-fixtures.mjs';

test('offline round trips use one local binding and log only numbered timings', { timeout: 60000 }, async t => {
	const fileName = 'examples/benchmark/src/async-native.ts';
	validateSource(fileName);
	const source = await readFile(fileName, 'utf8');
	const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	const dir = await mkdtemp(join(tmpdir(), 'silicts-async-native-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, 'local.uvm');
	await writeFile(file, compileSource(source, { fileName, target: 'ES3C28P' }));
	const description = JSON.parse(execFileSync(runtime, [file, '--inspect'], { windowsHide: true, timeout: 10000 }));
	// The clock reads lower to dedicated instructions.
	assert.deepEqual(description.nativeImports.map(({ name, version }) => [name, version]), [['silicts.net.info', 2]]);
	await writeFile(file, compileSource(source, { fileName, target: 'desktop' }));
	const host = startHost(runtime, [file], process.cwd());
	try {
		await host.waitLog(line => line.startsWith('BENCH 27 '));
		assert.equal(host.logs.length, 27);
		for (const [index, line] of host.logs.entries()) {
			assert.match(line, /^BENCH [0-9]+ async-native-rt-us [0-9]+$/);
			assert.equal(line.split(' ')[1], String(index + 1));
		}
		const timings = parseCapture(host.logs.join('\n'), { name: 'async-native', unmeasured: [] });
		assert.equal(timings.cases['async-native-rt-us'].round1, Number(host.logs[0].split(' ')[3]));
	} finally {
		await host.stop();
	}
});
