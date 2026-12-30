// uVM automatic native-library binding tests. Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { compileSource } from '../compiler/index.mjs';
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { bindLibrary, nativeRegistryForProject, prepareNativeBuild, versionMatches } from '../tools/libraries.mjs';
import { sdkLibraries } from '../compiler/libraries.mjs';
import { declarations, nativeType } from '../tools/bindgen.mjs';
import ts from 'typescript';
import { decodeOutput } from '../tools/protocol.mjs';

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
		const roots=[file,path.join(root,'sdk/lib/silicts.d.ts'),path.join(root,'sdk/buffer.d.ts')];
		const diagnose=()=>ts.getPreEmitDiagnostics(ts.createProgram(roots,options));
		assert.deepEqual(diagnose().map(d=>ts.flattenDiagnosticMessageText(d.messageText,'\n')),[]);
		fs.writeFileSync(file,source+'\nresult[0]=1;');
		assert.ok(diagnose().some(d=>/only permits reading|read.only/.test(ts.flattenDiagnosticMessageText(d.messageText,'\n'))));
	}finally{
		assert.equal(path.dirname(directory),output);fs.rmSync(directory,{recursive:true,force:true});
	}
});

function targetFixture() {
	const output = path.join(root, 'out');
	fs.mkdirSync(output, { recursive: true });
	const directory = fs.mkdtempSync(path.join(output, 'native-targets-'));
	fs.writeFileSync(path.join(directory, 'sample.h'), '// SilicTS native target fixture. No license selected.\ndouble add(double left, double right);\n');
	fs.writeFileSync(path.join(directory, 'sample.cpp'), '// SilicTS native target fixture. No license selected.\n#include "sample.h"\ndouble add(double left, double right) { return left + right; }\n');
	return directory;
}

function removeTargetFixture(directory) {
	assert.equal(path.dirname(path.resolve(directory)), path.join(root, 'out'));
	fs.rmSync(directory, { recursive: true, force: true });
}

const targetTestOptions = { skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 60000 };

test('local bindings retain host defaults and explicitly support ESP32-S3 without Arduino', targetTestOptions, async () => {
	assert.ok(clang, missing);
	const directory = targetFixture();
	try {
		const options = { header: 'sample.h', sources: ['sample.cpp'], name: 'sample', clang };
		const original = await bindLibrary(directory, options);
		assert.deepEqual(original.targets, ['host']);
		await assert.rejects(prepareNativeBuild(directory, {
			target: 'esp32s3', directory: path.join(directory, 'unavailable'), usedImports: [original.exports[0].id],
		}), /no esp32s3 native implementation/);

		const firmware = await bindLibrary(directory, { ...options, targets: ['esp32s3'] });
		assert.deepEqual(firmware.targets, ['esp32s3']);
		assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'uvm.lock.json'), 'utf8')).libraries[0].targets, ['esp32s3']);
		assert.deepEqual(firmware.exports.map(item => item.id), original.exports.map(item => item.id));
		const prepared = await prepareNativeBuild(directory, {
			target: 'esp32s3', directory: path.join(directory, 'device-build'), usedImports: [firmware.exports[0].id],
		});
		assert.deepEqual(prepared.sources, [path.join(firmware.directory, 'wrapper.cpp'), path.join(directory, 'sample.cpp')]);
		assert.deepEqual(prepared.libraries, ['sample']);
		assert.deepEqual(prepared.objects, []);
		assert.equal(prepared.needsArduino, false);
		assert.deepEqual(prepared.arduinoLibraries, []);
		await assert.rejects(prepareNativeBuild(directory, {
			target: 'host', directory: path.join(directory, 'host-unavailable'), usedImports: [firmware.exports[0].id], clang,
		}), /no host native implementation/);

		const shared = await bindLibrary(directory, { ...options, targets: ['host', 'esp32s3', 'host'] });
		assert.equal(shared.targets.length, 2);
		assert.deepEqual(new Set(shared.targets), new Set(['host', 'esp32s3']));
		assert.deepEqual(shared.exports.map(item => item.id), original.exports.map(item => item.id));
		for (const target of ['host', 'esp32s3']) {
			const result = await prepareNativeBuild(directory, {
				target, directory: path.join(directory, `shared-${target}`), usedImports: [shared.exports[0].id], clang,
			});
			assert.deepEqual(result.libraries, ['sample']);
			assert.equal(result.needsArduino, false);
			if (target === 'host') {
				assert.equal(result.objects.length, 2);
				for (const object of result.objects) assert.ok(fs.statSync(object).size > 0);
			}
		}
	} finally { removeTargetFixture(directory); }
});

