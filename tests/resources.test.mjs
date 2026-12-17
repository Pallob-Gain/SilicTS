// SilicTS raw resources: original bytes, lazy ranges, and LLVM parity. Project license not selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { publicResources } from '../compiler/resources.mjs';
import { crc32 } from '../compiler/bytecode.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
const bytes = Buffer.from(Array.from({ length: 70000 }, (_, index) => index % 251));
const source = `import { info, read } from '@silicts/resources';
function check():void {
	const file = info('/payload.bin'); if (!file) throw new Error('missing');
	console.log('resource', file.route, file.byteLength);
	let sum = 0, offset = 0;
	while(offset < file.byteLength) {
		const part = read(file.id, offset, 4096);
		for(let index=0;index<part.length;index++) sum += part[index];
		offset += part.length;
	}
	console.log('sum', sum);
	console.log('eof', read(file.id,file.byteLength,1).length);
	console.log('missing', info('/missing') === null);
	const css = info('/style.css'); if(css) console.log(read(css.id,0,4096).toString());
}
check();`;

function execute(executable, args = []) {
	const run = spawnSync(executable, args, { cwd: root, windowsHide: true, input: 'reset\ndispose\nquit\n', encoding: 'latin1', timeout: 60000 });
	assert.equal(run.error, undefined, run.error?.message);
	assert.equal(run.status, 0, run.stdout + run.stderr);
	return decodeOutput(run.stdout);
}

test('raw public resources retain original bytes in embedded and relocated external LLVM packages', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 600000,
}, async () => {
	assert.ok(clang, missing);
	await mkdir(join(root, 'out'), { recursive: true });
	const directory = await mkdtemp(join(root, 'out', 'resources-'));
	const publicDir = join(directory, 'public'); await mkdir(publicDir);
	await writeFile(join(publicDir, 'payload.bin'), bytes);
	await writeFile(join(publicDir, 'style.css'), 'body { color: red; }');
	let built = false;
	for (const mode of ['embedded', 'external']) {
		const folder = join(directory, mode); await mkdir(folder);
		const artifact = compileSourceArtifact(source, { fileName: join(folder, 'main.ts'), target: 'desktop', assets: mode, publicDir });
		assert.equal(artifact.binary.subarray(0, 4).toString(), CURRENT_PACKAGE_MAGIC);
		const input = join(folder, 'app.uvm'); await writeFile(input, artifact.binary);
		if (mode === 'external') {
			assert.equal(artifact.assets.length, 2);
			await mkdir(join(folder, 'assets'));
			for (const asset of artifact.assets) await writeFile(join(folder, asset.path), asset.data);
			assert.ok(artifact.binary.length < bytes.length);
		}
		const app = await buildAot({ input, clang, opt: '2', output: join(directory, `${mode}-native`, process.platform === 'win32' ? 'app.exe' : 'app.native') }, { build: !built, quiet: true }); built = true;
		const interpreted = execute(app.runtime, [input]);
		const native = execute(app.output);
		assert.deepEqual(native, interpreted);
		assert.ok(native.every(item => !item.faulted));
		const expected = ['resource /payload.bin 70000', 'sum ' + bytes.reduce((sum, value) => sum + value, 0), 'eof 0', 'missing true', 'body { color: red; }'];
		assert.deepEqual(native[0].logs, expected); assert.deepEqual(native[1].logs, expected);
		if (mode === 'external') {
			for (const asset of artifact.assets) assert.deepEqual(await readFile(join(dirname(app.output), asset.path)), asset.data);
			const corrupted = Buffer.from(artifact.assets[0].data); corrupted[0] ^= 1;
			await writeFile(join(dirname(app.output), artifact.assets[0].path), corrupted);
			const result = spawnSync(app.output, [], { input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
			assert.equal(result.status, 1); assert.match(result.stdout, /checksum mismatch/);
		}
	}
});

test('public resource compiler rejects unsafe filenames and preserves raw binary content', async () => {
	const directory = await mkdtemp(join(root, 'out', 'resource-paths-'));
	await writeFile(join(directory, 'image.png'), bytes);
	assert.deepEqual(publicResources(directory, 'embedded')[0].data, bytes);
	await writeFile(join(directory, 'unsafe name.txt'), 'no');
	assert.throws(() => publicResources(directory, 'embedded'), /filename/);
});


test('resource read v2 delivers an owned writable Buffer and v1 packages remain compatible',async()=>{
	await mkdir(join(root,'out'),{recursive:true});
	const directory=await mkdtemp(join(root,'out','resource-owned-')),publicDir=join(directory,'public');await mkdir(publicDir);
	await writeFile(join(publicDir,'bytes.bin'),Buffer.from([1,2,3,4,5,6]));
	const owned=`import {info,read} from '@silicts/resources';const file=info('/bytes.bin');if(!file)throw new Error('missing');
const first=read(file.id,0,4);console.log('BUFFER',Buffer.isBuffer(first),first.readUInt16LE(0));
const alias=first.subarray(1,3);alias[0]=99;console.log('ALIAS',first[1],first.length,alias.length);
const second=read(file.id,0,4);console.log('INDEPENDENT',second[1],second!==first);
console.log('EOF',read(file.id,6,1).length);try{read(file.id,0,4097);}catch(error){console.log('BOUND',error instanceof Error);}`;
	const runtime=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
	const input=join(directory,'owned.uvm'),artifact=compileSourceArtifact(owned,{fileName:join(directory,'main.ts'),target:'desktop',assets:'embedded',publicDir});
	await writeFile(input,artifact.binary);
	const snapshots=execute(runtime,[input]);
	assert.deepEqual(snapshots[0].logs,['BUFFER true 513','ALIAS 99 4 2','INDEPENDENT 2 true','EOF 0','BOUND true']);
	assert.deepEqual(snapshots[1].logs,snapshots[0].logs);assert.ok(snapshots.every(snapshot=>!snapshot.faulted));
	const legacy=compileSourceArtifact(`import{read}from'@silicts/resources';const bytes=Buffer.from(read(0,0,4));console.log('LEGACY',bytes.toString('hex'));`,{fileName:join(directory,'legacy.ts'),target:'desktop',assets:'embedded',publicDir}).binary;
	const name=Buffer.from('uvm.resource.read'),position=legacy.indexOf(name);assert.ok(position>=0);assert.equal(legacy.indexOf(name,position+1),-1);
	const version=position+name.length;assert.equal(legacy.readUInt16LE(version),2);legacy.writeUInt16LE(1,version);legacy.writeUInt32LE(crc32(legacy.subarray(16)),12);
	const oldInput=join(directory,'legacy.uvm');await writeFile(oldInput,legacy);const old=execute(runtime,[oldInput]);
	assert.deepEqual(old[0].logs,['LEGACY 01020304']);assert.deepEqual(old[1].logs,old[0].logs);assert.ok(old.every(snapshot=>!snapshot.faulted));
	legacy.writeUInt16LE(3,version);legacy.writeUInt32LE(crc32(legacy.subarray(16)),12);const unknown=join(directory,'unknown.uvm');await writeFile(unknown,legacy);
	const rejected=spawnSync(runtime,[unknown,'--inspect'],{cwd:root,windowsHide:true,encoding:'latin1',timeout:10000});
	assert.equal(rejected.status,1);assert.match(rejected.stderr,/unsupported native import name or version/);
});
