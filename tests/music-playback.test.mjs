// SilicTS Music source and pipeline ownership regressions. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import ts from 'typescript';
import {compileSource} from '../compiler/index.mjs';
import {startHost} from './network-fixtures.mjs';
const root=resolve('.');
// Transpile-only evaluation: the SilicTS native numeric casts are identities for in-range host numbers.
const numericCasts='const u8=v=>v&255,u16=v=>v&65535,u32=v=>v>>>0,usize=v=>v,i32=v=>v|0,i64=v=>v,u64=v=>v,f32=Math.fround; ';
async function helper(name){
	const source=await readFile(join(root,'examples/music',name+'.ts'),'utf8');
	const result=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}});
	return import('data:text/javascript;base64,'+Buffer.from(numericCasts+result.outputText).toString('base64'));
}
const {writeAll,finishPrefetch,readStationChunk}=await helper('playback');
const {parseWav}=await helper('sources');
function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};}

test('Music overlaps source and output work but waits for both before cleanup on either error',async()=>{
	for(const failWrite of [false,true]){
		const writing=deferred(),reading=deferred();let cleaned=false;
		const failure=new Error(failWrite?'DAC failed':'source failed');
		const pending=finishPrefetch(writing.promise,reading.promise).finally(()=>{cleaned=true;});
		const rejected=assert.rejects(pending,error=>error===failure);
		if(failWrite)writing.reject(failure);else reading.reject(failure);
		await Promise.resolve();await Promise.resolve();assert.equal(cleaned,false,'A pending owner was released early');
		if(failWrite)reading.resolve(Buffer.from([1,2]));else writing.resolve();
		await rejected;assert.equal(cleaned,true);
	}
	const writing=deferred(),reading=deferred();
	const next=Buffer.from([7,8]);const pending=finishPrefetch(writing.promise,reading.promise);
	reading.resolve(next);writing.resolve();assert.equal(await pending,next);
});

test('Music retains PCM across partial writes and rejects non-progressing drivers',async()=>{
	const blocks=[];
	await writeAll({async write(bytes){const size=Math.min(2,bytes.length);blocks.push(Buffer.from(bytes.subarray(0,size)));return size;}},Buffer.from([1,2,3,4,5,6]));
	assert.deepEqual(Buffer.concat(blocks),Buffer.from([1,2,3,4,5,6]));
	for(const count of [0,1,3,8,NaN])await assert.rejects(writeAll({async write(){return count;}},Buffer.alloc(6)),/Invalid PCM write progress/);
});

test('Music coalesces arbitrary TCP packet splits and preserves all sample bytes',async()=>{
	const input=Buffer.alloc(5000);for(let index=0;index<input.length;index++)input[index]=index%251;
	let offset=0,calls=0;
	const socket={async read(maximum,timeout){assert.equal(timeout,10000);assert.ok(maximum>0&&maximum<=4096);const count=Math.min(maximum,[1,513,7,2048][calls++%4],input.length-offset);const part=input.subarray(offset,offset+count);offset+=count;return part;}};
	const first=await readStationChunk(socket,()=>0),last=await readStationChunk(socket,()=>0),end=await readStationChunk(socket,()=>0);
	assert.equal(first.length,4096);assert.equal(last.length,904);assert.equal(end.length,0);
	assert.deepEqual(Buffer.concat([first,last]),input);
	let one=true;
	await assert.rejects(readStationChunk({async read(){if(one){one=false;return Buffer.from([1]);}return Buffer.alloc(0);}},()=>0),/during a sample/);
	let ticks=0,reads=0;
	await assert.rejects(readStationChunk({async read(){reads++;return Buffer.from([1]);}},()=>ticks++*11000000),/deadline exceeded/);
	assert.equal(reads,1,'A slow trickle must not restart the overall chunk deadline');
});

function wav(){const bytes=Buffer.alloc(44);bytes.write('RIFF');bytes.writeUInt32LE(40,4);bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);bytes.writeUInt32LE(16000,24);bytes.writeUInt32LE(32000,28);bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(4,40);return bytes;}
test('Music WAV acceptance requires whole mono16 PCM samples and valid format dimensions',()=>{
	assert.deepEqual(parseWav(wav()),{ok:true,reason:'',sampleRate:16000,dataOffset:44,dataBytes:4});
	for(const mutate of [b=>b.writeUInt32LE(3,40),b=>b.writeUInt32LE(8,16),b=>b.writeUInt16LE(4,32),b=>b.writeUInt32LE(16000,28),b=>b.writeUInt16LE(2,22)]){const bytes=wav();mutate(bytes);assert.equal(parseWav(bytes).ok,false);}

});

