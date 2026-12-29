// SilicTS retained instance arguments and conditional aliases. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { VALUE } from '../compiler/library.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset, patchInstruction } from './package-sections.mjs';

// Compare unpruned and production builds on the same input and reset. The
// checks of the code keep the calls of small functions, unless a test asks.
async function compare(t, source, expected, expandCalls = false) {
	const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'retained-helpers-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm');
	for (const options of [{ prune: false }, { expandCalls: !expandCalls }, { expandCalls }]) {
		const { binary, sourceMap: { functions } } = compileSourceArtifact(source, {
			fileName: 'retained-helpers.ts', ...options,
		});
		await writeFile(input, binary);
		const run = spawnSync(runtime, [input, '--typed-debug'], { input: 'reset\nquit\n', encoding: 'latin1', timeout: 10000, windowsHide: true });
		assert.ifError(run.error);
		assert.equal(run.status, 0, run.stderr);
		const frames = decodeOutput(run.stdout);
		assert.equal(frames.length, 2);
		for (const frame of frames) {
			assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
			assert.deepEqual(frame.logs, expected, JSON.stringify(options));
		}
		if (options.expandCalls !== expandCalls) continue;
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
		// Store the receiver itself through the first direct field store of `name`.
		function storeWrongKind(name) {
			const id = functions.find(f => f.name === name).id, start = instructionOffset(binary, id);
			const pc = Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => i).find(i => binary[start + i * 8] === OP.FIELD_SET);
			const at = start + pc * 8, receiver = binary.readUInt16LE(at + 2);
			writeFileSync(input, patchInstruction(binary, id, pc, [OP.FIELD_SET, receiver, receiver, binary.readUInt32LE(at + 4)]));
			const run = spawnSync(runtime, [input], { input: 'quit\n', encoding: 'latin1', timeout: 10000, windowsHide: true });
			const { function: where, pc: failed, message } = decodeOutput(run.stdout)[0].failure;
			assert.deepEqual([where, failed, message], [name, pc, 'panic: typed violation']);
		}
		return { names: functions.map(f => f.name), count, storeWrongKind };
	}
}

const family = `
	interface Reader { label:string; n:int; read(d:int):int; }
	class Base {constructor(public n:int, public label:string){} read(d:int){return this.n+d;}}
	class Offset extends Base {extra=true;}
	class Scaled extends Base {override read(d:int){return this.n*d;}}
	class Remote extends Scaled {}
`;

