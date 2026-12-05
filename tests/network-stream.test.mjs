// SilicTS streaming-only HTTP module selection and real transport checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compileSource, compileSourceArtifact } from '../compiler/index.mjs';
import { startHost } from './network-fixtures.mjs';
import { peer } from './network-client-fixtures.mjs';
const root=resolve(import.meta.dirname,'..');
const runtime=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
async function fixture(source){
 await mkdir(join(root,'out'),{recursive:true});const directory=await mkdtemp(join(root,'out','http-stream-'));
 const input=join(directory,'app.uvm');await writeFile(input,compileSource(source,{fileName:join(directory,'main.ts'),target:'desktop'}));
 return startHost(runtime,[input],root);
}
test('dedicated stream modules exclude collecting response and JSON class initialization',()=>{
 for(const secure of [false,true])for(const scope of ['silicts','uvm']) {
  const artifact=compileSourceArtifact(`import {requestStream} from '@${scope}/${secure?'https':'http'}/stream';
  const response=await requestStream({host:'localhost'${secure?",ca:'explicit PEM trust'":''}});
  await response.readStream();await response.close();`,{fileName:join(root,'out','stream-selection.ts'),target:'ES3C28P'});
  const files=artifact.sourceMap.files.map(file=>file.path.replaceAll('\\','/'));
  assert.ok(files.some(path=>path.endsWith('/sdk/http/client-core.ts')));
  assert.ok(!files.some(path=>path.endsWith('/sdk/http/client-response.ts')||path.includes('/sdk/json/')),files.join('\n'));
  const names=artifact.sourceMap.functions.map(fn=>fn.name);
  assert.ok(names.some(name=>name.startsWith('ClientStreamResponse_')));
  assert.ok(!names.some(name=>name.startsWith('Parser_')||name.startsWith('ClientResponse_')),names.join('\n'));
 }
});
for(const secure of [false,true])test(`dedicated ${secure?'HTTPS':'HTTP'} stream reads fragmented binary/chunked bodies and closes failures`,{timeout:60000},async()=>{
 const server=await peer(secure);let app;
 try {
  const options=`host:'127.0.0.1',port:${server.port}${secure?',ca:'+JSON.stringify(server.ca)+',serverName:"localhost"':''}`;
  app=await fixture(`import {requestStream} from '@silicts/${secure?'https':'http'}/stream';
  async function get(path:string):Promise<void>{
   const response=await requestStream({${options},path});let bytes=Buffer.alloc(0);
   try{while(true){const part=await response.readStream(2,5000);if(part.length===0)break;bytes=Buffer.concat([bytes,part]);}}
   finally{await response.close();}console.log('BODY',path,bytes.toString('hex'));
  }
  await get('/length');await get('/chunked');await get('/eof');
  const big=await requestStream({${options},path:'/big'});let count=0;
  try{while(true){const part=await big.readStream(4096,5000);if(part.length===0)break;count+=part.length;}}finally{await big.close();}
  console.log('BIG',count);
  try{await get('/truncated');console.log('BAD');}catch(error){console.log('TRUNCATED',error instanceof Error);}
  const cancelled=await requestStream({${options},path:'/cancel'});const pending=cancelled.readStream().then(()=>false,()=>true);await cancelled.close();console.log('CANCELLED',await pending);
  console.log('DONE');`);
  await app.waitLog(log=>log==='DONE');
  assert.ok(app.logs.includes('BODY /length '+Buffer.from('h\u00e9\u{1f600}').toString('hex')),app.logs.join('\n'));
  assert.ok(app.logs.includes('BODY /chunked '+Buffer.from('abcde').toString('hex')));
  assert.ok(app.logs.includes('BODY /eof '+Buffer.from('eof-body').toString('hex')));
  assert.ok(app.logs.includes('BIG 17000'));assert.ok(app.logs.includes('TRUNCATED true'));assert.ok(app.logs.includes('CANCELLED true'));
  assert.ok(!app.logs.includes('BAD'));
 }finally{if(app)await app.stop();await server.close();}
});
