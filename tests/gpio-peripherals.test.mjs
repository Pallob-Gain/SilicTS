// uVM peripheral integration and native execution checks. Project license not selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource, compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset, patchInstruction } from './package-sections.mjs';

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
	led.write(!high);light.setDuty(f32(analog.read())/4095);backlight.setDuty(0.5);motor.setDuty(high?0:0.25);
	if(!high){const words=new Uint32Array(8);words.fill(rmt.symbol(true,500,false,500));tx.transmit(words);}
	console.log('edge',high,'raw',analog.read(),'pulses',counter.read(),'motor',motor.readDuty());
});console.log('ready',analog.read(),counter.read(),light.readDuty());`;
function compile(text = source) {
	const file = join(directory, `${sequence++}.uvm`);
	const binary = compileSource(text, { fileName: join(directory, `${sequence}.ts`), target: 'uvm-esp32s3-reference' });
	writeFileSync(file, binary); return file;
}
function execute(file, commands = [], executable = runtime, native = false) {
	const result = spawnSync(executable, native ? [] : [file], { cwd: root, windowsHide: true, encoding: 'latin1', timeout: 15000,
		input: Buffer.from([...commands, 'quit', ''].join('\n')) });
	assert.equal(result.error, undefined, result.error?.message);
	assert.doesNotMatch(result.stderr, /panicked at|stack backtrace/);
	return { ...result, replies: decodeOutput(result.stdout) };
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
	assert.equal(peripheral(falling, 'ledc').duty, Math.fround(2048 / 4095));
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

test('attachInterrupt uses its explicit rising/falling/both trigger instead of legacy input defaults', () => {
	for (const [trigger, expected] of [
		['rising', ['edge true']],
		['falling', ['edge false', 'edge false']],
		['both', ['edge false', 'edge true', 'edge false']],
	]) {
		const result = execute(compile(`import {gpio} from '@silicts/hardware';
			const pin=gpio.input({pin:6,pull:'up',edge:'rising'});
			const trigger='${trigger}';pin.attachInterrupt(level=>console.log('edge',level),trigger);`),
			['gpio 6 0', 'gpio 6 0', 'gpio 6 1', 'gpio 6 0']);
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(result.replies.flatMap(reply => reply.logs ?? []), expected, trigger);
	}
});

const removalSource = `import {gpio} from '@silicts/hardware';
import type {GpioInput} from '@silicts/hardware';
const first=gpio.input({pin:6,pull:'up'});
const second=gpio.input({pin:5,pull:'up'});
const unused=gpio.input({pin:4});
function detach(pin:GpioInput):void{gpio.removeInterrupt(pin);}
detach(unused);detach(unused);
first.attachInterrupt(level=>{
	console.log('first',level);detach(first);first.removeInterrupt();console.log('still readable',first.read());
},'both');
second.attachInterrupt(()=>console.log('second'),'falling');`;
const removalCommands = ['gpio 6 0', 'gpio 6 1', 'gpio 6 0', 'gpio 5 0', 'gpio 5 1', 'gpio 5 0', 'reset', 'gpio 6 0'];

test('removeInterrupt is idempotent, preserves GPIO input and unrelated pins, and reset restores registration', () => {
	const result = execute(compile(removalSource), removalCommands);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.replies.map(reply => reply.logs ?? []), [
		[], ['first false', 'still readable false'], [], [], ['second'], [], ['second'], [],
		['first false', 'still readable false'],
	]);
	assert.equal(result.replies[2].gpio.find(pin => pin.pin === 6).value, true);
	assert.equal(result.replies.every(reply => !reply.faulted), true);
});

test('startup removal suppresses new and legacy callbacks without removing the input resource', () => {
	for (const registration of [
		`pin.attachInterrupt(level=>console.log('unexpected',level),'both');`,
		`pin.onChange(level=>console.log('unexpected',level));`,
	]) {
		const result = execute(compile(`import {gpio} from '@silicts/hardware';
			const pin=gpio.input({pin:6,pull:'up'});${registration}
			pin.removeInterrupt();pin.removeInterrupt();console.log('input',pin.read());`),
			['gpio 6 0', 'gpio 6 1', 'reset', 'gpio 6 0']);
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(result.replies.flatMap(reply => reply.logs ?? []), ['input true', 'input true']);
		assert.equal(result.replies.at(-1).gpio.find(pin => pin.pin === 6).value, false);
	}
});

test('removeInterrupt rejects output handles at runtime', () => {
	const result = execute(compile(`import {gpio} from '@silicts/hardware';
		const pin=gpio.output({pin:7});pin.removeInterrupt();`));
	assert.notEqual(result.status, 0);
	assert.equal(result.replies[0]?.faulted, true, result.stderr);
	assert.match(result.replies[0].failure.message, /input/);
});

const modeSource = `import {gpio,setMode,getMode,type GpioPin,type GpioMode} from '@silicts/hardware';
const pin=gpio.input({pin:6,pull:'up'});
const companion=gpio.output({pin:7,initial:true});
function configure(value:GpioPin,mode:GpioMode):void{setMode(value,mode);}
function report(value:GpioPin):void{console.log(getMode(value),gpio.read(value));}
console.log('initial',pin.getMode(),pin.read(),companion.getMode(),companion.read());
pin.setMode('output');console.log(pin.getMode(),pin.read());
pin.write(true);configure(pin,'input-pulldown');report(pin);
configure(pin,'output-open-drain');report(pin);
gpio.write(pin,false);pin.setMode('input-pullup');report(pin);
pin.setMode('output');report(pin);
pin.setMode('input');report(pin);
configure(companion,'input-pulldown');report(companion);
configure(companion,'output-open-drain');report(companion);`;
const modeLogs = ['initial input-pullup true output true', 'output false', 'input-pulldown false',
	'output-open-drain true', 'input-pullup true', 'output false', 'input false',
	'input-pulldown false', 'output-open-drain true'];

test('GPIO mode changes preserve output latches independently of sampled inputs and report live direction', () => {
	const result = execute(compile(modeSource), ['gpio 6 1', 'gpio 7 0', 'snapshot', 'reset', 'dispose']);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.replies[0].logs, modeLogs);
	assert.equal(result.replies[0].gpio.find(pin => pin.pin === 6).direction, 'input');
	assert.equal(result.replies[0].gpio.find(pin => pin.pin === 7).direction, 'output');
	assert.equal(result.replies[0].gpio.find(pin => pin.pin === 6).mode, 'input');
	assert.equal(result.replies[0].gpio.find(pin => pin.pin === 6).pull, 'none');
	assert.equal(result.replies[0].gpio.find(pin => pin.pin === 7).mode, 'output-open-drain');
	assert.equal(result.replies[1].gpio.find(pin => pin.pin === 6).value, true);
	assert.equal(result.replies[2].type, 'error');
	assert.equal(result.replies[3].gpio.find(pin => pin.pin === 7).value, true);
	assert.deepEqual(result.replies[4].logs, modeLogs);
	assert.deepEqual(result.replies[4].gpio, result.replies[0].gpio);
	assert.equal(result.replies[5].disposed, true);
});

const modeInterruptSource = `import {gpio} from '@silicts/hardware';
const pin=gpio.input({pin:6,pull:'up'});
const control=gpio.input({pin:5,pull:'up'});
const independent=gpio.input({pin:4,pull:'up'});
pin.attachInterrupt(level=>{pin.setMode('input-pullup');console.log('pin',level);},'both');
control.attachInterrupt(level=>{
	if(level){gpio.setMode(pin,'input');}else{pin.setMode('output');pin.write(true);}
	console.log('mode',gpio.getMode(pin),pin.read());
},'both');
independent.attachInterrupt(level=>console.log('independent',level),'both');
pin.setMode('input-pullup');`;
const modeInterruptCommands = ['gpio 6 0', 'gpio 6 1', 'gpio 5 0', 'gpio 6 0', 'gpio 4 0',
	'gpio 5 1', 'gpio 6 1', 'gpio 6 0', 'gpio 4 1', 'reset', 'gpio 6 0'];

test('same GPIO mode preserves interrupts while changes detach them until reset without affecting other pins', () => {
	const result = execute(compile(modeInterruptSource), modeInterruptCommands);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.replies.map(reply => reply.logs ?? []), [[], ['pin false'], ['pin true'],
		['mode output true'], [], ['independent false'], ['mode input true'], [], [], ['independent true'], [], ['pin false']]);
	assert.equal(result.replies[4].type, 'error');
	assert.equal(result.replies[3].gpio.find(pin => pin.pin === 6).direction, 'output');
	assert.equal(result.replies[6].gpio.find(pin => pin.pin === 6).direction, 'input');
	assert.equal(result.replies[7].gpio.find(pin => pin.pin === 6).value, true);
});

test('changing only the GPIO input bias also removes its interrupt', () => {
	const result = execute(compile(`import {gpio} from '@silicts/hardware';
		const pin=gpio.input({pin:6,pull:'up'});
		pin.attachInterrupt(level=>{console.log('edge',level);pin.setMode('input-pulldown');},'both');`),
		['gpio 6 0', 'gpio 6 1', 'gpio 6 0', 'reset', 'gpio 6 0']);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.replies.map(reply => reply.logs ?? []), [[], ['edge false'], [], [], [], ['edge false']]);
});

test('GPIO writes use live mode and invalid dynamic modes remain fatal native errors', () => {
	const program = operation => `import {gpio,type GpioMode} from '@silicts/hardware';
		const pin=gpio.output({pin:7,initial:true});
		try{${operation}}catch(error){console.log('caught');}finally{console.log('finally');}`;
	function fatal(file, message) {
		const result = execute(file);
		assert.notEqual(result.status, 0);
		assert.equal(result.replies[0]?.faulted, true, result.stderr);
		assert.match(result.replies[0].failure.message, message);
		assert.deepEqual(result.replies[0].logs, []);
	}
	for (const operation of [
		`pin.setMode('input');pin.write(true);`,
		`gpio.setMode(pin,'input-pulldown');gpio.write(pin,true);`,
	]) fatal(compile(program(operation)), /output/i);

	assert.throws(() => compile(program("pin.setMode('sideways' as GpioMode);")), /Unsafe type assertion/);
	// A strict source cannot pass a bogus mode. Have the package's selected()
	// return its raw argument (r0) to exercise the native guard and trap path.
	const file = join(directory, `${sequence++}.uvm`);
	const { binary, sourceMap } = compileSourceArtifact(program("pin.setMode(selected('sideways'));") +
		"function selected(raw:string):GpioMode{return 'input';}",
		{ fileName: file + '.ts', target: 'uvm-esp32s3-reference' });
	const id = sourceMap.functions.find(fn => fn.name === 'selected').id;
	// Preserve the typed String producers. An early return makes later
	// registers unreachable and is rejected before the GPIO trap runs.
	const start = instructionOffset(binary, id);
	const pc = binary.readUInt32LE(start - 4) - 1;
	assert.equal(binary[start + pc * 8], OP.RETURN);
	writeFileSync(file, patchInstruction(binary, id, pc, [OP.RETURN, 0]));
	fatal(file, /invalid GPIO mode/i);
});

test('runtime validates PWM duty and RMT payloads and releases resources on panic', () => {
	for (const action of ['light.setDuty(1.01);', 'light.setDuty(0.0/0.0);', 'tx.transmit(new Uint8Array(3));', 'tx.transmit(new Uint32Array([0]));']) {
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

test('LLVM AOT GPIO interrupt removal and reset agree with interpreter at O0/O2', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 300000,
}, async () => {
	assert.ok(clang, missing);
	const input = compile(removalSource);
	const interpreted = execute(input, removalCommands);
	assert.equal(interpreted.status, 0, interpreted.stderr);
	for (const opt of ['0', '2']) {
		const app = await buildAot({ input, output: join(directory, `gpio-remove-${opt}${process.platform === 'win32' ? '.exe' : '.native'}`), clang, opt }, { build: opt === '0', quiet: true });
		const native = execute(input, removalCommands, app.output, true);
		assert.equal(native.status, 0, native.stderr);
		assert.deepEqual(native.replies, interpreted.replies);
	}
});

test('LLVM AOT GPIO mode switching, latch state and interrupt lifecycle agree with interpreter at O0/O2', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 300000,
}, async () => {
	assert.ok(clang, missing);
	for (const [name, source, actions] of [
		['modes', modeSource, ['gpio 6 1', 'gpio 7 0', 'reset', 'dispose']],
		['mode-interrupts', modeInterruptSource, modeInterruptCommands],
	]) {
		const input = compile(source);
		const interpreted = execute(input, actions);
		assert.equal(interpreted.status, 0, interpreted.stderr);
		for (const opt of ['0', '2']) {
			const app = await buildAot({ input, output: join(directory, `${name}-${opt}${process.platform === 'win32' ? '.exe' : '.native'}`), clang, opt }, { build: opt === '0', quiet: true });
			const native = execute(input, actions, app.output, true);
			assert.equal(native.status, 0, native.stderr);
			assert.deepEqual(native.replies, interpreted.replies);
		}
	}
});
