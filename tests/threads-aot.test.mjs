// SilicTS native LLVM thread execution and independent async schedulers.
// Project license not yet selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
			const gate=new Shared<boolean>(false);const started=new Shared<boolean>(false);const total=new Shared<int>(0);
			const busy=Thread.spawn(()=>{started.value=true;while(!gate.value){}return 42;});
			while(!started.value){await new Promise<void>(resolve=>setTimeout(resolve,1));}
			gate.value=true;console.log('parallel',await busy.join());
			const first=Thread.spawn(async()=>{for(let i=0;i<30;i++){total.update(value=>value+1);}await new Promise<void>(resolve=>setTimeout(resolve,2));return 1;});
			const second=Thread.spawn(()=>{for(let i=0;i<30;i++){total.update(value=>value+1);}return 2;});
			console.log('joined',await first.join(),await second.join(),total.value);
			const failed=Thread.spawn(async():Promise<void>=>{try{await Promise.resolve();throw new Error('native worker');}finally{total.update(value=>value+1);}});
			try{await failed.join();}catch(error){console.log('failure',String(error));}
			console.log('final',total.value);
			const tracks=new Shared<{title:string;seconds:int;tags:string[]}[]>([{title:'a',seconds:2,tags:['x','y']},{title:'b',seconds:3,tags:[]}]);
			const reader=Thread.spawn(()=>{const list=tracks.value;let text='';let seconds=0;
				for(let i=0;i<list.length;i++){const track=list[i];seconds+=track.seconds;text+=track.title+track.tags.length;}
				for(const track of list){text+=track.tags.join('');}
				const copy=list.slice();copy.push({title:'c',seconds:list[0].seconds,tags:list[0].tags});
				return {text,seconds,json:JSON.stringify(list[0]),keys:Object.keys(list[1]).join(),same:tracks.value===list,copy};});
			const read=await reader.join();
			console.log('frozen',read.text,read.seconds,read.json,read.keys,read.same,read.copy.length,read.copy[2].title,read.copy[2].tags[1]);
			const requests=SignalQueue.create<int>({capacity:1});const answers=SignalQueue.create<int[]>({capacity:1});const ready=new Notify();
			const echo=Thread.spawn(async()=>{ready.notify();let count=0;
				try{while(true){const value=await requests.receive();await answers.send([value,value*2]);count++;}}catch(error){answers.close();}
				return count;});
			await ready.next();let pairs='';
			for(let i=1;i<=3;i++){await requests.send(i);const pair=await answers.receive();pairs+=pair.join(':')+' ';}
			requests.close();try{await answers.receive();}catch(error){pairs+='closed';}
			console.log('waits',pairs,await echo.join());
			async function checkWorkerIterators(){${iteratorWorkerSource}}
			await checkWorkerIterators();console.log('done');`);
		const interpreted = await execute(runtime, [file]);
		assert.deepEqual(interpreted.logs, ['parallel 42', 'joined 1 2 60', 'failure Error: native worker', 'final 61', 'frozen a2b0xy 5 {"title":"a","seconds":2,"tags":["x","y"]} title,seconds,tags true 3 c y', 'waits 1:2 2:4 3:6 closed 3', ...iteratorWorkerLogs, 'done']);
		for (const opt of ['0', '2']) {
			const app = await buildAot({input:file, clang, opt, output:join(files.directory, `native-${opt}${process.platform === 'win32' ? '.exe' : '.native'}`)}, {build:opt === '0', quiet:true});
			const compiled = await execute(app.output, []);
			assert.deepEqual(compiled.logs, interpreted.logs);
		}
	} finally { files.close(); }
});

test('each worker calls its function values in its own frames', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 600000,
}, async () => {
	const files = fixture();
	try {
		const { file } = files.compile(`
			type Step=(n:int,tag:string)=>string;
			function work(seed:int):string{
				let total=seed,log='';
				const steps:Step[]=[(n,tag)=>{total+=n;return tag+total;},(n,tag)=>{if(n%4===3)throw new Error(tag);return tag;},(n,tag)=>steps[0](n,tag+'n')];
				for(let round=0;round<200;round++){log='';for(const step of steps){try{log+=step(round,'w'+seed);}catch(error){log+='!'+error.message;}}}
				return log+':'+total;
			}
			const first=Thread.spawn(()=>work(1)),second=Thread.spawn(async()=>{const before=work(2);await Promise.resolve();return before+work(3);});
			console.log(work(4));
			console.log(await first.join(),await second.join());
			const endless=Thread.spawn(()=>{let n=0;const more:((n:int)=>int)[]=[n=>n+1,n=>n-1];while(true){for(const f of more)n=f(n);}});
			await new Promise<void>(resolve=>setTimeout(resolve,20));
			console.log('done');`);
		const interpreted = await execute(runtime, [file]);
		assert.deepEqual(interpreted.logs.at(-1), 'done');
		const app = await buildAot({ input: file, clang, fixedShape: true, emitIr: join(files.directory, 'fixed.ll'),
			output: join(files.directory, `fixed${process.platform === 'win32' ? '.exe' : '.native'}`) }, { build: false, quiet: true });
		assert.ok(readFileSync(join(files.directory, 'fixed.ll'), 'utf8').includes('call ptr @uvm_aot_open_closure('));
		assert.deepEqual((await execute(app.output, [])).logs, interpreted.logs);
	} finally { files.close(); }
});
