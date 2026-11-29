// SilicTS outbound client protocol peers. Project license not selected.
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';

export async function peer(secure = false) {
	const sockets = new Set(), requests = [], closed = [], accepted = [];
	const ca = await readFile(new URL('./fixtures/tls/ca.pem', import.meta.url), 'utf8');
	const accept = socket => {
		accepted.push(socket); sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => { sockets.delete(socket); closed.push(socket); });
		let input = Buffer.alloc(0), handled = false;
		socket.on('data', bytes => {
			input = Buffer.concat([input, bytes]);
			const split = input.indexOf('\r\n\r\n'); if (handled || split < 0) return;
			const header = input.subarray(0, split).toString('latin1'), length = Number(/\r\ncontent-length:\s*(\d+)/i.exec(header)?.[1] ?? 0);
			if (input.length < split + 4 + length) return; handled = true;
			const [method, path] = header.split('\r\n')[0].split(' '), body = input.subarray(split + 4);
			requests.push({ method, path, header, body });
			const send = value => socket.end(Buffer.from(value, 'latin1'));
			if (path === '/length') {
				socket.write('HTTP/1.1 200 OK\r\nContent-Length: 7\r');
				setTimeout(() => socket.end(Buffer.concat([Buffer.from('\nX-Test: yes\r\n\r\n'), Buffer.from('hé😀')])), 10);
			} else if (path === '/chunked') {
				socket.write('HTTP/1.1 103 Early Hints\r\nLink: </x>\r\n\r\nHTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;ignored="a\\\"b"\r');
				setTimeout(() => send('\nabc\r\n2 ; flag ; token = yes\r\nde\r\n0\r\nX-Checksum: ok\r\n\r\n'), 10);
			} else if (path === '/eof') send('HTTP/1.0 200 Fine\r\n\r\neof-body');
			else if (path === '/head') send('HTTP/1.1 200 OK\r\nContent-Length: 999\r\n\r\n');
			else if (path === '/no-content') send('HTTP/1.1 204 No Content\r\n\r\n');
			else if (path === '/reset-content') send('HTTP/1.1 205 Reset Content\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n');
			else if (path === '/not-modified') send('HTTP/1.1 304 Not Modified\r\nContent-Length: 999\r\n\r\n');
			else if (path === '/json') send('HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{"ok":true}');
			else if (path === '/echo') socket.end(Buffer.concat([Buffer.from('HTTP/1.1 201 Created\r\nContent-Length: ' + body.length + '\r\n\r\n'), body]));
			else if (path === '/redirect') send('HTTP/1.1 302 Found\r\nLocation: /json\r\nContent-Length: 0\r\n\r\n');
			else if (path === '/conflict') send('HTTP/1.1 200 OK\r\nContent-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n');
			else if (path === '/duplicate') send('HTTP/1.1 200 OK\r\nContent-Length: 3\r\nContent-Length: 3\r\n\r\nabc');
			else if (path === '/truncated') send('HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nabc');
			else if (path === '/truncated-chunk') send('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nab');
			else if (path === '/bad-terminator') send('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabcXX0\r\n\r\n');
			else if (path === '/bad-extension') send('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3;bad="unfinished\r\nabc\r\n0\r\n\r\n');
			else if (path === '/bad-trailer') send('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nContent-Length: 0\r\n\r\n');
			else if (path === '/bad-control') send('HTTP/1.1 200 OK\r\nX-Test: \vhidden\r\nContent-Length: 0\r\n\r\n');
			else if (path === '/old-chunked') send('HTTP/1.0 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n');
			else if (path === '/large-headers') send('HTTP/1.1 200 OK\r\nX-Long: ' + 'x'.repeat(4096) + '\r\n\r\n');
			else if (path === '/invalid-utf8') socket.end(Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\n'), Buffer.from([255])]));
			else if (path === '/invalid-json') send('HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\n{');
			else if (path === '/big') send('HTTP/1.1 200 OK\r\nContent-Length: 17000\r\n\r\n' + 'x'.repeat(17000));
			else if (path === '/too-many-interim') send('HTTP/1.1 100 Continue\r\n\r\n'.repeat(5) + 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
			else if (path === '/upgrade') send('HTTP/1.1 101 Switching Protocols\r\n\r\n');
			else if (path === '/slow-body' || path === '/cancel') socket.write('HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\n');
			else if (path !== '/slow') { assert.fail('Unexpected client path ' + path); }
		});
	};
	const server = secure ? createTlsServer({cert: await readFile(new URL('./fixtures/tls/server.pem', import.meta.url)), key: await readFile(new URL('./fixtures/tls/server-key.pem', import.meta.url))}, accept) : createServer(accept);
	server.on('tlsClientError', () => {}); server.listen(0, '127.0.0.1'); await once(server, 'listening');
	return { port: server.address().port, ca, requests, closed, accepted, sockets, async close() { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); } };
}

