// SilicTS partial-write deadlines. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

// Run the ordinary SDK adapter against a deterministic short-writing native
// boundary. Real TCP/verified TLS peers are covered by network-client.test.mjs;
// OS socket buffers cannot deterministically force one-byte partial writes.
async function socket(kind) {
	const source = await readFile(new URL(`../sdk/${kind}/index.ts`, import.meta.url), 'utf8');
	const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
	let now = 0;
	const calls = [], exports = {};
	const native = { async [`${kind}Write`](handle, bytes, timeout) { calls.push({ handle, bytes: Buffer.from(bytes), timeout }); now += 4000; return 1; } };
	const require = name => {
		if (name === '../net/native') return native;
		if (name === '../system/index') return { timer: { getMicroseconds: () => now } };
		throw new Error(`Unexpected SDK dependency ${name}`);
	};
	new Function('require', 'exports', js)(require, exports);
	return { value: new exports.Socket(1), calls };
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
		const invalid = await socket(kind);
		for (const timeout of [-1, 0.5, 60001, NaN, Infinity]) await assert.rejects(invalid.value.write(Buffer.from([1]), timeout), /timeout must be/);
		assert.equal(invalid.calls.length, 0);
	});
}

// A live media body may outlive connection setup; each streaming read still
// shares one bounded deadline across every chunk-header/body/trailer read.
async function liveResponse(parts, setupMs = 10) {
	const source = await readFile(new URL('../sdk/http/client-core.ts', import.meta.url), 'utf8');
	const js = ts.transpileModule(source, {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
	let now=0,closed=false,delay=0;const exports={};
	const require=name=>name==='../system/index'?{timer:{getMicroseconds:()=>now}}:name==='./encoding'?{headerName:value=>value.toLowerCase()}:assert.fail(name);
	new Function('require','exports',js)(require,exports);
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
