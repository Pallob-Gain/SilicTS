// uVM embedded PNG compiler/runtime tests. No project license selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { compileSource, compileSourceArtifact } from '../compiler/index.mjs';
import { crc32, encodePackage } from '../compiler/bytecode.mjs';
import { decodePng, ImageAssets, panelPixels } from '../compiler/assets.mjs';
import { createBoardPolicy } from '../hardware/catalog.mjs';
import { decodeReplies } from './host-replies.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const redGreen = Buffer.from([255, 0, 0, 255, 0, 255, 0, 128]);
const blueWhite = Buffer.from([0, 0, 255, 0, 255, 255, 255, 255]);
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'assets-test-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });

function chunk(type, data = Buffer.alloc(0)) {
	const packed = Buffer.alloc(data.length + 12);
	packed.writeUInt32BE(data.length); packed.write(type, 4); data.copy(packed, 8);
	packed.writeUInt32BE(crc32(packed.subarray(4, packed.length - 4)), packed.length - 4);
	return packed;
}
function png({ width = 1, height = 1, depth = 8, color = 6, interlace = 0,
	raw = Buffer.from([0, 255, 0, 0, 255]), before = [], after = [], compressed } = {}) {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width); header.writeUInt32BE(height, 4);
	header[8] = depth; header[9] = color; header[12] = interlace;
	return Buffer.concat([signature, chunk('IHDR', header), ...before, chunk('IDAT', compressed ?? deflateSync(raw)), ...after, chunk('IEND')]);
}
function rgba(width, height, pixels) {
	const rows = [];
	for (let y = 0; y < height; y++) rows.push(Buffer.from([0]), pixels.subarray(y * width * 4, (y + 1) * width * 4));
	return png({ width, height, raw: Buffer.concat(rows) });
}
function asset(name, bytes) { const file = join(temporary, name); writeFileSync(file, bytes); return file; }
function compile(children = '<Image source={logo}/>', { imports = '', prefix = '', files = {}, ...options } = {}) {
	return compileSource(`import {View,Image,Text,Button,render} from '@uvm/ui';
		import {createDisplay} from '@uvm/display'; import logo from './logo.png'; ${imports}
		${prefix} const display=createDisplay({driver:'virtual',width:320,height:240});
		function Screen(){return <View>${children}</View>;} render(Screen,{display});`,
	{ fileName: join(temporary, 'main.tsx'), files, ...options });
}
function execute(binary, commands = [], options = {}) {
	const file = asset(`${sequence++}.uvm`, binary);
	const result = spawnSync(runtime, [file], { cwd: root, encoding: 'latin1', timeout: 10000,
		maxBuffer: 16 * 1024 * 1024, input: Buffer.from([...commands, 'quit', ''].join('\n')), ...options });
	assert.equal(result.error, undefined);
	assert.equal(result.status, 0, result.stderr);
	return decodeReplies(runtime, file, result.stdout);
}

test('every supported PNG color type and bit depth normalizes to straight RGBA8', () => {
	for (const [color, depths, channels] of [[0, [1, 2, 4, 8, 16], 1], [2, [8, 16], 3],
		[3, [1, 2, 4, 8], 1], [4, [8, 16], 2], [6, [8, 16], 4]]) {
		for (const depth of depths) {
			const samples = Buffer.alloc(Math.ceil(channels * depth / 8), color === 3 ? 0 : 255);
			const before = color === 3 ? [chunk('PLTE', Buffer.from([255, 255, 255])), chunk('tRNS', Buffer.from([128]))] : [];
			const result = decodePng(png({ depth, color, raw: Buffer.concat([Buffer.from([0]), samples]), before }));
			assert.deepEqual([...result.data], [255, 255, 255, color === 3 ? 128 : 255], `type ${color}, depth ${depth}`);
		}
	}
	const transparent = decodePng(png({ color: 2, raw: Buffer.from([0, 12, 34, 56]),
		before: [chunk('tRNS', Buffer.from([0, 12, 0, 34, 0, 56]))] }));
	assert.equal(transparent.data[3], 0);
});

