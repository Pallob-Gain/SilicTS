// SilicTS SDK cancellation under deterministic native backpressure. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import ts from 'typescript';

async function fixture() {
	const source=await readFile(new URL('../sdk/websocket/index.ts',import.meta.url),'utf8');
	const common=await readFile(new URL('../sdk/websocket/common.ts',import.meta.url),'utf8');
	const deadline=await readFile(new URL('../sdk/system/deadline.ts',import.meta.url),'utf8');
	const prelude=`
export const writes=[];let closeCalls=0;
export const native={
	wsWrite(){return new Promise((resolve,reject)=>writes.push({resolve,reject}));},
	async wsClose(){closeCalls++;for(const write of writes)write.reject(new Error('cancelled'));},
	async wsRead(){throw new Error('unexpected read');},
};
export function closes(){return closeCalls;}
const timer={getMicroseconds:()=>performance.now()*1000};
class HttpError extends Error{}
`;
	const clean=(deadline+common+source).replace(/^import .*;\r?\n/gm,'');
	const javascript=ts.transpileModule(prelude+clean,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
	return import('data:text/javascript;base64,'+Buffer.from(javascript+'\n// '+Math.random()).toString('base64'));
}

test('WebSocket close deadline cancels an infinite native write and queued control write',{timeout:3000},async()=>{
	const module=await fixture();const socket=new module.WebSocket({});
	const sending=socket.send('blocked',0).then(()=>false,()=>true);
	await Promise.resolve();await Promise.resolve();assert.equal(module.writes.length,1);
	const ping=socket.ping(Buffer.from('queued'),0).then(()=>false,()=>true);
	const started=performance.now();await socket.close(1000,'',30).catch(()=>{});
	assert.ok(performance.now()-started<1000,'close must enforce its deadline while queued');
	assert.equal(await sending,true);assert.equal(await ping,true);assert.equal(socket.closed,true);assert.equal(module.closes(),1);
});

test('WebSocket send deadline cancels an earlier infinite control write',{timeout:3000},async()=>{
	const module=await fixture();const socket=new module.WebSocket({});
	const ping=socket.ping(Buffer.from('blocked'),0).then(()=>false,()=>true);
	await Promise.resolve();await Promise.resolve();assert.equal(module.writes.length,1);
	const started=performance.now();await assert.rejects(socket.send('queued',30));
	assert.ok(performance.now()-started<1000);assert.equal(await ping,true);assert.equal(socket.closed,true);assert.equal(module.closes(),1);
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
