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

test('strict record checks reject erased types, forged writable fields and incompatible values', () => {
	for (const [source, diagnostic] of [
		[`const record:any={x:1};record.x='text';`, /any is not supported/],
		[`const record={x:1};record.x='text';`, /not assignable/],
		[`const record={get x(){return 7;}};(record as {x:f64}).x=9;`, /readonly property x cannot become mutable/],
		[`const record={get value(){return 'text';}};const typed=record as {value:f64};`, /Unsafe type assertion|not comparable/],
		[`const inherited=Object.create({value:4});`, /not assignable.*null/],
		[`const record={x:1};delete record.x;`, /must be optional/],
		[`function chain(x:u32):u32{return x;}chain('4');`, /not assignable/],
	]) assert.throws(() => compileSource(source, { fileName: join(root, 'out', 'strict-record.ts'), target: 'desktop', packageVersion: 40 }), diagnostic);
});

test('native records preserve object behavior while specializing own scalar slots', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 600000,
}, async t => {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'native-records-'));
	let sequence = 0, build = process.env.UVM_TEST_AOT_NO_BUILD !== '1';
	async function compile(source, opt = '2') {
		const id = sequence++, input = join(directory, `${id}.uvm`), ir = join(directory, `${id}.ll`);
		writeFileSync(input, compileSource(source, { fileName: join(directory, `${id}.ts`), target: 'desktop', packageVersion: 40 }));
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
		interface RecordValue { count:f64; flag:boolean; wide:u64; rounded:f32; }
		function typed(){
		const record:RecordValue={count:1,flag:false,wide:u64('9007199254740993'),rounded:f32(16777216)};
		const alias=record;
		for(let i=0;i<8;i++){record.count=record.count+1;alias.flag=!alias.flag;}
		alias.wide=record.wide+u64(2);record.rounded=(record.rounded+f32(1))-record.rounded;
		console.log('record',record===alias,alias.count,record.flag,record.wide,record.rounded);
		}
		function numeric(){const exact={zero:-f64(0),nan:f64(0)/0,fraction:1.25};console.log('number',1/exact.zero,exact.nan!==exact.nan,exact.fraction);}
		function json(){
		try{JSON.parse<Record<string,f64>>('{"2":2,"first":1,"0":0,"first":3,"last":4}');}
		catch(error){console.log('duplicate',error.name,error.message);}
		const parsed=JSON.parse<Record<string,f64>>('{"2":2,"first":3,"0":0,"last":4}');
		parsed.first++;console.log('json',parsed.first,Object.keys(parsed).join(','));
		}
		function mutation(){
		const dynamic:Record<string,f64>={x:1,y:2};const same=dynamic;let key='x';
		for(let i=0;i<4;i++){key=i%2===0?'x':'y';dynamic[key]=dynamic[key]+1;}
		console.log('keys',dynamic.x,dynamic.y);
		delete dynamic.x;dynamic.z=8;dynamic.x=9;
		console.log('mutation',same===dynamic,Object.keys(dynamic).join(','),same.x);
		}
		function adjust(d:Record<string,f64>,key:string) {
			d[key]=d[key]+1;
			d[key]+=2;
			const before=d[key]++;
			d.x+=0.25;
			d['x']=d['x']+2;
			console.log('dict',before,d[key],d.x);
		}
		function kinds(){const dynamic:{x:f64|string|{inside:f64}}={x:1};const same=dynamic;
		dynamic.x='text';console.log('kind',same.x);dynamic.x={inside:7};
		const nested=same.x;if(typeof nested==='object')console.log('nested',nested.inside);
		}
		function accessors(){
		let backing:f64=4;const accessor={get value(){return backing;},set value(v:f64){backing=v+1;}};
		accessor.value=8;console.log('accessor',accessor.value,backing);
		class Base {get value(){return backing;}set value(v:f64){backing=v+1;}}
		class Inherited extends Base {}
		const inherited=new Inherited();inherited.value=10;console.log('prototype',inherited.value,backing);
		}
		function descriptors(){class Described {y=12;z=8;x=9;get hidden(){return 1;}method(){return this.y;}}
		const dynamic=new Described();
		dynamic.y++;console.log('descriptor',dynamic.y,Object.keys(dynamic).join(','));
		}
		function exceptions(){
		try{const throwing={get value():f64 {throw new Error('getter');}};console.log(throwing.value);}
		catch(error){console.log('caught',error.message);}finally{console.log('finally');}}
		function plusOne(value:f64|string):f64|string {
			if(typeof value==='number')return value+1;
			return value+1;
		}
		function guarded(){
		let calls=0;
		function read(value:{readonly value:f64|string}){console.log('before');const x=value.value;console.log('sum',plusOne(x));}
		const accessor={get value(){calls++;return 'text';}};
		class Base {get value():f64{return 4;}} class Inherited extends Base {}
		read({value:2});read(accessor);read({value:'changed'});read(new Inherited());
		console.log('getter calls',calls);
		const changed:{value:f64|string}={value:1};const alias=changed;
		for(let i=0;i<3;i++){if(i===1)alias.value='late';console.log('change',plusOne(changed.value));}
		}
		typed();numeric();json();mutation();adjust({x:16777216,y:2},'x');kinds();accessors();descriptors();exceptions();guarded();`;
	for (const opt of ['0', '2']) await t.test(`real compiler helpers and record semantics at LLVM O${opt}`, async () => {
		const app = await compile(records, opt), snapshot = equal(app);
		assert.equal(snapshot.faulted, false, JSON.stringify(snapshot.failure));
		assert.deepEqual(snapshot.logs, ['record true 9 false 9007199254740995 0', 'number -Infinity true 1.25',
			'duplicate SyntaxError JSON duplicate at $.first (byte 23)', 'json 4 0,2,first,last',
			'keys 3 4', 'mutation true y,z,x 9', 'dict 16777219 16777222.25 16777222.25', 'kind text', 'nested 7', 'accessor 9 9', 'prototype 11 11', 'descriptor 13 y,z,x', 'caught getter', 'finally', 'before', 'sum 3', 'before', 'sum text1', 'before', 'sum changed1', 'before', 'sum 5', 'getter calls 1', 'change 2', 'change late1', 'change late1']);
		const ir = readFileSync(app.ir, 'utf8');
		assert.match(ir, /; Verified own-data property kernels: 2/);
		assert.match(ir, /call i32 @uvm_aot_try_property_call/);
		assert.match(ir, /i32 4, label %property_generic_/);
		assert.match(ir, /call i32 @uvm_aot_prepare_call/);
		// Only keys with an accessor keep the helper and its guarded kernel.
		assert.match(ir, /call i32 @uvm_aot_property_get_scalar/);
		// A verified UVM40 scalar mismatch traps at the checked read instead
		// of restarting the function and replaying an accessor.
		assert.match(ir, /br i1 %mixed_tag_\d+, label %read_trap_\d+, label %produced_\d+/);
		assert.doesNotMatch(ir, /call i32 @uvm_aot_enter_strict/);
	});
	await t.test('a writable interface cannot bypass a rejecting setter', async () => {
		const app = await compile(`const value={get x():f64{return 7;},set x(v:f64){throw new Error('read-only');}};console.log('before',value.x);(value as {x:f64}).x=9;console.log('unreachable');`);
		const interpreted = run(app.runtime, [app.input]), native = run(app.output);
		assert.deepEqual(native, interpreted);
		assert.equal(native.status, 1);
		assert.deepEqual(native.replies.flatMap(snapshot => snapshot.logs), ['before 7']);
		const final = native.replies.at(-1);
		assert.equal(final.faulted, true);
		assert.equal(final.failure.message, 'read-only');
	});
	await t.test('closures and async continuations preserve shared record identity', async () => {
		const app = await compile(`
			const record={count:f64(1),flag:false};const alias=record;const read=()=>alias.count;
			async function update(){
				record.count=3;await Promise.resolve();alias.count=5;record.flag=true;
				console.log('resumed',read(),record===alias,alias.flag);
			}
			console.log('initial',read());await update();console.log('final',record.count);console.log('done');`);
		const interpreted = await observe(app.runtime, [app.input]), native = await observe(app.output, []);
		assert.deepEqual(native, interpreted);assert.deepEqual(native.logs,['initial 1','resumed 5 true true','final 5','done']);
	});
	await t.test('scalar field guards after await continue without replaying earlier effects', async () => {
		const app = await compile(`
			const record:{count:f64|string}={count:1};const alias=record;let gets=0;
			function plusOne(x:f64|string){if(typeof x==='number')return x+1;return x+1;}
			async function update(){
				const first=plusOne(record.count);console.log('before await',first);
				await Promise.resolve();record.count='changed';
				console.log('after await',plusOne(alias.count));
				try{const value={get x():f64{gets++;throw new Error('once');}};console.log(value.x+1);}
				catch(e){console.log('caught',e.message,gets);}
				console.log('done');
			}await update();`);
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
			probe();const dynamic=JSON.parse<string>('"4"');console.log('guarded-chain',chain(u32(Number(dynamic))));
			function descend(n:f64):u32{if(n===0)return chain(u32(2));return descend(n-1);}
			console.log('depth-ok',descend(20));console.log('depth-fault',descend(29));`, opt);
		const snapshot = equal(app);
		assert.deepEqual(snapshot.logs, ['packed-chain 32800 3 9007199254740993 true', 'guarded-chain 22', 'depth-ok 16']);
		assert.equal(snapshot.faulted, true);
		assert.match(snapshot.failure.message, /32 frames/);
		assert.match(readFileSync(app.ir,'utf8'), /alwaysinline \{/);
	});
	for (const opt of ['0', '2']) await t.test(`scalar liveness preserves catch values and never replays getters at LLVM O${opt}`, async () => {
		const app = await compile(`
			function probe(){
			const record={value:u32(7)};const first=record.value+u32(2);let calls=0;
			const throwing={get value():u32{calls++;throw new Error('once');}};
			try{const dead=record.value+u32(100);record.value=first;console.log(throwing.value+first);}
			catch(error){console.log('catch-live',first,record.value,calls,error.message);}
			const changed={get value():f64|string{calls++;return 'text';}};
			const typed:{readonly value:f64|string}=changed;const fallback=typed.value;
			console.log('fallback',typeof fallback==='number'?fallback+1:fallback+1,first,calls);
			for(let i=0;i<3;i++){const before=record.value;record.value=before+u32(1);console.log('loop-live',before,record.value);}
			}probe();`, opt);
		const snapshot = equal(app);
		assert.equal(snapshot.faulted, false);
		assert.deepEqual(snapshot.logs, ['catch-live 9 9 1 once', 'fallback text1 9 2', 'loop-live 9 10', 'loop-live 10 11', 'loop-live 11 12']);
	});
	await t.test('every explicit budget boundary retains property instruction charges and failure PCs', async () => {
		// A parameter retains the actual field store and load. A closed
		// startup literal could instead be entirely scalarized.
		const app = await compile(`function write(value:{x:int}){value.x=2;console.log(value.x);}write({x:1});`), snapshot = equal(app);
		const ir = readFileSync(app.ir, 'utf8');
		assert.match(ir, /call i32 @uvm_aot_field_set\(/);
		assert.match(ir, /call i32 @uvm_aot_field_get\(/);
		assert.deepEqual(snapshot.logs, ['2']);
		for (let budget = 1; budget <= snapshot.metrics.instructions + 1; budget++) equal(app,['--budget',String(budget)]);
	});
	await t.test('property helper specialization preserves the original call-depth limit', async () => {
		const app = await compile(`
			function descend(depth:f64,value:{readonly x:f64}):f64{
				if(depth===0)return value.x;
				return descend(depth-1,value);
			}
			// A list that also holds an accessor under the same key keeps the
			// guarded helper and its logical frame.
			const probed={get x():f64{return 9;}};console.log(probed.x);
			const inputs:{readonly x:f64}[]=[{x:f64(4)},probed];const value=inputs[0];
			console.log(descend(29,value));console.log(descend(30,value));`);
		const snapshot = equal(app);
		assert.match(readFileSync(app.ir,'utf8'), /call i32 @uvm_aot_try_property_call/);
		assert.deepEqual(snapshot.logs, ['9', '4']);
		assert.equal(snapshot.faulted,true);assert.match(snapshot.failure.message,/32 frames/);
	});
	await t.test('direct field access preserves the 32-frame limit without a property call', async () => {
		const app = await compile(`
			function descend(depth:f64,value:{readonly x:f64}):f64{
				if(depth===0)return value.x;
				return descend(depth-1,value);
			}
			const value={x:f64(4)};console.log(descend(30,value));console.log(descend(31,value));`);
		const ir = readFileSync(app.ir, 'utf8');
		assert.doesNotMatch(ir, /call i32 @uvm_aot_try_property_call/);
		assert.match(ir, /call i32 @uvm_aot_field_get/);
		const snapshot = equal(app);
		assert.deepEqual(snapshot.logs, ['4']);
		assert.equal(snapshot.faulted, true);
		assert.match(snapshot.failure.message, /32 frames/);
	});
});