test('PNG preflight rejects malformed chunks, unsupported formats and decompression overflow', () => {
	const corrupted = png(); corrupted[corrupted.length - 1] ^= 1;
	for (const [bytes, error] of [
		[Buffer.from('not a PNG'), /signature/], [corrupted, /CRC/],
		[png().subarray(0, 30), /Truncated/], [Buffer.concat([png(), Buffer.from([0])]), /trailing/],
		[png({ width: 0 }), /dimensions/], [png({ width: 1025 }), /dimensions/],
		[png({ interlace: 1 }), /Interlaced/], [png({ color: 2, depth: 4 }), /color type or bit depth/],
		[png({ before: [chunk('acTL', Buffer.alloc(8))] }), /APNG/],
		[png({ before: [chunk('ABCD')] }), /critical/],
		[png({ color: 3 }), /missing palette/],
		[png({ raw: Buffer.alloc(1024 * 1024) }), /larger than|size|length/i],
		[png({ raw: Buffer.from([0, 1]) }), /size/],
		[png({ compressed: Buffer.concat([deflateSync(Buffer.from([0, 255, 0, 0, 255])), Buffer.from([0])]) }), /stream length/],
		[png({ after: [chunk('tEXt', Buffer.from('key\0value')), chunk('IDAT')] }), /order/],
		[png({ before: [chunk('tRNS', Buffer.from([0]))] }), /transparency/],
		[png({ raw: Buffer.from([5, 255, 0, 0, 255]) }), /filter/i],
	]) assert.throws(() => decodePng(bytes), error);
});

test('PNG source bytes are bounded before file allocation and decoding', () => {
	const file = asset('oversized.png', Buffer.alloc(8 * 1024 * 1024 + 1));
	assert.throws(() => new ImageAssets().add(file), /no larger than 8 MiB/);
	assert.throws(() => decodePng(Buffer.alloc(8 * 1024 * 1024 + 1)), /8 MiB/);
});

test('asset collection deduplicates decoded pixels and dimensions without applying gamma', () => {
	const assets = new ImageAssets();
	const gamma = Buffer.alloc(4); gamma.writeUInt32BE(45455);
	const original = png({ width: 2, raw: Buffer.concat([Buffer.from([0]), redGreen]) });
	const withGamma = png({ width: 2, raw: Buffer.concat([Buffer.from([0]), redGreen]), before: [chunk('gAMA', gamma)] });
	assert.equal(assets.add(asset('dedup-a.png', original)), 0);
	assert.equal(assets.add(asset('dedup-b.png', withGamma)), 0);
	assert.equal(assets.add(asset('dedup-c.png', rgba(1, 2, redGreen))), 1);
	assert.deepEqual(assets.assets[0].data, redGreen);
	assert.equal(assets.bytes, 16);
});

test('distinct asset count and total decoded storage limits allow the exact boundary', () => {
	const assets = new ImageAssets();
	for (let index = 0; index < 128; index++)
		assert.equal(assets.add(asset(`count-${index}.png`, rgba(1, 1, Buffer.from([index, 0, 0, 255])))), index);
	assert.throws(() => assets.add(asset('count-overflow.png', rgba(1, 1, Buffer.from([128, 0, 0, 255])))), /128/);
	const full = new ImageAssets();
	full.add(asset('full.png', rgba(1024, 1024, Buffer.alloc(4 * 1024 * 1024))));
	assert.equal(full.bytes, 4 * 1024 * 1024);
	assert.throws(() => full.add(asset('extra.png', rgba(1, 1, Buffer.from([0, 0, 0, 255])))), /4 MiB/);
});

