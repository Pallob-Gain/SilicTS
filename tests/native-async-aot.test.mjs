// SilicTS async native operations through trusted SDK descriptors and real LLVM.
// Project license not yet selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findClang, cargoNativeLinkPaths } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const suffix = process.platform === 'win32' ? '.exe' : '';
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
function run(command, args, timeout = 30000) {
	const result = spawnSync(command, args, { cwd: root, encoding: 'latin1', windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 });
	assert.equal(result.error, undefined, result.error?.message);
	assert.equal(result.status, 0, result.stderr || result.stdout);
	return result.stdout;
}
const source = `import {read,exchange,fail} from '@silicts/async-fixture';
const original=Buffer.from([65,66,67]);
const pendingBytes=exchange(original);
original[0]=88;
const preserved=7;
console.log('before');
try {
	console.log('number',preserved+await read(21));
	const bytes=await pendingBytes;
	console.log('bytes',bytes.length,bytes[0]);
	await fail();
	console.log('unreachable');
} catch(error) {
	console.log('caught',error instanceof Error);
} finally {
	await Promise.resolve();
	console.log('finally');
}
console.log('done');`;

test('trusted async native imports resume generated LLVM and preserve ownership, catch/finally and reset', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 300000,
}, async () => {
	assert.ok(clang, missing);
	await mkdir(output, { recursive: true });
	const directory = await mkdtemp(join(output, 'native-async-aot-'));
	try {
		// Extend a private SDK copy: the ordinary application cannot register its
		// own declarations or forge a native call by choosing a similar API name.
		for (const name of ['compiler', 'sdk', 'hardware']) await cp(join(root, name), join(directory, name), { recursive: true });
		const fixture = join(directory, 'sdk/async-fixture');
		await mkdir(fixture);
		await writeFile(join(fixture, 'native.d.ts'), `import type {SerialBuffer} from '@silicts/hardware';
export function read(value:f64):Promise<f64>;
export function exchange(value:ArrayBuffer|ArrayBufferView):Promise<SerialBuffer>;
export function fail():Promise<void>;`);
		await writeFile(join(fixture, 'bindings.mjs'), `import {fileURLToPath} from 'node:url';
const source=fileURLToPath(new URL('./native.d.ts',import.meta.url));
export const SDK_MODULES={'@uvm/async-fixture':source};
export const NATIVE_BINDINGS=[
	{source,export:'read',id:'test.async.read',version:1,parameters:['number'],result:'number',asynchronous:true,effect:'hardware'},
	{source,export:'exchange',id:'test.async.exchange',version:1,parameters:['buffer'],result:'buffer',asynchronous:true,effect:'hardware'},
	{source,export:'fail',id:'test.async.fail',version:1,parameters:[],result:'void',asynchronous:true,effect:'hardware'},
];`);
		const catalog = join(directory, 'sdk/catalog.mjs');
		await writeFile(catalog, `import * as asyncFixture from './async-fixture/bindings.mjs';\n` +
			(await readFile(catalog, 'utf8')).replace('const modules = [', 'const modules = [asyncFixture, '));
		const { compileSource } = await import(pathToFileURL(join(directory, 'compiler/index.mjs')).href);
		const binary = compileSource(source, { fileName: join(directory, 'main.ts'), target: 'desktop' });
		assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
		const input = join(directory, 'async.uvm');
		await writeFile(input, binary);
		const metadata = join(directory, 'async.tsv');
		await writeFile(metadata, 'test.async.read\t1\tnumber\tnumber\ntest.async.exchange\t1\tbuffer\tbuffer\ntest.async.fail\t1\t\tvoid\n');
		const cargoMessages=run('cargo', ['build', '-p', 'uvm-runtime', '--lib', '--message-format=json'], 180000)+'\n'
			+run('cargo', ['build', '-p', 'uvm-aot', '--bin', 'uvm-aot', '--message-format=json'], 180000);
		const nativeSearchArgs=cargoNativeLinkPaths(cargoMessages).flatMap(path=>['-L',path]);
		const target = process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target');
		const emitter = join(target, 'debug', `uvm-aot${suffix}`);
		const rustc = process.env.RUSTC ?? 'rustc';
		const triple = /^host:\s*(\S+)/m.exec(run(rustc, ['-vV']))?.[1];
		assert.ok(triple);
		const ir = join(directory, 'async.ll'), host = join(directory, 'async.rs');
		const registry = join(root, 'tests/fixtures/native-async-bindings.rs');
		const provider = join(root, 'tests/fixtures/native-async-host.rs');
		run(emitter, [input, '--emit-llvm', ir, '--emit-host', host, '--target-triple', triple,
			'--host-module', provider, '--async-native-registry', metadata, '--async-native-module', registry]);
		const llvm = await readFile(ir, 'utf8');
		assert.match(llvm, /call i32 @uvm_aot_await/);
		assert.match(llvm, /call i32 @uvm_aot_resume_pc/);
		assert.doesNotMatch(llvm, /@.*(?:interpret|execute_bytecode)/);
		const oracleSource = source.replace(/^import[^\n]*\n/, `
function exchange(value){return Promise.resolve(Buffer.from(value));}
function read(value){return Promise.resolve(value*2);}
function fail(){return Promise.reject(new Error('expected device failure'));}
`);
		const expected = run(process.execPath, ['--input-type=module', '-e', oracleSource]).trim().split(/\r?\n/);
		assert.deepEqual(expected, ['before', 'number 49', 'bytes 3 65', 'caught true', 'finally', 'done']);
		for (const opt of ['0', '2']) {
			const object = join(directory, `async-${opt}.o`), executable = join(directory, `async-${opt}${suffix}`);
			run(clang, [`--target=${triple}`, '-Wno-override-module', '-x', 'ir', `-O${opt}`, '-c', ir, '-o', object]);
			run(rustc, ['--edition=2021', '--crate-name', 'native_async_fixture', host,
				'--extern', `uvm_runtime=${join(target, 'debug/libuvm_runtime.rlib')}`, '-L', `dependency=${join(target, 'debug/deps')}`,
				...nativeSearchArgs,
				'-C', `link-arg=${object}`, '-o', executable], 60000);
			for (const mode of [[], ['--reset'], ['--cancel'], ['--fault']]) {
				const observe = extra => decodeOutput(run(executable, [...mode, ...extra]));
				const interpreted = observe(['--interpret']), native = observe([]);
				assert.deepEqual(native, interpreted, `O${opt} ${mode}`);
				const logs = native.flatMap(snapshot => snapshot.logs);
				if (!mode.length) assert.deepEqual(logs, expected);
				if (mode[0] === '--reset') assert.deepEqual(logs, ['before', ...expected]);
				if (mode[0] === '--cancel') assert.deepEqual(logs, ['before', 'caught true', 'finally', 'done']);
				if (mode[0] === '--fault') {
					assert.deepEqual(logs, ['before']);
					assert.equal(native.at(-1).faulted, true);
				}
			}
		}
	} finally {
		assert.equal(dirname(resolve(directory)), output);
		await rm(directory, { recursive: true, force: true });
	}
});
