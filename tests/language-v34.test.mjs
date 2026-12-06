// SilicTS v34 package boundaries and isolated firmware language features.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,writeFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {encodePackage,crc32,OP} from '../compiler/bytecode.mjs';
import {createBoardPolicy} from '../hardware/catalog.mjs';
import {firmwareComponents,firmwareFeatures} from '../tools/firmware-features.mjs';
import {root} from './thread-fixtures.mjs';
const target=process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target');
const executable=name=>join(target,'debug',`${name}${process.platform==='win32'?'.exe':''}`);
mkdirSync(join(root,'out'),{recursive:true});
const directory=mkdtempSync(join(root,'out','language-v34-'));
let sequence=0;
function fixture(){
 const application={target:'desktop',chip:'desktop',revision:'1',buses:[],gpios:[],uarts:[],display:null};
 application.boardPolicy=createBoardPolicy('desktop',application);
 return {minimumVersion:34,constants:['startup','worker',null],states:[],
  functions:[0,1].map(name=>({name,registers:4,instructions:[[OP.CONST,0,2,0],[OP.RETURN,0,0,0]],captureCount:0})),
  widgets:[],bindings:[],events:[],startup:0,application,handlers:[],assets:[],imageRefs:[],propertyBindings:[],
  progress:[],dataCallbacks:[],callables:[{fn:1,arity:0}],nativeImports:[]};
}
function checked(binary){binary.writeUInt32LE(binary.length-16,8);binary.writeUInt32LE(crc32(binary.subarray(16)),12);return binary;}
function downgrade(binary){binary=Buffer.from(binary);binary.write('UVMX');binary.writeUInt16LE(33,4);binary.writeUInt16LE(33,6);return checked(binary);}
function run(bytes,mode='inspect'){
 const id=sequence++,input=join(directory,`${id}.uvm`),ir=join(directory,`${id}.ll`),registration=join(directory,`${id}.rs`);writeFileSync(input,bytes);
 const args=mode==='inspect'?[input,'--inspect']:mode==='describe'?[input,'--describe']:[input,'--emit-llvm',ir,'--emit-registration',registration,'--fixed-firmware'];
 const result=spawnSync(executable(mode==='inspect'?'uvm-runtime':'uvm-aot'),args,{cwd:root,windowsHide:true,encoding:'utf8',timeout:15000});
 assert.equal(result.error,undefined,result.error?.message);assert.doesNotMatch(result.stderr,/panicked at|stack backtrace/);
 return {...result,ir,registration};
}
function accepted(program){const bytes=Buffer.isBuffer(program)?program:encodePackage(program);const result=run(bytes);assert.equal(result.status,0,result.stderr);return bytes;}
function rejected(program,pattern=/invalid|unknown|require|exceed|truncated|duplicate|nonempty|register|function|instruction/i){
 const bytes=Buffer.isBuffer(program)?program:encodePackage(program);
 assert.equal(bytes.readUInt32LE(12),crc32(bytes.subarray(16)),'malformed package retains a valid checksum');
 for(const mode of ['inspect','fixed']){
  const result=run(bytes,mode);assert.notEqual(result.status,0,`${mode}: ${result.stdout}`);assert.match(result.stderr,pattern);
  if(mode==='fixed'){assert.equal(existsSync(result.registration),false,'invalid package must not produce trusted registration');assert.equal(existsSync(result.ir),false,'invalid package must not produce native IR');}
 }
}
function offsets(bytes){
 let p=16;const u16=()=>{const x=bytes.readUInt16LE(p);p+=2;return x;},u32=()=>{const x=bytes.readUInt32LE(p);p+=4;return x;};
 const constants=[];
 for(let n=u16();n>0;n--){const start=p,tag=bytes[p++],fields=[];
  if(tag===1)p+=8;else if(tag===2||tag===9)p++;else if(tag===3){const n=u32();p+=n;}else if(tag===5)p+=9;
  else if(tag===8){for(let n=bytes[p++];n>0;n--){const kind=p++,length=p,n=u16(),key=p;p+=n;fields.push({kind,length,key,size:n});}}
  else assert.ok(tag===0||tag===4,`unexpected fixture constant tag ${tag}`);
  constants.push({start,end:p,tag,fields});
 }
 const stateCount=u16();p+=stateCount*4;const functions=[];
 for(let n=u16();n>0;n--){const start=p;u16();const registers=u16(),count=u32(),instructions=p;p+=count*8;functions.push({start,registers,count,instructions});}
 return {constants,functions};
}
function metadataByte(program,change){const a=encodePackage(program);change(program);const b=encodePackage(program);assert.equal(a.length,b.length);const differences=[];for(let i=16;i<a.length;i++)if(a[i]!==b[i])differences.push(i);assert.equal(differences.length,1);return {bytes:a,offset:differences[0]};}
function withOperation(opcode,selector,count){const program=fixture();program.functions[0].instructions=[...Array.from({length:count},(_,i)=>[OP.CONST,i,2,0]),[opcode,3,selector,count<<16],[OP.RETURN,3,0,0]];return program;}
function generator(){const program=fixture();program.functions[1].generator=true;program.functions[1].instructions=[[OP.GENERATOR_START,0,0,0],[OP.CONST,0,2,0],[OP.GENERATOR_YIELD,1,0,2],[OP.RETURN,1,0,0]];program.functions[0].instructions=[[OP.GENERATOR_CALL,0,1,0],[OP.RETURN,0,0,0]];return program;}