function referenceLevels(chunk,bands){
	const levels=[],samples=Math.floor(chunk.length/2),slice=Math.floor(samples/bands);
	for(let band=0;band<bands;band++){
		let sum=0,count=0;const start=band*slice,step=Math.max(1,Math.floor(slice/4));
		for(let index=start;index<start+slice&&count<4;index+=step){sum+=Math.abs(chunk.readInt16LE(index*2));count++;}
		levels.push(count===0?0:Math.min(100,Math.floor(sum/count/160)));
	}
	return levels;
}

test('compiled typed amplitude windows preserve samples, reuse output and accept unaligned views',{timeout:60000},async()=>{
	await mkdir(join(root,'out'),{recursive:true});const directory=await mkdtemp(join(root,'out','music-levels-test-'));
	const data=[Buffer.alloc(0),Buffer.from([255,127]),Buffer.alloc(14),Buffer.alloc(58),Buffer.alloc(4096)];
	for(let row=2;row<data.length;row++)for(let offset=0;offset<data[row].length;offset+=2)data[row].writeInt16LE(((offset*1009+row*701)%65536)-32768,offset);
	data.push(Buffer.from([0,128]),Buffer.alloc(4096));
	const source=`import {spectrumBands} from '../../examples/music/sources';
function analyze(bytes:Buffer,bands:number,unaligned:boolean):void{const levels=new Float32Array(bands);levels.fill(99);let input=bytes;if(unaligned){const storage=Buffer.alloc(bytes.length+1);bytes.copy(storage,1);input=storage.subarray(1);}spectrumBands(input,levels);console.log('LEVELS',levels.join(','));spectrumBands(Buffer.alloc(0),levels);console.log('CLEARED',levels.join(','));}
function reject(bytes:number,bands:number):void{try{spectrumBands(Buffer.alloc(bytes),new Float32Array(bands));}catch(error){console.log('INVALID',error instanceof Error);}}
const rows=${JSON.stringify(data.map(bytes=>bytes.toString('hex')))};for(const row of rows){const bytes=Buffer.from(row,'hex');for(const bands of [1,3,8]){analyze(bytes,bands,false);analyze(bytes,bands,true);}}
reject(2,0);reject(2,9);reject(1,8);reject(4098,8);console.log('DONE');`;
	const expected=[];
	for(const bytes of data)for(const bands of [1,3,8])for(const unaligned of [false,true]){expected.push('LEVELS '+referenceLevels(bytes,bands).join(','));expected.push('CLEARED '+Array(bands).fill(0).join(','));}
	expected.push('INVALID true','INVALID true','INVALID true','INVALID true','DONE');
	const input=join(directory,'app.uvm');await writeFile(input,compileSource(source,{fileName:join(directory,'main.ts'),target:'desktop'}));
	const runtime=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
	const host=startHost(runtime,[input],root);
	try{await host.waitLog(log=>log==='DONE');assert.deepEqual(host.logs,expected);}finally{await host.stop();}
});

