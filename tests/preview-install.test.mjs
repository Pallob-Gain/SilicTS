// SilicTS offline VS Code preview setup tests. Project license not selected.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { inspectPreview, installPreview } from '../tools/vscode-extension/preview.cjs';

const sha = data => createHash('sha256').update(data).digest('hex');

async function fixture(t) {
	const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'SilicTS test '));
	t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
	const source = join(root, 'local preview'), programs = join(root, 'Programs');
	const files = [];
	for (const path of [
		'bin/silicts.exe', 'engine/node.exe', 'engine/tools/managed.mjs', 'engine/compiler/index.mjs',
		'engine/bin/uvm-runtime.exe', 'engine/bin/uvm-simulator.exe', 'engine/bin/gtk-4-1.dll',
		'engine/package.json', 'engine/templates/touch-counter/src/main.ts',
		'engine/templates/touch-counter/src/app.tsx', 'engine/templates/hello/src/main.ts', 'notices/README.txt',
	]) {
		const data = path === 'engine/node.exe' ? Buffer.alloc(1024 * 1024) : Buffer.from(path);
		await fs.mkdir(dirname(join(source, path)), { recursive: true });
		await fs.writeFile(join(source, path), data);
		files.push({ path, bytes: data.length, sha256: sha(data) });
	}
	const metadata = join(source, 'engine/preview.json');
	async function write(changes = {}) {
		const digest = sha(JSON.stringify(files));
		await fs.writeFile(metadata, JSON.stringify({
			version: '0.1.0', host: 'win32-x64', protocolVersion: 1, packageVersion: 40,
			aotAbiVersion: 10, files, digest, ...changes,
		}));
		return digest;
	}
	const digest = await write();
	return { root, source, programs, files, digest, metadata, write };
}

test('inspect without installing, copy only verified preview files and refuse to overwrite a version', async t => {
	const { source, programs, files, digest, metadata } = await fixture(t);
	await fs.writeFile(join(source, 'bin', 'extra.dll'), 'not inventoried');
	const destination = join(programs, 'SilicTS', 'previews', digest.slice(0, 16));
	const bytes = files.reduce((sum, entry) => sum + entry.bytes, (await fs.stat(metadata)).size);
	assert.deepEqual(await inspectPreview(source, programs), { version: '0.1.0', digest, bytes, destination });
	await assert.rejects(fs.access(programs), { code: 'ENOENT' });
	const exe = await installPreview(source, programs, digest);
	assert.equal(exe, join(destination, 'bin', 'silicts.exe'));
	await assert.rejects(fs.access(join(destination, 'bin', 'extra.dll')), { code: 'ENOENT' });
	for (const entry of files) assert.equal(sha(await fs.readFile(join(destination, entry.path))), entry.sha256);
	assert.deepEqual(await fs.readFile(join(destination, 'engine/preview.json')), await fs.readFile(metadata));
	await fs.writeFile(exe, 'existing');
	await assert.rejects(installPreview(source, programs, digest), /already exists/);
	assert.equal(await fs.readFile(exe, 'utf8'), 'existing');
});

test('reject malformed, incompatible and changed inventories before installation', async t => {
	const { source, programs, files, digest, write } = await fixture(t);
	for (const changes of [{ host: 'other' }, { protocolVersion: 2 }, { digest: '0'.repeat(64) }]) {
		await write(changes);
		await assert.rejects(inspectPreview(source, programs), /damaged/);
	}
	for (const path of ['engine/../file', 'engine/C:/file', 'engine/a\\b', 'bin/NUL.exe',
		'bin/name.', 'BIN/silicts.exe', 'bin/SILICTS.EXE', 'engine/preview.json']) {
		files.push({ ...files[0], path });
		await write();
		await assert.rejects(inspectPreview(source, programs), /Invalid/);
		files.pop();
	}
	files[0].sha256 = 'a'.repeat(64);
	await write();
	await assert.rejects(installPreview(source, programs, digest), /changed/);
	files.shift();
	await write();
	await assert.rejects(inspectPreview(source, programs), /Incomplete/);
	await assert.rejects(fs.access(programs), { code: 'ENOENT' });
});

test('damaged or truncated preview data leaves no staging directory', async t => {
	const { source, programs, digest } = await fixture(t);
	for (const [data, expected] of [['x', /Wrong preview size/], ['changed/README.txt', /Damaged preview/]]) {
		await fs.writeFile(join(source, 'notices', 'README.txt'), data);
		await assert.rejects(installPreview(source, programs, digest), expected);
		assert.deepEqual(await fs.readdir(join(programs, 'SilicTS', 'previews')), []);
	}
});

test('reject junctions in source or destination and never write to their targets', async t => {
	const { source, programs, root, digest } = await fixture(t);
	const target = join(root, 'target');
	await fs.rename(join(source, 'bin'), target);
	await fs.symlink(target, join(source, 'bin'), 'junction');
	await assert.rejects(installPreview(source, programs, digest), /without links/);
	await fs.rename(join(programs, 'SilicTS'), join(root, 'previous'));
	await fs.symlink(target, join(programs, 'SilicTS'), 'junction');
	await assert.rejects(installPreview(source, programs, digest), /without links/);
	assert.deepEqual(await fs.readdir(target), ['silicts.exe']);
});
