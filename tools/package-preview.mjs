// SilicTS offline Windows x64 preview staging. Project license not selected.
// Build silicts-cli, uvm-aot, uvm-runtime and uvm-simulator in target/release first.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { firmwareCores } from '../hardware/cores.mjs';
import { coreBundleFiles } from './managed-core.mjs';
import { resolveDriver } from '../hardware/drivers.mjs';
import { TYPED_AOT_ABI_VERSION } from './aot-lowering.mjs';
import { previewNotices } from './preview-notices.mjs';
import { dependencies, windowsHost } from './preview-windows.mjs';
import { sdkLibraries } from '../compiler/libraries.mjs';
import { buildHostNatives, hostLibraryName, hostRegistryText } from './native-host.mjs';
import { toolchainPaths } from './toolchain-paths.mjs';

const root = resolve(import.meta.dirname, '..');
const out = join(root, 'out');
const host = 'win32-x64';
const hash = data => createHash('sha256').update(data).digest('hex');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const portable = name => name.replaceAll(sep, '/');

function walk(base, visit, dir = '') {
	for (const entry of readdirSync(join(base, dir), { withFileTypes: true })) {
		const path = dir ? dir + '/' + entry.name : entry.name;
		if (entry.isDirectory()) walk(base, visit, path);
		else if (entry.isFile()) visit(path);
		else throw new Error('Unexpected link or special file in ' + join(base, path));
	}
}

