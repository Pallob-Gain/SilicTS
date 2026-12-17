// SilicTS SDK cancellation under deterministic native backpressure. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import ts from 'typescript';

import { clock, sdk } from './deadline-sdk.mjs';

function fixture() {
	const writes = [];
	let closeCalls = 0;
	const native = {
		wsWrite() { return new Promise((resolve, reject) => writes.push({ resolve, reject })); },
		async wsClose() {
			closeCalls++;
			for (const write of writes) write.reject(new Error('cancelled'));
		},
		async wsRead() { throw new Error('unexpected read'); },
	};
	const { WebSocket } = sdk('websocket/index', {
		...clock(() => Math.trunc(performance.now() * 1000)),
		'../net/native': native,
		'../http/encoding': sdk('http/encoding'),
		'./common': sdk('websocket/common'),
	});
	return { socket: new WebSocket({}), writes, closes: () => closeCalls };
}

test('WebSocket close deadline cancels an infinite native write and queued control write', { timeout: 3000 }, async () => {
	const { socket, writes, closes } = fixture();
	const sending = assert.rejects(socket.send('blocked', 0), { message: 'cancelled' });
	await Promise.resolve();
	assert.equal(writes.length, 1);
	const ping = assert.rejects(socket.ping(Buffer.from('queued'), 0), { message: 'WebSocket is closing' });
	const started = performance.now();
	const close = assert.rejects(socket.close(1000, '', 30), { message: 'WebSocket is closing' });
	await Promise.all([sending, ping, close]);
	assert.ok(performance.now() - started < 1000, 'close must enforce its deadline while queued');
	assert.equal(socket.closed, true);
	assert.equal(closes(), 1);
	assert.equal(writes.length, 1);
});

test('WebSocket send deadline cancels an earlier infinite control write', { timeout: 3000 }, async () => {
	const { socket, writes, closes } = fixture();
	const ping = assert.rejects(socket.ping(Buffer.from('blocked'), 0), { message: 'cancelled' });
	await Promise.resolve();
	assert.equal(writes.length, 1);
	const started = performance.now();
	const sending = assert.rejects(socket.send('queued', 30), { message: 'WebSocket is closing' });
	await Promise.all([ping, sending]);
	assert.ok(performance.now() - started < 1000);
	assert.equal(socket.closed, true);
	assert.equal(closes(), 1);
	assert.equal(writes.length, 1);
});

test('HTTP protocol ownership transfer releases a handle arriving after response cancellation',{timeout:3000},async()=>{
	const source=await readFile(new URL('../sdk/http/index.ts',import.meta.url),'utf8');
	const clean=source.replace(/^import .*;\r?\n/gm,'').replace(/^export \{.*\} from .*;\r?\n/gm,'');
	const javascript=ts.transpileModule(`const native={async httpClose(){}};const timer={getMicroseconds:()=>0};\n`+clean,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
	const {Response}=await import('data:text/javascript;base64,'+Buffer.from(javascript).toString('base64'));
	const response=new Response({},'GET');let complete,released;
	const pending=response.upgradeTransport(()=>new Promise(resolve=>{complete=resolve;}),async handle=>{released=handle;});
	const rejected=assert.rejects(pending,/closed during protocol upgrade/);
	await response.close();const handle={kind:'upgraded'};complete(handle);await rejected;assert.equal(released,handle);
});