test('compiled Music pipeline preserves overlapping operations and error cleanup',{timeout:60000},async()=>{
	await mkdir(join(root,'out'),{recursive:true});const directory=await mkdtemp(join(root,'out','music-pipeline-test-'));
	const source=`import {writeAll,finishPrefetch,readStationChunk} from '../../examples/music/playback';
function clock():number{return Date.now()*1000;}
function sleep():Promise<void>{return new Promise<void>(resolve=>setTimeout(resolve,1));}
class Writer {bytes=0;async write(pcm:Buffer):Promise<number>{await sleep();const count=Math.min(2,pcm.length);this.bytes+=count;return count;}}
class Reader {index=0;async read(bytes:number,timeout:number):Promise<Buffer>{await sleep();this.index++;if(this.index===1)return Buffer.from([1]);if(this.index===2)return Buffer.from([2,3,4]);return Buffer.alloc(0);}}
async function normal():Promise<void>{const writer=new Writer();const reader=new Reader();const next=await finishPrefetch(writeAll(writer,Buffer.alloc(6)),readStationChunk(reader,clock));console.log('PIPELINE',writer.bytes,next.length,next.readUInt32LE(0));}
let readFinished=false;async function delayedRead():Promise<Buffer>{await sleep();readFinished=true;return Buffer.alloc(0);}
async function failedWrite():Promise<void>{try{await finishPrefetch(Promise.reject(new Error('output')),delayedRead());}catch(error){console.log('READ RETIRED',readFinished,error instanceof Error);}}
let writeFinished=false;async function delayedWrite():Promise<void>{await sleep();writeFinished=true;}
async function failedRead():Promise<void>{try{await finishPrefetch(delayedWrite(),Promise.reject(new Error('source')));}catch(error){console.log('WRITE RETIRED',writeFinished,error instanceof Error);}}
await normal();await failedWrite();await failedRead();console.log('DONE');`;
	const input=join(directory,'app.uvm');await writeFile(input,compileSource(source,{fileName:join(directory,'main.ts'),target:'desktop'}));
	const runtime=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
	const host=startHost(runtime,[input],root);
	try{await host.waitLog(log=>log==='DONE');assert.deepEqual(host.logs,['PIPELINE 6 4 67305985','READ RETIRED true true','WRITE RETIRED true true','DONE']);}finally{await host.stop();}
});

// A full native queue can time out while paused. A resume delivered just before
// the rejection must not discard the same unaccepted encoded block or EOF.
test('Music compressed feed preserves bytes across pause/resume timeout races',async()=>{
	const source=await readFile(join(root,'examples/music/compressed.ts'),'utf8');
	const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
	const exports={};new Function('require','exports',js)(()=>({}),exports);
	const control={paused:false,stopped:false,pauseEpoch:0};
	const chunks=[Buffer.from([1,2,3,4,5]),Buffer.alloc(0)],accepted=[];
	let writes=0,finishes=0;
	const decoder={async write(bytes){
		if(writes++===0){control.pauseEpoch+=2;throw new Error('ETIMEDOUT: paused queue');}
		const count=Math.min(2,bytes.length);accepted.push(Buffer.from(bytes.subarray(0,count)));return count;
	},async finish(){if(finishes++===0){control.pauseEpoch+=2;throw new Error('ETIMEDOUT: paused EOF');}}};
	await exports.feed({async read(){return chunks.shift();}},decoder,control);
	assert.deepEqual(Buffer.concat(accepted),Buffer.from([1,2,3,4,5]));assert.equal(finishes,2);
	await assert.rejects(exports.feed({async read(){return Buffer.from([7]);}},
		{async write(){throw new Error('ETIMEDOUT: genuine stalled sink');}},control),/genuine stalled sink/);
	control.stopped=true;let reads=0;
	await exports.feed({async read(){reads++;}},decoder,control);assert.equal(reads,0);
});


async function compressedFeed(schedule=setTimeout){
 const source=await readFile(join(root,'examples/music/compressed.ts'),'utf8');
 const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
 const exports={};new Function('require','exports','setTimeout',js)(()=>({}),exports,schedule);return exports.feed;
}
const turn=()=>new Promise(resolve=>setImmediate(resolve));
test('unpaused encoded feed reaches real I/O without readiness microtasks',async()=>{
 const feed=await compressedFeed(),first=deferred(),writing=deferred(),events=[];
 const control={paused:false,stopped:false,pauseEpoch:0};let reads=0;
 const pending=feed({read(){events.push('read '+(++reads));return reads===1?first.promise:Promise.resolve(Buffer.alloc(0));},async close(){assert.fail('No read remains pending');}},
  {write(bytes){events.push('write');assert.deepEqual(bytes,Buffer.from([1,2]));return writing.promise;},async finish(){events.push('finish');}},control);
 assert.deepEqual(events,['read 1'],'the first operation should start in the async function synchronous prefix');
 first.resolve(Buffer.from([1,2]));queueMicrotask(()=>events.push('checkpoint'));await turn();
 assert.deepEqual(events,['read 1','read 2','write','checkpoint'],'lookahead and output should start in the source completion turn');
 writing.resolve(2);await pending;assert.equal(events.at(-1),'finish');
});

