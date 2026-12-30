// SilicTS streaming filesystem directory checks. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { startHost } from './network-fixtures.mjs';

const root = resolve(import.meta.dirname, '..');
const runtime = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
	process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
function compile(body) {
	return compileSource("import * as fs from '@silicts/fs/promises';" + body, {
		fileName: join(root, 'out', 'fs-iterator.ts'), target: 'desktop',
	});
}

test('ordinary filesystem calls omit directory cursors and streaming omits readdir', () => {
	const files = compile(`const f = await fs.open('/flash/test'); await f.read(1); await f.close();`);
	for (const operation of ['opendir', 'dirread', 'closedir'])
		assert.ok(!files.includes(Buffer.from('silicts.fs.' + operation)), operation);
	const dirs = compile(`const d = await fs.opendir('/flash'); console.log((await d.readBatch(4)).length); await d.close();`);
	for (const operation of ['opendir', 'dirread', 'closedir'])
		assert.ok(dirs.includes(Buffer.from('silicts.fs.' + operation)), operation);
	assert.ok(!dirs.includes(Buffer.from('silicts.fs.readdir')));
});

test('compiled cursor streams a large directory and closes on EOF, break and throw', {timeout: 60000}, async t => {
	const binary = compile(`
	async function rejects<T>(label: string, task: Promise<T>): Promise<void> {
		try { await task; console.log('BAD', label); }
		catch (error) { console.log(label, error instanceof fs.FsError ? error.code : 'unexpected'); }
	}
	await fs.mount('flash');
	const path = '/flash/music';
	const cursor = await fs.opendir(path);
	await rejects('SMALL', cursor.readBatch(0));
	await rejects('LARGE', cursor.readBatch(17));
	const reading = cursor.read();
	await rejects('BUSY', cursor.read());
	const first = await reading;
	if (first === null) throw new Error('empty directory');
	const names = new Set<string>();
	names.add(first.name);
	while (true) {
		const batch = await cursor.readBatch(7);
		if (batch.length === 0) break;
		if (batch.length > 7) throw new Error('oversized batch');
		for (const entry of batch) names.add(entry.name);
	}
	console.log('MANUAL', names.size, names.has('song-78.mp3'), (await cursor.read()) === null);
	await rejects('MOUNT', fs.unmount('flash'));
	await cursor.close();
	await cursor.close();
	await rejects('CLOSED', cursor.read());
	const all = await fs.opendir(path);
	let files = 0;
	let folders = 0;
	for await (const item of all) {
		if (item.isFile()) files++;
		if (item.isDirectory() && item.name === 'albums') folders++;
	}
	console.log('STREAM', files, folders);
	await rejects('EOF', all.read());
	const early = await fs.opendir(path);
	for await (const item of early) { break; }
	await rejects('BREAK', early.read());
	const failed = await fs.opendir(path);
	try { for await (const item of failed) { throw new Error('body'); } }
	catch (error) { console.log('THREW', error.message); }
	await rejects('ERROR', failed.read());
	await fs.unmount('flash');
	console.log('DONE');`);
	const directory = await mkdtemp(join(tmpdir(), 'silicts-dir-'));
	t.after(() => rm(directory, {recursive: true, force: true}));
	const input = join(directory, 'app.uvm');
	const music = join(input + '.storage', 'flash', 'music');
	await mkdir(join(music, 'albums'), {recursive: true});
	for (let i = 0; i < 79; i++) await writeFile(join(music, 'song-' + i + '.mp3'), '');
	await writeFile(input, binary);
	const host = startHost(runtime, [input], root);
	try {
		await host.waitLog(line => line === 'DONE');
		assert.deepEqual(host.logs, [
			'SMALL EINVAL', 'LARGE EINVAL', 'BUSY EBUSY', 'MANUAL 80 true true', 'MOUNT EBUSY',
			'CLOSED EBADF', 'STREAM 79 1', 'EOF EBADF', 'BREAK EBADF', 'THREW body', 'ERROR EBADF', 'DONE',
		]);
	} finally { await host.stop(); }
});
