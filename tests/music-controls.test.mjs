// SilicTS Music control wake-up semantics. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import ts from 'typescript';
import {compileSource} from '../compiler/index.mjs';
const root=resolve(import.meta.dirname,'..');
async function controls(){
	const source=await readFile(join(root,'examples/music/src/control-wake.ts'),'utf8');
	const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
	const exports={},timers=new Map();let next=1;
	new Function('exports','setTimeout','clearTimeout',js)(exports,(callback,ms)=>{const id=next++;timers.set(id,{callback,ms});return id;},id=>timers.delete(id));
	return {notifyControls:()=>exports.controlWake.notify(),waitForControls:ms=>exports.controlWake.wait(ms),timers};
}
test('Music control notifications coalesce and wake asynchronously without leaving a timer',async()=>{
	const c=await controls();let resumed=false;
	const waiting=c.waitForControls(150).then(()=>{resumed=true;});
	assert.equal(c.timers.size,1);assert.equal([...c.timers.values()][0].ms,150);
	c.notifyControls();assert.equal(resumed,false);assert.equal(c.timers.size,0);
	await waiting;assert.equal(resumed,true);
	c.notifyControls();c.notifyControls();await c.waitForControls(150);assert.equal(c.timers.size,0);
	const idle=c.waitForControls(150);assert.equal(c.timers.size,1);
	[...c.timers.values()][0].callback();await idle;assert.equal(c.timers.size,0);
});
test('a stale control timeout cannot resolve a newer wait or consume a queued notification',async()=>{
	const c=await controls(),first=c.waitForControls(150),stale=[...c.timers.values()][0].callback;
	c.notifyControls();await first;
	const second=c.waitForControls(150);assert.throws(()=>c.waitForControls(150),/already pending/);
	stale();assert.equal(c.timers.size,1);
	c.notifyControls();await second;assert.equal(c.timers.size,0);
});
test('compiled Music control wake preserves Promise ordering and retires cancelled timers',{timeout:60000},async()=>{
	await mkdir(join(root,'out'),{recursive:true});const directory=await mkdtemp(join(root,'out','music-controls-'));
	const source=`import {controlWake} from '../../examples/music/src/control-wake';
const notifyControls=()=>controlWake.notify();const waitForControls=(ms:int)=>controlWake.wait(ms);
let resumed=false;
function hasResumed():boolean { return resumed; }
const wait=waitForControls(1000).then(()=>{resumed=true;console.log('resumed');});
notifyControls();console.log('deferred',hasResumed());await wait;
if(!hasResumed())throw new Error('control continuation did not run');
notifyControls();notifyControls();await waitForControls(1000);console.log('coalesced');
await waitForControls(1);console.log('timeout');
const next=waitForControls(1000);notifyControls();await next;console.log('done');`;
	const input=join(directory,'app.uvm');await writeFile(input,compileSource(source,{fileName:join(directory,'main.ts'),target:'desktop'}));
	const runtime=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
	const {startHost}=await import('./network-fixtures.mjs');const host=startHost(runtime,[input],root);
	try{await host.waitLog(log=>log==='done');assert.deepEqual(host.logs,['deferred false','resumed','coalesced','timeout','done']);}finally{await host.stop();}
});