test('compiled assets are portable, preserve pixels and distinct import identities, and reset with UI state', () => {
	asset('logo.png', rgba(2, 1, redGreen)); asset('other.png', rgba(1, 2, blueWhite));
	asset('same.png', rgba(2, 1, redGreen));
	const component = `import {View,Image,Text,Button} from '@uvm/ui'; import {state} from '@uvm/core';
		import first from './logo.png'; import second from './other.png'; import duplicate from './same.png';
		import unused from './missing.png'; const alias=first;
		export function Screen(){const count=state(0); return <View>
		<Image source={alias}/><Image source={second} fit="cover" style={{width:8}}/>
		<Image source={duplicate} fit={'stretch'} style={{height:6,backgroundColor:'#fff'}}/>
		<Text>{count.value}</Text><Button onClick={()=>count.value++}>Next</Button></View>;}`;
	const binary = compileSource(`import {render} from '@uvm/ui'; import {createDisplay} from '@uvm/display';
		import {Screen} from './screen'; const display=createDisplay({driver:'virtual',width:320,height:240});render(Screen,{display});`,
	{ fileName: join(temporary, 'main.ts'), files: { 'screen.tsx': component } });
	assert.equal(binary.toString('ascii', 0, 4), 'UVMb');
	for (const name of ['logo.png', 'other.png', 'same.png']) rmSync(join(temporary, name));
	const [mounted, reply, clicked, reset, again] = execute(binary, ['assets', 'click 5', 'reset', 'assets'], { cwd: output });
	assert.equal(mounted.faulted, false);
	assert.deepEqual(mounted.assets.map(({ width, height }) => [width, height]), [[2, 1], [1, 2]]);
	assert.deepEqual(mounted.widgets.slice(1, 4).map(({ kind, asset, fit, style }) => [kind, asset, fit, style.width, style.height]),
		[['Image', 0, 'contain', 2, 1], ['Image', 1, 'cover', 8, 16], ['Image', 0, 'stretch', 12, 6]]);
	assert.equal(reply.type, 'assets'); assert.deepEqual(reply, again);
	assert.deepEqual(reply.assets.map(item => Buffer.from(item.data, 'base64')), [redGreen, blueWhite]);
	assert.equal(clicked.widgets[4].text, '1'); assert.equal(reset.widgets[4].text, '0');
	assert.deepEqual(reset.assets, mounted.assets);
});

test('unused PNG imports do not read missing files, bundle data or change package version', () => {
	const binary = compileSource(`import ignored from './missing.png'; console.log('ordinary');`, { fileName: join(temporary, 'main.ts') });
	assert.equal(binary.toString('ascii', 0, 4), 'UVMQ');
	assert.deepEqual(execute(binary)[0].assets, []);
});

test('Image uses strict static imports, source, fit, dimensions and child restrictions', () => {
	asset('logo.png', rgba(2, 1, redGreen));
	for (const [children, expected] of [
		['<Image/>', /source/], ['<Image source={"logo.png"}/>', /ImageSource/],
		['<Image source={logo} fit="repeat"/>', /repeat/],
		['<Image source={logo} style={{width:0}}/>', /1 to 1024/],
		['<Image source={logo} style={{height:0.5}}/>', /1 to 1024/],
		['<Image source={logo} style={{width:1025}}/>', /1 to 1024/],
		['<Image source={logo} style={{height:1024}}/>', /Inferred/],
		['<Image source={logo} style={{padding:4}}/>', /padding/],
		['<Image source={logo}>text</Image>', /children|cannot contain/],
		['<Image source={logo}><Text>text</Text></Image>', /children|cannot contain/],
		['<Image source={logo} onClick={()=>{}}/>', /onClick/],
	]) assert.throws(() => compile(children), expected);
	assert.throws(() => compile('<Image source={abs}/>', { imports: `import abs from 'package.png';` }), /relative default import/);
	assert.throws(() => compile('<Image source={named}/>', { imports: `import {default as named} from './logo.png';` }), /relative default import/);
	assert.throws(() => compileSource(`import {View,Image} from '@uvm/ui';import logo from './logo.png';export function App(){return <View><Image source={logo}/></View>;}`,
		{ fileName: join(temporary, 'app.tsx') }), /main.ts bootstrap/);
	assert.throws(() => compile('<Image source={missing}/>', { imports: `import missing from './missing.png';` }), /Cannot compile PNG asset/);
});

