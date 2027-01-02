// SilicTS desktop host native-library tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { linkedCheckoutClang, LLVM_VERSION } from '../tools/clang.mjs';
import { compileSource } from '../compiler/index.mjs';
import { compilerLibraries, libraryPlatformNeeds, nativeLibraries, overrideSdkLibraries, PLATFORM_NEEDS, projectLibraryIds, sdkLibraries } from '../compiler/libraries.mjs';
import { findClang } from '../tools/aot.mjs';
import { bindLibrary, bindSdkLibrary, libraryCommand, nativeRegistryForProject, prepareNativeBuild } from '../tools/libraries.mjs';
import { buildHostNatives, dependencyPaths, hostLibraryName, hostLinkArguments, hostRegistryText, writeNativeMetadata } from '../tools/native-host.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'out');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
const clangOptions = { skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 180000 };

function temporary() {
	fs.mkdirSync(output, { recursive: true });
	return fs.mkdtempSync(path.join(output, 'native-host-'));
}

function remove(directory) {
	overrideSdkLibraries(null);
	assert.equal(path.dirname(path.resolve(directory)), output);
	fs.rmSync(directory, { recursive: true, force: true });
}

const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, '\t') + '\n'); };

// A hand-written SDK library manifest; nothing is compiled from it.
function sdkFixture(directory, { id = 'silicts-demo', exports, ...settings } = {}) {
	const manifest = path.join(directory, 'binding.json');
	writeJson(manifest, { format: 'uvm-native-binding-v1', provider: 'sdk', id, language: 'c++', targets: ['host', 'esp32s3'], header: 'demo.h',
		abiVersion: 2, sources: ['demo.cpp'], includeDirectories: ['.'], defines: [], revision: 'fixture',
		exports: exports ?? [{ name: 'twice', cName: 'twice', method: false, parameters: [{ name: 'value', type: 'i32', cType: 'int32_t' }],
			result: { type: 'i32', cType: 'int32_t' }, id: `native.${id}.twice.0123456789abcdef`, version: 1 }], ...settings });
	fs.writeFileSync(path.join(directory, 'index.d.ts'), '// SilicTS fixture declarations. Project license not selected.\nexport declare function twice(value: i32): i32;\n');
	return manifest;
}

// A hand-written project library installed as bind would install it.
function projectFixture(project, { id = 'sample', exportId = `native.${id}.add.0123456789abcdef`, targets = ['host'], ...settings } = {}) {
	const directory = path.join(project, '.uvm', 'libraries', id);
	writeJson(path.join(directory, 'binding.json'), { format: 'uvm-native-binding-v1', id, module: `@silicts-libs/${id}`, language: 'c++', targets, ...settings,
		header: path.join(project, 'sample.h'), abiVersion: 2, sources: [], includeDirectories: [project], defines: [], revision: 'fixture',
		exports: [{ name: 'add', cName: 'add', method: false, parameters: [{ name: 'left', type: 'f64', cType: 'double' }, { name: 'right', type: 'f64', cType: 'double' }],
			result: { type: 'f64', cType: 'double' }, id: exportId, version: 1 }] });
	fs.writeFileSync(path.join(directory, 'index.d.ts'), '// SilicTS fixture declarations. Project license not selected.\nexport declare function add(left: f64, right: f64): f64;\n');
	writeJson(path.join(project, 'uvm.lock.json'), { format: 'uvm-libraries-v1', libraries: [{ id, manifest: `.uvm/libraries/${id}/binding.json`, provider: 'local' }] });
	return directory;
}

test('only a linked source worktree inherits its main checkout’s versioned Clang path', t => {
	const dir = temporary();
	t.after(() => remove(dir));
	const main = path.join(dir, 'main checkout'), linked = path.join(dir, 'linked tree');
	fs.mkdirSync(main);
	const git = (...args) => execFileSync('git', args, { cwd: main, encoding: 'utf8', windowsHide: true }).trim();
	git('init', '-q');
	const tree = git('write-tree');
	const commit = git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit-tree', tree, '-m', 'fixture');
	git('worktree', 'add', '--quiet', '--detach', linked, commit);
	const binary = process.platform === 'win32' ? 'clang.exe' : 'clang';
	assert.equal(linkedCheckoutClang(main), undefined);
	assert.equal(linkedCheckoutClang(linked), path.join(fs.realpathSync(main), '.cache', 'llvm', LLVM_VERSION, 'bin', binary));
	const project = path.join(linked, 'nested app');
	fs.mkdirSync(project);
	assert.equal(linkedCheckoutClang(project), undefined);
});

