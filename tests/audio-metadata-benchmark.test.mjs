// SilicTS offline audio benchmark conformance. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { startHost } from './network-fixtures.mjs';

const root = resolve('.');
const fixture = join(root, 'tests/fixtures/audio-metadata-benchmark');

test('offline decoder status benchmark preserves queued metadata and complete encoded byte counts', { timeout: 60000 }, async () => {
	const source = await readFile(join(fixture, 'main.ts'), 'utf8');
	await mkdir(join(root, 'out'), { recursive: true });
	const dir = await mkdtemp(join(root, 'out/audio-metadata-benchmark-'));
	const input = join(dir, 'app.uvm');
	await writeFile(input, compileSource(source, {
		fileName: join(fixture, 'main.ts'),
		target: 'ES3C28P',
		publicDir: join(fixture, 'public'),
	}));
	for (const name of ['tone.mp3', 'tone.aac']) {
		assert.deepEqual(
			await readFile(join(fixture, 'public', name)),
			await readFile(join(root, 'platforms/desktop-rust/tests/fixtures/audio', name)),
		);
	}
	const host = startHost(resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'debug/uvm-runtime' + (process.platform === 'win32' ? '.exe' : '')), [input], root);
	try {
		await host.waitLog(line => line === 'metadata-benchmark-complete');
		for (const format of ['mp3', 'aac']) {
			const result = host.logs.find(line => line.startsWith('metadata-result ' + format + ' '));
			assert.ok(result);
			const size = (await readFile(join(fixture, 'public', 'tone.' + format))).length * 16;
			assert.match(result, new RegExp('encoded ' + size + ' decoded 0 played 0 underruns 0'));
			assert.match(result, /requests [1-9][0-9]*/);
		}
	} finally {
		await host.stop();
	}
});
