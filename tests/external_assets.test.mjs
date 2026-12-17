// uVM external asset compilation and atomic publication. No project license selected.
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync, symlinkSync, copyFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { compileSource, compileFile, compileSourceArtifact, compileFileArtifact } from '../compiler/index.mjs';
import { ImageAssets } from '../compiler/assets.mjs';
import { crc32 } from '../compiler/bytecode.mjs';
import { validateSourceMap } from '../tools/aot-debug.mjs';
import { packageSections } from './package-sections.mjs';
import { decodeReplies } from './host-replies.mjs';
import { assertSameArtifact } from './asset-fixtures.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const pixels = Buffer.from([255, 0, 0, 255, 0, 255, 0, 128]);
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'external-assets-test-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });
function directory() { const path = join(temporary, String(sequence++)); mkdirSync(path); return path; }
function png(file, width = 2, height = 1, data = pixels) { writeFileSync(file, PNG.sync.write({ width, height, data })); }
function source(images = '<Image source={logo}/>', imports = '') {
	return `import {View,Image,render} from '@uvm/ui';import {createDisplay} from '@uvm/display';
		import logo from './logo.png';${imports}
		const display=createDisplay({driver:'virtual',width:320,height:240});
		function Screen(){return <View>${images}</View>;}render(Screen,{display});`;
}
function fixture() { const dir = directory(), file = join(dir, 'main.tsx'); png(join(dir, 'logo.png')); writeFileSync(file, source()); return { dir, file }; }
function cli(args) { return spawnSync(process.execPath, [join(root, 'tools/silicts.mjs'), ...args], { cwd: temporary, encoding: 'utf8', timeout: 15000 }); }
function execute(file, commands = [], args = []) {
	const result = spawnSync(runtime, [file, ...args], { cwd: root, encoding: 'latin1', timeout: 10000,
		input: Buffer.from([...commands, 'quit', ''].join('\n')), maxBuffer: 16 * 1024 * 1024 });
	assert.equal(result.error, undefined);
	return { ...result, replies: decodeReplies(runtime, file, result.stdout) };
}
function deploy(file) {
	const destination = directory(), packageFile = join(destination, 'app.uvm');
	const result = cli(['build', file, '--assets', 'external', '-o', packageFile]);
	assert.equal(result.status, 0, result.stderr);
	return packageFile;
}

