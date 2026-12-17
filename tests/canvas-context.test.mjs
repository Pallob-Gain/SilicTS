// SilicTS Canvas refs, SDK semantics and compiler integration. Project license not selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildAot, findClang } from '../tools/aot.mjs';
import { compileSource } from '../compiler/index.mjs';
import { BindingRegistry } from '../compiler/bindings.mjs';
import { NATIVE_BINDINGS } from '../sdk/canvas/bindings.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
const root = resolve(import.meta.dirname, '..');
mkdirSync(join(root, 'out'), { recursive: true });
const directory = mkdtempSync(join(root, 'out', 'canvas-context-test-'));
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let sequence = 0;
const imports = `import {createCanvasRef,createRef} from '@silicts/canvas';
import type {CanvasElement,CanvasRef} from '@silicts/canvas';
import {Canvas} from '@silicts/widgets';import {View,Button,Text,render,state} from '@silicts/ui';
import {createDisplay} from '@silicts/display';`;
function compile(body) { return compileSource(imports + body, {fileName:join(directory,'main.tsx'),target:'desktop'}); }
function run(body,commands=[],expectedExit=0) {
 const binary=compile(body), file=join(directory,`${sequence++}.uvm`);writeFileSync(file,binary);
 const result=spawnSync(runtime,[file],{cwd:root,encoding:'latin1',windowsHide:true,timeout:20000,input:Buffer.from([...commands,'quit',''].join('\n')),maxBuffer:8*1024*1024});
 assert.equal(result.error,undefined);assert.equal(result.status,expectedExit,result.stderr);
 return decodeOutput(result.stdout);
}
const setup=`const ref=createCanvasRef();function App(){return <View><Canvas ref={ref} width={120} height={80}/></View>;}const display=createDisplay();`;
test('Canvas ref attaches at render, caches context and publishes native records',()=>{
 const snapshots=run(setup+`console.log('BEFORE',ref.current===null);render(App,{display});
 const canvas=ref.current!;const ctx=canvas.getContext('2d')!;
 console.log('SIZE',canvas.width,canvas.height,ctx===canvas.getContext('2d'),canvas.getContext('webgl')===null);
 ctx.fillStyle='#f008';ctx.fillRect(.25,2,30,40);ctx.save();ctx.globalAlpha=.5;ctx.lineWidth=4;ctx.restore();
 console.log('STATE',ctx.globalAlpha,ctx.lineWidth,ctx.fillStyle,ctx.isContextLost());`,['reset']);
 for(const snapshot of snapshots){assert.equal(snapshot.faulted,false,JSON.stringify(snapshot.failure));
 assert.deepEqual(snapshot.logs,['BEFORE true','SIZE 120 80 true true','STATE 1 1 #f008 false']);
 const commands=snapshot.widgets[1].value.commands;assert.equal(commands[0].color,0xff0000);assert.ok(Math.abs(commands[0].args[0]-136/255)<1e-6);assert.equal(commands[1].args[0],.25);}
 // Canvas context scalar state now uses the v34 packed-record representation.
 assert.equal(compile(setup+'render(App,{display});').toString('ascii',0,4),CURRENT_PACKAGE_MAGIC);
});
test('Canvas refs forward through static child components and callbacks',()=>{
 const snapshots=run(`const ref=createRef();
 function Child(props:{surface:CanvasRef}){return <Canvas ref={props.surface} style={{width:50,height:60}}/>;}
 function App(){return <View><Child surface={ref}/><Button onClick={()=>ref.current!.getContext('2d')!.fillRect(1,2,3,4)}>Draw</Button></View>;}
 const display=createDisplay();render(App,{display});`,['click 2','snapshot']);
 assert.equal(snapshots[1].faulted,false,JSON.stringify(snapshots[1].failure));
 assert.equal(snapshots[1].widgets[1].config.width,50);assert.equal(snapshots[1].widgets[1].value.commands[0].opcode,11);
 assert.deepEqual(snapshots[2].widgets[1].value,snapshots[1].widgets[1].value);
});
test('Canvas rejects ambiguous refs, forged refs, data mixing and oversized bitmap',()=>{
 for(const children of ['<Canvas ref={ref}/><Canvas ref={ref}/>','<Canvas ref={ref} data={[[0,0,0,0,0,0,0,0]]}/>','<Canvas ref={ref} width={1024} height={1024}/>','<Canvas ref={{current:null}}/>']){
 assert.throws(()=>compile(`const ref=createCanvasRef();function App(){return <View>${children}</View>;}const display=createDisplay();render(App,{display});`),/Canvas|ref|pixels|never/);
 }
 assert.throws(()=>compile(`function App(){const ref=createCanvasRef();return <View><Canvas ref={ref}/></View>;}const display=createDisplay();render(App,{display});`),/state|component|ref/i);
});
test('Canvas drawing is forbidden in pure reactive bindings',()=>{
 assert.throws(()=>compile(`const ref=createCanvasRef();function draw(){ref.current!.getContext('2d')!.fillRect(0,0,1,1);return 'bad';}
 function App(){return <View><Canvas ref={ref}/><Text>{draw()}</Text></View>;}const display=createDisplay();render(App,{display});`),/pure|effect|binding|mutable/i);
});
test('Canvas context covers paths, transforms, alpha, clip, reset and bounded errors',()=>{
 const snapshot=run(setup+`render(App,{display});const c=ref.current!.getContext('2d')!;
 function paths(){c.beginPath();c.moveTo(1,2);c.lineTo(3,4);c.quadraticCurveTo(1,2,3,4);c.bezierCurveTo(1,2,3,4,5,6);c.arc(10,10,5,0,3,true);c.ellipse(10,10,5,4,.2,0,3);c.closePath();c.fill('evenodd');c.stroke();}
 function matrix(){c.save();c.translate(2,3);c.scale(2,2);c.rotate(.5);c.transform(1,0,0,1,2,3);c.setTransform(1,0,0,1,0,0);c.clip();c.clearRect(0,0,20,20);c.restore();c.resetTransform();}
 paths();matrix();c.roundRect(1,1,20,20,3);c.fillStyle='rgba(10,20,30,0.5)';c.strokeStyle='orange';c.lineCap='round';c.lineJoin='bevel';c.miterLimit=3;c.strokeRect(0,0,10,10);c.reset();
 function report(ctx:import('@silicts/canvas').CanvasRenderingContext2D){
  console.log(ctx.fillStyle,ctx.strokeStyle,ctx.globalAlpha,ctx.lineWidth,ctx.lineCap,ctx.lineJoin,ctx.miterLimit);
 }
 report(c);
 try{c.fillStyle='#xyz';}catch(error){console.log('INVALID',error instanceof Error);}`)[0];
 assert.equal(snapshot.faulted,false,JSON.stringify(snapshot.failure));assert.deepEqual(snapshot.logs,['#000000 #000000 1 1 butt miter 10','INVALID true']);
 const opcodes=new Set(snapshot.widgets[1].value.commands.map(command=>command.opcode));for(const opcode of [4,5,6,7,9,10,12,13,14,15,16,17,18,26,27,28,29,30])assert.ok(opcodes.has(opcode),String(opcode));
});

