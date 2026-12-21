// SilicTS compiled audio SDK conformance. Project license not selected.
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { startHost } from './network-fixtures.mjs';
import { packageSections } from './package-sections.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
const options = { fileName: join(root, 'out', 'audio-test.ts'), target: 'ES3C28P' };
async function fixture(source) {
 await mkdir(join(root, 'out'), { recursive: true });
 const directory = await mkdtemp(join(root, 'out', 'audio-test-'));
 const input = join(directory, 'app.uvm');
 const binary = compileSource(source, { ...options, fileName: join(directory, 'main.ts') });
 await writeFile(input, binary);
 return { directory, input, binary };
}
const source = `import {open} from '@silicts/audio';
const device=await open();console.log('FORMAT',device.sampleRate,device.channels,device.simulated);
const pcm=await device.read(64);console.log('PCM',pcm.length,pcm.readInt16LE(0),pcm.readInt16LE(62));
pcm.writeInt16LE(-1234,0);pcm.writeInt16LE(32767,62);console.log('WRITE',await device.write(pcm));
await device.drain();console.log('DRAINED');await device.setVolume(75);await device.close();await device.close();
try {await device.read(2);} catch(error) {console.log('CLOSED',error instanceof Error);}
const next=await open({sampleRate:48000,volume:0});console.log('NEXT',next.sampleRate,await next.write(Buffer.alloc(2)));await next.close();console.log('DONE');`;
const logs = ['FORMAT 16000 1 true', 'PCM 64 0 0', 'WRITE 64', 'DRAINED', 'CLOSED true', 'NEXT 48000 2', 'DONE'];
const closeSource = `import {open} from '@silicts/audio';
async function rejected<T>(label:string,pending:Promise<T>):Promise<void>{try{await pending;console.log('BAD',label);}catch(error){console.log(label,error instanceof Error);}}
const device=await open();
const reading=device.read(4096).then(()=>false,error=>error instanceof Error);
const closing=device.close();
await rejected('CLOSING',device.read(2));await rejected('DUPLICATE',device.close());
console.log('READ CANCELLED',await reading);await closing;await device.close();
const next=await open();const writing=next.write(Buffer.alloc(4096)).then(()=>false,error=>error instanceof Error);
await next.close();console.log('WRITE CANCELLED',await writing);
const draining=await open();const pendingDrain=draining.drain().then(()=>false,error=>error instanceof Error);await draining.close();console.log('DRAIN CANCELLED',await pendingDrain);
const final=await open();await final.setOutputGain(12);console.log('RECOVERED',(await final.read(2)).length);await final.close();console.log('DONE');`;
const closeLogs=['CLOSING true','DUPLICATE true','READ CANCELLED true','WRITE CANCELLED true','DRAIN CANCELLED true','RECOVERED 2','DONE'];


test('audio links only reachable operations and preserves opaque handles', () => {
 for (const unused of [`import {open} from '@silicts/audio';console.log('plain');`, `import {open} from '@silicts/audio';async function unused(){await open();}console.log('plain');`]) {
  const binary=compileSource(unused,options);
  assert.equal(binary.includes(Buffer.from('silicts.audio.')),false);
  assert.equal(binary.readUInt16LE(4),CURRENT_PACKAGE_VERSION);
  assert.equal(binary.readUInt8(packageSections(binary).boardPolicy),3);
 }
 assert.throws(()=>compileSource(`import {audioRead} from '../sdk/audio/native';import type {NativeAudioHandle} from '../sdk/audio/types';await audioRead(1 as unknown as NativeAudioHandle,2,1);`,options),/a genuine sdk:audioHandle value is required/);
});

test('audio PCM buffers and device lifecycle work through compiled SDK modules',{timeout:60000},async()=>{
 const {input,binary}=await fixture(source);
 assert.ok(!binary.includes(Buffer.from('silicts.audio.stream.open')));
 // Numeric option records select v34; audio policy/section isolation stays intact.
 assert.equal(binary.subarray(0,4).toString(),CURRENT_PACKAGE_MAGIC);
 const sections=packageSections(binary);
 assert.equal(binary.readUInt8(sections.boardPolicy),3);
 assert.equal(binary.readUInt16LE(sections.fonts),0);
 assert.equal(binary.readUInt8(sections.audio),1);
 assert.equal(binary.readUInt16LE(sections.widgets),0);
 assert.ok(!binary.includes(Buffer.from('silicts.wifi.')));
 const host=startHost(runtime,[input],root);
 try {await host.waitLog(log=>log==='DONE');assert.deepEqual(host.logs,logs);}
 finally {await host.stop();}
});

test('audio stream accepts volume during a write and a write during volume, with one operation per lane',{timeout:60000},async()=>{
 const {input,binary}=await fixture(`import {openStream} from '@silicts/audio';
const device=await openStream({sampleRate:16000,volume:0});
const pcm=Buffer.alloc(4096);
const writing=device.write(pcm);
const setting=device.setVolume(25);
try {await device.write(pcm);console.log('BAD duplicate');}catch(error){console.log('BUSY',error instanceof Error);}
await setting;
console.log('WROTE',await writing);
const muting=device.setVolume(0);
const next=device.write(pcm);
await muting;
console.log('NEXT',await next);
await device.drain();
console.log('READ',(await device.read(16)).length);
await device.close();
console.log('DONE');`);
 assert.ok(binary.includes(Buffer.from('silicts.audio.stream.open')));
 assert.ok(!binary.includes(Buffer.from('silicts.audio.open')));
 const host=startHost(runtime,[input],root);
 try {await host.waitLog(log=>log==='DONE');assert.deepEqual(host.logs,['BUSY true','WROTE 4096','NEXT 4096','READ 16','DONE']);}
 finally {await host.stop();}
});

