// SilicTS Windows x64 Teensy 4.1 toolchain. MIT licensed.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, lstatSync, readFileSync } from 'node:fs';
import { link, mkdir, mkdtemp, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { userDirectories } from './toolchain-paths.mjs';
import { checkDirectory } from './managed-maintenance.mjs';

// PJRC's package index at https://www.pjrc.com/teensy/package_teensy_index.json.
// Pin the SDK, the matching x86_64-mingw32 compiler, and PJRC's Windows
// post-compile tools. No installer, driver setup or board reset is run here.
export const TEENSY_VERSIONS = Object.freeze({ sdk: '1.62.0', gcc: '15.2.1' });
const archives = [
	['teensy-package-1.62.0.tar.zst', 26982596, '472d0a66708e366bf447c7870032edc549a496d671d651d51e2d3c3f28baffb9'],
	['teensy-compile-15.2.1-windows_x86_64.tar.zst', 44119206, '2fd6b810323592a374bba554bb4d39d7a023eab2dfb5f6de0456e7eee88354ef'],
	['teensy-tools-1.62.0-windows.tar.zst', 5873024, '2c921b72dd6ead5a5541ed1d51db8f8689afc5a78668946a29d1dcf0a27678ec'],
];
const root = resolve(import.meta.dirname, '..');
const hash = text => createHash('sha256').update(text).digest('hex');
export const teensyToolchainId = hash(JSON.stringify(archives));
const receipt = JSON.stringify({ toolchainId: teensyToolchainId, versions: TEENSY_VERSIONS }) + '\n';
export const teensySupported = process.platform === 'win32' && process.arch === 'x64';
export function supportsTeensyTools(core) {
	return core?.platform === 'teensy' && core.toolchain === 'teensy' && core.id === 'imxrt1062';
}

export function teensyPaths(environment = process.env) {
	const { data, cache } = userDirectories(environment);
	const key = 'teensy-' + TEENSY_VERSIONS.sdk + '-gcc-' + TEENSY_VERSIONS.gcc + '-win32-x64';
	return { key, toolchainId: teensyToolchainId, packages: join(data, 'packages', key), downloads: join(cache, 'downloads', key),
		envRoot: join(data, 'environments', key), build: join(cache, 'build', key, hash(root.toLowerCase()).slice(0, 16)) };
}

async function run(command, args, env, signal) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { env, signal, timeout: 10 * 60 * 1000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
		let output = '';
		for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output = (output + chunk).slice(-4096); });
		child.on('error', reject);
		child.on('close', code => code === 0 ? resolve(output.trim()) : reject(new Error(command + ' failed. ' + output)));
	});
}

async function verifyArchive(file, bytes, sha256, signal) {
	const info = lstatSync(file);
	if (!info.isFile() || info.size !== bytes) throw new Error('Invalid PJRC archive size at ' + file);
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
	if (hash.digest('hex') !== sha256) throw new Error('PJRC archive checksum mismatch at ' + file);
}

async function archive(paths, [name, size, sha256], signal) {
	const file = join(paths.downloads, name);
	if (!existsSync(file)) {
		const temp = file + '.' + randomUUID() + '.part';
		const timeout = AbortSignal.timeout(15 * 60 * 1000);
		const response = await fetch('https://www.pjrc.com/teensy/td_162/' + name, {
			signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
		});
		if (!response.ok) throw new Error('PJRC download failed with HTTP ' + response.status);
		try {
			let bytes = 0;
			await pipeline(response.body, async function* (source) {
				for await (const chunk of source) {
					bytes += chunk.length;
					if (bytes > size) throw new Error('Oversized PJRC download for ' + name);
					yield chunk;
				}
			}, createWriteStream(temp, { flags: 'wx' }), { signal });
			await verifyArchive(temp, size, sha256, signal);
			// Publish atomically, never overwrite another concurrent install.
			try { await link(temp, file); }
			catch (error) { if (error.code !== 'EEXIST') throw error; }
		} finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
	}
	await verifyArchive(file, size, sha256, signal);
	return file;
}

