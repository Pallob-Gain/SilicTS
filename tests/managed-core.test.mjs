// SilicTS standalone chip core tests. Project license not selected.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import test from 'node:test';
import { cleanCache, coreEnvironment, deviceReadiness, installCore, listCores, removeCore, updateCore } from '../tools/managed-core.mjs';
import { firmwareCore } from '../hardware/cores.mjs';
import { ensureTeensyTools, teensyPaths, TEENSY_VERSIONS, teensyToolchainId } from '../tools/setup-teensy.mjs';
import { ensureEspTools } from '../tools/setup-esp.mjs';
import { withCoreUse } from '../tools/managed-maintenance.mjs';
import { ESP_ARCHIVES, ESP_VERSIONS, toolchainId, toolchainPaths } from '../tools/toolchain-paths.mjs';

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
		child.stderr = new EventEmitter();
		if (args[1]?.endsWith('host_lock.py')) {
			const lock = args[2];
			child.exitCode = child.signalCode = null;
			child.stdin = new EventEmitter();
			child.stdout.setEncoding = () => {};
			const busy = existsSync(lock);
			if (!busy) writeFileSync(lock, 'locked', { flag: 'wx' });
			child.stdin.end = () => {
				if (busy) return;
				unlinkSync(lock);
				child.emit('close', 0);
			};
			queueMicrotask(() => busy ? child.emit('close', 2) : child.stdout.emit('data', 'locked\n'));
			return child;
		}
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
	if (name === 'riscv32-esp-elf-gcc') return args[0] === '-dumpmachine' ? 'riscv32-esp-elf' : ESP_VERSIONS.gcc;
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

function compilerFile(paths, chip) {
	const { gccTool, gccPrefix } = firmwareCore(chip).build;
	return join(paths.envRoot, 'tools/tools', gccTool, 'esp-' + ESP_VERSIONS.gcc, gccTool, 'bin', gccPrefix + '-gcc.exe');
}

test('adding RISC-V requests only its pinned GCC, then all six chips probe the shared compiler families', { skip: !windows }, async t => {
	const options = fixture(t), { paths } = options;
	installed(paths);
	const environment = coreEnvironment(options.environment);
	const chips = ['esp32', 'esp32s2', 'esp32s3', 'esp32c3', 'esp32c6', 'esp32p4'];
	for (const id of chips) file(join(paths.envRoot, 'tools/tools/esp-rom-elfs/20241011', firmwareCore(id).romFile));
	for (const id of ['esp32', 'esp32s2']) file(compilerFile(paths, id));
	let installs = 0;
	fakeProcesses(t, (command, args, { env }) => {
		assert.equal(command, 'python');
		assert.equal(env.IDF_TOOLS_PATH, join(paths.envRoot, 'tools'));
		assert.deepEqual(args, [join(paths.packages, 'esp-idf/tools/idf_tools.py'), '--non-interactive', 'install', 'riscv32-esp-elf']);
		file(compilerFile(paths, 'esp32c3'));
		installs++;
		return 'installed';
	});
	const probe = (id, setup = false) => ensureEspTools({ core: firmwareCore(id), setup, environment });
	const s3 = await probe('esp32s3');
	await assert.rejects(probe('esp32c3'), { code: 'ESP_TOOLS_MISSING', missing: ['gcc'] });
	await probe('esp32c3', true);
	await probe('esp32c6', true);
	for (const chip of chips) {
		const tools = await probe(chip);
		assert.equal(tools.gcc, compilerFile(paths, chip));
		for (const key of ['idf', 'python', 'rustc', 'cargo', 'clang', 'cmake', 'ninja']) assert.equal(tools[key], s3[key]);
		assert.deepEqual(tools.paths, s3.paths);
	}
	assert.equal(installs, 1);
	assert.deepEqual((await listCores(options)).filter(core => core.installed).map(core => core.id).sort(), chips.sort());
});