async function stage(stageDir, options) {
	const files = new Map(), componentBytes = {};
	function write(path, contents, component = 'notices') {
		if (files.has(path)) throw new Error('Duplicate preview entry ' + path);
		const destination = join(stageDir, path);
		if (portable(relative(stageDir, destination)) !== path || path.split('/').includes('..'))
			throw new Error('Invalid preview path ' + path);
		mkdirSync(dirname(destination), { recursive: true });
		writeFileSync(destination, contents, { flag: 'wx' });
		const bytes = Buffer.byteLength(contents);
		files.set(path, { path, sha256: hash(contents), bytes });
		componentBytes[component] = (componentBytes[component] ?? 0) + bytes;
	}
	function copy(source, path, component) {
		if (!lstatSync(source).isFile()) throw new Error('Expected a regular file at ' + source);
		write(path, readFileSync(source), component);
	}
	const engine = (file, component = 'compiler') => copy(join(root, file), 'engine/' + file, component);
	for (const file of ['catalog.cjs', 'toolchain.cjs', 'host.cjs', 'release-feed.cjs']) engine('tools/vscode-extension/' + file);
	engine('registry/catalog.json');
	const release = file => join(root, 'target/release', file + '.exe');
	const manager = release('silicts'), runtime = release('uvm-runtime'), simulator = release('uvm-simulator');
	copy(manager, 'bin/silicts.exe', 'manager');
	copy(runtime, 'engine/bin/uvm-runtime.exe', 'runtime');
	copy(simulator, 'engine/bin/uvm-simulator.exe', 'simulator');
	// Host emitter and fixed platform sources belong to this exact engine.
	// IDF, the cross compiler and optional vendor sources stay in the shared core.
	copy(release('uvm-aot'), 'engine/target/release/uvm-aot.exe', 'firmware');
	const firmware = file => engine(file, 'firmware');
	for (const file of ['ownership-audit.mjs', 'aot-layout.mjs', 'aot-integer-loops.mjs',
		'verify-firmware.mjs', 'upload-firmware.mjs', 'device-lock.mjs', 'host-lock.mjs', 'host_lock.py',
		'managed-monitor.py', 'setup-esp.mjs', 'setup-teensy.mjs', 'setup-lvgl.mjs', 'setup-usb-dfu.mjs',
		'audio-codec.mjs', 'h264-codec.mjs', 'openh264-codec.mjs', 'video-codec.mjs']) firmware('tools/' + file);
	for (const file of readdirSync(join(root, 'tools'))) {
		if (/^firmware(?:-[\w-]+)?\.mjs$/.test(file)) firmware('tools/' + file);
	}
	for (const file of ['aot/prelude/uvm_prelude.c', 'aot/prelude/uvm_prelude.h',
		'runtime/Cargo.toml', 'platforms/lvgl/Cargo.toml', 'platforms/lvgl/build.rs',
		'platforms/lvgl/prepare_tiny_ttf.py', 'platforms/lvgl/setup.py', 'platforms/lvgl/vendor.json',
		'platforms/lvgl/THIRD_PARTY_NOTICES.md']) firmware(file);
	const sources = ['runtime/src', 'platforms/lvgl/native', 'platforms/lvgl/src', 'platforms/common', 'platforms/esp-idf/media'];
	for (const core of firmwareCores) if (core.build.backend === 'teensy') firmware(core.platformSources + '/lowering.mjs');
	for (const base of new Set(firmwareCores.filter(core => core.platform === 'esp-idf').map(core => core.platformSources))) {
		for (const file of ['Cargo.toml', 'Cargo.lock', 'build.rs']) firmware(base + '/' + file);
		for (const file of readdirSync(join(root, base))) {
			if (/^(sdkconfig(?:\.[\w-]+)?\.defaults|partitions(?:-[\w-]+)?\.csv)$/.test(file)) firmware(base + '/' + file);
		}
		sources.push(base + '/src', base + '/main');
	}
	for (const dir of sources) walk(join(root, dir), name => {
		if (/\.(rs|c|cpp|h|inc|projbuild)$/.test(name)) firmware(dir + '/' + name);
	});
	copy(process.execPath, 'engine/node.exe', 'node');

	const pkg = json(join(root, 'package.json'));
	const locked = json(join(root, 'package-lock.json')).packages;
	for (const name of ['pngjs', 'typescript']) {
		const dir = 'node_modules/' + name;
		const { version } = json(join(root, dir, 'package.json'));
		if (version !== pkg.dependencies[name] || version !== locked[dir].version)
			throw new Error('Wrong local ' + name + ' version. Restore the pinned dependencies with npm ci first.');
		engine(dir + '/package.json', 'dependencies');
	}
	for (const name of ['typescript/lib/typescript.js', 'typescript/LICENSE.txt', 'typescript/ThirdPartyNoticeText.txt', 'pngjs/LICENSE'])
		engine('node_modules/' + name, 'dependencies');
	walk(join(root, 'node_modules/pngjs/lib'), name => {
		if (name.endsWith('.js')) engine('node_modules/pngjs/lib/' + name, 'dependencies');
	});

	for (const file of ['package.json', 'docs/spec/silicts.schema.json', 'templates/touch-counter/src/main.ts',
		'templates/touch-counter/src/app.tsx', 'templates/hello/src/main.ts', 'templates/blink/src/main.ts',
		'templates/analog-read/src/main.ts', 'tools/starter.mjs', 'tools/managed.mjs', 'tools/managed-sim.mjs',
		'tools/managed-artifacts.mjs', 'tools/managed-project.mjs', 'tools/toolchain-paths.mjs', 'tools/aot-debug.mjs', 'tools/aot-lowering.mjs',
		'tools/protocol.mjs', 'tools/libraries.mjs', 'tools/native-host.mjs', 'tools/native-numerics.mjs',
		'tools/native-snapshot.mjs', 'tools/arduino-sources.mjs', 'tools/bindgen.mjs', 'tools/clang.mjs',
		'native/tools/extract_zip.py', 'native/include/uvm_native.h']) engine(file);
	walk(join(root, 'native/recipes'), name => {
		if (/\.(json|hpp|h)$/.test(name)) engine('native/recipes/' + name);
	});
	for (const file of readdirSync(join(root, 'tools'))) {
		if (/^managed-[\w-]+\.mjs$/.test(file) && !files.has('engine/tools/' + file)) engine('tools/' + file);
	}
	for (const dir of ['compiler', 'sdk', 'hardware', 'cores']) walk(join(root, dir), name => {
		if (/\.(mjs|ts|json|h|c|cpp)$|\/(LICENSE|NOTICE\.md)$/.test(name)) engine(dir + '/' + name, dir);
	});
	for (const file of ['compiler/index.mjs', 'sdk/lib/silicts.d.ts', 'sdk/widgets/index.d.ts', 'hardware/boards/ES3C28P.json',
		'hardware/boards/desktop.json', 'node_modules/pngjs/lib/png.js', ...coreBundleFiles()]) {
		if (!files.has('engine/' + file)) throw new Error('Missing preview input ' + file);
	}
	// Board policy fingerprints include the declared native driver files and
	// transitive local headers. Reuse the driver's exact resolver, without IDF.
	for (const file of [...files.keys()]) {
		const match = /^engine\/(hardware\/drivers\/([^/]+)\/[^/]+\/driver\.json)$/.exec(file);
		if (!match) continue;
		const driver = resolveDriver(match[2], join(root, match[1]));
		for (const [relativeFile, expected] of driver.fileHashes) {
			const name = portable(relative(root, resolve(driver.baseDirectory, relativeFile)));
			if (!files.has('engine/' + name)) engine(name, 'hardware');
			if (files.get('engine/' + name).sha256 !== expected) throw new Error('Driver changed during staging: ' + name);
		}
	}

	// Only the two default faces from platforms/lvgl/setup.py are runtime inputs.
	const fonts = join(toolchainPaths().vendorRoot, 'vendor/lvgl/fonts');
	for (const [name, digest] of Object.entries({
		'DejaVuSans.ttf': '3fdf69cabf06049ea70a00b5919340e2ce1e6d02b0cc3c4b44fb6801bd1e0d22',
		'Montserrat-Bold.ttf': '06a0e623bbaf4a0237f1d605affa269f9e431ff50c7143dcbb47b815edaba9bd',
	})) {
		const path = 'engine/vendor/lvgl/fonts/' + name;
		copy(join(fonts, name), path, 'fonts');
		if (files.get(path).sha256 !== digest) throw new Error('Expected the pinned LVGL font at ' + join(fonts, name));
	}

	// Resolve against the empty staging root, never the developer's own
	// uvm.lock.json. Only SDK libraries built for the desktop can be bundled.
	const sdk = sdkLibraries();
	const usedImports = sdk.filter(lib => lib.targets.includes('host')).flatMap(lib => lib.exports.map(e => e.id));
	const nativeSdk = await buildHostNatives(stageDir, { usedImports, quiet: true });
	write('engine/bin/sdk-signatures.tsv', hostRegistryText(sdk), 'sdk');
	if (nativeSdk) {
		copy(nativeSdk.library, 'engine/bin/' + hostLibraryName(), 'sdk');
		write('engine/bin/sdk-host.tsv', hostRegistryText(sdk.filter(lib => lib.targets.includes('host'))), 'sdk');
	}

	const windows = windowsHost(options);
	const { gtk } = windows;
	const pixbuf = 'lib/gdk-pixbuf-2.0/2.10.0';
	const loader = pixbuf + '/loaders/pixbufloader_svg.dll';
	const cache = pixbuf + '/loaders.cache';
	// This MSVC kit has built-in PNG/JPEG loaders and a single external SVG
	// loader. Reject other layouts instead of retaining absolute build paths.
	const data = readFileSync(join(gtk, cache), 'utf8').replace(/^#.*$/gm, '').trim();
	const entries = data.split(/\r?\n\r?\n/);
	if (entries.length !== 1 || JSON.parse(entries[0].split(/\r?\n/)[0]).replaceAll('\\', '/') !== loader)
		throw new Error('Expected a relocatable GTK SVG loader in ' + join(gtk, cache));
	write('engine/' + cache, data + '\n\n', 'gtk');
	copy(join(gtk, loader), 'engine/' + loader, 'gtk');
	for (const [dir, inputs] of [['bin/', [manager]], ['engine/', [process.execPath]],
		['engine/bin/', [runtime, simulator, release('uvm-aot'), join(gtk, loader), ...(nativeSdk ? [nativeSdk.library] : [])]]]) {
		const dlls = dependencies(inputs, windows);
		if (dir === 'engine/bin/' && !dlls.has('gtk-4-1.dll')) throw new Error('Expected a GTK 4 MSVC simulator build');
		for (const [name, source] of dlls) {
			const crt = dirname(source) === windows.crt;
			// Public installations use the Microsoft-provided x64 redistributable.
			if (crt && process.env.SILICTS_PUBLIC_RELEASE === '1') continue;
			copy(source, dir + name, crt ? 'visualCpp' : 'gtk');
		}
	}
	const schemas = 'share/glib-2.0/schemas/gschemas.compiled';
	copy(join(gtk, schemas), 'engine/' + schemas, 'gtk');
	for (const theme of ['Adwaita', 'hicolor']) {
		const dir = 'share/icons/' + theme;
		walk(join(gtk, dir), file => copy(join(gtk, dir, file), 'engine/' + dir + '/' + file, 'gtk'));
		if (!files.has('engine/' + dir + '/index.theme')) throw new Error('Missing GTK icon theme ' + theme);
	}

	previewNotices({ root, ...windows, copy, write });
	const inventory = [...files.keys()].sort().map(name => files.get(name));
	const manifest = {
		protocolVersion: 1, version: pkg.version, host, packageVersion: CURRENT_PACKAGE_VERSION, aotAbiVersion: TYPED_AOT_ABI_VERSION,
		nodeVersion: process.versions.node, gtkVersion: windows.version,
		digest: hash(JSON.stringify(inventory)), componentBytes, files: inventory,
	};
	writeFileSync(join(stageDir, 'engine/preview.json'), JSON.stringify(manifest, null, '\t') + '\n', { flag: 'wx' });
	return manifest;
}

function checkVersion(bundle) {
	const reply = spawnSync(join(bundle, 'bin/silicts.exe'), ['--version', '--json'], {
		cwd: bundle, encoding: 'utf8', windowsHide: true, timeout: 30000,
		env: { ...process.env, PATH: join(process.env.SystemRoot, 'System32') },
	});
	if (reply.error) throw reply.error;
	if (reply.status !== 0) throw new Error('Staged launcher failed its version check. ' + (reply.stderr || reply.stdout));
	const result = JSON.parse(reply.stdout);
	if (result.protocolVersion !== 1 || result.status !== 'ok') throw new Error('Invalid staged launcher response');
}

// Never replace an arbitrary folder or discard edits made inside a preview.
function checkExisting(output) {
	if (!lstatSync(output).isDirectory()) throw new Error('Expected a preview directory at ' + output);
	const { host: platform, digest, files } = json(join(output, 'engine/preview.json'));
	if (platform !== host || !Array.isArray(files) || hash(JSON.stringify(files)) !== digest)
		throw new Error('Unrecognized preview at ' + output + '. Select a new --output directory.');
	const entries = new Map(files.map(file => [file.path, file.sha256]));
	walk(output, file => {
		if (file !== 'engine/preview.json' && entries.get(file) !== hash(readFileSync(join(output, file))))
			throw new Error('Refusing to replace modified preview file ' + file + '. Select a new --output directory.');
	});
}

// Windows may keep a newly launched executable open briefly after exit.
// Retry only transient sharing errors. Never delete a conflicting destination.
function moveDirectory(from, to) {
	const wait = new Int32Array(new SharedArrayBuffer(4));
	for (let attempt = 0; ; attempt++) {
		try { return renameSync(from, to); }
		catch (error) {
			if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || existsSync(to) || attempt >= 20) throw error;
			Atomics.wait(wait, 0, 0, 150);
		}
	}
}