test('encoded readiness rechecks a queued re-pause and stop before starting I/O',async()=>{
 const timers=[],feed=await compressedFeed((callback,milliseconds)=>{assert.equal(milliseconds,50);timers.push(callback);return timers.length;});
 const control={paused:true,stopped:false,pauseEpoch:0};let operations=0;
 const pending=feed({async read(){operations++;return Buffer.alloc(0);},async close(){operations++;}},
  {async write(){operations++;return 1;},async finish(){operations++;}},control);
 assert.equal(timers.length,1);assert.equal(operations,0);
 control.paused=false;timers[0]();queueMicrotask(()=>{control.paused=true;control.pauseEpoch+=2;});await turn();
 assert.equal(operations,0,'re-pause between waiter completion and feed resumption must block the initial read');
 assert.equal(timers.length,2);
 control.stopped=true;timers[1]();await pending;assert.equal(operations,0,'stop while paused must start no read, write or finish');
});

test('encoded lookahead overlaps exactly one read with partial output and preserves fragmented bytes',async()=>{
 const feed=await compressedFeed(),gate=deferred(),writing=deferred();
 const control={paused:false,stopped:false,pauseEpoch:0};let reads=0,writes=0,finished=0;
 const chunks=[Buffer.from([1,2,3]),Buffer.from([4]),Buffer.from([5,6]),Buffer.alloc(0)],accepted=[];
 const reader={async read(){return chunks[reads++];},async close(){assert.fail('Successful feed must leave source cleanup to caller');}};
 const decoder={async write(bytes){if(writes++===0){writing.resolve();await gate.promise;}const n=Math.min(2,bytes.length);accepted.push(Buffer.from(bytes.subarray(0,n)));return n;},async finish(){finished++;}};
 const pending=feed(reader,decoder,control);await writing.promise;await turn();
 assert.equal(reads,2,'Read one next chunk while current output is pending');
 gate.resolve();await pending;
 assert.deepEqual(Buffer.concat(accepted),Buffer.from([1,2,3,4,5,6]));assert.equal(reads,4);assert.equal(finished,1);
 await assert.rejects(feed({async read(){return Buffer.alloc(4097);}},decoder,control),/4096-byte chunk limit/);
});
test('encoded source rejection is observed immediately and retires the current write before surfacing',async()=>{
 const feed=await compressedFeed(),gate=deferred(),writing=deferred(),failure=new Error('source failed');let reads=0,done=false;
 const control={paused:false,stopped:false,pauseEpoch:0};
 const pending=feed({async read(){if(reads++===0)return Buffer.from([1]);throw failure;},async close(){}},
  {async write(bytes){writing.resolve();await gate.promise;return bytes.length;},async finish(){assert.fail('EOF must not run after source failure');}},control).finally(()=>{done=true;});
 const rejected=assert.rejects(pending,error=>error===failure);await writing.promise;await turn();assert.equal(done,false);
 gate.resolve();await rejected;
});
test('encoded output failure cancels and retires pending source ownership before returning',async()=>{
 const feed=await compressedFeed(),input=deferred(),failure=new Error('speaker failed');let reads=0,closed=0,retired=false;
 const reader={async read(){if(reads++===0)return Buffer.from([1]);try{return await input.promise;}finally{retired=true;}},
  async close(){closed++;input.reject(new Error('cancelled source'));}};
 await assert.rejects(feed(reader,{async write(){throw failure;}},{paused:false,stopped:false,pauseEpoch:0}),error=>error===failure);
 assert.equal(reads,2);assert.equal(closed,1);assert.equal(retired,true);
});
test('encoded lookahead starts no new reads while paused and cancellation retires pending work',async()=>{
 const feed=await compressedFeed(),gate=deferred(),writing=deferred();let reads=0,writes=0;
 const control={paused:true,stopped:false,pauseEpoch:0};
 const pending=feed({async read(){reads++;return reads<=2?Buffer.from([reads]):Buffer.alloc(0);},async close(){}},
  {async write(bytes){if(writes++===0){writing.resolve();await gate.promise;}return bytes.length;},async finish(){}},control);
 await turn();assert.equal(reads,0);control.paused=false;await writing.promise;
 assert.equal(reads,2);control.paused=true;control.pauseEpoch++;gate.resolve();await turn();assert.equal(reads,2);
 control.paused=false;control.pauseEpoch++;await pending;assert.equal(reads,3);
 const input=deferred(),output=deferred(),started=deferred();let calls=0,retired=false,closes=0;
 const cancelled={paused:false,stopped:false,pauseEpoch:0};
 const stopping=feed({async read(){if(calls++===0)return Buffer.from([7]);try{return await input.promise;}finally{retired=true;}},
  async close(){closes++;input.reject(new Error('source cancelled'));}},
  {async write(){started.resolve();return await output.promise;},async finish(){assert.fail('Stopped feed must not finish');}},cancelled);
 await started.promise;cancelled.stopped=true;output.reject(new Error('sink cancelled'));await stopping;
 assert.equal(retired,true);assert.equal(closes,1);assert.equal(calls,2);
});
test('compiled encoded lookahead preserves fragmented order and EOF', {timeout:60000},async()=>{
 await mkdir(join(root,'out'),{recursive:true});const directory=await mkdtemp(join(root,'out','encoded-feed-'));
 const source=`import {feed} from '../../examples/music/compressed';
 import type {EncodedAudio} from '../../examples/music/compressed';
 function sleep():Promise<void>{return new Promise<void>(resolve=>setTimeout(resolve,1));}
 class Reader{count=0;closed=false;async read():Promise<Buffer>{await sleep();this.count++;return this.count<4?Buffer.from([this.count,this.count+10]):Buffer.alloc(0);}async close():Promise<void>{this.closed=true;}}
 class Sink{bytes=Buffer.alloc(0);ended=false;async write(bytes:Buffer):Promise<number>{await sleep();this.bytes=Buffer.concat([this.bytes,bytes.subarray(0,1)]);return 1;}async finish():Promise<void>{this.ended=true;}}
 const reader=new Reader();const sink=new Sink();await feed(reader,sink as unknown as EncodedAudio,{paused:false,stopped:false,pauseEpoch:0});console.log('ENCODED',sink.bytes.toString('hex'),reader.count,sink.ended);console.log('DONE');`;
 const input=join(directory,'app.uvm');await writeFile(input,compileSource(source,{fileName:join(directory,'main.ts'),target:'desktop'}));
 const runtime=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
 const host=startHost(runtime,[input],root);try{await host.waitLog(log=>log==='DONE');assert.deepEqual(host.logs,['ENCODED 010b020c030d 4 true','DONE']);}finally{await host.stop();}
});