test('removing one core retains its siblings and cached reactivation is offline', { skip: !windows }, async t => {
	const options = fixture(t), { paths } = options;
	let installs = 0;
	fakeProcesses(t, (command, args) => {
		if (command !== process.execPath) return version(command, args);
		assert.deepEqual(args.slice(1), ['--install', '--chip=esp32c3']);
		installed(paths, false);
		file(compilerFile(paths, 'esp32c3'));
		file(join(paths.envRoot, 'tools/tools/esp-rom-elfs/20241011', firmwareCore('esp32c3').romFile));
		installs++;
		return 'installed';
	});
	await installCore('esp32c3', options);
	const current = async id => (await listCores(options)).find(c => c.id === id);
	const plan = await removeCore('esp32c3', options);
	assert.deepEqual(plan.shared, ['esp32s3']);
	assert.equal(plan.bytes, 0);
	assert.equal((await current('esp32c3')).installed, true);
	const removal = await removeCore('esp32c3', { ...options, yes: true });
	assert.equal(removal.changed, true);
	assert.equal((await current('esp32c3')).installed, false);
	assert.equal((await current('esp32s3')).installed, true);
	assert.equal((await removeCore('esp32c3', { ...options, yes: true })).changed, false);
	const restored = await installCore('esp32c3', { ...options, offline: true });
	assert.equal(restored.reused, true);
	assert.equal(restored.activated, true);
	assert.equal((await current('esp32c3')).installed, true);
	assert.equal(installs, 1);
});

