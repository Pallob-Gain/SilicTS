// SilicTS WebSocket protocol peers and compiled fixtures. Project license not selected.
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
export const websocketSource = `import {createApp} from '@silicts/web';
import {upgrade} from '@silicts/websocket';
const app=createApp();
app.get('/echo',async(request,response)=>{
	const socket=await upgrade(request,response,{protocol:'silicts-test',origins:['http://allowed.test'],maxMessageBytes:8192});
	try {
		let message=await socket.receive();
		while(message!==null){await socket.send(message.data);message=await socket.receive();}
		console.log('CLOSE',socket.closeCode,socket.closeReason);
	} catch(error){console.log('WS ERROR',error instanceof Error);}
	finally {await socket.terminate();}
});
app.get('/timeout',async(request,response)=>{const socket=await upgrade(request,response);
	try {await socket.receive(20);}catch(error){console.log('TIMEOUT',socket.closed);}
	finally {await socket.terminate();}});
app.get('/',async(request,response)=>{await response.text('HTTP alive');});
const server=await app.listen({host:'127.0.0.1',port:0});console.log('PORT',(await server.info()).port);`;

export function clientFrame(opcode, data=Buffer.alloc(0), {final=true,masked=true,extra=0,lengthCode}={}) {
	const payload=Buffer.from(data), mask=Buffer.from([0x12,0x34,0x56,0x78]);
	const code=lengthCode ?? (payload.length<126?payload.length:126);
	const header=Buffer.alloc(2+(code===126?2:code===127?8:0)+(masked?4:0));
	header[0]=(final?128:0)|opcode|extra;header[1]=(masked?128:0)|code;
	if(code===126)header.writeUInt16BE(payload.length,2);
	if(code===127)header.writeBigUInt64BE(BigInt(payload.length),2);
	if(masked){mask.copy(header,header.length-4);for(let i=0;i<payload.length;i++)payload[i]^=mask[i%4];}
	return Buffer.concat([header,payload]);
}
export class Peer {
	constructor(socket){this.socket=socket;this.bytes=Buffer.alloc(0);this.closed=false;socket.on('data',bytes=>{this.bytes=Buffer.concat([this.bytes,bytes]);});socket.on('close',()=>{this.closed=true;});socket.on('error',()=>{this.closed=true;});}
	async wait(predicate,timeout=10000){const end=Date.now()+timeout;while(!predicate()){assert.ok(Date.now()<end,'WebSocket peer timed out');await delay(2);}}
	async read(length){await this.wait(()=>this.bytes.length>=length||this.closed);assert.ok(this.bytes.length>=length,`Unexpected EOF: wanted ${length}, have ${this.bytes.length}`);const result=this.bytes.subarray(0,length);this.bytes=this.bytes.subarray(length);return result;}
	async handshake(request){this.socket.write(request);await this.wait(()=>this.bytes.includes('\r\n\r\n')||this.closed);const end=this.bytes.indexOf('\r\n\r\n');assert.ok(end>=0,'Missing HTTP handshake response');const result=this.bytes.subarray(0,end+4).toString();this.bytes=this.bytes.subarray(end+4);return result;}
	async frame(){const head=await this.read(2);assert.equal(head[1]&128,0,'Server frames must not be masked');let length=head[1]&127;if(length===126)length=(await this.read(2)).readUInt16BE();else assert.notEqual(length,127,'Bounded server never uses 64-bit frame lengths');return {final:!!(head[0]&128),opcode:head[0]&15,bytes:await this.read(length)};}
	async message(){const chunks=[];let opcode;while(true){const frame=await this.frame();if(opcode===undefined)opcode=frame.opcode;else assert.equal(frame.opcode,0);chunks.push(frame.bytes);if(frame.final)return {opcode,bytes:Buffer.concat(chunks)};}}
	destroy(){this.socket.destroy();}
}
export function request(port,{path='/echo',origin='http://allowed.test',version='HTTP/1.1',key='dGhlIHNhbXBsZSBub25jZQ==',protocol='silicts-test',extra=''}={}) {
	return `GET ${path} ${version}\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: keep-alive, Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n${protocol?'Sec-WebSocket-Protocol: '+protocol+'\r\n':''}${origin?'Origin: '+origin+'\r\n':''}${extra}\r\n`;
}
export async function peer(port,tls){const socket=tls?connectTls({host:'127.0.0.1',port,servername:'localhost',...tls}):connect({host:'127.0.0.1',port});const connection=new Peer(socket);await new Promise((resolve,reject)=>{socket.once(tls?'secureConnect':'connect',resolve);socket.once('error',reject);});if(tls)assert.equal(socket.authorized,true);return connection;}
export async function upgradePeer(port,options={},prefix=Buffer.alloc(0),tls) {
	const connection=await peer(port,tls);const reply=await connection.handshake(Buffer.concat([Buffer.from(request(port,options)),prefix]));
	assert.match(reply,/^HTTP\/1\.1 101 /);assert.match(reply,/Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/i);
	return connection;
}
export async function websocketConversation(host,tls) {
	const port=await host.port();
	const connection=await upgradePeer(port,{},clientFrame(1,'coalesced'),tls);
	try {
		assert.deepEqual(await connection.message(),{opcode:1,bytes:Buffer.from('coalesced')});
		const unicode=Buffer.from('Hello € 🌍');
		connection.socket.write(Buffer.concat([clientFrame(1,unicode.subarray(0,7),{final:false}),clientFrame(9,'ping'),clientFrame(0,unicode.subarray(7))]));
		assert.deepEqual(await connection.frame(),{final:true,opcode:10,bytes:Buffer.from('ping')});
		assert.deepEqual(await connection.message(),{opcode:1,bytes:unicode});
		const binary=Buffer.alloc(7000);for(let i=0;i<binary.length;i++)binary[i]=i%256;
		const frame=clientFrame(2,binary);for(let i=0;i<frame.length;i+=83)connection.socket.write(frame.subarray(i,i+83));
		assert.deepEqual(await connection.message(),{opcode:2,bytes:binary});
		connection.socket.write(clientFrame(2));assert.deepEqual(await connection.message(),{opcode:2,bytes:Buffer.alloc(0)});
		const close=Buffer.from([3,232,...Buffer.from('done')]);connection.socket.write(clientFrame(8,close));
		assert.deepEqual(await connection.frame(),{final:true,opcode:8,bytes:close});await connection.wait(()=>connection.closed);
		await host.waitLog(log=>log==='CLOSE 1000 done');
	} finally {connection.destroy();}
}
