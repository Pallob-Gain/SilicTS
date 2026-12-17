// uVM immutable serial-buffer compiler/runtime integration. No project license selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { compileSource } from '../compiler/index.mjs';
import { crc32 } from '../compiler/bytecode.mjs';
import { packageSections } from './package-sections.mjs';
import { decodeReplies } from './host-replies.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const prelude = `import {uart} from '@uvm/hardware'; const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});`;
const compile = (source, options = {}) => compileSource(source, { fileName: 'main.ts', ...options });
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'serial-data-test-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });
function execute(binary, commands = [], args = []) {
	const file = join(temporary, `${sequence++}.uvm`); writeFileSync(file, binary);
	const result = spawnSync(runtime, [file, ...args], { cwd: root, encoding: 'latin1', timeout: 10000,
		input: Buffer.from([...commands, 'quit', ''].join('\n')), maxBuffer: 4 * 1024 * 1024 });
	assert.equal(result.error, undefined);
	return { ...result, replies: decodeReplies(runtime, file, result.stdout) };
}
const sent = (snapshot, port = 1) => snapshot.serialTx.filter(record => record.port === port).map(record => record.data).join('');
function healthy(result) {
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.replies.every(reply => reply.type === 'snapshot' && reply.faulted === false));
}

test('onData and onReadable remain distinct callback modes in board-policy packages', () => {
	const binary = compile(`${prelude} serial.onData(buffer=>serial.write(buffer));`);
	assert.equal(binary.toString('ascii', 0, 4), 'UVMe');
	assert.equal(binary.readUInt16LE(4), 40); assert.equal(binary.readUInt16LE(6), 40);
	assert.equal(binary.readUInt32LE(12), crc32(binary.subarray(16)));
	const result = execute(binary);
	healthy(result);
	const descriptor = result.replies[0].application.uarts[0];
	assert.equal(descriptor.onReadable, null); assert.equal(typeof descriptor.onData, 'number');
	const legacy = compile(`${prelude} serial.onReadable(()=>{let byte=serial.read();while(byte!==null){serial.write(byte);byte=serial.read();}});`);
	assert.equal(legacy.toString('ascii', 0, 4), 'UVMe');
	const previous = execute(legacy, ['serial 1 00ff']);
	healthy(previous);
	assert.equal(previous.replies[0].application.uarts[0].onData, null);
	assert.equal(sent(previous.replies[1]), '00ff');
});

test('onData receives each exact chunk once, echoes all byte values, and does not enqueue its RX FIFO', () => {
	const binary = compile(`${prelude} import {state} from '@uvm/core'; const calls=state(0);const total=state(0);
		serial.write('ready');serial.onData(buffer=>{calls.value++;total.value+=buffer.byteLength;serial.write(buffer);console.log(buffer.length,buffer.byteLength,serial.read());});`);
	const allBytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index)).toString('hex');
	const result = execute(binary, [`serial 1 ${allBytes}`, 'serial 1 00', 'serial 1 fffe80', 'snapshot', 'reset']);
	healthy(result);
	assert.equal(sent(result.replies[0]), Buffer.from('ready').toString('hex'));
	for (const [reply, bytes, length] of [[result.replies[1], allBytes, 256], [result.replies[2], '00', 1], [result.replies[3], 'fffe80', 3]]) {
		assert.equal(sent(reply), bytes);
		assert.deepEqual(reply.logs, [`${length} ${length} null`]);
		assert.equal(reply.serial[0].rxPending, 0);
	}
	assert.deepEqual(result.replies[3].states.map(state => state.value), [3, 260]);
	assert.deepEqual(result.replies[4].serialTx, []);
	assert.deepEqual(result.replies[5].states.map(state => state.value), [0, 0]);
	assert.equal(sent(result.replies[5]), Buffer.from('ready').toString('hex'));
});

