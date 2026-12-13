// SilicTS retained instance arguments and conditional aliases. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { VALUE } from '../compiler/library.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';

// Compare with the pre-layout implementation on the same input and reset.
async function compare(t, source, expected) {
	const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'retained-helpers-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm');
	for (const packageVersion of [37, 38]) {
		const { binary, sourceMap: { functions } } = compileSourceArtifact(source, {
			fileName: 'retained-helpers.ts', packageVersion,
		});
		await writeFile(input, binary);
		const run = spawnSync(runtime, [input], { input: 'reset\nquit\n', encoding: 'latin1', timeout: 10000, windowsHide: true });
		assert.ifError(run.error);
		assert.equal(run.status, 0, run.stderr);
		const frames = decodeOutput(run.stdout);
		assert.equal(frames.length, 2);
		for (const frame of frames) {
			assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
			assert.deepEqual(frame.logs, expected, 'UVM' + packageVersion);
		}
		if (packageVersion === 37) continue;
		function count(name, op, operand) {
			const start = instructionOffset(binary, functions.find(f => f.name === name).id);
			let total = 0;
			for (let i = 0; i < binary.readUInt32LE(start - 4); i++) {
				const at = start + i * 8;
				if (binary[at] === op && (operand === undefined ||
					binary.readUInt16LE(at + (op === OP.VALUE_OP ? 2 : 6)) === operand)) total++;
			}
			return total;
		}
		return { names: functions.map(f => f.name), count };
	}
}

const family = `
	interface Reader { label:string; n:number; read(d:number):number; }
	class Base {constructor(public n:number, public label:string){} read(d:number){return this.n+d;}}
	class Offset extends Base {extra=true;}
	class Scaled extends Base {override read(d:number){return this.n*d;}}
	class Remote extends Scaled {}
`;

test('retained interface helpers relay the live mixed instance and dispatch inherited overrides', async t => {
	const { names, count } = await compare(t, family + `
	function sample(p:Reader, d:number) {const x=p; x.label=x.label+'!'; return x.read(d)+(x instanceof Scaled?100:0);}
	function relay(p:Reader) { const copy=p; return sample(copy,4); }
	function run(flag:boolean) {
		const a = new Offset(2,'a'), b = new Remote(3,'b');
		const first = flag ? a : b;
		const rows:Reader[]=[first, flag ? b : a];
		const chosen=flag ? rows[0] : rows[1];
		let sum=sample(chosen,5);
		for(const row of rows) sum+=relay(row);
		console.log(sum,a.label,b.label,first===chosen,rows[0]===b);
	}
	run(true);run(false);
	`, ['125 a!! b! true false','125 a!! b! false true']);
	assert.deepEqual(names, ['startup','run','sample','relay']);
	assert.equal(count('run', OP.SEQ_OP), 1);
	assert.equal(count('sample', OP.VALUE_OP, VALUE.CLASS_TAG), 1);
	assert.equal(count('sample', OP.FIELD_GET, 11), 1);
	assert.equal(count('sample', OP.FIELD_GET, 13), 1);
	assert.equal(count('sample', OP.FIELD_SET, 13), 1);
	assert.equal(count('sample', OP.INVOKE_METHOD) + count('sample', OP.CALL), 0);
});

test('each indexed helper argument is evaluated once across setters, getters and mutations', async t => {
	const { names, count } = await compare(t, `
	class Gauge { constructor(public n:number,public label:string){} get level(){return this.n;} set level(v:number){this.n=v;} add(d:number){return this.n+=d;} }
	class Hot extends Gauge {override get level(){return this.n+100;} override set level(v:number){this.n=v*10;} override add(d:number){return this.n-=d;} }
	class Rear extends Hot {}
	function change(p:Gauge,d:number){ p.level=d; const prior=p.level; return p.add(3)+prior; }
	function run() {
		const rows:Gauge[]=[new Gauge(1,'a'),new Rear(2,'b')];
		let i=0;
		const old=rows[1];
		console.log(change(rows[i++],4),change(rows[i++],8),i,rows[0].n,old.n);
	}
	run();
	`, ['11 257 2 7 77']);
	assert.deepEqual(names, ['startup','run','change']);
	assert.equal(count('change', OP.VALUE_OP, VALUE.CLASS_TAG), 1);
	assert.ok(count('change', OP.FIELD_SET, 11) >= 2);
	assert.equal(count('change', OP.INVOKE_METHOD) + count('change', OP.CALL), 0);
});

const updating = `
	function advance(x:Reader,d:number) {
		x.n+=d;
		x.n=x.n+d;
		return x.read(4)+(x instanceof Scaled?100:0);
	}
	function run(){
		const rows:Reader[]=[new Offset(2,'a'),new Remote(3,'b')];
		let sum=0;
		for(const x of rows) sum+=advance(x,4);
		console.log(sum,rows[0].n,rows[1].n);
	}
	run();
`;

