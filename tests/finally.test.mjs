// uVM finally lowering integration. Project license not yet selected.
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { compileSource } from '../compiler/index.mjs';
import { decodeReplies } from './host-replies.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const compile = (source, options = {}) => compileSource(source, { fileName: 'main.ts', ...options });
const uart = `import {uart} from '@uvm/hardware'; const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});`;
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'finally-test-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });

function execute(binary, commands = [], args = []) {
	const file = join(temporary, `${sequence++}.uvm`);
	writeFileSync(file, binary);
	const result = spawnSync(runtime, [file, ...args], { cwd: root, encoding: 'latin1', timeout: 10000,
		input: Buffer.from([...commands, 'quit', ''].join('\n')), maxBuffer: 4 * 1024 * 1024 });
	assert.equal(result.error, undefined);
	return { ...result, replies: decodeReplies(runtime, file, result.stdout) };
}
function gui(body) {
	return compile(`import {View,Button,render,state} from '@uvm/ui'; import {createDisplay} from '@uvm/display';
		const cell=state(0);const display=createDisplay({driver:'virtual',width:320,height:240});
		function Screen(){return <View><Button onClick={()=>{${body}}}>Run</Button></View>;}
		render(Screen,{display});`, { fileName: 'main.tsx' });
}
function healthy(result) {
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.replies.every(reply => reply.type === 'snapshot' && !reply.faulted), result.stdout);
}

// Only trusted test fixtures run in this JS oracle. Simulator execution always
// loads .uvm bytecode into the Rust runtime; no host evaluates application source.
function reference(body) {
	const logs = [], levels = [], cell = { value: 0 };
	const write = level => (...values) => {
		logs.push(values.map(value => value instanceof Error ? `${value.name}${value.message ? `: ${value.message}` : ''}` : String(value)).join(' '));
		levels.push(level);
	};
	let failure = null;
	try { new Function('console', 'cell', body)({ log: write('log'), error: write('error') }, cell); }
	catch (error) { failure = { name: error instanceof Error ? 'Error' : 'ThrownValue', message: error instanceof Error ? error.message : String(error) }; }
	return { logs, levels, cell: cell.value, failure };
}

