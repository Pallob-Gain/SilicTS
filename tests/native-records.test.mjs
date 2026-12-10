// SilicTS compact records and guarded native property-call conformance. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { root } from './thread-fixtures.mjs';
import { decodeOutput, replyLines } from '../tools/protocol.mjs';

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
function run(executable, args = []) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, encoding: 'latin1', input: 'quit\n', timeout: 20000 });
	assert.equal(result.error, undefined, result.error?.message);
	return { status: result.status, stderr: result.stderr, replies: decodeOutput(result.stdout) };
}
async function observe(executable, args) {
	const child = spawn(executable, args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	let buffer = '', stderr = '', closed = false, completed = false, instructions = 0;
	const logs = [];
	try {
		await new Promise((resolve, reject) => {
			const timeout = setTimeout(() => { child.kill(); reject(new Error(`Record async fixture timed out: ${stderr}`)); }, 15000);
			child.once('error', error => { clearTimeout(timeout); reject(error); });
			child.stderr.on('data', bytes => { stderr += bytes; });
			replyLines(child.stdout).on('data', bytes => {
				buffer += bytes;
				let newline;
				while ((newline = buffer.indexOf('\n')) >= 0) {
					const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
					if (!line) continue;
					try {
						const snapshot = JSON.parse(line);
						assert.equal(snapshot.faulted, false, JSON.stringify(snapshot.failure));
						logs.push(...snapshot.logs); instructions = snapshot.metrics.instructions;
						if (snapshot.logs.includes('done') && !completed) { completed = true; child.stdin.end('quit\n'); }
					} catch (error) { clearTimeout(timeout); child.kill(); reject(error); }
				}
			});
			child.once('close', code => {
				closed = true; clearTimeout(timeout);
				try { assert.equal(code, 0, stderr); assert.ok(completed, stderr); resolve(); } catch (error) { reject(error); }
			});
		});
		return { logs, instructions, stderr };
	} finally { if (!closed) { child.kill(); await new Promise(resolve => child.once('close', resolve)); } }
}

test('native records preserve object behavior while specializing own scalar slots', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 600000,
}, async t => {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'native-records-'));
	let sequence = 0, build = true;
	async function compile(source, opt = '2') {
		const id = sequence++, input = join(directory, `${id}.uvm`), ir = join(directory, `${id}.ll`);
		writeFileSync(input, compileSource(source, { fileName: join(directory, `${id}.ts`), target: 'desktop' }));
		const result = await buildAot({ input, output: join(directory, `${id}${process.platform === 'win32' ? '.exe' : '.native'}`), emitIr: ir, clang, opt }, { build, quiet: true });
		build = false;
		return { ...result, input, ir };
	}
	function equal(app, args = []) {
		const interpreted = run(app.runtime, [app.input, ...args]), native = run(app.output, args);
		assert.deepEqual(native, interpreted);
		return native.replies[0];
	}
	const records = `
		interface RecordValue { count:number; flag:boolean; wide:u64; rounded:f32; }
		function typed(){
		const record:RecordValue={count:1,flag:false,wide:u64('9007199254740993'),rounded:f32(16777216)};
		const alias=record;
		for(let i=0;i<8;i++){record.count=record.count+1;alias.flag=!alias.flag;}
		alias.wide=record.wide+u64(2);record.rounded=(record.rounded+f32(1))-record.rounded;
		console.log('record',record===alias,alias.count,record.flag,record.wide,record.rounded);
		}
		function numeric(){const exact={zero:-0,nan:0/0,fraction:1.25};console.log('number',1/exact.zero,exact.nan!==exact.nan,exact.fraction);}
		function json(){
		const parsed:any=JSON.parse('{"2":2,"first":1,"0":0,"first":3,"last":4}');
		parsed.first++;console.log('json',parsed.first,Object.keys(parsed).join(','));
		}
		function mutation(){
		const dynamic:any={x:1,y:2};const same=dynamic;let key='x';
		for(let i=0;i<4;i++){key=i%2===0?'x':'y';dynamic[key]=dynamic[key]+1;}
		console.log('keys',dynamic.x,dynamic.y);
		delete dynamic.x;dynamic.z=8;dynamic.x=9;
		console.log('mutation',same===dynamic,Object.keys(dynamic).join(','),same.x);
		}
		function kinds(){const dynamic:any={x:1};const same=dynamic;
		dynamic.x='text';console.log('kind',same.x);dynamic.x={inside:7};console.log('nested',same.x.inside);
		}
		function accessors(){
		let backing=4;const accessor={get value(){return backing;},set value(v:number){backing=v+1;}};
		accessor.value=8;console.log('accessor',accessor.value,backing);
		const inherited:any=Object.create(accessor);inherited.value=10;console.log('prototype',inherited.value,backing);
		}
		function descriptors(){class Described {y=12;z=8;x=9;get hidden(){return 1;}method(){return this.y;}}
		const dynamic=new Described();
		dynamic.y++;console.log('descriptor',dynamic.y,Object.keys(dynamic).join(','));
		}
		function exceptions(){
		try{const throwing={get value():number {throw 'getter';}};console.log(throwing.value);}
		catch(error){console.log('caught',error);}finally{console.log('finally');}}
		function guarded(){
		let calls=0;
		function read(value:any){console.log('before');const x=value.value;console.log('sum',x+1);}
		const accessor={get value():any{calls++;return 'text';}};
		read({value:2});read(accessor);read({value:'changed'});read(Object.create({value:4}));
		console.log('getter calls',calls);
		let changed:any={value:1};const alias=changed;
		for(let i=0;i<3;i++){if(i===1)alias.value='late';console.log('change',changed.value+1);}
		}
		typed();numeric();json();mutation();kinds();accessors();descriptors();exceptions();guarded();`;
	for (const opt of ['0', '2']) await t.test(`real compiler helpers and record semantics at LLVM O${opt}`, async () => {
		const app = await compile(records, opt), snapshot = equal(app);
		assert.equal(snapshot.faulted, false, JSON.stringify(snapshot.failure));
		assert.deepEqual(snapshot.logs, ['record true 9 false 9007199254740995 0', 'number -Infinity true 1.25', 'json 4 0,2,first,last', 'keys 3 4', 'mutation true y,z,x 9', 'kind text', 'nested 7', 'accessor 9 9', 'prototype 11 11', 'descriptor 13 y,z,x', 'caught getter', 'finally', 'before', 'sum 3', 'before', 'sum text1', 'before', 'sum changed1', 'before', 'sum 5', 'getter calls 1', 'change 2', 'change late1', 'change late1']);
		const ir = readFileSync(app.ir, 'utf8');
		assert.match(ir, /; Verified own-data property kernels: 2/);
		assert.match(ir, /call i32 @uvm_aot_try_property_call/);
		assert.match(ir, /i32 4, label %property_generic_/);
		assert.match(ir, /call i32 @uvm_aot_prepare_call/);
		assert.match(ir, /call i32 @uvm_aot_try_property_scalar/);
		assert.match(ir, /call i32 @uvm_aot_enter_strict/);
	});
	await t.test('interface assertions cannot bypass descriptors and read-only failures', async () => {
		const app = await compile(`const value:any={get x(){return 7;}};console.log('before',value.x);(value as {x:number}).x=9;console.log('unreachable');`);
		const snapshot = equal(app);assert.equal(snapshot.faulted, true);assert.deepEqual(snapshot.logs, ['before 7']);assert.match(snapshot.failure.message,/setter|read-only/);
	});
	await t.test('closures and async continuations preserve shared record identity', async () => {
		const app = await compile(`const record={count:1,flag:false};const alias=record;const read=()=>alias.count;async function update(){record.count=3;await Promise.resolve();alias.count=5;record.flag=true;console.log('resumed',read(),record===alias,record.flag);}console.log('initial',read());await update();console.log('final',record.count);console.log('done');`);
		const interpreted = await observe(app.runtime, [app.input]), native = await observe(app.output, []);
		assert.deepEqual(native, interpreted);assert.deepEqual(native.logs,['initial 1','resumed 5 true true','final 5','done']);
	});
	await t.test('scalar field guards after await continue without replaying earlier effects', async () => {
		const app = await compile(`const record:any={count:1};let gets=0;async function update(){const first=record.count+1;console.log('before await',first);await Promise.resolve();record.count='changed';console.log('after await',record.count+1);try{const value={get x():number{gets++;throw 'once';}};console.log(value.x+1);}catch(e){console.log('caught',e,gets);}console.log('done');}await update();`);
		const interpreted = await observe(app.runtime, [app.input]), native = await observe(app.output, []);
		assert.deepEqual(native, interpreted);assert.deepEqual(native.logs,['before await 2','after await changed1','caught once 1','done']);
	});
	for (const opt of ['0', '2']) await t.test(`bounded scalar call chains and packed field updates at LLVM O${opt}`, async () => {
		const app = await compile(`
			interface State { count:u32; gain:f32; wide:u64; active:boolean; }
			function leaf(a:u32,b:u32):u32{return a*b+u32(7);}
			function middle(x:u32):u32{return leaf(x,u32(3))+u32(1);}
			function chain(x:u32):u32{return middle(x)+u32(2);}
			function probe(){const value:State={count:u32(0),gain:f32(1),wide:u64('9007199254740993'),active:true};
			const alias=value;for(let i:u32=u32(0);i<u32(8);i++){value.count=chain(value.count);alias.gain=alias.gain+f32(0.25);value.active=!value.active;}
			console.log('packed-chain',value.count,alias.gain,value.wide,value.active);}
			probe();const dynamic:any='4';console.log('guarded-chain',chain(dynamic));
			function descend(n:number):u32{if(n===0)return chain(u32(2));return descend(n-1);}
			console.log('depth-ok',descend(20));console.log('depth-fault',descend(29));`, opt);
		const snapshot = equal(app);
		assert.deepEqual(snapshot.logs, ['packed-chain 32800 3 9007199254740993 true', 'guarded-chain 22', 'depth-ok 16']);
		assert.equal(snapshot.faulted, true);
		assert.match(snapshot.failure.message, /32 frames/);
		assert.match(readFileSync(app.ir,'utf8'), /alwaysinline strictfp/);
	});
	for (const opt of ['0', '2']) await t.test(`scalar liveness preserves catch values and never replays getters at LLVM O${opt}`, async () => {
		const app = await compile(`
			function probe(){
			const record={value:u32(7)};const first=record.value+u32(2);let calls=0;
			const throwing={get value():u32{calls++;throw 'once';}};
			try{const dead=record.value+u32(100);record.value=first;console.log(throwing.value+first);}
			catch(error){console.log('catch-live',first,record.value,calls,error);}
			const changed:any={get value():any{calls++;return 'text';}};
			const typed=changed as {value:number};console.log('fallback',typed.value+1,first,calls);
			for(let i=0;i<3;i++){const before=record.value;record.value=before+u32(1);console.log('loop-live',before,record.value);}
			}probe();`, opt);
		const snapshot = equal(app);
		assert.equal(snapshot.faulted, false);
		assert.deepEqual(snapshot.logs, ['catch-live 9 9 1 once', 'fallback text1 9 2', 'loop-live 9 10', 'loop-live 10 11', 'loop-live 11 12']);
	});
	await t.test('every explicit budget boundary retains property instruction charges and failure PCs', async () => {
		const app = await compile(`const value={x:1};value.x=2;console.log(value.x);`), snapshot = equal(app);
		for (let budget = 1; budget <= snapshot.metrics.instructions + 1; budget++) equal(app,['--budget',String(budget)]);
	});
	await t.test('property helper specialization preserves the original call-depth limit', async () => {
		const app = await compile(`const value={x:4};function descend(depth:number):number{if(depth===0)return value.x;return descend(depth-1);}console.log(descend(29));console.log(descend(30));`), snapshot = equal(app);
		assert.equal(snapshot.faulted,true);assert.match(snapshot.failure.message,/32 frames/);
	});
});
