// SilicTS UVM40 callback adapters. Project license not yet selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { MACHINE_OP as M } from '../compiler/numeric-bytecode.mjs';
import { previewSdk } from '../tools/numeric-codemod.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-machine-adapters-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const sdkDirectory = path.join(root, 'sdk');
for (const [name, source] of previewSdk().files) {
	const file = path.join(sdkDirectory, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, source);
}

function compile(source, logs, options = {}) {
	const { binary, sourceMap, warnings } = compileSourceArtifact(source, {
		fileName: path.join(root, 'main.ts'), sdkDirectory, target: 'desktop', numerics: 'machine', packageVersion: 40, ...options,
	});
	const adapters = sourceMap.functions.filter(({ name }) => name.startsWith('__numeric_adapter_')).map(({id}) => {
		const first = instructionOffset(binary, id);
		return Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => {
			const offset = first + 8 * pc, c = binary.readUInt32LE(offset + 4);
			return { op: binary[offset], kind: c & 255, selector: (c >>> 8) & 255 };
		});
	});
	// This compiler suite also runs on hosts without the private Rust target.
	// Set SILICTS_MACHINE_RUNTIME to execute each artifact with the preview.
	if (process.env.SILICTS_MACHINE_RUNTIME && logs) {
		const file = path.join(root, 'app.uvm');
		fs.writeFileSync(file, binary);
		const proc = spawnSync(process.env.SILICTS_MACHINE_RUNTIME, [file], { windowsHide: true });
		if (proc.error) throw proc.error;
		assert.equal(proc.status, 0, proc.stderr.toString());
		const [frame] = decodeOutput(proc.stdout);
		assert.equal(frame.faulted, false, frame.failure);
		assert.deepEqual(frame.logs, logs);
	}
	return { adapters, warnings };
}

test('reassigned callback fields preserve the original inferred word and numeric forwarding stays bounded', () => {
	compile(`
		const record = { read: () => 1 };
		class Box { read = () => 2; }
		const box = new Box();
		record.read = () => 3;
		box.read = () => 4;
		function identity<T extends NativeNumeric>(x:T){ return x; }
		function forward<T extends NativeNumeric>(x:T){ return identity(x); }
		console.log(record.read() + box.read(), forward(u8(42)));
	`, ['7 42']);
	assert.throws(() => compile('const r={read:()=>1};r.read=():u8=>u8(3);'), /disjoint|identical numeric/);
	assert.throws(() => compile(`
		function byte<T extends i8 | u8>(x:T){return x;}
		function wider<T extends NativeNumeric>(x:T){return byte(x);}
		console.log(wider(1));
	`), /Generic constraint/);
});

test('module callback conversion reuses one value across separate functions and parenthesized references', () => {
	const source = `
		let count:i32=0;
		function twice(x:i32):i32 { count++; return x*2; }
		function keep(cb:(x:u8)=>u8){return cb;}
		function nested(){return keep((twice));}
		const callback=nested();
		console.log(callback===keep(twice),callback(230),count);
	`;
	const { adapters, warnings } = compile(source, ['true 204 1']);
	assert.equal(adapters.length, 1);
	const scalar = adapters[0].filter(ins => ins.op === OP.PRIMITIVE);
	assert.deepEqual(scalar.map(ins => [ins.selector,ins.kind]), [[M.WRAP,6],[M.WRAP,1]]);
	assert.equal(adapters[0].filter(ins => ins.op === OP.INVOKE).length, 1);
	assert.ok(warnings.some(w => w.code === 98101));
	assert.throws(() => compile(source, undefined, { warningsAsErrors: true }), /narrow|wrap|i32/i);
});

test('a static method reuses each target signature and separates different signatures', () => {
	const { adapters } = compile(`
		class Numeric { static twice(x:i32):i32{return x*2;} }
		function keep(f:(x:u8)=>u8){return f;}
		function keepWide(f:(x:u16)=>u16){return f;}
		class Holder { get(){return keep(Numeric.twice);} }
		const byte = new Holder().get();
		const word = keepWide(Numeric.twice);
		console.log(byte===keep(Numeric.twice),byte(255),word(255));
	`, ['true 254 510']);
	assert.equal(adapters.length, 2);
});

