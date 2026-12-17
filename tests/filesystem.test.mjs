// SilicTS filesystem integration and reachability checks. Project license not selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { startHost } from './network-fixtures.mjs';
import { filesystemSource, filesystemLogs } from './filesystem-fixtures.mjs';
import { packageSections } from './package-sections.mjs';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const runtime=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');

test('filesystem imports are opt-in and cannot forge native file capabilities',()=>{
	const options={fileName:join(root,'out','fs-unused.ts'),target:'desktop'};
	for(const source of [`import {mount} from '@silicts/fs';console.log('plain');`,`import {mount} from '@silicts/fs';async function unused(){await mount('flash');}console.log('plain');`]) {
		const binary=compileSource(source,options);
		assert.equal(binary.includes(Buffer.from('silicts.fs.')),false,'Unused filesystem import must not link native bindings');
		assert.equal(binary.readUInt16LE(packageSections(binary).drives),0,'Unused filesystem import must not reserve board drives');
	}
	assert.throws(()=>compileSource(`import {fsRead} from '../sdk/fs/native';import type {NativeFileHandle} from '../sdk/fs/types';await fsRead(1 as unknown as NativeFileHandle,1,-1);`,options),/a genuine sdk:filesystemHandle value is required/);
});

test('compiled filesystem performs bounded I/O, preserves data across mounts and returns recoverable errors',{timeout:60000},async()=>{
	await mkdir(join(root,'out'),{recursive:true}); const directory=await mkdtemp(join(root,'out','filesystem-test-'));
	const input=join(directory,'app.uvm'); const binary=compileSource(filesystemSource,{fileName:join(directory,'main.ts'),target:'desktop'});
	// Scalar option records select v34 alongside the existing filesystem sections.
	assert.equal(binary.subarray(0,4).toString(),CURRENT_PACKAGE_MAGIC); await writeFile(input,binary);
	const host=startHost(runtime,[input],root);
	try { await host.waitLog(log=>log==='DONE'); assert.deepEqual(host.logs,filesystemLogs); }
	finally { await host.stop(); }
});

test('reset cancels previous filesystem work and remounts persistent data',{timeout:30000},async()=>{
	await mkdir(join(root,'out'),{recursive:true}); const directory=await mkdtemp(join(root,'out','filesystem-reset-'));
	const input=join(directory,'app.uvm');
	await mkdir(join(input+'.storage','flash'),{recursive:true});
	await writeFile(input,compileSource(`import * as fs from '@silicts/fs';
		await fs.mount('flash');let counter:f64=0;
		try{counter=Number(await fs.readFile('/flash/count','utf8'));}catch(error){if(!(error instanceof fs.FsError)||error.code!=='ENOENT')throw error;}
		await fs.writeFile('/flash/count',String(counter+1));
		const held=await fs.open('/flash/count');console.log('COUNT',counter+1);
		await new Promise<void>(resolve=>setTimeout(resolve,60000));await held.close();console.log('BAD old timer');`,{fileName:join(directory,'main.ts'),target:'desktop'}));
	const host=startHost(runtime,[input],root);
	try {
		await host.waitLog(log=>log==='COUNT 1'); const offset=host.logs.length;
		host.child.stdin.write('reset\n'); await host.waitLog(log=>log==='COUNT 2',offset);
		assert.ok(!host.logs.includes('BAD old timer'));
	} finally { await host.stop(); }
});

test('repeated open and close reuses class metadata without exhausting managed containers',{timeout:45000},async()=>{
	await mkdir(join(root,'out'),{recursive:true}); const directory=await mkdtemp(join(root,'out','filesystem-handles-'));
	const input=join(directory,'app.uvm');
	await writeFile(input,compileSource(`import * as fs from '@silicts/fs';
		await fs.format('flash');await fs.mount('flash');await fs.writeFile('/flash/data','stable');
		for(let index=0;index<256;index++) {
			const file=await fs.open('/flash/data');await file.close();
			if((index+1)%64===0)console.log('OPEN',index+1);
		}
		await fs.unmount('flash');console.log('DONE');`,{fileName:join(directory,'main.ts'),target:'desktop'}));
	const host=startHost(runtime,[input],root);
	try {
		for(const count of [64,128,192,256])await host.waitLog(log=>log==='OPEN '+count);
		await host.waitLog(log=>log==='DONE');
	} finally { await host.stop(); }
});
