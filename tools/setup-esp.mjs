#!/usr/bin/env node
// uVM portable ESP32-S3 toolchain provisioning. Project license not selected.
import { firmwareCore, defaultFirmwareCore } from '../hardware/cores.mjs';
import fs from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { toolchainPaths, ESP_ARCHIVES, ESP_VERSIONS, toolchainId } from './toolchain-paths.mjs';
import { withHostLock } from './host-lock.mjs';
export { ESP_VERSIONS };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const windows = process.platform === 'win32';
const suffix = windows ? '.exe' : '';
export function run(command, args, env, { capture = false, cwd = root, signal } = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { cwd, env, signal, windowsHide: true, stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'] });
		let output = '', error = '';
		child.stdout?.on('data', data => { output += data; if (output.length > 8 * 1024 * 1024) child.kill(); });
		child.stderr?.on('data', data => { error = (error + data).slice(-65536); });
		const timeout = setTimeout(() => child.kill(), 20 * 60 * 1000);
		child.on('error', reason => { clearTimeout(timeout); reject(reason); });
		child.on('close', code => { clearTimeout(timeout); code === 0 ? resolve(output.trim()) : reject(new Error(`${path.basename(command)} failed (${code}): ${error}`)); });
	});
}

function scopedEnvironment(environment, paths) {
	const env = { ...environment };
	for (const name of Object.keys(env)) if (name.toUpperCase() === 'PATH') delete env[name];
	if (env.UVM_LVGL_SOURCE) env.UVM_LVGL_SOURCE = path.resolve(env.UVM_LVGL_SOURCE);
	const originalPath = Object.entries(environment).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
	env.PATH = originalPath;
	env.IDF_TOOLS_PATH = path.join(paths.envRoot, 'tools');
	if (paths.managed) {
		env.PYTHONDONTWRITEBYTECODE = '1';
		env.UVM_LVGL_SOURCE ||= path.join(paths.vendorRoot, 'vendor', 'lvgl');
	}
	env.CARGO_HOME = paths.cargoHome;
	env.TEMP = env.TMP = env.TMPDIR = paths.temp;
	env.PIP_CACHE_DIR = paths.pip;
	return env;
}

