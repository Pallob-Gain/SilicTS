// SilicTS real loopback networking conformance helpers. No project license yet.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { connect } from 'node:net';
import { replyLines } from '../tools/protocol.mjs';

export const tcpSource = `import { listen } from '@silicts/tcp';
const server = await listen({host:'127.0.0.1',port:0});
console.log('PORT', (await server.info()).port);
const socket = await server.accept();
const reading = socket.read(4096, 5000);
await socket.write('ready');
const bytes = await reading;
await socket.write(bytes);
await socket.close(); await server.close(); console.log('DONE');`;

export const webSource = `import { createApp } from '@silicts/web';
import { startAccessPoint, nextEvent } from '@silicts/wifi';
import { Page } from './page';
const wifi = await startAccessPoint({ssid:'SilicTS test', password:'test-password'});
console.log('WIFI',wifi.simulated,wifi.connected,(await nextEvent(100))?.connected);
const app = createApp();
function routes():void {
app.use(async(request,response,next)=>{response.setHeader('x-silicts','true');await next();});
app.get('/',async(request,response)=>{await response.render(Page,{name:request.query.name ?? '<guest>'});});
app.get('/status',async(request,response)=>{await response.json({ok:true,address:wifi.address});});
app.post('/json',async(request,response)=>{await response.json(await request.json());});
app.post('/json-typed',async(request,response)=>{
	const data=await request.json<{count:u8; name:string}>({unknownFields:'reject'});
	await response.text(data.name+':'+String(data.count));
});
app.post('/form',async(request,response)=>{const fields = await request.form();await response.json({a:fields.a??'',unicode:fields.unicode??''});});
app.get('/name/:name',async(request,response)=>{await response.text(request.params.name ?? '');});
}
function moreRoutes():void {
app.get('/delay',async(request,response)=>{await new Promise<void>(resolve=>setTimeout(resolve,200));await response.text('delayed');});
app.get('/fail',async(request,response)=>{throw new Error('internal details must not leak');});
app.get('/header',async(request,response)=>{response.setHeader('x-invalid','bad\\r\\ninjected: true');await response.end();});
app.get('/stream',async(request,response)=>{await response.write('first');await new Promise<void>(resolve=>setTimeout(resolve,5));await response.write('second');await response.end();});
}
function fileRoutes():void {
app.get('/asset.css',async(request,response)=>{await response.file('/asset.css');});
app.get('/absent.css',async(request,response)=>{await response.file('/absent.css');});
app.get('/flush',async(request,response)=>{await response.write('prefix');await response.flush();await new Promise<void>(resolve=>setTimeout(resolve,200));await response.write('suffix');await response.end();});
app.get('/flush-error',async(request,response)=>{await response.write('prefix');await response.flush();throw new Error('after headers');});
}
function lifecycleRoutes():void {
app.get('/after-end',async(request,response)=>{await response.text('done');try{await response.write('bad');}catch(error){console.log('WRITE ENDED',error instanceof Error);}try{await response.flush();}catch(error){console.log('FLUSH ENDED',error instanceof Error);}});
app.get('/during-end',async(request,response)=>{await response.write('prefix');const ending=response.end();try{await response.write('bad');}catch(error){console.log('WRITE ENDING',error instanceof Error);}await ending;});
app.get('/close-write',async(request,response)=>{const writing=response.write('cancelled').then(()=>false,()=>true);await response.close();console.log('WRITE CLOSED',await writing);});
}
routes();moreRoutes();fileRoutes();lifecycleRoutes();
const server = await app.listen({host:'127.0.0.1',port:0});
console.log('PORT',(await server.info()).port);`;

export const pageSource = `/** @jsxImportSource @silicts/ssr */
/** @param {{name:string}} props */
export function Page(props) { return <html><head><title>SilicTS</title></head><body><h1>Hello {props.name}</h1></body></html>; }`;
export const assetText = 'body { color: #123456; }\n'.repeat(3000);

