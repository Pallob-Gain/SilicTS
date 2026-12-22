// SilicTS Video source, package and bounded MJPEG regressions. No license selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {compileSource} from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
const root=resolve(import.meta.dirname,'..');
const directory=mkdtempSync(join(root,'out/video-test-'));
const imports=`import{View,render}from'@silicts/ui';import{Video,Canvas}from'@silicts/widgets';import{createVideoRef,type VideoElement}from'@silicts/video';import{createCanvasRef}from'@silicts/canvas';import{createDisplay}from'@silicts/display';`;
const compile=body=>compileSource(imports+body,{fileName:join(directory,'main.tsx'),target:'desktop'});
test('Video compiles a static surface and real opaque ref, reset invalidates/reacquires',()=>{
 const data=compile(`const ref=createVideoRef();function App(){return <View><Video ref={ref} width={320} height={240}/></View>;}console.log('BEFORE',ref.current===null);render(App,{display:createDisplay()});console.log('VIDEO',ref.current!.width,ref.current!.height);`);
 assert.equal(data.toString('ascii',0,4),CURRENT_PACKAGE_MAGIC);const file=join(directory,'app.uvm');writeFileSync(file,data);
 const result=spawnSync(resolve(root,process.env.CARGO_TARGET_DIR??'target','debug/uvm-runtime.exe'),[file],{encoding:'latin1',input:'reset\nquit\n',timeout:20000,windowsHide:true});
 assert.equal(result.status,0,result.stderr);const snapshots=decodeOutput(result.stdout);assert.equal(snapshots.length,2);for(const snapshot of snapshots){assert.equal(snapshot.faulted,false,JSON.stringify(snapshot.failure));assert.deepEqual(snapshot.logs,['BEFORE true','VIDEO 320 240']);assert.equal(snapshot.widgets[1].kind,'Video');}
});
test('Video rejects incorrect refs, multiple surfaces and oversized geometry',()=>{
 for(const children of ['<Video ref={ref} width={641} height={240}/>','<Video ref={ref} width={320} height={240}/><Video ref={other} width={320} height={240}/>','<Video ref={canvas} width={320} height={240}/>','<Canvas ref={ref}/>'])assert.throws(()=>compile(`const ref=createVideoRef();const other=createVideoRef();const canvas=createCanvasRef();function App(){return <View>${children}</View>;}render(App,{display:createDisplay()});`));
});

// Exercise real native framing through compiled bytecode; Rust tests cover all byte boundaries.
test('MJPEG native framer runs through compiled SDK',()=>{
 const data=compile(`import { playMjpeg } from '@silicts/video/mjpeg'; const packet=Buffer.from([255,216,255,224,0,6,42,255,217,42,255,218,0,2,12,255,0,1,255,208,1,255,217]);let offset=0;let shown=0;const surface:VideoElement={width:32,height:16,async presentJpeg(bytes:Buffer):Promise<void>{console.log('FRAME',bytes.equals(packet));shown++;}};const source={async read(count:int):Promise<Buffer>{const part=packet.subarray(offset,offset+5);offset+=part.length;return part;}};console.log('FRAMES',await playMjpeg(surface,source));const ref=createVideoRef();function App(){return <View><Video ref={ref} width={32} height={16}/></View>;}render(App,{display:createDisplay()});try{await ref.current!.presentJpeg(packet);}catch(error){if(error instanceof Error)console.log('HOST',error.message);}`);
 const file=join(directory,'scan.uvm');writeFileSync(file,data);const result=spawnSync(resolve(root,process.env.CARGO_TARGET_DIR??'target','debug/uvm-runtime.exe'),[file],{encoding:'latin1',input:'snapshot\nsnapshot\nquit\n',timeout:20000,windowsHide:true});assert.equal(result.status,0,result.stderr);const states=decodeOutput(result.stdout);for(const snapshot of states)assert.equal(snapshot.faulted,false,JSON.stringify(snapshot.failure));assert.ok(states.some(s=>s.logs.includes('FRAME true')&&s.logs.includes('FRAMES 1')));assert.ok(states.some(s=>s.logs.some(line=>line.startsWith('HOST ENOTSUP:'))));
});


test('MJPEG parse and presentation errors close the native framer for the next playback',()=>{
 const data=compile(`import { playMjpeg } from '@silicts/video/mjpeg';const packet=Buffer.from([255,216,255,217]);const broken=Buffer.from([255,216,255,224,0,1]);let reads=0;const source={async read(count:int):Promise<Buffer>{reads++;return reads===1?broken:Buffer.alloc(0);}};const surface:VideoElement={width:1,height:1,async presentJpeg(bytes:Buffer):Promise<void>{}};try{await playMjpeg(surface,source);}catch(error){console.log('PARSE',error instanceof Error);}let sent=false;const valid={async read(count:int):Promise<Buffer>{if(sent)return Buffer.alloc(0);sent=true;return packet;}};console.log('RECOVER',await playMjpeg(surface,valid));sent=false;const failing:VideoElement={width:1,height:1,async presentJpeg(bytes:Buffer):Promise<void>{throw new Error('sink failure');}};try{await playMjpeg(failing,valid);}catch(error){console.log('SINK',error instanceof Error);}sent=false;console.log('REOPEN',await playMjpeg(surface,valid));`);
 const file=join(directory,'cleanup.uvm');writeFileSync(file,data);const result=spawnSync(resolve(root,process.env.CARGO_TARGET_DIR??'target','debug/uvm-runtime.exe'),[file],{encoding:'latin1',input:'snapshot\nsnapshot\nquit\n',timeout:20000,windowsHide:true});assert.equal(result.status,0,result.stderr);const states=decodeOutput(result.stdout);for(const snapshot of states)assert.equal(snapshot.faulted,false,JSON.stringify(snapshot.failure));const logs=states.flatMap(s=>s.logs);for(const line of ['PARSE true','RECOVER 1','SINK true','REOPEN 1'])assert.ok(logs.includes(line),logs.join('\n'));
});
