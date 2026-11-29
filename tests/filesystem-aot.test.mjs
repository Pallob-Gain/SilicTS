// SilicTS filesystem interpreter/native LLVM parity. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { startHost } from './network-fixtures.mjs';
import { filesystemSource, filesystemLogs } from './filesystem-fixtures.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'); let clang,missing;
try { clang=findClang(); } catch(error) { missing=error.message; }
test('LLVM O0/O2 filesystem behavior matches the compiled interpreter',{skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false,timeout:600000},async()=>{
	assert.ok(clang,missing); await mkdir(join(root,'out'),{recursive:true}); const directory=await mkdtemp(join(root,'out','filesystem-aot-'));
	const input=join(directory,'app.uvm'); await writeFile(input,compileSource(filesystemSource,{fileName:join(directory,'main.ts'),target:'desktop'}));
	for(const opt of ['0','2']) {
		const result=await buildAot({input,clang,opt,output:join(directory,`app-${opt}${process.platform==='win32'?'.exe':'.native'}`)},{build:opt==='0',quiet:true});
		const host=startHost(result.output,[],root);
		try { await host.waitLog(log=>log==='DONE'); assert.deepEqual(host.logs,filesystemLogs); }
		finally { await host.stop(); }
	}
});