test('GUI packages retain UART callbacks and exception handlers compiled after an Image', () => {
	asset('logo.png', rgba(2, 1, redGreen));
	const binary = compile(`<Image source={logo}/><Button onClick={()=>{try {throw new Error('click');} catch(error){console.error(error);}}}>Run</Button>`, {
		imports: `import {uart} from '@uvm/hardware';`,
		prefix: `const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});serial.onReadable(()=>{let value=serial.read();while(value!==null){serial.write(value);value=serial.read();}});`,
	});
	assert.equal(binary.toString('ascii', 0, 4), 'UVMb');
	const replies = execute(binary, ['click 2', 'serial 1 00ff80', 'assets']);
	assert.equal(replies[1].faulted, false);
	assert.deepEqual(replies[1].logs, ['Error: click']); assert.deepEqual(replies[1].logLevels, ['error']);
	assert.deepEqual(replies[2].serialTx, [{ port: 1, data: '00ff80' }]);
	assert.equal(replies[3].assets.length, 1);
});

test('UVM5 allows embedded pixels above 1 MiB while retaining the smaller executable prefix limit', () => {
	asset('logo.png', rgba(1024, 1024, Buffer.alloc(4 * 1024 * 1024)));
	const binary = compile();
	assert.ok(binary.length > 4 * 1024 * 1024);
	assert.equal(execute(binary)[0].assets[0].byteLength, 4 * 1024 * 1024);
	const program = { minimumVersion: 5, constants: Array.from({ length: 17 }, () => 'x'.repeat(65536)), states: [], functions: [], widgets: [], bindings: [], events: [], handlers: [],
		startup: 0, application: { target: 'desktop', chip: 'desktop', revision: '1', buses: [], gpios: [], display: null }, assets: [], imageRefs: [] };
	assert.throws(() => encodePackage(program), /prefix exceeds 1 MiB/);
});

test('panel conversion keeps LVGL RGB565 truncation and adds an alpha plane only for translucent images', () => {
	// 0x87,0x45,0x23 keep their top 5/6/5 bits: 0x8000 | 0x0220 | 0x0004, little-endian.
	const opaque = panelPixels(Buffer.from([255, 255, 255, 255, 0x87, 0x45, 0x23, 255]));
	assert.equal(opaque.format, 'rgb565');
	assert.deepEqual([...opaque.data], [0xff, 0xff, 0x24, 0x82]);
	const translucent = panelPixels(redGreen);
	assert.equal(translucent.format, 'rgb565a8');
	assert.deepEqual([...translucent.data], [0x00, 0xf8, 0xe0, 0x07, 255, 128]);
	const panel = new ImageAssets('embedded', true);
	assert.equal(panel.add(asset('panel-opaque.png', rgba(1, 2, Buffer.from([255, 255, 255, 255, 0x87, 0x45, 0x23, 255])))), 0);
	assert.deepEqual([panel.assets[0].format, panel.bytes], ['rgb565', 4]);
});

