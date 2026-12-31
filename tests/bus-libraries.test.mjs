// SilicTS source drivers and opaque bus/serial capabilities. No project license selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', `uvm-runtime${process.platform === 'win32' ? '.exe' : ''}`);
let directory, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'bus-libraries-')); });
after(() => { if (directory) { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); } });
function compile(source, files = {}) {
	const binary = compileSource(source, { fileName: join(directory, 'main.ts'), target: 'uvm-esp32s3-reference', files });
	const input = join(directory, `${sequence++}.uvm`); writeFileSync(input, binary); return input;
}
function execute(input, commands = [], executable = runtime, native = false) {
	const result = spawnSync(executable, native ? [] : [input], { cwd: root, windowsHide: true, encoding: 'latin1', timeout: 20000,
		input: Buffer.from([...commands, 'quit', ''].join('\n')) });
	assert.equal(result.error, undefined, result.error?.message);
	assert.doesNotMatch(result.stderr, /panicked at|stack backtrace/);
	return { ...result, replies: decodeOutput(result.stdout) };
}
const source = `import {i2c,spi,uart} from '@silicts/hardware';
import {readSensor,exchange,echo} from './helpers';
const bus=i2c.open({port:'I2C0',pins:{sda:4,scl:5}});
const link=spi.open({port:'SPI2',pins:{sck:12,mosi:11,miso:13}});
const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});
serial.onData(chunk=>{readSensor(bus);exchange(link);echo(serial,chunk);});
console.log('ready');`;
const files = { 'helpers.ts': `import type {I2cBus,SpiBus,Uart,SerialBuffer} from '@silicts/hardware';
export function readSensor(bus:I2cBus):void {
	const bytes=bus.writeRead(72,new Uint8Array([0]),2);
	if(bytes===null){console.log('sensor unavailable');}else{console.log('sample',bytes[0]*256+bytes[1]);}
}
export function exchange(bus:SpiBus):void {
	const reply=bus.transfer(new Uint8Array([1,2]),1000000,0);
	if(reply===null){console.log('spi unavailable');}else{console.log('spi',reply.toString('hex'));}
}
export function echo(serial:Uart,bytes:SerialBuffer):void {serial.write(bytes);console.log('poll',serial.read());}` };
const commands = ['i2c 0 72 1900', 'spi 2 aabb', 'serial 1 7f', 'serial 1 00', 'i2c 0 72 ff00', 'reset', 'serial 1 01'];

test('resource materializers and native event initializers coexist with primitive version selection', () => {
	const input = compile(`${source}
		import {gpio} from '@silicts/hardware';
		const button= gpio.input({pin:6,pull:'up'});
		button.attachInterrupt(level=>{console.log('level',level);},'falling');
		const word:u32=u32(4294967295);console.log(word);`, files);
	assert.equal(readFileSync(input).toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	const result = execute(input, ['gpio 6 0']);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.replies[0].logs, ['ready', '4294967295']);
	assert.deepEqual(result.replies[1].logs, ['level false']);
});

test('ordinary imported functions receive SPI/I2C/UART capabilities and simulation uses explicit replies', () => {
	const input=compile(source,files);
	assert.equal(readFileSync(input).toString('ascii',0,4),CURRENT_PACKAGE_MAGIC);
	const result=execute(input,commands);
	assert.equal(result.status,0,result.stderr);
	assert.deepEqual(result.replies[3].logs,['sample 6400','spi aabb','poll null']);
	assert.deepEqual(result.replies[3].serialTx,[{port:1,data:'7f'}]);
	assert.deepEqual(result.replies[4].logs,['sensor unavailable','spi unavailable','poll null']);
	assert.deepEqual(result.replies.at(-1).logs,['sensor unavailable','spi unavailable','poll null']);
});

test('I2C writes have recoverable status and absent-device errors can be handled in library code', () => {
	const input=compile(`import {i2c,uart} from '@silicts/hardware';const bus=i2c.open({port:'I2C0',pins:{sda:4,scl:5}});
	const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});serial.onData(_chunk=>{try{
		if(!bus.write(72,new Uint8Array([1,2])))throw new Error('device unavailable');
		const bytes=bus.read(72,2);if(bytes===null)throw new Error('read failed');console.log(bytes.toString('hex'));
	}catch(error){console.log(error);}finally{console.log('cleanup');}});`);
	const result=execute(input,['serial 1 00','i2c 0 72 ok','i2c 0 72 1234','serial 1 00']);
	assert.equal(result.status,0,result.stderr);
	assert.deepEqual(result.replies[1].logs,['Error: device unavailable','cleanup']);
	assert.deepEqual(result.replies.at(-1).logs,['1234','cleanup']);
	assert.equal(result.replies.at(-1).faulted,false);
});

test('bus response injection rejects undeclared ports, invalid addresses and oversized data', () => {
	const result=execute(compile(source,files),['i2c 1 72 1900','i2c 0 128 1900','spi 3 aa','i2c 0 72 zz','snapshot']);
	assert.equal(result.status,0,result.stderr);
	for(const reply of result.replies.slice(1,-1))assert.equal(reply.type,'error');
	assert.equal(result.replies.at(-1).faulted,false);
});

test('invalid transfer bounds remain fatal and release resources', () => {
	const input=compile(`import {i2c} from '@silicts/hardware';const bus=i2c.open({port:'I2C0',pins:{sda:4,scl:5}});
	try{bus.read(72,4097);}catch(error){console.log('caught');}finally{console.log('finally');}`);
	const result=execute(input);
	assert.notEqual(result.status,0);
	assert.equal(result.replies[0].faulted,true);
	assert.deepEqual(result.replies[0].logs,[]);
	assert.match(result.replies[0].failure.message,/4096/);
});

test('TMP102 source driver handles signed 12-bit samples and NACK', () => {
	const main=readFileSync(join(root,'examples/bus-driver/src/main.ts'),'utf8');
	const driver=readFileSync(join(root,'examples/bus-driver/src/tmp102.ts'),'utf8');
	const result=execute(compile(main,{'tmp102.ts':driver}),['i2c 0 72 1900','gpio 6 0','gpio 6 1','i2c 0 72 f580','gpio 6 0','gpio 6 1','gpio 6 0']);
	assert.equal(result.status,0,result.stderr);
	assert.deepEqual(result.replies[2].logs,['Temperature: 25 C']);
	assert.deepEqual(result.replies[5].logs,['Temperature: -10.5 C']);
	assert.match(result.replies.at(-1).logs[0],/did not acknowledge/);
});

let clang, missing;
try { clang=findClang(); } catch(error) { missing=error.message; }
test('bus and serial helpers have identical interpreter and LLVM execution', {
	skip:missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout:240000,
},async()=>{
	assert.ok(clang,missing);
	const input=compile(source,files);
	const app=await buildAot({input,output:join(directory,`bus-aot${process.platform==='win32'?'.exe':''}`),opt:'2',clang},{quiet:true});
	const interpreted=execute(input,commands,app.runtime), native=execute(input,commands,app.output,true);
	assert.equal(interpreted.status,0,interpreted.stderr);assert.equal(native.status,0,native.stderr);
	assert.deepEqual(native.replies,interpreted.replies);
});