test('host registries follow the uvm-host-natives-v1 contract', () => {
	const libraries = [
		{ id: 'silicts-demo', abiVersion: 2, exports: [{ id: 'native.silicts-demo.twice.1', version: 3, name: 'twice', parameters: [{ type: 'i32' }, { type: 'buffer' }], result: { type: 'string' } }] },
		{ id: 'counter-lib', abiVersion: 1, className: 'Counter', exports: [{ id: 'native.counter-lib.next.2', version: 1, name: 'next', parameters: [], result: { type: 'void' } }] },
	];
	assert.equal(hostRegistryText(libraries), 'uvm-host-natives-v1\n'
		+ 'native.silicts-demo.twice.1\t3\tsilicts-demo\ti32,buffer\tstring\t2\tuvm_library_silicts_demo_twice\t-\n'
		+ 'native.counter-lib.next.2\t1\tcounter-lib\t\tvoid\t1\tuvm_library_counter_lib_next\tuvm_library_counter_lib_dispose\n');
	const library = path.join(output, 'example', hostLibraryName());
	assert.equal(hostRegistryText(libraries, library).split('\n')[1], `library\t${library}`);
	assert.equal(hostRegistryText([]), 'uvm-host-natives-v1\n');
	assert.throws(() => hostRegistryText(libraries, 'relative.dll'), /absolute/);
	assert.throws(() => hostRegistryText([{ ...libraries[1], exports: [{ ...libraries[1].exports[0], parameters: [{ type: 'u8' }] }] }]), /cannot be loaded/);
	assert.throws(() => hostRegistryText([{ ...libraries[0], exports: [{ ...libraries[0].exports[0], id: 'native:colon' }] }]), /cannot be loaded/);
	const many = Array.from({ length: 257 }, (_, index) => ({ id: `native.many.f${index}`, version: 1, name: `f${index}`, parameters: [], result: { type: 'void' } }));
	assert.throws(() => hostRegistryText([{ id: 'many', abiVersion: 2, exports: many }]), /256/);
	assert.deepEqual(['win32', 'linux', 'darwin'].map(hostLibraryName), ['silicts-native.dll', 'libsilicts-native.so', 'libsilicts-native.dylib']);
	const windows = hostLinkArguments(['a.obj'], 'silicts-native.dll', ['uvm_library_a_f', 'uvm_library_a_dispose'], 'win32');
	assert.ok(windows.includes('-shared') && windows.includes('-fuse-ld=lld') && windows.includes('-Wl,/EXPORT:uvm_library_a_dispose'));
	assert.ok(hostLinkArguments(['a.o'], 'libsilicts-native.so', [], 'linux').includes('-lstdc++'));
	assert.ok(hostLinkArguments(['a.o'], 'libsilicts-native.dylib', [], 'darwin').includes('-dynamiclib'));
	assert.deepEqual(dependencyPaths('C:/a\\ b/x.obj: \\\r\n  "C:\\a b\\x.cpp" \\\r\n  C:\\inc\\y.h\r\n'), [path.resolve('C:\\a b\\x.cpp'), path.resolve('C:\\inc\\y.h')]);
});

