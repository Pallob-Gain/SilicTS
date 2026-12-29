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

// TypeScript shows number for each of these results.
const helpers = `const g = (x: i32): i32 => x + 1, h = (x: f32): f32 => x * 0.5, d = (x: f64): f64 => x / 4, wide = (x: u64): u64 => x + u64(1);
	const total = new Shared<i32>(4); async function show(w: ThreadResult<i32>): Promise<void> { console.log((await w.join()) + 1); }`;
const sums = [
	['g(1) + g(2)', 5], ['{ let s = g(1); for (let i: i32 = 0; i < 3; i++) s += i; return s * 2; }', 10], ['{ if (g(1) > 5) return 7; return g(1) + g(2); }', 5],
	['-g(1)', -2], ['1 + 2', 3], ["'abc'.length + 2", 5], ['h(1) + h(2)', 1.5], ['0.1 + g(1)', 2.1], ['g(2) + d(2)', 3.5], ['total.value + 1', 5], ['g(2147483645) + g(0)', 2147483647],
	['wide(u64(9007199254740993n)) + u64(1)', '9007199254740995'], ['wide(u64(1)) + u64(1)', 3],
].map(([entry, value]) => [`console.log(await Thread.spawn(() => ${entry}).join());`, value]);
const exact = [...sums,
	['const w = Thread.spawn(() => g(1) + g(2)); console.log((await w.join()) + 1);', 6],
	['let later = Thread.spawn(function () { return g(1) + g(2); }); later = Thread.spawn((() => g(2) + g(2))); console.log((await later.join()) + 1);', 7],
	['const held = { w: Thread.spawn(() => g(2147483645) + g(0), { priority: Thread.Priority.normal }) }; console.log((await held.w.join()) + 1);', -2147483648],
	['const list = [Thread.spawn(() => g(1) + g(2)), Thread.spawn(() => g(3) + g(4))]; let sum = 0; for (const item of list) sum += await item.join(); console.log(sum);', 14],
	['const [a, b] = await Promise.all([1, 2].map(() => Thread.spawn(() => g(1) + g(2)).join())); console.log(a + b);', 10],
	["const names = await Promise.all([1, 2].map(() => Thread.spawn((): string => 'a').join())); console.log(names.join(''));", 'aa'],
	['function make() { return Thread.spawn(() => g(1) + g(2)); } console.log((await make().join()) + 1);', 6],
	['await show(Thread.spawn(() => g(1) + g(2))); await show(w);', '6,6'],
	['const half: ThreadResult<f64> = Thread.spawn(() => g(1) + g(2)); console.log((await half.join()) / 2);', 2.5],
	['await Thread.spawn(() => g(1) + g(2)).join().then(n => { console.log(n + 1); });', 6],
	['const outer = Thread.spawn(async () => { const inner = Thread.spawn(() => g(1) + g(2)); return (await inner.join()) * 2; }); console.log((await outer.join()) + 1);', 11],
];
// These places hold threads with an i32 and an f64.
const mixed = [...sums,
	['const either = g(1) > 5 ? Thread.spawn(() => g(1) + g(2)) : Thread.spawn(() => d(1)); console.log((await either.join()) + 1);', 1.25],
	['const both = [Thread.spawn(() => g(1) + g(2)), Thread.spawn(() => d(1))]; both.push(Thread.spawn(() => g(2) + g(2))); for (const item of both) console.log((await item.join()) + 1);', '6,1.25,7'],
	['let next = Thread.spawn(() => g(1) + g(2)); console.log((await next.join()) + 1); next = Thread.spawn(() => d(1)); console.log((await next.join()) + 1);', '6,1.25'],
	['function pick(b: boolean) { if (b) return Thread.spawn(() => g(1) + g(2)); return Thread.spawn(() => d(1)); } console.log((await pick(true).join()) + 1, (await pick(false).join()) + 1);', '6 1.25'],
	['const w = Thread.spawn(() => g(2147483645) + g(0)); console.log((await w.join()) + 1);', 2147483648],
	['await show(Thread.spawn(() => g(1) + g(2)));', 6],
];

test('join() delivers the number type of a sum that a thread returns without a written type', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false,
	timeout: 600000,
}, async () => {
	assert.ok(clang, missing);
	for (const [name, rows] of Object.entries({ exact, mixed })) {
		const files = fixture();
		try {
			const { file } = files.compile(`import { ThreadResult } from '@silicts/thread'; ${helpers}\n${rows.map(([text]) => text).join('\n')}\nconsole.log('done');`);
			const expected = [...rows.flatMap(([, value]) => String(value).split(',')), 'done'];
			assert.deepEqual((await execute(runtime, [file])).logs, expected);
			const app = await buildAot({ input: file, clang, output: join(files.directory, name + (process.platform === 'win32' ? '.exe' : '.native')) }, { build: name === 'exact', quiet: true });
			assert.deepEqual((await execute(app.output, [])).logs, expected);
		} finally { files.close(); }
	}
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