function firstFile(candidates) { return candidates.find(file => file && fs.existsSync(file) && fs.statSync(file).isFile()); }
function idfTool(paths, name, relative, core = defaultFirmwareCore) {
	const directory = path.join(paths.envRoot, 'tools', 'tools', name);
	if (paths.managed) {
		// The managed layout follows the IDF pin. An unrelated version in
		// this directory must never silently supersede the selected tool.
		const pin = { cmake: '3.30.2', ninja: '1.12.1', [core.build.gccTool]: 'esp-' + ESP_VERSIONS.gcc }[name];
		return firstFile([path.join(directory, pin, relative)]);
	}
	if (!fs.existsSync(directory)) return undefined;
	return firstFile(fs.readdirSync(directory).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map(version => path.join(directory, version, relative)));
}
export function pythonEnvironment(cacheDirectory) {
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

export function isImported(paths, name) {
	if (!paths.managed) return false;
	const receipt = path.join(paths.packages, 'import.json');
	if (!fs.existsSync(receipt)) return false;
	const record = JSON.parse(fs.readFileSync(receipt, 'utf8'));
	if (record.id !== toolchainId || record.idf !== ESP_VERSIONS.idfCommit ||
		(record.arduino && record.arduino !== ESP_VERSIONS.arduinoCommit)) throw new Error('Wrong toolchain identity at ' + receipt);
	return record[name] === ESP_VERSIONS[name + 'Commit'];
}

async function install(env, arduino, paths, core) {
	const cacheDirectory = paths.packages;
	if (!windows || process.arch !== 'x64') throw new Error('Automatic ESP toolchain setup currently supports Windows x64. Configure UVM_ESP_* paths on other hosts; see platforms/esp32s3/README.md.');
	const idf = path.join(cacheDirectory, 'esp-idf');
	if (!isImported(paths, 'idf')) await checkout('https://github.com/espressif/esp-idf.git', ESP_VERSIONS.idf, ESP_VERSIONS.idfCommit, idf, env, true);
	env.IDF_PATH = idf;
	const python = env.UVM_PYTHON ?? 'python';
	const idfTools = path.join(idf, 'tools', 'idf_tools.py');
	const needed = ['cmake', 'ninja', 'esp-rom-elfs'];
	if (!firstFile([env.UVM_ESP_GCC, path.join(paths.llvm, core.build.gccTool, 'bin', core.build.gccPrefix + '-gcc.exe')])) needed.push(core.build.gccTool);
	if (!isImported(paths, 'idf') || !pythonEnvironment(paths.envRoot) ||
		needed.some(name => !fs.existsSync(path.join(env.IDF_TOOLS_PATH, 'tools', name)))) {
		await run(python, [idfTools, '--non-interactive', 'install', ...needed], env);
		await run(python, [idfTools, '--non-interactive', 'install-python-env', '--features=core'], env);
	}
	const rustc = path.join(cacheDirectory, 'rust', 'esp', 'bin', 'rustc.exe');
	if (!fs.existsSync(rustc)) {
		const archive = path.join(paths.downloads, 'rust-1.97.0.0.zip');
		await download('https://github.com/esp-rs/rust-build/releases/download/v1.97.0.0/rust-1.97.0.0-x86_64-pc-windows-msvc.zip', archive, ESP_ARCHIVES.rust);
		await mkdir(path.join(cacheDirectory, 'rust'), { recursive: true });
		// tar extracts only the checksum-pinned official compiler archive.
		await run('tar', ['-xf', archive, '-C', path.join(cacheDirectory, 'rust')], env);
	}
	const clang = path.join(paths.llvm, 'esp-clang', 'bin', 'clang.exe');
	if (!firstFile([env.UVM_ESP_CLANG, clang])) {
		const archive = path.join(paths.downloads, 'clang-esp-20.1.1_20250829.tar.xz');
		await download('https://github.com/espressif/llvm-project/releases/download/esp-20.1.1_20250829/clang-esp-20.1.1_20250829-x86_64-w64-mingw32.tar.xz', archive, ESP_ARCHIVES.clang);
		await mkdir(path.dirname(path.dirname(path.dirname(clang))), { recursive: true });
		await run('tar', ['-xf', archive, '-C', path.dirname(path.dirname(path.dirname(clang)))], env);
	}
	if (arduino && !isImported(paths, 'arduino')) await checkout('https://github.com/espressif/arduino-esp32.git', ESP_VERSIONS.arduino, ESP_VERSIONS.arduinoCommit, path.join(cacheDirectory, 'arduino-esp32'), env);
}

/** Return a process-scoped toolchain. No rustup, global install or PATH mutation. */
export function supportsEspTools(core) {
	return core?.platform === 'esp-idf' && core.toolchain === 'esp32s3';
}

export async function ensureEspTools({ core = defaultFirmwareCore, setup = false, arduino = false, readOnly = false, environment = process.env, cacheDirectory } = {}) {
	core = firmwareCore(core.id);
	if (!supportsEspTools(core)) throw new Error('No ESP toolchain for ' + core.id);
	const paths = toolchainPaths({ root, environment, cacheDirectory });
	cacheDirectory = paths.packages;
	const env = scopedEnvironment(environment, paths);
	// An explicit selection must never silently launch a different cached tool.
	for (const name of ['RUSTC', 'CARGO', 'GCC', 'CLANG', 'PYTHON', 'CMAKE', 'NINJA']) {
		const key = `UVM_ESP_${name}`;
		if (Object.hasOwn(environment, key) && !firstFile([environment[key]])) throw new Error(`${key} must name an existing executable file: ${environment[key]}`);
	}
	if (setup && readOnly) throw new Error('Read-only ESP discovery cannot install tools');
	if (!readOnly) {
		for (const directory of [env.CARGO_HOME, env.TEMP, env.PIP_CACHE_DIR]) await mkdir(directory, { recursive: true });
	}
	if (setup) {
		if (paths.managed) {
			await withHostLock({ python: env.UVM_PYTHON ?? 'python', path: path.join(paths.envRoot, 'setup.lock'), label: 'ESP toolchain' },
				() => install(env, arduino, paths, core));
		} else await install(env, arduino, paths, core);
	}
	const tools = {
		idf: path.resolve(env.UVM_ESP_IDF ?? path.join(cacheDirectory, 'esp-idf')),
		rustc: firstFile([env.UVM_ESP_RUSTC, path.join(cacheDirectory, 'rust', 'esp', 'bin', `rustc${suffix}`)]),
		cargo: firstFile([env.UVM_ESP_CARGO, path.join(cacheDirectory, 'rust', 'esp', 'bin', `cargo${suffix}`)]),
		gcc: firstFile([env.UVM_ESP_GCC, path.join(paths.llvm, core.build.gccTool, 'bin', `${core.build.gccPrefix}-gcc${suffix}`), idfTool(paths, core.build.gccTool, `${core.build.gccTool}/bin/${core.build.gccPrefix}-gcc${suffix}`, core)]),
		clang: firstFile([env.UVM_ESP_CLANG, path.join(paths.llvm, 'esp-clang', 'bin', `clang${suffix}`)]),
		python: firstFile([env.UVM_ESP_PYTHON, pythonEnvironment(paths.envRoot)]),
		cmake: firstFile([env.UVM_ESP_CMAKE, idfTool(paths, 'cmake', `bin/cmake${suffix}`), idfTool(paths, 'cmake', `cmake-3.30.2-windows-x86_64/bin/cmake${suffix}`)]),
		ninja: firstFile([env.UVM_ESP_NINJA, idfTool(paths, 'ninja', `ninja${suffix}`)]),
		arduino: path.resolve(env.UVM_ESP_ARDUINO ?? path.join(cacheDirectory, 'arduino-esp32')),
	};
	const missing = Object.entries(tools).filter(([name, value]) => (name !== 'arduino' || arduino) && (!value || !fs.existsSync(value))).map(([name]) => name);
	if (!missing.includes('idf') && !firstFile([path.join(tools.idf, 'tools', 'idf.py')])) missing.push('idf (tools/idf.py)');
	if (arduino && !missing.includes('arduino') && !firstFile([path.join(tools.arduino, 'cores', 'esp32', 'Arduino.h')])) missing.push('arduino (cores/esp32/Arduino.h)');
	if (missing.length) throw Object.assign(new Error(`${core.name} tools missing: ${missing.join(', ')}. Run firmware with --setup to install into ${paths.packages}, or set UVM_ESP_<NAME> paths.`),
		{ code: 'ESP_TOOLS_MISSING', missing });
	for (const name of ['rustc', 'cargo', 'gcc', 'clang', 'python', 'cmake', 'ninja']) tools[name] = path.resolve(tools[name]);
	if (paths.managed) isImported(paths, 'idf'); // Also reject a colliding or mismatched import receipt on normal builds.
	env.IDF_PATH = tools.idf;
	env.IDF_PYTHON_ENV_PATH = path.dirname(path.dirname(tools.python));
	env.ESP_ROM_ELF_DIR = env.UVM_ESP_ROM_ELF_DIR ?? path.join(env.IDF_TOOLS_PATH, 'tools', 'esp-rom-elfs', '20241011');
	env.RUSTC = tools.rustc;
	env.PATH = [...new Set([tools.rustc, tools.cargo, tools.gcc, tools.clang, tools.python, tools.cmake, tools.ninja].map(file => path.dirname(file)))].join(path.delimiter) + path.delimiter + env.PATH;
	return { ...tools, paths, env, coreId: core.id };
}

// Keep the standalone core and source toolchain verifier on identical version checks.
export async function verifyEspTools(tools, { signal } = {}) {
	const core = firmwareCore(tools.coreId ?? defaultFirmwareCore.id);
	const capture = { capture: true, signal };
	const versions = {};
	for (const [key, args] of Object.entries({ rustc: ['--version'], cargo: ['--version'], gcc: ['-dumpmachine'], clang: ['--version'],
		cmake: ['--version'], ninja: ['--version'], python: ['--version'], esptool: ['-m', 'esptool', 'version'],
		idf: [path.join(tools.idf, 'tools', 'idf.py'), '--version'] })) {
		const text = await run(['esptool', 'idf'].includes(key) ? tools.python : tools[key], args, tools.env, capture);
		versions[key] = text.split(/\r?\n/)[0];
	}
	if (versions.gcc !== core.build.gccTool && versions.gcc !== core.build.gccPrefix) throw new Error('Unexpected GCC target ' + versions.gcc);
	versions.compiler = (await run(tools.gcc, ['--version'], tools.env, capture)).split(/\r?\n/)[0];
	const pins = { rustc: ESP_VERSIONS.rust, cargo: ESP_VERSIONS.rust, idf: ESP_VERSIONS.idf, clang: ESP_VERSIONS.clang,
		compiler: ESP_VERSIONS.gcc, cmake: '3.30.2', ninja: '1.12.1' };
	for (const [tool, pin] of Object.entries(pins)) {
		if (!versions[tool].includes(pin)) throw new Error('Expected ' + tool + ' ' + pin + ', found ' + versions[tool]);
	}
	if (!fs.existsSync(path.join(tools.env.ESP_ROM_ELF_DIR, core.romFile))) throw new Error(core.name + ' ROM symbols are missing');
	await run(tools.python, [path.join(tools.idf, 'tools/idf_tools.py'), '--non-interactive', 'check-python-dependencies'], tools.env, capture);
	return versions;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (process.argv.slice(2).some(argument => !['--install', '--arduino'].includes(argument))) {
		console.error('Usage: node tools/setup-esp.mjs [--install] [--arduino]'); process.exitCode = 1;
	} else ensureEspTools({ setup: process.argv.includes('--install'), arduino: process.argv.includes('--arduino') })
		.then(({ env, ...tools }) => console.log(JSON.stringify({ versions: ESP_VERSIONS, ...tools }, null, '\t')))
		.catch(error => { console.error(error.message); process.exitCode = 1; });
}
