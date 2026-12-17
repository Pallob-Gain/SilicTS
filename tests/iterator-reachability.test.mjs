// Iterator selection shares function capture reachability; no runtime tree shaking.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
const root=resolve(import.meta.dirname,'..'),output=join(root,'out','iterator-reachability');
mkdirSync(output,{recursive:true});
const runtime=resolve(root,process.env.CARGO_TARGET_DIR??'target','debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');

test('unused generator and Symbol declarations leave ordinary array loops byte-identical',()=>{
 const fileName=join(output,'unused.ts'),source='for(const value of [1,2])console.log(value);';
 const original=compileSource(source,{fileName});
 assert.equal(original.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
 const unused=[
  'function* unused():Generator<i32,void,undefined>{yield 3;}',
  'function unused(){return Symbol.iterator;}',
  'function unused(){return Symbol.asyncIterator;}',
  'function first(){return second();}function* second():Generator<i32,void,undefined>{yield 4;}',
  'function* first():Generator<i32,void,undefined>{yield* second();}function* second():Generator<i32,void,undefined>{yield* first();}',
  'export function* unused():Generator<i32,void,undefined>{yield 5;}',
  'function unused(value=Symbol.iterator){return value;}',
 ];
 for(const declaration of unused)assert.deepEqual(compileSource(source+declaration,{fileName}),original,declaration);
 const nested='function outer(){return 1;}console.log(outer());';
 assert.deepEqual(compileSource(nested.replace('return 1;','function* unused():Generator<i32,void,undefined>{yield 2;}return 1;'),{fileName}),compileSource(nested,{fileName}));
});

test('iterator reachability does not bypass strict generator and lookup types',()=>{
 const fileName=join(output,'invalid.ts');
 assert.throws(()=>compileSource('function* unused():Generator<i32,void,unknown>{yield 3;}',{fileName}),/unknown is not supported/);
 assert.throws(()=>compileSource('const values=[8];const cursor=(values as any)[Symbol.iterator]();',{fileName}),/any is forbidden/);
});

test('import aliases and re-exported namespaces retain reachable generator protocols',()=>{
 writeFileSync(join(output,'source.ts'),'export function* readings():Generator<i32,void,undefined>{yield 7;}export function key():typeof Symbol.iterator{return Symbol.iterator;}');
 writeFileSync(join(output,'bridge.ts'),"export {readings as sequence,key} from './source';");
 const source="import {sequence as alias} from './bridge';import * as functions from './bridge';for(const value of alias())console.log(value);const values=[8];const key:typeof Symbol.iterator=functions.key();const cursor=values[key]();console.log(cursor.next().value);";
 const binary=compileSource(source,{fileName:join(output,'main.ts')});
 assert.equal(binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
 const file=join(output,'main.uvm');writeFileSync(file,binary);
 const result=spawnSync(runtime,[file],{cwd:root,windowsHide:true,encoding:'latin1',input:'quit\n',timeout:10000});
 assert.equal(result.status,0,result.stderr||result.stdout);
 const snapshots=decodeOutput(result.stdout);
 assert.ok(snapshots.every(snapshot=>!snapshot.faulted));
 assert.deepEqual(snapshots.flatMap(snapshot=>snapshot.logs),['7','8']);
});
