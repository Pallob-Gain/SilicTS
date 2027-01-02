// SilicTS firmware Cargo workspace tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { access, copyFile, link, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { prepareFirmwareWorkspace } from '../tools/firmware-rust-workspace.mjs';

const checkout = resolve(import.meta.dirname, '..');
async function fixture(t) {
	const dir = await mkdtemp(join(tmpdir(), 'silicts firmware '));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const root = join(dir, 'engine'), target = join(dir, 'target');
	for (const crate of ['runtime', 'platforms/lvgl', 'platforms/esp-idf']) {
		await mkdir(join(root, crate, 'src'), { recursive: true });
		for (const file of ['Cargo.toml', ...(crate === 'runtime' ? [] : ['build.rs'])]) {
			await copyFile(join(checkout, crate, file), join(root, crate, file));
		}
		await writeFile(join(root, crate, 'src/lib.rs'), '// ' + crate);
	}
	await copyFile(join(checkout, 'platforms/esp-idf/Cargo.lock'), join(root, 'platforms/esp-idf/Cargo.lock'));
	return { root, target, dir };
}

test('firmware manifests, lock and dependency paths are independent of the engine location', async t => {
	const first = await fixture(t), second = await fixture(t);
	await writeFile(join(first.root, 'Cargo.toml'), 'unused host manifest');
	const a = await prepareFirmwareWorkspace(first.root, first.target);
	const b = await prepareFirmwareWorkspace(second.root, second.target);
	const manifest = await readFile(a, 'utf8');
	assert.equal(manifest, await readFile(b, 'utf8'));
	assert.match(manifest, /\[workspace\]\r?\nexclude = \["runtime", "platforms\/lvgl"\]/);
	assert.match(manifest, /uvm-runtime = \{ path = "runtime"/);
	assert.match(manifest, /uvm-lvgl = \{ path = "platforms\/lvgl"/);
	const original = await readFile(join(checkout, 'platforms/esp-idf/Cargo.toml'), 'utf8');
	assert.equal(manifest.split('[profile.release]')[1], original.split('[profile.release]')[1]);
	for (const file of ['Cargo.lock', 'src/lib.rs', 'build.rs', 'runtime/Cargo.toml', 'runtime/src/lib.rs',
		'platforms/lvgl/Cargo.toml', 'platforms/lvgl/src/lib.rs', 'platforms/lvgl/build.rs']) {
		const source = /^(runtime|platforms)\//.test(file) ? file : 'platforms/esp-idf/' + file;
		assert.deepEqual(await readFile(join(dirname(a), file)), await readFile(join(first.root, source)));
	}
});

test('content changes, modified copies and removed sources invalidate the cached inputs, unchanged files stay untouched', async t => {
	const { root, target } = await fixture(t);
	const sub = 'runtime/src/nested';
	await mkdir(join(root, sub));
	await writeFile(join(root, sub, 'old.rs'), 'old');
	const workspace = dirname(await prepareFirmwareWorkspace(root, target));
	const source = join(root, 'runtime/src/lib.rs'), staged = join(workspace, 'runtime/src/lib.rs');
	const unchanged = join(workspace, 'src/lib.rs');
	await utimes(unchanged, 1000, 1000);
	await writeFile(source, '// changed');
	await utimes(source, 1000, 1000);
	await unlink(join(root, sub, 'old.rs'));
	await prepareFirmwareWorkspace(root, target);
	assert.equal((await stat(unchanged)).mtimeMs, 1000000);
	assert.equal(await readFile(staged, 'utf8'), '// changed');
	await assert.rejects(access(join(workspace, sub, 'old.rs')), { code: 'ENOENT' });
	await writeFile(staged, '// corrupt');
	await prepareFirmwareWorkspace(root, target);
	assert.equal(await readFile(staged, 'utf8'), '// changed');
});

test('the workspace refuses foreign files and does not overwrite hard links', async t => {
	const { root, target, dir } = await fixture(t);
	const workspace = dirname(await prepareFirmwareWorkspace(root, target));
	const other = join(dir, 'unrelated'), file = join(workspace, 'src/lib.rs');
	await writeFile(other, 'keep');
	await unlink(file);
	await link(other, file);
	await prepareFirmwareWorkspace(root, target);
	assert.equal(await readFile(other, 'utf8'), 'keep');
	const foreign = join(workspace, 'notes.txt');
	await writeFile(foreign, 'keep this too');
	await assert.rejects(prepareFirmwareWorkspace(root, target), /Unrecognized firmware workspace/);
	assert.equal(await readFile(foreign, 'utf8'), 'keep this too');
});

test('neither the workspace nor a cached source directory can redirect writes', async t => {
	const { root, target, dir } = await fixture(t);
	const workspace = dirname(await prepareFirmwareWorkspace(root, target));
	const other = join(dir, 'unrelated');
	await mkdir(other);
	await writeFile(join(other, 'lib.rs'), 'keep');
	const src = join(workspace, 'runtime/src');
	await rename(src, join(dir, 'saved'));
	await symlink(other, src, 'junction');
	await assert.rejects(prepareFirmwareWorkspace(root, target), /link or special file/);
	assert.equal(await readFile(join(other, 'lib.rs'), 'utf8'), 'keep');
	await unlink(src);
	await rename(workspace, join(dir, 'previous'));
	await symlink(other, workspace, 'junction');
	await assert.rejects(prepareFirmwareWorkspace(root, target), /real firmware workspace directory/);
	await unlink(workspace);
});
