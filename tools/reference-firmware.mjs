#!/usr/bin/env node
// SilicTS C and C++ benchmark reference firmware. Project license not selected.
// Builds one port from examples/benchmark/floors as a minimal ESP-IDF
// application with the settings of a headless speed image. It never flashes.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, open, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { ensureEspTools } from './setup-esp.mjs';
import { firmwareBoard, firmwareConsole } from './firmware-boards.mjs';
import { firmwareBoardSdkconfig, firmwareHeapCmake, mergeFirmwareSdkconfig, validateFirmwareBuildConfig,
	validateFirmwareHeapCommands, validateFirmwareMemoryConfig } from './firmware-config.mjs';
import { firmwareCxxPolicy, firmwareCxxSdkconfig, validateFirmwareCxxConfig } from './firmware-cxx.mjs';
import { firmwareFlashLayout, validateFirmwarePartitionLayout } from './firmware-layout.mjs';
import { resolveFirmwareOptions } from './firmware-options.mjs';
import { firmwareMacroPrefixCmake, firmwarePathPrefixes } from './firmware-paths.mjs';
import { assertFirmwareOutputPath, prepareFirmwareDirectory } from './firmware-validation.mjs';
import { validateFirmwareImageHash, validateFirmwareImageIntegrityConfig } from './firmware-package-policy.mjs';
import { parseReferenceId, referenceId, referenceSuite, referenceSuites, referenceVariantNames } from './board-kit-references.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const floors = join(root, 'examples', 'benchmark', 'floors');
const startup = join(root, 'platforms', 'esp32s3', 'reference', 'reference_main.c');
const layout = firmwareFlashLayout('reference-3m');
export const REFERENCE_FORMAT = 'silicts-reference-v1';
// The component list of a headless image, so Kconfig resolves the same options.
const components = ['esp_driver_gpio', 'esp_driver_i2c', 'esp_driver_spi', 'esp_driver_uart',
	'esp_driver_usb_serial_jtag', 'esp_partition', 'esp_psram', 'esp_timer', 'pthread', 'vfs'];
const files = { bootloader: 'bootloader.bin', partitions: 'partition-table.bin', application: 'firmware.bin',
	merged: 'firmware-merged.bin', elf: 'firmware.elf', sdkconfig: 'sdkconfig.json' };
const integrity = { imageIntegrity: 'bootloader-sha256' };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const slashes = path => path.replaceAll('\\', '/');
const quote = path => JSON.stringify(slashes(path));

