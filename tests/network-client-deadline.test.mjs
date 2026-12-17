// SilicTS partial-write deadlines. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { execute, runtime } from './thread-fixtures.mjs';

function source(name) {
	return readFileSync(new URL('../sdk/' + name + '.ts', import.meta.url), 'utf8');
}
function sdk(name, imports = {}) {
	const js = ts.transpileModule(source(name), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
	const exports = {};
	// The host transpiler leaves SilicTS scalar constructors as calls. Use
	// a checked conversion here so an out-of-range delay still fails.
	const integer = (min, max) => value => {
		const n = Math.trunc(value);
		assert.ok(n >= min && n <= max, 'out-of-range integer ' + value);
		return n;
	};
	const int = { tryFrom: value => Number.isInteger(value) && value >= -2147483648 && value <= 2147483647 ? value : undefined };
	new Function('require', 'exports', 'int', 'i32', 'u16', 'u8', js)(
		id => imports[id] ?? assert.fail(id), exports, int, integer(-2147483648, 2147483647), integer(0, 65535), integer(0, 255));
	return exports;
}
function clock(getMicroseconds) {
	const system = { timer: { getMicroseconds } };
	return { '../system/index': system, '../system/deadline': sdk('system/deadline', { './index': system }) };
}

// Run the ordinary SDK adapter against a deterministic short-writing native
// boundary. Real TCP/verified TLS peers are covered by network-client.test.mjs;
// OS socket buffers cannot deterministically force one-byte partial writes.
async function socket(kind) {
	let now = 0;
	const calls = [];
	const native = { async [`${kind}Write`](handle, bytes, timeout) { calls.push({ handle, bytes: Buffer.from(bytes), timeout }); now += 4000; return 1; } };
	const { Socket } = sdk(kind + '/index', { ...clock(() => now), '../net/native': native });
	return { value: new Socket(1), calls };
}

for (const kind of ['tcp', 'tls']) {
	test(`${kind.toUpperCase()} partial writes share one deadline while zero retains indefinite behavior`, async () => {
		const bounded = await socket(kind);
		await assert.rejects(bounded.value.write(Buffer.from([1, 2, 3, 4, 5]), 10), /deadline exceeded/);
		assert.deepEqual(bounded.calls.map(call => call.timeout), [10, 6, 2]);
		assert.deepEqual(bounded.calls.map(call => [...call.bytes]), [[1, 2, 3, 4, 5], [2, 3, 4, 5], [3, 4, 5]]);
		const unlimited = await socket(kind);
		await unlimited.value.write(Buffer.from([1, 2, 3, 4, 5]), 0);
		assert.deepEqual(unlimited.calls.map(call => call.timeout), [0, 0, 0, 0, 0]);
		const limits = await socket(kind);
		await limits.value.write(Buffer.from([1]));
		await limits.value.write(Buffer.from([1]), 60000);
		assert.deepEqual(limits.calls.map(call => call.timeout), [30000, 60000]);
		const invalid = await socket(kind);
		for (const timeout of [-1, 0.5, 1.5, 1.0000000001, 60000.125, 60001, 4294967296, NaN, Infinity, -Infinity]) {
			await assert.rejects(invalid.value.write(Buffer.from([1]), timeout), /timeout must be/);
		}
		assert.equal(invalid.calls.length, 0);
	});
}

// A JS transpiler cannot catch an implicit conversion to int at the caller.
// Exercise the actual compiled adapters with an inert clock and local bindings.
test('compiled TCP and TLS validate the caller width before narrowing write deadlines', async t => {
	const directory = mkdtempSync(join(tmpdir(), 'silicts-deadline-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const kinds = ['tcp', 'tls'];
	const files = {
		'tcp/index.ts': source('tcp/index'),
		'tls/index.ts': source('tls/index'),
		'system/deadline.ts': source('system/deadline'),
		'system/index.ts': 'export const timer={ getMicroseconds():i64{return 1234;} };',
		'net/types.ts': 'export type NativeHandle=int; export interface AddressInfo {address:string;port:int}',
		'net/native.ts': `
			export async function tlsSetTime(epoch:i64):Promise<void>{throw new Error('unexpected clock');}
			${kinds.map(kind => `
				export async function ${kind}Write(handle:int,bytes:Buffer,wait:int):Promise<int>{console.log('${kind}',wait);return bytes.length;}
				export async function ${kind}Read(handle:int,size:int,wait:int):Promise<Buffer>{throw new Error('unexpected read');}
				export async function ${kind}Info(handle:int):Promise<{address:string;port:int}>{throw new Error('unexpected info');}
				export async function ${kind}Close(handle:int):Promise<void>{throw new Error('unexpected close');}
				export async function ${kind}Accept(handle:int,wait:int):Promise<int>{throw new Error('unexpected accept');}
				export async function ${kind}Listen(host:string,port:int${kind === 'tls' ? ',certificate:string,key:string' : ''}):Promise<int>{throw new Error('unexpected listen');}
				export async function ${kind}Connect(host:string,port:int${kind === 'tls' ? ',ca:string,name:string' : ''},wait:int):Promise<int>{throw new Error('unexpected connect');}
			`).join('\n')}`,
	};
	const invalid = ['0.5', 'f64(1.0000000001)', 'u64(4294967296)', '-1', '60001', 'NaN', 'Infinity'];
	const caller = kinds.map(kind => `
		import {Socket as ${kind}Socket} from './${kind}/index';
		const ${kind} = new ${kind}Socket(1);
		await ${kind}.write('x');
		await ${kind}.write('x', 0);
		await ${kind}.write('x', u16(60000));
		await ${kind}.write('x', f64(15));
		await ${kind}.write('x', 1);
		${invalid.map(value => `try { await ${kind}.write('x', ${value}); } catch { console.log('rejected ${value}'); }`).join('\n')}
	`).join('\n') + "\nconsole.log('done');";
	const file = join(directory, 'deadlines.uvm');
	writeFileSync(file, compileSource(caller, { fileName: join(directory, 'main.ts'), target: 'desktop', files }));
	const { logs } = await execute(process.env.SILICTS_MACHINE_RUNTIME ?? runtime, [file]);
	assert.deepEqual(logs, [...kinds.flatMap(kind => [
		...[30000, 0, 60000, 15, 1].map(value => kind + ' ' + value),
		...invalid.map(value => 'rejected ' + value),
	]), 'done']);
});

// A live media body may outlive connection setup; each streaming read still
// shares one bounded deadline across every chunk-header/body/trailer read.
async function liveResponse(parts, setupMs = 10) {
	let now=0,closed=false,delay=0;
	const exports = sdk('http/client-core', { ...clock(() => now), './encoding': sdk('http/encoding') });
	const socket={async write(){},async close(){closed=true;},async read(){now+=delay;return parts.shift()??Buffer.alloc(0);}};
	const response=await exports.executeStream(exports.prepare({host:'localhost',timeoutMs:setupMs},80),async()=>socket);
	return {response,advance:us=>{now+=us;},delay:us=>{delay=us;},closed:()=>closed};
}
test('HTTP streaming reads outlive setup deadline while ordinary read retains total timeout',async()=>{
	const test=await liveResponse([Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n'),Buffer.from('3\r\nabc\r\n3\r\ndef\r\n0\r\n\r\n')]);
	test.advance(50000);assert.equal((await test.response.readStream(3,20)).toString(),'abc');
	await assert.rejects(test.response.read(),/deadline exceeded/);assert.equal(test.closed(),true);
	const stream=await liveResponse([Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n'),Buffer.from('abc')]);
	stream.advance(100000);assert.equal((await stream.response.readStream(4096,10)).toString(),'abc');
	stream.advance(100000);assert.equal((await stream.response.readStream()).length,0);assert.equal(stream.closed(),true);
});
test('HTTP streaming timeout bounds chunk framing and validates timeout without closing',async()=>{
	const stream=await liveResponse([Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n'),Buffer.from('3'),Buffer.from('\r'),Buffer.from('\nabc')]);
	for(const timeout of [0,-1,0.5,60001,Infinity,NaN])await assert.rejects(stream.response.readStream(4096,timeout),/timeout must be/);
	assert.equal(stream.closed(),false);stream.delay(4000);
	await assert.rejects(stream.response.readStream(4096,10),/deadline exceeded/);assert.equal(stream.closed(),true);
});
