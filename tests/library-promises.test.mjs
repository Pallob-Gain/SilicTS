// SilicTS Promise reaction semantics compared with JavaScript. Project license not selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {compileSource} from '../compiler/index.mjs';
import { replyLines } from '../tools/protocol.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'),output=join(root,'out');
const runtime=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
let temporary,sequence=0;
before(()=>{mkdirSync(output,{recursive:true});temporary=mkdtempSync(join(output,'promise-library-'));});
after(()=>{if(temporary){assert.equal(dirname(resolve(temporary)),output);rmSync(temporary,{recursive:true,force:true});}});
async function compare(source){
	const full=source+`\nawait new Promise<void>(resolve=>setTimeout(resolve,20));console.log('done');`;
	const js=ts.transpileModule(full,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
	const oracle=spawnSync(process.execPath,['--input-type=module','-e',js],{encoding:'utf8',windowsHide:true,timeout:10000});
	assert.equal(oracle.status,0,oracle.stderr);
	const binary=compileSource(full,{fileName:join(temporary,'main.ts')});assert.equal(binary.toString('ascii',0,4),CURRENT_PACKAGE_MAGIC);
	const file=join(temporary,`${sequence++}.uvm`);writeFileSync(file,binary);
	const child=spawn(runtime,[file],{cwd:root,windowsHide:true,stdio:['pipe','pipe','pipe']});
	const logs=[];let pending='',stderr='',complete=false;
	await new Promise((resolve,reject)=>{
		const timeout=setTimeout(()=>{child.kill();reject(new Error(`Timed out: ${logs.join('\n')}\n${stderr}`));},15000);
		child.on('error',error=>{clearTimeout(timeout);reject(error);});child.stderr.on('data',chunk=>stderr+=chunk);
		replyLines(child.stdout).on('data',chunk=>{pending+=chunk;let end;while((end=pending.indexOf('\n'))>=0){const line=pending.slice(0,end).trim();pending=pending.slice(end+1);if(!line)continue;
			try{const reply=JSON.parse(line);assert.equal(reply.faulted,false,line);logs.push(...reply.logs);if(reply.logs.includes('done')){complete=true;child.stdin.end('quit\n');}}
			catch(error){clearTimeout(timeout);child.kill();reject(error);}
		}});
		child.once('close',code=>{clearTimeout(timeout);try{assert.equal(code,0,stderr);assert.ok(complete,stderr);resolve();}catch(error){reject(error);}});
	});
	assert.deepEqual(logs,oracle.stdout.trimEnd().split(/\r?\n/));
}
test('Promise combinators reject untyped rejection reasons and sparse inputs',()=>{
	const fileName=join(temporary,'invalid.ts');
	assert.throws(()=>compileSource("Promise.reject('no');",{fileName}),/string.*not assignable.*Error/);
	assert.throws(()=>compileSource('Promise.race([,Promise.resolve(9)]);',{fileName}),/Sparse array literals are forbidden/);
});
test('Promise reactions preserve asynchronous ordering, adopted results, thrown callbacks and pass-through handlers',()=>compare(`
const ready=Promise.resolve(2);
const chain=ready.then(value=>{console.log('then',value);return Promise.resolve(value+3);});
ready.then(value=>console.log('sibling',value));console.log('sync');
console.log('value',await chain);
const thrown=Promise.resolve(1).then(():number=>{throw new Error('callback');},()=>{console.log('wrong handler');return 0;});
console.log('caught',await thrown.catch(error=>error.message));
console.log('missing',await Promise.resolve(7).then(),await Promise.resolve().then(value=>value===undefined));
console.log('recover',await Promise.reject(new Error('no')).catch(reason=>reason.message+'!'));
`));
test('Promise finally waits for cleanup, preserves the original result and replaces it when cleanup rejects',()=>compare(`
const first=Promise.resolve(5).finally(()=>{console.log('cleanup');return Promise.resolve(99);});
Promise.resolve(0).then(()=>console.log('parallel'));
console.log('value',await first);
console.log('original',await Promise.reject(new Error('original')).finally(()=>Promise.resolve('ignored')).catch(error=>error.message));
console.log('replaced',await Promise.resolve(2).finally(()=>{throw new Error('replacement');}).catch(error=>error.message));
console.log('later',await Promise.resolve(3).finally(()=>Promise.reject(new Error('cleanup rejection'))).catch(error=>error.message));
`));
test('Promise combinators register all inputs and preserve array order, rejection reasons and empty cases',()=>compare(`
async function values(){
const slow=new Promise<number>(resolve=>setTimeout(()=>resolve(9),2));
console.log('all',(await Promise.all([slow,Promise.resolve(2),3])).join(','));
console.log('race',await Promise.race<Promise<number>[]>([Promise.resolve(4),Promise.resolve(5)]));
console.log('reject',await Promise.all([Promise.resolve(1),Promise.reject(new Error('failure'))]).catch(error=>error.message));
}
async function outcomes(){
const results=await Promise.allSettled([Promise.resolve(1),Promise.reject(new Error('bad'))]);
console.log(results[0].status,results[1].status);
if(results[0].status==='fulfilled')console.log('fulfilled',results[0].value);
if(results[1].status==='rejected')console.log('rejected',results[1].reason.message);
}
async function first(){
console.log('any',await Promise.any<Promise<number>[]>([Promise.reject<number>(new Error('first')),Promise.resolve(8)]));
try{await Promise.any([Promise.reject(new Error('left')),Promise.reject(new Error('right'))]);}catch(error){if(error instanceof AggregateError)console.log(error.name,error.errors.map(item=>item.message).join(','));}
}
async function empty(){
console.log('empty',(await Promise.all([])).length,(await Promise.allSettled([])).length);
try{await Promise.any([]);}catch(error){if(error instanceof AggregateError)console.log('empty any',error.errors.length);}
Promise.race([]).then(()=>console.log('unexpected empty race'));
}
await values();await outcomes();await first();await empty();
`));
test('Promise reactions preserve undefined receivers, self-resolution errors and immediate combinator rejection handling',()=>compare(`
async function callbacks(){
function receiver(this:undefined,value:number){return this===undefined&&value===1;}
console.log('receiver',await Promise.resolve(1).then(value=>receiver.call(undefined,value)));
console.log('second error',await Promise.reject(new Error('first')).catch(():number=>{throw new Error('second');}).catch(error=>error.message));
let cycle:Promise<number>;cycle=Promise.resolve(1).then(()=>cycle);
console.log('cycle',await cycle.catch(error=>error.name));
}
async function immediate(){
const later=new Promise<number>((resolve,reject)=>setTimeout(()=>reject(new Error('later')),2));
console.log('early',await Promise.all([Promise.reject(new Error('early')),later]).catch(reason=>reason.message));
console.log('undefined',await Promise.race<readonly (Promise<number>|undefined)[]>([undefined,Promise.resolve(9)]));
}
await callbacks();await immediate();
`));
