// SilicTS scalar-call and ordinary Array.map native conformance. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { root, runtime } from './thread-fixtures.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const scalar = `
		function directIncrement(value:u32):u32 { return value + u32(1); }
		function increment(value:u32):u32 { return value + u32(1); }
		function wide(value:u64):u64 { return value + u64('9007199254740993'); }
		function rounded(value:f32):f32 { return (value + f32(1)) - value; }
		function twice(value:int):int { return value * 2; }
		function positive(value:int):boolean { return value > 0; }
		let sum:u32=0;
		for(let i:u32=0;i<u32(20);i++){sum+=directIncrement(i);}
		console.log('direct',sum,wide(u64(2)),rounded(f32(16777216)));
		const numbers=[1,2,3];
		console.log('number map',numbers.map(twice).join(','),numbers.map(positive).join(','));
		const words:u32[]=[u32(0),u32(1),u32('4294967295')];
		console.log('typed map',words.map(increment).join(','));
		const wideValues:u64[]=[u64(0),u64(1)];
		console.log('wide map',wideValues.map(wide).join(','));
		console.log('done');`;
const dynamicSource = `function append(value:string|int):string|int{if(typeof value==='string')return value+1;return value+1;}
function narrow(value:u8):u8{return value+u8(1);}
const mixed:(string|int)[]=['x',2];console.log('dynamic',mixed.map(append).join(','));
const valid:u8[]=[u8(254)];console.log('typed',valid.map(narrow).join(','));
const wrapped:u8[]=[u8(255)];console.log('wrapped',wrapped.map(narrow).join(','));
function identity(value:u8):u8{return value;}
console.log('adapted',[300].map(identity).join(','));`;
const mapSource = `
			const source=[1,2,3];
			let count=0;
			const mapped=source.map((value,index,array)=>{count++;array.push(10);if(index===0&&array.length>2)array[2]=9;return value+index;});
			console.log('dense',mapped.length,1 in mapped,mapped.join(','),count,source.length);
			function withReceiver(this:{offset:int}, value:int):int{return this.offset+value;}
			console.log('receiver',[int(1),int(2)].map(withReceiver,{offset:int(10)}).join(','));
			try{[1,2,3].map(value=>{if(value===2)throw new Error('stop');console.log('visit',value);return value;});}
			catch(error){console.log('caught',error.message);}finally{console.log('finally');}
			console.log('done');`;
const budgetSource = `function direct(value:u8):u8{return value+u8(1);}function inc(value:u8):u8{return value+u8(1);}console.log(direct(u8(5)));console.log([u8(8)].map(inc).join(','));`;
const stackSource = `
			function leaf(value:u32):u32{return value+u32(1);}
			function descend(depth:int,value:u32):u32 {if(depth===0)return leaf(value);return descend(depth-1,value);}
			console.log(descend(29,u32(0)));console.log(descend(30,u32(0)));`;

const additionSource = `
			function add(a:int,b:int):int{return a+b;}
			function sum3(a:int,b:int,c:int):int{return a+b+c;}
			function same(a:int,b:int):boolean{return a===b;}
			function run():int{let total=0;for(let i=0;i<20;i++){total=add(total,i);total=sum3(total,i,1);}return total;}
			function count():int{let equal=0;for(let i=0;i<20;i++){if(same(i,3)){equal++;}}return equal;}
			console.log('numbers',run(),count());
			// A literal callback would run inside its caller.
			const next=(value:int):int=>add(value,1);
			console.log('map',[1,2,3].map(next).join(','));`;

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
function run(executable, args = []) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, encoding: 'latin1', input: 'quit\n', timeout: 20000 });
	assert.equal(result.error, undefined, result.error?.message);
	return { status: result.status, stderr: result.stderr, replies: decodeOutput(result.stdout) };
}

test('native scalar calls preserve direct, dynamic and Array.map semantics', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 600000,
}, async t => {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'native-calls-'));
	let sequence = 0, build = true;
	async function compile(source, opt = '2', { fixedShape = false, packageVersion } = {}) {
		const id = sequence++;
		const input = join(directory, `${id}.uvm`), ir = join(directory, `${id}.ll`);
		writeFileSync(input, compileSource(source, { fileName: join(directory, `${id}.ts`), target: 'desktop', packageVersion }));
		const result = await buildAot({ input, output: join(directory, `${id}.exe`), emitIr: ir, clang, opt, fixedShape }, { build, quiet: true });
		build = false;
		return { ...result, input, ir };
	}
	function equal(app, args = []) {
		const interpreted = run(app.runtime, [app.input, ...args]);
		const native = run(app.output, args);
		assert.deepEqual(native, interpreted);
		return native.replies[0];
	}

	for (const opt of ['0', '2']) {
		await t.test(`exact scalar kernels and generic Array.map at O${opt}`, async () => {
			const app = await compile(scalar, opt), snapshot = equal(app);
			assert.equal(snapshot.faulted, false);
			assert.deepEqual(snapshot.logs, ['direct 210 9007199254740995 0', 'number map 2,4,6 true,true,true', 'typed map 1,2,0', 'wide map 9007199254740993,9007199254740994', 'done']);
			const ir = readFileSync(app.ir, 'utf8');
			assert.match(ir, /define internal i32 @uvm_aot_scalar_kernel_\d+\(i32 %arg0\)/);
			assert.ok(/%kernel_result_\d+ = call i32 @uvm_aot_scalar_kernel_/.test(ir), 'the direct typed helper must use its private native kernel');
			assert.match(ir, /define i32 @uvm_aot_scalar_adapter_/);
			const bodies = [...ir.matchAll(/define internal [^\n]* @uvm_aot_scalar_kernel_\d+\([^]*?\n\}/g)].map(match => match[0]);
			assert.ok(bodies.length >= 5);
			for (const body of bodies) assert.doesNotMatch(body, /@uvm_aot_(?:tick|prepare_call|finish_call|primitive_op|add|mul|move|set_)/);
		});
	}
	await t.test('addition and equality helpers retain native kernels for strict numeric callers', async () => {
		const app = await compile(additionSource);
		const snapshot = equal(app);
		assert.equal(snapshot.faulted, false);
		assert.deepEqual(snapshot.logs, ['numbers 400 1', 'map 2,3,4']);
		const ir = readFileSync(app.ir, 'utf8');
		assert.ok([...ir.matchAll(/define internal i32 @uvm_aot_scalar_kernel_\d+\(i32 %arg0, i32 %arg1\)/g)].length >= 1, 'add is a scalar kernel');
		assert.match(ir, /define internal i32 @uvm_aot_scalar_kernel_\d+\(i32 %arg0, i32 %arg1, i32 %arg2\)/, 'sum3 is a scalar kernel');
		assert.match(ir, /define internal i1 @uvm_aot_scalar_kernel_\d+\(i32 %arg0, i32 %arg1\)/, 'same is a scalar kernel');
		// The front end already inlines add(total, i) in run. The map
		// callback still needs the two-argument kernel checked above.
		const bodies = ir.match(/^define internal i32 @uvm_aot_fn_\d+_fast\([^]*?^}/gm) ?? [];
		const run = bodies.find(body => /%kernel_result_\d+ = call i32 @uvm_aot_scalar_kernel_\d+\(i32 [^,\n]+, i32 [^,\n]+, i32 /.test(body));
		assert.ok(run, 'run calls the three-argument sum3 kernel');
		assert.match(run, /%primitive_\d+ = add i32 %left_\d+, %right_\d+[^]*?%kernel_result_\d+ = call/, 'native addition before sum3');
		assert.doesNotMatch(run, /call i32 @uvm_aot_(?:call|invoke|primitive)/);
		assert.ok(bodies.some(body => /%kernel_result_\d+ = call i1 @uvm_aot_scalar_kernel_\d+\(/.test(body)), 'count calls the same kernel');
	});
	await t.test('typed callbacks preserve explicit union dispatch and fixed-width wrapping', async () => {
		const app = await compile(dynamicSource);
		const snapshot = equal(app);
		assert.equal(snapshot.faulted, false);
		assert.deepEqual(snapshot.logs, ['dynamic x1,3', 'typed 255', 'wrapped 0', 'adapted 44']);
	});
	await t.test('map preserves dense length snapshot, mutation, captures, thisArg and exceptions', async () => {
		const app = await compile(mapSource);
		const snapshot = equal(app);
		assert.equal(snapshot.faulted, false);
		assert.deepEqual(snapshot.logs, ['dense 3 true 1,3,11 3 6', 'receiver 11,12', 'visit 1', 'caught stop', 'finally', 'done']);
	});
	await t.test('every explicit instruction budget keeps exact failure position and instruction charges', async () => {
		const app = await compile(budgetSource);
		const snapshot = equal(app);
		for (let budget = 1; budget <= snapshot.metrics.instructions + 1; budget++) equal(app, ['--budget', String(budget)]);
	});
	await t.test('scalar leaf calls keep the 32-frame limit', async () => {
		const app = await compile(stackSource);
		const snapshot = equal(app);
		assert.equal(snapshot.faulted, true);
		assert.match(snapshot.failure.message, /32 frames/);
	});
	await t.test('nested scalar branches charge only the calls and paths actually executed', async () => {
		const source = `
			function inc(n:int):int { return n+1; }
			function choose(b:boolean,n:int):int { if(b) return inc(n); return n; }
			function adjust(b:boolean,n:int):int { return choose(b,n)*2; }
			function calc(a:boolean,b:boolean,n:int):int {
				if(a) return adjust(b,n)+inc(n);
				return choose(b,n);
			}
			console.log(calc(false,false,2),calc(false,true,2),calc(true,false,2),calc(true,true,2));`;
		const fixed = await compile(source, '2', { packageVersion: 40, fixedShape: true });
		assert.deepEqual(equal(fixed).logs, ['2 3 7 9']);
		const ir = readFileSync(fixed.ir, 'utf8');
		const bodies = [...ir.matchAll(/define internal [^\n]* @uvm_aot_scalar_kernel_\d+\([^\n]*ptr %pending\)[^{]*\{([\s\S]*?)\n\}/g)];
		assert.equal(bodies.length, 3);
		for (const [, body] of bodies) {
			assert.match(body, /call .*@uvm_aot_scalar_kernel_/);
			assert.doesNotMatch(body, /@uvm_aot_(?:prepare_call|finish_call|set_number|move)\(/);
		}
		const budgeted = await compile(source, '2', { packageVersion: 40 });
		const total = equal(budgeted).metrics.instructions;
		for (const budget of [1, Math.floor(total/2), total-1, total, total+1])
			equal(budgeted, ['--budget', String(budget)]);
	});
	await t.test('conditional native calls can return on a shallow path at the stack limit', async () => {
		const app = await compile(`
			function inc(n:int):int { return n+1; }
			function choose(b:boolean,n:int):int { if(b) return inc(n); return n; }
			function descend(count:int,b:boolean,n:int):int {
				if(count===0) { const offset=n*2; return choose(b,n)+offset; }
				return descend(count-1,b,n);
			}
			if(descend(29,false,3)!==9) throw new Error('shallow arm failed');
			console.log(descend(29,true,3));`, '2', { packageVersion: 40, fixedShape: true });
		const snapshot = equal(app);
		assert.equal(snapshot.faulted, true);
		assert.equal(snapshot.failure.function, 'choose');
		assert.match(snapshot.failure.message, /32 frames/);
		// The fixed caller now uses a direct native body. Only the branch
		// entering inc checks depth. Its cold edge must report the same PC
		// as the interpreter, without setting up a managed frame.
		const ir = readFileSync(app.ir, 'utf8'), pc = snapshot.failure.pc;
		const caller = [...ir.matchAll(/^define internal [^@\n]+@uvm_aot_fn_(\d+)_bare\([^\n]*\{\n([^]*?)^\}/gm)]
			.find(([, , body]) => body.includes(`%kernel_result_${pc} = call i32 @uvm_aot_scalar_kernel_`));
		assert.ok(caller, 'expected direct native conditional call');
		const [, id, body] = caller;
		assert.ok(body.includes(`%fits_${pc} = icmp ult i32 %depth, 32\n  br i1 %fits_${pc}, label %call_${pc}, label %deep_${pc}`));
		const failure = body.split(`\ndeep_${pc}:\n`)[1].split(`\ncall_${pc}:\n`)[0];
		assert.ok(failure.includes(`@uvm_aot_attend(ptr %ctx, i32 ${id}, i32 ${pc}, i32 1)`));
		assert.doesNotMatch(body, /@uvm_aot_prepare_call\(/);
	});
});

test('native-call fixtures retain their interpreter semantics under the sound source contract', () => {
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'native-calls-source-'));
	const fixtures = [
		{ source: scalar, logs: ['direct 210 9007199254740995 0', 'number map 2,4,6 true,true,true', 'typed map 1,2,0', 'wide map 9007199254740993,9007199254740994', 'done'] },
		{ source: additionSource, logs: ['numbers 400 1', 'map 2,3,4'] },
		{ source: dynamicSource, logs: ['dynamic x1,3', 'typed 255', 'wrapped 0', 'adapted 44'] },
		{ source: mapSource, logs: ['dense 3 true 1,3,11 3 6', 'receiver 11,12', 'visit 1', 'caught stop', 'finally', 'done'] },
		{ source: budgetSource, logs: ['6', '9'] },
		{ source: stackSource, fault: /32 frames/ },
	];
	for (const [id, fixture] of fixtures.entries()) {
		const input = join(directory, id + '.uvm');
		writeFileSync(input, compileSource(fixture.source, { fileName: join(directory, id + '.ts'), target: 'desktop' }));
		const result = run(runtime, [input]);
		assert.equal(result.status, fixture.fault ? 1 : 0, result.stderr);
		const snapshot = result.replies[0];
		assert.equal(snapshot.faulted, !!fixture.fault);
		if (fixture.fault) assert.match(snapshot.failure.message, fixture.fault);
		else assert.deepEqual(snapshot.logs, fixture.logs);
	}
});
test('native calls diagnose narrowing adapters and reject mismatched stored callbacks, top types and sparse arrays', () => {
	const adapted = 'function narrow(value:u8):u8{return value;}console.log([300].map(narrow));';
	assert.throws(() => compileSource(adapted, {target:'desktop', warningsAsErrors:true}), /Implicit conversion .* to 'u8'/);
	const stored = 'function narrow(value:u8):u8{return value;}const f:(value:i32)=>u8=narrow;console.log(f(300));';
	assert.throws(() => compileSource(stored, {target:'desktop'}), /identical numeric signatures/);
	for (const source of [
		'const values:any[]=[300];console.log(values);',
		'const values:unknown[]=[300];console.log(values);',
		'const values=[1,2,3];delete values[1];console.log(values);',
	]) assert.throws(()=>compileSource(source,{target:'desktop'}),/any|unknown|[Hh]ole|delete|[Ss]parse/);
});

test('strict numeric kernels reject string callers instead of relying on runtime guards', () => {
	for (const source of [
		'function add(a:int,b:int):int{return a+b;}console.log(add("x",1));',
		'function sum3(a:int,b:int,c:int):int{return a+b+c;}console.log(sum3("x",1,2));',
		'function same(a:int,b:int):boolean{return a===b;}console.log(same("x","y"));',
	]) assert.throws(() => compileSource(source, {target: 'desktop'}), /[Aa]rgument|assignable|int|[Ss]calar/);
});
