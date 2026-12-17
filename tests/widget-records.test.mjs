// SilicTS UVM37 compiled widget style/config records. Project license not selected.
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { decodeStyle, encodeConfig, encodeStyle, resolveColor } from '../compiler/widget-records.mjs';
import { packageSections } from './package-sections.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let directory;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'widget-records-test-')); });
after(() => { if (directory) { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); } });

test('style records sort property ids, keep integers compact and resolve colors at compile time', () => {
	const bytes = encodeStyle({ backgroundColor: 'navy', width: 160, fontSize: 12.5, flexDirection: 'row', color: '#12345680' });
	assert.deepEqual([...bytes], [
		5,
		1, 160, 0,
		0x86, ...new Uint8Array(new Float64Array([12.5]).buffer),
		9, 0x12, 0x34, 0x56, 0x80,
		10, 0, 0, 128, 255,
		12, 1,
	]);
	assert.deepEqual(decodeStyle(bytes), { style: { width: 160, fontSize: 12.5, color: '#12345680', backgroundColor: '#000080', flexDirection: 'row' }, offset: bytes.length });
	assert.deepEqual([...encodeStyle({})], [0]);
	assert.deepEqual(resolveColor('#abc'), [0xaa, 0xbb, 0xcc, 255]);
	for (const style of [{ width: -1 }, { width: 4097 }, { width: Infinity }, { fontSize: 257 }, { borderRadius: 129 }, { borderWidth: 1.5 }, { color: 'not-a-color' }, { alignItems: 'baseline' }, { margin: 4 }])
		assert.throws(() => encodeStyle(style), /Style|color|Unsupported/i, JSON.stringify(style));
});

test('native configuration records are exact, bounded and reject unknown keys', () => {
	assert.deepEqual([...encodeConfig(6, { placeholder: 'Name', maxLength: 16, password: false, keyboard: true })], [4, 0, 78, 97, 109, 101, 16, 0, 2]);
	assert.deepEqual([...encodeConfig(9, { options: ['one', 'two'] })], [2, 3, 0, 111, 110, 101, 3, 0, 116, 119, 111]);
	assert.deepEqual([...encodeConfig(16, { capacity: 32, mode: '2d', width: 16, height: 16 })], [1, 32, 0, 16, 0, 16, 0]);
	assert.deepEqual([...encodeConfig(16, { capacity: 16 })], [0, 16, 0]);
	assert.deepEqual([...encodeConfig(17, { width: 32, height: 16 })], [32, 0, 16, 0]);
	assert.deepEqual([...encodeConfig(7, {})], []);
	assert.throws(() => encodeConfig(9, { options: ['a'], extra: 1 }), /Unknown native widget configuration property extra/);
	assert.throws(() => encodeConfig(9, { options: [] }), /1\.\.32 options/);
	assert.throws(() => encodeConfig(17, { width: 641, height: 1 }), /Video width/);
	assert.throws(() => encodeConfig(3, {}), /invalid widget kind/);
});

test('Widget packages carry no JSON style or configuration text and snapshots decode the records', () => {
	const binary = compileSource(`import {createDisplay} from '@silicts/display';import {render} from '@silicts/ui';import {App} from './app';
		const display=createDisplay();render(App,{display});`, { fileName: join(directory, 'main.ts'), target: 'desktop', files: {
		'app.tsx': `import {View,Text,state} from '@silicts/ui';import {Dropdown} from '@silicts/widgets';
			export function App(){const selected=state(1);return <View style={{width:200,backgroundColor:'navy',flexDirection:'row'}}>
				<Text style={{color:'#ff000080',textAlign:'right'}}>Label</Text>
				<Dropdown options={['North','South']} selected={selected.value} onChange={value=>selected.value=value}/>
			</View>;}`,
	} });
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.deepEqual([binary.readUInt16LE(4), binary.readUInt16LE(6)], [CURRENT_PACKAGE_VERSION, CURRENT_PACKAGE_VERSION]);
	for (const text of ['"width"', '"options"', 'navy', 'flexDirection']) assert.equal(binary.includes(text), false, `${text} must not be packaged as text`);
	const sections = packageSections(binary);
	let offset = sections.nativeWidgets;
	assert.equal(binary.readUInt16LE(offset), 1);
	const length = binary.readUInt16LE(offset + 4);
	assert.deepEqual(binary.subarray(offset + 6, offset + 6 + length), encodeConfig(9, { options: ['North', 'South'] }));
	offset = sections.widgets + 2 + 5;
	assert.deepEqual(decodeStyle(binary, offset).style, { width: 200, backgroundColor: '#000080', flexDirection: 'row' });
	const file = join(directory, 'records.uvm'); writeFileSync(file, binary);
	const result = spawnSync(runtime, [file], { cwd: root, encoding: 'latin1', windowsHide: true, timeout: 15000, input: 'quit\n' });
	assert.equal(result.status, 0, result.stderr);
	const [snapshot] = decodeOutput(result.stdout);
	assert.equal(snapshot.faulted, false);
	assert.deepEqual(snapshot.widgets[0].style, { width: 200, backgroundColor: '#000080', flexDirection: 'row' });
	assert.deepEqual(snapshot.widgets[1].style, { color: '#ff000080', textAlign: 'right' });
	assert.equal(snapshot.widgets[2].kind, 'Dropdown');
});
