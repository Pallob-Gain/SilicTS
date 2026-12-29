// SilicTS closed inheritance in retained arrays. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { VALUE } from '../compiler/library.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { MACHINE_OP as M } from '../compiler/numeric-bytecode.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';

async function check(t, source, expected, name, panic) {
	const { binary, sourceMap: { functions } } = compileSourceArtifact(source, {
		fileName: 'retained.ts', packageVersion: 40,
	});
	const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'retained-inheritance-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm');
	await writeFile(input, binary);
	const result = spawnSync(runtime, [input], { input: 'reset\nquit\n', encoding: 'latin1', timeout: 10000, windowsHide: true });
	assert.ifError(result.error);
	assert.equal(result.status, panic ? 1 : 0, result.stderr);
	const frames = decodeOutput(result.stdout);
	assert.equal(frames.length, 2);
	for (const frame of frames) {
		assert.equal(frame.faulted, !!panic, JSON.stringify(frame.failure));
		if (panic) assert.equal(frame.failure.message, panic);
		assert.deepEqual(frame.logs, expected);
	}
	const start = instructionOffset(binary, functions.find(f => f.name === name).id);
	const code = Array.from({ length: binary.readUInt32LE(start - 4) }, (_, index) => {
		const at = start + 8 * index;
		return { op: binary[at], b: binary.readUInt16LE(at + 2), arithmetic: binary.readUInt16LE(at + 4), kind: binary.readUInt16LE(at + 6) };
	});
	const count = (op, operand) => code.filter(i => i.op === op && (operand === undefined || i.b === operand)).length;
	return { code, count, names: functions.map(f => f.name) };
}

test('retained sibling layouts keep identity across replacement and inherit the actual override', async t => {
	const { names, code, count } = await check(t, `
		interface Sample { n:int; name:string; read(d:int):int; }
		class Base { constructor(public n:int, public name:string){} read(d:int){return this.n + d;} }
		class Offset extends Base { bias=7; }
		class Scaled extends Base { override read(d:int){return this.n*d;} }
		class Remote extends Scaled { extra=true; }
		function work() {
			const first = new Offset(3,'low');
			const rows:Sample[] = [first, new Scaled(5,'high')];
			const same = rows;
			same.push(new Remote(9,'remote'));
			const old=rows[1];
			rows[1]=new Offset(2,'next');
			old.n++;
			same[2].name='changed';
			let total=0;
			for(const row of rows) total+=row.read(4)+(row instanceof Scaled?100:0);
			console.log(total, old.read(3), same[2].name, first===rows[0], old===rows[1]);
		}
		work();
	`, ['149 18 changed true false'], 'work');
	assert.deepEqual(names, ['startup', 'work']);
	assert.equal(count(OP.STRUCT_NEW), 4);
	assert.ok(count(OP.VALUE_OP, VALUE.CLASS_TAG) > 0);
	assert.equal(count(OP.SEQ_SET), 1);
	for (const op of [OP.FIELD_GET, OP.FIELD_SET]) assert.ok(code.some(i => i.op === op && i.kind === 13));
	assert.equal(count(OP.CALL) + count(OP.INVOKE) + count(OP.INVOKE_METHOD), 0);
});

test('retained accessors take one index snapshot and mutating overrides update the same instance', async t => {
	const { names, count, code } = await check(t, `
		class Meter { constructor(public n:int){} get level(){return this.n;} set level(v:int){this.n=v;} add(d:int){return this.n+=d;} }
		class ScaledMeter extends Meter { override get level(){return this.n+10;} override set level(v:int){this.n=v*3;} override add(d:int){return this.n-=d;} }
		class LeafMeter extends ScaledMeter {}
		function run(){
			const rows:Meter[]=[new Meter(2),new LeafMeter(5)];
			let i=1, total:int=0;
			rows[i++].level=7;
			for(const row of rows) total+=row.add(2)+row.level;
			console.log(total,i,rows[0].n,rows[1].n);
		}
		run();
	`, ['56 2 4 19'], 'run');
	assert.deepEqual(names, ['startup', 'run']);
	assert.equal(count(OP.FIELD_SET), 2);
	for (const op of [M.SUB, M.MUL]) {
		assert.ok(code.some(i => i.op === OP.PRIMITIVE && i.arithmetic === (6 | op << 8)));
	}
	assert.equal(count(OP.SUB) + count(OP.MUL), 0);
	assert.equal(count(OP.SEQ_GET), 4);
	assert.equal(count(OP.VALUE_OP, VALUE.CLASS_TAG), 2); // Index setter and one ID inside the loop.
	assert.equal(count(OP.SEQ_OP), 1);
});

