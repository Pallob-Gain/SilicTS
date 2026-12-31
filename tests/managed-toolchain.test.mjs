// SilicTS shared tool selection tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { toolchainPaths, toolchainId, userDirectories } from '../tools/toolchain-paths.mjs';
import { ensureEspTools } from '../tools/setup-esp.mjs';

async function fixture(t) {
	const base = await mkdtemp(join(tmpdir(), 'SilicTS tools '));
	assert.ok(base.startsWith(resolve(tmpdir()) + sep));
	t.after(() => rm(base, { recursive: true, force: true }));
	const root = join(base, 'checkout A');
	const environment = { SILICTS_HOME: join(base, 'portable home') };
	return { root, environment, base };
}

test('per-user locations work without creating files and reject relative homes', async t => {
	const { base, root, environment } = await fixture(t);
	const dirs = userDirectories({ LOCALAPPDATA: base }, 'win32');
	assert.equal(dirs.data, join(base, 'SilicTS', 'data'));
	assert.equal(userDirectories({}, 'darwin', base).cache, join(base, 'Library/Caches/SilicTS'));
	assert.equal(userDirectories({ XDG_CONFIG_HOME: 'relative' }, 'linux', base).config, join(base, '.config/silicts'));
	assert.equal(userDirectories({ XDG_DATA_HOME: base }, 'linux').data, join(base, 'silicts'));
	assert.throws(() => userDirectories({ SILICTS_HOME: './tmp' }), /absolute/);
	assert.throws(() => toolchainPaths({ environment: { SILICTS_TOOLCHAIN: 'typo' } }), /managed or checkout/);
	assert.equal(toolchainPaths({ root, environment }).managed, true);
	assert.ok(!existsSync(environment.SILICTS_HOME));
});

test('two checkouts share only versioned inputs and the dependency cache', async t => {
	const { base, root, environment } = await fixture(t);
	const a = toolchainPaths({ root, environment });
	const b = toolchainPaths({ root: join(base, 'checkout B'), environment });
	for (const key of ['packages', 'llvm', 'vendorRoot', 'envRoot', 'cargoHome', 'downloads', 'selection']) {
		assert.equal(a[key], b[key]);
		assert.ok(a[key].startsWith(environment.SILICTS_HOME + sep));
	}
	for (const key of ['temp', 'build', 'cargoTarget']) assert.notEqual(a[key], b[key]);
	assert.deepEqual(a, toolchainPaths({ root: join(root, '.'), environment }));
	const fallback = toolchainPaths({ root, environment: { ...environment, SILICTS_TOOLCHAIN: 'checkout' } });
	assert.equal(fallback.packages, join(root, '.cache/esp'));
	assert.equal(fallback.llvm, join(root, '.cache/llvm/esp'));
	assert.equal(fallback.vendorRoot, join(root, '.cache'));
	assert.equal(fallback.cargoTarget, join(root, '.cache/esp/target'));
});

test('a saved selection must match the full pin digest and explicit rollback bypasses it', async t => {
	const { root, environment } = await fixture(t);
	const { selection } = toolchainPaths({ root, environment });
	await mkdir(dirname(selection), { recursive: true });
	await writeFile(selection, JSON.stringify({ mode: 'managed', id: toolchainId }));
	assert.ok(toolchainPaths({ root, environment }).managed);
	await writeFile(selection, JSON.stringify({ mode: 'managed', id: toolchainId.slice(0, 16) }));
	assert.throws(() => toolchainPaths({ root, environment }), /Invalid toolchain selection/);
	assert.equal(toolchainPaths({ root, environment: { ...environment, SILICTS_TOOLCHAIN: 'checkout' } }).managed, false);
});

test('managed discovery never silently takes checkout executables and keeps caller environment intact', async t => {
	const { environment } = await fixture(t);
	const before = { ...environment };
	const paths = toolchainPaths({ environment });
	await assert.rejects(ensureEspTools({ environment }), /tools missing: idf.*rustc.*gcc.*clang/);
	assert.ok(!existsSync(paths.packages));
	assert.deepEqual(environment, before);
	const suffix = process.platform === 'win32' ? '.exe' : '';
	const files = [
		join(paths.packages, 'esp-idf/tools/idf.py'),
		join(paths.llvm, 'esp-clang/bin/clang' + suffix),
		join(paths.envRoot, 'tools/tools/xtensa-esp-elf/esp-14.2.0_20241119/xtensa-esp-elf/bin/xtensa-esp32s3-elf-gcc' + suffix),
		join(paths.envRoot, 'tools/tools/cmake/3.30.2/bin/cmake' + suffix),
		join(paths.envRoot, 'tools/tools/ninja/1.12.1/ninja' + suffix),
		join(paths.envRoot, 'tools/python_env/idf5.5_py3.12_env', suffix ? 'Scripts/python.exe' : 'bin/python'),
		...['cargo', 'rustc'].map(name => join(paths.packages, 'rust/esp/bin/' + name + suffix)),
	];
	for (const file of files) {
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, 'fixture only');
	}
	const tools = await ensureEspTools({ environment });
	assert.equal(tools.env.TEMP, paths.temp);
	assert.equal(tools.env.IDF_TOOLS_PATH, join(paths.envRoot, 'tools'));
	assert.equal(tools.env.CARGO_HOME, paths.cargoHome);
	assert.equal(tools.env.UVM_LVGL_SOURCE, join(paths.vendorRoot, 'vendor/lvgl'));
	assert.equal(tools.env.PYTHONDONTWRITEBYTECODE, '1');
	for (const tool of ['rustc', 'gcc', 'clang', 'cargo', 'ninja', 'cmake', 'python']) assert.ok(files.includes(tools[tool]));
	assert.deepEqual(environment, before);
});

test('switching tools in an existing firmware output isolates CMake and restores it on rollback', async t => {
	const { prepareFirmwareDirectory, selectFirmwareBuild } = await import('../tools/firmware-validation.mjs');
	const { base } = await fixture(t);
	const directory = await prepareFirmwareDirectory(join(base, 'device'));
	const tools = { env: {}, idf: '/one', gcc: '/gcc' };
	const build = join(directory, 'build');
	await mkdir(build);
	await writeFile(join(build, 'CMakeCache.txt'), 'old cache without stamp');
	assert.equal(await selectFirmwareBuild(directory, tools), build);
	assert.ok(!existsSync(join(build, 'CMakeCache.txt')));
	await writeFile(join(build, 'CMakeCache.txt'), 'checkout cache');
	assert.equal(await selectFirmwareBuild(directory, { ...tools, idf: '/two' }), build);
	assert.ok(!existsSync(join(build, 'CMakeCache.txt')));
	await writeFile(join(build, 'CMakeCache.txt'), 'shared cache');
	await selectFirmwareBuild(directory, tools);
	assert.equal(await readFile(join(build, 'CMakeCache.txt'), 'utf8'), 'checkout cache');
	await selectFirmwareBuild(directory, { ...tools, idf: '/two' });
	assert.equal(await readFile(join(build, 'CMakeCache.txt'), 'utf8'), 'shared cache');
});
