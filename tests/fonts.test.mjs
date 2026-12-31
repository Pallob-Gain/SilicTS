// SilicTS typed TrueType asset producer regressions. Project license not selected.
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve, toNamespacedPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { crc32 } from '../compiler/bytecode.mjs';
import { FontAssets, MAX_FONT_BYTES, preflightTrueType } from '../compiler/fonts.mjs';
import { packageSections } from './package-sections.mjs';
import { assertSameArtifact } from './asset-fixtures.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), output = join(root, 'out');
const directory = process.env.UVM_LVGL_SOURCE ? resolve(process.env.UVM_LVGL_SOURCE) : join(toolchainPaths().vendorRoot, 'vendor/lvgl');
const regular = readFileSync(join(directory, 'fonts/DejaVuSans.ttf'));
const bold = readFileSync(join(directory, 'fonts/Montserrat-Bold.ttf'));
let temporary;
before(() => {
	mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'font-producer-'));
	writeFileSync(join(temporary, 'regular.ttf'), regular); writeFileSync(join(temporary, 'copy.ttf'), regular); writeFileSync(join(temporary, 'bold.ttf'), bold);
});
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });

function compile(style = '', { body = '<Text>Readable</Text>', prefix = '', imports = '', ...options } = {}) {
	return compileSourceArtifact(`import {View,Text,Button,render} from '@silicts/ui';
		import {createDisplay} from '@silicts/display'; import regular from './regular.ttf'; import bold from './bold.ttf'; ${imports}
		${prefix} const display=createDisplay({driver:'virtual',width:320,height:240});
		function Screen(){return <View ${style ? `style={{${style}}}` : ''}>${body}</View>;} render(Screen,{display});`,
	{ fileName: join(temporary, 'main.tsx'), ...options });
}
function fonts(bytes) {
	const sections = packageSections(bytes);
	let offset = sections.fonts;
	const u8 = () => bytes.readUInt8(offset++);
	const u16 = () => { const n = bytes.readUInt16LE(offset); offset += 2; return n; };
	const u32 = () => { const n = bytes.readUInt32LE(offset); offset += 4; return n; };
	const string = () => { const length = u32(), value = bytes.toString('utf8', offset, offset + length); offset += length; return value; };
	const faces = Array.from({ length: u16() }, () => {
		const format = u8(), byteLength = u32(), crc32 = u32(), storage = u8();
		if (storage) return { format, byteLength, crc32, storage, path: string() };
		const data = bytes.subarray(offset, offset + byteLength); offset += byteLength;
		return { format, byteLength, crc32, storage, data };
	});
	const families = Array.from({ length: u16() }, () => ({ normal: u16(), bold: u16() }));
	const defaultFamily = u16(), refs = Array.from({ length: u16() }, () => ({ widget: u16(), family: u16() }));
	// UVM28+ GUI packages follow the font tables with the audio section.
	assert.equal(offset, sections.audio ?? bytes.length);
	return { faces, families, defaultFamily, refs };
}

test('GUI37 carries current default faces while headless26 and legacy1 stay compatible', () => {
	const result = compile();
	assert.equal(result.binary.subarray(0, 4).toString(), CURRENT_PACKAGE_MAGIC);
	assert.equal(result.binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION); assert.equal(result.binary.readUInt16LE(6), CURRENT_PACKAGE_VERSION);
	// No style can select bold, so the default bold face is not packaged.
	const metadata = fonts(result.binary);
	assert.deepEqual(metadata.faces.map(face => face.data), [regular]);
	assert.deepEqual(metadata.families, [{ normal: 0, bold: 0 }]);
	assert.equal(metadata.defaultFamily, 0); assert.deepEqual(metadata.refs, []); assert.deepEqual(result.assets, []);
	const heavy = fonts(compile('', { body: '<Text style={{fontWeight:"bold"}}>Heavy</Text>' }).binary);
	assert.deepEqual(heavy.faces.map(face => face.data), [regular, bold]);
	assert.deepEqual(heavy.families, [{ normal: 0, bold: 1 }]);
	assert.deepEqual(fonts(compile('fontWeight:"normal"').binary).faces.map(face => face.data), [regular]);
	const headless = compileSourceArtifact(`import unused from './missing.ttf'; console.log('No display');`, { fileName: join(temporary, 'main.ts'), assets: 'external' });
	assert.equal(headless.binary.subarray(0, 4).toString(), CURRENT_PACKAGE_MAGIC); assert.deepEqual(headless.assets, []);
	assert.throws(() => compileSourceArtifact(`import {View,Text} from '@silicts/ui';export function App(){return <View><Text>Legacy</Text></View>;}`), /main\.ts bootstrap/);
});

