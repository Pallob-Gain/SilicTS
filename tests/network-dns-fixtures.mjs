// SilicTS hostname lookup/connection conformance helpers. No license selected.
import assert from 'node:assert/strict';
import { createServer as tcpServer } from 'node:net';
import { createServer as tlsServer } from 'node:tls';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function dnsPeers(root) {
	const [ca, cert, key] = await Promise.all(['ca.pem', 'server.pem', 'server-key.pem'].map(name => readFile(join(root, 'tests/fixtures/tls', name), 'utf8')));
	const peers = new Set();
	const echo = socket => {
		peers.add(socket); socket.on('error', () => {}); socket.on('close', () => peers.delete(socket));
		socket.on('data', bytes => socket.write(bytes));
	};
	const tcp = tcpServer(echo), tls = tlsServer({ cert, key }, echo);
	tls.on('tlsClientError', () => {});
	tcp.listen(0, '127.0.0.1'); tls.listen(0, '127.0.0.1');
	await Promise.all([once(tcp, 'listening'), once(tls, 'listening')]);
	return {
		ca, tcpPort: tcp.address().port, tlsPort: tls.address().port,
		async close() { for (const peer of peers) peer.destroy(); await Promise.all([new Promise(resolve => tcp.close(resolve)), new Promise(resolve => tls.close(resolve))]); },
	};
}

export function dnsSource({ ca, tcpPort, tlsPort }) {
	const invalid = ['', 'bad host', 'localhost\0evil', 'a..test', '-a.test', 'a-.test', 'a'.repeat(64) + '.test', 'é.test', '::1', '127.1', '0177.0.0.1', '0x7f000001', '0X7f.0.0.1', '127.0.0.1.'];
	return `import {lookup} from '@silicts/net';
import {connect as connectTcp} from '@silicts/tcp';
import {connect as connectTls, type ConnectOptions} from '@silicts/tls';
async function checkLookup(){
const local=await lookup('LOCALHOST.');console.log('LOOKUP',local.address,local.family);
console.log('LITERAL',(await lookup('192.0.2.5')).address);
let rejected=0;
for(const host of ${JSON.stringify(invalid)}){try{await lookup(host);}catch(error){if(error instanceof Error)rejected++;}}
for(const timeoutMs of [0,-1,0.5,60001]){try{await lookup('localhost',{timeoutMs});}catch(error){if(error instanceof Error)rejected++;}}
console.log('INVALID',rejected);}
async function checkTcp(){
const tcp=await connectTcp({host:'LOCALHOST.',port:${tcpPort}});
try{await tcp.write('TCP hostname');console.log('TCP',(await tcp.read()).toString());}finally{await tcp.close();}}
async function checkTls(){
const options:ConnectOptions={host:'localhost',port:${tlsPort},ca:${JSON.stringify(ca)}};
const tls=await connectTls(options);
try{await tls.write('TLS hostname');console.log('TLS',(await tls.read()).toString());}finally{await tls.close();}
try{await connectTls({host:options.host,port:options.port,ca:options.ca,serverName:'wrong.example'});}catch(error){console.log('IDENTITY',error instanceof Error);}
await checkTlsNames(options);}
async function checkTlsNames(options:ConnectOptions){
let rejected=0;
for(const serverName of ${JSON.stringify(['localhost\0evil', '0x7f000001', '127.1', 'bad name'])}){
try{await connectTls({host:options.host,port:options.port,ca:options.ca,serverName});}catch(error){if(error instanceof Error)rejected++;}}
console.log('TLS NAMES',rejected);}
await checkLookup();await checkTcp();await checkTls();console.log('DONE');`;
}

export async function dnsConversation(app, reset = true) {
	const expected = ['LOOKUP 127.0.0.1 4', 'LITERAL 192.0.2.5', 'INVALID 18', 'TCP TCP hostname', 'TLS TLS hostname', 'IDENTITY true', 'TLS NAMES 4', 'DONE'];
	await app.waitLog(log => log === 'DONE');
	assert.deepEqual(app.logs, expected);
	if (reset) {
		const offset = app.logs.length;
		app.child.stdin.write('reset\n');
		await app.waitLog(log => log === 'DONE', offset);
		assert.deepEqual(app.logs.slice(offset), expected);
	}
}