const cases = [
	['normal completion', `try {console.log('try');cell.value++;} finally {console.error('finally');cell.value++;}console.log('after');`],
	['empty protected block and finalizer', `try{}finally{}console.log('after');`],
	['uncaught error', `try {console.log('try');throw new Error('7');} finally {console.log('finally');}`],
	['catch then cleanup', `try {throw new Error('caught');}catch(error){console.error(error);}finally{console.log('finally');}console.log('after');`],
	['optional catch', `try {throw new Error('caught');}catch{console.log('catch');}finally{console.log('finally');}`],
	['catch rethrow', `try {throw new Error('original');}catch(error){console.log('catch');throw error;}finally{console.log('finally');}`],
	['return evaluates before cleanup', `try {return cell.value++;}finally{console.log('finally',cell.value);cell.value+=10;}console.log('unreachable');`],
	['catch return evaluates before cleanup', `try {throw new Error('caught');}catch(error){console.log(error);return ++cell.value;}finally{console.log('finally',cell.value);cell.value+=10;}`],
	['finalizer return cancels pending throw', `try {throw new Error('discarded');}finally{console.log('cleanup');return ++cell.value;}console.log('unreachable');`],
	['finalizer return replaces pending return', `try {return ++cell.value;}finally{console.log('cleanup',cell.value);return ++cell.value;}`],
	['finalizer throw replaces pending return', `try {return ++cell.value;}finally{console.log('cleanup',cell.value);throw new Error('replacement');}`],
	['finalizer throw replaces pending throw', `try {throw new Error('original');}finally{console.log('cleanup');throw new Error('replacement');}`],
	['finalizer bypasses its own catch', `try {console.log('try');}catch(error){console.log('must not catch',error);}finally{throw new Error('outside own catch');}`],
	['outer catch handles finalizer throw', `try {try {throw new Error('original');}finally{throw new Error('replacement');}}catch(error){console.log(error);}finally{console.log('outer cleanup');}`],
	['nested return finalizes inside out', `try {try {return cell.value++;}finally{console.log('inner',cell.value);cell.value++;}}finally{console.log('outer',cell.value);cell.value++;}`],
	['nested replacement return still runs outer cleanup', `try {try {throw new Error('discarded');}finally{console.log('inner');return ++cell.value;}}finally{console.log('outer');cell.value++;}`],
	['finalizer-local nested finalizer preserves outer return', `try{try{return cell.value++;}finally{try{console.log('inner cleanup');}finally{console.log('nested cleanup');cell.value++;}}}finally{console.log('outer cleanup');cell.value++;}`],
	['nested cleanup throw replaces original completion', `try{throw new Error('original');}finally{try{throw new Error('replacement');}finally{console.log('nested cleanup');}}`],
	['return from finalizer-local catch cancels pending throw', `try{throw new Error('original');}finally{try{throw new Error('inner');}catch(error){console.log(error);return ++cell.value;}finally{console.log('nested cleanup');cell.value++;}}`],
	['outer catch cancels return replaced by finalizer throw', `try{try{return ++cell.value;}finally{throw new Error('replacement');}}catch(error){console.log(error,cell.value);}console.log('after');return cell.value;`],
	['caught cleanup exception preserves pending return', `try {return ++cell.value;}finally{try{throw new Error('inner');}catch(error){console.log(error);}cell.value++;}`],
	['caught cleanup exception preserves pending throw', `try {throw new Error('outer');}finally{try{throw new Error('inner');}catch(error){console.log(error);}console.log('cleanup');}`],
	['finalizer sees lexical outer scope', `let label='outer';try{let label='try';console.log(label);return cell.value++;}finally{console.log(label,cell.value);}`],
	['pending throw retains Error identity', `const first=new Error('first');const second=new Error('second');let selected=first;try{try{throw selected;}finally{selected=second;console.log('cleanup');}}catch(error){console.log(error===first,error===second);}`],
	['loop executes cleanup once per iteration', `let index=0;while(index<3){try{if(index===1)throw new Error(String(index));console.log('body',index);}catch(error){console.log('caught',error.message);}finally{console.log('cleanup',index);index++;cell.value++;}}console.log('done');`],
	['return from loop runs cleanup and exits', `let index=0;while(index<3){try{if(index===1)return cell.value++;console.log('body',index);}finally{console.log('cleanup',index);index++;cell.value++;}}console.log('unreachable');return -1;`],
];

test('finally completion, lexical scopes and abrupt exits match JavaScript ordering', () => {
	for (const [label, body] of cases) {
		const expected = reference(body);
		const result = execute(gui(body), ['click 1', 'reset', 'click 1']);
		assert.equal(result.status, expected.failure ? 1 : 0, `${label}: ${result.stderr}`);
		assert.equal(result.replies.length, 4, label);
		for (const snapshot of [result.replies[1], result.replies[3]]) {
			assert.equal(snapshot.type, 'snapshot', label);
			assert.deepEqual(snapshot.logs, expected.logs, label);
			assert.deepEqual(snapshot.logLevels, expected.levels, label);
			assert.equal(snapshot.faulted, expected.failure !== null, label);
			if (expected.failure) {
				assert.equal(snapshot.failure.kind, 'exception', label);
				assert.equal(snapshot.failure.phase, 'click', label);
				assert.equal(snapshot.failure.name, expected.failure.name, label);
				assert.equal(snapshot.failure.message, expected.failure.message, label);
				assert.deepEqual(snapshot.widgets, [], label);
			} else assert.equal(snapshot.states[0].value, expected.cell, label);
		}
		assert.equal(result.replies[2].faulted, false, `${label}: reset`);
		assert.equal(result.replies[2].states[0].value, 0, `${label}: reset`);
	}
});

