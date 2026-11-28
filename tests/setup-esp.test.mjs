// uVM cache-only ESP tool discovery tests. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import path from 'node:path';
import { ensureEspTools } from '../tools/setup-esp.mjs';

const output = path.resolve('out');
const suffix = process.platform === 'win32' ? '.exe' : '';
async function fixture(t) {
	await mkdir(output, { recursive: true });
	const directory = await mkdtemp(path.join(output, 'esp-discovery-'));
	// Resolve and check the owned fixture before recursive cleanup on Windows.
	assert.ok(directory.startsWith(output + path.sep));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const file = async relative => {
		const target = path.join(directory, relative);
		await mkdir(path.dirname(target), { recursive: true });
		await writeFile(target, 'uVM test fixture: discovery must never execute this file\n');
		return target;
	};
	const environment = { Path: 'original-user-path', KEEP_USER_OPTION: 'unchanged' };
	for (const name of ['RUSTC', 'CARGO', 'GCC', 'CLANG', 'PYTHON', 'CMAKE', 'NINJA']) {
		environment[`UVM_ESP_${name}`] = await file(`selected/${name}/tool${suffix}`);
	}
	environment.UVM_ESP_IDF = path.join(directory, 'idf');
	await file('idf/tools/idf.py');
	environment.UVM_ESP_ARDUINO = path.join(directory, 'arduino');
	await file('arduino/cores/esp32/Arduino.h');
	return { directory, file, environment, cacheDirectory: path.join(directory, 'cache') };
}

test('ESP discovery scopes caches and tool PATH without mutating the caller or running tools', async t => {
	const f = await fixture(t);
	const before = structuredClone(f.environment);
	const result = await ensureEspTools({ ...f, arduino: true });
	assert.deepEqual(f.environment, before);
	assert.equal(result.env.KEEP_USER_OPTION, 'unchanged');
	assert.deepEqual(Object.keys(result.env).filter(key => key.toUpperCase() === 'PATH'), ['PATH']);
	assert.equal(result.env.PATH.split(path.delimiter).at(-1), 'original-user-path');
	for (const name of ['rustc', 'cargo', 'gcc', 'clang', 'python', 'cmake', 'ninja']) {
		assert.equal(result[name], f.environment[`UVM_ESP_${name.toUpperCase()}`]);
		assert.ok(result.env.PATH.split(path.delimiter).includes(path.dirname(result[name])));
	}
	assert.equal(result.env.CARGO_HOME, path.join(f.cacheDirectory, 'cargo'));
	assert.equal(result.env.IDF_TOOLS_PATH, path.join(f.cacheDirectory, 'tools'));
	assert.equal(result.env.TEMP, path.join(f.cacheDirectory, 'tmp'));
	assert.equal(result.env.TEMP, result.env.TMPDIR);
	assert.equal(result.env.RUSTC, result.rustc);
	assert.equal(result.env.IDF_PATH, result.idf);
	assert.ok(!(await readdir(f.cacheDirectory)).includes('downloads'));
});

test('ESP discovery rejects explicit missing tools even when a cached fallback exists', async t => {
	const f = await fixture(t);
	await f.file(`cache/rust/esp/bin/rustc${suffix}`);
	f.environment.UVM_ESP_RUSTC = path.join(f.directory, 'missing-rustc');
	await assert.rejects(ensureEspTools(f), /UVM_ESP_RUSTC must name an existing executable file/);
	f.environment.UVM_ESP_RUSTC = f.directory;
	await assert.rejects(ensureEspTools(f), /UVM_ESP_RUSTC must name an existing executable file/);
});

test('ESP discovery diagnoses missing SDK markers and only requires Arduino when requested', async t => {
	const f = await fixture(t);
	f.environment.UVM_ESP_ARDUINO = path.join(f.directory, 'missing-arduino');
	await ensureEspTools(f);
	await assert.rejects(ensureEspTools({ ...f, arduino: true }), /tools missing: arduino/);
	f.environment.UVM_ESP_IDF = f.directory;
	await assert.rejects(ensureEspTools(f), /idf \(tools\/idf.py\)/);
});

test('ESP cache discovery prefers numeric Python and CMake versions and reports absent tools', async t => {
	const f = await fixture(t);
	delete f.environment.UVM_ESP_PYTHON;
	delete f.environment.UVM_ESP_CMAKE;
	delete f.environment.UVM_ESP_NINJA;
	const python = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';
	await f.file(`cache/tools/python_env/idf5.5_py3.9_env/${python}`);
	const expectedPython = await f.file(`cache/tools/python_env/idf5.5_py3.12_env/${python}`);
	await f.file(`cache/tools/tools/cmake/3.9/bin/cmake${suffix}`);
	const expectedCmake = await f.file(`cache/tools/tools/cmake/3.30/bin/cmake${suffix}`);
	await assert.rejects(ensureEspTools(f), /tools missing: ninja/);
	await f.file(`cache/tools/tools/ninja/1.12/ninja${suffix}`);
	const result = await ensureEspTools(f);
	assert.equal(result.python, expectedPython);
	assert.equal(result.cmake, expectedCmake);
});