test('verified helper operands and retained data fields preserve numeric stores', async t => {
	const { names, count } = await compare(t, family + updating, ['158 10 11']);
	assert.deepEqual(names, ['startup','run','advance']);
	assert.equal(count('run', OP.SEQ_OP), 1);
	assert.equal(count('advance', OP.VALUE_OP, VALUE.CLASS_TAG), 1);
	assert.equal(count('advance', OP.FIELD_SET, 11), 2);
	assert.equal(count('advance', OP.INVOKE_METHOD) + count('advance', OP.CALL), 0);
});

test('a number annotation alone cannot justify a store through a retained parameter', async t => {
	const { names, count } = await compare(t, family + `
	function supply():number {console.log('effect');return 4;}
	` + updating.replace('advance(x,4)', 'advance(x,supply())'), ['effect','effect','158 10 11']);
	assert.ok(names.some(name => name.includes('_definition')));
	assert.equal(count('run', OP.SEQ_OP), 0);
	assert.equal(count('advance', OP.FIELD_SET, 11), 0);
});

test('module arrays pass their elements to a closed consumer across repeated calls', async t => {
	const { names, count } = await compare(t, family + `
	const rows:Reader[] = [new Offset(2,'low'),new Remote(3,'high')];
	function score(p:Reader) {return p.read(4)+(p instanceof Scaled ? 100:0);}
	function run() {
		let sum=0;
		for(const row of rows) sum+=score(row);
		console.log(sum,rows[1].label);
	}
	run();run();
	`, ['118 high','118 high']);
	assert.deepEqual(names, ['startup','run','score']);
	assert.equal(count('run', OP.SEQ_OP), 1);
	assert.equal(count('run', OP.FIELD_GET, 13), 1);
	assert.equal(count('score', OP.VALUE_OP, VALUE.CLASS_TAG), 1);
	assert.equal(count('score', OP.FIELD_GET, 11), 1);
});

test('one conditional seed preserves selected constructor effects through push and mutation', async t => {
	const { names, count } = await compare(t, family + `
	function title(s:string){console.log('made',s);return s;}
	function run(flag:boolean){
		const seed = flag ? new Offset(2,title('first')) : new Remote(3,title('second'));
		const rows:Reader[] = [seed];
		const selected = flag ? rows[0] : new Offset(7,title('next'));
		rows.push(selected);
		selected.n++;
		let sum=0;
		for (const row of rows) sum+=row.read(4);
		console.log(sum,rows[0].label,rows[1].label,rows[0]===rows[1]);
	}
	run(true);run(false);
	`, ['made first','14 first first true','made second','made next','24 second next false']);
	assert.deepEqual(names, ['startup','run','title']);
	assert.equal(count('run', OP.STRUCT_NEW), 3);
	assert.equal(count('run', OP.SEQ_OP), 1);
	assert.equal(count('run', OP.VALUE_OP, VALUE.CLASS_TAG), 1);
});

test('a conditional external input blocks specialization of the entire retained group', async t => {
	const { names, count } = await compare(t, family + `
	function score(p:Reader){ return p.read(4); }
	function run(flag:boolean,other:Reader) {
		const rows:Reader[] = [new Offset(3,'first'),new Remote(4,'second')];
		const selected=flag?rows[0]:other;
		let sum=score(selected);
		for(const row of rows) sum+=score(row);
		console.log(sum);
	}
	run(true,new Remote(5,'outside'));run(false,new Remote(5,'outside'));
	`, ['30','43']);
	assert.ok(names.some(name => name.includes('_definition')));
	assert.equal(count('run', OP.SEQ_OP), 0);
});

test('an additional independent caller keeps the shared method table', async t => {
	const { names, count } = await compare(t, family + `
	function score(p:Reader){return p.read(4)+(p instanceof Scaled?100:0);}
	function run(){
		const rows:Reader[] = [new Offset(3,'first'),new Remote(4,'second')];
		let sum=0;
		for(const row of rows) sum+=score(row);
		console.log(sum);
	}
	run(); console.log(score(new Remote(5,'outside')));
	`, ['123','120']);
	assert.ok(names.some(name => name.includes('_definition')));
	assert.equal(count('run', OP.SEQ_OP), 0);
});

test('capturing a helper alias keeps the prototype and observes later mutations', async t => {
	const { names, count } = await compare(t, family + `
	function later(p:Reader){const alias=p; return ()=>alias.read(4);}
	function run(){
		const rows:Reader[] = [new Offset(3,'first'),new Remote(4,'second')];
		for(const row of rows){
			const report=later(row);
			row.n++;
			console.log(report(),row instanceof Base);
		}
	}
	run();
	`, ['8 true','20 true']);
	assert.ok(names.some(name => name.includes('_definition')));
	assert.equal(count('run', OP.SEQ_OP), 0);
});