async function main() {
	const { values } = parseArgs({ options: {
		output: { type: 'string', default: join(out, 'preview-' + host) },
		gtk: { type: 'string' }, crt: { type: 'string' }, help: { type: 'boolean' },
	} });
	if (values.help) return console.log('node tools/package-preview.mjs [--output out/preview-NAME] [--gtk PREFIX] [--crt X64_CRT_DIRECTORY]');
	if (process.platform + '-' + process.arch !== host || parseInt(process.versions.node) < 22)
		throw new Error('Build the local preview with Windows x64 Node.js 22 or newer.');
	const output = resolve(values.output);
	if (dirname(output) !== out || !/^preview-[\w-]+$/.test(basename(output)))
		throw new Error('Use a fresh --output directory under out/ named preview-NAME.');
	mkdirSync(out, { recursive: true });
	if (!lstatSync(out).isDirectory()) throw new Error('Expected an ordinary checkout out directory.');
	const temporary = mkdtempSync(join(out, '.preview-'));
	const next = join(temporary, 'bundle'), previous = join(temporary, 'previous');
	try {
		const manifest = await stage(next, values);
		checkVersion(next);
		if (existsSync(output)) {
			checkExisting(output);
			moveDirectory(output, previous);
		}
		try {
			moveDirectory(next, output);
		} catch (error) {
			if (existsSync(previous)) moveDirectory(previous, output);
			throw error;
		}
		if (existsSync(previous)) rmSync(previous, { recursive: true, maxRetries: 4 });
		console.log('SilicTS local preview (not for redistribution)', output);
		console.log('SHA-256', manifest.digest);
		console.log('Payload bytes by component', manifest.componentBytes);
	} finally {
		if (existsSync(previous)) console.error('Preserved previous preview at', previous);
		else rmSync(temporary, { recursive: true, force: true, maxRetries: 4 });
	}
}

try {
	await main();
} catch (error) {
	console.error('Cannot stage the SilicTS preview:', error.message);
	process.exitCode = 1;
}
