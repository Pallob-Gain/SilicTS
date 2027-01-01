// SilicTS compiled outbound HTTP/HTTPS conformance. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileSource } from '../compiler/index.mjs';
import { firmwareFeatures } from '../tools/firmware-features.mjs';
import { startHost } from './network-fixtures.mjs';
import { peer, clientSource, verifyClient } from './network-client-fixtures.mjs';
const root = resolve(import.meta.dirname, '..');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
async function fixture(source) {
	await mkdir(join(root,'out'),{recursive:true}); const directory = await mkdtemp(join(root,'out','http-client-'));
	const input = join(directory,'app.uvm'); await writeFile(input, compileSource(source,{fileName:join(directory,'main.ts'),target:'desktop'}));
	return startHost(runtime,[input],root);
}
for (const secure of [false, true]) test(`compiled ${secure ? 'HTTPS' : 'HTTP'} client streams framing, enforces bounds and cleans failures`, {timeout:120000}, async()=>{
	const server = await peer(secure); let app;
	try { app=await fixture(clientSource(server.port,{secure,ca:server.ca})); await app.waitLog(log=>log==='DONE'); verifyClient(app); }
	finally { if(app)await app.stop(); await server.close(); }
});
test('HTTP client validates outgoing options before connecting', {timeout:30000}, async()=>{
	const server=await peer();let app;
	try {
		app=await fixture(`import {request,type RequestOptions} from '@silicts/http/client';
		async function invalid(kind:int):Promise<void>{
			const options:RequestOptions={
				host:'127.0.0.1',port:${server.port},path:kind===0?'/bad\\r\\nInjected: yes':'/',
				headers:kind===1?{'Content-Length':'1'}:kind===2?{'x-test':'a\\0b'}:{},
				timeoutMs:kind===4?0:5000
			};
			if(kind===3)options.body=Buffer.alloc(16385);
			try{await request(options);console.log('BAD',kind);}
			catch(error){console.log('INVALID',kind,error instanceof Error,error.message);}
		}
		for(let index=0;index<5;index++)await invalid(index);console.log('DONE');`);
		await app.waitLog(log=>log==='DONE');
		const invalid=app.logs.filter(log=>log.startsWith('INVALID'));
		assert.equal(invalid.length,5);
		for(const [index,reason] of [/HTTP path/,/headers are managed/,/Invalid HTTP header value/,/body exceeds/,/HTTP timeout/].entries()){
			assert.ok(invalid[index].startsWith(`INVALID ${index} true `),invalid[index]);
			assert.match(invalid[index],reason);
		}
		assert.equal(server.requests.length,0);assert.equal(server.accepted.length,0);
	} finally {if(app)await app.stop();await server.close();}
});
test('HTTP client snapshots option accessors once before validation and wire framing', {timeout:30000}, async()=>{
	const server=await peer();let app;
	try {
		app=await fixture(`import {request,type RequestOptions,type Headers} from '@silicts/http/client';
		const reads={host:0,port:0,path:0,method:0,headers:0,body:0,timeout:0};
		// The public options type is writable. A setter call is a test failure.
		const options:RequestOptions={
			get host():string{reads.host++;return reads.host===1?'127.0.0.1':'bad\\r\\nInjected: yes';},
			set host(_:RequestOptions['host']){throw new Error('unexpected write: host');},
			get port():int{reads.port++;return reads.port===1?${server.port}:1;},
			set port(_:RequestOptions['port']){throw new Error('unexpected write: port');},
			get path():string{reads.path++;return reads.path===1?'/echo':'/unexpected';},
			set path(_:RequestOptions['path']){throw new Error('unexpected write: path');},
			get method():'POST'|'GET'{reads.method++;return reads.method===1?'POST':'GET';},
			set method(_:RequestOptions['method']){throw new Error('unexpected write: method');},
			get headers():Headers{reads.headers++;return {'X-Snapshot':'captured'};},
			set headers(_:RequestOptions['headers']){throw new Error('unexpected write: headers');},
			get body():Buffer{reads.body++;return reads.body===1?Buffer.from([0,128,255]):Buffer.alloc(0);},
			set body(_:RequestOptions['body']){throw new Error('unexpected write: body');},
			get timeoutMs():int{reads.timeout++;return reads.timeout===1?5000:0;},
			set timeoutMs(_:RequestOptions['timeoutMs']){throw new Error('unexpected write: timeoutMs');},
		};
		const response=await request(options);try{const bytes=await response.read();console.log('ECHO',response.status,bytes.toString('hex'));}finally{await response.close();}
		console.log('READS',JSON.stringify(reads));console.log('DONE');`);
		await app.waitLog(log=>log==='DONE');
		assert.ok(app.logs.includes('ECHO 201 0080ff'),app.logs.join('\n'));
		assert.deepEqual(JSON.parse(app.logs.find(log=>log.startsWith('READS ')).slice(6)),{host:1,port:1,path:1,method:1,headers:1,body:1,timeout:1});
		assert.equal(server.requests.length,1);const sent=server.requests[0];
		assert.equal(sent.method,'POST');assert.equal(sent.path,'/echo');assert.deepEqual(sent.body,Buffer.from([0,128,255]));
		assert.match(sent.header,new RegExp('\\r\\nHost: 127\\.0\\.0\\.1:'+server.port+'\\r\\n'));assert.match(sent.header,/\r\nContent-Length: 3$/);assert.doesNotMatch(sent.header,/Injected/);
	}finally{if(app)await app.stop();await server.close();}
});
test('client entrypoints select only their transport without HTTP server, SSR or GUI bindings', async()=>{
	const directory=await mkdtemp(join(root,'out','http-client-features-'));
	for(const secure of [false,true]) {
		const input=join(directory,`client-${secure}.uvm`);
		await writeFile(input,compileSource(`import {request} from '@silicts/${secure?'https':'http'}/client';await request({host:'localhost'${secure?",ca:'explicit PEM trust'":''}});`,{fileName:join(directory,'main.ts'),target:'hosyond-esp32s3-2.8cap'}));
		const result=spawnSync(runtime,[input,'--inspect'],{cwd:root,encoding:'utf8',windowsHide:true,timeout:10000});
		assert.equal(result.status,0,result.stderr);const metadata=JSON.parse(result.stdout);
		assert.deepEqual(firmwareFeatures(metadata),{gui:false,audio:false,audioDriver:null,displayDriver:null,touchDriver:null,network:true,networkApis:[secure?'tls':'tcp'],filesystem:false,filesystemDrivers:[],peripheralDrivers:[],threading:false});
		assert.ok(metadata.nativeImports.every(binding=>!/^silicts\.(http|ssr|display|wifi|ws)\./.test(binding.name)));
	}
});
test('HTTPS rejects wrong identity, an empty CA, and private issuers outside public trust before sending HTTP', {timeout:30000}, async()=>{
	const server=await peer(true);let app;
	try {
		app=await fixture(`import {request} from '@silicts/https/client';
		async function check(name:string,ca:string):Promise<void>{try{await request({host:'127.0.0.1',port:${server.port},serverName:name,ca,timeoutMs:5000});console.log('BAD');}catch(error){console.log('TLS REJECT',error instanceof Error);}}
		await check('wrong.example',${JSON.stringify(server.ca)});await check('localhost','');
		try{await request({host:'127.0.0.1',port:${server.port},serverName:'localhost',timeoutMs:5000});console.log('BAD');}catch(error){console.log('TLS REJECT',error instanceof Error);}
		console.log('DONE');`);
		await app.waitLog(log=>log==='DONE');assert.equal(app.logs.filter(log=>log==='TLS REJECT true').length,3);assert.equal(server.requests.length,0);
	}finally{if(app)await app.stop();await server.close();}
});
test('reset and disposal close an outbound client while its body read is pending', {timeout:30000}, async()=>{
	const server=await peer();let app;
	try {
		app=await fixture(`import {request} from '@silicts/http/client';const response=await request({host:'127.0.0.1',port:${server.port},path:'/cancel'});console.log('WAIT');await response.read();console.log('BAD old completion');`);
		await app.waitLog(log=>log==='WAIT');const offset=app.logs.length;app.child.stdin.write('reset\n');await app.waitLog(log=>log==='WAIT',offset);
		assert.ok(server.closed.length>=1);assert.ok(!app.logs.includes('BAD old completion'));
	} finally {if(app)await app.stop();await server.close();}
});
