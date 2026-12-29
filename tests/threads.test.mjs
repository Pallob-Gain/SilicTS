// SilicTS real threading, isolation, synchronization and async regression tests.
// Project license not yet selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/bytecode.mjs';
import { patchInstruction } from './package-sections.mjs';
import { fixture, execute, runtime, imports, iteratorWorkerSource, iteratorWorkerLogs } from './thread-fixtures.mjs';
let files;
before(() => { files = fixture(); });
after(() => files.close());
const run = (source, options) => execute(runtime, [files.compile(source).file], options);

// Verify the strict program first. Then have its one-argument copy helper
// return its input (r0) to reach the runtime guard without an unsafe cast.
// Spread copies keep the original and forged results in the same dynamic
// representation. A fixed layout would fail verification before the write.
async function forceAlias(source, name, expected) {
	const file = join(files.directory, name + '.uvm');
	const {binary, sourceMap} = compileSourceArtifact(imports + '\n' + source, {fileName:file + '.ts',target:'desktop'});
	const fn = sourceMap.functions.find(entry => entry.name === name);
	assert.ok(fn, name);
	writeFileSync(file, binary);
	assert.deepEqual((await execute(runtime, [file])).logs, expected);
	writeFileSync(file, patchInstruction(binary, fn.id, 0, [OP.RETURN, 0]));
	return execute(runtime, [file], {fault:true});
}

test('workers restore protocol symbols and own custom iterators and generator frames', async () => {
    const result = await run(iteratorWorkerSource + "\nconsole.log('done');");
    assert.deepEqual(result.logs, [...iteratorWorkerLogs, 'done']);
});

test('worker busy loop progresses concurrently with the main async scheduler', async () => {
	const result = await run(`
		const started=new Shared<boolean>(false);const stop=new Shared<boolean>(false);
		const worker=Thread.spawn(()=>{started.value=true;while(!stop.value){}return 42;});
		while(!started.value){await new Promise<void>(resolve=>setTimeout(resolve,1));}
		await new Promise<void>(resolve=>setTimeout(resolve,10));
		stop.value=true;console.log('result',await worker.join());console.log('done');`);
	assert.deepEqual(result.logs, ['result 42', 'done']);
});

test('a worker owns timers and Promise ordering and join never blocks the main owner', async () => {
	const result = await run(`
		const mainReady=new Shared<boolean>(false);
		const worker=Thread.spawn(async():Promise<int>=>{
			let value=0;const cancelled=setTimeout(()=>{value=100;},1);clearTimeout(cancelled);
			await Promise.resolve();
			await new Promise<void>(resolve=>{const id=setInterval(()=>{value++;if(value===3){clearInterval(id);resolve();}},2);});
			while(!mainReady.value){await new Promise<void>(resolve=>setTimeout(resolve,1));}
			return value;
		});
		let ticks=0;const interval=setInterval(()=>{ticks++;mainReady.value=true;},1);
		const result=await worker.join();clearInterval(interval);
		console.log('worker',result,'main timer',ticks>0);console.log('done');`);
	assert.deepEqual(result.logs, ['worker 3 main timer true', 'done']);
});