test('array adapters evaluate the callable once, before other arguments, preserving captures and order', () => {
	const { adapters } = compile(`
		let order:i32=0;
		function make(){ order=order*10+1; return (x:i32):i32=>{order=order*10+x;return x*2;}; }
		function arg():i32{order=order*10+2;return 7;}
		const a:u8[]=[3,4];
		const b=a.map(make(),arg());
		const c:f64[]=a.map<f64>((v:i32):i32=>v*2);
		console.log(order,b[0],b[1],c[0]);
	`, ['1234 6 8 6']);
	assert.equal(adapters.length, 2);
});

test('inferred array callbacks keep element widths across aliases, filters and seeded reductions', () => {
	const { adapters } = compile(`
		function narrow(x:u8):u8 { return x; }
		function small(x:f64):boolean { return x<8; }
		function combine(acc:f64,x:f64):f64 { return acc+x; }
		const values=[300,2];const alias=values;
		const bytes=alias.map(narrow);
		const kept=values.filter(small);
		const changed=alias.map((x:u8)=>x+1);
		console.log(bytes[0],bytes[1],kept[0]+1,changed[0]+1,
			alias.reduce(combine),values.reduce<f64>(combine,0.5));
	`, ['44 2 3 46 302 302.5']);
	const wraps = adapters.filter(body => body.some(ins => ins.op === OP.PRIMITIVE && ins.selector === M.WRAP && ins.kind === 1));
	assert.equal(wraps.length, 2, 'named and inline callbacks wrap i32 directly to u8');
	assert.ok(adapters.some(body => body.some(ins => ins.op === OP.PRIMITIVE && ins.selector === M.SATURATE && ins.kind === 6)),
		'the unseeded reduction writes its result back to the inferred i32 accumulator');
});

test('packed and typed arrays use the receiver width for reads and adapt both directions', () => {
	const { adapters } = compile(`
		function double(x:i32):i32{return x*2;}
		function sum(acc:i32,x:i32):i32{return acc+x;}
		function positive(x:i32):boolean{return x>0;}
		const a=new Uint8Array(3); a[0]=1; a[1]=128; a[2]=255;
		const b=a.map(double);
		const p=new PackedArray<u8>(2); p[0]=128; p[1]=255;
		const c=p.map(double);
		const d=b.filter(positive);
		console.log(b[0],b[1],b[2],c[0],c[1],d.length,d[0],d[1],a.reduce<i32>(sum,0));
	`, ['2 0 254 0 254 2 2 254 384']);
	assert.ok(adapters.length >= 3);
});

test('real inputs saturate before invocation and results wrap on a byte boundary', () => {
	const { adapters } = compile(`
		function double(x:i32):i32{return x*2;}
		function invoke(cb:(x:f32)=>u8):u8{return cb(125.5);}
		console.log(invoke(double));
	`, ['250']);
	assert.ok(adapters[0].some(ins => ins.op === OP.PRIMITIVE && ins.selector === M.SATURATE && ins.kind === 6));
	assert.ok(adapters[0].some(ins => ins.op === OP.CALL));
	assert.ok(!adapters[0].some(ins => ins.op === OP.INVOKE));
});

test('clamped map keeps ties, overflow and normal byte results distinct for the same callback', () => {
	const { adapters, warnings } = compile(`
		function add(x:i32):i32 { return x+300; }
		const c = new Uint8ClampedArray(3);
		c.set(([2.5,3.5,258]));
		const wrapped = new Uint8Array(c).map(add);
		const clamped = c.map(add);
		const half = c.map(n => n+1.5);
		const typed = c.map((n:u8):f32 => n-0.5);
		console.log(c[0],c[1],c[2],wrapped[0],clamped[0],half[0],typed[0]);
	`, ['2 4 255 46 255 4 2']);
	assert.equal(adapters.length, 2);
	assert.deepEqual(warnings.map(w => w.code), [98101]);
});

test('stored, nested, union and receiver-dependent mismatches stay rejected', () => {
	const invoke = 'function run(cb:(x:u8)=>u8):u8 {return cb(42);} ';
	const twice = 'function twice(x:i32):i32 {return x*2;} ';
	for (const invalid of [
		twice + 'const alias:(n:u8)=>u8=twice;',
		twice + 'const alias=twice; run(alias);',
		'function outer(){'+twice+'return run(twice);} outer();',
		'function maybe(x:i32|undefined):i32{return x??1;} run(maybe);',
		'class Obj{static n:i32=1;static f(x:i32):i32{return x*this.n;}} run(Obj.f);',
	]) assert.throws(() => compile(invoke + invalid), /identical numeric signatures|cannot be extracted/);
});