test('metadata registries list SDK and project libraries and fall back to the SDK tier', () => {
	const directory = temporary();
	try {
		const sdk = sdkFixture(path.join(directory, 'sdk', 'demo', 'native')), project = path.join(directory, 'project');
		projectFixture(project);
		overrideSdkLibraries([sdk]);
		const metadata = writeNativeMetadata(project, path.join(directory, 'metadata'));
		const lines = fs.readFileSync(metadata.registry, 'utf8').split('\n');
		assert.equal(lines[0], 'uvm-host-natives-v1');
		assert.equal(lines.at(-1), '');
		assert.ok(!lines.some(line => line.startsWith('library\t')));
		assert.deepEqual(lines.slice(1, -1).map(line => line.split('\t').length), [8, 8]);
		assert.deepEqual(metadata.libraries, ['silicts-demo', 'sample']);
		assert.equal(metadata.projectError, null);
		assert.match(path.basename(metadata.registry), /^[0-9a-f]{64}\.tsv$/);
		assert.equal(writeNativeMetadata(project, path.join(directory, 'metadata')).registry, metadata.registry);
		// A fresh clone has the lockfile but not the generated manifests.
		fs.rmSync(path.join(project, '.uvm'), { recursive: true });
		const fallback = writeNativeMetadata(project, path.join(directory, 'metadata'));
		assert.deepEqual(fallback.libraries, ['silicts-demo']);
		assert.match(fallback.projectError.message, /missing/);
		assert.equal(fs.readFileSync(fallback.registry, 'utf8').split('\n').length, 3);
	} finally { remove(directory); }
});

test('SDK native libraries keep a reserved namespace and never collide with project libraries', async () => {
	const directory = temporary();
	try {
		const project = path.join(directory, 'project');
		projectFixture(project);
		const sdk = sdkFixture(path.join(directory, 'sdk', 'demo', 'native'));
		// Project libraries come first, so their include directories precede the SDK's.
		assert.deepEqual(nativeLibraries(project, { sdk: sdkLibraries([sdk]) }).map(library => library.id), ['sample', 'silicts-demo']);
		const [loaded] = sdkLibraries([sdk]);
		assert.equal(loaded.header, path.join(directory, 'sdk', 'demo', 'native', 'demo.h'));
		assert.deepEqual(loaded.sources, [path.join(directory, 'sdk', 'demo', 'native', 'demo.cpp')]);
		assert.deepEqual(loaded.includeDirectories, [path.join(directory, 'sdk', 'demo', 'native')]);
		assert.throws(() => sdkLibraries([sdk, sdk]), /more than once/);
		assert.throws(() => sdkLibraries(['relative/binding.json']), /absolute/);
		const invalid = (name, settings, pattern) => assert.throws(() => sdkLibraries([sdkFixture(path.join(directory, 'invalid', name), settings)]), pattern, name);
		invalid('prefix', { id: 'demo' }, /Invalid SDK native library manifest/);
		invalid('escape', { sources: ['../demo.cpp'] }, /relative forward-slash path/);
		invalid('absolute', { sources: [path.join(directory, 'demo.cpp').replaceAll('\\', '/')] }, /relative forward-slash path/);
		invalid('backslash', { header: 'native\\demo.h' }, /relative forward-slash path/);
		invalid('module', { module: '@silicts-libs/silicts-demo' }, /Invalid SDK native library manifest/);
		invalid('arduino', { needsArduino: true }, /Invalid SDK native library manifest/);
		invalid('identity', { exports: [{ name: 'twice', parameters: [], result: { type: 'void' }, id: 'native.other.twice.1', version: 1 }] }, /prefix/);
		// The same binding identity from both tiers is ambiguous.
		const shared = path.join(directory, 'shared');
		projectFixture(shared, { exportId: 'native.silicts-demo.twice.0123456789abcdef' });
		assert.throws(() => nativeLibraries(shared, { sdk: sdkLibraries([sdk]) }), /defined by both project native library sample and SDK native library silicts-demo/);
		overrideSdkLibraries([sdk]);
		assert.throws(() => compilerLibraries(path.join(shared, 'main.ts')), /defined by both/);
		await assert.rejects(nativeRegistryForProject(shared, { directory: path.join(directory, 'registry') }), /defined by both/);
		// Project bind and add reject the SDK prefix before any discovery or download.
		await assert.rejects(bindLibrary(project, { header: 'sample.h', name: 'silicts-sample' }), /reserved for SDK/);
		await assert.rejects(bindLibrary(project, { header: 'silicts-sample.h' }), /reserved for SDK/);
		await assert.rejects(libraryCommand(['add', 'arduino', 'silicts-x'], project), /reserved for SDK/);
		await assert.rejects(libraryCommand(['add', 'arduino', 'TFT_eSPI', '--sdk'], project), /only by bind/);
		await assert.rejects(bindSdkLibrary(project, { header: path.join(project, 'sample.h'), name: 'silicts-sample', sdkRoot: path.join(directory, 'sdk') }), /does not exist|inside/);
		// A lockfile edited by hand cannot claim the SDK prefix either: firmware
		// keeps its strict component and symbol checks for SDK libraries only.
		const claimed = path.join(directory, 'claimed');
		projectFixture(claimed, { id: 'silicts-claimed' });
		assert.throws(() => nativeLibraries(claimed, { sdk: [] }), /reserved for SDK/);
		assert.deepEqual(projectLibraryIds(['silicts-websocket', 'sample', 'tft-espi']), ['sample', 'tft-espi']);
		assert.deepEqual(projectLibraryIds(['silicts-websocket']), []);
	} finally { remove(directory); }
});

