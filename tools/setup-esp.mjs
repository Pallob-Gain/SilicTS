#!/usr/bin/env node
// uVM portable ESP32-S3 toolchain provisioning. Project license not selected.
import fs from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cache = path.join(root, '.cache', 'esp');
const windows = process.platform === 'win32';
const suffix = windows ? '.exe' : '';
export const ESP_VERSIONS = Object.freeze({
	idf: 'v5.5.1', idfCommit: 'fcae32885b0296b32044cb99ecbdc50d98dddb83',
	arduino: '3.3.0', arduinoCommit: 'dbaf6a3226317a7c5e452e7b8a15e54c86bc2b6a',
	rust: '1.97.0.0', clang: '20.1.1_20250829', gcc: '14.2.0_20241119',
});

function run(command, args, env, { capture = false, cwd = root } = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'] });
		let output = '', error = '';
		child.stdout?.on('data', data => { output += data; if (output.length > 8 * 1024 * 1024) child.kill(); });
		child.stderr?.on('data', data => { error = (error + data).slice(-65536); });
		const timeout = setTimeout(() => child.kill(), 20 * 60 * 1000);
		child.on('error', reason => { clearTimeout(timeout); reject(reason); });
		child.on('close', code => { clearTimeout(timeout); code === 0 ? resolve(output.trim()) : reject(new Error(`${path.basename(command)} failed (${code}): ${error}`)); });
	});
}

function scopedEnvironment(environment, cacheDirectory) {
	const env = { ...environment };
	for (const name of Object.keys(env)) if (name.toUpperCase() === 'PATH') delete env[name];
	const originalPath = Object.entries(environment).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
	env.PATH = originalPath;
	env.IDF_TOOLS_PATH = path.join(cacheDirectory, 'tools');
	env.CARGO_HOME = path.join(cacheDirectory, 'cargo');
	env.TEMP = env.TMP = env.TMPDIR = path.join(cacheDirectory, 'tmp');
	env.PIP_CACHE_DIR = path.join(cacheDirectory, 'pip');
	return env;
}