export function startHost(executable, args, cwd) {
	const child = spawn(executable, args, { cwd, windowsHide:true, stdio:['pipe','pipe','pipe'] });
	const logs = [], snapshots = [], waiters = [];
	let pending = '', stderr = '', failure;
	function fail(error) { failure ??= error; for (const waiter of waiters.splice(0)) waiter.reject(error); }
	child.stderr.on('data', chunk => { stderr += chunk; });
	replyLines(child.stdout).on('data', chunk => {
		pending += chunk;
		let end;
		while ((end = pending.indexOf('\n')) >= 0) {
			const line = pending.slice(0,end); pending = pending.slice(end+1);
			if (!line.trim()) continue;
			try {
				const snapshot = JSON.parse(line); snapshots.push(snapshot);
				assert.equal(snapshot.faulted,false,JSON.stringify(snapshot.failure));
				for (const log of snapshot.logs) {
					logs.push(log);
					for (const waiter of [...waiters]) if (waiter.predicate(log)) {
						waiters.splice(waiters.indexOf(waiter),1); waiter.resolve(log);
					}
				}
			} catch (error) { fail(error); }
		}
	});
	child.once('error',fail);
	const closed = new Promise(resolve => child.once('close', code => {
		if (code !== 0) fail(new Error(`Network host exited ${code}: ${stderr}`));
		resolve(code);
	}));
	async function waitLog(predicate, offset = 0) {
		if (failure) throw failure;
		const found = logs.slice(offset).find(predicate); if (found) return found;
		let timer;
		return await new Promise((resolve,reject) => {
			const waiter = {predicate,resolve:value=>{clearTimeout(timer);resolve(value);},reject:error=>{clearTimeout(timer);reject(error);}};
			waiters.push(waiter);
			timer = setTimeout(()=>{waiters.splice(waiters.indexOf(waiter),1);reject(new Error(`Network host timed out: ${stderr}\n${logs.join('\n')}`));},15000);
		});
	}
	return { child, logs, snapshots, waitLog,
		port: async(offset=0)=>Number((await waitLog(log=>log.startsWith('PORT '),offset)).slice(5)),
		async stop() {
			if (child.exitCode === null) child.stdin.end('dispose\nquit\n');
			let timer; await Promise.race([closed,new Promise(resolve=>{timer=setTimeout(()=>{child.kill();resolve();},3000);})]);clearTimeout(timer);
			if (failure) throw failure;
		},
	};
}

export function fetchHttp(port,path,{method='GET',body,headers={},onChunk}={}) {
	return new Promise((resolve,reject)=>{
		const bytes = body === undefined ? undefined : Buffer.from(body);
		const outgoing = request({host:'127.0.0.1',port,path,method,agent:false,headers:{...headers,...(bytes?{'content-length':bytes.length}:{})}},response=>{
			const chunks=[];response.on('data',chunk=>{chunks.push(chunk);onChunk?.(chunk);});response.on('error',reject);
			response.on('end',()=>resolve({status:response.statusCode,headers:response.headers,body:Buffer.concat(chunks).toString()}));
		});
		outgoing.setTimeout(8000,()=>outgoing.destroy(new Error(`HTTP timeout: ${path}`)));
		outgoing.on('error',reject);outgoing.end(bytes);
	});
}

export async function tcpConversation(host) {
	const port = await host.port();
	const echo = await new Promise((resolve,reject)=>{
		const socket = connect({host:'127.0.0.1',port});let received=Buffer.alloc(0),sent=false;
		socket.setTimeout(8000,()=>socket.destroy(new Error('TCP conversation timed out')));
		socket.on('data',chunk=>{received=Buffer.concat([received,chunk]);if(!sent&&received.length>=5){assert.equal(received.subarray(0,5).toString(),'ready');sent=true;socket.write(Buffer.from([0,65,128,255]));}});
		socket.on('error',reject);socket.on('end',()=>resolve(received));
	});
	assert.deepEqual(echo,Buffer.from([114,101,97,100,121,0,65,128,255]));
	await host.waitLog(log=>log==='DONE');
}