test('a retained index trap precedes class selection', async t => {
	const { names, count } = await check(t, `
		class A { constructor(public n:int){} read(){return this.n+2;} }
		class B extends A { override read(){return this.n*2;} }
		function at(i:int){
			const entries:A[]=[new A(3),new B(4)];
			return entries[i].read();
		}
		console.log(at(0),at(1));
		console.log(at(2));
	`, ['5 8'], 'at', 'panic: index 2.0 outside sequence of length 2');
	assert.deepEqual(names, ['startup', 'at']);
	assert.equal(count(OP.SEQ_GET), 1);
	assert.equal(count(OP.VALUE_OP, VALUE.CLASS_TAG), 1);
});

test('unproved stores and effectful overrides retain the actual class definitions', async t => {
	const { names, count } = await check(t, `
		class A { constructor(public n:int){} read(){return this.n+2;} }
		class B extends A { override read(){console.log('effect');return this.n*2;} }
		function supply(){return new B(5);}
		function openList(){
			const entries:A[]=[new A(3)];
			entries.push(supply());
			return entries[1].read();
		}
		function closedList(){
			const entries:A[]=[new A(3),new B(4)];
			return entries[1].read();
		}
		console.log(openList(),closedList());
	`, ['effect','effect','10 8'], 'openList');
	assert.ok(names.some(n => n.startsWith('B_read_')));
	// The object of supply() keeps its class, and one read of it selects the call.
	assert.equal(count(OP.INVOKE_METHOD), 0);
	assert.equal(count(OP.VALUE_OP, VALUE.CLASS_TAG), 1);
});

test('retained array loops use the latest length and refresh the class ID after continue', async t => {
	const { count } = await check(t, `
		class Sensor { constructor(public n:int){} sample(){return this.n;} }
		class Scaled extends Sensor { override sample(){return this.n*4;} }
		function update(){
			const inputs:Sensor[]=[new Sensor(3),new Scaled(2)];
			let sum=0;
			for (const input of inputs) {
				if (input.n===3) { inputs.push(new Sensor(6)); continue; }
				sum+=input.sample()+(input instanceof Scaled?100:0);
			}
			console.log(sum, inputs[2].n);
		}
		update();
	`, ['114 6'], 'update');
	assert.equal(count(OP.SEQ_OP), 1);
	assert.equal(count(OP.VALUE_OP, VALUE.CLASS_TAG), 1);
});

test('conditional array stores keep one identity and run only the selected constructor', async t => {
	const { names, count } = await check(t, `
		class Base { constructor(public n:int){} read(){return this.n;} }
		class Scaled extends Base { override read(){return this.n*10;} }
		function select(flag:boolean, useOld:boolean) {
			const first = new Base(3);
			const list:Base[] = [flag ? first : new Scaled(4)];
			list.push(useOld ? list[0] : flag ? new Scaled(5) : new Base(7));
			list[0] = flag ? list[1] : first;
			list[0].n++;
			let sum=0;
			for (const entry of list) sum+=entry.read()+(entry instanceof Scaled?100:0);
			console.log(sum,first.n,list[0]===list[1]);
		}
		select(true,false); select(false,true); select(true,true); select(false,false);
	`, ['320 3 true','144 4 false','8 4 true','11 4 false'], 'select');
	assert.deepEqual(names, ['startup','select']);
	assert.equal(count(OP.STRUCT_NEW),4);
	assert.equal(count(OP.VALUE_OP, VALUE.CLASS_TAG),1);
	assert.equal(count(OP.INVOKE_METHOD),0);
});

test('one escaping conditional producer keeps the ordinary prototype', async t => {
	const { count } = await check(t, `
		class Base { constructor(public n:int){} read(){return this.n;} }
		class Scaled extends Base { override read(){return this.n*10;} }
		function select(flag:boolean, external:Base) {
			const rows:Base[]=[flag ? new Base(1) : external];
			for(const row of rows) console.log(row.read());
		}
		select(false,new Scaled(4)); select(true,new Base(7));
	`, ['40','1'], 'select');
	assert.equal(count(OP.VALUE_OP, VALUE.CLASS_TAG),1);
	assert.equal(count(OP.INVOKE_METHOD),0);
});