function files(directory) {
	const coreDir = join(directory, 'avr', 'cores', 'teensy4');
	const bin = join(directory, 'tools', 'arm', 'bin');
	const arm = name => join(bin, 'arm-none-eabi-' + name + '.exe');
	return { coreDir, bin, gcc: arm('gcc'), gxx: arm('g++'), ar: arm('gcc-ar'), objcopy: arm('objcopy'),
		objdump: arm('objdump'), nm: arm('nm'), size: arm('size'), upload: join(directory, 'tools', 'teensy_post_compile.exe') };
}

function checkPayload(directory) {
	const tools = files(directory);
	for (const file of [tools.gcc, tools.gxx, tools.ar, tools.objcopy, tools.nm, tools.objdump, tools.size,
		join(tools.coreDir, 'imxrt1062_t41.ld'), join(tools.coreDir, 'Arduino.h'), join(tools.coreDir, 'startup.c')]) {
		checkDirectory(dirname(file));
		if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('Missing Teensy toolchain file ' + file);
	}
	if (!lstatSync(tools.upload, { throwIfNoEntry: false })?.isFile()) tools.upload = undefined;
	return tools;
}

async function provision(paths, environment, signal) {
	await mkdir(paths.downloads, { recursive: true });
	const parent = dirname(paths.packages);
	await mkdir(parent, { recursive: true });
	const stage = await mkdtemp(join(parent, '.teensy-'));
	try {
		const tar = join(environment.SystemRoot ?? process.env.SystemRoot, 'System32', 'tar.exe');
		for (const pin of archives) {
			const file = await archive(paths, pin, signal);
			await run(tar, ['-xf', file, '-C', stage], environment, signal);
		}
		checkPayload(stage);
		await writeFile(join(stage, '.silicts-teensy.json'), receipt, { flag: 'wx' });
		signal?.throwIfAborted();
		try { await rename(stage, paths.packages); }
		catch (error) { if (!existsSync(paths.packages)) throw error; }
	} finally {
		if (dirname(stage) === parent) await rm(stage, { recursive: true, force: true });
	}
}

export async function ensureTeensyTools({ setup = false, environment = process.env, readOnly = false, signal } = {}) {
	signal?.throwIfAborted();
	if (!teensySupported) throw new Error('PJRC Teensy toolchain setup currently requires Windows x64.');
	if (setup && readOnly) throw new Error('Read-only discovery cannot install Teensy tools');
	const paths = teensyPaths(environment);
	for (const path of [paths.packages, paths.downloads, paths.envRoot, paths.build]) checkDirectory(path);
	if (setup && !existsSync(paths.packages)) await provision(paths, environment, signal);
	if (!existsSync(paths.packages)) throw Object.assign(new Error('Run silicts core install imxrt1062.'), { code: 'TEENSY_TOOLS_MISSING' });
	const marker = join(paths.packages, '.silicts-teensy.json');
	if (!lstatSync(marker, { throwIfNoEntry: false })?.isFile() || readFileSync(marker, 'utf8') !== receipt)
		throw new Error('Unexpected Teensy package identity at ' + paths.packages);
	const tools = checkPayload(paths.packages);
	if (!readOnly) await mkdir(paths.envRoot, { recursive: true });
	const env = { ...environment };
	const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH';
	env[key] = tools.bin + ';' + (env[key] ?? '');
	return { ...tools, coreId: 'imxrt1062', serialBackend: 'windows', paths, env, python: environment.UVM_PYTHON ?? 'python' };
}

export async function verifyTeensyTools(tools, { signal } = {}) {
	const target = await run(tools.gcc, ['-dumpmachine'], tools.env, signal);
	const gcc = await run(tools.gcc, ['-dumpfullversion'], tools.env, signal);
	if (target !== 'arm-none-eabi' || gcc !== TEENSY_VERSIONS.gcc)
		throw new Error('Unexpected PJRC ARM GCC toolchain ' + target + ' ' + gcc);
	return { ...TEENSY_VERSIONS, target };
}