export function clientSource(port, {secure = false, ca = '', errors = true} = {}) {
	const options = `host:'127.0.0.1',port:${port}${secure ? ',ca:' + JSON.stringify(ca) + ',serverName:"localhost"' : ''}`;
	return `import {request} from '@silicts/${secure ? 'https' : 'http'}/client';
	async function get(path:string):Promise<string>{const response=await request({${options},path});try{return await response.text();}finally{await response.close();}}
	async function success():Promise<void>{
	 console.log('LENGTH',await get('/length'));console.log('CHUNKED',await get('/chunked'));console.log('EOF',await get('/eof'));
	 const head=await request({${options},path:'/head',method:'HEAD'});console.log('HEAD',head.status,await head.text());
	 console.log('EMPTY',await get('/no-content'),await get('/reset-content'),await get('/not-modified'));
	 const json=await request({${options},path:'/json'});console.log('JSON',JSON.stringify(await json.json()));
	}
	async function binary():Promise<void>{
	 const echo=await request({${options},path:'/echo',method:'POST',headers:{'x-message':'hello'},body:Buffer.from([0,128,255])});
	 let bytes=Buffer.alloc(0);while(true){const chunk=await echo.read(1);if(chunk.length===0)break;bytes=Buffer.concat([bytes,chunk]);}console.log('ECHO',echo.status,bytes.toString('hex'));
	 const redirect=await request({${options},path:'/redirect'});console.log('REDIRECT',redirect.status,redirect.headers.location,await redirect.text());
	}
	async function streaming():Promise<void>{
	 const response=await request({${options},path:'/big'});let count=0;
	 try{while(true){const chunk=await response.read(1024);if(chunk.length===0)break;count+=chunk.length;}}
	 finally{await response.close();}console.log('STREAM',count);
	}
	async function failure(path:string,kind=0):Promise<void>{try{const response=await request({${options},path,timeoutMs:kind===2?50:5000});try{if(kind===1)await response.json();else await response.text();}finally{await response.close();}console.log('BAD',path);}catch(error){console.log('REJECT',path,error instanceof Error);}}
	async function errors():Promise<void>{
	 for(const path of ['/conflict','/duplicate','/truncated','/truncated-chunk','/bad-terminator','/bad-extension','/bad-trailer','/bad-control','/old-chunked','/large-headers','/invalid-utf8','/big','/too-many-interim','/upgrade'])await failure(path);
	 await failure('/invalid-json',1);await failure('/slow',2);await failure('/slow-body',2);
	 const response=await request({${options},path:'/cancel'});const pending=response.read().then(()=>false,()=>true);await response.close();console.log('CANCELLED',await pending);
	}
	await success();await binary();await streaming();${errors ? 'await errors();' : ''}console.log('DONE');`;
}

export function verifyClient(host, errors = true) {
	assert.ok(host.logs.includes('LENGTH hé😀'));assert.ok(host.logs.includes('CHUNKED abcde'));assert.ok(host.logs.includes('EOF eof-body'));
	assert.ok(host.logs.includes('JSON {"ok":true}'));assert.ok(host.logs.includes('ECHO 201 0080ff'));
	assert.ok(host.logs.includes('STREAM 17000'));
	assert.ok(host.logs.some(log => log.startsWith('HEAD 200')));assert.ok(host.logs.some(log => log.startsWith('REDIRECT 302 /json')));
	assert.ok(!host.logs.some(log => log.startsWith('BAD')), host.logs.join('\n'));
	if(errors){assert.equal(host.logs.filter(log=>log.startsWith('REJECT')).length,17);assert.ok(host.logs.includes('CANCELLED true'));}
}