export async function webConversation(host) {
	const port = await host.port();
	assert.ok(host.logs.includes('WIFI true true true'));
	const page = await fetchHttp(port,'/?name=%3Cscript%3E%26');
	assert.equal(page.status,200);assert.equal(page.headers['x-silicts'],'true');
	assert.match(page.headers['content-type'],/^text\/html/);
	assert.match(page.body,/<h1>Hello &lt;script&gt;&amp;<\/h1>/);
	assert.doesNotMatch(page.body,/<script>/);
	assert.equal((await fetchHttp(port,'/',{method:'HEAD'})).body,'');
	assert.equal((await fetchHttp(port,'/missing')).status,404);
	assert.equal((await fetchHttp(port,'/status',{method:'POST'})).status,405);
	assert.equal((await fetchHttp(port,'/name/caf%C3%A9')).body,'café');
	assert.equal((await fetchHttp(port,'/name/%ZZ')).status,400);
	const json = await fetchHttp(port,'/json',{method:'POST',body:'{"value":42,"__proto__":{"safe":true}}'});
	assert.equal(json.status,200);assert.equal(JSON.parse(json.body).value,42);
	assert.equal((await fetchHttp(port,'/json',{method:'POST',body:'{"bad":'})).status,400);
	const typed = body => fetchHttp(port, '/json-typed', { method: 'POST', body });
	assert.equal((await typed('{"name":"café","count":255}')).body, 'café:255');
	for (const body of ['{"count":256,"name":"x"}', '{"count":1}', '{"count":1,"name":"y","extra":2}', '{"count":1,"count":2,"name":"x"}'])
		assert.equal((await typed(body)).status, 400, body);
	assert.equal((await fetchHttp(port,'/form',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'a=hello+world&unicode=caf%C3%A9'})).body,'{"a":"hello world","unicode":"café"}');
	assert.equal((await fetchHttp(port,'/fail')).body,'Internal Server Error');
	assert.equal((await fetchHttp(port,'/header')).status,500);
	assert.equal((await fetchHttp(port,'/stream')).body,'firstsecond');
	const asset = await fetchHttp(port,'/asset.css');
	assert.equal(asset.status,200);assert.equal(asset.body,assetText);assert.match(asset.headers['content-type'],/^text\/css/);
	assert.equal(asset.headers['x-content-type-options'],'nosniff');
	assert.equal((await fetchHttp(port,'/asset.css',{method:'HEAD'})).body,'');
	assert.equal((await fetchHttp(port,'/absent.css')).status,404);
	const chunks=[];assert.equal((await fetchHttp(port,'/flush',{onChunk:chunk=>chunks.push(chunk.toString())})).body,'prefixsuffix');
	assert.equal(chunks[0],'prefix','flush must send the partial chunk before the handler resumes');
	await assert.rejects(fetchHttp(port,'/flush-error'),/aborted|reset|closed|socket/i);
	assert.equal((await fetchHttp(port,'/after-end')).body,'done');
	await host.waitLog(log=>log==='WRITE ENDED true');await host.waitLog(log=>log==='FLUSH ENDED true');
	assert.equal((await fetchHttp(port,'/during-end')).body,'prefix');await host.waitLog(log=>log==='WRITE ENDING true');
	await assert.rejects(fetchHttp(port,'/close-write'),/aborted|reset|closed|socket/i);await host.waitLog(log=>log==='WRITE CLOSED true');
	let delayedDone=false;const delayed=fetchHttp(port,'/delay').then(result=>{delayedDone=true;return result;});
	const quick=await fetchHttp(port,'/status');assert.equal(quick.status,200);assert.equal(delayedDone,false,'slow request must not block another client');
	assert.equal((await delayed).body,'delayed');
	return port;
}