test('artifact APIs retain embedded bytes and emit deterministic GUI sidecars without writing', () => {
	const { dir, file } = fixture(), before = readdirSync(dir).sort();
	const embedded = compileFile(file);
	assert.deepEqual(compileFile(file, { assets: 'embedded' }), embedded);
	const embeddedArtifact = compileFileArtifact(file);
	assert.deepEqual(embeddedArtifact.binary, embedded);
	assert.deepEqual(embeddedArtifact.assets, []);
	validateSourceMap(embeddedArtifact.sourceMap, embedded);
	assertSameArtifact(compileFileArtifact(file), embeddedArtifact);
	assert.equal(embedded.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	const artifact = compileFileArtifact(file, { assets: 'external' });
	validateSourceMap(artifact.sourceMap, artifact.binary);
	assert.equal(artifact.binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.equal(artifact.binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION); assert.equal(artifact.binary.readUInt16LE(6), CURRENT_PACKAGE_VERSION);
	// The image and the default normal face: no style selects the bold face.
	assert.equal(artifact.assets.length, 2);
	assert.equal(artifact.assets.filter(asset => asset.path.endsWith('.ttf')).length, 1);
	const dimensions = Buffer.from([2, 0, 1, 0]);
	const path = `assets/${createHash('sha256').update(dimensions).update(pixels).digest('hex')}.rgba8`;
	assert.deepEqual(artifact.assets[0], { format: 'rgba8', width: 2, height: 1, data: pixels, path, crc32: crc32(pixels) });
	const location = artifact.binary.indexOf(path);
	assert.ok(location > 0);
	assert.equal(artifact.binary.readUInt8(location - 13), 1);
	assert.equal(artifact.binary.readUInt16LE(location - 12), 2);
	assert.equal(artifact.binary.readUInt16LE(location - 10), 1);
	assert.equal(artifact.binary.readUInt32LE(location - 8), pixels.length);
	assert.equal(artifact.binary.readUInt32LE(location - 4), path.length);
	assert.equal(artifact.binary.readUInt32LE(location + path.length), crc32(pixels));
	// Empty raw-resource table, absent touch, and explicit upright RGB orientation.
	const sections = packageSections(artifact.binary);
	assert.deepEqual(artifact.binary.subarray(sections.resources, sections.displayOrientation + 7), Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
	assertSameArtifact(compileSourceArtifact(readFileSync(file, 'utf8'), { fileName: file, assets: 'external' }), artifact);
	assert.deepEqual(readdirSync(dir).sort(), before);
	assert.throws(() => compileFile(file, { assets: 'external' }), /compileSourceArtifact or compileFileArtifact/);
	assert.throws(() => compileSource('', { assets: 'other' }), /embedded or external/);
	assert.throws(() => compileSourceArtifact('', { assets: null }), /embedded or external/);
	const unused = compileSourceArtifact(`import unused from './missing.png';console.log('No images');`, { fileName: join(dir, 'main.ts'), assets: 'external' });
	assert.equal(unused.binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC); assert.deepEqual(unused.assets, []);
});

test('external asset identity includes dimensions and deduplicates pixels independently of source names', () => {
	const { dir, file } = fixture();
	png(join(dir, 'duplicate.png')); png(join(dir, 'tall.png'), 1, 2);
	const artifact = compileSourceArtifact(source('<Image source={logo}/><Image source={copy}/><Image source={tall}/>',
		`import copy from './duplicate.png';import tall from './tall.png';`), { fileName: file, assets: 'external' });
	assert.equal(artifact.assets.filter(asset => asset.path.endsWith('.rgba8')).length, 2);
	assert.notEqual(artifact.assets[0].path, artifact.assets[1].path);
	assert.deepEqual(artifact.assets[0].data, artifact.assets[1].data);
});

test('external asset aggregate allows 64 MiB while embedded retains its 4 MiB cap', () => {
	const dir = directory(), external = new ImageAssets('external'), embedded = new ImageAssets();
	for (let index = 0; index < 16; index++) {
		const file = join(dir, `${index}.png`), data = Buffer.alloc(4 * 1024 * 1024, index);
		png(file, 1024, 1024, data); external.add(file);
		if (index === 0) embedded.add(file);
		else if (index === 1) assert.throws(() => embedded.add(file), /4 MiB/);
	}
	assert.equal(external.bytes, 64 * 1024 * 1024);
	png(join(dir, 'extra.png'), 1, 1, Buffer.from([1, 2, 3, 4]));
	assert.throws(() => external.add(join(dir, 'extra.png')), /64 MiB/);
});

test('CLI publishes exact reusable sidecars before the package and preserves unrelated assets', () => {
	const { dir, file } = fixture(), packageFile = join(dir, 'deploy', 'app.uvm');
	const expected = compileFileArtifact(file, { assets: 'external', packageVersion: 40 });
	const build = () => cli(['build', file, '--assets', 'external', '-o', packageFile]);
	const first = build(); assert.equal(first.status, 0, first.stderr);
	assert.deepEqual(readFileSync(packageFile), expected.binary);
	assert.deepEqual(JSON.parse(readFileSync(`${packageFile}.map.json`, 'utf8')), expected.sourceMap);
	validateSourceMap(expected.sourceMap, readFileSync(packageFile));
	const sidecar = join(dirname(packageFile), expected.assets[0].path), mtime = statSync(sidecar).mtimeMs;
	assert.deepEqual(readFileSync(sidecar), pixels);
	writeFileSync(join(dirname(sidecar), 'unrelated.keep'), 'another package');
	const second = build(); assert.equal(second.status, 0, second.stderr);
	assert.equal(statSync(sidecar).mtimeMs, mtime);
	assert.deepEqual(readdirSync(dirname(sidecar)).sort(), [...expected.assets.map(asset => asset.path.slice(7)), 'unrelated.keep'].sort());
	assert.deepEqual(readdirSync(dirname(packageFile)).sort(), ['app.uvm', 'app.uvm.map.json', 'assets']);
	const other = cli(['build', file, '--assets', 'external', '-o', join(dirname(packageFile), 'other.uvm')]);
	assert.equal(other.status, 0, other.stderr);
	const embedded = cli(['build', file, '--assets', 'embedded', '-o', packageFile]);
	assert.equal(embedded.status, 0, embedded.stderr);
	assert.equal(readFileSync(packageFile).toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	validateSourceMap(JSON.parse(readFileSync(`${packageFile}.map.json`, 'utf8')), readFileSync(packageFile));
	assert.deepEqual(readFileSync(sidecar), pixels);
});

test('CLI rejects conflicting asset contents without replacing the existing package or unrelated files', () => {
	const { dir, file } = fixture(), packageFile = join(dir, 'app.uvm');
	const artifact = compileFileArtifact(file, { assets: 'external' });
	mkdirSync(join(dir, 'assets'));
	const conflicting = Buffer.alloc(pixels.length, 44), sidecar = join(dir, artifact.assets[0].path);
	writeFileSync(sidecar, conflicting); writeFileSync(packageFile, 'previous package');
	const result = cli(['build', file, '--assets', 'external', '-o', packageFile]);
	assert.equal(result.status, 1); assert.match(result.stderr, /collision or corruption/);
	assert.equal(readFileSync(packageFile, 'utf8'), 'previous package');
	assert.deepEqual(readFileSync(sidecar), conflicting);
	assert.deepEqual(readdirSync(join(dir, 'assets')), [artifact.assets[0].path.slice(7)]);
});

test('CLI refuses an asset directory link and invalid asset options before publication', t => {
	const { dir, file } = fixture(), elsewhere = directory(), packageFile = join(dir, 'app.uvm');
	try { symlinkSync(elsewhere, join(dir, 'assets'), process.platform === 'win32' ? 'junction' : 'dir'); }
	catch (error) { if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) { t.skip('Creating filesystem links is unavailable'); return; } throw error; }
	const result = cli(['build', file, '--assets', 'external', '-o', packageFile]);
	assert.equal(result.status, 1); assert.match(result.stderr, /directory, not a link/);
	assert.deepEqual(readdirSync(elsewhere), []);
	for (const args of [['build', file, '--assets', 'other'], ['run', packageFile, '--assets', 'external'], ['inspect', packageFile, '--assets', 'embedded']]) {
		const result = cli(args); assert.equal(result.status, 1); assert.match(result.stderr, /embedded or external|only supported by build/);
	}
});

test('external packages relocate independently of cwd and application source', () => {
	const { dir, file } = fixture(), original = deploy(file), relocated = directory();
	const manifest = compileFileArtifact(file, { assets: 'external' }).assets;
	const moved = join(relocated, 'app.uvm');
	mkdirSync(join(relocated, 'assets')); copyFileSync(original, moved);
	for (const asset of manifest) {
		copyFileSync(join(dirname(original), asset.path), join(relocated, asset.path));
		rmSync(join(dirname(original), asset.path));
	}
	rmSync(original); rmSync(file); rmSync(join(dir, 'logo.png'));
	const result = execute(moved, ['asset 0', 'assets', 'dispose', 'asset 0', 'reset', 'asset 0']);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.replies[0].faulted, false);
	assert.equal(result.replies[0].assets[0].storage, 'external');
	assert.equal(result.replies[0].assets[0].path, manifest[0].path);
	for (const index of [1, 4, 6]) {
		assert.equal(result.replies[index].type, 'asset');
		assert.deepEqual(Buffer.from(result.replies[index].asset.data, 'base64'), pixels);
	}
	assert.deepEqual(Buffer.from(result.replies[2].assets[0].data, 'base64'), pixels);
	assert.equal(result.replies[3].disposed, true); assert.equal(result.replies[5].disposed, false);
});

test('external reads validate missing, truncated, oversized and corrupt sidecars on demand', () => {
	const { file } = fixture(), packageFile = deploy(file);
	const sidecar = join(dirname(packageFile), compileFileArtifact(file, { assets: 'external' }).assets[0].path);
	for (const content of [null, pixels.subarray(0, pixels.length - 1), Buffer.concat([pixels, Buffer.from([0])]), Buffer.alloc(pixels.length, 12)]) {
		if (content === null) rmSync(sidecar); else writeFileSync(sidecar, content);
		const inspected = execute(packageFile, [], ['--inspect']);
		assert.equal(inspected.status, 0, inspected.stderr); assert.equal(inspected.replies[0].type, 'package');
		const result = execute(packageFile, ['asset 0', 'snapshot', 'asset 999']);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.replies[0].faulted, false);
		assert.equal(result.replies[1].type, 'error');
		assert.equal(result.replies[2].faulted, false);
		assert.equal(result.replies[3].type, 'error'); assert.match(result.replies[3].message, /asset ID/);
	}
	writeFileSync(sidecar, pixels);
	const recovered = execute(packageFile, ['asset 0']);
	assert.deepEqual(Buffer.from(recovered.replies[1].asset.data, 'base64'), pixels);
});

test('external catalogs larger than 4 MiB require individual reads and remain small packages', () => {
	const { dir, file } = fixture(), large = Buffer.alloc(4 * 1024 * 1024, 17);
	png(join(dir, 'large.png'), 1024, 1024, large);
	const content = source('<Image source={logo}/><Image source={large}/>', `import large from './large.png';`);
	writeFileSync(file, content);
	assert.throws(() => compileFile(file), /4 MiB/);
	const packageFile = deploy(file);
	assert.ok(statSync(packageFile).size < 4096);
	const result = execute(packageFile, ['assets', 'asset 0', 'asset 1']);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.replies[0].assets.reduce((sum, asset) => sum + asset.byteLength, 0), large.length + pixels.length);
	assert.equal(result.replies[1].type, 'error'); assert.match(result.replies[1].message, /bulk.*4 MiB/);
	assert.deepEqual(Buffer.from(result.replies[2].asset.data, 'base64'), pixels);
	assert.deepEqual(Buffer.from(result.replies[3].asset.data, 'base64'), large);
});