test('v34 fixed build accepts validated records, Symbols and generator metadata',()=>{
 const program=generator();program.constants.push({recordLayout:[['count',5],['gain',9],['active',12]]},{symbol:1},{symbol:2});
 const bytes=accepted(program);assert.equal(bytes.toString('ascii',0,4),'UVMY');
 const result=run(bytes,'fixed');assert.equal(result.status,0,result.stderr);assert.ok(existsSync(result.registration));assert.ok(existsSync(result.ir));
});
test('v34 packed layout kinds, lengths, keys and budgets are validated before fixed proof',()=>{
 const program=fixture();program.constants.push({recordLayout:[['a',5],['b',11]]});const good=accepted(program),layout=offsets(good).constants.at(-1);
 for(const change of [
  b=>{b[layout.start+1]=0;},b=>{b[layout.start+1]=65;},b=>{b[layout.fields[0].kind]=0;},b=>{b[layout.fields[0].kind]=13;},
  b=>{b[layout.fields[1].key]=0x61;},b=>{b[layout.fields[0].key]=0xff;},b=>{b.writeUInt16LE(0,layout.fields[0].length);},
 ]){const bad=Buffer.from(good);change(bad);rejected(checked(bad));}
 rejected(checked(Buffer.from(good.subarray(0,layout.end-1))),/truncated/);
 const long=fixture();long.constants.push({recordLayout:[['a'.repeat(2050),1],['b'.repeat(2050),1]]});rejected(long,/4096/);
 const many=fixture();many.constants.push(...Array.from({length:1000},()=>({recordLayout:[['x',1]]})));rejected(many,/64 KiB/);
 const largest=fixture();largest.constants.push({recordLayout:Array.from({length:64},(_,i)=>[`f${i}`,8])});accepted(largest);
 rejected(downgrade(good),/unknown constant tag/);
});
test('v34 well-known Symbol tags reject unknown identifiers and old versions',()=>{
 for(const id of [1,2]){const program=fixture();program.constants.push({symbol:id});const good=accepted(program),offset=offsets(good).constants.at(-1).start;
  for(const value of [0,3,255]){const bad=Buffer.from(good);bad[offset+1]=value;rejected(checked(bad),/well-known Symbol/);}
  rejected(downgrade(good),/unknown constant tag/);
 }
});
test('v34 value and packed-buffer selectors require their version and exact argument windows',()=>{
 for(const [opcode,selector,count] of [[OP.VALUE_OP,208,1],...[220,221,222,223,224].map(selector=>[OP.VALUE_OP,selector,1]),[OP.BUFFER_OP,34,2],[OP.BUFFER_OP,35,1]]){
  const good=accepted(withOperation(opcode,selector,count));rejected(downgrade(good),/invalid instruction/);
  rejected(withOperation(opcode,selector,count-1),/invalid instruction/);rejected(withOperation(opcode,selector,count+1),/invalid instruction/);
  const bad=Buffer.from(good),instruction=offsets(good).functions[0].instructions+count*8;bad.writeUInt32LE((count<<16)|4,instruction+4);rejected(checked(bad),/invalid instruction/);
 }
});
test('v34 generator flags, target ownership and suspension instructions are validated',()=>{
 const good=accepted(generator());rejected(downgrade(good),/async function flags|invalid instruction/);
 const meta=metadataByte(fixture(),p=>{p.functions[1].generator=true;});
 for(const flags of [3,4,255]){const bad=Buffer.from(meta.bytes);bad[meta.offset]=flags;rejected(checked(bad),/async function flags/);}
 for(const edit of [
  p=>{p.functions[1].generator=false;},
  p=>{p.functions[1].instructions[0][1]=1;},
  p=>{p.functions[1].instructions[2][3]=1;},
  p=>{p.functions[1].instructions[2][2]=3;},
  p=>{p.functions[0].instructions[0][2]=0;},
  p=>{p.functions[0].instructions[0][3]=1<<16;},
 ]){const p=generator();edit(p);rejected(p);}
 const captured=generator();captured.callables[0].arity=1;captured.functions[1].captureCount=1;captured.functions[0].instructions.unshift([OP.CONST,0,2,0]);captured.functions[0].instructions[1][3]=1<<16;rejected(captured,/uncaptured generator/);
 const resume=withOperation(OP.GENERATOR_RESUME,0,2);accepted(resume);
 rejected(withOperation(OP.GENERATOR_RESUME,3,2),/invalid instruction/);rejected(withOperation(OP.GENERATOR_RESUME,0,1),/invalid instruction/);
 rejected(downgrade(encodePackage(resume)),/invalid instruction/);
});

