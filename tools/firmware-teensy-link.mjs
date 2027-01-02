// SilicTS native Teensy 4.1 build. MIT licensed.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { checkDirectory } from './managed-maintenance.mjs';
import { teensyToolchainId } from './setup-teensy.mjs';

// PJRC boards.txt and platform.txt, Teensy 4.1, 600 MHz, USB Serial, Faster.
// Use the bundled linker script and hard-float multilib for every translation unit.
const cpu = ['-mthumb', '-mcpu=cortex-m7', '-mfloat-abi=hard', '-mfpu=fpv5-d16'];
const optimize = '-O2';
const common = ['-c', optimize, '-g', '-Wall', '-ffunction-sections', '-fdata-sections', '-nostdlib', ...cpu,
	'-D__IMXRT1062__', '-DTEENSYDUINO=160', '-DARDUINO=10819', '-DARDUINO_TEENSY41',
	'-DF_CPU=600000000', '-DUSB_SERIAL', '-DLAYOUT_US_ENGLISH'];
const cpp = ['-std=gnu++17', '-fno-exceptions', '-fpermissive', '-fno-rtti', '-fno-threadsafe-statics',
	'-felide-constructors', '-Wno-error=narrowing', '-Wno-psabi', '-Wno-maybe-uninitialized'];
const assembly = ['-x', 'assembler-with-cpp'];

function run(command, args, cwd, env, signal) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { cwd, env, signal, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
		let output = '', failure;
		for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output = (output + data).slice(-8192); });
		child.on('error', error => { failure = error; });
		child.on('close', code => {
			if (failure) reject(failure);
			else if (code) reject(new Error(basename(command) + ' failed (' + code + ')\n' + output.trim()));
			else if (code === null) reject(new Error(basename(command) + ' terminated'));
			else resolve();
		});
	});
}

function compile(tools, source, object, cwd, env, signal) {
	const kind = extname(source);
	const flags = kind === '.cpp' ? cpp : kind === '.S' ? assembly : [];
	return run(kind === '.cpp' ? tools.gxx : tools.gcc, [...common, ...flags,
		'-ffile-prefix-map=' + tools.coreDir + '=teensy4', '-ffile-prefix-map=' + cwd + '=.',
		'-I', tools.coreDir, source, '-o', object], cwd, env, signal);
}

const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');

function coreInputs(directory) {
	// No project headers or generated sketch code enter the shared archive.
	const paths = [];
	for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
		if (entry.isDirectory()) continue;
		if (!entry.isFile()) throw new Error('Unexpected link or special file in Teensy core: ' + entry.name);
		paths.push(relative(directory, join(entry.parentPath, entry.name)));
	}
	paths.sort();
	const sources = paths.filter(name => dirname(name) === '.' && /\.(c|cpp|S)$/.test(name));
	if (!sources.includes('main.cpp') || !sources.includes('startup.c')) throw new Error('Incomplete PJRC Teensy core');
	const files = paths.map(name => [name, digest(join(directory, name))]);
	const key = createHash('sha256').update(JSON.stringify([1, teensyToolchainId, common, cpp, assembly, files])).digest('hex');
	return { sources, key };
}

async function coreArchive(tools, env, signal) {
	const base = resolve(tools.paths.build);
	const { sources, key } = coreInputs(tools.coreDir);
	const cache = join(base, 'core-' + key.slice(0, 24));
	const archive = join(cache, 'core.a');
	function cached() {
		checkDirectory(cache);
		if (!lstatSync(cache, { throwIfNoEntry: false })) return false;
		const receipt = join(cache, 'sha256');
		for (const file of [archive, receipt]) {
			const info = lstatSync(file, { throwIfNoEntry: false });
			if (!info?.isFile() || info.nlink !== 1) throw new Error('Invalid Teensy core cache entry: ' + file);
		}
		if (readFileSync(receipt, 'utf8') !== key + ' ' + digest(archive))
			throw new Error('Cached Teensy core changed. Remove the damaged entry at ' + cache);
		return true;
	}
	if (cached()) return archive;
	await mkdir(base, { recursive: true });
	const stage = await mkdtemp(join(base, '.core-'));
	try {
		// Keep object names short for Windows. Wait for every compiler to finish
		// before discarding this invocation's staging area on errors or cancellation.
		let next = 0, failure;
		async function worker() {
			while (!failure && next < sources.length) {
				const file = sources[next++];
				try { await compile(tools, join(tools.coreDir, file), file + '.o', stage, env, signal); }
				catch (error) { failure ??= error; }
			}
		}
		await Promise.all(Array.from({ length: Math.min(6, availableParallelism()) }, worker));
		if (failure) throw failure;
		const result = join(stage, 'result');
		await mkdir(result);
		await run(tools.ar, ['rcsD', 'result/core.a', ...sources.map(file => file + '.o')], stage, env, signal);
		await writeFile(join(result, 'sha256'), key + ' ' + digest(join(result, 'core.a')), { flag: 'wx' });
		signal?.throwIfAborted();
		try { await rename(result, cache); }
		catch (error) { if (!cached()) throw error; } // A concurrent build may have published first.
		return archive;
	} finally {
		if (dirname(stage) === base) await rm(stage, { recursive: true, force: true, maxRetries: 3 });
	}
}

export async function linkTeensy({ tools, outputDir, source, signal }) {
	signal?.throwIfAborted();
	if (tools?.coreId !== 'imxrt1062' || typeof source !== 'string' || !source.trim())
		throw new Error('Expected a Teensy 4.1 toolchain and generated C++ application');
	const output = resolve(outputDir);
	checkDirectory(output);
	await mkdir(output, { recursive: true });
	const env = { ...tools.env, SOURCE_DATE_EPOCH: '0' };
	// Do not allow an unrelated development shell to alter PJRC core headers or libraries.
	for (const key of Object.keys(env)) {
		if (/^(CPATH|C_INCLUDE_PATH|CPLUS_INCLUDE_PATH|GCC_EXEC_PREFIX|COMPILER_PATH|LIBRARY_PATH|DEPENDENCIES_OUTPUT)$/i.test(key)) delete env[key];
	}
	const stage = await mkdtemp(join(output, '.teensy-'));
	try {
		await writeFile(join(stage, 'application.cpp'), '#include <Arduino.h>\n' + source + '\n', { flag: 'wx' });
		await compile(tools, 'application.cpp', 'application.o', stage, env, signal);
		const archive = await coreArchive(tools, env, signal);
		await run(tools.gcc, [optimize, '-Wl,--gc-sections,--relax,--no-warn-rwx-segments',
			'-T', join(tools.coreDir, 'imxrt1062_t41.ld'), ...cpu, '-o', 'firmware.elf',
			'application.o', archive, '-larm_cortexM7lfsp_math', '-lm', '-lstdc++'], stage, env, signal);
		await run(tools.objcopy, ['-O', 'ihex', '-R', '.eeprom', 'firmware.elf', 'firmware.hex'], stage, env, signal);
		signal?.throwIfAborted();
		const elf = join(output, 'firmware.elf'), hex = join(output, 'firmware.hex');
		await rename(join(stage, 'firmware.elf'), elf);
		await rename(join(stage, 'firmware.hex'), hex);
		return { elf, hex };
	} finally {
		if (dirname(stage) === output) await rm(stage, { recursive: true, force: true, maxRetries: 3 });
	}
}
