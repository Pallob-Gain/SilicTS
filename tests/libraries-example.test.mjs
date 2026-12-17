// SilicTS reusable source-library examples. Project license not selected.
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
const files = Object.fromEntries(['event-emitter.ts', 'protocol.ts'].map(name => [name, readFileSync(join(root, 'examples/libraries', name), 'utf8')]));
const main = readFileSync(join(root, 'examples/libraries/main.ts'), 'utf8');
const expected = [
	'CRC-16/CCITT-FALSE: 10673',
	'encoded: 165,7,42,3,10,20,30,171,104',
	'packet 7 42 10,20,30',
	'deliveries: 1 payload sum: 120 listeners: 0',
	'corrupt frame: Error: Frame checksum mismatch',
];
let directory, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); directory = mkdtempSync(join(output, 'libraries-example-')); });
after(() => { if (directory) { assert.equal(dirname(resolve(directory)), output); rmSync(directory, { recursive: true, force: true }); } });
function compile(source) {
	const binary = compileSource(source, { fileName: join(directory, 'main.ts'), files, target: 'desktop' });
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	const input = join(directory, `${sequence++}.uvm`); writeFileSync(input, binary); return input;
}
function execute(input, commands = [], executable = runtime, native = false) {
	const result = spawnSync(executable, native ? [] : [input], { cwd: root, windowsHide: true, encoding: 'latin1', timeout: 20000,
		input: Buffer.from([...commands, 'quit', ''].join('\n')) });
	assert.equal(result.error, undefined, result.error?.message);
	assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
	const replies = decodeOutput(result.stdout);
	assert.ok(replies.every(reply => !reply.faulted), result.stdout);
	return replies;
}

test('reusable libraries example checks a known CRC vector, unsubscribe and corrupt frames through reset', () => {
	const replies = execute(compile(main), ['reset']);
	assert.deepEqual(replies.map(reply => reply.logs), [expected, expected]);
});

test('event registrations are distinct and dispatch handles listener removal and addition', () => {
	const source = `import {createEmitter} from './event-emitter';
		const events=createEmitter<number>(2);const callback=(value:number)=>console.log('shared',value);
		const first=events.on(callback);const second=events.on(callback);
		try{events.on(callback);}catch(error){console.log(error);}
		events.emit(1);first();first();events.emit(2);second();console.log('remaining',events.listenerCount());
		const changing=createEmitter<number>();let remove=()=>{};let added=false;
		changing.on(value=>{console.log('first',value);remove();if(!added){added=true;changing.on(next=>console.log('late',next));}});
		remove=changing.on(value=>console.log('removed',value));
		changing.emit(3);changing.emit(4);console.log('remaining',changing.listenerCount());`;
	assert.deepEqual(execute(compile(source))[0].logs, [
		'Error: Listener limit reached', 'shared 1', 'shared 1', 'shared 2', 'remaining 0',
		'first 3', 'first 4', 'late 4', 'remaining 2',
	]);
});

test('protocol validates framing and bytes, and decoded payload is an independent copy', () => {
	const source = `import {crc16,encodeFrame,decodeFrame} from './protocol';
		console.log('empty CRC',crc16([]));
		const payload=[1,2];const wire=encodeFrame(1,2,payload);const frame=decodeFrame(wire);
		frame.payload[0]=9;console.log('copies',payload[0],wire[4],frame.payload[0]);
		try{decodeFrame([1,2,3]);}catch(error){console.log(error);}
		try{decodeFrame([165,1,2,1,0,0]);}catch(error){console.log(error);}
		try{encodeFrame(1,2,[-1]);}catch(error){console.log(error);}
		try{encodeFrame(1,2,[1.5]);}catch(error){console.log(error);}
		const large:number[]=[];for(let i=0;i<256;i++)large.push(0);
		try{encodeFrame(1,2,large);}catch(error){console.log(error);}`;
	assert.deepEqual(execute(compile(source))[0].logs, [
		'empty CRC 65535', 'copies 1 1 9', 'Error: Invalid frame header or length',
		'Error: Invalid frame header or length', 'Error: Protocol values must be bytes',
		'Error: Protocol values must be bytes', 'Error: Frame payload exceeds 255 bytes',
	]);
});

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
test('source event emitter and protocol have identical interpreter and LLVM results', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 240000,
}, async () => {
	assert.ok(clang, missing);
	const input = compile(main);
	const app = await buildAot({ input, output: join(directory, `libraries-aot${process.platform === 'win32' ? '.exe' : ''}`), opt: '2', clang }, { quiet: true });
	assert.deepEqual(execute(input, ['reset'], app.output, true), execute(input, ['reset'], app.runtime));
});
