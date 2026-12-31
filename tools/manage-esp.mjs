#!/usr/bin/env node
// SilicTS offline import of a trusted developer's ESP32-S3 tools. Project license not selected.
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, statfs, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureEspTools, run } from './setup-esp.mjs';
import { ESP_ARCHIVES, ESP_VERSIONS, toolchainId, toolchainPaths } from './toolchain-paths.mjs';
import { withHostLock } from './host-lock.mjs';
import { importVendorArchives, vendorArchives } from './vendor-archives.mjs';
import { ensureLvgl } from './setup-lvgl.mjs';

const root = resolve(import.meta.dirname, '..');
const python = process.env.UVM_PYTHON ?? 'python';
const environment = { ...process.env, SILICTS_TOOLCHAIN: 'managed', PYTHONDONTWRITEBYTECODE: '1' };
const legacy = toolchainPaths({ environment: { ...environment, SILICTS_TOOLCHAIN: 'checkout' } });
const paths = toolchainPaths({ environment });
const receipt = join(paths.packages, 'import.json');
const exportScript = join(root, 'tools', 'export-esp-sources.py');
const sources = [['esp-idf', ESP_VERSIONS.idfCommit], ['arduino-esp32', ESP_VERSIONS.arduinoCommit]];
const capture = { capture: true };

async function digest(file) {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	return hash.digest('hex');
}

async function inspect({ file, sha256, ...details }) {
	if (!existsSync(file)) return { ...details, file, state: 'missing', bytes: 0 };
	const stat = await lstat(file);
	const valid = stat.isFile() && await digest(file) === sha256;
	return { ...details, file, state: valid ? 'verified' : 'invalid', bytes: stat.size };
}

function compilers() {
	return [
		{ file: join(legacy.downloads, 'rust-1.97.0.0.zip'), target: 'rust', sha256: ESP_ARCHIVES.rust },
		{ file: [join(legacy.downloads, 'clang-esp-20.1.1_20250829.tar.xz'), join(legacy.llvm, 'clang-esp-20.1.1.tar.xz')].find(existsSync) ?? join(legacy.llvm, 'clang-esp-20.1.1.tar.xz'),
			target: 'llvm', sha256: ESP_ARCHIVES.clang },
	];
}

async function idfArchives(idf) {
	const { tools } = JSON.parse(await readFile(join(idf, 'tools', 'tools.json'), 'utf8'));
	return ['cmake', 'ninja', 'esp-rom-elfs', 'xtensa-esp-elf'].map(name => {
		const tool = tools.find(item => item.name === name);
		const version = tool.versions.find(v => v.status === 'recommended');
		const download = version.win64 ?? version.any;
		const file = download.rename_dist ?? basename(download.url);
		if (basename(file) !== file || !/^[\w.-]+$/.test(version.name) || version.name === '..') throw new Error('Invalid IDF tool metadata');
		return { file: join(legacy.envRoot, 'tools', 'dist', file), sha256: download.sha256,
			target: join('tools', 'tools', name, version.name), strip: tool.strip_container_dirs ?? 0 };
	});
}

async function freeSpace(directory) {
	while (!existsSync(directory) && dirname(directory) !== directory) directory = dirname(directory);
	const info = await statfs(directory);
	return info.bavail * info.bsize;
}