function run(command, args, options = {}) {
	const { capture, ...rest } = options;
	const result = spawnSync(command, args, { cwd: root, windowsHide: true, encoding: 'utf8', maxBuffer: 64 << 20,
		stdio: ['ignore', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'], ...rest });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(basename(command) + ' failed (' + result.status + '): ' + (result.stderr ?? ''));
	return result.stdout;
}

export function referenceFlags(name, variant) {
	const { source, defines, cxx } = referenceSuite(name, variant);
	// ESP-IDF headers use the asm keyword, so select the GNU dialects.
	return ['-std=' + (source === '.cpp' ? cxx : 'c11').replace('c', 'gnu'), '-O2', '-fwrapv', '-ffp-contract=off',
		...defines.map(define => '-D' + define), '-Dapp_main=reference_app_main'];
}

/** SHA-256 of the startup file, the entry and every port file that it includes. */
export async function referenceSources(name, variant) {
	const load = async file => (await readFile(file, 'utf8')).replaceAll('\r\n', '\n');
	const found = new Map([[basename(startup), sha256(await load(startup))]]);
	const pending = [name + referenceSuite(name, variant).source];
	while (pending.length) {
		const file = pending.pop();
		if (found.has(file)) continue;
		const text = await load(join(floors, file));
		found.set(file, sha256(text));
		for (const [, include] of text.matchAll(/^\s*#include "([\w-]+\.(?:h|hpp|inc))"/gm))
			if (!/^(?:esp_timer|sdkconfig)\.h$/.test(include)) pending.push(include);
	}
	return Object.fromEntries([...found].sort(([a], [b]) => a < b ? -1 : 1));
}

// GCC applies the last of several -O or -std flags. Read them from the actual
// compile command instead of trusting the generated CMake file.
export function checkReferenceCommand(command, expected) {
	const flags = command.match(/(?:"[^"]*"|\S)+/g) ?? [];
	const last = pattern => flags.filter(flag => pattern.test(flag)).at(-1);
	const [standard, ...others] = expected;
	const valid = last(/^-std=/) === standard && last(/^-O/) === '-O2' && last(/^-f(?:no-)?wrapv$/) === '-fwrapv' &&
		last(/^-ffp-contract=/) === '-ffp-contract=off' && others.every(flag => flags.includes(flag)) &&
		!flags.some(flag => /^-(?:Ofast|ffast-math|funsafe-math-optimizations|flto.*|fsanitize.*)$/.test(flag)) &&
		flags.some(flag => flag === '-DVARY_DOUBLE_COUNTERS') === expected.includes('-DVARY_DOUBLE_COUNTERS');
	if (!valid) throw new Error('Reference compile command disagrees with its recorded flags');
}

function checkConfig(config, board, buildOptions) {
	validateFirmwareMemoryConfig(config, board);
	validateFirmwareCxxConfig(config, firmwareCxxPolicy(), {});
	validateFirmwareBuildConfig(config, board, firmwareConsole('usb', board), buildOptions);
	validateFirmwareImageIntegrityConfig(config, integrity);
}

async function writeProject(project, name, variant, board, buildOptions) {
	const main = join(project, 'main'), source = join(floors, name + referenceSuite(name, variant).source);
	const platform = join(root, 'platforms', 'esp32s3');
	await mkdir(main, { recursive: true });
	const defaults = [firmwareCxxSdkconfig(firmwareCxxPolicy()), firmwareBoardSdkconfig(board, firmwareConsole('usb', board), buildOptions)]
		.reduce(mergeFirmwareSdkconfig, await readFile(join(platform, 'sdkconfig.defaults'), 'utf8'));
	// Resolve the configuration from the defaults every time.
	await unlink(join(project, 'sdkconfig')).catch(error => { if (error.code !== 'ENOENT') throw error; });
	await writeFile(join(project, 'sdkconfig.defaults'), defaults);
	await copyFile(join(platform, 'partitions.csv'), join(project, 'partitions.csv'));
	await copyFile(join(platform, 'main', 'Kconfig.projbuild'), join(main, 'Kconfig.projbuild'));
	await writeFile(join(project, 'CMakeLists.txt'), '# SilicTS generated reference project.\ncmake_minimum_required(VERSION 3.16)\n' +
		'set(COMPONENTS main)\ninclude($ENV{IDF_PATH}/tools/cmake/project.cmake)\n' +
		firmwareMacroPrefixCmake(firmwarePathPrefixes()) + 'project(silicts_reference)\n' + firmwareHeapCmake(buildOptions.performance));
	// Source options follow the component options, so they win.
	await writeFile(join(main, 'CMakeLists.txt'), '# SilicTS generated reference component.\nidf_component_register(SRCS\n' +
		[startup, join(platform, 'main', 'uvm_console.c'), source].map(quote).join('\n') +
		'\nINCLUDE_DIRS ' + quote(join(platform, 'main')) + '\nREQUIRES ' + components.join(' ') + ')\n' +
		'set_source_files_properties(' + quote(source) + ' PROPERTIES COMPILE_OPTIONS ' +
		JSON.stringify(referenceFlags(name, variant).join(';')) + ')\n');
	return source;
}

export async function buildReference({ name, variant, output, work, target = 'ES3C28P', setup = false, jobs = 4 }) {
	const id = referenceId(name, variant), board = firmwareBoard(target);
	const directory = resolve(output ?? join(root, 'out', 'reference', id));
	// All images share one ESP-IDF build tree. Only the main component differs.
	const shared = resolve(work ?? join(dirname(directory), 'build-reference'));
	const tools = await ensureEspTools({ setup });
	const buildOptions = resolveFirmwareOptions({ console: 'usb', performanceProfile: 'speed' }, board);
	const locks = [];
	try {
		for (const folder of [directory, shared]) {
			await prepareFirmwareDirectory(folder);
			const path = join(folder, '.build.lock');
			const handle = await open(path, 'wx').catch(error => {
				if (error.code === 'EEXIST') throw new Error('Reference output is locked: ' + folder);
				throw error;
			});
			locks.push({ handle, path });
			await handle.writeFile(String(process.pid));
		}
		const manifestFile = join(directory, 'firmware.json');
		// A failed rebuild must not leave an older manifest behind.
		await unlink(manifestFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
		const sources = await referenceSources(name, variant);
		const project = join(shared, 'project'), build = join(shared, 'build');
		const source = await writeProject(project, name, variant, board, buildOptions);
		const env = { ...tools.env, IDF_COMPONENT_MANAGER: '0' };
		run(tools.cmake, ['-S', project, '-B', build, '-G', 'Ninja', '-DIDF_TARGET=esp32s3', '-DCMAKE_EXPORT_COMPILE_COMMANDS=ON',
			'-DPYTHON=' + tools.python, '-DCMAKE_MAKE_PROGRAM=' + tools.ninja], { env });
		const configFile = join(build, 'config', 'sdkconfig.json');
		checkConfig(JSON.parse(await readFile(configFile, 'utf8')), board, buildOptions);
		const commands = JSON.parse(await readFile(join(build, 'compile_commands.json'), 'utf8'));
		validateFirmwareHeapCommands(commands, buildOptions.performance);
		const entries = commands.filter(entry => slashes(resolve(entry.file)) === slashes(source));
		if (entries.length !== 1) throw new Error('Expected one compile command for the reference source');
		const flags = referenceFlags(name, variant);
		checkReferenceCommand(entries[0].command, flags);
		run(tools.cmake, ['--build', build, '--parallel', String(jobs)], { env });
		const place = (from, to) => copyFile(join(build, ...from), join(directory, to));
		await place(['bootloader', 'bootloader.bin'], files.bootloader);
		await place(['partition_table', 'partition-table.bin'], files.partitions);
		await place(['silicts_reference.bin'], files.application);
		await place(['silicts_reference.elf'], files.elf);
		await place(['config', 'sdkconfig.json'], files.sdkconfig);
		const offset = value => '0x' + value.toString(16);
		const flashFiles = [[0, files.bootloader], [0x8000, files.partitions], [layout.applicationOffset, files.application]]
			.map(([at, file]) => ({ offset: offset(at), file }));
		run(tools.python, ['-m', 'esptool', '--chip', 'esp32s3', 'merge_bin', '-o', join(directory, files.merged), '--flash_mode', 'keep',
			'--flash_freq', 'keep', '--flash_size', 'keep', ...flashFiles.flatMap(item => [item.offset, join(directory, item.file)])],
			{ env: tools.env, capture: true });
		if (!isDeepStrictEqual(sources, await referenceSources(name, variant))) throw new Error('Reference sources changed during the build');
		const hashes = {};
		for (const file of Object.values(files)) hashes[file] = sha256(await readFile(join(directory, file)));
		const manifest = { format: REFERENCE_FORMAT, id, suite: name, variant, target: board.id, flashLayout: layout.name,
			flashSizeMiB: board.firmware.flashSizeMiB, externalAssetBytes: 0, console: firmwareConsole('usb', board), idf: '5.5.1',
			compiler: run(tools.gcc, ['-dumpfullversion'], { env: tools.env, capture: true }).trim(), flags, buildOptions, sources,
			applicationBytes: (await stat(join(directory, files.application))).size, sha256: hashes, flashFiles };
		await writeFile(manifestFile, JSON.stringify(manifest, null, '\t') + '\n');
		await verifyReference(directory);
		return { directory, manifest };
	} finally {
		for (const { handle, path } of locks.reverse()) { await handle.close(); await unlink(path); }
	}
}

/** Check a finished image against its manifest, the sources and the speed profile. */
export async function verifyReference(directory) {
	directory = resolve(directory);
	const read = async name => {
		const file = join(directory, name);
		await assertFirmwareOutputPath(directory, file);
		return readFile(file);
	};
	const manifest = JSON.parse(await read('firmware.json'));
	const { name, variant } = parseReferenceId(manifest.id);
	const board = firmwareBoard(manifest.target);
	const buildOptions = resolveFirmwareOptions({ console: 'usb', performanceProfile: 'speed' }, board);
	if (manifest.format !== REFERENCE_FORMAT || manifest.suite !== name || manifest.variant !== variant ||
		manifest.flashLayout !== layout.name || manifest.flashSizeMiB !== board.firmware.flashSizeMiB ||
		!isDeepStrictEqual(manifest.flags, referenceFlags(name, variant)) ||
		!isDeepStrictEqual(manifest.console, firmwareConsole('usb', board)) ||
		!isDeepStrictEqual(manifest.buildOptions, buildOptions)) throw new Error('Invalid reference firmware manifest');
	if (!isDeepStrictEqual(manifest.sources, await referenceSources(name, variant)))
		throw new Error('Reference image differs from its sources. Build it again.');
	if (!isDeepStrictEqual(Object.keys(manifest.sha256 ?? {}).sort(), Object.values(files).sort()))
		throw new Error('Incomplete reference firmware digests');
	for (const [file, digest] of Object.entries(manifest.sha256))
		if (sha256(await read(file)) !== digest) throw new Error('Reference file changed after the build: ' + file);
	checkConfig(JSON.parse(await read(files.sdkconfig)), board, buildOptions);
	const application = await read(files.application);
	validateFirmwareImageHash(application, integrity);
	if (application.length !== manifest.applicationBytes || application.length > layout.applicationBytes)
		throw new Error('Invalid reference application size');
	validateFirmwarePartitionLayout(await read(files.partitions), layout.name, [], board.firmware.flashSizeMiB * 1024 * 1024);
	return { mode: 'reference', id: manifest.id, target: board.id, console: manifest.console, manifest };
}

/** Every option that both images resolve must have the same value. */
export async function compareReferenceConfig(reference, firmware) {
	const load = async file => JSON.parse(await readFile(file, 'utf8'));
	const a = await load(join(resolve(reference), files.sdkconfig));
	const b = await load(join(resolve(firmware), 'build', 'config', 'sdkconfig.json'));
	const different = Object.keys(a).filter(key => Object.hasOwn(b, key) && !isDeepStrictEqual(a[key], b[key]));
	const single = [...Object.keys(a).filter(key => !Object.hasOwn(b, key)), ...Object.keys(b).filter(key => !Object.hasOwn(a, key))];
	if (different.length || single.length) throw new Error('Reference and application settings differ: ' + [...different, ...single].join(', '));
	return Object.keys(a).length;
}

async function main() {
	const { positionals: [command, ...rest], values } = parseArgs({ allowPositionals: true, options: {
		output: { type: 'string', short: 'o' }, work: { type: 'string' }, target: { type: 'string' }, like: { type: 'string' },
		setup: { type: 'boolean' }, jobs: { type: 'string' },
	} });
	if (command === 'build') {
		const pinned = Object.keys(referenceSuites).flatMap(name => referenceVariantNames(name).map(variant => name + '-' + variant));
		const ids = rest.length ? rest : pinned;
		const jobs = Number(values.jobs ?? 4);
		if (!Number.isInteger(jobs) || jobs < 1 || jobs > 32) throw new Error('--jobs must be within 1..32');
		if (values.output && ids.length !== 1) throw new Error('--output needs exactly one reference');
		const images = [];
		for (const id of ids) {
			const { directory, manifest } = await buildReference({ ...parseReferenceId(id), output: values.output, work: values.work,
				target: values.target, setup: values.setup, jobs });
			if (values.like) await compareReferenceConfig(directory, values.like);
			images.push({ id, directory: basename(directory), flags: manifest.flags, compiler: manifest.compiler,
				applicationBytes: manifest.applicationBytes, sources: manifest.sources, sha256: manifest.sha256 });
			console.log('Built ' + id + ' (' + manifest.applicationBytes + ' bytes). No device was flashed.');
		}
		if (values.output) return;
		const file = join(root, 'out', 'reference', 'manifest.json');
		const earlier = await readFile(file, 'utf8').then(JSON.parse, () => ({ images: [] }));
		const merged = [...earlier.images.filter(image => !ids.includes(image.id)), ...images].sort((a, b) => a.id < b.id ? -1 : 1);
		await writeFile(file, JSON.stringify({ format: REFERENCE_FORMAT, target: values.target ?? 'ES3C28P', images: merged }, null, '\t') + '\n');
		return;
	}
	if (command === 'verify' && rest.length) {
		for (const directory of rest) {
			const { id } = await verifyReference(directory);
			const options = values.like ? await compareReferenceConfig(directory, values.like) : null;
			console.log('Verified ' + id + (options ? ' with ' + options + ' identical ESP-IDF options' : ''));
		}
		return;
	}
	throw new Error('Usage: node tools/reference-firmware.mjs build [SUITE-VARIANT ...] [-o DIR] [--work DIR] [--like FIRMWARE] | verify DIR ... [--like FIRMWARE]');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
