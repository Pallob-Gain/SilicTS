// SilicTS exact source locations on real emitted LLVM. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { annotateLlvm, validateSourceMap } from '../tools/aot-debug.mjs';
import { findClang } from '../tools/aot.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'),suffix=process.platform==='win32'?'.exe':'';
const emitter=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',`uvm-aot${suffix}`);
const run=(command,args)=>{
	const result=spawnSync(command,args,{cwd:root,encoding:'utf8',windowsHide:true,timeout:120000,maxBuffer:16*1024*1024});
	assert.equal(result.error,undefined);assert.equal(result.status,0,result.stderr);
	assert.doesNotMatch(result.stderr,/invalid debug|ignoring invalid|warning:/i);return result.stdout;
};
test('CLI publication replaces the package and its matching source-map sidecar',()=>{
	mkdirSync(join(root,'out'),{recursive:true});const directory=mkdtempSync(join(root,'out','published-source-debug-'));
	const input=join(directory,'main.ts'),output=join(directory,'application.uvm');let previous;
	for(const value of [17,23]){
		writeFileSync(input,`console.log(${value});\n`);
		run(process.execPath,[join(root,'tools','silicts.mjs'),'build',input,'--target','desktop','-o',output]);
		const bytes=readFileSync(output),map=JSON.parse(readFileSync(`${output}.map.json`,'utf8'));
		validateSourceMap(map,bytes);assert.ok(map.files.some(file=>file.path===input));
		if(previous)assert.notEqual(map.packageSha256,previous);previous=map.packageSha256;
	}
});
let clang,missing;try{clang=findClang();}catch(error){missing=error.message;}
test('actual strict fast and native-kernel LLVM retains exact imported lines at O0 and O2',{
	skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false,timeout:180000,
},()=>{
	assert.ok(clang,missing);assert.ok(existsSync(emitter),'Build uvm-aot before running emitted source-map tests');
	mkdirSync(join(root,'out'),{recursive:true});const directory=mkdtempSync(join(root,'out','emitted-source-debug-'));
	const math=`export function scale(value:int):int {\n const added=value+2;\n const multiplied=added*3;\n return multiplied;\n}\nexport function count(limit:u32):u32{let total:u32=0;for(let i:u32=0;i<limit;i++){total+=1;}return total;}`;
	const source=`import {scale,count} from './math';console.log(scale(4),count(u32(3)));`;
	const artifact=compileSourceArtifact(source,{fileName:join(directory,'main.ts'),files:{'math.ts':math},target:'desktop'});
	validateSourceMap(artifact.sourceMap,artifact.binary);
	const binary=join(directory,'application.uvm'),raw=join(directory,'raw.ll'),annotated=join(directory,'application.ll');
	writeFileSync(binary,artifact.binary);run(emitter,[binary,'--emit-llvm',raw,'--target-triple','x86_64-unknown-linux-gnu']);
	const rawIr=readFileSync(raw,'utf8'),ir=annotateLlvm(rawIr,artifact.sourceMap);writeFileSync(annotated,ir);
	assert.match(rawIr,/%strict = call i32 @uvm_aot_fn_\d+_budgeted/);assert.match(rawIr,/silicts-pc \d+/);
	const scale=artifact.sourceMap.functions.find(fn=>fn.name==='scale');assert.ok(scale);
	const kernel=new RegExp(`^define internal i32 @uvm_aot_scalar_kernel_${scale.id}\\([^]*?^}`,'m').exec(ir)?.[0];assert.ok(kernel,'fixture exercises actual scalar kernels');
	const locations=new Map([...ir.matchAll(/^!(\d+) = !DILocation\(line: (\d+), column: (\d+)/gm)].map(match=>[match[1],Number(match[2])]));
	const operations=[...kernel.matchAll(/%primitive_\d+ = (add|mul) i32[^\n]+!dbg !(\d+)/g)];
	assert.deepEqual(operations.map(match=>[match[1],locations.get(match[2])]),[['add',2],['mul',3]]);
	// Exact int arguments need no speculative entry guard. Both wrapper
	// branches and any guard fallback are bookkeeping, never source PCs.
	for(const target of ['native','strict','fallback']) {
		const entries=[...ir.matchAll(new RegExp('%'+target+' = call[^\\n]+!dbg !(\\d+)','g'))];
		if(target!=='fallback'||ir.includes('guard_fallback:'))assert.ok(entries.length,target);
		for(const entry of entries)assert.equal(locations.get(entry[1]),0,target);
	}
	for(const match of ir.matchAll(/%fast = call[^\n]+!dbg !(\d+)/g))assert.equal(locations.get(match[1]),0,'entry wrapper is compiler bookkeeping');
	for(const opt of ['0','2']) {
		const object=join(directory,`application-O${opt}.o`),optimized=join(directory,`optimized-O${opt}.ll`);
		run(clang,['--target=x86_64-unknown-linux-gnu','-Wno-override-module','-x','ir',`-O${opt}`,'-c',annotated,'-o',object]);
		run(clang,['--target=x86_64-unknown-linux-gnu','-Wno-override-module','-x','ir',`-O${opt}`,'-S','-emit-llvm',annotated,'-o',optimized]);
		const optimizedIr=readFileSync(optimized,'utf8');assert.match(optimizedIr,/DIFile\(filename: "math.ts"/);
		assert.match(optimizedIr,/DILocation\(line: 2,/);assert.match(optimizedIr,/DILocation\(line: 3,/);
		const readobj=join(dirname(clang),`llvm-readobj${suffix}`);
		if(existsSync(readobj))assert.match(run(readobj,['--sections',object]),/\.debug_line/);
	}
});