test('Shared, Signal, SignalQueue and worker results share frozen plain arrays, objects and interfaces', async () => {
	const result = await run(`
		interface Track { title: string; seconds: int; tags: string[]; added?: Date }
		const playlist=new Shared<Track[]>([{title:'One',seconds:61,tags:['a']}]);
		const latest=new Signal<{index:int;track:Track}>();
		const queue=SignalQueue.create<[int,string][]>({capacity:2});
		const echo=SignalQueue.create<Track[]>({capacity:1});
		function work(){
			const tracks=playlist.update(list=>[...list,{title:'Two',seconds:2,tags:[],added:new Date(86400000)}]);
			latest.signal({index:1,track:tracks[1]});
			queue.push([[1,'x'],[2,'y']]);
			echo.push(playlist.value);
			return {count:tracks.length,first:tracks[0].tags[0]};
		}
		function report(summary:{readonly count:int;readonly first:string}){
			const list=playlist.value;
			const signalled=latest.wait(1000);const pairs=queue.pop(1000);
			console.log(summary.count,summary.first,list[0].title,list[1].added!.getTime(),
				signalled.index,signalled.track.title,pairs[1][1],pairs.length);
			let seconds=0;for(const track of list){seconds+=track.seconds;}
			const renamed=list.map(track=>({title:track.title+'!',seconds:track.seconds,tags:track.tags,added:track.added}));renamed[0].tags=['b'];
			console.log('reads',seconds,Object.keys(list[1]).join(),'title' in list[0],Array.isArray(list),
				list.indexOf(list[1]),list[0].tags.includes('a'),list.slice(1)[0].title,renamed[0].title,renamed[0].tags[0],list[0].tags[0]);
			console.log('json',JSON.stringify(pairs),String(list[0].tags),list.length);
			console.log('shared',playlist.value===list,echo.pop(1000)===list,list[0]===list[0]);
			const local=[...list];const extra:Track={title:'Three',seconds:3,tags:[]};local.push(extra);
			playlist.write(local);console.log('written',playlist.value.length,list.length,playlist.value[1]===list[1]);
		}
		report(await Thread.spawn(work).join());
		console.log('done');`);
	assert.deepEqual(result.logs, [
		'2 a One 86400000 1 Two y 2',
		'reads 63 title,seconds,tags,added true true 1 true Two One! b a',
		'json [[1,"x"],[2,"y"]] a 2',
		'shared true true true',
		'written 3 2 true',
		'done',
	]);
});

test('received thread data rejects writes forced past its read-only types', async () => {
	assert.throws(() => files.compile(`
		const playlist=new Shared<{title:string}[]>([{title:'One'}]);
		const track=playlist.value[0] as {title:string};
		track.title='Changed';`), /Unsafe type assertion: readonly property title cannot become mutable/);
	const result = await forceAlias(`
		function mutableCopy(track:{readonly title:string}){const source={title:track.title};return {...source};}
		const playlist=new Shared<{title:string}[]>([{title:'One'}]);
		const track=mutableCopy(playlist.value[0]);
		try{track.title='Changed';}catch(error){console.log('must not catch');}
		console.log('copy',track.title,playlist.value[0].title);console.log('done');`,
		'mutableCopy', ['copy Changed One','done']);
	assert.match(result.snapshots.at(-1).failure.message, /read-only/);
	assert.deepEqual(result.logs, []);
});

test('Shared value, read, write and atomic update preserve cross-thread increments', async () => {
	const result = await run(`
		const total=new Shared<int>(0);total.value=1;total.write(total.read()+1);
		const first=Thread.spawn(()=>{for(let i=0;i<100;i++){total.update(value=>value+1);}return total.read();});
		const second=Thread.spawn(()=>{for(let i=0;i<100;i++){total.update(value=>value+1);}return total.read();});
		await first.join();await second.join();console.log('total',total.value);console.log('done');`);
	assert.deepEqual(result.logs, ['total 202', 'done']);
});

test('mutex protects a multi-operation transaction across real workers', async () => {
	const result = await run(`
		const mutex=new Mutex();const value=new Shared<int>(0);
		const first=Thread.spawn(()=>{for(let i=0;i<40;i++){mutex.withLock(()=>{value.value=value.value+1;});}});
		const second=Thread.spawn(()=>{for(let i=0;i<40;i++){mutex.lock();try{value.write(value.read()+1);}finally{mutex.unlock();}}});
		await first.join();await second.join();console.log('locked',value.value);console.log('done');`);
	assert.deepEqual(result.logs, ['locked 80', 'done']);
});

test('Shared update and mutex finally release locks after explicit exceptions', async () => {
	const result = await run(`
		const value=new Shared<int>(5);const mutex=new Mutex();
		try{value.update((current):int=>{throw new Error('update failed');});}catch(error){console.log('caught update');}
		try{mutex.withLock(():void=>{throw new Error('locked failed');});}catch(error){console.log('caught mutex');}
		const worker=Thread.spawn(()=>mutex.withLock(()=>value.update(current=>current+2)));
		console.log('after',await worker.join(),value.value);console.log('done');`);
	assert.deepEqual(result.logs, ['caught update', 'caught mutex', 'after 7 7', 'done']);
});