test('Canvas colours already in use are not sent again',()=>{
 const snapshot=run(setup+`render(App,{display});const c=ref.current!.getContext('2d')!;
 c.fillStyle='#123456';c.fillStyle='#123456';c.strokeStyle='#000000';c.fillRect(0,0,1,1);
 c.save();c.fillStyle='#abcdef';c.restore();c.fillStyle='#123456';
 c.reset();c.fillStyle='#000000';c.fillStyle='#123456';c.fill();console.log(c.fillStyle);`)[0];
 assert.equal(snapshot.faulted,false,JSON.stringify(snapshot.failure));assert.deepEqual(snapshot.logs,['#123456']);
 // The native context restores and resets its colour itself; only real changes are queued.
 // A new context sends its first stroke colour even though it is the default.
 const colours=snapshot.widgets[1].value.commands.filter(command=>command.opcode===19||command.opcode===20).map(command=>command.opcode+':'+command.color.toString(16));
 assert.deepEqual(colours,['19:123456','20:0','19:abcdef','19:123456']);
});

test('roundRect preserves signed winding and emits circular quarter arcs',()=>{
 const snapshot=run(setup+`render(App,{display});const c=ref.current!.getContext('2d')!;
 c.beginPath();c.roundRect(10,20,60,40,8);
 c.beginPath();c.roundRect(70,20,-60,40,8);
 c.beginPath();c.roundRect(10,60,60,-40,8);
 c.beginPath();c.roundRect(70,60,-60,-40,8);`)[0];
 assert.equal(snapshot.faulted,false,JSON.stringify(snapshot.failure));
 const commands=snapshot.widgets[1].value.commands;
 const paths=[];for(const command of commands){if(command.opcode===0)paths.push([]);else paths.at(-1).push(command);}
 assert.equal(paths.length,4);
 for(let index=0;index<paths.length;index++){
  const reverse=index===1||index===2, path=paths[index], arcs=path.filter(command=>command.opcode===6);
  assert.equal(arcs.length,4);assert.ok(path.every(command=>command.opcode!==4));
  assert.equal(path.at(-1).opcode,1);
  assert.deepEqual(path[0].args.slice(0,2),[18,20]);
  assert.deepEqual(arcs.map(command=>command.args.slice(0,3)),reverse
   ?[[18,28,8],[18,52,8],[62,52,8],[62,28,8]]
   :[[62,28,8],[62,52,8],[18,52,8],[18,28,8]]);
  for(const arc of arcs){assert.equal(arc.flags,reverse?1:0);const turn=arc.args[4]-arc.args[3];assert.ok(Math.abs(turn-(reverse?-Math.PI/2:Math.PI/2))<1e-6);}
 }
});

