// uVM exception compiler/runtime integration. No project license selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { crc32 } from '../compiler/bytecode.mjs';
import { packageSections } from './package-sections.mjs';
import { decodeReplies } from './host-replies.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const compile = (source, options = {}) => compileSource(source, { fileName: 'main.ts', ...options });
const uart = `import {uart} from '@uvm/hardware'; const serial=uart.open({port:'UART1',pins:{tx:17,rx:18}});`;
let temporary;
let sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'exceptions-test-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });
function execute(binary, commands = [], args = []) {
	const file = join(temporary, `${sequence++}.uvm`);
	writeFileSync(file, binary);
	const result = spawnSync(runtime, [file, ...args], { cwd: root, encoding: 'latin1', timeout: 10000, input: Buffer.from([...commands, 'quit', ''].join('\n')) });
	assert.equal(result.error, undefined);
	return { ...result, replies: decodeReplies(runtime, file, result.stdout) };
}
function gui(body, prefix = '') {
	return compile(`import {View,Button,render} from '@uvm/ui'; import {createDisplay} from '@uvm/display';
		${prefix}
		const display=createDisplay({driver:'virtual',width:320,height:240});
		function Screen(){return <View><Button onClick={()=>{${body}}}>Run</Button></View>;}
		render(Screen,{display});`, { fileName: 'main.tsx' });
}
function healthy(result) {
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.replies.every(reply => reply.type === 'snapshot' && reply.faulted === false && reply.failure === null));
}