async function fileReaderFor(file){
 const source=await readFile(join(root,'examples/music/compressed.ts'),'utf8');
 const js=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
 const exports={};new Function('require','exports',js)(name=>name==='@silicts/fs/promises'?{async open(){return file;}}:{},exports);
 return await exports.fileReader('/sd/music/test.mp3');
}
for(const failedRead of [false,true])test(`encoded file close retires ${failedRead?'failed':'successful'} pending reads before releasing the handle`,async()=>{
 const input=deferred(),events=[];let busy=false,closes=0;
 const source=await fileReaderFor({async read(maximum){assert.equal(maximum,4096);busy=true;try{return await input.promise;}finally{busy=false;events.push('read retired');}},
  async close(){assert.equal(busy,false,'Filesystem close would reject EBUSY');closes++;events.push('closed');}});
 const reading=source.read();const readOutcome=reading.then(bytes=>bytes,error=>error);
 const closing=source.close(),alsoClosing=source.close();await turn();assert.equal(closes,0);
 await assert.rejects(source.read(),/closing/);
 const failure=new Error('file read failed');if(failedRead)input.reject(failure);else input.resolve(Buffer.from([3]));
 const outcome=await readOutcome;await closing;await alsoClosing;
 if(failedRead)assert.equal(outcome,failure);else assert.deepEqual(outcome,Buffer.from([3]));
 assert.deepEqual(events,['read retired','closed']);assert.equal(closes,1);
 await source.close();assert.equal(closes,1);
});
test('encoded file cleanup can retry a failed close while continuing to reject new reads',async()=>{
 let attempts=0;
 const source=await fileReaderFor({async read(){return Buffer.alloc(0);},async close(){if(attempts++===0)throw new Error('close failed');}});
 await assert.rejects(source.close(),/close failed/);await assert.rejects(source.read(),/closing/);
 await source.close();await source.close();assert.equal(attempts,2);
});
