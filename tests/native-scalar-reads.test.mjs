// SilicTS guarded native field/binary reads and strict continuation. No license selected.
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
	return { status: result.status, stderr: result.stderr, snapshots: decodeOutput(result.stdout) };
}
test('guarded scalar reads retain native widths, conversions, aliases and failure PCs', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 480000,
}, async t => {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'native-scalar-reads-'));
	let sequence = 0, build = process.env.UVM_TEST_AOT_NO_BUILD !== '1';
	async function compile(source, opt) {
		const id = sequence++, input = join(directory, `${id}.uvm`), ir = join(directory, `${id}.ll`);
		writeFileSync(input, compileSource(source, { fileName: join(directory, `${id}.ts`), target: 'desktop' }));
		const app = await buildAot({ input, output: join(directory, `${id}${process.platform === 'win32' ? '.exe' : '.native'}`), emitIr: ir, clang, opt }, { build, quiet: true });
		build = false;
		return { ...app, input, ir };
	}
	const kinds = ['u8', 'i8', 'u16', 'i16', 'u32', 'i32', 'u64', 'i64', 'f32', 'f64', 'usize', 'isize'];
	const packed = kinds.map(kind => `function check_${kind}(){const a=new PackedArray<${kind}>([1,2,3,4]);const b=a.subarray(1,3);for(let i=0;i<2;i++){b[i]=b[i]+${kind}(2);}console.log('${kind}',a[1]+a[2]);}check_${kind}();`).join('\n');
	const source = packed + `
		function convertField(v:{x:u32}){console.log('converted field',v.x+u32(2));}
		const point={x:u32(3)};convertField(point);
		function roundedField(v:{x:f32}){console.log('rounded field',v.x+f32(0.25));}
		const fractional={x:f32(1.125)};roundedField(fractional);
		const wide=new PackedArray<u64>([u64('9007199254740993')]);console.log('exact',wide[0]+u64(2));
		const signed=new PackedArray<f64>([-0.0]);console.log('signed zero',f64(1)/signed[0]);
		const bytes=new Uint8Array([2,4]);const alias=bytes.subarray(0);alias[0]=7;
		console.log('bytes',bytes[0]+bytes[1]);
		console.log('done');`;
	for (const opt of ['0', '2']) await t.test(`native indexed and field arithmetic at LLVM O${opt}`, async () => {
		const app = await compile(source, opt);
		const interpreted = run(app.runtime, [app.input]), native = run(app.output);
		assert.deepEqual(native, interpreted);
		assert.equal(native.snapshots[0].faulted, false, JSON.stringify(native.snapshots[0].failure));
		assert.deepEqual(native.snapshots[0].logs, [
			...kinds.map(kind => `${kind} 9`), 'converted field 5', 'rounded field 1.375',
			'exact 9007199254740995', 'signed zero -Infinity', 'bytes 11', 'done',
		]);
		const ir = readFileSync(app.ir, 'utf8');
		// Each packed width uses its exact scalar ABI tag. Width aliases share storage.
		const reads = [...ir.matchAll(/call i32 @uvm_aot_buffer_get_scalar\(ptr %ctx, i32 \d+, i32 (\d+), i32 \d+, i32 (\d+), ptr /g)];
		assert.deepEqual(new Set(reads.map(([, selector, kind]) => selector + '/' + kind)),
			new Set(['58/1', '59/2', '60/3', '61/4', '62/5', '63/6', '64/7', '65/8', '66/9', '67/11']));
		const fields = [...ir.matchAll(/call i32 @uvm_aot_field_get_scalar\(ptr %ctx, i32 \d+, i32 \d+, i32 \d+, i32 (\d+), ptr /g)];
		assert.deepEqual(new Set(fields.map(([, kind]) => Number(kind))), new Set([5, 9])); // u32 and f32
		assert.match(ir, /call i32 @uvm_aot_fn_0_fast\(/);
		assert.match(ir, /call i32 @uvm_aot_fn_0_budgeted\(/);
	});
	await t.test('out of range keeps the original result or failure', async () => {
		const app = await compile(`const values=new PackedArray<u32>(1);console.log('before');console.log(values[2]+u32(1));`, '2');
		assert.deepEqual(run(app.output), run(app.runtime, [app.input]));
	});
	await t.test('unsafe dynamic fields and forged view kinds fail before lowering', () => {
		const options = { fileName: join(directory, 'bad.ts'), target: 'desktop' };
		assert.throws(() => compileSource('const point:any={x:3};console.log(point.x);', options), /any is not supported/);
		assert.throws(() => compileSource('const values=new Uint8Array([2]) as PackedArray<u32>;console.log(values[0]);', options),
			/Unsafe type assertion: a genuine PackedArray/);
	});
});