test('SDK native declarations compile for every package and link only when imported', async () => {
	const directory = temporary();
	try {
		const native = path.join(directory, 'sdk', 'demo', 'native'), sdk = sdkFixture(native);
		// An empty lockfile keeps the repository's own project libraries out of this project.
		writeJson(path.join(directory, 'uvm.lock.json'), { format: 'uvm-libraries-v1', libraries: [] });
		overrideSdkLibraries([sdk]);
		const libraries = compilerLibraries(path.join(directory, 'main.ts'));
		assert.deepEqual(Object.keys(libraries.modules), []);
		assert.deepEqual(libraries.natives.map(item => [item.source, item.id, item.effect]), [[path.join(native, 'index.d.ts'), 'native.silicts-demo.twice.0123456789abcdef', 'native-library']]);
		const binary = compileSource(`import { twice } from './sdk/demo/native/index';\nconsole.log(twice(21));\n`, { fileName: path.join(directory, 'main.ts'), target: 'desktop' });
		assert.ok(binary.includes(Buffer.from('native.silicts-demo.twice.0123456789abcdef')));
		const plain = compileSource(`console.log('plain');\n`, { fileName: path.join(directory, 'plain.ts'), target: 'desktop' });
		assert.ok(!plain.includes(Buffer.from('native.silicts-demo')));
		// The unchanged firmware builder selects SDK sources only for imports.
		const unused = await prepareNativeBuild(directory, { target: 'esp32s3', directory: path.join(directory, 'unused'), usedImports: ['uvm.gpio.write'] });
		assert.deepEqual([unused.sources, unused.libraries], [[], []]);
		const used = await prepareNativeBuild(directory, { target: 'esp32s3', directory: path.join(directory, 'used'), usedImports: ['native.silicts-demo.twice.0123456789abcdef'] });
		assert.deepEqual(used.sources, [path.join(native, 'wrapper.cpp'), path.join(native, 'demo.cpp')]);
		assert.deepEqual(used.includeDirectories, [path.join(root, 'native', 'include'), native]);
		assert.deepEqual(used.libraries, ['silicts-demo']);
		assert.match(fs.readFileSync(used.registryTsv, 'utf8'), /^native\.silicts-demo\.twice\.0123456789abcdef\t1\tsilicts-demo\ti32\ti32\t2\n$/);
	} finally { remove(directory); }
});