test('startup finally runs on both normal and exceptional completion with board policy', () => {
	for (const body of [
		`try{console.log('body');}finally{console.log('cleanup');}console.log('after');`,
		`try{throw new Error('startup');}finally{console.error('cleanup');}`,
		`try{try{throw new Error('handled');}finally{console.log('inner');}}catch(error){console.log(error);}finally{console.log('outer');}`,
	]) {
		const binary = compile(body), expected = reference(body);
		assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
		assert.equal(binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION); assert.equal(binary.readUInt16LE(6), CURRENT_PACKAGE_VERSION);
		const result = execute(binary, ['reset']);
		assert.equal(result.status, expected.failure ? 1 : 0, result.stderr);
		for (const snapshot of result.replies) {
			assert.deepEqual(snapshot.logs, expected.logs);
			assert.deepEqual(snapshot.logLevels, expected.levels);
			assert.equal(snapshot.faulted, expected.failure !== null);
			if (expected.failure) assert.equal(snapshot.failure.phase, 'startup');
		}
	}
	assert.equal(compile('console.log("ordinary");').toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.equal(compile(`${uart}serial.onReadable(()=>{});`).toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
});

test('legacy UART callbacks finalize returns without consuming the next chunk', () => {
	const binary = compile(`${uart}import {state} from '@uvm/core';const calls=state(0);
		serial.onReadable(()=>{try{let byte=serial.read();while(byte!==null){serial.write(byte);byte=serial.read();}return;}
		finally{calls.value++;console.log('cleanup',calls.value);}});`);
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	const result = execute(binary, ['serial 1 00ff', 'serial 1 4142', 'snapshot', 'reset']);
	healthy(result);
	assert.deepEqual(result.replies[1].serialTx, [{ port: 1, data: '00ff' }]);
	assert.deepEqual(result.replies[2].serialTx, [{ port: 1, data: '4142' }]);
	assert.deepEqual(result.replies[2].logs, ['cleanup 2']);
	assert.deepEqual(result.replies[3].serialTx, []);
	assert.equal(result.replies[4].states[0].value, 0);
});

test('data-buffer finalizers preserve every byte and callback lifetime through return and reset', () => {
	const binary = compile(`${uart}serial.onData(buffer=>{try{return;}finally{serial.write(buffer);console.log(buffer.length,buffer.toString('hex'));}});`);
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	const bytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index)).toString('hex');
	const result = execute(binary, [`serial 1 ${bytes}`, 'serial 1 00', 'reset', 'serial 1 ff']);
	healthy(result);
	for (const [index, expected] of [[1, bytes], [2, '00'], [4, 'ff']]) {
		assert.deepEqual(result.replies[index].serialTx, [{ port: 1, data: expected }]);
		assert.deepEqual(result.replies[index].logs, [`${expected.length / 2} ${expected}`]);
		assert.equal(result.replies[index].serial[0].rxPending, 0);
	}
});

test('return expressions consume native resources once before finalizer execution', () => {
	const result = execute(compile(`${uart}serial.onReadable(()=>{try{return serial.read();}
		finally{const next=serial.read();console.log('cleanup',next);if(next!==null)serial.write(next);}});`),
	['serial 1 0041', 'serial 1 ff42']);
	healthy(result);
	assert.deepEqual(result.replies[1].serialTx, [{ port: 1, data: '41' }]);
	assert.deepEqual(result.replies[1].logs, ['cleanup 65']);
	assert.deepEqual(result.replies[2].serialTx, [{ port: 1, data: '42' }]);
	assert.deepEqual(result.replies[2].logs, ['cleanup 66']);
	assert.equal(result.replies[2].serial[0].rxPending, 0);
});

