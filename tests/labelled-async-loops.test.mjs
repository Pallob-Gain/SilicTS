// SilicTS labelled loop and async-from-sync interpreter conformance. Project license not selected.
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {compileSource} from '../compiler/index.mjs';
import {compileApp} from './bootstrap.mjs';
import {cases,marker} from './labelled-async-loops-fixtures.mjs';
import { decodeOutput, replyLines } from '../tools/protocol.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'),output=join(root,'out');
const runtime=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
let temporary,sequence=0;
before(()=>{mkdirSync(output,{recursive:true});temporary=mkdtempSync(join(output,'labelled-async-loops-'));});
after(()=>{if(temporary){assert.equal(dirname(resolve(temporary)),output);rmSync(temporary,{recursive:true,force:true});}});
for(const fixture of cases)test(fixture.name,async()=>{
	const source=fixture.source+`
console.log('${marker}');`;
	const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
	const oracle=spawnSync(process.execPath,['--input-type=module','-e',js],{encoding: 'utf8',windowsHide:true,timeout:10000});
	assert.equal(oracle.status,0,oracle.stderr);
	const binary=compileSource(source,{fileName:join(temporary,'main.ts')});assert.equal(binary.readUInt16LE(4),CURRENT_PACKAGE_VERSION);
	const file=join(temporary,`${sequence++}.uvm`);writeFileSync(file,binary);
	const child=spawn(runtime,[file],{cwd:root,windowsHide:true,stdio:['pipe','pipe','pipe']});
	const logs=[];let pending='',stderr='',runs=0;
	await new Promise((resolve,reject)=>{
		const timeout=setTimeout(()=>{child.kill();reject(new Error(`Execution timed out: ${logs.join('\n')}\n${stderr}`));},15000);
		child.once('error',error=>{clearTimeout(timeout);reject(error);});child.stderr.on('data',chunk=>stderr+=chunk);
		replyLines(child.stdout).on('data',chunk=>{pending+=chunk;let end;while((end=pending.indexOf('\n'))>=0){const line=pending.slice(0,end).trim();pending=pending.slice(end+1);if(!line)continue;
			try{const reply=JSON.parse(line);assert.equal(reply.faulted,false,line);logs.push(...reply.logs);if(reply.logs.includes(marker)){if(++runs===1)child.stdin.write('reset\n');else if(runs===2)child.stdin.write('dispose\nreset\n');else child.stdin.end('quit\n');}}
			catch(error){clearTimeout(timeout);child.kill();reject(error);}
		}});
		child.once('close',code=>{clearTimeout(timeout);try{assert.equal(code,0,stderr);assert.equal(runs,3,stderr);resolve();}catch(error){reject(error);}});
	});
	const expected=oracle.stdout.trimEnd().split(/\r?\n/);assert.deepEqual(logs,[...expected,...expected,...expected]);
});
test('invalid labels, sync for-await and missing iterable protocols fail explicitly',()=>{
	for(const [source,message] of [
		[`a:{continue a;}`,/continue.*iteration|iteration.*continue/i],
		[`a:{a:while(true)break a;}`,/Duplicate label/],
		[`while(true){break missing;}`,/Unknown enclosing label|enclosing statement|cross function boundary/],
		[`outer:while(true){function exit(){break outer;}exit();}`,/Unknown enclosing label|enclosing statement|cross function boundary/],
		[`label:{break;}`,/break requires an enclosing loop|enclosing iteration|enclosing.*switch/],
		[`function sync(){for await(const value of [1])console.log(value);}sync();`,/requires an async function|only allowed within async/],
		[`for await(const value of Promise.resolve([1]))console.log(value);`,/requires an array|asyncIterator/],
		[`const iterator={next(){return {done:true,value:1};}};for await(const value of iterator)console.log(value);`,/custom iterator protocols|requires an array|asyncIterator/],
	])assert.throws(()=>compileSource(source,{fileName:join(temporary,'invalid.ts')}),message,source);
});

test('disposal cancels a pending for-await value without resuming stale finalizers',async()=>{
	const file=join(temporary,'cancel.uvm');
	writeFileSync(file,compileSource(`async function work(){try{for await(const value of [new Promise<number>(resolve=>setTimeout(()=>resolve(7),300))])console.log('resumed',value);}finally{console.log('cleanup');}console.log('${marker}');}work();console.log('pending');`,{fileName:join(temporary,'cancel.ts')}));
	const child=spawn(runtime,[file],{cwd:root,windowsHide:true,stdio:['pipe','pipe','pipe']});
	let pending='',stderr='',starts=0,complete=false;const logs=[];
	await new Promise((resolve,reject)=>{
		const timeout=setTimeout(()=>{child.kill();reject(new Error('Pending iteration did not terminate: '+stderr));},10000);
		child.once('error',error=>{clearTimeout(timeout);reject(error);});child.stderr.on('data',chunk=>stderr+=chunk);
		replyLines(child.stdout).on('data',chunk=>{pending+=chunk;let end;while((end=pending.indexOf('\n'))>=0){const line=pending.slice(0,end).trim();pending=pending.slice(end+1);if(!line)continue;
			try{const snapshot=JSON.parse(line);assert.equal(snapshot.faulted,false,line);logs.push(...snapshot.logs);
				if(snapshot.logs.includes('pending')&&++starts===1)child.stdin.write('dispose\nreset\n');
				if(snapshot.logs.includes(marker)){complete=true;child.stdin.end('quit\n');}
			}catch(error){clearTimeout(timeout);child.kill();reject(error);}
		}});
		child.once('close',code=>{clearTimeout(timeout);try{assert.equal(code,0,stderr);assert.ok(complete);assert.equal(starts,2);resolve();}catch(error){reject(error);}});
	});
	assert.deepEqual(logs,['pending','pending','resumed 7','cleanup',marker]);
});

test('TSX handlers retain scalar loops and labelled exits',()=>{
	const source=`import {View,Text,Button,state} from '@uvm/ui';
export function App(){const count=state(0);return <View><Text>{count.value}</Text><Button onClick={()=>{
	let total=0;
	outer:for(let i=0;i<3;i++){for(let j=0;j<3;j++){if(j===1)continue outer;total+=10;}}
	let n=0;while(n<3){n++;if(n===2)continue;total+=n;}
	do{total++;break;}while(true);
	stop:{total+=5;break stop;total+=100;}
	count.value=total;
}}>Run</Button></View>;}`;
	const file=join(temporary,'tsx-loops.uvm'),binary=compileApp(source,{fileName:join(temporary,'main.ts')});
	assert.equal(binary.readUInt16LE(4),CURRENT_PACKAGE_VERSION);writeFileSync(file,binary);
	const result=spawnSync(runtime,[file],{cwd:root,windowsHide:true,input:'click 2\nquit\n',encoding:'latin1',timeout:10000});
	assert.equal(result.status,0,result.stderr);
	const replies=decodeOutput(result.stdout);
	assert.ok(replies.every(reply=>!reply.faulted),result.stdout);
	assert.deepEqual(replies.at(-1).states,[{id:0,name:'count',value:40}]);
});