test('empty, oversized and malformed serial chunks never invoke onData or fault the app', () => {
	const binary = compile(`${prelude} import {state} from '@uvm/core';const calls=state(0);serial.onData(buffer=>{calls.value++;serial.write(buffer);});`);
	const result = execute(binary, ['serial 1', 'serial 1 ', 'serial 1 gg', 'serial 1 0', `serial 1 ${'00'.repeat(257)}`, 'snapshot']);
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.replies.slice(1, -1).every(reply => reply.type === 'error'));
	assert.equal(result.replies.at(-1).faulted, false);
	assert.equal(result.replies.at(-1).states[0].value, 0);
	assert.deepEqual(result.replies.at(-1).serialTx, []);
});

test('indexed parsing, UTF-8 replacement, hex encoding and buffer diagnostics preserve binary meaning', () => {
	const binary = compile(`${prelude} serial.onData(buffer=>{
		let sum=0;let index=0;while(index<buffer.length){sum+=buffer[index];index++;}
		console.log(buffer.length,buffer.byteLength,buffer[0],buffer[buffer.length-1],sum);
		console.log(buffer.toString());console.log(buffer.toString('utf8'));console.log(buffer.toString('hex'));
		console.log(buffer);console.error('received',buffer);
	});`);
	const bytes = Buffer.from('hé 🌍\0', 'utf8');
	const result = execute(binary, [`serial 1 ${bytes.toString('hex')}`, 'serial 1 ff']);
	healthy(result);
	const display = `<Buffer ${[...bytes].map(value => value.toString(16).padStart(2, '0')).join(' ')}>`;
	assert.deepEqual(result.replies[1].logs, [
		`${bytes.length} ${bytes.length} ${bytes[0]} 0 ${[...bytes].reduce((sum, value) => sum + value, 0)}`,
		bytes.toString('utf8'), bytes.toString('utf8'), bytes.toString('hex'), display, `received ${display}`,
	]);
	assert.deepEqual(result.replies[1].logLevels, ['log', 'log', 'log', 'log', 'log', 'error']);
	assert.deepEqual(result.replies[2].logs, ['1 1 255 255 255', '\ufffd', '\ufffd', 'ff', '<Buffer ff>', 'received <Buffer ff>']);
});

test('typed local aliases preserve buffer identity across catch and buffers cannot be thrown', () => {
	assert.throws(() => compile(`${prelude} serial.onData(buffer=>{throw buffer;});`),
		/Thrown values must satisfy the Error protocol/);
	const result = execute(compile(`${prelude} import type {SerialBuffer} from '@uvm/hardware';
		serial.onData((buffer:SerialBuffer)=>{const alias=buffer;let current=alias;current=buffer;
			console.log(current===buffer,alias===buffer);serial.write(current);
			try{throw new Error('local');}catch(error){console.error(error.message,alias===buffer,alias);}
		});`), ['serial 1 00ff']);
	healthy(result);
	assert.equal(sent(result.replies[1]), '00ff');
	assert.deepEqual(result.replies[1].logs, ['true true', 'local true <Buffer 00 ff>']);
	assert.deepEqual(result.replies[1].logLevels, ['log', 'error']);
});

test('onData callbacks route by UART controller and coexist with a legacy callback on another UART', () => {
	const result = execute(compile(`import {uart} from '@uvm/hardware';
		const input=uart.open({port:'UART2',pins:{tx:17,rx:18}});
		input.onData(buffer=>{output.write(buffer);console.log('two',input.read());});
		const output=uart.open({port:'UART0',pins:{tx:15,rx:16}});
		output.onData(buffer=>{input.write(buffer);console.log('zero',buffer.length);});
		const legacy=uart.open({port:'UART1',pins:{tx:5,rx:6}});
		legacy.onReadable(()=>{let byte=legacy.read();while(byte!==null){legacy.write(byte);byte=legacy.read();}});`),
	['serial 2 00ff', 'serial 0 c3a9', 'serial 1 4142']);
	healthy(result);
	const descriptors = result.replies[0].application.uarts;
	assert.deepEqual(descriptors.map(item => item.port), [2, 0, 1]);
	assert.equal(typeof descriptors[0].onData, 'number'); assert.equal(typeof descriptors[1].onData, 'number');
	assert.notEqual(descriptors[0].onData, descriptors[1].onData);
	assert.equal(descriptors[2].onData, null); assert.equal(typeof descriptors[2].onReadable, 'number');
	assert.equal(sent(result.replies[1], 0), '00ff'); assert.deepEqual(result.replies[1].logs, ['two null']);
	assert.equal(sent(result.replies[2], 2), 'c3a9'); assert.deepEqual(result.replies[2].logs, ['zero 2']);
	assert.equal(sent(result.replies[3], 1), '4142');
	assert.ok(result.replies.every(reply => reply.serial.every(uart => uart.rxPending === 0)));
});

