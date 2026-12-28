// SilicTS UVM40 exact-width records. Project license not yet selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP, REP } from '../compiler/opcodes.mjs';
import { MACHINE_OP } from '../compiler/numeric-bytecode.mjs';
import { previewSdk } from '../tools/numeric-codemod.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-field-access-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const sdkDirectory = path.join(root, 'sdk');
for (const [name, source] of previewSdk().files) {
	const file = path.join(sdkDirectory, name);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, source);
}

function compile(source, logs, options) {
	const { binary, sourceMap } = compileSourceArtifact(source, {
		fileName: path.join(root, 'main.ts'), sdkDirectory, target: 'desktop', numerics: 'machine', packageVersion: 40, ...options,
	});
	const functions = new Map(sourceMap.functions.map(fn => [fn.id, fn.name]));
	const instructions = sourceMap.functions.flatMap(({ id, name }) => {
		const first = instructionOffset(binary, id);
		return Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => {
			const pos = first + 8 * pc;
			const op = binary[pos], operand = binary.readUInt32LE(pos + 4);
			const kind = op === OP.UNBOX ? operand : op === OP.PRIMITIVE ? operand & 0xffff : operand >>> 16;
			return { name, op, kind, callee: op === OP.CALL ? functions.get(binary.readUInt16LE(pos + 2)) : undefined };
		});
	});
	if (process.env.SILICTS_MACHINE_RUNTIME) {
		const file = path.join(root, 'app.uvm');
		fs.writeFileSync(file, binary);
		const proc = spawnSync(process.env.SILICTS_MACHINE_RUNTIME, [file], { windowsHide: true });
		if (proc.error) throw proc.error;
		assert.equal(proc.status, 0, proc.stderr.toString());
		const [frame] = decodeOutput(proc.stdout);
		assert.equal(frame.faulted, false, frame.failure);
		assert.deepEqual(frame.logs, logs);
	}
	const fields = (op, method = /.*/) => instructions.filter(i => i.op === op && method.test(i.name)).map(i => i.kind);
	fields.calls = name => instructions.filter(i => i.op === OP.CALL && i.name === name).map(i => i.callee);
	return fields;
}

test('machine field reads and writes retain exact storage across aliases and a private helper', () => {
	const fields = compile(`
		interface Sample { x:i32; y:f32; k:u64; d:f64; }
		function step(p:Sample) { p.x+=3; p.y*=2; p.k--; p.d+=2; }
		const p:Sample={x:1,y:1.5,k:0xffffffffffffffff,d:0.5};
		const alias=p;
		step(alias);
		console.log(p.x,p.y,p.k,p.d);
	`, ['4 3 18446744073709551614 2.5']);
	assert.equal(fields(OP.STRUCT_NEW).length, 1);
	for (const op of [OP.FIELD_GET, OP.FIELD_SET]) assert.deepEqual(fields(op, /^step$/), [6,9,7,10]);
	assert.deepEqual(fields(OP.FIELD_GET, /^startup$/), [6,9,7,10]);
});

test('shorthand, narrow assignments and traced companion fields preserve their actual values', () => {
	const source = `
		interface Pair { x:u8; y:f32; label:string; }
		function show(x:i32,y:i32){
			const pair:Pair={x,y,label:'before'};
			pair.x++; pair.y+=1; pair.label='after';
			console.log(pair.x,pair.y,pair.label);
		}
		show(299,2);
	`;
	const privateSlots = compile(source, ['44 3 after']);
	for (const op of [OP.STRUCT_NEW, OP.FIELD_SET, OP.FIELD_GET, OP.VALUE_OP])
		assert.deepEqual(privateSlots(op), []);
	assert.deepEqual(new Set(privateSlots(OP.UNBOX, /^show$/)), new Set([REP.U8, REP.F32]));
	// Returning the record requires storage for its numeric fields and traced label.
	const fields = compile(source.replace('pair.label);', 'pair.label); return pair;'), ['44 3 after']);
	assert.equal(fields(OP.STRUCT_NEW).length, 1);
	assert.deepEqual(fields(OP.FIELD_SET), [1,9,13]);
	assert.deepEqual(fields(OP.FIELD_GET), [1,9,1,9,13]);
});

