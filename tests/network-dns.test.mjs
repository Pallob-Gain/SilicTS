// SilicTS compiled DNS and hostname transports. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { startHost } from './network-fixtures.mjs';
import { dnsPeers, dnsSource, dnsConversation } from './network-dns-fixtures.mjs';
const root = resolve(import.meta.dirname, '..');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'), 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
async function fixture(source) {
	await mkdir(join(root, 'out'), { recursive: true });
	const directory = await mkdtemp(join(root, 'out', 'network-dns-'));
	const input = join(directory, 'app.uvm');
	await writeFile(input, compileSource(source, { fileName: join(directory, 'main.ts'), target: 'desktop' }));
	return startHost(runtime, [input], root);
}
test('compiled DNS resolves IPv4/localhost and TCP/TLS preserve hostname identity through reset', { timeout: 30000 }, async () => {
	const peers = await dnsPeers(root);
	let app;
	try { app = await fixture(dnsSource(peers)); await dnsConversation(app); }
	finally { if (app) await app.stop(); await peers.close(); }
});
test('unresolved DNS rejects within its deadline without blocking application timers', { timeout: 15000 }, async () => {
	const app = await fixture(`import {lookup} from '@silicts/net';
		let ticks=0;const interval=setInterval(()=>{ticks++;},5);
		try{await lookup('unresolved.silicts.invalid',{timeoutMs:100});console.log('UNEXPECTED');}
		catch(error){console.log('DNS ERROR',error instanceof Error);}
		await new Promise<void>(resolve=>setTimeout(resolve,10));clearInterval(interval);
		console.log('OWNER FREE',ticks>0);console.log('DONE');`);
	try { await app.waitLog(log => log === 'DONE'); assert.deepEqual(app.logs, ['DNS ERROR true', 'OWNER FREE true', 'DONE']); }
	finally { await app.stop(); }
});
