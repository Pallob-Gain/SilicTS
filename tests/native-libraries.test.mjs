// uVM automatic native-library binding tests. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { bindLibrary, nativeRegistryForProject, prepareNativeBuild, versionMatches } from '../tools/libraries.mjs';
import { declarations, nativeType } from '../tools/bindgen.mjs';
import ts from 'typescript';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
let clang,missing;try{clang=findClang();}catch(error){missing=error.message;}

test('Arduino dependency constraints are parsed without executing registry text',()=>{
	assert.ok(versionMatches('2.5.43','>=2.0.0 && (<3.0.0 || =4.0.0)'));
	assert.ok(!versionMatches('3.1.0','>=2.0.0 && <3.0.0'));
	assert.ok(versionMatches('1.2.3','!=1.2.4'));
	assert.throws(()=>versionMatches('1.0.0','process.exit()'),/Unsupported/);
	assert.throws(()=>versionMatches('1.0.0','>=1.0.0 trailing'),/Unsupported/);
});

test('native signatures require explicit pointer ownership and bounded integer conversions',()=>{
	assert.equal(nativeType('uint8_t').max,255);
	assert.equal(nativeType('const char *').type,'string');
	assert.throws(()=>nativeType('const char *','const char *',true),/ownership/);
	assert.throws(()=>nativeType('void *'),/unsupported/);
	assert.throws(()=>nativeType('uint64_t'),/unsupported/);
});

test('native buffer declarations accept managed input views and retain immutable result types',()=>{
	const output=path.join(root,'out');fs.mkdirSync(output,{recursive:true});
	const directory=fs.mkdtempSync(path.join(output,'buffer-native-types-'));
	try{
		fs.writeFileSync(path.join(directory,'binding.d.ts'),declarations({exports:[{name:'echo',parameters:[{name:'bytes',type:'buffer'}],result:{type:'buffer'}}]}));
		const file=path.join(directory,'main.ts');
		const source=`import {echo} from './binding';
const storage=new ArrayBuffer(8);
echo(storage);echo(new Uint8Array(storage,2,3));echo(new DataView(storage));echo(Buffer.alloc(4));
const result=echo(new Uint16Array(2));echo(result);`;
		fs.writeFileSync(file,source);
		const config=ts.readConfigFile(path.join(root,'tsconfig.json'),ts.sys.readFile);
		const options=ts.parseJsonConfigFileContent(config.config,ts.sys,root).options;
		const diagnose=()=>ts.getPreEmitDiagnostics(ts.createProgram([file,path.join(root,'sdk/buffer.d.ts')],options));
		assert.deepEqual(diagnose().map(d=>ts.flattenDiagnosticMessageText(d.messageText,'\n')),[]);
		fs.writeFileSync(file,source+'\nresult[0]=1;');
		assert.ok(diagnose().some(d=>/only permits reading|read.only/.test(ts.flattenDiagnosticMessageText(d.messageText,'\n'))));
	}finally{
		assert.equal(path.dirname(directory),output);fs.rmSync(directory,{recursive:true,force:true});
	}
});

