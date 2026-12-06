// SilicTS native LLVM thread execution and independent async schedulers.
// Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { buildAot, findClang } from '../tools/aot.mjs';
import { fixture, execute, runtime, iteratorWorkerSource, iteratorWorkerLogs } from './thread-fixtures.mjs';
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

test('real workers, shared wrappers, async joins and throws agree under LLVM O0/O2', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 600000,
}, async () => {
	assert.ok(clang, missing);
	const files = fixture();
	try {
		const {file} = files.compile(`
			const gate=new Shared<boolean>(false);const started=new Shared<boolean>(false);const total=new Shared<number>(0);
			const busy=Thread.spawn(()=>{started.value=true;while(!gate.value){}return 42;});
			while(!started.value){await new Promise<void>(resolve=>setTimeout(resolve,1));}
			gate.value=true;console.log('parallel',await busy.join());
			const first=Thread.spawn(async()=>{for(let i=0;i<30;i++){total.update(value=>value+1);}await new Promise<void>(resolve=>setTimeout(resolve,2));return 1;});
			const second=Thread.spawn(()=>{for(let i=0;i<30;i++){total.update(value=>value+1);}return 2;});
			console.log('joined',await first.join(),await second.join(),total.value);
			const failed=Thread.spawn(async()=>{try{await Promise.resolve();throw new Error('native worker');}finally{total.update(value=>value+1);}});
			try{await failed.join();}catch(error){console.log('failure',String(error));}
			console.log('final',total.value);
			async function checkWorkerIterators(){${iteratorWorkerSource}}
			await checkWorkerIterators();console.log('done');`);
		const interpreted = await execute(runtime, [file]);
		assert.deepEqual(interpreted.logs, ['parallel 42', 'joined 1 2 60', 'failure Error: native worker', 'final 61', ...iteratorWorkerLogs, 'done']);
		for (const opt of ['0', '2']) {
			const app = await buildAot({input:file, clang, opt, output:join(files.directory, `native-${opt}${process.platform === 'win32' ? '.exe' : '.native'}`)}, {build:opt === '0', quiet:true});
			const compiled = await execute(app.output, []);
			assert.deepEqual(compiled.logs, interpreted.logs);
		}
	} finally { files.close(); }
});