function firstFile(candidates) { return candidates.find(file => file && fs.existsSync(file) && fs.statSync(file).isFile()); }
function idfTool(cacheDirectory, name, relative) {
	const directory = path.join(cacheDirectory, 'tools', 'tools', name);
	if (!fs.existsSync(directory)) return undefined;
	return firstFile(fs.readdirSync(directory).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map(version => path.join(directory, version, relative)));
}
function pythonEnvironment(cacheDirectory) {
	const directory = path.join(cacheDirectory, 'tools', 'python_env');
	if (!fs.existsSync(directory)) return undefined;
	return firstFile(fs.readdirSync(directory).filter(name => /^idf5\.5_py\d+\.\d+_env$/.test(name)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
		.map(name => path.join(directory, name, windows ? 'Scripts/python.exe' : 'bin/python')));
}

async function checkout(url, tag, commit, directory, env, recursive = false) {
	if (!fs.existsSync(directory)) {
		console.log(`Fetching ${tag} into ${path.relative(root, directory)}`);
		await run('git', ['clone', '--depth', '1', '--branch', tag, ...(recursive ? ['--recursive', '--shallow-submodules'] : []), url, directory], env);
	}
	const actual = await run('git', ['-C', directory, 'rev-parse', 'HEAD'], env, { capture: true });
	if (actual !== commit) throw new Error(`Expected ${tag} (${commit}) at ${directory}; found ${actual}. Existing checkouts are never reset automatically.`);
	if (recursive) await run('git', ['-C', directory, 'submodule', 'update', '--init', '--recursive', '--depth', '1'], env);
}

async function download(url, file, checksum) {
	const hashFile = async file => {
		const hash = createHash('sha256');
		for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
		return hash.digest('hex');
	};
	if (fs.existsSync(file) && await hashFile(file) === checksum) return;
	await mkdir(path.dirname(file), { recursive: true });
	const temporary = `${file}.${randomUUID()}.tmp`;
	const handle = await open(temporary, 'wx');
	try {
		console.log(`Downloading ${path.basename(file)}`);
		const response = await fetch(url, { signal: AbortSignal.timeout(15 * 60 * 1000) });
		if (!response.ok) throw new Error(`Toolchain download failed: HTTP ${response.status}`);
		const hash = createHash('sha256'); let bytes = 0;
		for await (const chunk of response.body) {
			bytes += chunk.length;
			if (bytes > 1024 * 1024 * 1024) throw new Error('Toolchain archive exceeds 1 GiB');
			hash.update(chunk);
			await handle.writeFile(chunk);
		}
		if (hash.digest('hex') !== checksum) throw new Error(`Toolchain SHA-256 mismatch: ${path.basename(file)}`);
		await handle.close(); await rename(temporary, file);
	} finally { await handle.close().catch(() => {}); await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

async function install(env, arduino, cacheDirectory) {
	if (!windows || process.arch !== 'x64') throw new Error('Automatic ESP toolchain setup currently supports Windows x64. Configure UVM_ESP_* paths on other hosts; see platforms/esp32s3/README.md.');
	const idf = path.join(cacheDirectory, 'esp-idf');
	await checkout('https://github.com/espressif/esp-idf.git', ESP_VERSIONS.idf, ESP_VERSIONS.idfCommit, idf, env, true);
	env.IDF_PATH = idf;
	const python = env.UVM_PYTHON ?? 'python';
	const idfTools = path.join(idf, 'tools', 'idf_tools.py');
	const needed = ['cmake', 'ninja', 'esp-rom-elfs'];
	if (!firstFile([env.UVM_ESP_GCC, path.join(root, '.cache', 'llvm', 'esp', 'xtensa-esp-elf', 'bin', 'xtensa-esp32s3-elf-gcc.exe')])) needed.push('xtensa-esp-elf');
	await run(python, [idfTools, '--non-interactive', 'install', ...needed], env);
	await run(python, [idfTools, '--non-interactive', 'install-python-env', '--features=core'], env);
	const rustc = path.join(cacheDirectory, 'rust', 'esp', 'bin', 'rustc.exe');
	if (!fs.existsSync(rustc)) {
		const archive = path.join(cacheDirectory, 'downloads', 'rust-1.97.0.0.zip');
		await download('https://github.com/esp-rs/rust-build/releases/download/v1.97.0.0/rust-1.97.0.0-x86_64-pc-windows-msvc.zip', archive, '43eadbfd09c411d9a93768a2fa92063adc23f10f1b0fd28703e266ab40e98e74');
		await mkdir(path.join(cacheDirectory, 'rust'), { recursive: true });
		// tar extracts only the checksum-pinned official compiler archive.
		await run('tar', ['-xf', archive, '-C', path.join(cacheDirectory, 'rust')], env);
	}
	const clang = path.join(root, '.cache', 'llvm', 'esp', 'esp-clang', 'bin', 'clang.exe');
	if (!firstFile([env.UVM_ESP_CLANG, clang])) {
		const archive = path.join(cacheDirectory, 'downloads', 'clang-esp-20.1.1_20250829.tar.xz');
		await download('https://github.com/espressif/llvm-project/releases/download/esp-20.1.1_20250829/clang-esp-20.1.1_20250829-x86_64-w64-mingw32.tar.xz', archive, 'f40d7fa0efa399d129b675585355a7ef42a3492188d743e8e089b6038fcc0da1');
		await mkdir(path.dirname(path.dirname(path.dirname(clang))), { recursive: true });
		await run('tar', ['-xf', archive, '-C', path.dirname(path.dirname(path.dirname(clang)))], env);
	}
	if (arduino) await checkout('https://github.com/espressif/arduino-esp32.git', ESP_VERSIONS.arduino, ESP_VERSIONS.arduinoCommit, path.join(cacheDirectory, 'arduino-esp32'), env);
}

/** Return a process-scoped toolchain. No rustup, global install or PATH mutation. */
export async function ensureEspTools({ setup = false, arduino = false, environment = process.env, cacheDirectory = cache } = {}) {
	cacheDirectory = path.resolve(cacheDirectory);
	const env = scopedEnvironment(environment, cacheDirectory);
	// An explicit selection must never silently launch a different cached tool.
	for (const name of ['RUSTC', 'CARGO', 'GCC', 'CLANG', 'PYTHON', 'CMAKE', 'NINJA']) {
		const key = `UVM_ESP_${name}`;
		if (Object.hasOwn(environment, key) && !firstFile([environment[key]])) throw new Error(`${key} must name an existing executable file: ${environment[key]}`);
	}
	for (const directory of [cacheDirectory, env.CARGO_HOME, env.TEMP, env.PIP_CACHE_DIR]) await mkdir(directory, { recursive: true });
	if (setup) await install(env, arduino, cacheDirectory);
	const tools = {
		idf: path.resolve(env.UVM_ESP_IDF ?? path.join(cacheDirectory, 'esp-idf')),
		rustc: firstFile([env.UVM_ESP_RUSTC, path.join(cacheDirectory, 'rust', 'esp', 'bin', `rustc${suffix}`)]),
		cargo: firstFile([env.UVM_ESP_CARGO, path.join(cacheDirectory, 'rust', 'esp', 'bin', `cargo${suffix}`)]),
		gcc: firstFile([env.UVM_ESP_GCC, path.join(root, '.cache', 'llvm', 'esp', 'xtensa-esp-elf', 'bin', `xtensa-esp32s3-elf-gcc${suffix}`), idfTool(cacheDirectory, 'xtensa-esp-elf', `xtensa-esp-elf/bin/xtensa-esp32s3-elf-gcc${suffix}`)]),
		clang: firstFile([env.UVM_ESP_CLANG, path.join(root, '.cache', 'llvm', 'esp', 'esp-clang', 'bin', `clang${suffix}`)]),
		python: firstFile([env.UVM_ESP_PYTHON, pythonEnvironment(cacheDirectory)]),
		cmake: firstFile([env.UVM_ESP_CMAKE, idfTool(cacheDirectory, 'cmake', `bin/cmake${suffix}`), idfTool(cacheDirectory, 'cmake', `cmake-3.30.2-windows-x86_64/bin/cmake${suffix}`)]),
		ninja: firstFile([env.UVM_ESP_NINJA, idfTool(cacheDirectory, 'ninja', `ninja${suffix}`)]),
		arduino: path.resolve(env.UVM_ESP_ARDUINO ?? path.join(cacheDirectory, 'arduino-esp32')),
	};
	const missing = Object.entries(tools).filter(([name, value]) => (name !== 'arduino' || arduino) && (!value || !fs.existsSync(value))).map(([name]) => name);
	if (!missing.includes('idf') && !firstFile([path.join(tools.idf, 'tools', 'idf.py')])) missing.push('idf (tools/idf.py)');
	if (arduino && !missing.includes('arduino') && !firstFile([path.join(tools.arduino, 'cores', 'esp32', 'Arduino.h')])) missing.push('arduino (cores/esp32/Arduino.h)');
	if (missing.length) throw new Error(`ESP32-S3 tools missing: ${missing.join(', ')}. Run firmware with --setup to install into .cache/esp, or set UVM_ESP_<NAME> paths.`);
	for (const name of ['rustc', 'cargo', 'gcc', 'clang', 'python', 'cmake', 'ninja']) tools[name] = path.resolve(tools[name]);
	env.IDF_PATH = tools.idf;
	env.IDF_PYTHON_ENV_PATH = path.dirname(path.dirname(tools.python));
	env.ESP_ROM_ELF_DIR = env.UVM_ESP_ROM_ELF_DIR ?? path.join(cacheDirectory, 'tools', 'tools', 'esp-rom-elfs', '20241011');
	env.RUSTC = tools.rustc;
	env.PATH = [...new Set([tools.rustc, tools.cargo, tools.gcc, tools.clang, tools.python, tools.cmake, tools.ninja].map(file => path.dirname(file)))].join(path.delimiter) + path.delimiter + env.PATH;
	return { ...tools, env };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (process.argv.slice(2).some(argument => !['--install', '--arduino'].includes(argument))) {
		console.error('Usage: node tools/setup-esp.mjs [--install] [--arduino]'); process.exitCode = 1;
	} else ensureEspTools({ setup: process.argv.includes('--install'), arduino: process.argv.includes('--arduino') })
		.then(({ env, ...tools }) => console.log(JSON.stringify({ versions: ESP_VERSIONS, ...tools }, null, '\t')))
		.catch(error => { console.error(error.message); process.exitCode = 1; });
}