test('onData registration rejects mixed modes, duplicate aliases, unsupported parameters and captures', () => {
	for (const [source, expected] of [
		[`${prelude}serial.onReadable(()=>{});serial.onData(buffer=>{});`, /callback|onData|onReadable/],
		[`${prelude}serial.onData(buffer=>{});serial.onReadable(()=>{});`, /callback|onData|onReadable/],
		[`${prelude}const alias=serial;serial.onData(buffer=>{});alias.onData(buffer=>{});`, /callback|onData/],
		[`${prelude}if(true){serial.onData(buffer=>{});}`, /entry top level/],
		[`${prelude}serial.onData(()=>{});`, /parameter/],
		[`${prelude}serial.onData(({length})=>{});`, /parameter|identifier/],
		[`${prelude}serial.onData((...buffers)=>{});`, /parameter/],
		[`${prelude}serial.onData((buffer:any)=>{});`, /SerialBuffer|type|any/],
		[`${prelude}serial.onData((buffer:unknown)=>{});`, /SerialBuffer|type|unknown/],
		[`${prelude}function callback(){} serial.onData(callback);`, /arrow|callback/],
		[`${prelude}serial.onData(buffer=>serial.onData(other=>{}));`, /entry top level/],
		[`${prelude}let captured=0;serial.onData(buffer=>{captured+=buffer.length;});`, /capture startup local|mutable local/],
	]) assert.throws(() => compile(source), expected);
});

test('SerialBuffer rejects mutation, general collection methods and persistent storage', () => {
	for (const [body, expected] of [
		['buffer[0]=1;', /read.only|reading/i], ['buffer.length=1;', /read.only/i],
		['buffer.byteLength=1;', /read.only/i], ['buffer.push(1);', /push/], ['buffer.slice(0);', /slice/],
		["buffer.toString('base64');", /base64/], ['buffer.toString(undefined);', /literal|encoding|utf8|hex/],
		["const encoding='hex';buffer.toString(encoding);", /literal|encoding/],
		['console.log(buffer["0"]);', /expression of type '"0"' can't be used to index type 'SerialBuffer'/],
		['const stored=state(buffer);', /overload|scalar|SerialBuffer/],
		['saved.value=buffer;', /assignable|scalar/],
	]) assert.throws(() => compile(`${prelude}import {state} from '@uvm/core';const saved=state(null);serial.onData(buffer=>{${body}});`), expected);
});

test('invalid buffer indices are fatal serial traps that cannot be caught and reset releases the chunk', () => {
	// Fractional and NaN indices follow the implicit float-to-int conversion.
	const converted = execute(compile(`${prelude}serial.onData(buffer=>{console.log(buffer[0.5],buffer[1.5],buffer[0.0/0.0]);});`), ['serial 1 0102']);
	healthy(converted);
	assert.deepEqual(converted.replies[1].logs, ['1 2 1']);
	for (const index of ['-1', '2', 'u64(4294967296)', '1.0/0.0', 'int(0.5)', 'int(0.0/0.0)', 'int(1.0/0.0)']) {
		const result = execute(compile(`${prelude}serial.onData(buffer=>{try{console.log(buffer[${index}]);}catch(error){console.log('caught');}});`), ['serial 1 0102', 'reset']);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.replies[1].faulted, true);
		assert.equal(result.replies[1].failure.kind, 'runtime'); assert.equal(result.replies[1].failure.phase, 'serial');
		assert.match(result.replies[1].failure.message, index.startsWith('int(')
			? /conversion requires a finite integral value/ : /serial buffer index must be an integer within its length/);
		assert.deepEqual(result.replies[1].logs, []); assert.deepEqual(result.replies[1].serial, []);
		assert.equal(result.replies[2].faulted, false); assert.equal(result.replies[2].serial[0].rxPending, 0);
	}
});