test('finally composes with assets, typed bindings and buffer identity in one batched callback', () => {
	const pixels = Buffer.from([1, 2, 3, 128]);
	writeFileSync(join(temporary, 'pixel.png'), PNG.sync.write({ width: 1, height: 1, data: pixels }));
	const binary = compile(`${uart}import {View,Text,Progress,Image,render,state} from '@uvm/ui';
		import {createDisplay} from '@uvm/display';import image from './pixel.png';
		const count=state(0);const display=createDisplay({driver:'virtual',width:320,height:240});
		serial.onData(buffer=>{const failure={name:'SerialError',message:'data',buffer};
		try{try{count.value+=buffer.length;if(buffer[0]===0)return;throw failure;}
		finally{serial.write(buffer);count.value++;console.log('cleanup',buffer.toString('hex'));}}
		catch(error){console.log(error===failure&&failure.buffer===buffer);count.value++;}});
		function Screen(){return <View><Progress value={count.value}/><Image source={image}/><Text>{count.value}</Text></View>;}
		render(Screen,{display});`, { fileName: join(temporary, 'main.tsx') });
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	const result = execute(binary, ['serial 1 00ff', 'serial 1 010203', 'assets', 'reset']);
	assert.equal(result.status, 0, result.stderr);
	for (const [index, value, bytes, logs] of [[1, 3, '00ff', ['cleanup 00ff']], [2, 8, '010203', ['cleanup 010203', 'true']]]) {
		const snapshot = result.replies[index];
		assert.equal(snapshot.faulted, false);
		assert.equal(snapshot.metrics.bindingsEvaluated, 2);
		assert.deepEqual(snapshot.updates, [{ id: 3, property: 'text', value: String(value) }, { id: 1, property: 'value', value }]);
		assert.deepEqual(snapshot.serialTx, [{ port: 1, data: bytes }]);
		assert.deepEqual(snapshot.logs, logs);
	}
	assert.deepEqual(Buffer.from(result.replies[3].assets[0].data, 'base64'), pixels);
	assert.deepEqual(result.replies[4].states, result.replies[0].states);
	assert.deepEqual(result.replies[4].widgets, result.replies[0].widgets);
});

test('fatal runtime traps bypass finally and a trap inside finally replaces a pending exception', () => {
	for (const [body, expected] of [
		[`try{while(true){}}finally{console.log('must not run');}`, []],
		[`try{serial.write(new Uint8Array(65537));}finally{console.log('must not run');}`, []],
		[`try{throw new Error('pending');}finally{console.log('cleanup');serial.write(new Uint8Array(65537));}`, ['cleanup']],
		[`try{console.log('body');}finally{console.log('cleanup');while(true){}}`, ['body', 'cleanup']],
	]) {
		const result = execute(compile(`${uart}${body}`), [], ['--budget', '100']);
		assert.equal(result.status, 1);
		assert.equal(result.replies[0].failure.kind, 'runtime');
		assert.equal(result.replies[0].failure.phase, 'startup');
		assert.deepEqual(result.replies[0].logs, expected);
		assert.deepEqual(result.replies[0].serialTx, []);
	}
	const result = execute(compile(`${uart}serial.onData(buffer=>{try{console.log(buffer[buffer.length]);}finally{serial.write(buffer);}});`), ['serial 1 00', 'reset']);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.replies[1].failure.kind, 'runtime');
	assert.equal(result.replies[1].failure.phase, 'serial');
	assert.deepEqual(result.replies[1].serialTx, []);
	assert.equal(result.replies[2].faulted, false);
});

test('finally keeps protected-depth, register and unsupported-source boundaries explicit', () => {
	const nested = (count, combined) => 'try{'.repeat(count) + "throw new Error('depth');" + (combined ? '}catch(error){throw error;}finally{}' : '}finally{}').repeat(count);
	for (const [count, combined] of [[32, false], [16, true]]) {
		const result = execute(compile(nested(count, combined)));
		assert.equal(result.status, 1); assert.equal(result.replies[0].failure.kind, 'exception');
		assert.throws(() => compile(nested(count + 1, combined)), /32 nested|protected.*depth/i);
	}
	// Values with disjoint lives share registers. Values that are all live cannot.
	compile(`try{}finally{${'console.log(1);'.repeat(300)}}`);
	const values = Array.from({ length: 300 }, (_, i) => 'v' + i);
	assert.throws(() => compile(`try{}finally{${values.map(name => `const ${name}=Date.now();`).join('')}${values.map(name => `console.log(${name});`).join('')}}`),
		/registers after register allocation; the limit is 256/);
	for (const statement of ['break outer;', 'continue outer;'])
		assert.throws(() => compile(`while(true){try{}finally{${statement}}}`), /enclosing (?:iteration )?statement|Unknown enclosing label/);
	assert.throws(() => compile('try{let scoped=1;}finally{console.log(scoped);}'), /Cannot find name/);
	assert.throws(() => compile(`import {View,Button} from '@uvm/ui';export function App(){return <View><Button onClick={()=>{try{}finally{console.log('cleanup');}}}>Run</Button></View>;}`, { fileName: 'app.tsx' }), /main\.ts bootstrap/);
});
