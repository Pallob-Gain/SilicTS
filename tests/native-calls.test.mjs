// SilicTS scalar-call and ordinary Array.map native conformance. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { root } from './thread-fixtures.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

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
	async function compile(source, opt = '2') {
		const id = sequence++;
		const input = join(directory, `${id}.uvm`), ir = join(directory, `${id}.ll`);
		writeFileSync(input, compileSource(source, { fileName: join(directory, `${id}.ts`), target: 'desktop' }));
		const result = await buildAot({ input, output: join(directory, `${id}.exe`), emitIr: ir, clang, opt }, { build, quiet: true });
		build = false;
		return { ...result, input, ir };
	}
	function equal(app, args = []) {
		const interpreted = run(app.runtime, [app.input, ...args]);
		const native = run(app.output, args);
		assert.deepEqual(native, interpreted);
		return native.replies[0];
	}
	const scalar = `
		function directIncrement(value:u32):u32 { return value + u32(1); }
		function increment(value:u32):u32 { return value + u32(1); }
		function wide(value:u64):u64 { return value + u64('9007199254740993'); }
		function rounded(value:f32):f32 { return (value + f32(1)) - value; }
		function twice(value:number):number { return value * 2; }
		function positive(value:number):boolean { return value > 0; }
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
	await t.test('guard misses preserve ordinary coercion and checked primitive conversion', async () => {
		const app = await compile(`
			function append(value:any){return value+1;}
			function narrow(value:u8):u8{return value+u8(1);}
			const mixed:any[]=['x',2];
			console.log('dynamic',mixed.map(append).join(','));
			const valid:any[]=[254];
			console.log('converted',valid.map(narrow).join(','));
			const invalid:any[]=[300];invalid.map(narrow);`);
		const snapshot = equal(app);
		assert.equal(snapshot.faulted, true);
		assert.deepEqual(snapshot.logs, ['dynamic x1,3', 'converted 255']);
	});
	await t.test('map preserves holes, length snapshot, mutation, captures, thisArg and exceptions', async () => {
		const app = await compile(`
			const source=[1,2,3]; delete source[1];
			let count=0;
			const mapped=source.map((value,index,array)=>{count++;array.push(10);if(index===0)array[2]=9;return value+index;});
			console.log('sparse',mapped.length,1 in mapped,mapped.join(','),count,source.length);
			function withReceiver(this:{offset:number}, value:number){return this.offset+value;}
			console.log('receiver',[1,2].map(withReceiver,{offset:10}).join(','));
			try{[1,2,3].map(value=>{if(value===2)throw 'stop';console.log('visit',value);return value;});}
			catch(error){console.log('caught',error);}finally{console.log('finally');}
			console.log('done');`);
		const snapshot = equal(app);
		assert.equal(snapshot.faulted, false);
		assert.deepEqual(snapshot.logs, ['sparse 3 false 1,,11 2 5', 'receiver 11,12', 'visit 1', 'caught stop', 'finally', 'done']);
	});
	await t.test('every explicit instruction budget keeps exact failure position and instruction charges', async () => {
		const app = await compile(`function direct(value:u8):u8{return value+u8(1);}function inc(value:u8):u8{return value+u8(1);}console.log(direct(u8(5)));console.log([u8(8)].map(inc).join(','));`);
		const snapshot = equal(app);
		for (let budget = 1; budget <= snapshot.metrics.instructions + 1; budget++) equal(app, ['--budget', String(budget)]);
	});
	await t.test('scalar leaf calls keep the 32-frame limit', async () => {
		const app = await compile(`
			function leaf(value:u32):u32{return value+u32(1);}
			function descend(depth:number,value:u32):u32 {if(depth===0)return leaf(value);return descend(depth-1,value);}
			console.log(descend(29,u32(0)));console.log(descend(30,u32(0)));`);
		const snapshot = equal(app);
		assert.equal(snapshot.faulted, true);
		assert.match(snapshot.failure.message, /32 frames/);
	});
});