test('v34 delegated yield accepts only bit16 and a distinct bounded resume-kind register',()=>{
 const program=generator();program.functions[1].instructions[2][3]=(1<<16)|2;
 // Both yield destinations become initialized, including the masked kind slot.
 program.functions[1].instructions[3][1]=2;
 const good=accepted(program),native=run(good,'fixed');assert.equal(native.status,0,native.stderr);
 const instruction=offsets(good).functions[1].instructions+2*8;
 for(const c of [(2<<16)|2,0x80000002,0xffffffff,4,(1<<16)|4,1,(1<<16)|1]){
  const bad=Buffer.from(good);bad.writeUInt32LE(c,instruction+4);rejected(checked(bad),/invalid instruction/);
 }
});
test('v34 does not repurpose the separate receiver metadata flags',()=>{
 const meta=metadataByte(fixture(),p=>{p.functions[1].receivesThis=true;});
 for(const flags of [2,3,255]){const bad=Buffer.from(meta.bytes);bad[meta.offset]=flags;rejected(checked(bad),/library function flags/);}
});
test('v34 verified language features select independent firmware support',()=>{
 const plain=fixture(),record=fixture(),symbol=fixture();record.constants.push({recordLayout:[['x',5]]});symbol.constants.push({symbol:1});
 const headless=firmwareFeatures({application:{display:null,touch:null}}),baseline=firmwareComponents(headless);
 for(const [program,expected] of [[plain,[]],[record,['packed-records']],[symbol,['iterator-protocols']],[generator(),['generators']],
  [withOperation(OP.VALUE_OP,208,1),['packed-records']],[withOperation(OP.VALUE_OP,220,1),['iterator-protocols']],
  [withOperation(OP.BUFFER_OP,34,2),[]],[withOperation(OP.BUFFER_OP,35,1),[]],
  [withOperation(OP.GENERATOR_RESUME,0,2),['generators']]]){
  const result=run(encodePackage(program),'describe');assert.equal(result.status,0,result.stderr);const description=JSON.parse(result.stdout);
  const features=firmwareComponents(headless,{languageFeatures:description.languageFeatures,valueOperations:description.valueOperations});
  assert.deepEqual(features.cargoFeatures,expected);assert.deepEqual(features.sources,baseline.sources);assert.deepEqual(features.requires,baseline.requires);assert.deepEqual(features.defines,baseline.defines);
 }
});
