// SilicTS compressed-audio SDK ownership and reachability. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {compileSource} from '../compiler/index.mjs';
import {startHost} from './network-fixtures.mjs';
const root=resolve('.');
const runtime=resolve(root,process.env.CARGO_TARGET_DIR??'target','debug/uvm-runtime'+(process.platform==='win32'?'.exe':''));
async function run(source,expected){
	await mkdir(join(root,'out'),{recursive:true});
	const directory=await mkdtemp(join(root,'out/audio-decode-test-'));
	const input=join(directory,'app.uvm');
	await writeFile(input,compileSource(source,{fileName:join(directory,'main.ts'),target:'ES3C28P'}));
	const host=startHost(runtime,[input],root);
	try{await host.waitLog(log=>log==='DONE');assert.deepEqual(host.logs,expected);}finally{await host.stop();}
}
for(const codec of ['mp3','aac']){
	test(`${codec} is separately reachable and unused imports cost no decoder`,()=>{
		const options={fileName:join(root,'out/codec-import.ts'),target:'ES3C28P'};
		const unused=compileSource(`import {open} from '@silicts/audio/${codec}'; console.log('plain');`,options);
		assert.equal(unused.includes(Buffer.from('silicts.audio.')),false);
		const used=compileSource(`import {open} from '@silicts/audio/${codec}';const decoder=await open();await decoder.close();`,options);
		assert.ok(used.includes(Buffer.from(`silicts.audio.${codec}.open`)));
		assert.equal(used.includes(Buffer.from(`silicts.audio.${codec==='mp3'?'aac':'mp3'}.open`)),false);
	});
	test(`${codec} async sink model validates ownership, EOF, close and reopen`,{timeout:60000},async()=>{
		await run(`import {open} from '@silicts/audio/${codec}';
import type {EncodedAudio} from '@silicts/audio/${codec}';
async function reject<T>(label:string,operation:Promise<T>):Promise<void>{try{await operation;console.log('BAD');}catch(error){console.log(label,error instanceof Error);}}
async function first(decoder:EncodedAudio):Promise<void>{console.log('SIMULATED',decoder.simulated);
await reject('EXCLUSIVE',open());await reject('EMPTY',decoder.write(Buffer.alloc(0)));await reject('BIG',decoder.write(Buffer.alloc(4097)));
console.log('ODD',await decoder.write(Buffer.from([1,2,3])));
console.log('BYTES',(await decoder.info()).encodedBytes);await decoder.pause(true);console.log('PAUSED',(await decoder.info()).state);
}
async function second(decoder:EncodedAudio):Promise<void>{await decoder.pause(false);await decoder.setVolume(5);await decoder.finish();console.log('EOF',(await decoder.info()).state);
await reject('AFTER EOF',decoder.write(Buffer.from([4])));await decoder.close();await decoder.close();
await reject('CLOSED',decoder.info());const next=await open();await next.close();}
const decoder=await open({volume:30});await first(decoder);await second(decoder);console.log('DONE');`,
['SIMULATED true','EXCLUSIVE true','EMPTY true','BIG true','ODD 3','BYTES 3','PAUSED paused','EOF ended','AFTER EOF true','CLOSED true','DONE']);
	});
}
test('closing decoder cancels an unpublished write and rejects concurrent writes',{timeout:60000},async()=>{
	await run(`import {open} from '@silicts/audio/mp3';
const decoder=await open();const pending=decoder.write(Buffer.from([1,2,3])).then(()=>false,()=>true);
try{await decoder.write(Buffer.from([4]));}catch(error){console.log('BUSY',error instanceof Error);}
await decoder.close();console.log('CANCELLED',await pending);const next=await open();await next.close();console.log('DONE');`,['BUSY true','CANCELLED true','DONE']);
});