test('root custom single-face family excludes default bold and is inherited without repeated references', () => {
	const result = compile('fontFamily:regular', { body: '<View><Text style={{fontWeight:"bold"}}>Same face</Text></View>' });
	const metadata = fonts(result.binary);
	assert.equal(metadata.faces.length, 1); assert.deepEqual(metadata.faces[0].data, regular);
	assert.deepEqual(metadata.families, [{ normal: 0, bold: 0 }]);
	assert.deepEqual(metadata.refs, [{ widget: 0, family: 0 }]);
	assert.equal(metadata.defaultFamily, 0);
	assert.equal(result.binary.includes(Buffer.from('fontFamily')), false, 'Font references remain outside opaque style JSON');
});

test('default font loading accepts Rust-canonical Windows extended paths', { skip: process.platform !== 'win32' }, () => {
	const old = process.env.UVM_LVGL_SOURCE;
	try {
		process.env.UVM_LVGL_SOURCE = toNamespacedPath(directory);
		assert.deepEqual(fonts(compile('', { body: '<Text style={{fontWeight:"bold"}}>Heavy</Text>' }).binary).faces.map(face => face.data), [regular, bold]);
	} finally {
		if (old === undefined) delete process.env.UVM_LVGL_SOURCE;
		else process.env.UVM_LVGL_SOURCE = old;
	}
});

test('explicit normal/bold mappings, imported aliases and content deduplication stay static', () => {
	const result = compile('fontFamily:family,fontWeight:"bold"', {
		prefix: 'const family={normal:regular,bold};', imports: `import copy from './copy.ttf';`,
		body: '<Text style={{fontFamily:copy}}>Single</Text><Button style={{fontFamily:{normal:regular,bold}}}>Pair</Button>',
	});
	const metadata = fonts(result.binary);
	assert.equal(metadata.faces.length, 2);
	assert.deepEqual(metadata.families, [{ normal: 0, bold: 1 }, { normal: 0, bold: 0 }]);
	assert.deepEqual(metadata.refs, [{ widget: 0, family: 0 }, { widget: 1, family: 1 }, { widget: 2, family: 0 }]);
	assert.deepEqual(fonts(compile('fontFamily:{normal:regular}').binary).families, [{ normal: 0, bold: 0 }]);
	const normalOnly = compile('fontFamily:family', { prefix: 'const family={normal:regular} as const;' });
	assert.deepEqual(fonts(normalOnly.binary).families, [{ normal: 0, bold: 0 }]);
});

test('external font sidecars contain original bounded bytes and full checksums', () => {
	const result = compile('fontFamily:{normal:regular,bold},fontWeight:"bold"', { assets: 'external' });
	const metadata = fonts(result.binary);
	assert.equal(result.assets.length, 2); assert.ok(result.binary.length < regular.length);
	for (const [index, face] of metadata.faces.entries()) {
		assert.equal(face.format, 0); assert.equal(face.storage, 1); assert.match(face.path, /^assets\/[0-9a-f]{64}\.ttf$/);
		assert.equal(face.path, result.assets[index].path); assert.equal(face.byteLength, result.assets[index].data.length);
		assert.equal(face.crc32, crc32(result.assets[index].data));
	}
	assertSameArtifact(compile('fontFamily:{normal:regular,bold},fontWeight:"bold"', { assets: 'external' }), result);
	// Without a bold style the bold sidecar is neither referenced nor emitted.
	const normal = compile('fontFamily:{normal:regular,bold}', { assets: 'external' });
	assert.deepEqual(normal.assets.map(asset => asset.data), [regular]);
	assert.deepEqual(fonts(normal.binary).families, [{ normal: 0, bold: 0 }]);
});

