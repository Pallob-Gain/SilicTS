// SilicTS collection and control-flow interpreter conformance. Project license not selected.
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {compileSource} from '../compiler/index.mjs';
import {collectionCases} from './collection-fixtures.mjs';
import {CURRENT_PACKAGE_MAGIC,CURRENT_PACKAGE_VERSION,OP} from '../compiler/opcodes.mjs';
import {instructionOffset,patchInstruction} from './package-sections.mjs';
import { decodeOutput, replyLines } from '../tools/protocol.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'),output=join(root,'out');
const runtime=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
let temporary,sequence=0;
before(()=>{mkdirSync(output,{recursive:true});temporary=mkdtempSync(join(output,'collections-test-'));});
after(()=>{if(temporary){assert.equal(dirname(resolve(temporary)),output);rmSync(temporary,{recursive:true,force:true});}});
for(const fixture of collectionCases)test(fixture.name,async()=>{
	const source=fixture.source+`\nconsole.log('collection fixture done');`;
	const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
	const oracle=spawnSync(process.execPath,['--input-type=module','-e',js],{encoding: 'utf8',windowsHide:true,timeout:10000});
	assert.equal(oracle.status,0,oracle.stderr);
	const binary=compileSource(source,{fileName:join(temporary,'main.ts')});assert.equal(binary.readUInt16LE(4),CURRENT_PACKAGE_VERSION);
	const file=join(temporary,`${sequence++}.uvm`);writeFileSync(file,binary);
	const child=spawn(runtime,[file],{cwd:root,windowsHide:true,stdio:['pipe','pipe','pipe']});
	const logs=[];let pending='',stderr='',complete=false;
	await new Promise((resolve,reject)=>{
		const timeout=setTimeout(()=>{child.kill();reject(new Error(`Execution timed out: ${logs.join('\n')}\n${stderr}`));},15000);
		child.on('error',error=>{clearTimeout(timeout);reject(error);});child.stderr.on('data',chunk=>stderr+=chunk);
		replyLines(child.stdout).on('data',chunk=>{pending+=chunk;let end;while((end=pending.indexOf('\n'))>=0){const line=pending.slice(0,end).trim();pending=pending.slice(end+1);if(!line)continue;
			try{const reply=JSON.parse(line);assert.equal(reply.faulted,false,line);logs.push(...reply.logs);if(reply.logs.includes('collection fixture done')){complete=true;child.stdin.end('quit\n');}}
			catch(error){clearTimeout(timeout);child.kill();reject(error);}
		}});
		child.once('close',code=>{clearTimeout(timeout);try{assert.equal(code,0,stderr);assert.ok(complete,stderr);resolve();}catch(error){reject(error);}});
	});
	assert.deepEqual(logs,oracle.stdout.trimEnd().split(/\r?\n/));
});
test('unsupported iterator protocols and untrusted collection methods fail explicitly',()=>{
	for(const [source,reason] of [
		[`const values=new Map<string,i32>();const get=values.get;get('key');`,/method cannot be extracted/],
		[`const iterator=[1,2].values();iterator.return?.();`,/Built-in iterators support next/],
	])assert.throws(()=>compileSource(source,{fileName:join(temporary,'main.ts')}),reason,source);
});

test('iterable covariance is limited to compatible readonly results and safe iteration protocols',()=>{
	for(const [source,reason] of [
		[`const m=new Map<string,string>();new Map<string,i32>(m);`,/not assignable/],
		[`const m=new Map<string,u8>();new Map<string,i32>(m);`,/Argument:.*not assignable|native numeric kinds/],
		[`new Set<i32>(new Set<string>());`,/not assignable/],
		[`const m={ [Symbol.iterator](){return {next():IteratorResult<[string,i32]>{return {done:false,value:['key',1]};},
			return(x:i32){return {done:true};}};}};new Map<string,i32>(m);`,/Argument:.*not assignable|iterator return/],
		[`const pair={get 0(){return 'k';},get 1(){return 3;}};new Map<string,i32>([pair]);`,/not assignable/],
		[`const a:IteratorYieldResult<readonly [string,i32]>={value:['k',2]};
			const b:IteratorYieldResult<[string,i32]>=a;`,/readonly.*mutable/],
		[`interface Box<T>{value:T}const mutable:Box<[string,i32]>={value:['k',1]};
			const wide:Box<readonly [string,i32]>=mutable;`,/mutable|invariant/],
	])assert.throws(()=>compileSource(source,{fileName:join(temporary,'main.ts')}),reason,source);
});