test('native method projections reject malformed entries and argument indexes',()=>{
 const binding=NATIVE_BINDINGS.find(binding=>binding.export==='command'),method=binding.methods.find(method=>method.member==='fillRect');
 const registry=descriptor=>new BindingRegistry({getSourceFile(){return undefined;}},{},
  {natives:[{...binding,methods:[descriptor]}],resources:[],methods:[],callbacks:[]});
 assert.doesNotThrow(()=>registry(method));
 const entries=[-1,4,0.5,NaN,null,undefined,'argument',{},[],{constant:Infinity},{constant:'0'},{constant:0,extra:true}];
 for(const entry of entries){const projection=[...method.projection];projection[2]=entry;assert.throws(()=>registry({...method,projection}),/Invalid native method projection/);}
 for(const argumentCount of [-1,0.5,32,undefined])assert.throws(()=>registry({...method,argumentCount}),/Invalid native method projection/);
 assert.throws(()=>registry({...method,receiverProperty:''}),/Invalid native method projection/);
 assert.throws(()=>registry({...method,projection:method.projection.slice(1)}),/Invalid native method projection/);
 const duplicate=[...method.projection];duplicate[2]='receiver';assert.throws(()=>registry({...method,projection:duplicate}),/Invalid native method projection/);
 const sparse=[...method.projection];delete sparse[2];assert.throws(()=>registry({...method,projection:sparse}),/Invalid native method projection/);
});

test('Canvas context identity rejects structural adapters before native projection',()=>{
 const ready=setup+`render(App,{display});const original=ref.current!.getContext('2d')!;`;
 const body=`{...original,fillRect:(x:number,y:number,w:number,h:number)=>console.log('CUSTOM',x,y,w,h)}`;
 for(const source of [
  `const adapted:import('@silicts/canvas').CanvasRenderingContext2D=${body};adapted.fillRect(1,2,3,4);`,
  `type Base=import('@silicts/canvas').CanvasRenderingContext2D;interface Adapter extends Base{};const adapted:Adapter=${body};adapted.fillRect(1,2,3,4);`,
  `const adapted=${body};function draw(context:import('@silicts/canvas').CanvasRenderingContext2D){context.fillRect(1,2,3,4);}draw(adapted);`,
 ]) {
  assert.throws(()=>compile(ready+source),/missing the following properties.*values, saved, handle/);
 }
});

test('ordinary wrappers keep their own method and can delegate to a Canvas context',()=>{
 const snapshot=run(setup+`render(App,{display});const original=ref.current!.getContext('2d')!;
 const adapted={original,fillRect:(x:number,y:number,w:number,h:number)=>console.log('CUSTOM',x,y,w,h)};
 adapted.fillRect(1,2,3,4);
 const wrapper={fillRect:(x:number,y:number,w:number,h:number)=>original.fillRect(x,y,w,h)};
 wrapper.fillRect(5,6,7,8);`)[0];
 assert.equal(snapshot.faulted,false,JSON.stringify(snapshot.failure));assert.deepEqual(snapshot.logs,['CUSTOM 1 2 3 4']);
 const commands=snapshot.widgets[1].value.commands;assert.equal(commands.length,1);assert.equal(commands[0].opcode,11);assert.deepEqual(commands[0].args.slice(0,4),[5,6,7,8]);
});