test('native libraries declare platform needs; undeclared libraries keep every platform feature', async () => {
	const all = [
		'lvgl-draw-al88', 'lvgl-draw-i1', 'lvgl-draw-l8', 'lvgl-grid',
		'lvgl-widget-arc', 'lvgl-widget-bar', 'lvgl-widget-button', 'lvgl-widget-buttonmatrix', 'lvgl-widget-calendar',
		'lvgl-widget-calendar-header-dropdown', 'lvgl-widget-chart', 'lvgl-widget-checkbox',
		'lvgl-widget-dropdown', 'lvgl-widget-image', 'lvgl-widget-keyboard', 'lvgl-widget-slider', 'lvgl-widget-switch',
		'lvgl-widget-tabview', 'lvgl-widget-textarea', 'lwip-ipv6', 'silicts-audio', 'silicts-fs', 'silicts-io', 'wifi-softap',
	];
	assert.deepEqual(PLATFORM_NEEDS, all);
	assert.deepEqual(libraryPlatformNeeds({ id: 'quiet', platformNeeds: [] }), { id: 'quiet', declared: true, needs: [] });
	assert.deepEqual(libraryPlatformNeeds({ id: 'grid', platformNeeds: ['lvgl-grid', 'lvgl-draw-l8'] }), { id: 'grid', declared: true, needs: ['lvgl-draw-l8', 'lvgl-grid'] });
	assert.deepEqual(libraryPlatformNeeds({ id: 'legacy' }), { id: 'legacy', declared: false, needs: all });
	// The Arduino core may use lwIP's IPv6 API whatever the library declares.
	assert.deepEqual(libraryPlatformNeeds({ id: 'tft', needsArduino: true, platformNeeds: [] }).needs, ['lwip-ipv6', 'wifi-softap']);
	for (const platformNeeds of ['lwip-ipv6', ['ipv6'], ['lvgl-grid', 'lvgl-grid'], [null]])
		assert.throws(() => libraryPlatformNeeds({ id: 'bad', platformNeeds }), /platformNeeds must be a list of distinct values/, JSON.stringify(platformNeeds));
	// The repository's WebSocket framing library includes neither lwIP nor LVGL headers.
	assert.deepEqual(sdkLibraries().map(libraryPlatformNeeds), [{ id: 'silicts-websocket', declared: true, needs: [] }]);
	const directory = temporary();
	try {
		const sdk = sdkFixture(path.join(directory, 'sdk', 'demo', 'native'), { platformNeeds: ['lvgl-grid'] });
		assert.deepEqual(sdkLibraries([sdk]).map(libraryPlatformNeeds), [{ id: 'silicts-demo', declared: true, needs: ['lvgl-grid'] }]);
		assert.throws(() => sdkLibraries([sdkFixture(path.join(directory, 'invalid'), { platformNeeds: ['grid'] })]), /SDK native library silicts-demo platformNeeds/);
		// Project manifests carry the declaration into the firmware build inputs.
		for (const [platformNeeds, expected] of [[undefined, { declared: false, needs: all }], [[], { declared: true, needs: [] }], [['lwip-ipv6'], { declared: true, needs: ['lwip-ipv6'] }]]) {
			const project = path.join(directory, `project-${expected.needs.length}-${expected.declared}`);
			projectFixture(project, { targets: ['esp32s3'], ...(platformNeeds ? { platformNeeds } : {}) });
			overrideSdkLibraries([sdk]);
			const build = await prepareNativeBuild(project, { target: 'esp32s3', directory: path.join(project, 'native'),
				usedImports: ['native.sample.add.0123456789abcdef', 'native.silicts-demo.twice.0123456789abcdef'] });
			assert.deepEqual(build.platformNeeds, [{ id: 'sample', ...expected }, { id: 'silicts-demo', declared: true, needs: ['lvgl-grid'] }]);
		}
		const invalid = path.join(directory, 'invalid-project');
		projectFixture(invalid, { platformNeeds: ['ipv6'] });
		assert.throws(() => nativeLibraries(invalid, { sdk: [] }), /Native library sample platformNeeds/);
		// Only bind accepts the option; Arduino libraries declare it in their recipe.
		await assert.rejects(libraryCommand(['add', 'arduino', 'TFT_eSPI', '--platform-needs', 'none'], directory), /supported by bind/);
	} finally { remove(directory); }
});

// Copy a std module's native sources into a throwaway SDK tree.
function sdkSources(directory) {
	const native = path.join(directory, 'sdk', 'demo', 'native');
	fs.mkdirSync(native, { recursive: true });
	fs.writeFileSync(path.join(native, 'demo.h'), '// SilicTS SDK native fixture. Project license not selected.\n#pragma once\n#include <stdint.h>\nint32_t twice(int32_t value);\nint32_t scaled(int32_t value);\n');
	fs.writeFileSync(path.join(native, 'detail.h'), '// SilicTS SDK native fixture. Project license not selected.\n#pragma once\n#define DEMO_SCALE 3\n');
	fs.writeFileSync(path.join(native, 'demo.cpp'), '// SilicTS SDK native fixture. Project license not selected.\n#include "demo.h"\n#include "detail.h"\nint32_t twice(int32_t value) { return value * 2; }\nint32_t scaled(int32_t value) { return value * DEMO_SCALE; }\n');
	return native;
}