test('strict source rejects sparse arrays, prototype mutation, method replacement and void reads',()=>{
	for(const [source,reason] of [
		[`const values=[1,,3];`,/Sparse array/],
		[`const values=[1,2];values.length=5;`,/length may only shrink/],
		[`const values=[1];function* replacement():Generator<i32>{yield 4;}values[Symbol.iterator]=replacement;`,/Cannot replace/],
		[`const object=Object.create({x:1});`,/not assignable.*null/],
		[`Object.setPrototypeOf({},{x:1});`,/setPrototypeOf.*does not exist/],
		[`const object={b:1};delete object.b;`,/must be optional/],
		[`const map=new Map<string,i32>();console.log(map.clear()===undefined);`,/void result/],
	])assert.throws(()=>compileSource(source,{fileName:join(temporary,'main.ts')}),reason,source);
});

test('unused collection helpers preserve older package selection and collection effects remain transitive',()=>{
	const fileName=join(temporary,'main.ts'),source=`console.log(1);`;
	const original=compileSource(source,{fileName});
	const unused=compileSource(`${source}function unused(){const values=new Map([['key',1]]);for(const value of values.values())console.log(value);}`,{fileName});
	assert.deepEqual(unused,original);
	assert.deepEqual(compileSource(`${source}function unused(){return helper;}function helper(){}`,{fileName}),original);
	for(const effect of [`const values=new Set([value]);return values.size;`,`for(const item of [value])return item;return 0;`]) {
		const screen=`import {View,Text,render,state} from '@silicts/ui';import {createDisplay} from '@silicts/display';
			const count=state(1);const display=createDisplay({driver:'virtual',width:320,height:240});
			function effect(value:i32):i32{${effect}}function middle(value:i32):i32{return effect(value);}
			function Screen(){return <View><Text>{middle(count.value)}</Text></View>;}render(Screen,{display});`;
		assert.throws(()=>compileSource(screen,{fileName:join(temporary,'main.tsx')}),/Reactive bindings.*(effect|helper|object|mutable|collection)/i);
	}
});

test('Map and Set validate callbacks even when empty and retain fatal operand policy',()=>{
	for(const constructor of ['new Map<i32,i32>()','new Map([[1,2]])','new Set<i32>()','new Set([1])']) {
		const fileName=join(temporary,'main.ts');
		assert.throws(()=>compileSource(`${constructor}.forEach(123);`,{fileName}),/not assignable|callback/);
		// Feed an invalid operand through a checked package to exercise runtime validation
		// independently of the source checker. Keep the closure definition
		// and its capture metadata but point REQUIRE_CALLABLE to the scalar.
		const source=`let invalid=123;try{${constructor}.forEach(()=>{});console.log('unexpected',invalid);}catch(error){console.log('unexpected catch');}finally{console.log('unexpected finally');}`;
		const binary=compileSource(source,{fileName}),start=instructionOffset(binary,0),length=binary.readUInt32LE(start-4);
		assert.equal(binary[start],OP.CONST);
		const checks=Array.from({length},(_,pc)=>pc).filter(pc=>binary[start+8*pc]===OP.VALUE_OP&&binary.readUInt16LE(start+8*pc+2)===179);
		assert.equal(checks.length,1);
		const pc=checks[0],invalid=patchInstruction(binary,0,pc,[OP.VALUE_OP,binary[start+8*pc+1],179,0x10000|binary[start+1]]);
		const file=join(temporary,`invalid-${sequence++}.uvm`);writeFileSync(file,invalid);
		const result=spawnSync(runtime,[file],{cwd:root,windowsHide:true,input:'quit\n',encoding:'latin1',timeout:10000});
		assert.equal(result.status,1,result.stderr||result.stdout);
		const snapshot=decodeOutput(result.stdout)[0];assert.ok(snapshot,result.stderr||result.stdout);assert.equal(snapshot.faulted,true);
		assert.deepEqual(snapshot.logs,[]);assert.match(snapshot.failure.message,/callable|callback|function/i);
	}
});