test('audio rejects invalid sample rates and channel counts before acquiring a device',()=>{
 for (const property of ['sampleRate:12345 as 16000','channels:2 as 1']) {
  assert.throws(()=>compileSource(`import {open} from '@silicts/audio'; await open({${property}});`,options), /Unsafe type assertion|is not assignable/);
 }
});

test('audio validation and exclusive operations reject errors without losing the device',{timeout:60000},async()=>{
 const {input}=await fixture(`import {open} from '@silicts/audio';import type {AudioDevice} from '@silicts/audio';
async function rejected<T>(label:string,pending:Promise<T>):Promise<void>{try{await pending;console.log('BAD',label);}catch(error){console.log(label,error instanceof Error);}}
async function validateDrain(device:AudioDevice):Promise<void>{
await rejected('DRAINZERO',device.drain(0));await rejected('DRAINLARGE',device.drain(60001));await rejected('DRAINFRACTION',device.drain(1.5));
const drain=device.drain();await rejected('DRAINBUSY',device.write(Buffer.alloc(2)));await drain;
}
async function validateGain(device:AudioDevice):Promise<void>{
await rejected('GAIN',device.setOutputGain(25));await rejected('GAINFRACTION',device.setOutputGain(0.5));await rejected('GAINNEGATIVE',device.setOutputGain(-1));
}
async function validateFractions(device:AudioDevice):Promise<void>{
await rejected('READFRACTION',device.read(2.5));
await rejected('READTIME',device.read(2,1.5));
await rejected('WRITETIME',device.write(Buffer.alloc(2),1.5));
await rejected('VOLUMEFRACTION',device.setVolume(f64(3.000000001)));
}
await rejected('VOLUME',open({volume:1.5}));
const device=await open();await rejected('EXCLUSIVE',open());
await rejected('ODD',device.read(3));await rejected('ZERO',device.read(0));await rejected('LARGE',device.read(4098));
await rejected('TIMEOUT',device.read(2,0));await rejected('VOLUME2',device.setVolume(101));await validateGain(device);await validateFractions(device);
await rejected('WRITEODD',device.write(Buffer.alloc(3)));
await validateDrain(device);
const pending=device.read(2);await rejected('BUSY',device.drain());await pending;

console.log('RECOVERED',(await device.read(2)).length);await device.close();console.log('DONE');`);
 const host=startHost(runtime,[input],root);
 try {await host.waitLog(log=>log==='DONE');assert.deepEqual(host.logs,['VOLUME true','EXCLUSIVE true','ODD true','ZERO true','LARGE true','TIMEOUT true','VOLUME2 true','GAIN true','GAINFRACTION true','GAINNEGATIVE true','READFRACTION true','READTIME true','WRITETIME true','VOLUMEFRACTION true','WRITEODD true','DRAINZERO true','DRAINLARGE true','DRAINFRACTION true','DRAINBUSY true','BUSY true','RECOVERED 2','DONE']);}
 finally {await host.stop();}
});

test('audio close cancels pending PCM and blocks new operations while closing',{timeout:60000},async()=>{
 const {input}=await fixture(closeSource);
 const host=startHost(runtime,[input],root);
 try {await host.waitLog(log=>log==='DONE');assert.deepEqual(host.logs,closeLogs);}
 finally {await host.stop();}
});

test('audio reset releases the prior device and cancels its pending continuation',{timeout:60000},async()=>{
 const {input}=await fixture(`import {open} from '@silicts/audio';const device=await open();await device.read(2);console.log('READY');await new Promise<void>(resolve=>setTimeout(resolve,60000));await device.close();console.log('BAD old continuation');`);
 const host=startHost(runtime,[input],root);
 try {await host.waitLog(log=>log==='READY');const offset=host.logs.length;host.child.stdin.write('reset\n');await host.waitLog(log=>log==='READY',offset);assert.ok(!host.logs.includes('BAD old continuation'));}
 finally {await host.stop();}
});

let clang,missing;try{clang=findClang();}catch(error){missing=error.message;}
test('LLVM O0/O2 audio SDK results match the simulator',{skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false,timeout:600000},async()=>{
 assert.ok(clang,missing);const {directory,input}=await fixture("import {open} from '@silicts/audio';\nasync function lifecycle():Promise<void>{"+source.replace("import {open} from '@silicts/audio';",'').replace("console.log('DONE');","console.log('LIFECYCLE DONE');")+"}\nasync function closingLifecycle():Promise<void>{"+closeSource.replace("import {open} from '@silicts/audio';",'')+"}\nawait lifecycle();await closingLifecycle();");
 for(const opt of ['0','2']) {
  const result=await buildAot({input,clang,opt,output:join(directory,`audio-${opt}${process.platform==='win32'?'.exe':'.native'}`)},{build:opt==='0',quiet:true});
  const host=startHost(result.output,[],root);
  try {await host.waitLog(log=>log==='DONE');assert.deepEqual(host.logs,[...logs.slice(0,-1),'LIFECYCLE DONE',...closeLogs]);}
  finally {await host.stop();}
 }
});
