// SilicTS standalone chip core tests. Project license not selected.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import test from 'node:test';
import { coreEnvironment, installCore, listCores } from '../tools/managed-core.mjs';
import { ESP_VERSIONS, toolchainId, toolchainPaths } from '../tools/toolchain-paths.mjs';

const windows = process.platform === 'win32' && process.arch === 'x64';
function file(name, contents = 'fixture only') {
	mkdirSync(dirname(name), { recursive: true });
	writeFileSync(name, contents);
}

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), 'SilicTS core '));
	assert.ok(root.startsWith(resolve(tmpdir()) + sep));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const environment = { SILICTS_HOME: join(root, 'home'), SILICTS_TOOLCHAIN: 'checkout', UVM_ESP_RUSTC: join(root, 'unrelated.exe') };
	const paths = toolchainPaths({ environment: coreEnvironment(environment) });
	return { environment, paths, json: true };
}

function installed({ packages, envRoot, llvm }, imported = true) {
	if (imported) file(join(packages, 'import.json'), JSON.stringify({ id: toolchainId, idf: ESP_VERSIONS.idfCommit }));
	else file(join(packages, 'esp-idf/.git/HEAD'), ESP_VERSIONS.idfCommit + '\n');
	for (const name of ['esp-idf/tools/idf.py', 'esp-idf/tools/idf_tools.py', 'rust/esp/bin/rustc.exe', 'rust/esp/bin/cargo.exe',
		'rust/esp/lib/rustlib/src/rust/library/Cargo.toml']) file(join(packages, name));
	file(join(llvm, 'esp-clang/bin/clang.exe'));
	for (const name of ['tools/xtensa-esp-elf/esp-' + ESP_VERSIONS.gcc + '/xtensa-esp-elf/bin/xtensa-esp32s3-elf-gcc.exe',
		'tools/cmake/3.30.2/bin/cmake.exe', 'tools/ninja/1.12.1/ninja.exe', 'python_env/idf5.5_py3.12_env/Scripts/python.exe',
		'tools/esp-rom-elfs/20241011/esp32s3_rev0_rom.elf']) file(join(envRoot, 'tools', name));
}

// No real tool, network or project subprocess is invoked by these tests.
function fakeProcesses(t, handler) {
	const mock = t.mock.method(childProcess, 'spawn', (command, args, options) => {
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		const text = handler(command, args, options);
		queueMicrotask(() => {
			child.stdout.emit('data', text);
			child.emit('close', 0);
		});
		return child;
	});
	syncBuiltinESMExports();
	t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
	return mock.mock;
}

function version(command, args) {
	const name = basename(command, '.exe');
	if (name === 'xtensa-esp32s3-elf-gcc') return args[0] === '-dumpmachine' ? 'xtensa-esp-elf' : ESP_VERSIONS.gcc;
	if (name === 'python') return args[0].endsWith('idf.py') ? 'ESP-IDF ' + ESP_VERSIONS.idf : 'OK';
	return { clang: ESP_VERSIONS.clang, rustc: ESP_VERSIONS.rust, cargo: ESP_VERSIONS.rust, cmake: '3.30.2', ninja: '1.12.1' }[name];
}

test('core discovery is read-only and ignores checkout overrides without changing the caller', async t => {
	const options = fixture(t);
	const before = structuredClone(options.environment);
	const calls = fakeProcesses(t, () => assert.fail('unexpected tool execution'));
	const [core] = await listCores(options);
	assert.equal(core.id, 'esp32s3');
	assert.equal(core.version, ESP_VERSIONS.idf);
	assert.equal(core.directory, options.paths.packages);
	assert.equal(core.installed, false);
	assert.equal(core.supported, windows);
	assert.equal(coreEnvironment(options.environment).SILICTS_TOOLCHAIN, 'managed');
	assert.equal(coreEnvironment(options.environment).UVM_ESP_RUSTC, undefined);
	await assert.rejects(installCore(core.id, { ...options, offline: true }), { diagnosticCode: windows ? 'SIL1501' : 'SIL1503' });
	await assert.rejects(installCore('../esp32', options), { diagnosticCode: 'SIL1500' });
	await assert.rejects(installCore(core.id, { ...options, signal: AbortSignal.abort() }), { name: 'AbortError' });
	assert.equal(calls.callCount(), 0);
	assert.equal(existsSync(options.environment.SILICTS_HOME), false);
	assert.deepEqual(options.environment, before);
});

test('imported ESP tools are reused offline after the same pin checks as a checkout', { skip: !windows }, async t => {
	const options = fixture(t);
	installed(options.paths);
	const calls = fakeProcesses(t, version);
	assert.equal((await listCores(options))[0].installed, true);
	assert.equal(calls.callCount(), 0);
	assert.equal(existsSync(options.paths.temp), false);
	const report = await installCore('esp32s3', { ...options, offline: true });
	assert.equal(report.reused, true);
	assert.equal(report.versions.compiler, ESP_VERSIONS.gcc);
	assert.ok(calls.calls.some(({ arguments: [, args] }) => args.includes('check-python-dependencies')));
	assert.ok(calls.calls.every(({ arguments: [command] }) => command.startsWith(options.environment.SILICTS_HOME + sep)));
	assert.equal(existsSync(options.paths.selection), false);
});

test('fresh installation calls the existing managed provisioner once and verifies results', { skip: !windows }, async t => {
	const options = fixture(t);
	let installs = 0;
	fakeProcesses(t, (command, args, { env, stdio }) => {
		if (command !== process.execPath) return version(command, args);
		assert.equal(basename(args[0]), 'setup-esp.mjs');
		assert.deepEqual(args.slice(1), ['--install']);
		assert.equal(env.SILICTS_TOOLCHAIN, 'managed');
		assert.equal(env.UVM_ESP_RUSTC, undefined);
		assert.equal(stdio[1], 'pipe');
		installs++;
		installed(options.paths, false);
		return 'download progress';
	});
	assert.equal((await installCore('esp32s3', options)).reused, false);
	assert.equal((await installCore('esp32s3', options)).reused, true);
	assert.equal(installs, 1);
});

test('a wrong receipt, IDF commit or compiler pin is never repaired by overwriting it', { skip: !windows }, async t => {
	const options = fixture(t);
	const { packages } = options.paths;
	const calls = fakeProcesses(t, (command, args) => basename(command) === 'clang.exe' ? 'unrelated' : version(command, args));
	const head = join(packages, 'esp-idf/.git/HEAD');
	file(head, 'different commit');
	await assert.rejects(installCore('esp32s3', options), /pinned ESP-IDF/);
	assert.equal(readFileSync(head, 'utf8'), 'different commit');
	const receipt = join(packages, 'import.json');
	file(receipt, JSON.stringify({ id: 'wrong' }));
	await assert.rejects(installCore('esp32s3', options), /Wrong toolchain identity/);
	assert.equal(calls.callCount(), 0);
	installed(options.paths);
	await assert.rejects(installCore('esp32s3', options), /Expected clang/);
	assert.ok(calls.calls.every(({ arguments: [command] }) => command !== process.execPath));
	assert.equal(existsSync(options.paths.downloads), false);
});