test('Teensy is standalone, checked before extraction, and can be reenabled offline', { skip: !windows }, async t => {
	const options = fixture(t);
	const paths = teensyPaths(options.environment);
	const calls = fakeProcesses(t, (command, args) => {
		assert.equal(command, join(paths.packages, 'tools/arm/bin/arm-none-eabi-gcc.exe'));
		return args[0] === '-dumpmachine' ? 'arm-none-eabi' : TEENSY_VERSIONS.gcc;
	});
	const nxp = async () => (await listCores(options)).find(core => core.id === 'imxrt1062');
	assert.equal((await nxp()).installed, false);
	assert.notEqual((await nxp()).toolchainId, toolchainId);
	await assert.rejects(installCore('imxrt1062', { ...options, offline: true }), { diagnosticCode: 'SIL1501' });
	assert.equal(existsSync(options.environment.SILICTS_HOME), false);
	file(join(paths.downloads, 'teensy-package-' + TEENSY_VERSIONS.sdk + '.tar.zst'), 'not a PJRC archive');
	await assert.rejects(installCore('imxrt1062', options), /Invalid PJRC archive size/);
	assert.equal(existsSync(paths.packages), false);
	assert.equal(calls.callCount(), 0);
	file(join(paths.packages, '.silicts-teensy.json'), JSON.stringify({ toolchainId: teensyToolchainId, versions: TEENSY_VERSIONS }) + '\n');
	for (const name of ['gcc', 'g++', 'gcc-ar', 'objcopy', 'objdump', 'nm', 'size'])
		file(join(paths.packages, 'tools/arm/bin/arm-none-eabi-' + name + '.exe'));
	for (const name of ['Arduino.h', 'startup.c', 'imxrt1062_t41.ld'])
		file(join(paths.packages, 'avr/cores/teensy4', name));
	const tools = await ensureTeensyTools({ ...options, readOnly: true });
	assert.equal(tools.upload, undefined);
	assert.equal(tools.serialBackend, 'windows');
	assert.equal((await nxp()).installed, true);
	assert.equal(calls.callCount(), 0);
	const doctor = await deviceReadiness({ ...options, chip: 'imxrt1062' });
	assert.equal(doctor.ready, true, doctor.message);
	assert.equal((await removeCore('imxrt1062', options)).dryRun, true);
	assert.equal((await nxp()).installed, true);
	assert.equal((await removeCore('imxrt1062', { ...options, yes: true })).changed, true);
	assert.equal((await nxp()).installed, false);
	assert.equal(existsSync(tools.gcc), true);
	assert.equal((await installCore('imxrt1062', { ...options, offline: true })).activated, true);
	assert.equal((await nxp()).installed, true);
	assert.equal(existsSync(options.paths.packages), false);
	assert.equal(existsSync(options.paths.envRoot), false);
	file(join(paths.packages, '.silicts-teensy.json'), 'wrong');
	await assert.rejects(installCore('imxrt1062', options), /Unexpected Teensy package identity/);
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

function mockInstall(t, options) {
	return fakeProcesses(t, (command, args) => {
		if (command !== process.execPath) return version(command, args);
		installed(options.paths, false);
		return 'installed';
	});
}

test('update plans are read-only and apply only the engine pin, respecting offline and cancellation', { skip: !windows }, async t => {
	const options = fixture(t);
	const calls = mockInstall(t, options);
	const plan = await updateCore('esp32s3', options);
	assert.equal(plan.version, ESP_VERSIONS.idf);
	assert.equal(plan.dryRun, true);
	assert.equal(plan.changed, false);
	assert.equal((await removeCore('esp32s3', options)).bytes, 0);
	assert.equal((await cleanCache({ ...options, yes: true })).bytes, 0);
	for (const action of [updateCore, removeCore]) {
		await assert.rejects(action('../bad', options), { diagnosticCode: 'SIL1500' });
		await assert.rejects(action('esp32s3', { ...options, yes: true, signal: AbortSignal.abort() }), { name: 'AbortError' });
	}
	await assert.rejects(updateCore('esp32s3', { ...options, yes: true, offline: true }), { diagnosticCode: 'SIL1501' });
	assert.equal(calls.callCount(), 0);
	assert.equal(existsSync(options.environment.SILICTS_HOME), false);
	const result = await updateCore('esp32s3', { ...options, yes: true });
	assert.equal(result.changed, true);
	assert.equal(result.installed, true);
	const reused = await updateCore('esp32s3', { ...options, yes: true, offline: true });
	assert.equal(reused.changed, false);
	assert.equal(reused.versions.compiler, ESP_VERSIONS.gcc);
	assert.equal(calls.calls.filter(({ arguments: [command] }) => command === process.execPath).length, 1);
});

test('remove only deletes freshly installed compiler trees after confirmation and preserves user data', { skip: !windows }, async t => {
	const options = fixture(t);
	mockInstall(t, options);
	await installCore('esp32s3', options);
	const { packages, envRoot, downloads, build, vendorRoot, llvm } = options.paths;
	const untouched = [join(packages, 'notes'), join(envRoot, 'cargo/credentials.toml'), join(downloads, 'foreign'),
		join(build, 'project.o'), join(vendorRoot, 'lvgl.c')];
	for (const name of untouched) file(name);
	const plan = await removeCore('esp32s3', options);
	assert.equal(plan.installed, true);
	assert.equal(plan.changed, false);
	assert.equal(plan.dryRun, true);
	assert.ok(plan.bytes > 0);
	assert.match(plan.message, /all checkouts/);
	const result = await removeCore('esp32s3', { ...options, yes: true });
	assert.equal(result.changed, true);
	assert.equal(result.installed, false);
	assert.equal(result.bytes, plan.bytes);
	assert.equal(existsSync(join(packages, 'rust/esp')), false);
	assert.equal(existsSync(join(llvm, 'esp-clang')), false);
	for (const name of [...untouched, join(packages, 'esp-idf/tools/idf.py')]) assert.equal(readFileSync(name, 'utf8'), 'fixture only');
	assert.equal((await listCores(options))[0].installed, false);
	assert.equal((await removeCore('esp32s3', { ...options, yes: true })).changed, false);
	assert.equal((await installCore('esp32s3', options)).installed, true);
});

test('removal refuses imported, activated, changed, unowned, linked or busy tools', { skip: !windows }, async t => {
	const options = { ...fixture(t), yes: true };
	mockInstall(t, options);
	await installCore('esp32s3', options);
	const { packages, envRoot, build, selection, llvm } = options.paths;
	const remove = () => removeCore('esp32s3', options);
	for (const [name, error] of [[selection, /activated/], [join(envRoot, 'use-test.lock'), /in use/],
		[join(dirname(build), 'other/firmware-cargo.lock'), /active firmware/], [join(envRoot, 'setup.lock'), /locked/],
		[join(llvm, 'esp-clang/my-file'), /changed/]]) {
		file(name);
		await assert.rejects(remove(), error);
		assert.equal(readFileSync(name, 'utf8'), 'fixture only');
		unlinkSync(name);
	}
	await withCoreUse({ paths: options.paths, python: 'mock' }, () => assert.rejects(remove(), /in use/));
	const cargo = join(packages, 'rust/esp/bin/cargo.exe');
	file(cargo, 'same length!');
	await assert.rejects(remove(), /changed/);
	file(cargo);
	const copy = join(llvm, 'esp-clang/bin/copy');
	linkSync(cargo, copy);
	await assert.rejects(remove(), /links/);
	unlinkSync(copy);
	assert.equal(readFileSync(cargo, 'utf8'), 'fixture only');
	const legacy = { ...fixture(t), yes: true };
	installed(legacy.paths, false);
	await assert.rejects(removeCore('esp32s3', legacy), /No installation receipt/);
	installed(legacy.paths, true);
	await assert.rejects(removeCore('esp32s3', legacy), /imported/);
	assert.equal((await listCores(legacy))[0].installed, true);
});

test('an interrupted second compiler move restores the original pair and receipt', { skip: !windows }, async t => {
	const options = fixture(t);
	mockInstall(t, options);
	await installCore('esp32s3', options);
	const original = fs.renameSync;
	const moved = t.mock.method(fs, 'renameSync', (source, dest) => {
		if (source === join(options.paths.llvm, 'esp-clang')) throw new Error('move failed');
		original(source, dest);
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(removeCore('esp32s3', { ...options, yes: true }), /move failed/);
		assert.equal(moved.mock.callCount(), 3);
	} finally {
		moved.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal((await listCores(options))[0].installed, true);
	assert.ok((await removeCore('esp32s3', options)).bytes > 0);
});

test('cache cleanup checks pins and locks, rejects linked paths, and preserves other downloads', { skip: !windows }, async t => {
	const options = fixture(t);
	fakeProcesses(t, () => assert.fail('unexpected program'));
	const { downloads, envRoot } = options.paths;
	const archive = join(downloads, 'rust-' + ESP_VERSIONS.rust + '.zip');
	const userFile = join(downloads, 'personal.zip');
	const lock = join(envRoot, 'setup.lock');
	const apply = () => cleanCache({ ...options, yes: true });
	file(archive, 'archive');
	file(userFile);
	await assert.rejects(apply(), /checksum/);
	const realDigest = crypto.Hash.prototype.digest;
	const fixtureHash = crypto.createHash('sha256').update('archive').digest('hex');
	t.mock.method(crypto.Hash.prototype, 'digest', function (...args) {
		const value = realDigest.apply(this, args);
		return value === fixtureHash ? ESP_ARCHIVES.rust : value;
	});
	const plan = await cleanCache(options);
	assert.deepEqual(plan.files, [archive]);
	assert.equal(plan.bytes, 7);
	assert.equal(plan.changed, false);
	file(lock);
	await assert.rejects(apply(), /locked/);
	unlinkSync(lock);
	await withCoreUse({ paths: options.paths, python: 'mock' }, () => assert.rejects(apply(), /in use/));
	assert.equal(readFileSync(archive, 'utf8'), 'archive');
	assert.equal((await apply()).changed, true);
	assert.equal(existsSync(archive), false);
	assert.equal(readFileSync(userFile, 'utf8'), 'fixture only');
	linkSync(userFile, archive);
	await assert.rejects(apply(), /links/);
	assert.equal(readFileSync(userFile, 'utf8'), 'fixture only');
	const linked = fixture(t);
	mkdirSync(dirname(linked.paths.downloads), { recursive: true });
	symlinkSync(downloads, linked.paths.downloads, 'junction');
	await assert.rejects(cleanCache({ ...linked, yes: true }), /directory without links/);
	assert.equal(readFileSync(userFile, 'utf8'), 'fixture only');
});

test('device doctor checks setup paths and actual versions without installing or contacting a board', { skip: !windows }, async t => {
	const options = fixture(t);
	let bad = false;
	const calls = fakeProcesses(t, (command, args) => {
		assert.notEqual(command, process.execPath);
		return bad && basename(command) === 'clang.exe' ? 'wrong' : version(command, args);
	});
	const empty = await deviceReadiness(options);
	assert.equal(empty.ready, false);
	assert.match(empty.hint, /python, git, tar/);
	assert.equal(calls.callCount(), 0);
	assert.equal(existsSync(options.environment.SILICTS_HOME), false);
	installed(options.paths);
	const report = await deviceReadiness(options);
	assert.equal(report.ready, true);
	assert.equal(report.versions.compiler, ESP_VERSIONS.gcc);
	assert.equal(existsSync(options.paths.temp), false);
	bad = true;
	const invalid = await deviceReadiness(options);
	assert.equal(invalid.ready, false);
	assert.match(invalid.message, /Expected clang/);
	await assert.rejects(deviceReadiness({ ...options, signal: AbortSignal.abort() }), { name: 'AbortError' });
});
