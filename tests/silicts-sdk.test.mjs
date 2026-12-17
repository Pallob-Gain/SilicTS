// SilicTS public SDK naming and uVM package compatibility tests. No license selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'),
	'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let directory;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'silicts-sdk-')); });
after(() => { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); });

function compile(source, options = {}) {
	return compileSource(source, { fileName: join(directory, 'main.ts'), ...options });
}
function legacy(source) { return source.replaceAll('@silicts/', '@uvm/').replaceAll('@silicts-libs/', '@uvm-libs/'); }
function execute(binary) {
	const input = join(directory, 'app.uvm');
	writeFileSync(input, binary);
	const result = spawnSync(runtime, [input], { cwd: root, encoding: 'latin1', input: 'quit\n', timeout: 10000, windowsHide: true });
	assert.equal(result.status, 0, result.stderr);
	const snapshot = decodeOutput(result.stdout)[0];
	assert.equal(snapshot.faulted, false, JSON.stringify(snapshot.failure));
	return snapshot;
}

test('SilicTS core, hardware, system, target and buffer imports retain byte-identical packages', () => {
	const source = `import {state} from '@silicts/core';
import {gpio,toggle} from '@silicts/hardware';
import {target} from '@silicts/target';
import {scheduler,timer} from '@silicts/system';
import {Buffer} from '@silicts/buffer';
const enabled=state(false);
const led=gpio.output({pin:target.pins.STATUS_LED,initial:false});
toggle(led);enabled.value=led.read();
const bytes=Buffer.alloc(3,2);
scheduler.yield();
console.log(enabled.value,bytes.length,bytes[0],timer.getMicroseconds()>=0);`;
	const binary = compile(source, { target: 'uvm-esp32s3-reference' });
	assert.deepEqual(binary, compile(legacy(source), { target: 'uvm-esp32s3-reference' }));
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.deepEqual(execute(binary).logs, ['true 3 2 true']);
});

test('SilicTS display/UI imports preserve retained widgets; direct App.tsx entries are rejected', () => {
	const body = `export function App(){const count=state(2);return <View><Text>{count.value}</Text></View>;}`;
	const direct = `import {View,Text,state} from '@silicts/ui';${body}`;
	const directOptions = { fileName: join(directory, 'app.tsx') };
	for (const entry of [direct, legacy(direct)]) assert.throws(() => compile(entry, directOptions), /main\.ts bootstrap/);
	const source = `import {View,Text,state,render} from '@silicts/ui';
import {createDisplay} from '@silicts/display';
const display=createDisplay({driver:'virtual',width:320,height:240});
function Screen(){const count=state(2);return <View><Text>{count.value}</Text></View>;}
render(Screen,{display});`;
	const options = { fileName: join(directory, 'main.tsx'), target: 'desktop' };
	const binary = compile(source, options);
	assert.deepEqual(binary, compile(legacy(source), options));
	assert.equal(execute(binary).widgets[1].text, '2');
});

test('mixed SDK scopes share trusted handle identities through imported helpers', () => {
	const source = `import {gpio} from '@silicts/hardware';
import {read} from '@uvm/hardware';
import {set} from './helper';
const led=gpio.output({pin:7,initial:false});set(led);console.log(read(led));`;
	const files = { 'helper.ts': `import {write,type GpioOutput} from '@uvm/hardware';
export function set(output:GpioOutput):void{write(output,true);}` };
	assert.deepEqual(execute(compile(source, { files })).logs, ['true']);
	assert.throws(() => compile(`import {read,type GpioOutput} from '@silicts/hardware';
const fake={read:()=>true,write:(_level:boolean)=>{}};console.log(read(fake));`), /not assignable|missing|unsupported/i);
	assert.throws(() => compile(`import {read} from '@silicts/hardware/private';console.log(read());`), /Cannot find module|Unsupported module/);
});

test('SilicTS peripheral imports keep UVM12 metadata and operation identities', () => {
	const source = `import {gpio,adc,pwm,pcnt,mcpwm,rmt} from '@silicts/hardware';
const input=gpio.input({pin:6,pull:'up',edge:'both',debounceMs:30});
const sensor=adc.open({pin:1});
const light=pwm.open({pin:4,frequencyHz:1000});
const motor=mcpwm.open({pin:8,frequencyHz:20000});
const count=pcnt.open({pin:15});
const pulse=rmt.open({pin:16});
input.onChange((level)=>console.log(level));
light.setDuty(sensor.read()/4095.0);motor.setDuty(0);
const symbols=new Uint32Array(1);symbols[0]=rmt.symbol(true,500,false,500);
pulse.transmit(symbols);console.log(count.read());`;
	const options = { target: 'uvm-esp32s3-reference' };
	const binary = compile(source, options);
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.deepEqual(binary, compile(legacy(source), options));
	assert.deepEqual(execute(binary).logs, ['0']);
});

test('old and renamed native-library manifests resolve both scopes to the same declarations', () => {
	const libraryDirectory = join(directory, '.uvm', 'libraries', 'fixture');
	mkdirSync(libraryDirectory, { recursive: true });
	writeFileSync(join(directory, 'uvm.lock.json'), JSON.stringify({ format: 'uvm-libraries-v1',
		libraries: [{ id: 'fixture', manifest: '.uvm/libraries/fixture/binding.json' }] }));
	writeFileSync(join(libraryDirectory, 'index.d.ts'), 'export declare function twice(value:i32):i32;');
	let expected;
	for (const prefix of ['@uvm-libs', '@silicts-libs']) {
		writeFileSync(join(libraryDirectory, 'binding.json'), JSON.stringify({ format: 'uvm-native-binding-v1', abiVersion: 2,
			id: 'fixture', module: `${prefix}/fixture`, exports: [{ name: 'twice', id: 'uvm.library.fixture.twice',
				version: 1, parameters: [{ name: 'value', type: 'i32' }], result: { type: 'i32' } }] }));
		const source = `import {twice} from '@silicts-libs/fixture';console.log(twice(3));`;
		const binary = compile(source);
		assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
		assert.deepEqual(binary, compile(legacy(source)));
		if (expected) assert.deepEqual(binary, expected);
		expected = binary;
	}
});