test('bootstrap errors, scalars and UART retain board policy while direct App.tsx entries are rejected', () => {
	assert.equal(compile('console.error("diagnostic");').toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.equal(compile('const error=new Error(); console.log(error);').toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.equal(compile('console.log("ordinary");').toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.equal(compile(uart).toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	const legacy = `import {View} from '@uvm/ui'; export function App(){return <View/>;}`;
	assert.throws(() => compile(legacy, { fileName: 'app.tsx' }), /main\.ts bootstrap/);
});

test('strict Error catch values support nested catch, rethrow and Error narrowing', () => {
	const result = execute(compile(`
		try {
			try { throw new Error('inner'); }
			catch (error) { console.error('caught', error); throw error; }
		} catch (error) {
			if(error instanceof Error) console.log(error.name, error.message);
		}
		console.log('continued');`));
	healthy(result);
	assert.deepEqual(result.replies[0].logs, ['caught Error: inner', 'Error inner', 'continued']);
	assert.deepEqual(result.replies[0].logLevels, ['error', 'log', 'log']);
});

test('empty try, optional catch, Error throws and shadowed bindings preserve control flow', () => {
	const result = execute(compile(`
		try {} catch { console.log('unreachable'); }
		try { throw new Error('optional'); } catch { console.log('optional'); }
		try { throw new Error('inner'); } catch(error) { console.error(error.message); }
		try { throw new Error('outer'); } catch(error) {
			try { throw new Error('nested'); } catch(error) { console.log(error instanceof Error, error.message); }
			console.log(error.message);
		}`));
	healthy(result);
	assert.deepEqual(result.replies[0].logs, ['optional', 'inner', 'true nested', 'outer']);
	assert.deepEqual(result.replies[0].logLevels, ['log', 'error', 'log', 'log']);
});

test('Error identity survives aliases and catch routing while new instances stay distinct', () => {
	const result = execute(compile(`
		const first=new Error('same'); const alias=first; const second=new Error('same');
		console.log(first===alias, first===second, new Error().name, new Error().message);
		try { throw first; } catch(error) { console.log(error===first, error instanceof Error); }
		console.error(new Error()); console.log('after error log');`));
	healthy(result);
	assert.deepEqual(result.replies[0].logs, ['true false Error ', 'true true', 'Error', 'after error log']);
	assert.deepEqual(result.replies[0].logLevels, ['log', 'log', 'error', 'log']);
});

test('return from protected code or catch skips later handler code without leaking handlers', () => {
	for (const [body, expected] of [
		[`try {console.log('try');return;}catch(error){console.error(error);}console.log('unreachable');`, ['try']],
		[`try {throw new Error('caught');}catch(error){console.log(error.message);return;}console.log('unreachable');`, ['caught']],
	]) {
		const result = execute(gui(body), ['click 1', 'click 1']);
		healthy(result);
		assert.deepEqual(result.replies[1].logs, expected);
		assert.deepEqual(result.replies[2].logs, expected);
	}
});

test('resource guards treat static handles as truthy without hiding invalid hardware configuration', () => {
	const declarations = `import {spi} from '@uvm/hardware'; const displayBus=spi.open({port:'SPI2',pins:{sck:12,mosi:11}});`;
	const result = execute(compile(`${declarations}
		const alias=displayBus;
		if(!displayBus)throw new Error('missing display bus');
		if(alias)console.log('present',!alias,alias?'yes':'no');`));
	healthy(result);
	assert.deepEqual(result.replies[0].logs, ['present false yes']);
	assert.throws(() => compile(`${declarations} import {gpio} from '@uvm/hardware'; const conflict=gpio.output({pin:12}); try {if(!displayBus)throw new Error();}catch(error){console.error(error);}`), /conflicts/);
	assert.throws(() => compile(`import {spi} from '@uvm/hardware'; try{const bus=spi.open({port:'SPI2',pins:{sck:12,mosi:11}});}catch(error){console.error(error);}`), /resource setup/);
});

test('unsupported exception constructs, values and legacy use fail at the source', () => {
	for (const [source, pattern] of [
		...['42', 'null', 'false', "'outer'"].map(value => [`throw ${value};`, /Thrown values must satisfy the Error protocol/]),
		[`throw new TypeError('subclass');`, /Cannot find name 'TypeError'/],
		[`throw new Error('message',{cause:1});`, /Expected 0-1 arguments/],
		[`{const Error=1; throw new Error('shadowed');}`, /not constructable|no construct signatures/],
		[`const error=new Error(); error.message='changed';`, /read-only property/],
		[`const error=new Error(); console.log(error.stack);`, /Property 'stack' does not exist/],
		[`import {state} from '@uvm/core'; const error=state(new Error());`, /No overload/],
	]) assert.throws(() => compile(source), pattern);
	for (const body of [`throw new Error('legacy');`, `try{}catch{}`, `console.error('legacy');`]) {
		assert.throws(() => compile(`import {View,Button} from '@uvm/ui'; export function App(){return <View><Button onClick={()=>{${body}}}>Run</Button></View>;}`, { fileName: 'app.tsx' }), /main\.ts bootstrap/);
	}
	assert.throws(() => compile(`import {View,Text,render} from '@uvm/ui'; import {createDisplay} from '@uvm/display'; const display=createDisplay({driver:'virtual',width:320,height:240}); function Screen(){return <View><Text>{new Error('binding').message}</Text></View>;} render(Screen,{display});`, { fileName: 'main.tsx' }), /bindings cannot construct/);
});

test('protected region depth is bounded and malformed handler tables are rejected before execution', () => {
	const nest = count => 'try {'.repeat(count) + 'throw new Error();' + '} catch {}'.repeat(count);
	healthy(execute(compile(nest(32))));
	assert.throws(() => compile(nest(33)), /32 nested/);
	const original = compile(`try{throw new Error('caught');}catch(error){console.error(error);}`);
	const handlers = packageSections(original).handlers;
	assert.equal(original.readUInt16LE(handlers), 1);
	for (const [offset, bytes, value] of [[6, 4, 0], [10, 4, 0], [14, 2, 65535]]) {
		const binary = Buffer.from(original);
		binary.writeUIntLE(value, handlers + 2 + offset, bytes);
		binary.writeUInt32LE(crc32(binary.subarray(16)), 12);
		const result = execute(binary);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /handler|catch|region/i);
		assert.deepEqual(result.replies, []);
	}
});

test('uncaught startup exception reports a panic snapshot and keeps the protocol alive', () => {
	const result = execute(compile(`console.log('before'); throw new Error('boot failed'); console.log('after');`), ['snapshot', 'reset']);
	assert.equal(result.status, 1);
	assert.equal(result.replies.length, 3);
	for (const reply of result.replies) {
		assert.equal(reply.type, 'snapshot');
		assert.equal(reply.faulted, true);
		assert.equal(reply.disposed, true);
		assert.deepEqual(reply.states, []);
		assert.deepEqual(reply.widgets, []);
		assert.equal(reply.failure.kind, 'exception');
		assert.equal(reply.failure.name, 'Error');
		assert.equal(reply.failure.message, 'boot failed');
		assert.equal(reply.failure.phase, 'startup');
		assert.equal(typeof reply.failure.function, 'string');
		assert.equal(typeof reply.failure.pc, 'number');
	}
	assert.ok(result.replies[0].logs.includes('before'));
	assert.ok(!result.replies[0].logs.includes('after'));
});

test('uncaught click exceptions stop the application and reset restores a healthy mount', () => {
	const binary = gui(`count.value++; console.error('before panic'); throw new Error('click failed');`, `import {state} from '@uvm/core'; const count=state(0);`);
	const result = execute(binary, ['click 1', 'click 1', 'reset']);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.replies[1].faulted, true);
	assert.equal(result.replies[1].failure.phase, 'click');
	assert.equal(result.replies[1].failure.message, 'click failed');
	assert.deepEqual(result.replies[1].logs, ['before panic']);
	assert.deepEqual(result.replies[1].logLevels, ['error']);
	assert.equal(result.replies[2].type, 'error');
	assert.equal(result.replies[3].faulted, false);
	assert.equal(result.replies[3].failure, null);
	assert.equal(result.replies[3].states[0].value, 0);
});

test('UART callback throws report serial panic, discard unsent output and recover on reset', () => {
	const result = execute(compile(`${uart}
		serial.write('ready');
		serial.onReadable(()=>{serial.read();serial.write('discard');throw new Error('serial failed');});`), ['serial 1 ff', 'reset']);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.replies[1].faulted, true);
	assert.equal(result.replies[1].failure.phase, 'serial');
	assert.equal(result.replies[1].failure.name, 'Error');
	assert.equal(result.replies[1].failure.message, 'serial failed');
	assert.deepEqual(result.replies[1].serialTx, []);
	assert.deepEqual(result.replies[1].serial, []);
	assert.equal(result.replies[2].faulted, false);
	assert.deepEqual(result.replies[2].serialTx, result.replies[0].serialTx);
});

test('execution budgets and native runtime faults bypass application catch blocks', () => {
	for (const source of [`try{while(true){}}catch(error){console.error('caught',error);}`, `${uart} try{serial.write(new Uint8Array(65537));}catch(error){console.error('caught',error);}`]) {
		const result = execute(compile(source), [], ['--budget', '100']);
		assert.equal(result.status, 1);
		assert.equal(result.replies[0].faulted, true);
		assert.equal(result.replies[0].failure.kind, 'runtime');
		assert.deepEqual(result.replies[0].logs, []);
	}
});