test('bold faces follow static and reactive fontWeight, renumbering the faces kept', () => {
	// Families whose bold face is unused collapse to their normal face; a family
	// that then equals another shares its entry.
	const unused = fonts(compile('fontFamily:{normal:regular,bold}', { body: '<Text style={{fontFamily:regular}}>Same</Text>' }).binary);
	assert.deepEqual(unused.faces.map(face => face.data), [regular]);
	assert.deepEqual(unused.families, [{ normal: 0, bold: 0 }]);
	assert.deepEqual(unused.refs, [{ widget: 0, family: 0 }, { widget: 1, family: 0 }]);
	// A face referenced only as bold is dropped and the later faces renumber.
	const later = fonts(compile('fontFamily:{normal:bold,bold:regular}', { body: '<Text style={{fontFamily:bold}}>Bold as normal</Text>' }).binary);
	assert.deepEqual(later.faces.map(face => face.data), [bold]);
	assert.deepEqual(later.families, [{ normal: 0, bold: 0 }]);
	// A style binding can select bold at run time, so it keeps every bold face.
	const reactive = compileSourceArtifact(`import {View,Text,state,render} from '@silicts/ui';
		import {createDisplay} from '@silicts/display';
		const display=createDisplay({driver:'virtual',width:320,height:240});
		function Screen(){const heavy=state(false);return <View><Text style={{fontWeight:heavy.value?'bold':'normal'}}>Maybe</Text></View>;}
		render(Screen,{display});`, { fileName: join(temporary, 'main.tsx') });
	assert.deepEqual(fonts(reactive.binary).faces.map(face => face.data), [regular, bold]);
	assert.deepEqual(fonts(reactive.binary).families, [{ normal: 0, bold: 1 }]);
	// The face table itself: without bold, families keep only normal faces.
	const assets = new FontAssets();
	const pair = assets.pair(assets.add(join(temporary, 'regular.ttf')), assets.add(join(temporary, 'bold.ttf')));
	assets.refs.push({ widget: 0, family: pair });
	assert.deepEqual(assets.finish([{}], { bold: false }).families, [{ normal: 0, bold: 0 }]);
	assert.deepEqual(assets.finish([{}], { bold: true }).families, [{ normal: 0, bold: 1 }]);
});

test('native controls accept inherited or explicit font families', () => {
	const result = compile('fontFamily:regular', { imports: `import {TextInput,Dropdown} from '@silicts/widgets';`,
		body: '<TextInput value={"text"} style={{fontFamily:bold}}/><Dropdown selected={0} options={["First"]}/>' });
	assert.deepEqual(fonts(result.binary).refs, [{ widget: 0, family: 0 }, { widget: 1, family: 1 }]);
});

test('font values cannot be forged, read dynamically, or imported through unsupported forms', () => {
	for (const style of ['fontFamily:"regular.ttf"', 'fontFamily:{normal:"regular.ttf"}', 'fontFamily:{bold:regular}'])
		assert.throws(() => compile(style), /FontFamily|FontSource|normal/);
	assert.throws(() => compile('fontFamily:fake', { prefix: 'const fake={} as import("@silicts/ui").FontSource;' }),
		/Unsafe type assertion: missing property __silictsFontSource/);
	assert.throws(() => compile('fontFamily:missing', { imports: `import missing from './missing.ttf';` }), /Cannot compile font/);
	assert.throws(() => compile('fontFamily:named', { imports: `import {default as named} from './regular.ttf';` }), /relative default import/);
	assert.throws(() => compile('fontFamily:absolute', { imports: `import absolute from 'external.ttf';` }), /relative default import/);
	assert.throws(() => compile('fontFamily:regular', { prefix: 'console.log(regular);' }), /Unsupported|Unknown|runtime|value|scalar/i);
	assert.throws(() => compile('fontFamily:family', { prefix: 'const family={normal:regular};console.log(family);' }), /scalar configuration values/);
	assert.throws(() => compileSourceArtifact(`import {View} from '@silicts/ui';import regular from './regular.ttf';export function App(){return <View style={{fontFamily:regular}}/>;}`, { fileName: join(temporary, 'app.tsx') }), /main.ts bootstrap/);
	assert.throws(() => compile('fontFamily:regular,fontSize:257'), /fontSize.*256/);
	assert.doesNotThrow(() => compile('fontFamily:regular,fontSize:256'));
});

test('font preflight rejects unsupported containers, truncated tables and oversized sources', () => {
	for (const bytes of [Buffer.from('wOFFnot-a-font'), Buffer.alloc(MAX_FONT_BYTES + 1), Buffer.from(regular.subarray(0, 100))])
		assert.throws(() => preflightTrueType(bytes), /Unsupported font|table/);
	const malformed = Buffer.from(regular); malformed.writeUInt32BE(malformed.length, 20);
	assert.throws(() => preflightTrueType(malformed), /bounds/);
	const file = join(temporary, 'huge.ttf'); writeFileSync(file, Buffer.alloc(MAX_FONT_BYTES + 1));
	assert.throws(() => new FontAssets().add(file), /4 MiB/);
});

test('external font aggregate is bounded independently of content deduplication', () => {
	const assets = new FontAssets('external');
	const padded = Buffer.alloc(MAX_FONT_BYTES); regular.copy(padded);
	for (let i = 0; i < 16; i++) {
		padded[padded.length - 1] = i;
		const file = join(temporary, `padded-${i}.ttf`); writeFileSync(file, padded);
		assets.add(file);
	}
	const duplicate = join(temporary, 'duplicate.ttf'); writeFileSync(duplicate, padded);
	assert.equal(assets.add(duplicate), 15);
	padded[padded.length - 1] = 16;
	const overflow = join(temporary, 'overflow.ttf'); writeFileSync(overflow, padded);
	assert.throws(() => assets.add(overflow), /64 MiB/);
});