test('bounded queue blocks producers without blocking the main event loop', async () => {
	const result = await run(`
		const queue=SignalQueue.create<int>({capacity:1});
		const ready=new Shared<boolean>(false);
		const worker=Thread.spawn(()=>{queue.push(10);ready.value=true;queue.push(20);return 30;});
		while(!ready.value){await new Promise<void>(resolve=>setTimeout(resolve,1));}
		await new Promise<void>(resolve=>setTimeout(resolve,5));
		console.log('first',queue.pop());console.log('second',queue.pop(1000));
		console.log('worker',await worker.join());queue.close();console.log('done');`);
	assert.deepEqual(result.logs, ['first 10', 'second 20', 'worker 30', 'done']);
});

test('Notify coalesces permits and Signal keeps the latest unread value', async () => {
	const result = await run(`
		const notify=new Notify();notify.notify();notify.notify();notify.wait(0);
		try{notify.wait(0);}catch(error){console.log('notification consumed');}
		const signal=new Signal<int>();signal.signal(1);signal.signal(2);console.log('latest',signal.wait(0));
		try{signal.wait(0);}catch(error){console.log('signal consumed');}
		const worker=Thread.spawn(()=>{Thread.sleep(5);signal.signal(3);notify.notify();});
		notify.wait(1000);console.log('worker signal',signal.wait(0));await worker.join();console.log('done');`);
	assert.deepEqual(result.logs, ['notification consumed', 'latest 2', 'signal consumed', 'worker signal 3', 'done']);
});

test('Promise waits notify, signal, send and receive on the main thread without blocking it', async () => {
	const result = await run(`
		const queue=SignalQueue.create<{n:int}>({capacity:1});
		const replies=SignalQueue.create<int>({capacity:4});
		const notify=new Notify();const signal=new Signal<string>();
		// Establish owner progress causally. A sleeping worker can wake up
		// before the first timer dispatch on a loaded host. If next() ever
		// blocks the owner, this bounded rendezvous fails instead.
		const started=new Notify();
		let ticks=0;const interval=setInterval(()=>{if (++ticks===1) started.notify();},1);
		const worker=Thread.spawn(()=>{
			started.wait(3000);notify.notify();Thread.sleep(5);signal.signal('ready');
			let sum=0;for(let i=0;i<3;i++){sum+=queue.pop(1000).n;}
			for(let i=1;i<=3;i++){replies.push(i*10);}
			replies.close();return sum;
		});
		await notify.next();console.log('notified while main ran',ticks>0);
		console.log('signal',await signal.next());
		// Capacity 1: later sends wait for the worker without blocking this thread.
		await queue.send({n:1});await queue.send({n:2});await queue.send({n:3});
		const first=replies.receive();const second=replies.receive();
		console.log('ordered',await first,await second,await replies.receive());
		try{await replies.receive();}catch(error){console.log('receive',String(error));}
		try{await replies.send(1);}catch(error){console.log('send',String(error));}
		console.log('sum',await worker.join());clearInterval(interval);
		// Values that are already available settle at once.
		notify.notify();await notify.next();signal.signal('again');console.log('immediate',await signal.next());
		console.log('done');`);
	assert.deepEqual(result.logs, ['notified while main ran true', 'signal ready', 'ordered 10 20 30',
		'receive Error: SignalQueue is closed', 'send Error: SignalQueue is closed', 'sum 6', 'immediate again', 'done']);
});

test('owner waits on one queue settle in registration order', async () => {
	// The send waits behind the first receive; once it fills the queue, that
	// earlier receive takes the value, not the receive registered after it.
	const result = await run(`
		const queue=SignalQueue.create<int>({capacity:1});
		const first=queue.receive();const sent=queue.send(7);const second=queue.receive();
		await sent;await queue.send(8);
		console.log('received',await first,await second);console.log('done');`);
	assert.deepEqual(result.logs, ['received 7 8', 'done']);
});

test('uncaught worker exception rejects join after async finally', async () => {
	const result = await run(`
		const finished=new Shared<boolean>(false);
		const worker=Thread.spawn(async():Promise<void>=>{try{await Promise.resolve();throw new Error('worker failed');}finally{await Promise.resolve();finished.value=true;}});
		try{await worker.join();}catch(error){console.log('caught',String(error));}
		console.log('finally',finished.value);console.log('done');`);
	assert.deepEqual(result.logs, ['caught Error: worker failed', 'finally true', 'done']);
});