test('class storage preserves overrides, inherited methods, accessor effects and prototype identity', () => {
	const fields = compile(`
		class Base {
			constructor(public x:i32) {}
			add(n:i32){ this.x+=n; }
			read():i32 {return this.x;}
			get value():i32 {return this.x;}
			set value(n:i32){this.x=n;}
		}
		class Derived extends Base {
			constructor(x:i32, public count:u64){ super(x); }
			override add(n:i32){ this.x+=n*2; this.count--; }
			override get value():i32 {return this.x+1;}
			override set value(n:i32){this.x=n+2;}
		}
		const p=new Derived(7,0xffffffffffffffff);
		const base:Base=p;
		base.add(3); base.value+=4;
		console.log(p.read(),p.value,p.count,p instanceof Base,p instanceof Derived);
	`, ['20 21 18446744073709551614 true true']);
	assert.equal(fields(OP.STRUCT_NEW).length, 1);
	assert.deepEqual(fields(OP.FIELD_GET, /^Base_read_/), [6]);
	assert.deepEqual(fields(OP.FIELD_SET, /^Derived_add_/), [6,7]);
	assert.deepEqual(fields(OP.FIELD_GET, /^Derived_value_/), [6]);
	assert.deepEqual(fields(OP.FIELD_SET, /^Derived_value_/), [6]);
	// The inherited read is inlined. The observable derived calls still
	// target the override, including distinct getter and setter bodies.
	assert.deepEqual(fields(OP.FIELD_GET, /^startup$/), [6, 7]);
	const calls = fields.calls('startup');
	assert.deepEqual(calls.map(name => name.replace(/_\d+$/, '')),
		['Derived_add', 'Derived_value', 'Derived_value', 'Derived_value']);
	assert.equal(calls[1], calls[3]);
	assert.notEqual(calls[1], calls[2]);
});

test('multiple owners of one class keep separate fields and one verified method body', () => {
	const fields = compile(`
		class Counter {
			constructor(public x:u8) {}
			step():i32 {return ++this.x;}
		}
		const a=new Counter(255);
		const b=new Counter(7);
		console.log(a.step(),b.step(),a.x,b.x);
	`, ['0 8 0 8']);
	assert.equal(fields(OP.STRUCT_NEW).length, 2);
	assert.deepEqual(fields(OP.FIELD_SET, /^Counter_step_/), [1]);
});

test('closed pair aliases and instances that return themselves keep native slots', () => {
	const source = `
		interface Pair {x:i32; y:i32;}
		function sum(p:Pair):i32 {return p.x+p.y;}
		const a:Pair={x:1,y:2}, b:Pair={x:3,y:4};
		let alias=a; alias=b; alias.x++;
		class Box {
			constructor(public x:i32){}
			read():i32 {return this.x;}
			alias(){return this;}
		}
		const box=new Box(7);
		const other=box.alias();
		other.x++;
		console.log(sum(a),sum(b),box.read());
	`;
	// The two pairs need no memory. The calls take the box itself.
	assert.equal(compile(source, ['3 8 8'])(OP.STRUCT_NEW, /^startup$/).length, 1);
	const fields = compile(source, ['3 8 8'], { fieldRegisters: false });
	assert.deepEqual(fields(OP.FIELD_GET, /^startup$/), [6, 6, 6, 6, 6, 6]);
	assert.deepEqual(fields(OP.FIELD_SET, /^startup$/), [6, 6]);
	// Both inputs already have the exact representation at the call.
	assert.deepEqual(fields(OP.UNBOX, /^sum$/), []);
	assert.deepEqual(fields(OP.PRIMITIVE, /^sum$/), [(MACHINE_OP.ADD << 8) | 6]);
	assert.deepEqual(fields(OP.FIELD_GET, /^Box_/), [6]);
	assert.deepEqual(fields(OP.FIELD_SET, /^Box_/), []);
	const calls = fields.calls('startup');
	assert.deepEqual(calls.map(name => name.replace(/_\d+$/, '')),
		['Box_alias', 'sum', 'sum', 'Box_read']);
	assert.deepEqual(fields.calls(calls.at(-1)), []);
});
