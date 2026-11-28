// uVM peripheral integration and native execution checks. Project license not selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', `uvm-runtime${process.platform === 'win32' ? '.exe' : ''}`);
let directory, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'gpio-peripherals-')); });
after(() => { if (directory) { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); } });
const source = `import {gpio,adc,pwm,ledc,pcnt,mcpwm,rmt} from '@uvm/hardware';
const led=gpio.output({pin:7,initial:false});const button=gpio.input({pin:6,pull:'up',edge:'both',debounceMs:0});
const analog=adc.open({pin:1,attenuationDb:12});
const light=pwm.open({pin:4,channel:0,frequencyHz:1000,resolutionBits:10});
const backlight=ledc.open({pin:5,channel:1,frequencyHz:5000,resolutionBits:10});
const motor=mcpwm.open({pin:8,frequencyHz:20000});
const counter=pcnt.open({pin:15,filterNs:1000});const tx=rmt.open({pin:16,resolutionHz:1000000});
button.onChange(high=>{
	led.write(!high);light.setDuty(analog.read()/4095);backlight.setDuty(0.5);motor.setDuty(high?0:0.25);
	if(!high){const words=new Uint32Array(8);words.fill(rmt.symbol(true,500,false,500));tx.transmit(words);}
	console.log('edge',high,'raw',analog.read(),'pulses',counter.read(),'motor',motor.readDuty());
});console.log('ready',analog.read(),counter.read(),light.readDuty());`;
function compile(text = source) {
	const file = join(directory, `${sequence++}.uvm`);
	const binary = compileSource(text, { fileName: join(directory, `${sequence}.ts`), target: 'uvm-esp32s3-reference' });
	writeFileSync(file, binary); return file;
}
function execute(file, commands = [], executable = runtime, native = false) {
	const result = spawnSync(executable, native ? [] : [file], { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 15000,
		input: [...commands, 'quit', ''].join('\n') });
	assert.equal(result.error, undefined, result.error?.message);
	assert.doesNotMatch(result.stderr, /panicked at|stack backtrace/);
	return { ...result, replies: result.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) };
}
const peripheral = (snapshot, kind) => snapshot.peripherals.find(p => p.kind === kind);
const commands = ['adc 1 2048', 'pcnt 15 5', 'wire 16 15', 'gpio 6 0', 'gpio 6 0', 'gpio 6 1', 'unwire 16', 'gpio 6 0', 'reset', 'dispose'];

test('GPIO interrupts drive ADC/PWM/MCPWM and explicit RMT-to-PCNT loopback', () => {
	const result = execute(compile(), commands);
	assert.equal(result.status, 0, result.stderr);
	const [initial, adc, counted, wired, falling, unchanged, rising, unwired, disconnected, reset, disposed] = result.replies;
	assert.deepEqual(initial.logs, ['ready 0 0 0']);
	assert.equal(peripheral(adc, 'adc').raw, 2048);
	assert.equal(peripheral(counted, 'pcnt').count, 5);
	assert.deepEqual(wired.wires, [{ output: 16, input: 15 }]);
	assert.deepEqual(falling.logs, ['edge false raw 2048 pulses 13 motor 0.25']);
	assert.equal(falling.gpio.find(p => p.pin === 7).value, true);
	assert.equal(peripheral(falling, 'ledc').duty, 2048 / 4095);
	assert.equal(peripheral(falling, 'mcpwm').duty, 0.25);
	assert.equal(peripheral(falling, 'rmt').symbolCount, 8);
	assert.equal(peripheral(falling, 'rmt').durationUs, 8000);
	assert.deepEqual(unchanged.logs, []);
	assert.deepEqual(rising.logs, ['edge true raw 2048 pulses 13 motor 0']);
	assert.deepEqual(unwired.wires, []);
	assert.equal(peripheral(disconnected, 'pcnt').count, 13);
	assert.equal(peripheral(disconnected, 'rmt').transmissions, 2);
	assert.deepEqual(reset.peripherals, initial.peripherals);
	assert.deepEqual(reset.wires, []);
	assert.equal(disposed.disposed, true);
	assert.deepEqual(disposed.peripherals, []);
});

test('invalid simulated inputs leave the active application and resources intact', () => {
	const result = execute(compile(), ['adc 1 -1', 'adc 1 4096', 'adc 4 1', 'pcnt 15 -1', 'wire 16 1', 'wire 15 16', 'gpio 7 1', 'snapshot']);
	assert.equal(result.status, 0, result.stderr);
	for (const reply of result.replies.slice(1, -1)) assert.equal(reply.type, 'error');
	assert.deepEqual(result.replies.at(-1).peripherals, result.replies[0].peripherals);
	assert.equal(result.replies.at(-1).faulted, false);
});

test('interrupt edge filters and debouncing suppress duplicate events', () => {
	const falling = execute(compile(`import {gpio} from '@uvm/hardware';
		const input=gpio.input({pin:6,pull:'up',edge:'falling'});input.onChange(level=>console.log('edge',level));`),
		['gpio 6 0', 'gpio 6 0', 'gpio 6 1', 'gpio 6 0']);
	assert.equal(falling.status, 0, falling.stderr);
	assert.deepEqual(falling.replies.flatMap(reply => reply.logs ?? []), ['edge false', 'edge false']);
	const debounced = execute(compile(`import {gpio} from '@uvm/hardware';
		const input=gpio.input({pin:6,pull:'up',edge:'both',debounceMs:60000});input.onChange(level=>console.log('edge',level));`),
		['gpio 6 0', 'gpio 6 1', 'gpio 6 0', 'reset', 'gpio 6 0']);
	assert.equal(debounced.status, 0, debounced.stderr);
	assert.deepEqual(debounced.replies.flatMap(reply => reply.logs ?? []), ['edge false', 'edge false']);
});

test('runtime validates PWM duty and RMT payloads and releases resources on panic', () => {
	for (const action of ['light.setDuty(1.01);', 'light.setDuty(0/0);', 'tx.transmit(new Uint8Array(3));', 'tx.transmit(new Uint32Array([0]));']) {
		const file = compile(source + `try{${action}}catch(error){console.log('caught');}finally{console.log('finally');}`);
		const result = execute(file, ['reset']);
		assert.notEqual(result.status, 0);
		for (const reply of result.replies) {
			assert.equal(reply.faulted, true);
			assert.deepEqual(reply.peripherals, []);
			assert.ok(!reply.logs.includes('caught'));
			assert.ok(!reply.logs.includes('finally'));
		}
	}
});

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
test('LLVM AOT peripheral callbacks, input injection and reset match the interpreter at O0/O2', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 300000,
}, async () => {
	assert.ok(clang, missing);
	const input = compile();
	const interpreted = execute(input, commands);
	assert.equal(interpreted.status, 0, interpreted.stderr);
	for (const opt of ['0', '2']) {
		const app = await buildAot({ input, output: join(directory, `gpio-${opt}${process.platform === 'win32' ? '.exe' : '.native'}`), clang, opt }, { build: opt === '0', quiet: true });
		const native = execute(input, commands, app.output, true);
		assert.equal(native.status, 0, native.stderr);
		assert.deepEqual(native.replies, interpreted.replies);
	}
});