test('External images compose with retained bindings, serial buffers and finally without replaying output', () => {
	const { file } = fixture();
	writeFileSync(file, `import {View,Image,Progress,Text,render} from '@uvm/ui';import {createDisplay} from '@uvm/display';
		import {state} from '@uvm/core';import {uart} from '@uvm/hardware';import logo from './logo.png';
		const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});const count=state(1);
		serial.onData(buffer=>{try{serial.write(buffer);count.value+=buffer.length;throw new Error('frame');}
		catch(error){console.error(error);}finally{console.log('cleanup');}});
		serial.write('ready');console.log('startup');const display=createDisplay({driver:'virtual',width:320,height:240});
		function Screen(){return <View><View visible={true}><Image source={logo}/><Progress value={count.value}/><Text>{count.value}</Text></View></View>;}
		render(Screen,{display});`);
	const result = execute(deploy(file), ['asset 0', 'serial 1 00ff', 'asset 0', 'assets', 'snapshot', 'reset']);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.replies[0].logs, ['startup']);
	assert.deepEqual(result.replies[0].serialTx, [{ port: 1, data: '7265616479' }]);
	assert.equal(result.replies[1].type, 'asset');
	assert.deepEqual(result.replies[2].logs, ['Error: frame', 'cleanup']);
	assert.deepEqual(result.replies[2].logLevels, ['error', 'log']);
	assert.deepEqual(result.replies[2].serialTx, [{ port: 1, data: '00ff' }]);
	assert.equal(result.replies[2].states[0].value, 3);
	assert.equal(result.replies[2].metrics.bindingsEvaluated, 2);
	assert.equal(result.replies[3].type, 'asset'); assert.equal(result.replies[4].type, 'assets');
	assert.deepEqual(result.replies[5].logs, []); assert.deepEqual(result.replies[5].serialTx, []);
	assert.equal(result.replies[5].states[0].value, 3);
	assert.deepEqual(result.replies[6].logs, ['startup']);
	assert.deepEqual(result.replies[6].serialTx, [{ port: 1, data: '7265616479' }]);
	assert.equal(result.replies[6].states[0].value, 1);
});