test('collection instructions cannot be loaded by changing only the package version header',()=>{
	const binary=compileSource(`const values=new Map([['key',1]]);console.log(values.get('key'));`,{fileName:join(temporary,'main.ts')});
	assert.equal(binary.toString('ascii',0,4),CURRENT_PACKAGE_MAGIC);
	binary.write('UVMD',0,'ascii');binary.writeUInt16LE(13,4);binary.writeUInt16LE(13,6);
	const file=join(temporary,'downgraded.uvm');writeFileSync(file,binary);
	const result=spawnSync(runtime,[file],{cwd:root,windowsHide:true,input:'quit\n',encoding:'latin1',timeout:10000});
	assert.equal(result.status,1,result.stderr||result.stdout);assert.match(result.stderr,/invalid package magic/i);
	// Even with the current magic, the obsolete version and ABI must be rejected.
	binary.write(CURRENT_PACKAGE_MAGIC,0,'ascii');
	writeFileSync(file,binary);
	const checked=spawnSync(runtime,[file],{cwd:root,windowsHide:true,input:'quit\n',encoding:'latin1',timeout:10000});
	assert.equal(checked.status,1,checked.stderr||checked.stdout);assert.match(checked.stderr,/unsupported package version or native ABI/i);
});

test('imported aliases and namespace reads share one named function identity',()=>{
	const source=`import original,{key as alias,aliasKey} from './key';import * as namespace from './key';
		function getter(){return namespace.key;}class Holder{get(){return namespace.key;}}
		const map=new Map<()=>i32,i32>([[original,1]]);console.log(original===alias,alias===aliasKey,map.has(namespace.key),map.has(getter()),map.has(new Holder().get()));`;
	const module=`let value=4;export default function key():i32;export default function key(){return value;}export {key,key as aliasKey};`;
	const fileName=join(temporary,'main.ts'),binary=compileSource(source,{fileName,files:{'key.ts':module}}),file=join(temporary,'aliases.uvm');writeFileSync(file,binary);
	writeFileSync(join(temporary,'key.mjs'),ts.transpileModule(module,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText);
	writeFileSync(join(temporary,'aliases.mjs'),ts.transpileModule(source.replaceAll("'./key'","'./key.mjs'"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText);
	const oracle=spawnSync(process.execPath,[join(temporary,'aliases.mjs')],{encoding: 'utf8',windowsHide:true,timeout:10000});assert.equal(oracle.status,0,oracle.stderr);
	const result=spawnSync(runtime,[file],{cwd:root,windowsHide:true,input:'quit\n',encoding:'latin1',timeout:10000});assert.equal(result.status,0,result.stderr||result.stdout);
	assert.deepEqual(decodeOutput(result.stdout)[0].logs,oracle.stdout.trimEnd().split(/\r?\n/));
});

test('collection brand checks remain pure inside reactive helper expressions',()=>{
	const source=`import {View,Text,render,state} from '@silicts/ui';import {createDisplay} from '@silicts/display';
		const count=state(1);const display=createDisplay({driver:'virtual',width:320,height:240});
		function label(value:i32|Map<string,i32>|Set<i32>):string{return value instanceof Map?'map':value instanceof Set?'set':'scalar';}
		function Screen(){return <View><Text>{label(count.value)}</Text></View>;}render(Screen,{display});`;
	const file=join(temporary,'pure-brands.uvm');writeFileSync(file,compileSource(source,{fileName:join(temporary,'main.tsx')}));
	const result=spawnSync(runtime,[file],{cwd:root,windowsHide:true,input:'quit\n',encoding:'latin1',timeout:10000});assert.equal(result.status,0,result.stderr||result.stdout);
	const snapshot=decodeOutput(result.stdout)[0];assert.equal(snapshot.faulted,false);assert.equal(snapshot.widgets[1].text,'scalar');
});