test('worker console output is forwarded while work is running', async () => {
	const result = await run(`
		const worker=Thread.spawn(async()=>{console.log('worker started');await new Promise<void>(resolve=>setTimeout(resolve,5));console.log('worker completed');});
		await worker.join();console.log('done');`);
	assert.deepEqual(result.logs, ['worker started', 'worker completed', 'done']);
});

test('reset creates fresh shared values and joins old worker resources', async () => {
	const result = await run(`
		const count=new Shared<int>(0);const worker=Thread.spawn(async()=>{await new Promise<void>(resolve=>setTimeout(resolve,1));count.value=1;return count.value;});
		console.log('reset result',await worker.join());console.log('done');`, {reset:true});
	assert.deepEqual(result.logs, ['reset result 1', 'done', 'reset result 1', 'done']);
});

test('unused threading imports link no thread native imports', () => {
	const {binary}=files.compile(`console.log('no threads');`);
	assert.equal(binary.includes(Buffer.from('silicts.thread.')), false);
});

test('copied shared buffers preserve their type without cross-thread aliases', async () => {
	const result = await run(`
		import {Buffer} from '@silicts/buffer';
		const original=Buffer.from([1,2]);const bytes=new Shared<Buffer>(original);original[0]=9;
		const worker=Thread.spawn(()=>{const copy=bytes.read();const before=copy[0];copy[0]=7;
			const separate=bytes.value;console.log('copies',before,separate[0],Buffer.isBuffer(copy));
			bytes.write(copy);return copy;});
		const returned=await worker.join();returned[0]=8;
		console.log('bytes',original[0],bytes.value[0],returned[0]);console.log('done');`);
	assert.deepEqual(result.logs, ['copies 1 1 true', 'bytes 9 7 8', 'done']);
});

test('requestStop wakes a worker blocked on a notification', async () => {
	const result = await run(`
		const started=new Shared<boolean>(false);const notify=new Notify();
		const worker=Thread.spawn(()=>{started.value=true;try{notify.wait();}catch(error){}return Thread.shouldStop();});
		while(!started.value){await new Promise<void>(resolve=>setTimeout(resolve,1));}
		worker.requestStop();console.log('stopped',await worker.join());console.log('done');`);
	assert.deepEqual(result.logs, ['stopped true', 'done']);
});

test('reset and disposal stop unjoined busy workers before replacing their mount', async () => {
	const result = await run(`
		const started=new Shared<boolean>(false);
		Thread.spawn(():void=>{started.value=true;while(true){}});
		while(!started.value){await new Promise<void>(resolve=>setTimeout(resolve,1));}
		console.log('done');`, {reset:true});
	assert.deepEqual(result.logs, ['done', 'done']);
});

test('joined worker fields preserve their numeric widths through frozen aliases', async () => {
	const result = await run(`
		const r=Thread.spawn(()=>{let n=6;return {n};});
		const v=await r.join();const {n}=v;
		const worker=Thread.spawn(async()=>6);const copy=worker;
		console.log(v.n*7,v['n']+7,n*5,(await copy.join())+2);console.log('done');`);
	assert.deepEqual(result.logs,['42 13 30 8','done']);
});

test('worker results and shared values have the widths of their written or inferred fields', async () => {
	const result = await run(`
		const small=await Thread.spawn<{n:u16}>(()=>{let n=0;n+=70000;return {n};}).join();
		const made=await Thread.spawn(()=>{let n=7;return {n,list:[n,2],deep:{real:7.0},text:'x'};}).join();
		const {n,list:[first],deep:{real}}=made;
		const typed=await Thread.spawn<{v:f64}>(()=>({v:7})).join(),{v}=typed;
		const late=await Thread.spawn<Promise<f64>>(async()=>{await Promise.resolve();return i32(7);}).join();
		console.log(small.n===u16(4464),small.n*2,n/2,first/2,real/2,typed.v/2,v/2,late/2);
		const shared=new Shared<{v:f64;l:f64[]}>({v:7,l:[7]}),{l}=shared.value;
		const signal=new Signal<{v:f64}>();signal.signal({v:7});
		console.log(shared.value.v/2,l[0]/2,(await signal.next()).v/2);console.log('done');`);
	assert.deepEqual(result.logs, ['true 8928 3 3 3.5 3.5 3.5 3.5', '3.5 3.5 3.5', 'done']);
});