export async function inventory() {
	const selected = toolchainPaths();
	const repositories = {};
	for (const [name, pin] of sources) {
		const dir = join(legacy.packages, name);
		if (!existsSync(dir)) { repositories[name] = { state: 'missing' }; continue; }
		const report = JSON.parse(await run(python, ['-B', exportScript, dir, paths.packages, pin, '--inventory'], environment, capture));
		repositories[name] = { state: report.ok ? 'verified' : 'modified or incomplete', submodules: report.submodules,
			problems: report.repositories.filter(repo => !repo.ok) };
	}
	const archives = [...compilers(), ...(repositories['esp-idf'].state === 'verified' ? await idfArchives(join(legacy.packages, 'esp-idf')) : [])];
	const optional = vendorArchives.map(({ name, relative, sha256 }) => {
		const file = join(legacy.vendorRoot, relative);
		return { name, file: name === 'esp_new_jpeg' && !existsSync(file) ? join(legacy.vendorRoot, 'vendor/esp-new-jpeg-1.0.2.zip') : file, sha256 };
	});
	return { selected, overrides: Object.keys(process.env).filter(key => key.startsWith('UVM_ESP_') || key === 'UVM_LVGL_SOURCE'),
		versions: ESP_VERSIONS, destination: paths, availableBytes: await freeSpace(paths.packages),
		repositories, archives: await Promise.all(archives.map(inspect)), optional: await Promise.all(optional.map(inspect)),
		python: 'Rebuild at final path from local package records', cargo: 'Import only locked crates and sparse metadata' };
}

// Stage only private, digest-verified copies. Never execute an archive directly
// from a developer's mutable tree or share writable files with that tree.
async function unpack({ file, target, sha256, strip = 0 }, parent) {
	const directory = join(parent, target);
	const archive = join(paths.downloads, basename(file));
	await mkdir(paths.downloads, { recursive: true });
	if (!existsSync(archive)) {
		const temp = archive + '.' + randomUUID() + '.tmp';
		try {
			await copyFile(file, temp);
			if (await digest(temp) !== sha256) throw new Error('Archive checksum mismatch for ' + file);
			await rename(temp, archive);
		} finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
	} else if (await digest(archive) !== sha256) throw new Error('Archive checksum mismatch for ' + archive);
	await mkdir(dirname(directory), { recursive: true });
	const stamp = join(directory, '.silicts-sha256');
	if (existsSync(stamp) && (await readFile(stamp, 'utf8')) === sha256) return;
	if (existsSync(directory)) throw new Error('Refusing to overwrite existing tools in ' + directory);
	const stage = await mkdtemp(join(dirname(directory), '.new-'));
	await run('tar', ['-xf', archive, '-C', stage, ...(strip ? ['--strip-components', String(strip)] : [])], environment);
	await writeFile(join(stage, '.silicts-sha256'), sha256, { flag: 'wx' });
	await rename(stage, directory);
}

async function importPackages(check) {
	if (!existsSync(receipt)) {
		if (existsSync(paths.packages)) throw new Error('Existing package directory has no import receipt. Use a separate SILICTS_HOME.');
		await mkdir(dirname(paths.packages), { recursive: true });
		const stage = await mkdtemp(join(dirname(paths.packages), '.import-'));
		const record = { id: toolchainId, idf: ESP_VERSIONS.idfCommit };
		for (const [name, pin] of sources) {
			const dir = join(legacy.packages, name);
			if (name === 'arduino-esp32' && !existsSync(dir)) continue;
			console.error('Checking and exporting ' + name);
			try {
				await run(python, ['-B', exportScript, dir, join(stage, name), pin], environment, capture);
			} catch (error) {
				throw new Error('Could not export ' + name + '. Check toolchain inventory for changes. ' + error.message);
			}
			if (name === 'arduino-esp32') record.arduino = pin;
		}
		await writeFile(join(stage, 'esp-idf', 'version.txt'), ESP_VERSIONS.idf + '\n', { flag: 'wx' });
		for (const archive of compilers()) await unpack(archive, stage);
		await writeFile(join(stage, 'import.json'), JSON.stringify(record, null, '\t') + '\n', { flag: 'wx' });
		check();
		await rename(stage, paths.packages);
	} else if (JSON.parse(await readFile(receipt, 'utf8')).id !== toolchainId) throw new Error('Unexpected package identity at ' + receipt);
	for (const archive of await idfArchives(join(paths.packages, 'esp-idf'))) await unpack(archive, paths.envRoot);
	await run(python, ['-B', join(root, 'tools', 'seed-esp-environment.py'), legacy.packages, join(paths.envRoot, 'tools'), paths.cargoHome, join(paths.packages, 'rust/esp')], environment, capture);
	const vendor = await importVendorArchives({ sourceRoot: legacy.vendorRoot, destinationRoot: paths.vendorRoot });
	if (vendor.invalid.length) throw new Error('Invalid vendor archives: ' + vendor.invalid.join(', '));
	if (vendor.imported.includes('lvgl') || vendor.reused.includes('lvgl')) ensureLvgl({ python, environment });
	return vendor;
}