test('Clang bindings execute real C++ code through compiled UVM9 native imports',{
	skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false,timeout:180000,
},async t=>{
	assert.ok(clang,missing);fs.mkdirSync(path.join(root,'out'),{recursive:true});
	const directory=fs.mkdtempSync(path.join(root,'out','native-test-'));
	try{
		fs.writeFileSync(path.join(directory,'sample.h'),`// uVM native test fixture. No license selected.
#pragma once
#include <stdint.h>
class State {
 int32_t count = 0;
public:
 int32_t increment(int32_t amount);
 int32_t length(const char* text);
 bool positive(double value);
 uint8_t byte(uint8_t value);
 void dispose();
 const char* borrowed();
 int overloaded(int value);
 double overloaded(double value);
};
`);
		fs.writeFileSync(path.join(directory,'sample.cpp'),`// uVM native test fixture. No license selected.
#include "sample.h"
#include <cstring>
int32_t State::increment(int32_t amount) { count += amount; return count; }
int32_t State::length(const char* text) { return static_cast<int32_t>(std::strlen(text)); }
bool State::positive(double value) { return value > 0; }
uint8_t State::byte(uint8_t value) { return value; }
void State::dispose() { count = 0; }
`);
		const manifest=await bindLibrary(directory,{header:'sample.h',sources:['sample.cpp'],name:'sample',className:'State',clang});
		assert.deepEqual(manifest.exports.map(symbol=>symbol.name),['increment','length','positive','byte','dispose']);
		assert.ok(manifest.rejected.some(item=>item.name==='borrowed'&&item.reason.includes('ownership')));
		assert.ok(manifest.rejected.some(item=>item.name==='overloaded'&&item.reason.includes('overload')));
		const metadata=await nativeRegistryForProject(directory,{directory:path.join(directory,'metadata')});
		assert.equal(metadata.bindings.length,5);
		const empty=await prepareNativeBuild(directory,{target:'esp32s3',directory:path.join(directory,'unused'),usedImports:[]});
		assert.deepEqual(empty.sources,[]);
		await assert.rejects(prepareNativeBuild(directory,{target:'esp32s3',directory:path.join(directory,'unsupported'),usedImports:[manifest.exports[0].id]}),/no esp32s3 native implementation/);
		const source=`import {increment,length,positive,byte,dispose} from '@uvm-libs/sample';
console.log('calls',increment(1),increment(2),length('native'),positive(-1),byte(255));
dispose(); console.log('explicit dispose',increment(4));`;
		const input=path.join(directory,'sample.uvm');fs.writeFileSync(input,compileSource(source,{fileName:path.join(directory,'main.ts'),target:'desktop'}));
		const app=await buildAot({input,output:path.join(directory,process.platform==='win32'?'sample.exe':'sample.native'),clang,projectRoot:directory},{quiet:true});
		const result=spawnSync(app.output,[],{input:'reset\ndispose\nreset\nquit\n',encoding:'utf8',windowsHide:true,timeout:10000});
		assert.equal(result.status,0,result.stderr);
		const snapshots=result.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line));
		assert.deepEqual(snapshots[0].logs,['calls 1 3 6 false 255','explicit dispose 4']);
		assert.deepEqual(snapshots[1].logs,snapshots[0].logs);
		assert.equal(snapshots[2].disposed,true);
		assert.deepEqual(snapshots[3].logs,snapshots[0].logs);
		assert.equal(snapshots[3].faulted,false);
		const unavailable=spawnSync(app.runtime,[input,'--inspect'],{encoding:'utf8',windowsHide:true,timeout:10000});
		assert.notEqual(unavailable.status,0);
		assert.match(unavailable.stderr,/unsupported native import/);
		const badInput=path.join(directory,'range.uvm');fs.writeFileSync(badInput,compileSource(`import {byte} from '@uvm-libs/sample'; try { console.log(byte(256)); } catch(error) { console.log('caught'); } finally {console.log('finally');}`,{fileName:path.join(directory,'range.ts'),target:'desktop'}));
		const bad=await buildAot({input:badInput,output:path.join(directory,process.platform==='win32'?'range.exe':'range.native'),clang,projectRoot:directory},{quiet:true,build:false});
		const failed=spawnSync(bad.output,[],{input:'quit\n',encoding:'utf8',windowsHide:true,timeout:10000});
		const panic=JSON.parse(failed.stdout.trim());assert.equal(panic.faulted,true);assert.match(panic.failure.message,/integer argument is out of range/);assert.ok(!panic.logs.includes('caught'));assert.ok(!panic.logs.includes('finally'));
	}finally{
		assert.equal(path.dirname(directory),path.join(root,'out'));
		fs.rmSync(directory,{recursive:true,force:true});
	}
});