test('nested workers use the child owner for asynchronous joins', async () => {
	const result = await run(`
		const parent=Thread.spawn(async()=>{
			const child=Thread.spawn(async()=>{await new Promise<void>(resolve=>setTimeout(resolve,2));return 6;});
			return (await child.join())*7;
		});console.log('nested',await parent.join());console.log('done');`);
	assert.deepEqual(result.logs, ['nested 42', 'done']);
});

test('leaving a manual mutex locked poisons it instead of silently exposing partial data', async () => {
	const result = await run(`
		const mutex=new Mutex();const worker=Thread.spawn(():void=>{mutex.lock();throw new Error('partial');});
		try{await worker.join();}catch(error){}
		mutex.lock();console.log('must not run');`, {fault:true});
	assert.match(result.snapshots.at(-1).failure.message,/poison/);
	assert.ok(!result.logs.includes('must not run'));
});

test('shared wrappers cannot smuggle ordinary captures beyond the bounded transfer graph', async () => {
	assert.throws(() => files.compile(`
		const shared=new Shared<int>(1);const extra:int[]=[];
		(shared as unknown as {extra:int[]}).extra=extra;
		await Thread.spawn(()=>shared.read()).join();console.log('must not run');`), /unknown is not supported|Unsafe type assertion/);
	// More than 512 entries would exceed the transfer graph limit. Reject
	// the additional wrapper property before traversing the payload.
	const result = await forceAlias(`
		function ordinary(owner:Shared<int>){const source:{extra:int[]}={extra:[]};return {...source};}
		const shared=new Shared<int>(1);const extra:int[]=[];
		for(let i=0;i<513;i++)extra.push(i);
		ordinary(shared).extra=extra;
		console.log('result',await Thread.spawn(()=>shared.read()).join());console.log('done');`,
		'ordinary', ['result 1','done']);
	assert.match(result.snapshots.at(-1).failure.message,/thread capability wrappers cannot carry additional application properties/);
	assert.deepEqual(result.logs, []);
});

test('a retained failed worker can be joined later without a premature unjoined error', async () => {
	const result = await run(`
		const worker=Thread.spawn(():void=>{throw new Error('expected failure');});
		await new Promise<void>(resolve=>setTimeout(resolve,40));
		try{await worker.join();}catch(error){console.log('handled',String(error));}
		console.log('done');`);
	assert.deepEqual(result.logs,['handled Error: expected failure','done']);
});

test('a worker can use the handle of another thread', async () => {
	const result = await run(`
		const first=Thread.spawn(()=>{while(!Thread.shouldStop())Thread.sleep(1);return 5;});
		const second=Thread.spawn(()=>{first.requestStop();return 2;});
		console.log(await second.join(),await first.join());console.log('done');`);
	assert.deepEqual(result.logs,['2 5','done']);
});

test('completed unreferenced workers are reaped during synchronous spawn loops', async () => {
	const result = await run(`
		for(let i=0;i<300;i++){Thread.spawn(()=>'x'.repeat(4096));Thread.sleep(2);}
		console.log('completed');console.log('done');`);
	assert.deepEqual(result.logs,['completed','done']);
});

test('a worker can use Thread in a program that names a priority', async () => {
	const result = await run(`
		const low=await Thread.spawn(()=>{Thread.yield();Thread.sleep(1);return 7;},{priority:Thread.Priority.low}).join();
		const nested=await Thread.spawn(async()=>await Thread.spawn(()=>Thread.shouldStop()?0:8,{priority:Thread.Priority.high}).join()).join();
		console.log(low,nested);console.log('done');`);
	assert.deepEqual(result.logs,['7 8','done']);
});

test('named priorities reach the scheduler as integers', async () => {
	const result = await run(`
		console.log('low',await Thread.spawn(()=>7,{core:1,priority:Thread.Priority.low}).join());
		console.log('normal',await Thread.spawn(()=>8,{priority:Thread.Priority.normal}).join());
		console.log('high',await Thread.spawn(()=>9,{core:0,priority:Thread.Priority.high}).join());
		console.log('done');`);
	assert.deepEqual(result.logs,['low 7','normal 8','high 9','done']);
});