test('bind --sdk writes a relative self-contained SDK manifest without project state', clangOptions, async () => {
	assert.ok(clang, missing);
	const directory = temporary();
	try {
		const native = sdkSources(directory), sdkRoot = path.join(directory, 'sdk');
		const options = { header: path.join(native, 'demo.h'), name: 'silicts-demo', sources: [path.join(native, 'demo.cpp')], targets: ['host', 'esp32s3'], clang, sdkRoot };
		const bound = await bindSdkLibrary(directory, options);
		const manifest = JSON.parse(fs.readFileSync(path.join(native, 'binding.json'), 'utf8'));
		assert.equal(manifest.provider, 'sdk');
		assert.equal(manifest.module, undefined);
		assert.equal(manifest.header, 'demo.h');
		assert.deepEqual(manifest.sources, ['demo.cpp']);
		assert.deepEqual(manifest.includeDirectories, ['.']);
		assert.deepEqual(manifest.targets, ['host', 'esp32s3']);
		assert.deepEqual(manifest.exports.map(item => item.name), ['twice', 'scaled']);
		assert.ok(manifest.exports.every(item => item.id.startsWith('native.silicts-demo.')));
		assert.ok(!JSON.stringify(manifest).includes(directory.replaceAll('\\', '\\\\')), 'SDK manifests contain no absolute paths');
		// Without --platform-needs the manifest declares nothing, so firmware keeps every platform feature.
		assert.equal(manifest.platformNeeds, undefined);
		assert.match(fs.readFileSync(path.join(native, 'wrapper.cpp'), 'utf8'), /#include "demo\.h"/);
		assert.match(fs.readFileSync(path.join(native, 'index.d.ts'), 'utf8'), /export declare function twice\(value: i32\): i32;/);
		assert.deepEqual(bound.exports.map(item => item.id), manifest.exports.map(item => item.id));
		for (const file of ['uvm.lock.json', 'node_modules', '.uvm']) assert.ok(!fs.existsSync(path.join(directory, file)), file);
		// Identities depend on SDK-relative paths and LF-normalized contents only.
		for (const file of ['demo.h', 'demo.cpp']) fs.writeFileSync(path.join(native, file), fs.readFileSync(path.join(native, file), 'utf8').replaceAll('\n', '\r\n'));
		const again = await bindSdkLibrary(directory, { ...options, platformNeeds: ['lwip-ipv6', 'lvgl-grid'] });
		assert.deepEqual(again.exports.map(item => item.id), manifest.exports.map(item => item.id));
		assert.equal(again.revision, manifest.revision);
		// A declaration is sorted and stays outside the binding identities.
		assert.deepEqual(JSON.parse(fs.readFileSync(path.join(native, 'binding.json'), 'utf8')).platformNeeds, ['lvgl-grid', 'lwip-ipv6']);
		await assert.rejects(bindSdkLibrary(directory, { ...options, platformNeeds: ['ipv6'] }), /platformNeeds must be a list/);
		const [loaded] = sdkLibraries([path.join(native, 'binding.json')]);
		assert.equal(loaded.header, path.join(native, 'demo.h'));
		// The command-line form uses the repository's sdk/ tree and refuses other locations.
		await assert.rejects(libraryCommand(['bind', path.join(native, 'demo.h'), '--name', 'silicts-demo', '--sdk', '--clang', clang], directory), /inside/);
		await assert.rejects(bindSdkLibrary(directory, { ...options, name: 'demo' }), /must start with silicts-/);
		await assert.rejects(bindSdkLibrary(directory, { ...options, sources: [path.join(directory, 'outside.cpp')] }), /does not exist|inside/);
	} finally { remove(directory); }
});

function exportedSymbols(library) {
	const readobj = path.join(path.dirname(clang), `llvm-readobj${process.platform === 'win32' ? '.exe' : ''}`);
	if (!fs.existsSync(readobj)) return null;
	const result = spawnSync(readobj, [process.platform === 'win32' ? '--coff-exports' : '--dyn-syms', library], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
	return result.status === 0 ? result.stdout : null;
}

test('host native builds link one cached shared library from SDK and project sources', clangOptions, async () => {
	assert.ok(clang, missing);
	const directory = temporary();
	try {
		const native = sdkSources(directory), sdkRoot = path.join(directory, 'sdk'), project = path.join(directory, 'project'), cacheRoot = path.join(directory, 'cache');
		fs.mkdirSync(project);
		const sdk = await bindSdkLibrary(directory, { header: path.join(native, 'demo.h'), name: 'silicts-demo', sources: [path.join(native, 'demo.cpp')], clang, sdkRoot });
		fs.writeFileSync(path.join(project, 'counter.h'), '// SilicTS project native fixture. Project license not selected.\n#pragma once\n#include <stdint.h>\nclass Counter {\n int32_t count = 0;\npublic:\n int32_t next(int32_t step);\n};\n');
		fs.writeFileSync(path.join(project, 'counter.cpp'), '// SilicTS project native fixture. Project license not selected.\n#include "counter.h"\nint32_t Counter::next(int32_t step) { count += step; return count; }\n');
		overrideSdkLibraries([path.join(native, 'binding.json')]);
		const counter = await bindLibrary(project, { header: 'counter.h', sources: ['counter.cpp'], name: 'counter', className: 'Counter', clang });
		const usedImports = ['uvm.gpio.write', sdk.exports[0].id, counter.exports[0].id];
		assert.equal(await buildHostNatives(project, { usedImports: ['uvm.gpio.write'], clang, cacheRoot }), null);
		const first = await buildHostNatives(project, { usedImports, clang, cacheRoot, quiet: true });
		assert.equal(first.cached, false);
		assert.deepEqual(first.libraries, ['silicts-demo', 'counter']);
		assert.equal(path.basename(first.library), hostLibraryName());
		assert.match(path.basename(path.dirname(first.library)), /^[0-9a-f]{64}$/);
		assert.equal(path.dirname(path.dirname(first.library)), cacheRoot);
		const lines = fs.readFileSync(first.registry, 'utf8').split('\n');
		assert.deepEqual(lines.slice(0, 2), ['uvm-host-natives-v1', `library\t${first.library}`]);
		assert.equal(lines.length, 2 + sdk.exports.length + counter.exports.length + 1);
		assert.ok(lines.some(line => line.endsWith('\tuvm_library_counter_next\tuvm_library_counter_dispose')));
		assert.deepEqual(fs.readdirSync(path.dirname(first.library)).sort(), ['build.json', hostLibraryName(), 'native-registry.tsv'].sort());
		assert.ok(!fs.readdirSync(cacheRoot).some(name => name.startsWith('.build-')));
		const symbols = exportedSymbols(first.library);
		if (symbols !== null) for (const name of ['uvm_library_silicts_demo_twice', 'uvm_library_silicts_demo_scaled', 'uvm_library_counter_next', 'uvm_library_counter_dispose']) assert.match(symbols, new RegExp(`\\b${name}\\b`));
		// Unchanged inputs reuse the published library without relinking.
		const modified = fs.statSync(first.library).mtimeMs;
		const second = await buildHostNatives(project, { usedImports, clang, cacheRoot, quiet: true });
		assert.equal(second.cached, true);
		assert.deepEqual([second.registry, second.library], [first.registry, first.library]);
		assert.equal(fs.statSync(second.library).mtimeMs, modified);
		// A header reached only through #include still selects a new entry.
		fs.writeFileSync(path.join(native, 'detail.h'), '// SilicTS SDK native fixture. Project license not selected.\n#pragma once\n#define DEMO_SCALE 4\n');
		const third = await buildHostNatives(project, { usedImports, clang, cacheRoot, quiet: true });
		assert.equal(third.cached, false);
		assert.notEqual(third.library, first.library);
		assert.ok(fs.existsSync(first.library), 'earlier entries are never overwritten');
		assert.equal((await buildHostNatives(project, { usedImports, clang, cacheRoot, quiet: true })).library, third.library);
		// An SDK-only selection builds a separate library.
		const sdkOnly = await buildHostNatives(project, { usedImports: [sdk.exports[1].id], clang, cacheRoot, quiet: true });
		assert.deepEqual(sdkOnly.libraries, ['silicts-demo']);
		assert.notEqual(sdkOnly.library, third.library);
		// Missing project manifests fail only for packages that import project bindings.
		fs.rmSync(path.join(project, '.uvm'), { recursive: true });
		assert.equal((await buildHostNatives(project, { usedImports: [sdk.exports[1].id], clang, cacheRoot, quiet: true })).library, sdkOnly.library);
		await assert.rejects(buildHostNatives(project, { usedImports, clang, cacheRoot, quiet: true }), /missing/);
	} finally { remove(directory); }
});

const cargoTarget = process.env.CARGO_TARGET_DIR ? path.resolve(root, process.env.CARGO_TARGET_DIR) : path.join(root, 'target');
const runtime = path.join(cargoTarget, 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');

test('silicts run loads a bound project library into the headless runtime', {
	...clangOptions, skip: clangOptions.skip || (!fs.existsSync(runtime) && 'uvm-runtime is not built; run cargo build -p uvm-runtime'),
}, async () => {
	assert.ok(clang, missing);
	// A fixed directory keeps the cache key, and so the shared .cache/native-host entry, stable across runs.
	const project = path.join(output, 'native-host-run');
	fs.rmSync(project, { recursive: true, force: true });
	fs.mkdirSync(project, { recursive: true });
	try {
		fs.writeFileSync(path.join(project, 'counter.h'), '// SilicTS project native fixture. Project license not selected.\n#pragma once\n#include <stdint.h>\nclass Counter {\n int32_t count = 0;\npublic:\n int32_t next(int32_t step);\n int32_t length(const char* text);\n};\n');
		fs.writeFileSync(path.join(project, 'counter.cpp'), '// SilicTS project native fixture. Project license not selected.\n#include "counter.h"\n#include <cstring>\nint32_t Counter::next(int32_t step) { count += step; return count; }\nint32_t Counter::length(const char* text) { return static_cast<int32_t>(std::strlen(text)); }\n');
		const cli = args => spawnSync(process.execPath, [path.join(root, 'tools', 'silicts.mjs'), ...args], {
			cwd: project, encoding: 'utf8', timeout: 120000, windowsHide: true, env: { ...process.env, UVM_RUNTIME: runtime, UVM_CLANG: clang },
		});
		for (const args of [['bind', 'counter.h', '--name', 'counter', '--class', 'Counter', '--source', 'counter.cpp'], ['build', 'main.ts', '--target', 'desktop', '-o', 'app.uvm']]) {
			if (args[0] === 'build') fs.writeFileSync(path.join(project, 'main.ts'), `import { next, length } from '@silicts-libs/counter';\nconsole.log('native', next(2), next(3), length('hello'));\n`);
			const result = cli(args);
			assert.equal(result.status, 0, result.stdout + result.stderr);
		}
		const inspected = cli(['inspect', 'app.uvm']);
		assert.equal(inspected.status, 0, inspected.stderr);
		assert.equal(JSON.parse(inspected.stdout).nativeImports.length, 2);
		for (let run = 0; run < 2; run++) {
			const result = cli(['run', 'app.uvm', '--headless']);
			assert.equal(result.status, 0, result.stderr);
			const snapshot = JSON.parse(result.stdout.split('\n').find(line => line.startsWith('{')));
			assert.deepEqual(snapshot.logs, ['native 2 5 5']);
			assert.equal(snapshot.faulted, false);
		}
		// A fresh clone without generated bindings names the missing project library.
		fs.rmSync(path.join(project, '.uvm'), { recursive: true });
		const missingBindings = cli(['run', 'app.uvm', '--headless']);
		assert.notEqual(missingBindings.status, 0);
		assert.match(missingBindings.stderr, /unsupported native import[\s\S]*Native bindings for counter are missing/);
	} finally { remove(project); }
});
