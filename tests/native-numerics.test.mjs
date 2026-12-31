// SilicTS native-library ABI2 conformance. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {compileSource} from '../compiler/index.mjs';
import {bindLibrary,prepareNativeBuild} from '../tools/libraries.mjs';
import {buildAot,findClang} from '../tools/aot.mjs';
import {declarations,nativeType} from '../tools/bindgen.mjs';
import {root} from './thread-fixtures.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

test('exact native signatures retain integer widths and float precision',()=>{
	for(const [c,type] of [['uint64_t','u64'],['int64_t','i64'],['float','f32'],['double','f64'],['uint8_t','u8'],['int16_t','i16']])assert.equal(nativeType(c,c,true,{abiVersion:2}).type,type);
	for (const wordBits of [32,64]) {
		for (const [c,sign] of [['size_t','u'],['std::size_t','u'],['std::uintptr_t','u'],['intptr_t','i'],['std::ptrdiff_t','i']]) {
			const type = nativeType(c,'unsigned long long',true,{abiVersion:2,wordBits});
			assert.equal(type.type,sign+wordBits);
			assert.equal(type.cType,c);
		}
	}
	assert.throws(()=>nativeType('size_t','unsigned long',true,{abiVersion:2,wordBits:16}),/pointer width/);
	assert.equal(nativeType('long','long',true,{abiVersion:2,longBits:32}).type,'i32');
	assert.equal(nativeType('long','long',true,{abiVersion:2,longBits:64}).type,'i64');
	assert.equal(nativeType('float').type,'number','legacy signature discovery stays available');
	assert.throws(()=>nativeType('long double','long double',true,{abiVersion:2}),/unsupported/);
});

test('machine library declarations distinguish transport widths from C source aliases', () => {
	const parameters = [['length','u32','size_t'], ['offset','i32','std::ptrdiff_t'], ['port','i32','int'],
		['sample','f32','float']].map(([name,type,cType]) => ({name,type,cType}));
	const manifest = {exports:[{name:'measure',parameters,result:{type:'f64',cType:'double'}}]};
	assert.match(declarations(manifest,{numerics:'machine'}), /measure\(length: usize, offset: isize, port: int, sample: f32\): f64/);
	assert.match(declarations(manifest),/length: u32, offset: i32/);
	const legacy = {exports:[{name:'echo',parameters:[{name:'x',type:'number'}],result:{type:'number'}}]};
	assert.match(declarations(legacy,{numerics:'machine'}),/echo\(x: f64\): f64/);
	assert.match(declarations(legacy),/echo\(x: number\): number/);
});

test('compiled C++ ABI2 preserves exact values, f32 bits, reset and checked arguments',{timeout:240000},async()=>{
	const clang=findClang();
	const directory=fs.mkdtempSync(path.join(root,'out','native-numerics-'));
	for(const file of ['library.h','library.cpp','main.ts'])fs.copyFileSync(path.join(root,'examples/native-numbers',file === 'main.ts' ? 'src/main.ts' : file),path.join(directory,file));
	const manifest=await bindLibrary(directory,{header:'library.h',sources:['library.cpp'],name:'native-numbers',clang});
	assert.equal(manifest.abiVersion,2);
	assert.equal(manifest.exports.find(x=>x.name==='add64').result.type,'u64');
	const wrapper=fs.readFileSync(path.join(manifest.directory,'wrapper.cpp'),'utf8');
	assert.match(wrapper,/uvm_native_call_v2/);
	assert.doesNotMatch(wrapper,/static_cast<double>/);
	const entry=path.join(directory,'main.ts');
	const input=path.join(directory,'main.uvm');
	fs.writeFileSync(input,compileSource(fs.readFileSync(entry,'utf8'),{fileName:entry,target:'desktop'}));
	const emitIr=path.join(directory,'native.ll');
	const built=await buildAot({input,emitIr,output:path.join(directory,process.platform==='win32'?'native.exe':'native'),clang,projectRoot:directory},{quiet:true,build:process.env.UVM_TEST_AOT_NO_BUILD!=='1'});
	const ir=fs.readFileSync(emitIr,'utf8');
	assert.match(ir,/call i32 @uvm_aot_abi2_\d+\(/);
	assert.doesNotMatch(ir,/call i32 @uvm_aot_native_call\(/);
	const result=spawnSync(built.output,[],{encoding:'latin1',windowsHide:true,input:'reset\nquit\n',timeout:15000});
	assert.equal(result.status,0,result.stderr);
	const snapshots=decodeOutput(result.stdout);
	const expected=['exact native sum 9007199254740995','native wrap 0','native signed -9223372036854775808','native f32 16777216','native negative zero bits 2147483648','native narrow 255 -32768','done'];
	for(const snapshot of snapshots){assert.equal(snapshot.faulted,false,JSON.stringify(snapshot));assert.deepEqual(snapshot.logs,expected);}
	assert.throws(()=>compileSource(`import {echo8} from '@silicts-libs/native-numbers'; echo8(256);`,{fileName:path.join(directory,'bad.ts'),target:'desktop',warningsAsErrors:true}),/256 does not fit 'u8' and becomes 0/);
	const firmware=await bindLibrary(directory,{header:'library.h',sources:['library.cpp'],name:'native-numbers',clang,targets:['esp32s3']});
	const prepared=await prepareNativeBuild(directory,{target:'esp32s3',directory:path.join(directory,'firmware'),usedImports:firmware.exports.map(x=>x.id)});
	assert.equal(prepared.sources.length,2);
});