async function verify() {
	const arduino = existsSync(join(paths.packages, 'arduino-esp32'));
	const tools = await ensureEspTools({ environment, arduino });
	const versions = {};
	for (const [key, args] of Object.entries({ rustc: ['--version'], cargo: ['--version'], gcc: ['-dumpmachine'], clang: ['--version'],
		cmake: ['--version'], ninja: ['--version'], python: ['--version'], esptool: ['-m', 'esptool', 'version'],
		idf: [join(tools.idf, 'tools', 'idf.py'), '--version'] })) {
		const text = await run(['esptool', 'idf'].includes(key) ? tools.python : tools[key], args, tools.env, capture);
		versions[key] = text.split(/\r?\n/)[0];
	}
	if (versions.gcc !== 'xtensa-esp-elf' && versions.gcc !== 'xtensa-esp32s3-elf') throw new Error('Unexpected GCC target ' + versions.gcc);
	versions.compiler = (await run(tools.gcc, ['--version'], tools.env, capture)).split(/\r?\n/)[0];
	const pins = { rustc: ESP_VERSIONS.rust, cargo: ESP_VERSIONS.rust, idf: ESP_VERSIONS.idf, clang: ESP_VERSIONS.clang,
		compiler: ESP_VERSIONS.gcc, cmake: '3.30.2', ninja: '1.12.1' };
	for (const [tool, pin] of Object.entries(pins)) {
		if (!versions[tool].includes(pin)) throw new Error('Expected ' + tool + ' ' + pin + ', found ' + versions[tool]);
	}
	if (!existsSync(join(tools.env.ESP_ROM_ELF_DIR, 'esp32s3_rev0_rom.elf'))) throw new Error('ESP32-S3 ROM symbols are missing');
	await run(tools.python, [join(tools.idf, 'tools/idf_tools.py'), '--non-interactive', 'check-python-dependencies'], tools.env, capture);
	return { paths, versions, arduino };
}

export async function manage(action) {
	if (action === 'inventory') return inventory();
	if (!['import', 'verify', 'activate'].includes(action)) throw new Error('Usage: node tools/manage-esp.mjs inventory|import|verify|activate');
	if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Automatic ESP tool management currently requires Windows x64');
	for (const path of [paths.packages, paths.envRoot, paths.vendorRoot, paths.downloads, paths.build, paths.selection]) {
		const rel = relative(root, path);
		if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw new Error('Use a SILICTS_HOME outside this checkout');
	}
	if (Object.keys(environment).some(key => key.startsWith('UVM_ESP_') || key === 'UVM_LVGL_SOURCE')) {
		throw new Error('Clear UVM_ESP_* and UVM_LVGL_SOURCE overrides before managing shared tools');
	}
	await mkdir(paths.envRoot, { recursive: true });
	return withHostLock({ python, path: join(paths.envRoot, 'setup.lock'), label: 'ESP toolchain' }, async check => {
		const vendor = action === 'import' ? await importPackages(check) : undefined;
		const result = await verify();
		if (action === 'activate') {
			await mkdir(dirname(paths.selection), { recursive: true });
			const temporary = paths.selection + '.' + randomUUID() + '.tmp';
			await writeFile(temporary, JSON.stringify({ mode: 'managed', id: toolchainId }) + '\n', { flag: 'wx' });
			check();
			await rename(temporary, paths.selection);
		}
		return { ...result, vendor, activated: existsSync(paths.selection) };
	});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try { console.log(JSON.stringify(await manage(process.argv.length === 3 ? process.argv[2] : undefined), null, '\t')); }
	catch (error) { console.error(error.message); process.exitCode = 1; }
}