test('board targets compile images to RGB565 panel data in UVM37 GUI packages while desktop keeps RGBA8', () => {
	asset('logo.png', rgba(2, 1, redGreen));
	asset('opaque.png', rgba(1, 2, Buffer.from([0x87, 0x45, 0x23, 255, 255, 255, 255, 255])));
	const source = `import {View,Image,render} from '@silicts/ui'; import {createDisplay} from '@silicts/display';
		import logo from './logo.png'; import opaque from './opaque.png';
		const display=createDisplay({width:320,height:240});
		function Screen(){return <View><Image source={logo}/><Image source={opaque}/></View>;} render(Screen,{display});`;
	const fileName = join(temporary, 'panel.tsx'), target = 'uvm-esp32s3-reference';
	const desktop = compileSource(source, { fileName });
	assert.equal(desktop.toString('ascii', 0, 4), 'UVMb');
	assert.deepEqual(execute(desktop)[0].assets.map(({ kind, byteLength }) => [kind, byteLength]), [['rgba8', 8], ['rgba8', 8]]);
	const board = compileSource(source, { fileName, target });
	assert.equal(board.toString('ascii', 0, 4), 'UVMb');
	assert.deepEqual([board.readUInt16LE(4), board.readUInt16LE(6)], [37, 37]);
	const pixels = [[0x00, 0xf8, 0xe0, 0x07, 255, 128], [0x24, 0x82, 0xff, 0xff]];
	const [mounted, reply] = execute(board, ['assets']);
	assert.equal(mounted.faulted, false);
	assert.deepEqual(mounted.assets.map(({ kind, width, height, byteLength }) => [kind, width, height, byteLength]),
		[['rgb565a8', 2, 1, 6], ['rgb565', 1, 2, 4]]);
	assert.deepEqual(reply.assets.map(item => [...Buffer.from(item.data, 'base64')]), pixels);
	// External sidecars name their format and hold the same panel bytes.
	const artifact = compileSourceArtifact(source, { fileName, target, assets: 'external' });
	const images = artifact.assets.filter(item => !item.path.endsWith('.ttf'));
	assert.deepEqual(images.map(item => [item.format, item.path.slice(71), [...item.data]]),
		[['rgb565a8', '.rgb565a8', pixels[0]], ['rgb565', '.rgb565', pixels[1]]]);
	mkdirSync(join(temporary, 'assets'), { recursive: true });
	for (const item of artifact.assets) writeFileSync(join(temporary, item.path), item.data);
	const [, externalReply] = execute(artifact.binary, ['assets']);
	assert.deepEqual(externalReply.assets.map(item => [...Buffer.from(item.data, 'base64')]), pixels);
	// Packages older than UVM36 cannot carry panel formats. GUI packages are
	// UVM37 with an incompatible widget layout, so relabel a headless v36 one.
	const program = { minimumVersion: 35, constants: [], states: [], functions: [], widgets: [], bindings: [], events: [], handlers: [], startup: 0,
		application: { target: 'desktop', chip: 'desktop', revision: '1', buses: [], gpios: [], display: null },
		assets: [{ width: 1, height: 1, format: 'rgb565', data: Buffer.alloc(2) }], imageRefs: [] };
	const application = { ...program.application, peripherals: [], uarts: [] };
	application.boardPolicy = createBoardPolicy('desktop', application);
	// Startup is CONST r0 <- null; RETURN r0.
	const older = encodePackage({ ...program, constants: ['startup', null], functions: [{ name: 0, registers: 1, instructions: [[0, 0, 1, 0], [16, 0, 0, 0]] }],
		minimumVersion: 36, application, propertyBindings: [], progress: [], dataCallbacks: [], callables: [], nativeImports: [], resources: [], gpioCallbacks: [] });
	assert.equal(older.readUInt16LE(4), 36);
	const [accepted] = execute(older, ['assets']);
	assert.deepEqual(accepted.assets.map(({ kind, byteLength }) => [kind, byteLength]), [['rgb565', 2]]);
	older.write('UVMZ', 0, 'ascii'); older.writeUInt16LE(35, 4); older.writeUInt16LE(35, 6);
	const rejected = spawnSync(runtime, [asset(`${sequence++}.uvm`, older)], { cwd: root, encoding: 'latin1', timeout: 10000, input: 'quit\n' });
	assert.notEqual(rejected.status, 0);
	assert.match(rejected.stdout + rejected.stderr, /unsupported asset kind/);
	assert.throws(() => encodePackage(program), /require UVM36/);
	program.assets[0].format = 'rgb888';
	assert.throws(() => encodePackage(program), /Unsupported image asset format rgb888/);
});