test('invalid local binding target lists cannot replace an installed manifest', targetTestOptions, async () => {
	assert.ok(clang, missing);
	const directory = targetFixture();
	try {
		const options = { header: 'sample.h', sources: ['sample.cpp'], name: 'sample', clang };
		const installed = await bindLibrary(directory, options);
		const manifestPath = path.join(installed.directory, 'binding.json');
		const before = fs.readFileSync(manifestPath);
		const lock = fs.readFileSync(path.join(directory, 'uvm.lock.json'));
		for (const targets of [[], ['unknown'], ['host', 'unknown'], 'host', null]) {
			await assert.rejects(bindLibrary(directory, { ...options, targets }), /target/i, JSON.stringify(targets));
			assert.deepEqual(fs.readFileSync(manifestPath), before);
			assert.deepEqual(fs.readFileSync(path.join(directory, 'uvm.lock.json')), lock);
		}
	} finally { removeTargetFixture(directory); }
});

test('bind CLI forwards repeatable deployment targets and rejects unknown targets', targetTestOptions, () => {
	assert.ok(clang, missing);
	const directory = targetFixture();
	try {
		const args = [path.join(root, 'tools/silicts.mjs'), 'bind', 'sample.h', '--name', 'sample', '--source', 'sample.cpp', '--clang', clang];
		const execute = extra => spawnSync(process.execPath, [...args, ...extra], {
			cwd: directory, encoding: 'latin1', timeout: 30000, windowsHide: true,
		});
		const manifestPath = path.join(directory, '.uvm/libraries/sample/binding.json');
		const defaultResult = execute([]);
		assert.equal(defaultResult.error, undefined);
		assert.equal(defaultResult.status, 0, defaultResult.stdout + '\n' + defaultResult.stderr);
		assert.deepEqual(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).targets, ['host']);
		const result = execute(['--target', 'host', '--target', 'esp32s3', '--target', 'host']);
		assert.equal(result.error, undefined);
		assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
		const before = fs.readFileSync(manifestPath);
		const manifest = JSON.parse(before);
		assert.equal(manifest.targets.length, 2);
		assert.deepEqual(new Set(manifest.targets), new Set(['host', 'esp32s3']));
		assert.match(result.stdout, /@silicts-libs\/sample/);
		const invalid = execute(['--target', 'unknown']);
		assert.equal(invalid.error, undefined);
		assert.notEqual(invalid.status, 0);
		assert.match(invalid.stderr, /target/i);
		assert.deepEqual(fs.readFileSync(manifestPath), before);
	} finally { removeTargetFixture(directory); }
});