test('retained interface helpers relay the live mixed instance and dispatch inherited overrides', async t => {
	const { names, count } = await compare(t, family + `
	function sample(p:Reader, d:int) {const x=p; x.label=x.label+'!'; return x.read(d)+(x instanceof Scaled?100:0);}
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
	assert.equal(count('sample', OP.FIELD_GET, 6), 1);
	assert.equal(count('sample', OP.FIELD_GET, 13), 1);
	assert.equal(count('sample', OP.FIELD_SET, 13), 1);
	assert.equal(count('sample', OP.INVOKE_METHOD) + count('sample', OP.CALL), 0);
});

test('each indexed helper argument is evaluated once across setters, getters and mutations', async t => {
	const { names, count } = await compare(t, `
	class Gauge { constructor(public n:int,public label:string){} get level(){return this.n;} set level(v:int){this.n=v;} add(d:int){return this.n+=d;} }
	class Hot extends Gauge {override get level(){return this.n+100;} override set level(v:int){this.n=v*10;} override add(d:int){return this.n-=d;} }
	class Rear extends Hot {}
	function change(p:Gauge,d:int){ p.level=d; const prior=p.level; return p.add(3)+prior; }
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
	assert.ok(count('change', OP.FIELD_SET, 6) >= 2);
	assert.equal(count('change', OP.INVOKE_METHOD) + count('change', OP.CALL), 0);
});

const updating = `
	function advance(x:Reader,d:int) {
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
	assert.equal(count('advance', OP.FIELD_SET, 6), 2);
	assert.equal(count('advance', OP.INVOKE_METHOD) + count('advance', OP.CALL), 0);
});

test('a direct store through a retained parameter still checks the kind of its value', async t => {
	const { names, count, storeWrongKind } = await compare(t, family + `
	function supply():int {console.log('effect');return 4;}
	` + updating.replace('advance(x,4)', 'advance(x,supply())'), ['effect','effect','158 10 11']);
	assert.ok(names.some(name => name.includes('_definition')));
	assert.equal(count('advance', OP.CALL), 2);
	assert.equal(count('advance', OP.FIELD_SET), 2);
	storeWrongKind('advance');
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
	assert.equal(count('score', OP.FIELD_GET, 6), 1);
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

test('unrelated retained implementations share dispatch while preserving each class identity', async t => {
	const { names, count } = await compare(t, family + `
	class Backwards { constructor(public label:string, public n:int){} read(d:int){return this.n-d;} }
	class Twin { constructor(public n:int, public label:string){} read(d:int){return this.n*d;} }
	function score(x:Reader){
		const copy=x;
		copy.n+=1;
		return copy.read(4)+(x instanceof Base ? 10:0)+(x instanceof Scaled?100:0)+(x instanceof Twin?1000:0);
	}
	function run(flag:boolean){
		const remote=new Remote(2,'scaled'), twin=new Twin(2,'twin');
		const rows:Reader[]=[flag?remote:twin,new Backwards('minus',8),new Offset(3,'plus')];
		rows.push(flag?twin:remote);
		let total=0;
		for(const row of rows) total+=score(row);
		rows[0].label='first';
		console.log(total,remote.label,twin.label,rows[1].n,rows[0]===remote);
	}
	run(true);run(false);
	`, ['1157 first twin 9 true','1157 scaled first 9 false']);
	assert.deepEqual(names, ['startup','run','score']);
	assert.equal(count('run', OP.STRUCT_NEW), 4);
	assert.equal(count('run', OP.SEQ_OP), 1);
	assert.equal(count('run', OP.FIELD_SET, 13), 1);
	assert.equal(count('score', OP.VALUE_OP, VALUE.CLASS_TAG), 1);
	assert.equal(count('score', OP.FIELD_SET, 6), 1);
	assert.equal(count('score', OP.INVOKE_METHOD) + count('score', OP.CALL), 0);
});

test('a retained prototype and an erased unrelated hierarchy use the same ID order', async t => {
	const { names, count } = await compare(t, family + `
	class Manual { static {console.log('init');} constructor(public n:int,public label:string){} read(d:int){return this.n-d;} }
	function run(){
		const rows:Reader[]=[new Manual(7,'x'),new Remote(3,'y')];
		let sum=0;
		for(const x of rows) sum+=x.read(4)+(x instanceof Manual?100:0)+(x instanceof Scaled?1000:0);
		console.log(sum);
	}
	run();
	`, ['init','1115']);
	assert.equal(names.filter(name => name.includes('_definition')).length, 1);
	assert.equal(count('run', OP.SEQ_OP), 1);
	assert.equal(count('run', OP.VALUE_OP, VALUE.CLASS_TAG), 1);
	assert.equal(count('run', OP.INVOKE_METHOD) + count('run', OP.CALL), 0);
});

test('an own data field on one root cannot substitute for a getter on another root', async t => {
	const { names, count } = await compare(t, family + `
	class Sample extends Scaled { extra=42; }
	class Hidden { constructor(public n:int, public label:string){} get extra(){console.log('get');return 7;} read(d:int){return this.extra-d;} }
	function run(){
		const rows:Reader[]=[new Sample(3,'b'),new Hidden(2,'a')];
		let sum=0;
		for(const x of rows) sum+=x.read(4)+(x instanceof Base?100:0);
		console.log(sum);
	}
	run();
	`, ['get','115'], true);
	assert.ok(names.some(name => name.startsWith('Hidden_extra_')));
	// The loop tests the class for the call and for instanceof, and holds both
	// bodies. One reads the field and the other contains the getter with its log.
	assert.equal(count('run', OP.VALUE_OP, VALUE.CLASS_TAG), 2);
	assert.equal(count('run', OP.CALL), 0);
	assert.equal(count('run', OP.LOG), 2);
});

test('equal private spellings on separate roots retain their original brands', async t => {
	const { names, count } = await compare(t, family + `
	class Secret { #n=6; constructor(public n:int,public label:string){} read(d:int){return this.#n+d;} }
	class SecretOther { #n=9; constructor(public n:int,public label:string){} read(d:int){return this.#n+d;} }
	function run(){
		const rows:Reader[]=[new Secret(2,'a'),new SecretOther(3,'b'),new Remote(5,'c')];
		let sum=0;
		for(const x of rows) sum+=x.read(4)+(x instanceof Secret?100:0);
		console.log(sum);
	}
	run();
	`, ['143']);
	assert.ok(names.some(name => name.startsWith('Secret_read_')));
	assert.ok(names.some(name => name.startsWith('SecretOther_read_')));
	// The class answers instanceof. A method with private names has no direct call.
	assert.equal(count('run', OP.VALUE_OP, VALUE.CLASS_TAG), 1);
	assert.equal(count('run', OP.INVOKE_METHOD), 1);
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
	// The container flow still knows every class that arrives here.
	assert.equal(count('score', OP.VALUE_OP, VALUE.CLASS_TAG), 1);
	assert.equal(count('score', OP.INVOKE_METHOD), 0);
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
	// The container flow still knows every class that arrives here. The call
	// and instanceof read it on their own.
	assert.equal(count('score', OP.VALUE_OP, VALUE.CLASS_TAG), 2);
	assert.equal(count('score', OP.INVOKE_METHOD), 0);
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
	assert.equal(count('run', OP.FIELD_SET), 1);
});