test('buffer callbacks share serial execution and transmit budgets with ordinary handlers', () => {
	const endless = execute(compile(`${prelude}serial.onData(buffer=>{while(true){}});`), ['serial 1 01', 'reset'], ['--budget', '100']);
	assert.equal(endless.status, 0, endless.stderr);
	assert.equal(endless.replies[1].failure.phase, 'serial'); assert.match(endless.replies[1].failure.message, /budget/);
	assert.equal(endless.replies[2].faulted, false);
	const overflow = execute(compile(`${prelude}serial.onData(buffer=>{let count=0;while(count<257){serial.write(buffer);count++;}});`), [`serial 1 ${'ff'.repeat(256)}`]);
	assert.equal(overflow.status, 1);
	assert.equal(overflow.replies[1].failure.kind, 'runtime'); assert.match(overflow.replies[1].failure.message, /transmit|TX|serial|limit/i);
	assert.deepEqual(overflow.replies[1].serialTx, []);
});

test('UVM7 data-callback references are verified before execution even with a valid checksum', () => {
	const binary = compile(`${prelude}serial.onData(buffer=>serial.write(buffer));`);
	const callbacks = packageSections(binary).dataCallbacks;
	assert.equal(binary.readUInt16LE(callbacks), 1);
	for (const [offset, value] of [[callbacks + 2, 65535], [callbacks + 4, 65534]]) {
		const corrupt = Buffer.from(binary); corrupt.writeUInt16LE(value, offset);
		corrupt.writeUInt32LE(crc32(corrupt.subarray(16)), 12);
		const result = execute(corrupt);
		assert.equal(result.status, 1); assert.deepEqual(result.replies, []);
		assert.match(result.stderr, /callback|UART|resource|function/i);
	}
});

test('onData composes with retained widgets, Progress, PNG assets and exception handlers', () => {
	const pixels = Buffer.from([255, 0, 0, 128]);
	writeFileSync(join(temporary, 'icon.png'), PNG.sync.write({ width: 1, height: 1, data: pixels }));
	const binary = compile(`${prelude}import {View,Text,Button,Progress,Image,render,state} from '@uvm/ui';
		import {createDisplay} from '@uvm/display';import icon from './icon.png';
		const count=state(0);serial.onData(buffer=>{count.value=buffer.length;serial.write(buffer);
			try{throw new Error(buffer.toString('hex'));}catch(error){console.error(error);}});
		const display=createDisplay({driver:'virtual',width:320,height:240});
		function Screen(){return <View style={{borderRadius:8}}><View visible={count.value>=0}>
			<Progress value={count.value}/><Image source={icon}/><Text>{count.value}</Text>
			<Button onClick={()=>count.value++}>Increment</Button></View></View>;}
		render(Screen,{display});`, { fileName: join(temporary, 'main.tsx') });
	assert.equal(binary.toString('ascii', 0, 4), 'UVMe');
	const result = execute(binary, ['serial 1 0020ff', 'click 5', 'assets', 'reset']);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.replies[1].widgets[2].value, 3); assert.equal(result.replies[1].widgets[4].text, '3');
	assert.equal(sent(result.replies[1]), '0020ff'); assert.deepEqual(result.replies[1].logs, ['Error: 0020ff']);
	assert.equal(result.replies[2].widgets[2].value, 4); assert.equal(result.replies[2].widgets[4].text, '4');
	assert.deepEqual(Buffer.from(result.replies[3].assets[0].data, 'base64'), pixels);
	assert.deepEqual(result.replies[4].states, result.replies[0].states);
});