test('Clang bindings execute real C++ code through ABI1 native imports in a current package',{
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
		const manifest=await bindLibrary(directory,{header:'sample.h',sources:['sample.cpp'],name:'sample',className:'State',clang,abiVersion:1});
		assert.deepEqual(manifest.exports.map(symbol=>symbol.name),['increment','length','positive','byte','dispose']);
		assert.ok(manifest.rejected.some(item=>item.name==='borrowed'&&item.reason.includes('ownership')));
		assert.ok(manifest.rejected.some(item=>item.name==='overloaded'&&item.reason.includes('overload')));
		const metadata=await nativeRegistryForProject(directory,{directory:path.join(directory,'metadata')});
		// The registry also lists the SDK libraries' bindings.
		assert.equal(metadata.bindings.length,5+sdkLibraries().reduce((count,library)=>count+library.exports.length,0));
		const single = await prepareNativeBuild(directory, {
			target:'host', directory:path.join(directory,'one-method'), usedImports:[manifest.exports[0].id], clang,
		});
		assert.deepEqual(single.bindings, [manifest.exports[0].id]);
		const registry = fs.readFileSync(single.registryRust,'utf8');
		assert.match(registry,/fn uvm_library_sample_increment\(/);
		assert.match(registry,/fn uvm_library_sample_dispose_\(state:/);
		assert.doesNotMatch(registry,/fn uvm_library_sample_(?:dispose|length|positive|byte)\(/);
		const empty=await prepareNativeBuild(directory,{target:'esp32s3',directory:path.join(directory,'unused'),usedImports:[]});
		assert.deepEqual(empty.sources,[]);
		await assert.rejects(prepareNativeBuild(directory,{target:'esp32s3',directory:path.join(directory,'unsupported'),usedImports:[manifest.exports[0].id]}),/no esp32s3 native implementation/);
		const source=`import {increment,length,positive,byte,dispose} from '@silicts-libs/sample';
console.log('calls',increment(1),increment(2),length('native'),positive(-1),byte(255));
dispose(); console.log('explicit dispose',increment(4));`;
		const input=path.join(directory,'sample.uvm');
		const binary=compileSource(source,{fileName:path.join(directory,'main.ts'),target:'desktop'});
		assert.equal(binary.toString('ascii',0,4),CURRENT_PACKAGE_MAGIC);
		assert.equal(binary.readUInt16LE(4),CURRENT_PACKAGE_VERSION);
		fs.writeFileSync(input,binary);
		const app=await buildAot({input,output:path.join(directory,process.platform==='win32'?'sample.exe':'sample.native'),clang,projectRoot:directory},{quiet:true});
		const result=spawnSync(app.output,[],{input:'reset\ndispose\nreset\nquit\n',encoding:'latin1',windowsHide:true,timeout:10000});
		assert.equal(result.status,0,result.stderr);
		const snapshots=decodeOutput(result.stdout);
		assert.deepEqual(snapshots[0].logs,['calls 1 3 6 false 255','explicit dispose 4']);
		assert.deepEqual(snapshots[1].logs,snapshots[0].logs);
		assert.equal(snapshots[2].disposed,true);
		assert.deepEqual(snapshots[3].logs,snapshots[0].logs);
		assert.equal(snapshots[3].faulted,false);
		const unavailable=spawnSync(app.runtime,[input,'--inspect'],{encoding:'latin1',windowsHide:true,timeout:10000});
		assert.notEqual(unavailable.status,0);
		assert.match(unavailable.stderr,/unsupported native import/);
		const badInput=path.join(directory,'range.uvm');fs.writeFileSync(badInput,compileSource(`import {byte} from '@uvm-libs/sample'; try { console.log(byte(256)); } catch(error) { console.log('caught'); } finally {console.log('finally');}`,{fileName:path.join(directory,'range.ts'),target:'desktop'}));
		const bad=await buildAot({input:badInput,output:path.join(directory,process.platform==='win32'?'range.exe':'range.native'),clang,projectRoot:directory},{quiet:true,build:false});
		const failed=spawnSync(bad.output,[],{input:'quit\n',encoding:'latin1',windowsHide:true,timeout:10000});
		const panic=decodeOutput(failed.stdout)[0];assert.equal(panic.faulted,true);assert.match(panic.failure.message,/integer argument is out of range/);assert.ok(!panic.logs.includes('caught'));assert.ok(!panic.logs.includes('finally'));
	}finally{
		assert.equal(path.dirname(directory),path.join(root,'out'));
		fs.rmSync(directory,{recursive:true,force:true});
	}
});
