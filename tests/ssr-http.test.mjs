// SilicTS bounded HTTP writer fast-path integration. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { startHost, fetchHttp } from './network-fixtures.mjs';

const root = resolve(import.meta.dirname, '..');
const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root,process.env.CARGO_TARGET_DIR) : join(root,'target'),
	'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
test('HTTP synchronous buffering preserves UTF-8, capacity, deadlines and response lifecycle', {timeout:60000}, async () => {
	await mkdir(join(root,'out'), {recursive:true});
	const directory = await mkdtemp(join(root,'out','ssr-http-'));
	const bytes = '😀漢&';
	const source = `import {createApp} from '@silicts/web';
	const app = createApp();
	app.get('/buffered', async (request,response) => {
		if (response.tryWrite('wrong')) throw new Error('Accepted before headers');
		const pending = response.write('prefix');
		if (response.tryWrite('wrong')) throw new Error('Accepted while writing');
		await pending;
		for (let index=0;index<1000;index++) {
			if (!response.tryWrite(${JSON.stringify(bytes)})) await response.write(${JSON.stringify(bytes)});
		}
		await response.end();
		if (response.tryWrite('wrong')) throw new Error('Accepted after end');
	});
	app.get('/deadline',async(request,response)=>{
		await response.write('prefix');
		await new Promise<void>(resolve=>setTimeout(resolve,70));
		if(response.tryWrite('wrong')) throw new Error('Skipped expired flush deadline');
		await response.write('suffix');
	});
	app.get('/empty',async(request,response)=>{
		response.status(204); await response.write('ignored');
		if(!response.tryWrite('ignored')) throw new Error('Bodyless write should complete');
	});
	const server = await app.listen({host:'127.0.0.1',port:0});console.log('PORT',(await server.info()).port);`;
	const input = join(directory,'app.uvm');
	await writeFile(input, compileSource(source,{fileName:join(directory,'main.ts'),target:'desktop'}));
	const host = startHost(runtime,[input],root);
	try {
		const port = await host.port();
		const response = await fetchHttp(port,'/buffered');
		assert.equal(response.status,200); assert.equal(response.body,'prefix'+bytes.repeat(1000));
		assert.equal((await fetchHttp(port,'/buffered',{method:'HEAD'})).body,'');
		const delayed = await fetchHttp(port,'/deadline');
		assert.equal(delayed.status,200); assert.equal(delayed.body,'prefixsuffix');
		const empty = await fetchHttp(port,'/empty');
		assert.equal(empty.status,204); assert.equal(empty.body,'');
	} finally {await host.stop();}
});