test('projected Canvas capability reads reject accessor substitution without running it',()=>{
 assert.throws(()=>compile(setup+`render(App,{display});
 const c={get handle(){console.log('UNEXPECTED GETTER');return 0;}} as unknown as import('@silicts/canvas').CanvasRenderingContext2D;
 c.fillRect(0,0,1,1);`),/Unsafe type assertion|unknown is not supported/);
});

test('captured UI callbacks preserve ordinary shared objects and reset their environment',()=>{
 const snapshots=run(`const counter={value:0};
 function App(){return <View><Button onClick={()=>{counter.value++;console.log('COUNT',counter.value);}}>Count</Button></View>;}
 const display=createDisplay();render(App,{display});`,['click 1','click 1','reset','click 1']);
 assert.deepEqual(snapshots[1].logs,['COUNT 1']);assert.deepEqual(snapshots[2].logs,['COUNT 2']);assert.deepEqual(snapshots[4].logs,['COUNT 1']);
 for(const snapshot of snapshots)assert.equal(snapshot.faulted,false,JSON.stringify(snapshot.failure));
});
test('forwarded ref props can be used by a child event callback',()=>{
 const snapshots=run(`const ref=createCanvasRef();
 function Child(props:{surface:CanvasRef}){return <View><Canvas ref={props.surface}/><Button onClick={()=>props.surface.current!.getContext('2d')!.fillRect(0,0,1,1)}>Draw</Button></View>;}
 function App(){return <View><Child surface={ref}/></View>;}const display=createDisplay();render(App,{display});`,['click 3']);
 assert.equal(snapshots[1].faulted,false,JSON.stringify(snapshots[1].failure));assert.equal(snapshots[1].widgets[2].value.commands[0].opcode,11);
});
test('Canvas refs and captured UI callbacks agree in LLVM O2 and interpreter',{timeout:300000},async t=>{
 const clang=await findClang();if(!clang){if(process.env.UVM_REQUIRE_LLVM==='1')assert.fail('LLVM required');t.skip('LLVM unavailable');return;}
 const source=`const ref=createCanvasRef();function App(){return <View><Canvas ref={ref}/><Button onClick={()=>{const c=ref.current!.getContext('2d')!;c.fillStyle='#123456';c.fillRect(2,3,4,5);console.log('DRAWN');}}>Draw</Button></View>;}const display=createDisplay();render(App,{display});`;
 const binary=compile(source),input=join(directory,'native.uvm');writeFileSync(input,binary);
 const built=await buildAot({input,output:join(directory,process.platform==='win32'?'canvas.exe':'canvas.native'),clang,opt:'2'},{quiet:true});
 const actual=spawnSync(built.output,[],{cwd:root,encoding:'latin1',windowsHide:true,timeout:20000,input:'click 2\nreset\nclick 2\nquit\n',maxBuffer:8*1024*1024});
 assert.equal(actual.status,0,actual.stderr);const snapshots=decodeOutput(actual.stdout);
 const expected=run(source,['click 2','reset','click 2']);
 assert.deepEqual(snapshots.map(s=>[s.logs,s.widgets,s.faulted,s.failure]),expected.map(s=>[s.logs,s.widgets,s.faulted,s.failure]));
});


test('packed Canvas strokes snapshot coordinates in one native submission',()=>{
 const snapshot=run(setup+`render(App,{display});const c=ref.current!.getContext('2d')!;
 const points=new Float32Array([1,2,3,4,5,6,7,8]);c.strokeLines(points);points[0]=99;`)[0];
 assert.equal(snapshot.faulted,false,JSON.stringify(snapshot.failure));
 const commands=snapshot.widgets[1].value.commands;
 assert.deepEqual(commands.map(item=>item.opcode),[0,2,3,2,3,10]);
 assert.deepEqual(commands[1].args.slice(0,2),[1,2]);
});
