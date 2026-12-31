// SilicTS UVM40 typed heap lowering. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { decodeOutput } from '../tools/protocol.mjs';
import { compileSourceArtifact, compileFileArtifact } from '../compiler/index.mjs';
import { CALL_DISCARD, OP } from '../compiler/opcodes.mjs';
import { MACHINE_OP } from '../compiler/numeric-bytecode.mjs';
import { REP } from '../compiler/types.mjs';
import { VALUE } from '../compiler/library.mjs';
import { instructionOffset, packageSections } from './package-sections.mjs';

function inspect({ binary, sourceMap }) {
	const { types } = packageSections(binary);
	let slots = types + 6;
	const functions = new Map();
	for (const { id, name } of sourceMap.functions) {
		const first = instructionOffset(binary, id);
		const code = Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => {
			const offset = first + 8 * pc, a = binary[offset + 1];
			return { pc, op: binary[offset], a, b: binary.readUInt16LE(offset + 2), c: binary.readUInt32LE(offset + 4),
				prototypeRep: types && binary[offset] === OP.STRUCT_NEW && binary.readUInt16LE(slots + 2 + binary.readUInt16LE(offset + 4) * 2),
				rep: types && binary[offset] === OP.FIELD_GET && binary.readUInt16LE(slots + 2 + a * 2) };
		});
		if (types) slots += 2 + binary.readUInt16LE(slots) * 2;
		functions.set(name, { id, code });
	}
	return { binary, names: [...functions.keys()], flags: types && binary.readUInt32LE(types), body: name => functions.get(name).code,
		id: name => functions.get(name).id, all: [...functions.values()].flatMap(fn => fn.code) };
}
// These checks are about records in memory. The code without expansion shows
// each call. `app` is the program itself, which expands small functions.
const compile = (source, options = {}) => {
	const build = more => compileSourceArtifact(source, { fileName: 'heap.ts', packageVersion: 40, ...options, ...more });
	return { ...inspect(build({ expandCalls: false, fieldRegisters: false })), app: build().binary };
};
test('promoted field snapshots survive writes and conditional merges before arithmetic', async t => {
	const result = compile(`
		class Pair { x:int; y:int; constructor(x:int,y:int){this.x=x;this.y=y;} }
		function run(n:int, change:boolean):int {
			const p = new Pair(n, n+1);
			const before = p.x;
			const first = p.x + (p.x = 9) + p.x;
			if (change) p.x = p.y + 3;
			return before + first + p.x;
		}
		console.log(run(4,true),run(4,false));
	`);
	assert.ok(!result.body('run').some(i => i.op === OP.STRUCT_NEW));
	await checkOutput(t, result, ['34 35']);
});

const accesses = (code, op) => code.filter(i => i.op === OP.VALUE_OP && i.b === op);
const machine = (op, kind) => i => i.op === OP.PRIMITIVE && (i.c & 0xffff) === (op << 8 | kind);
const fields = code => code.filter(i => i.op === OP.FIELD_GET || i.op === OP.FIELD_SET);
/** The number of classes that the package defines. A class without a definition has no function for it. */
const definitions = names => names.filter(name => name.startsWith('Object_definition')).length;

test('UVM40 benchmark uses closed class and mixed literal fields through local aliases', () => {
	const { flags, body, names } = inspect(compileFileArtifact('examples/benchmark/src/main.ts', { packageVersion: 40 }));
	assert.ok(!names.includes('Point_constructor'));
	const closure = body('closureCall');
	const loop = closure.slice(closure.findIndex(i => i.op === OP.POLL), closure.findIndex(i => i.op === OP.JUMP));
	assert.ok(loop.filter(machine(MACHINE_OP.ADD, 6)).length >= 2);
	assert.ok(!loop.some(i => i.op === OP.UNBOX));
	assert.ok(!closure.some(i => [OP.CLOSURE, OP.INVOKE, OP.CELL, OP.CALL].includes(i.op)));
	const method = body('methodCall');
	assert.ok(method.some(machine(MACHINE_OP.MUL, 6)));
	assert.ok(!method.some(i => [OP.CALL, OP.INVOKE, OP.INVOKE_METHOD].includes(i.op)));
	assert.equal(flags, 0x103);
	const layouts = body('startup').filter(i => i.op === OP.STRUCT_NEW);
	assert.deepEqual(layouts.map(i => [i.c >>> 16, i.prototypeRep]), [
		// Read-only Holder and its aliases are compiled to constants.
		[4, REP.UNDEFINED], // Point has three sealed scalar fields.
		[22, REP.NULL], // The benchmark table holds 21 callback references.
	]);
	const allocation = body('classAllocation');
	assert.ok(!allocation.some(i => i.op === OP.STRUCT_NEW));
	const hot = allocation.slice(allocation.findIndex(i => i.op === OP.POLL), allocation.findIndex(i => i.op === OP.JUMP));
	assert.ok(hot.some(machine(MACHINE_OP.ADD, 6)));
	assert.ok(!hot.some(i => i.op === OP.UNBOX), 'direct primitive operands need no checked copies');
	assert.deepEqual(fields(allocation).map(i => i.op), [OP.FIELD_GET]);
	assert.ok(fields(allocation)[0].pc < allocation.findIndex(i => i.op === OP.POLL));
	for (const [name, expected] of [
		['classFieldRead', [OP.FIELD_GET]],
		['classFieldWrite', [OP.FIELD_SET, OP.FIELD_GET]],
		['objectFieldRead', []],
	]) {
		const code = body(name), accesses = fields(code);
		assert.deepEqual(accesses.map(i => i.op), expected, name);
		for (const { op, b, c, pc, rep } of accesses) {
			assert.equal(c >>> 16, 6);
			assert.ok(code[pc - 1].op !== OP.MOVE || code[pc - 1].a !== b, 'read immutable receiver in place');
			if (op === OP.FIELD_GET) {
				assert.equal(rep, REP.I32);
				assert.notEqual(code[pc + 1].op, OP.UNBOX);
			}
		}
	}
});

test('UVM40 preserves packed widths, boolean and inferred int results and key identity', () => {
	const widths = ['u8', 'i8', 'u16', 'i16', 'u32', 'i32', 'u64', 'i64', 'f32', 'f64'];
	const values = [...widths.map(type => type + '(1)'), '1', 'true'];
	const source = 'const data={' + values.map((value, i) => 'f' + i + ':' + value).join(',') +
		'}; const alias=data; console.log(' + values.map((_, i) => 'alias.f' + i).join(',') +
		'); data.f0=u8(3); alias.f10++; data.f11=false;';
	const { all } = compile(source);
	const reads = all.filter(i => i.op === OP.FIELD_GET);
	assert.deepEqual(reads.map(i => i.c >>> 16), [1,2,3,4,5,6,7,8,9,10,6,12,6]);
	assert.deepEqual(reads.map(i => i.rep), [...widths.slice(0, -1).map((_, i) => REP.U8 + i), REP.NUMBER, REP.I32, REP.BOOL, REP.I32]);
	assert.deepEqual(all.filter(i => i.op === OP.FIELD_SET).map(i => i.c), [reads[0].c, reads[10].c, reads[11].c]);
	assert.throws(() => compile(source, { packageVersion: 37 }), /Package version must be 40/);
});

test('derived scalar layouts retain the ordered base prefix, default fields, prototype and overrides', async t => {
	const result = compile(`
		class Base { constructor(public readonly x:f64) {} }
		class Pair extends Base {
			y:f64;
			done=true;
			constructor(x:f64,y:f64){super(x);this.y=y;}
		}
		class Leaf extends Pair {}
		function run(){
			const item=new Leaf(1,2);
			// Keep a real owner here. The preferences case below tests promotion.
			const alias=item;
			console.log(alias===item);
			item.y++;
			return item.x+item.y+(item.done?2:0);
		}
		class Options { zoom=4; enabled=false; }
		function preferences(){const options=new Options();options.zoom++;return options.enabled?0:options.zoom;}
		const item=new Pair(4,5);
		console.log(run(),preferences(),item instanceof Base,item instanceof Pair,Object.keys(item).join(','));
	`);
	assert.equal(result.body('run').filter(i => i.op === OP.STRUCT_NEW).length, 1);
	assert.ok(!result.body('run').some(i => i.op === OP.INVOKE));
	assert.deepEqual(fields(result.body('run')).map(i => i.op),
		[OP.FIELD_GET,OP.FIELD_SET,OP.FIELD_GET,OP.FIELD_GET,OP.FIELD_GET]);
	const preferences = result.body('preferences');
	assert.ok(preferences.some(machine(MACHINE_OP.ADD, 6)));
	assert.ok(!preferences.some(i => [OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET, OP.INVOKE].includes(i.op)));
	await checkOutput(t, result, ['true', '6 5 true true x,y,done']);
});

test('copy planning keeps reordered super calls, decorated classes, optional inputs and initializer effects general', async t => {
	const result = compile(`
		let count=0;
		class Base {constructor(public x:f64,public y:f64){}}
		class Swap extends Base {constructor(x:f64,y:f64){super(y,x);}}
		class Effect { x=++count; }
		class Default {constructor(public x:f64=7){}}
		function modify(C:typeof Altered,ctx:ClassDecoratorContext<typeof Altered>){
			return class extends C { override run(){return 12;} };
		}
		@modify class Altered { constructor(public n:f64){} run(){return 8;} }
		function run(){
			const swap=new Swap(1,2);
			const effect=new Effect();
			const initial=new Default();
			const item=new Altered(3);
			console.log(swap.x,swap.y,effect.x,initial.x,item.run(),count);
		}
		run();
	`);
	assert.ok(!result.body('run').some(i => i.op === OP.STRUCT_NEW));
	await checkOutput(t, result, ['2 1 1 7 12 1']);
});

test('constructors that copy, compute or have effects preserve the order of the arguments and the prototype', async t => {
	const { body, id, binary, app } = compile(`
		class Pair { a:f64; b:f64; constructor(a:f64,b:f64){this.a=a;this.b=b;} }
		class Other { n:f64; constructor(n:f64){this.n=n+1;} }
		class Custom { n:f64; constructor(n:f64){console.log('custom');this.n=n;} }
		function first(){console.log('first');return 1;}
		function second(){console.log('second');return 2;}
		const pair=new Pair(first(),second());
		const other=new Other(2);
		const custom=new Custom(4);
		console.log(pair instanceof Pair, pair.a, pair.b, other.n, custom.n);
	`);
	const code = body('startup'), news = code.filter(i => i.op === OP.STRUCT_NEW);
	assert.deepEqual(news.map(i => i.c >>> 16), [3, 2, 2]);
	const calls = code.filter(i => i.op === OP.CALL && [id('first'), id('second')].includes(i.b));
	assert.deepEqual(calls.map(i => i.b), [id('first'), id('second')]);
	assert.ok(calls[1].pc < news[0].pc);
	assert.ok(!code.some(i => i.op === OP.VALUE_OP && [VALUE.IS_PROTOTYPE, VALUE.CLASS_TAG].includes(i.b)));
	assert.equal(news[0].prototypeRep, REP.UNDEFINED);
	assert.deepEqual(fields(code).map(i => [i.op, i.c >>> 16]), Array(4).fill([OP.FIELD_GET, 10]));
	assert.deepEqual(fields(body('Custom_constructor')).map(i => [i.op, i.c >>> 16]), [[OP.FIELD_SET, 10]]);
	await checkOutput(t, { binary, app }, ['first', 'second', 'custom', 'true 1 2 3 4']);
});

test('fixed-width construction bypasses a conversion only for a proven producer', async t => {
	const { body, binary, app, id } = compile(`
		class Count { n:u8; constructor(n:u8){ this.n=n; } }
		const one=new Count(u8(1));
		function more(){return u8(2);}
		const two=new Count(more());
		function wide():i32{return 257;}
		const wrapped=new Count(wide());
		console.log(one.n,two.n,wrapped.n);
	`);
	const code = body('startup');
	const records = code.filter(i => i.op === OP.STRUCT_NEW);
	assert.equal(records.length, 3);
	assert.ok(!code.some(i => i.op === OP.INVOKE));
	// The verifier now proves more() returns a u8. Only the wider
	// producer still needs to wrap at the class boundary.
	assert.ok(code.some(i => i.op === OP.CALL && i.b === id('more') && i.pc < records[1].pc));
	const wide = code.find(i => i.op === OP.CALL && i.b === id('wide'));
	const conversions = code.filter(i => i.op === OP.PRIMITIVE);
	assert.equal(conversions.length, 1);
	assert.ok(machine(MACHINE_OP.WRAP, 1)(conversions[0]));
	assert.ok(wide.pc < conversions[0].pc && conversions[0].pc < records[2].pc);
	assert.deepEqual(fields(code).map(i => i.rep), [REP.U8, REP.U8, REP.U8]);
	await checkOutput(t, { binary, app }, ['1 2 1']);
});

test('accessors and dynamic writes stay general while checked replacement snapshots the receiver', async t => {
	const generic = compile(`
		interface Shape { readonly x:f64; }
		function read(p:Shape){return p.x;}
		const getter={get x():f64{console.log('once');return 3;}};
		console.log(read(getter),getter.x);
	`);
	assert.equal(generic.flags, 0x101);
	assert.deepEqual(fields(generic.all), []);
	const { all, binary, app, body, names } = compile(`
		function change(p:{x:f64}) { p.x++; }
		const first={x:f64(1)}, second={x:f64(2)};
		const alias=first; change(alias);
		const box={second}; change(box.second);
		const key:string='x'; const dynamic:{[name:string]:f64}={x:3}; dynamic[key]=4;
		let target:{x:f64}={x:1}; const old=target;
		function replace(){target={x:9};return 3;}
		target.x=replace();
		console.log(first.x, second.x, dynamic.x, target.x, old.x);
	`);
	// Only two literals of one shape can reach the structural parameter.
	assert.deepEqual(fields(body('change')).map(i => [i.op, i.c >>> 16]), [[OP.FIELD_GET, 10], [OP.FIELD_SET, 10]]);
	assert.deepEqual(fields(body('startup')).map(i => [i.op, i.c >>> 16]), [[OP.FIELD_GET, 13], [OP.FIELD_SET, 10], ...Array(4).fill([OP.FIELD_GET, 10])]);
	// Only the object with a computed key keeps a generic read. No accessor
	// exists anywhere, so even that key needs no probe.
	assert.equal(accesses(body('startup'), VALUE.GET).length, 1);
	assert.equal(accesses(body('startup'), VALUE.SET).length, 1);
	assert.ok(!names.includes('__get_property') && !names.includes('__set_property'));
	assert.ok(generic.names.includes('__get_property'));
	await checkOutput(t, generic, ['once', 'once', '3 3']);
	// replace() rebinds target before the original object's store commits.
	await checkOutput(t, { binary, app }, ['2 3 4 9 3']);
});

test('STRUCT_NEW takes a prototype and up to 64 fields, with larger records retaining ordinary storage', async t => {
	const literal = n => Array.from({ length: n }, (_, i) => 'p' + i + ':' + i).join(',');
	for (const n of [31, 32, 64, 65]) {
		const { all, binary, app } = compile(`const a={${literal(n)}};a.p${n - 1}++;console.log(a.p0,a.p${n - 1});`);
		assert.deepEqual(all.filter(i => i.op === OP.STRUCT_NEW).map(i => i.c >>> 16), n <= 64 ? [n + 1] : []);
		assert.ok(all.some(i => i.op === OP.VALUE_OP && i.b === VALUE.OBJECT) === (n > 64));
		await checkOutput(t, { binary, app }, ['0 ' + n]);
	}
});

async function checkOutput(t, { binary, app }, expected, waits = false) {
	const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
		process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'heap-test-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	for (const [name, program] of Object.entries({ binary, app })) {
		const input = join(dir, name + '.uvm');
		await writeFile(input, program);
		const result = spawnSync(runtime, [input], { input: 'reset\nquit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		const frames = decodeOutput(result.stdout);
		if (waits) {
			// Each turn has its own frame. Compare the start and the reset together.
			assert.ok(frames.every(frame => !frame.faulted), JSON.stringify(frames.map(frame => frame.failure)));
			assert.deepEqual(frames.flatMap(frame => frame.logs), [...expected, ...expected], name);
			continue;
		}
		assert.equal(frames.length, 2);
		for (const frame of frames) {
			assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
			assert.deepEqual(frame.logs, expected, name);
		}
	}
}

const prototypes = result => result.all.filter(i => i.op === OP.STRUCT_NEW).map(i => i.prototypeRep);

test('sealed objects keep identity across captures and use fixed-width field operations through aliases', async t => {
	const result = compile(`
		function run() {
			const item = {value:u8(255), enabled:true};
			const alias = item;
			const inc = () => { alias.value++; };
			inc();
			console.log(item.value, alias.enabled, item === alias);
			let current = alias;
			current = {value:u8(7), enabled:true};
			console.log(item.value, current.value, item === current);
		}
		run();
	`);
	assert.deepEqual(prototypes(result), [REP.UNDEFINED, REP.UNDEFINED]);
	assert.ok(result.all.some(i => i.op === OP.FIELD_SET && i.c >>> 16 === 1));
	await checkOutput(t, result, ['0 true true', '0 7 false']);
});

test('objects needing generic access retain a property table, including aliases and assignment patterns', async t => {
	const result = compile(`
		import type {State} from '@silicts/ui';
		const stateLike:State<f64> = {value:1};
		const mapped:Readonly<{x:f64}> = {x:2};
		const stateAlias=stateLike, mappedAlias=mapped;
		console.log(stateAlias.value, mappedAlias.x);
		function run() {
			const item={x:3}, alias=item;
			const {x}=alias;
			const target={y:4};
			[target.y]=[5];
			const mixed={n:6};
			console.log(x, target.y, mixed?.n, mixed.n);
		}
		run();
	`);
	// Configuration-only constants fold, also through a mapped type. A pattern and
	// an optional read name a field of the only literal. The pattern that stores
	// into a record keeps an ordinary property table and the assignment helper.
	assert.deepEqual(prototypes(result), [REP.UNDEFINED, REP.NULL, REP.UNDEFINED]);
	assert.deepEqual(fields(result.all).map(i => i.op), Array(3).fill(OP.FIELD_GET));
	assert.equal(result.all.filter(i => i.op === OP.VALUE_OP && i.b === 208).length, 0);
	assert.equal(accesses(result.body('startup'), VALUE.SET).length, 0);
	assert.equal(accesses(result.body('run'), VALUE.SET).length, 1);
	await checkOutput(t, result, ['1 2', '3 5 6 6']);
});

test('optional chains and independent argument reads use direct fields', async t => {
	const result = compile(`
		const left={x:1}, right={y:2}, arg={n:3}, folded={n:4};
		const alias=arg;
		const read=(value:f64) => value;
		console.log(left?.x, right?.['y'], read?.(alias.n), read?.(folded.n), alias===arg);
	`);
	assert.equal(result.all.filter(i => i.op === OP.VALUE_OP && i.b === 208).length, 0);
	// A key in brackets keeps the property table.
	assert.deepEqual(prototypes(result), [REP.UNDEFINED, REP.NULL, REP.UNDEFINED]);
	assert.deepEqual(fields(result.all).map(i => i.op), Array(3).fill(OP.FIELD_GET));
	await checkOutput(t, result, ['1 2 3 4 true']);
	const text = compile(`
		const left={x:'abc'}, right={y:'XYZ'}, folded={n:4};
		const read=(value:f64) => value;
		console.log(left.x?.toUpperCase(), right['y'].toLowerCase?.(), read?.(folded.n));
	`);
	assert.deepEqual(prototypes(text), [REP.NULL, REP.NULL]);
	await checkOutput(t, text, ['ABC xyz 4']);
});

test('closed data classes need no class definition, prototype, constructor closure or class capture', async t => {
	const source = `
		class Vec { x:f64; y:f64; constructor(x:f64,y:f64){this.x=x;this.y=y;} }
		const v:Vec=new Vec(1,2);
		let latest=v;
		latest=new Vec(4,5);
		function inc(){const local=new Vec(1,2);const alias=local;alias.x++;return alias.x;}
		console.log(inc(),latest.y,latest===v);
	`;
	const result = compile(source);
	assert.deepEqual(result.names, ['startup', 'inc']);
	assert.equal(result.all.filter(i => i.op === OP.STRUCT_NEW).length, 2);
	assert.ok(!result.body('inc').some(i => [OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET].includes(i.op)));
	assert.ok(!result.all.some(i => i.op === OP.VALUE_OP || i.op === OP.INVOKE || i.op === OP.CLOSURE || i.op === OP.CELL));
	const kept = compile(source, { prune: false });
	assert.deepEqual([definitions(result.names), definitions(kept.names)], [0, 1]);
	for (const program of [result, kept]) await checkOutput(t, program, ['2 5 false']);
});

test('sealed module instances pass directly through private consumers and reset with startup', async t => {
	const result = compile(`
		class Counter { constructor(public x:f64, public y:f64) {} }
		function tick(){counter.x++;counter.y+=3;return counter.x;}
		const counter=new Counter(0,3);
		function read(extra:f64){return counter.x+counter.y+extra;}
		function run(){return read(tick());}
		console.log(run(),run(),read(0),counter.x);
	`);
	assert.deepEqual(prototypes(result), [REP.UNDEFINED]);
	assert.equal(result.all.filter(i => i.op === OP.CALL).length, 5);
	assert.ok(!result.all.some(i => [OP.CELL, OP.CELL_GET, OP.CELL_SET, OP.CLOSURE, OP.INVOKE].includes(i.op)));
	for (const name of ['tick', 'read']) {
		const accesses = fields(result.body(name));
		assert.ok(accesses.length >= 2);
		assert.ok(accesses.every(i => i.b === 0 && i.c >>> 16 === 10));
	}
	await checkOutput(t, result, ['8 13 11 2']);
});

test('module consumers reuse immutable argument slots through immediate local aliases only', async t => {
	const result = compile(`
		class Counter { constructor(public x:f64, public y:f64) {} }
		const first=new Counter(1,2), second=new Counter(3,4);
		function next(){const local=first;local.x++;return local.x+local.y;}
		function total(extra:f64){const a=second,b=first;a.y++;return b.x+a.y+extra;}
		function run(){return total(next());}
		console.log(run(),run(),first.x,second.y);
	`);
	assert.deepEqual(prototypes(result), [REP.UNDEFINED, REP.UNDEFINED]);
	assert.ok(!result.all.some(i => [OP.CELL, OP.CELL_GET, OP.CELL_SET, OP.CLOSURE, OP.INVOKE].includes(i.op)));
	assert.ok(!result.body('next').some(i => i.op === OP.MOVE));
	assert.deepEqual(fields(result.body('total')).map(i => i.b), [0,0,1,0]);
	await checkOutput(t, result, ['11 14 3 6']);
});

test('escaped functions keep closure identity and only a replaced variable keeps its cell', async t => {
	const source = `
		class Counter { constructor(public x:f64) {} }
		let current=new Counter(2);
		const saved=new Counter(4), aliased=new Counter(9), nested=new Counter(5), mutable=new Counter(6);
		function update(){current.x++;return current.x;}
		function next(){saved.x++;return saved.x;}
		function same(){aliased.x++;return aliased.x;}
		function capture(){const local=nested;function read(){return ++local.x;}return read();}
		function replace(){let local=mutable;local=new Counter(10);return ++local.x;}
		const callback=next, alias=aliased;
		console.log(update(),callback(),same());
		current=new Counter(20);
		console.log(update(),next(),alias===aliased,alias.x);
		console.log(capture(),capture(),replace(),mutable.x);
	`;
	const result = compile(source);
	assert.ok(!result.body('next').some(i => i.op === OP.CELL_GET));
	assert.ok(result.body('next').some(i => i.op === OP.FIELD_SET));
	assert.ok(result.body('update').some(i => i.op === OP.CELL_GET));
	// The only call of a nested function passes the object itself.
	assert.ok(!result.body('capture').some(i => [OP.CELL, OP.CLOSURE, OP.INVOKE].includes(i.op)));
	assert.ok(!result.body('read').some(i => i.op === OP.CELL_GET));
	assert.ok(result.body('read').some(i => i.op === OP.FIELD_SET));
	// If the function is also a value, its closure exists before the local is assigned.
	const stored = compile(source.replace('return read();', 'const all=[read];return all[0]();'));
	assert.ok(stored.body('capture').some(i => i.op === OP.CELL));
	assert.ok(stored.body('read').some(i => i.op === OP.CELL_GET));
	// A constant reaches a function as the same object that its aliases hold.
	for (const name of ['same', 'capture', 'replace'])
		assert.ok(!result.body(name).some(i => i.op === OP.CELL_GET), name);
	for (const program of [result, stored]) await checkOutput(t, program, ['3 5 10', '21 6 true 10', '6 7 11 6']);
	assert.throws(() => compile(`
		class Counter { constructor(public x:f64) {} }
		function tick(){counter.x++;}
		tick(); const counter=new Counter(0);
	`), /before initialization/);
});

test('a hoisted call before the declaration cannot bypass class initialization', () => {
	const { names } = compile(`
		function early(){const v=new Vec(1);console.log(v.x);}
		function run(){early();}
		run();
		class Vec { x:f64; constructor(x:f64){this.x=x;} }
	`);
	assert.equal(definitions(names), 1);
});

test('literal length selection removes only calls with a complete, effect-free proof', () => {
	const { names, body, binary } = compile(`
		function pick(x:boolean, a:string, b:string) { if (x) return b; return a; }
		function length(x:boolean, a:string, b:string) { return pick(x,a,b).length; }
		function logged(x:boolean, a:string, b:string) {
			if (x) console.log('effect');
			return pick(x,a,b).length;
		}
		for (let i = 0; i < 2; i++) {
			console.log(length(i === 0, 'discarded-literal', 'a🚀'), logged(i === 0, 'abc', 'def'));
		}
	`);
	assert.ok(!names.includes('length') && names.includes('logged'));
	assert.equal(body('startup').filter(i => i.op === OP.CALL).length, 1);
	assert.ok(!binary.includes(Buffer.from('discarded-literal')));
});

test('discarded literal selectors still validate the string encoding and size', () => {
	const source = text => `
		function length(x:boolean, a:string, b:string) { return (x ? a : b).length; }
		for (let i=0; i<2; ++i) console.log(length(i === 0, '${text}', 'ok'));
	`;
	assert.throws(() => compile(source('\\uD800')), /unpaired UTF-16/);
	assert.throws(() => compile(source('é'.repeat(32769))), /65536 UTF-8 bytes/);
});

test('folded class tests keep identity without retaining a prototype or constructor family', async t => {
	const { binary, app, names, all } = compile(`
		class Point { constructor(public x: f64) {} }
		class Pair extends Point { y: f64 = 1; }
		class Other { z: f64 = 2; }
		const p = new Pair(4);
		const q = new Other();
		const alias = p;
		console.log(p.x, p.y, alias instanceof Point, p instanceof Pair, p instanceof Other,
			q instanceof Point, q.z, p === alias);
	`);
	assert.deepEqual(names, ['startup']);
	assert.equal(all.filter(i => i.op === OP.STRUCT_NEW).length, 2);
	assert.ok(!all.some(i => i.op === OP.CLOSURE || i.op === OP.VALUE_OP));
	await checkOutput(t, { binary, app }, ['4 1 true true false false 2 true']);
});

test('observable instances keep inheritance, accessors, class identity and enumeration order', async t => {
	const { names, binary, app } = compile(`
		class Base { x:f64; constructor(x:f64){this.x=x;} }
		class Escaped { x:f64; constructor(x:f64){this.x=x;} }
		class Ordered { z:f64; a:f64; constructor(z:f64,a:f64){this.z=z;this.a=a;} }
		class Named { x:f64; constructor(x:f64){this.x=x;} }
		class Child extends Base {
			get doubled(){return this.x * 2;}
			set doubled(n:f64){this.x=n/2;}
		}
		function keep(value:Escaped){return value;}
		const base=new Base(1), escaped=new Escaped(3), ordered=new Ordered(4,5);
		const ctor=Named, named=new Named(7), child=new Child(8);
		console.log(base.x,keep(escaped).x,child instanceof Base,named instanceof ctor);
		console.log(child.doubled);child.doubled=24;console.log(child.x,child.doubled);
		console.log(Object.keys(ordered).join(','),JSON.stringify(ordered));
	`);
	// The private identity helper returns its sole argument. No observer
	// inspects Escaped's prototype, unlike the remaining class families.
	assert.ok(!names.includes('Escaped_constructor'));
	assert.equal(definitions(names), 4);
	// The list of the keys has the same order without the constructor.
	assert.ok(!names.includes('Ordered_constructor'));
	assert.ok(names.includes('Named_constructor'));
	await checkOutput(t, { binary, app }, ['1 3 true true', '16', '12 24', 'z,a {"z":4,"a":5}']);
});

test('local arrows use direct calls and preserve argument order, shadowing and shared captures', async t => {
	const source = `
		function run() {
			let sum: f64 = 1;
			const add = (value: f64) => { sum += value; };
			const double = (value: f64) => value * 2;
			add(++sum);
			{ let sum = 30; add(double(sum)); }
			return sum;
		}
		function reused() {
			const double = (value: f64) => value * 2;
			return double(1) + double(2) + double(3);
		}
		function shared() {
			let total: f64 = 2;
			const add = (value: f64) => { total += value; };
			const read = () => total;
			const observe = read;
			add(3);
			return observe();
		}
		console.log(run(), shared(), reused());`;
	const result = compile(source);
	assert.deepEqual(directNames(result, 'run'), []);
	assert.ok(result.body('run').some(machine(MACHINE_OP.MUL, 0)));
	assert.deepEqual(directNames(result, 'reused'), ['callback', 'callback', 'callback']);
	assert.ok(!result.body('run').some(i => [OP.CLOSURE, OP.CELL, OP.INVOKE].includes(i.op)));
	assert.ok(result.body('shared').some(i => i.op === OP.CELL));
	assert.throws(() => compile(source, { packageVersion: 37 }), /Package version must be 40/);
	await checkOutput(t, result, ['64 5 12']);
});

test('small numeric arrows specialize or take direct calls while later bindings and replaced variables stay indirect', async t => {
	const result = compile(`
		function later() {
			const add = (v: f64) => { sum += v; };
			let sum: f64 = 3;
			add(1);
			return sum;
		}
		function escaped() {
			let sum: f64 = 2;
			const add = (v: f64) => { sum += v; };
			const ref = { add };
			add(2); ref.add(3);
			return sum;
		}
		function wider() {
			let sum: f64 = 1;
			const add = (a: f64, b: f64) => { sum += a * b; };
			add(4, 2);
			return sum;
		}
		function deferred() {
			const add = (v: f64) => v + 1;
			const get = () => add(5);
			return get();
		}
		function replace() {
			let add = (v: f64) => v + 1;
			add = (v: f64) => v - 1;
			return add(9);
		}
		console.log(later(), escaped(), wider(), deferred(), replace());`);
	assert.ok(!result.body('wider').some(i => [OP.CLOSURE, OP.CELL, OP.INVOKE, OP.CALL].includes(i.op)));
	for (const name of ['later', 'replace']) {
		assert.ok(result.body(name).some(i => i.op === OP.CLOSURE), name);
		assert.ok(result.body(name).some(i => i.op === OP.INVOKE), name);
	}
	// The object needs the closure of its member. The call through the object
	// compares it with this function before it uses the member itself.
	const escaped = result.body('escaped');
	assert.equal(escaped.filter(i => i.op === OP.CLOSURE).length, 1);
	assert.equal(escaped.filter(i => i.op === OP.CALL && i.b === escaped.find(i => i.op === OP.CLOSURE).b).length, 2);
	assert.equal(escaped.filter(i => i.op === OP.FUNCTION_TEST).length, 1);
	assert.equal(escaped.filter(i => i.op === OP.INVOKE_METHOD).length, 1);
	assert.ok(!escaped.some(i => i.op === OP.INVOKE));
	// Neither arrow captures a variable or is a value.
	assert.equal(result.body('deferred').filter(i => i.op === OP.CALL).length, 1);
	assert.ok(!result.body('deferred').some(i => [OP.CLOSURE, OP.CELL, OP.INVOKE].includes(i.op)));
	await checkOutput(t, result, ['4 7 9 6 8']);
});

test('local arrows preserve numeric parameter guards and asserted writes cannot forge the input', () => {
	assert.throws(() => compile(`
		let n:f64=1; (n as f64|string)='x';
		const widened={x:n};
		console.log(widened.x);`), /Write through a type assertion/);
	const source = `
		function run() {
			let sum: f64 = 0;
			const add = (value: f64) => { sum += value; };
			let arg: f64 = 1;
			(arg as f64 | string) = 'changed';
			add(arg);
			return sum;
		}
		console.log(run());`;
	assert.throws(() => compile(source), /Write through a type assertion/);
	const { body } = compile(source.replace("(arg as f64 | string) = 'changed';", 'arg = 2;'));
	assert.ok(!body('run').some(i => i.op === OP.UNBOX));
	const opaque = compile(source.replace('function run()', 'function run(values:f64[])')
		.replace('run());', 'run([1]));')
		.replace("(arg as f64 | string) = 'changed';", 'arg = values[0];'));
	assert.ok(opaque.body('run').some(i => i.op === OP.UNBOX && i.c === REP.NUMBER));
});

function directNames(result, name = 'startup') {
	return result.body(name).filter(i => i.op === OP.CALL).map(i => result.names[i.b].replace(/_\d+$/, ''));
}

test('exact dispatch respects inherited and overridden accessors through aliases and interface views', async t => {
	const result = compile(`
		interface Meter { level:f64; scale(n:f64):f64; }
		class Base {
			raw:f64=1;
			get level(){return this.raw;}
			set level(v:f64){this.raw=v;}
			scale(n:f64){return this.raw*n;}
		}
		class Child extends Base {}
		class Other extends Base {
			override get level(){return this.raw*2;}
			override set level(n:f64){this.raw=n/2;}
			override scale(n:f64){return this.raw*n+1;}
		}
		const child:Meter=new Child(), other:Meter=new Other();
		const alias=other;
		child.level=10;
		alias['level']=30;
		console.log(child.level, other['level'], child.scale(2), alias.scale(2));
		function run(flag:boolean) {
			const receiver=flag?child:other;
			return receiver.level+receiver.scale(2);
		}
		console.log(run(true),run(false));
	`);
	assert.deepEqual(directNames(result).filter(n => n !== 'run'), [
		'Base_level', 'Other_level', 'Base_level', 'Other_level', 'Base_scale', 'Other_scale',
	]);
	assert.deepEqual(directNames(result, 'run'), ['Base_level','Other_level','Base_scale','Other_scale']);
	assert.ok(!result.body('run').some(i => i.op === OP.INVOKE_METHOD));
	await checkOutput(t, result, ['10 30 20 31', '30 61']);
});

test('direct compound access calls the receiver once and keeps getter, RHS and setter order', async t => {
	const result = compile(`
		class Value {
			raw:f64=1;
			constructor(){console.log('new');}
			get amount(){console.log('get');return this.raw;}
			set amount(v:f64){console.log('set',v);this.raw=v;}
		}
		function rhs(){console.log('rhs');return 3;}
		console.log(new Value().amount += rhs());
	`);
	assert.equal(directNames(result).filter(name => name === 'Value_amount').length, 2);
	await checkOutput(t, result, ['new','get','rhs','set 4','4']);
});

test('a partial override shadows the entire base descriptor and an accessor with a captured variable is called directly', async t => {
	const result = compile(`
		class Base { raw:f64=1; get x(){return this.raw;} set x(v:f64){this.raw=v;} }
		class Altered extends Base { override set x(v:f64){this.raw=v*5;} }
		const a:Base=new Altered();
		a.x=4;
		console.log(a.raw,a.x);
		let reads=0;
		class Counted {
			raw:f64=2;
			get amount(){reads++;return this.raw;}
			set amount(v:f64){this.raw=v;}
		}
		const c=new Counted();
		c.amount+=3;
		console.log(c.amount,reads);
	`);
	const calls = directNames(result);
	assert.ok(calls.includes('Altered_x') && !calls.includes('Base_x'));
	// The addition reads and writes once, and then the program reads again.
	assert.equal(calls.filter(name => name === 'Counted_amount').length, 3);
	assert.equal(calls.filter(name => name === '__get_property').length, 1);
	await checkOutput(t, result, ['20 undefined','5 2']);
});

test('closed helper arguments share inherited calls and lexical super keeps the leaf receiver', async t => {
	const result = compile(`
		interface Reader { read(n:f64):f64; }
		class Base { raw=2; read(n:f64){return this.raw+n;} }
		class First extends Base {}
		class Second extends Base {}
		class Child extends Base { override read(n:f64){return super.read(n)+10;} }
		class Leaf extends Child { override read(n:f64){return super['read'](n)*2;} }
		function shared(r:Reader){const alias=r;return alias.read(1);}
		function forward(r:Reader){return shared(r);}
		function choose(flag:boolean){const C=flag?First:Second;return forward(new C());}
		function exact(r:Reader){return r.read(3);}
		const other=new Second(), leaf=new Leaf();
		other.raw=5;
		leaf.raw=7;
		console.log(choose(true),choose(false),shared(other),exact(leaf));
	`);
	assert.deepEqual(directNames(result, 'shared'), ['Base_read']);
	assert.deepEqual(directNames(result, 'exact'), ['Leaf_read']);
	for (const [caller, target] of [['Leaf_read', 'Child_read'], ['Child_read', 'Base_read']]) {
		const name = result.names.find(n => n.startsWith(caller + '_'));
		assert.deepEqual(directNames(result, name), [target]);
		assert.ok(!result.body(name).some(i => i.op === OP.INVOKE_METHOD || i.op === OP.CELL_GET));
	}
	await checkOutput(t, result, ['3 3 6 40']);
});

test('lexical base getters and setters preserve derived compound order across a helper call', async t => {
	const result = compile(`
		class Base {
			raw:f64=2;
			get value(){return this.raw;}
			set value(n:f64){this.raw=n*2;}
		}
		class Derived extends Base {
			override get value(){return super.value+1;}
			override set value(n:f64){super.value=n+1;}
		}
		function bump(x:Base){x.value+=2;return x.value;}
		const c=new Derived();
		console.log(bump(c), c.raw);
	`);
	assert.deepEqual(directNames(result, 'bump'), ['Derived_value', 'Derived_value', 'Derived_value']);
	const overrides = result.names.filter(name => name.startsWith('Derived_value_'));
	assert.equal(overrides.length, 2);
	for (const name of overrides) assert.deepEqual(directNames(result, name), ['Base_value']);
	await checkOutput(t, result, ['13 12']);
});

test('closed override forwarders and receivers of known classes specialize while decorators retain dynamic dispatch', async t => {
	const result = compile(`
		class Base { read(){return 1;} }
		class Child extends Base { override read(){return 2;} }
		function mixed(r:Base){return r.read();}
		function write(r:Base){({r}={r:new Child()});return r.read();}
		function escaped(r:Base){return r.read();}
		function optional(r:Base){return r?.read();}
		function enhance(C:typeof Source, context:ClassDecoratorContext<typeof Source>){
			return class extends C { override read(){return super.read()+10;} };
		}
		@enhance class Source {read(){return 3;}}
		function decorated(r:Source){return r.read();}
		const helpers={escaped};
		console.log(mixed(new Base()),mixed(new Child()),write(new Base()));
		console.log(escaped(new Base()),helpers.escaped(new Child()),optional(new Base()),decorated(new Source()));
	`);
	assert.deepEqual(directNames(result).filter(n => n.endsWith('_read')), ['Base_read','Child_read']);
	assert.ok(!result.names.includes('mixed'));
	assert.ok(result.body('decorated').some(i => i.op === OP.INVOKE_METHOD));
	// The pattern hands a known class to its variable, so the classes of each receiver
	// stay known. The question mark tests the receiver. The call behind it has one target.
	for (const name of ['write','escaped','optional'])
		assert.ok(!result.body(name).some(i => i.op === OP.INVOKE_METHOD), name);
	await checkOutput(t, result, ['1 2 2','1 2 1 13']);
});

test('source guards select distinct overrides without adding dispatch tests', async t => {
	const result = compile(`
		class Base { v=1; read(n:f64){return this.v+n;} }
		class Child extends Base { extra=10; override read(n:f64){return this.extra+n;} }
		class More extends Child {}
		function branch(r:Base){if(r instanceof Child) return r.read(2); else return r.read(3);}
		function choose(flag:boolean){
			const r = flag ? new Base() : new Child();
			return r instanceof Child ? r.read(4) : r.read(5);
		}
		const item = new Child();
		function check(r:Base){if(item===r)return r.read(6);return r.read(7);}
		console.log(branch(new Base()),branch(item),branch(new More()),choose(true),choose(false));
		console.log(check(new Base()),check(item),check(new Child()));
	`);
	for (const name of ['branch','choose']) {
		assert.deepEqual(directNames(result, name).filter(n => n.endsWith('_read')), ['Child_read','Base_read']);
		assert.ok(!result.body(name).some(i => i.op === OP.INVOKE_METHOD));
		assert.ok(!result.body(name).some(i => i.op === OP.VALUE_OP && [VALUE.IS_PROTOTYPE, VALUE.CLASS_TAG].includes(i.b)));
	}
	// Equality fixes the true branch. The false branch may still receive
	// a different Child, so it must select both implementations by ID.
	assert.deepEqual(directNames(result, 'check').filter(n => n.endsWith('_read')), ['Child_read','Base_read','Child_read']);
	assert.equal(result.body('check').filter(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG).length, 1);
	assert.ok(!result.body('check').some(i => i.op === OP.INVOKE_METHOD));
	await checkOutput(t, result, ['4 12 12 6 14','8 16 17']);
});

test('source guards test the class for surviving overrides, changed receivers and inputs of a function in a constant', async t => {
	const result = compile(`
		class Base { v=1; read(){return this.v;} }
		class Child extends Base { extra=2; override read(){return this.extra;} }
		class Leaf extends Child { override read(){return this.extra+1;} }
		function mixed(r:Base){if(r instanceof Child)return r.read();return 0;}
		function changed(r:Base){if(r instanceof Child){r=new Base();return r.read();}return 0;}
		function open(r:Base){if(r instanceof Child)return r.read();return 0;}
		const callback = open;
		console.log(mixed(new Base()),mixed(new Child()),mixed(new Leaf()),changed(new Child()),callback(new Leaf()));
	`);
	assert.ok(!result.body('mixed').some(i => i.op === OP.INVOKE_METHOD));
	assert.ok(directNames(result, 'mixed').includes('Child_read'));
	assert.ok(directNames(result, 'mixed').includes('Leaf_read'));
	// The store can bring another class, so the call tests the class again.
	assert.ok(directNames(result, 'changed').includes('Base_read'));
	assert.ok(result.body('changed').filter(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG).length > 1);
	// The name callback stands for this function, so its inputs are known too.
	for (const name of ['changed', 'open']) assert.ok(!result.body(name).some(i => i.op === OP.INVOKE_METHOD), name);
	assert.ok(directNames(result, 'open').includes('Leaf_read'));
	await checkOutput(t, result, ['0 2 3 1 3']);
});

test('a captured base method retains its environment and a virtual this call still sees the override', async t => {
	const result = compile(`
		let count=0;
		class Base { read(){count++;return this.raw();} raw(){return 1;} }
		class Child extends Base {
			override raw(){return 5;}
			override read(){return super.read()+10;}
		}
		function run(x:Base){return x.read();}
		console.log(run(new Child()),count);
	`);
	const named = prefix => result.names.find(n => n.startsWith(prefix));
	const base = named('Base_read_'), child = named('Child_read_');
	// Every object here is a Child, so each call has one target.
	for (const name of [base, child]) assert.ok(!result.body(name).some(i => i.op === OP.INVOKE_METHOD));
	assert.ok(result.body(base).some(i => i.op === OP.CELL_SET));
	// The super call passes the captured variable and the receiver.
	assert.deepEqual(result.body(child).filter(i => i.op === OP.CALL).map(i => [i.b, i.c >>> 16]), [[result.id(base), 2]]);
	assert.deepEqual(directNames(result, 'run'), ['Child_read']);
	await checkOutput(t, result, ['15 1']);
});

test('conditional receivers choose concrete overrides once before argument effects', async t => {
	const result = compile(`
		interface Readout {read(v:f64):f64; scaled:f64;}
		class Base {
			n:f64=1;
			read(v:f64) {return this.n+v;}
			get scaled(){return this.n;}
			set scaled(v:f64){this.n=v;}
		}
		class Child extends Base {
			override read(v:f64){return super.read(v)+10;}
			override get scaled(){return this.n*2;}
			override set scaled(v:f64){this.n=v/2;}
		}
		function choose(flag:boolean) {
			const object:Readout=flag?new Base():new Child();
			const alias=object;
			flag=!flag;
			alias.scaled+=2;
			return object.read(alias.scaled);
		}
		let steps=0;
		function next(){return ++steps;}
		function inline(){return (next()===1 ? new Child() : new Base()).read(next());}
		function call(x:Readout,v:f64){return x.read(v);}
		function throughInterface(flag:boolean){return call(flag ? new Child() : new Base(),5);}
		console.log(choose(true), choose(false), inline(), steps, throughInterface(false), throughInterface(true));
	`);
	for (const fn of ['choose','inline','throughInterface']) {
		assert.ok(!result.body(fn).some(i => i.op === OP.INVOKE_METHOD), fn);
		assert.deepEqual(directNames(result, fn).filter(n => n.endsWith('_read')).sort(), ['Base_read','Child_read']);
	}
	assert.ok(!result.names.includes('call'));
	await checkOutput(t, result, ['6 16 13 2 6 16']);
});

test('a closed five-way constructor selection keeps the chosen target through a loop', async t => {
	const result = compile(`
		interface Readout {read(v:f64):f64;}
		class Base {read(v:f64){return v+1;}}
		class Second extends Base { override read(v:f64){return v+2;} }
		class Third extends Base { override read(v:f64){return v+3;} }
		class Fourth extends Base { override read(v:f64){return v+4;} }
		class Fifth extends Base { override read(v:f64){return v+5;} }
		function pick(k:f64){
			const Type=k===0?Base:k===1?Second:k===2?Third:(k===3?Fourth:Fifth);
			const x:Readout=new Type();
			let total:f64=0;
			for (let i=0;i<3;i++) total+=x.read(i);
			return total;
		}
		console.log(pick(0),pick(1),pick(2),pick(3),pick(4));
	`);
	assert.ok(!result.body('pick').some(i => i.op === OP.INVOKE_METHOD));
	assert.equal(directNames(result,'pick').filter(n => n.endsWith('_read')).length, 5);
	await checkOutput(t, result, ['6 9 12 15 18']);
});

test('open, reassigned, captured and mutable callable receivers cannot use stale dispatch tags', async t => {
	const result = compile(`
		class A {f(){return 1;}}
		class B extends A {override f(){return 2;}}
		class Field {f=()=>3;}
		let value=8;
		class Captured {f(){return value;}}
		function assign(flag:boolean){let q=flag?new A():new B();q=new B();return q.f();}
		function field(flag:boolean){const q=flag?new A():new Field();return q.f();}
		function capture(flag:boolean){const q=flag?new A():new Captured();return q.f();}
		function later(flag:boolean){const q=flag?new A():new B();return ()=>q.f();}
		const handler=later(false);
		console.log(assign(true),field(false),capture(false),handler());
	`);
	// The conditional initializer is mixed. Use the actual object's tag
	// after the store, never the stale selector of the initial expression.
	assert.ok(result.body('assign').some(i => i.op === OP.VALUE_OP && i.b === VALUE.CLASS_TAG));
	assert.ok(!result.body('assign').some(i => i.op === OP.INVOKE_METHOD));
	assert.ok(result.body('field').some(i => i.op === OP.INVOKE_METHOD));
	// The call passes the variable of the method that needs one.
	assert.ok(!result.body('capture').some(i => i.op === OP.INVOKE_METHOD));
	await checkOutput(t, result, ['2 3 8 2']);
});

test('interface calls dispatch to one, two and five concrete implementations', async t => {
	const implementations = Array.from({ length: 5 }, (_, i) => `
		class Source${i} implements Reader {
			x:f64;
			constructor(x:f64){this.x=x;}
			read():f64{return this.x+${i};}
		}
	`);
	const calls = [1, 2, 5].map(count => `
		function read${count}(r:Reader){return r.read();}
		console.log(${Array.from({length:count}, (_, i) => 'read' + count + '(new Source' + i + '(10))').join(',')});
	`);
	const result = compile('interface Reader { read():f64; }' + implementations.join('\n') + calls.join('\n'));
	// One concrete implementation passes x directly to the projected formula.
	assert.ok(result.body('read1').some(machine(MACHINE_OP.ADD, 0)));
	assert.ok(!result.body('read1').some(i =>
		[OP.FIELD_GET, OP.CALL, OP.INVOKE, OP.INVOKE_METHOD].includes(i.op)));
	for (const name of ['read2', 'read5']) assert.ok(!result.names.includes(name));
	assert.deepEqual(directNames(result).filter(n => n.endsWith('_read')),
		['Source0_read', 'Source1_read', 'Source0_read', 'Source1_read', 'Source2_read', 'Source3_read', 'Source4_read']);
	await checkOutput(t, result, ['10', '10 11', '10 11 12 13 14']);
});

test('destructuring defaults cannot prove compact list or sealed record writes', async t => {
	const { all, binary, app } = compile(`
		const first: i32[] = [7], second: i32[] = [1], point = { x: 2 };
		({ n: first[0] = 1 } = { n: 5 });
		[second[0] = 2] = [6];
		for ({ n: point.x = 3 } of [{ n: i32(9) }]) {}
		console.log(first.pop(), second.pop(), point.x);`);
	assert.ok(!all.some(i => i.op === OP.VALUE_OP && i.b === 212));
	assert.deepEqual(fields(all).map(i => i.op), Array(2).fill(OP.FIELD_GET));
	await checkOutput(t, { binary, app }, ['5 6 9']);
});

test('computed length checks the actual key once before every read and write', async t => {
	const { all, binary, app } = compile(`
		let calls = 0;
		function key(): 'length' { calls++; return 'length'; }
		const values = [42, 43];
		console.log(values[key()], calls);
		values[key()] = 0;
		console.log(values.length, calls);`);
	assert.equal(all.filter(i => i.op === OP.PANIC && i.a === 2).length, 2);
	await checkOutput(t, { binary, app }, ['2 1', '0 2']);
});

test('empty compact list allocation and iteration preserve reactive effect restrictions', () => {
	const source = `
		import { View, Text, render, state } from '@silicts/ui';
		import { createDisplay } from '@silicts/display';
		const count = state(1);
		const display = createDisplay({ driver: 'virtual', width: 320, height: 240 });
		function label(n: f64): f64 {
			const data: f64[] = [];
			for (const item of data) return item;
			return n;
		}
		function Screen() { return <View><Text>{label(count.value)}</Text></View>; }
		render(Screen, { display });`;
	assert.throws(() => compileSourceArtifact(source, { fileName: 'effects.tsx', packageVersion: 40 }),
		/Reactive bindings cannot call helpers/);
});

test('dense number map inlines pure arithmetic, snapshots once and sizes a separate compact result', async t => {
	const result = compile(`
		function run() {
			const a: f64[] = [1, 2, 3], alias = a;
			const b = alias.map((x, i) => x * 2 + i);
			const c = b.map((x: f64): f64 => -(x / 2));
			a[1] = 23;
			b[0] = 29;
			console.log(a[0], a[1], b[0], b[1], b[2], c[0], c[1], c[2]);
		}
		run();
		const empty: f64[] = [];
		const copy = empty.map(x => x);
		console.log(copy.length);
	`);
	const code = result.body('run');
	assert.deepEqual(code.filter(i => i.op === OP.VALUE_OP && i.b === VALUE.NUMBER_LIST).map(i => i.c >>> 16), [0, 1, 1]);
	assert.equal(code.filter(i => i.op === OP.SEQ_OP && i.c === 0).length, 2);
	const backs = code.filter(i => i.op === OP.JUMP && i.c < i.pc);
	assert.equal(backs.length, 2);
	for (const back of backs) {
		const loop = code.slice(back.c, back.pc);
		assert.equal(loop[0].op, OP.POLL);
		assert.ok(loop.some(i => i.op === OP.SEQ_GET));
		assert.ok(loop.some(i => i.op === OP.SEQ_SET));
		assert.ok(!loop.some(i => [OP.SEQ_OP, OP.VALUE_OP, OP.CALL, OP.INVOKE, OP.INVOKE_METHOD].includes(i.op)));
	}
	assert.ok(!result.all.some(i => i.op === OP.CLOSURE));
	await checkOutput(t, result, ['1 23 29 5 8 -1 -2.5 -4', '0']);
});

test('dense number map preserves ordinary escaping results and callbacks that change the source', async t => {
	const result = compile(`
		const scaled = [1, 2, 3].map((v, i) => v * 10 + i);
		console.log(scaled.join(','), scaled.length);
		const source = [2, 3, 4];
		const mapped = source.map((v, i, a) => {
			a.push(20);
			if (i === 0) a[2] = 10;
			return v + i;
		});
		console.log(source.length, mapped.length, mapped.join(','));
	`);
	assert.equal(result.all.filter(i => i.op === OP.VALUE_OP && i.b === VALUE.PRIMITIVE_LIST).length, 2);
	assert.equal(result.all.filter(i => i.op === OP.VALUE_OP && i.b === VALUE.ARRAY).length, 2);
	assert.ok(!result.all.some(i => i.op === OP.INVOKE_METHOD));
	await checkOutput(t, result, ['10,21,32 3', '6 3 2,4,12']);
});

test('dense number map can read the current element through the callback source', async t => {
	const result = compile(`
		const d = [1, 2]; console.log(d.map((x, i, source) => x + source[i]).join(','));
	`);
	assert.equal(result.all.filter(i => i.op === OP.VALUE_OP && i.b === VALUE.PRIMITIVE_LIST).length, 1);
	assert.ok(!result.all.some(i => i.op === OP.CLOSURE));
	await checkOutput(t, result, ['2,4']);
});

test('number maps keep ordinary results that escape and call a callback that takes a this value', () => {
	const result = compile(`
		const offset = 4;
		const a = [1, 2]; console.log(a.map(x => x + offset).join(','));
		const b = [1, 2]; const alias = b; console.log(b.map(x => x * 2).join(','), alias.join(','));
		const c = [1, 2]; console.log(c.map(x => x++).join(','));
		const d = [1, 2]; console.log(d.map((x, i, source) => x + source[1 - i]).join(','));
		const e = [1, 2]; console.log(e.map(x => u8(x)).join(','));
		const f = [1, 2]; console.log(f.map((x: int): int => x + 1, {}).join(','));
	`);
	assert.equal(result.all.filter(i => i.op === OP.VALUE_OP && i.b === VALUE.PRIMITIVE_LIST).length, 5);
	assert.equal(result.all.filter(i => i.op === OP.VALUE_OP && i.b === VALUE.ARRAY).length, 7);
	assert.equal(result.all.filter(i => i.op === OP.INVOKE_METHOD).length, 1);
});

test('compact number storage requires a closed set of array uses, including every alias', () => {
	const lists = source => compile(source).all.filter(i => i.op === OP.VALUE_OP && [VALUE.NUMBER_LIST, VALUE.PRIMITIVE_LIST].includes(i.b)).length;
	assert.equal(lists('const a: f64[] = [1, 2]; const b = a; b.push(3); console.log(a[0], b.pop());'), 1);
	for (const source of [
		'const a: f64[] = [1, 2]; const alias = a; console.log(JSON.stringify(alias));',
		'const a = [1, 2]; const b = a; console.log(b.join(" "));',
		'const a = ["x", "y"]; console.log(a[0]);',
		'const a = [1, 2]; console.log(a?.length);',
		'const a: f64[] = [1, 2]; console.log(a[Symbol.iterator]().next().value);',
		"const a: f64[] = [1, 2]; const key: 0 | 'length' = a.length > 1 ? 0 : 'length'; console.log(a[key]);"
	]) assert.equal(lists(source), 0, source);
	const { body, all } = inspect(compileFileArtifact('examples/benchmark/src/main.ts', { packageVersion: 40 }));
	// Each int list includes a type exemplar. The measured map also supplies the output length.
	assert.deepEqual(all.filter(i => i.op === OP.VALUE_OP && i.b === VALUE.PRIMITIVE_LIST).map(i => i.c >>> 16).sort(), [1, 1, 1, 2]);
	const loop = body('arrayForOf');
	assert.ok(loop.some(i => i.op === OP.SEQ_OP));
	assert.ok(loop.some(i => i.op === OP.SEQ_GET));
	assert.ok(!loop.some(i => i.op === OP.VALUE_OP));
});

test('closed private fields and transparent accessors lower together without a prototype', async t => {
	const result = compile(`
		class Meter {
			#raw: f64;
			enabled: boolean;
			constructor(raw: f64, enabled: boolean) { this.#raw = raw; this.enabled = enabled; }
			get value() { return this.#raw; }
			set value(n: f64) { this.#raw = n; }
			sample() { return this.#raw; }
		}
		const meter = new Meter(4, true);
		const alias = meter;
		alias.value++;
		console.log(meter.value, meter.sample(), alias instanceof Meter, meter.enabled);
		const other = new Meter(10, false);
		other['value'] = 9;
		console.log(meter.sample(), other.value, other['sample']());
	`);
	assert.equal(result.all.filter(i => i.op === OP.STRUCT_NEW).length, 2);
	assert.equal(result.all.filter(i => i.op === OP.FIELD_SET).length, 2);
	assert.equal(result.all.filter(i => i.op === OP.FIELD_GET).length, 7);
	assert.ok(!result.names.some(n => n.includes('Meter_')), result.names.join(','));
	await checkOutput(t, result, ['5 5 true true', '5 9 9']);
});

test('private copy projection cannot erase a constructor width conversion', async t => {
	const result = compile(`
		class Packet {
			#raw: u8;
			constructor(value: i32) { this.#raw = value; }
			get code() { return this.#raw; }
		}
		const packet = new Packet(257);
		console.log(packet.code);
	`);
	assert.equal(definitions(result.names), 1);
	await checkOutput(t, result, ['1']);
});

test('a computed property preserves an observable getter and its private brand', async t => {
	const result = compile(`
		class Meter {
			#raw: f64;
			constructor(raw: f64) { this.#raw = raw; }
			get value() { return this.#raw; }
		}
		const name: 'value' = 'value';
		const item = new Meter(8);
		console.log(item[name], Object.keys(item).length);
	`);
	assert.ok(result.names.some(n => n.includes('Meter_')));
	await checkOutput(t, result, ['8 0']);
});

test('an observable private brand, a virtual call or a nontransparent accessor keeps class identity', async t => {
	const result = compile(`
		class Meter {
			#raw: f64;
			constructor(raw: f64) { this.#raw = raw; }
			get value() { return this.#raw; }
		}
		class Child extends Meter { override get value(){ return super.value + 7; } }
		function read(m: Meter) { return m.value; }
		const a = new Meter(4);
		const b = new Child(4);
		console.log(read(a), read(b), b instanceof Meter);
	`);
	assert.ok(result.names.some(n => n.includes('Meter_')));
	await checkOutput(t, result, ['4 11 true']);
});

test('closed numeric methods read promoted fields and inherited fields without a managed property call', async t => {
	const result = compile(`
		interface Calc {sum():f64; times(n:f64):f64;}
		class Vector implements Calc {
			constructor(public x:f64, public y:f64){}
			sum(){return this.x+this.y;}
			times(n:f64){return this.x*n;}
		}
		function work(){
			let total:f64=0;
			for(let i=0;i<5;i++){
				const item:Calc=new Vector(i,2);
				total+=item.sum()+item.times(4);
			}
			return total;
		}
		class Base {x=1; y=2; area(){return this.x*this.y;}}
		class Child extends Base {override area(){return this.x+this.y;}}
		function derived(){const p=new Child();p.x++;return p.area();}
		console.log(work(),derived());`);
	const code = result.body('work');
	assert.ok(code.some(machine(MACHINE_OP.MUL, 0)));
	assert.ok(!code.some(i => [OP.STRUCT_NEW,OP.CALL,OP.FIELD_GET,OP.INVOKE,OP.INVOKE_METHOD].includes(i.op)));
	assert.ok(!result.names.some(n=>n.includes('Vector_')));
	assert.ok(!result.body('derived').some(i=>[OP.CALL,OP.INVOKE,OP.INVOKE_METHOD].includes(i.op)));
	const derived = result.body('derived');
	assert.ok(!derived.some(i => [OP.FIELD_GET, OP.FIELD_SET, OP.STRUCT_NEW].includes(i.op)));
	assert.equal(derived.filter(machine(MACHINE_OP.ADD, 6)).length, 2);
	await checkOutput(t, result, ['60 4']);
});

test('method projections never move a read across an opaque argument or an observable getter', async t => {
	const result = compile(`
		class Counter {value=3; plus(n:f64){return this.value+n;}}
		const item=new Counter();
		function next(){item.value=11;return 4;}
		let reads=0;
		class Meter {x=6;get value(){reads++;return this.x;} scaled(){return this.value*5;}}
		const meter=new Meter();
		console.log(item.plus(next()),meter.scaled(),reads);`);
	// The method can be projected only if next() runs before the read.
	const startup = result.body('startup');
	const next = startup.find(i => i.op === OP.CALL && i.b === result.id('next'));
	assert.ok(next);
	const reads = startup.filter(i => i.op === OP.FIELD_GET);
	assert.equal(reads.length, 1);
	assert.ok(reads[0].pc > next.pc);
	assert.ok(!directNames(result).includes('Counter_plus'));
	assert.ok(directNames(result).includes('Meter_scaled'));
	await checkOutput(t, result, ['15 30 1']);
});

test('scalar replacement removes transient per-iteration data classes and object layouts', async t => {
	const result = compile(`
		class Point {x:f64; y:f64; constructor(x:f64,y:f64){this.x=x;this.y=y;}}
		function work(n:f64){let s:f64=0;for(let i=0;i<n;i++){const a={x:i, y:2}; a.x+=1;const p=new Point(i,3); p.y++;s+=a.x+a.y+p.x+p.y;}return s;}
		function widths(){const p={a:u8(255),b:i16(-2),c:true};p.a++;p.b+=i16(5);return p.c?Number(p.a)+Number(p.b):1;}
		console.log(work(10),widths());
		function snapshots() {
			let x=5; const p={x, y:x}; x=50;
			const before=p.x++; const original=p.y;
			p.y+=1;
			return before * 100 + p.x * 10 + original;
		}
		console.log(snapshots());
	`);
	for (const name of ['work','widths','snapshots']) {
		const code = result.body(name);
		assert.deepEqual(fields(code), [], name);
		assert.ok(!code.some(i => i.op === OP.STRUCT_NEW || i.op === OP.CELL), name);
	}
	assert.ok(result.body('work').some(i => i.op === OP.POLL));
	assert.equal(result.flags, 0x101);
	await checkOutput(t, result, ['160 3', '565']);
});

test('escaping, identity-observable and captured records keep their actual storage', async t => {
	const result = compile(`
		function ref(){const a={x:3}; return a;}
		function alias(){const a={x:4}; const b=a; b.x++; return a.x;}
		function identity(){const a={x:1}; return a===a;}
		function capture(){const a={x:2}; return ()=>++a.x;}
		function guarded(){try{const a={x:10};return a.x;}finally{console.log('finally');}}
		const next=capture(); console.log(ref().x,alias(),identity(),next(),next(),guarded());
	`);
	// A try block alone is no reason to keep the record.
	for (const name of ['alias', 'guarded'])
		assert.ok(!result.body(name).some(i => [OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET].includes(i.op)), name);
	for (const name of ['ref','identity','capture'])
		assert.ok(result.body(name).some(i => i.op === OP.STRUCT_NEW), name);
	await checkOutput(t, result, ['finally', '3 5 true 3 4 10']);
});

test('closed interface readers use scalar slots or proved fields instead of call frames', async t => {
	const result = compile(`
		interface Vec {x:f64;y:f64}
		function area(p:Vec){return p.x*p.y;}
		function xOf(p:Vec){return p.x;}
		function apply(n:f64){let sum:f64=0;for(let i=0;i<n;i++){const p:Vec={x:i, y:3};sum+=area(p)+xOf(p);}return sum;}
		const item:Vec={x:2,y:5}; const a=item;
		function another(n:f64){let sum:f64=0;for(let i=0;i<n;i++){sum+=area(a);}return sum;}
		console.log(apply(5),another(5));
	`);
	assert.ok(!result.names.includes('area') && !result.names.includes('xOf'));
	for (const name of ['apply', 'another']) {
		const code = result.body(name);
		assert.ok(code.some(machine(MACHINE_OP.MUL, 0)));
		assert.ok(!code.some(i => [OP.CALL, OP.INVOKE, OP.VALUE_OP, OP.STRUCT_NEW].includes(i.op)));
	}
	assert.equal(fields(result.body('apply')).length, 0);
	assert.equal(fields(result.body('another')).length, 2);
	await checkOutput(t, result, ['40 50']);
});

test('read projections leave record arguments available to an enclosing optional chain', async t => {
	const result = compile(`
		function xOf(p:{x:string}) { return p.x; }
		function read() { const p:{x:string}={x:'ab'}; return xOf(p)?.toUpperCase(); }
		function invoke() { const p:{x:string}={x:'CD'}; return xOf(p).toLowerCase?.(); }
		console.log(read(), invoke());
	`);
	assert.ok(result.names.includes('xOf'));
	await checkOutput(t, result, ['AB cd']);
});

test('read projections keep observable getters, opaque arguments and the per-function code-size cap', async t => {
	const result = compile(`
		interface Item { readonly x: f64 }
		function xOf(p: Item){return p.x;}
		function opaque(p: Item){return xOf(p);}
		const getter={get x(): f64 {console.log('getter');return 10;}};
		const first:Item={x:1}, second:Item={x:2}, third:Item={x:3};
		console.log(xOf(first), xOf(second), xOf(third), xOf(getter), opaque(getter));
	`);
	assert.equal(result.body('startup').filter(i => i.op === OP.FIELD_GET).length, 2);
	assert.equal(result.body('startup').filter(i => i.op === OP.CALL && i.b === result.id('xOf')).length, 2);
	assert.ok(result.body('opaque').some(i => i.op === OP.CALL && i.b === result.id('xOf')));
	await checkOutput(t, result, ['getter', 'getter', '1 2 3 10 10']);
});

test('plain generator loops consume a value and phase, with delegation and close still observable', async t => {
	const result = compile(`function* sequence(): Generator<f64 | undefined, f64, void> {
    try { yield 1; yield undefined; yield 3; return 7; }
    finally {console.log('closed');}
}
for (const value of sequence()) console.log('item', value);
for (const value of sequence()) { console.log('early',value); break; }
function* indirect() {yield* sequence();}
for(const value of indirect()) console.log('delegate',value);`);
	assert.deepEqual(result.all.filter(i => i.op === OP.GENERATOR_RESUME).map(i => [i.b, i.c >>> 16]),
		[[3, 1], [4, 1], [3, 1], [4, 1]]);
	await checkOutput(t, result, ["item 1","item undefined","item 3","closed","early 1","closed","delegate 1","delegate undefined","delegate 3","closed"]);
});

test('a 64-field inherited factory retains traced aliases through private writes and identity tests', async t => {
	const fields = Array.from({ length: 61 }, (_, i) => 'v' + i + '=' + i + ';').join('');
	// Keep all 64 fields observable through dead-field elimination.
	const checksum = Array.from({ length: 60 }, (_, i) => 'p.v' + i).join('+');
	const result = compile(`
		class Base {constructor(public id:f64,public name:string,public data:f64[]){}}
		class Entry extends Base {${fields}}
		function make(id:f64,label:string,values:f64[]){return new Entry(id,label,values);}
		function change(item:Entry,text:string,replacement:f64[]){
			const alias=item;
			const old=alias.data;
			alias.name=text;
			item.data=replacement;
			item.id++;
			item.v60++;
			return old;
		}
		function read(item:Entry){return item.name+':'+item.id;}
		function run(){
			const first:f64[]=[4];
			const next:f64[]=[9];
			const p=make(2,'a',first), q=make(5,'b',next);
			const prev=change(p,'ok',next);
			console.log(p===q,read(p),read(q),prev===first,p.data===q.data,p.data[0],p.v60,q.v60);
			console.log(${checksum});
		}
		run();`);
	assert.deepEqual(result.body('make').filter(i => i.op === OP.STRUCT_NEW)
		.map(i => [i.c >>> 16, i.prototypeRep]), [[65, REP.NULL]]);
	assert.deepEqual(result.body('change').filter(i => i.op === OP.FIELD_SET).map(i => i.c >>> 16), [13, 13, 10, 6]);
	assert.ok(!result.body('change').some(i => i.op === OP.VALUE_OP && [VALUE.GET, VALUE.SET].includes(i.b)));
	assert.ok(!result.names.some(name => /_constructor|_definition_|__get_property|__set_property/.test(name)));
	await checkOutput(t, result, ['false ok:3 b:5 true true 9 61 60', '1770']);
});

test('private managed access keeps promoted locals in registers and respects accessor edges', async t => {
	const promoted = compile(`
		class Item { constructor(public label:string,public id:f64){} }
		function id(item:Item){return item.id;}
		function run(){const p=new Item('x',2);return p.label+id(p);}
		console.log(run());`);
	assert.ok(!promoted.body('run').some(i => [OP.STRUCT_NEW, OP.VALUE_OP, OP.CALL].includes(i.op)));
	await checkOutput(t, promoted, ['x2']);

	const open = compile(`
		interface Item { id:f64; label:string }
		function edit(item:Item){ const old=item.label; item.label='new'; item.id++; return old; }
		const plain:Item={id:4,label:'old'};
		let word='first';
		const rich:Item={id:9,get label(){console.log('get');return word;},set label(v:string){console.log('set',v);word=v;}};
		console.log(edit(plain),plain.label,edit(rich),word,rich.id);`);
	assert.deepEqual(fields(open.body('edit')), []);
	assert.ok(open.names.includes('__get_property') && open.names.includes('__set_property'));
	await checkOutput(t, open, ['get', 'set new', 'old new first new 10']);
});

test('private mixed literals with one scalar use traced records regardless of declaration order', async t => {
	const result = compile(`
		interface Item { name:string; id:f64; }
		function rename(p:Item,label:string){p.name=label;p.id++;return p.name+p.id;}
		function run(){
			const first:Item={id:1,name:'old'}, second:Item={name:'second',id:5};
			console.log(rename(first,'a'),rename(second,'b'),first.name,first.id,second.id);
		}
		run();`);
	assert.deepEqual(result.body('run').filter(i => i.op === OP.STRUCT_NEW).map(i => i.prototypeRep),
		[REP.NULL, REP.NULL]);
	assert.ok(!result.names.some(name => /__get_property|__set_property/.test(name)));
	assert.deepEqual(result.body('rename').filter(i => i.op === OP.FIELD_SET).map(i => i.c >>> 16), [13, 10]);
	assert.ok(result.body('rename').some(i => i.op === OP.FIELD_GET && i.c >>> 16 === 13));
	await checkOutput(t, result, ['a2 b6 a 2 6']);
});

test('a single accessor prevents direct traced access for every private caller', async t => {
	const source = `
		interface Reading { id:f64; name:string }
		function label(p:Reading, next:string) {
			const old=p.name;
			p.name=next;
			p.id++;
			return old;
		}
		function seed() { return 10; }
		let hidden='second';
		function demo(){
			const a:Reading={name:'first',id:1}, b:Reading & { other:int }={
				id:7,get name(){return hidden;},set name(value:string){hidden=value;},other:seed()
			};
			console.log(label(a,'left'),label(b,'right'),a.name,b.name,a.id,b.id);
		}
		demo();`;
	const generic = compile(source);
	assert.ok(!fields(generic.all).some(i => i.c >>> 16 === 13));
	for (const helper of ['__get_property', '__set_property'])
		assert.ok(generic.body('label').some(i => i.op === OP.CALL && i.b === generic.id(helper)));
	// A closed integer-returning helper now proves the same layout as a literal.
	const data = source.replace('get name(){return hidden;},set name(value:string){hidden=value;}', "name:'second'");
	const exact = compile(data), literal = compile(data.replace('other:seed()', 'other:10'));
	for (const program of [exact, literal])
		assert.deepEqual(fields(program.body('label')).filter(i => i.c >>> 16 === 13).map(i => i.op),
			[OP.FIELD_GET, OP.FIELD_SET]);
	for (const program of [generic, exact, literal])
		await checkOutput(t, program, ['first second left right 2 8']);
});

test('a full-width module factory passes one owner to the private consumer', async t => {
	const data = Array.from({ length: 63 }, (_, i) => 'v' + i + ':' + i).join(',');
	const result = compile(`
		function make(){return {label:'a',${data}};}
		const owner=make();
		function change(){owner.label='b';owner.v62++;console.log(owner.label,owner.v62);}
		change();`);
	assert.deepEqual(result.body('make').filter(i => i.op === OP.STRUCT_NEW).map(i => i.c >>> 16), [65]);
	const entry = result.body('startup').find(i => i.op === OP.CALL && i.b === result.id('change'));
	assert.equal((entry.c & ~CALL_DISCARD) >>> 16, 1);
	assert.ok(result.body('change').some(i => i.op === OP.FIELD_SET));
	assert.ok(!result.body('change').some(i => [OP.CALL, OP.CELL_GET, OP.INVOKE].includes(i.op)));
	await checkOutput(t, result, ['b 63']);
});

test('escaping mixed record uses checked numeric offsets and separate managed fields', () => {
	const source = `
		function make(label: string, id: f64) { return { id, name: label, active: true }; }
		const item = make('led', 7);
		const alias = item;
		alias.id++;
		console.log(item.name, item.id);
	`;
	const { binary, body } = compile(source);
	assert.deepEqual(body('make').filter(i => i.op === OP.STRUCT_NEW).map(i => i.prototypeRep), [REP.NULL]);
	assert.ok(binary.includes(Buffer.from([
		8, 3, 10, 2, 0, ...Buffer.from('id'), 13, 4, 0, ...Buffer.from('name'), 12, 6, 0, ...Buffer.from('active'),
	])));
	for (const extra of [', host: label, state: label', ', x: id, y: id, z: id']) {
		const wide = compile(source.replace('active: true', 'active: true' + extra));
		assert.deepEqual(wide.body('make').filter(i => i.op === OP.STRUCT_NEW).map(i => i.prototypeRep), [REP.NULL]);
	}
});

test('nonescaping mixed fields preserve reference identity, evaluation and mutations', async t => {
	const result = compile(`
		interface Sample { title:string; data:f64[]; info:{x:f64}; ticks:f64; }
		function work() {
			const sample:Sample={title:'Signal',data:[1,2],info:{x:4},ticks:0};
			const alias = sample.data, info = sample.info;
			sample.data[0] = 7; sample.ticks++; info.x++;
			console.log(sample.title, alias[0], sample.info.x, sample.ticks, alias === sample.data);
		}
		function text(){const item={label:'abc',x:0};item.x+=2;return item.label+item.x;}
		function buffer(){const a={bytes:new Uint8Array(4),size:4};a.bytes[0]=19;return a.bytes[0]+a.size;}
		function replace(){const a={label:'a',x:1};a.label='b';return a.label+a.x;}
		work(); console.log(text(), buffer(), replace());`);
	for (const name of ['text', 'buffer', 'replace']) {
		const ops = result.body(name);
		assert.ok(!ops.some(i => i.op === OP.STRUCT_NEW || i.op === OP.VALUE_OP && i.b === VALUE.OBJECT), name);
		assert.deepEqual(fields(ops), []);
	}
	await checkOutput(t, result, ['Signal 7 5 1 true', 'abc2 23 b1']);
});

test('mutable startup-only scalar fields use per-activation slots without a layout or heap entry', async t => {
	const result = compile(`
		class Pair {constructor(public tick:u8, public scale:f64){}}
		const totals={count:0, active:true};
		const timing=new Pair(u8(254), 5);
		for (let i=0; i<3; i++) {
			totals.count += i;
			timing.tick++;
		}
		timing.scale--;
		totals.active=!totals.active;
		console.log(totals.count,totals.active,timing.tick,timing.scale);`);
	assert.deepEqual(result.names,['startup']);
	assert.equal(result.flags, 0x101);
	assert.ok(!result.all.some(i => [OP.STRUCT_NEW,OP.FIELD_GET,OP.FIELD_SET,OP.CELL,OP.VALUE_OP].includes(i.op)));
	await checkOutput(t, result, ['3 false 1 4']);
});

test('startup slot pressure is bounded and an unused field initializer still runs once', async t => {
	const result = compile(`
		let calls=0;
		function mark(){calls++;return calls;}
		const rec={hidden:u8(mark()),count:0};
		rec.count++;
		console.log(rec.count,calls);`);
	assert.ok(!result.all.some(i => i.op === OP.STRUCT_NEW));
	await checkOutput(t, result, ['1 1']);
	const names = ['one','two','three'];
	const source = names.map(name => 'const ' + name + '={a:0,b:1,c:2,d:3,e:4,f:5,g:6,h:7};').join('') +
		names.map(name => name + '.a++;console.log(' + [...'abcdefgh'].map(key => name + '.' + key).join(',') + ');').join('');
	const many = compile(source);
	assert.equal(many.all.filter(i => i.op === OP.STRUCT_NEW).length,1);
	await checkOutput(t, many, Array(3).fill('1 1 2 3 4 5 6 7'));
});

test('shared and identity-observable startup fields retain their backing records, also across an await', async t => {
	const result = compile(`
		const point={x:1};
		const alias=point;
		const counter={y:2};
		function tick(){counter.y++;}
		const id={z:3};
		alias.x++;
		tick();
		id.z++;
		console.log(point.x,counter.y,id.z,id===id);`);
	assert.equal(result.all.filter(i => i.op === OP.STRUCT_NEW).length, 3);
	await checkOutput(t, result, ['2 3 4 true']);
	// Another job runs during the await. It can only change what it can reach.
	const own = compile(`
		const point={x:1};
		point.x++;
		await Promise.resolve(0);
		console.log(point.x);`);
	assert.ok(!own.all.some(i => i.op === OP.STRUCT_NEW));
	await checkOutput(t, own, ['2'], true);
	const shared = compile(`
		const point={x:1};
		async function change(){await Promise.resolve(0);point.x*=5;}
		const pending=change();
		point.x++;
		await pending;
		console.log(point.x);`);
	assert.ok(shared.all.some(i => i.op === OP.STRUCT_NEW));
	await checkOutput(t, shared, ['10'], true);
});

test('retained class values preserve identity and shared writes through array aliases, pushes and replacement', async t => {
	const result = compile(`
		class Item { constructor(public x:f64, public y:f64) {} }
		function work() {
			const first = new Item(1,2);
			const items:Item[] = [first];
			const alias = items;
			alias.push(first);
			const old = items[0];
			items[0] = new Item(3,4);
			const second = alias[1];
			second.x++;
			alias[0].y = 7;
			let total: f64 = 0;
			for (const item of items) total += item.x + item.y;
			console.log(items[0]===items[1], old===second, first.x, alias[0].y, total);
		}
		work();`);
	assert.ok(!result.names.includes('Item_constructor'));
	assert.deepEqual(prototypes(result), [REP.UNDEFINED, REP.UNDEFINED]);
	const code = result.body('work');
	assert.equal(code.filter(i => i.op === OP.SEQ_SET).length, 1);
	assert.equal(code.filter(i => i.op === OP.FIELD_SET).length, 2);
	assert.equal(code.filter(i => i.op === OP.FIELD_GET).length, 5);
	await checkOutput(t, result, ['false true 2 7 14']);
});

test('retained class layout proof rejects array and element escapes, unverified producers and mixed classes', async t => {
	const source = `
		class A { constructor(public x:f64) {} }
		class B { constructor(public x:f64) {} }
		class C { constructor(public x:f64) {} }
		class D { constructor(public x:f64) {} }
		function make(x:f64) { return new D(x); }
		function work(){
			const a=[new A(1)];
			const b=[new B(2)];
			const c:{x:f64}[]=[new C(3)];
			const d=[make(4)];
			c.push(new D(5));
			console.log(JSON.stringify(a),JSON.stringify(b[0]),c[1].x,d[0].x);
		}
		work();`;
	const result = compile(source);
	// C and D expose the same verified own field, and JSON only reads A and B.
	// make() still needs an ordinary constructor and the d[0] read stays checked.
	for (const name of ['A','B','C']) assert.ok(!result.names.includes(name + '_constructor'),name);
	assert.ok(result.names.includes('D_constructor'));
	assert.deepEqual(fields(result.body('work')).map(i => [i.op, i.c >>> 16]), [[OP.FIELD_GET, 10]]);
	assert.ok(accesses(result.body('work'), VALUE.GET).length);
	await checkOutput(t, result, ['[{"x":1}] {"x":2} 5 4']);
	const mixed = compile(source.replace('class D { constructor(public x:f64) {} }',
		'class D { constructor(public y:f64) {} get x():f64 { console.log("read"); return this.y; } set x(v:f64){this.y=v;} }'));
	assert.ok(!mixed.names.some(name => name.endsWith('_constructor')));
	assert.equal(definitions(mixed.names), 4);
	assert.deepEqual(fields(mixed.body('work')), []);
	await checkOutput(t, mixed, ['read', 'read', '[{"x":1}] {"x":2} 5 4']);
});

test('retained class values keep aliases live across reentrant writes and opaque field producers', async t => {
	const result = compile(`
		class Counter { constructor(public n:f64) {} }
		class Track { constructor(public n:f64) {} }
		class Reading { constructor(public n:f64) {} }
		function work(){
			const items=[new Counter(1)];
			const old=items[0];
			function replace(){items[0]=new Counter(8);return 3;}
			old.n+=replace();
			console.log(old.n,items[0].n);
		}
		function run(){
			const list=[new Track(1)];
			const ref=list[0];
			const fn=()=>{ref.n++;};
			fn();
			return list[0].n;
		}
		function read(n:f64){return n;}
		function opaque(){
			const list=[new Reading(1)];
			list[0].n=read(4);
			return list[0].n;
		}
		work();console.log(run(),opaque());`);
	assert.equal(definitions(result.names), 3);
	// Every read is made again after a call or a write through an alias.
	assert.deepEqual(['work','run','opaque'].map(name => fields(result.body(name)).length), [4, 1, 2]);
	await checkOutput(t, result, ['4 8', '2 4']);
});

test('class replacements keep zero-trip values and read the previous fields before committing the assignment', async t => {
	const result = compile(`
		class Point {constructor(public x:f64, public y:f64) {}}
		const seed = new Point(1,2);
		function mutate(){seed.y++;}
		function shared(n:f64){
			let current=seed;
			for(let i=0;i<n;i++) current=new Point(i,1);
			return current.x;
		}
		function swap(n:f64){
			let current=new Point(1,2);
			for(let i=0;i<n;i++) current=new Point(current.y,current.x+1);
			return current.x*10+current.y;
		}
		mutate();
		console.log(shared(0),shared(4),seed.y,swap(0),swap(1),swap(2),swap(3));`);
	for (const name of ['shared','swap']) assert.ok(!result.body(name).some(i => i.op === OP.STRUCT_NEW));
	assert.deepEqual(fields(result.body('swap')), []);
	await checkOutput(t, result, ['1 3 3 12 22 23 33']);
});

test('projected assignments still evaluate every initial and replacement argument in source order', async t => {
	const result = compile(`
		class Sample { constructor(public x:u8,public y:u8){} }
		let order:f64=0;
		function mark(v:f64){order=order*10+v;return v;}
		function run(n:f64){
			let current=new Sample(u8(mark(1)),u8(mark(2)));
			for(let i=0;i<n;i++) current=new Sample(u8(mark(3)),u8(mark(4)));
			return current.y;
		}
		console.log(run(0),order);
		order=0;
		console.log(run(2),order);`);
	assert.ok(!result.body('run').some(i => i.op === OP.STRUCT_NEW));
	await checkOutput(t, result, ['2 12','4 123434']);
});

test('shared field mutation and surviving aliases prevent replacement of a class binding', async t => {
	const result = compile(`
		class Item { constructor(public value:f64){} }
		const seed=new Item(1);
		function write(){seed.value++;}
		function shared(replace:boolean){
			let current=seed;
			if(replace) current=new Item(9);
			write();
			return current.value;
		}
		function alias(){
			let current=new Item(4);
			const prev=current;
			current=new Item(6);
			return prev.value*10+current.value;
		}
		console.log(shared(false),shared(true),seed.value,alias());`);
	for (const name of ['shared','alias']) assert.ok(result.body(name).some(i => i.op === OP.STRUCT_NEW),name);
	await checkOutput(t, result, ['2 9 3 46']);
});

test('copied captures preserve mixed writes, later initialization, nested environments and per-iteration values', async t => {
	const result = compile(`
		function mixed(){ const step=3; let count:f64=0; return (n:f64)=>{count+=step*n;return count;}; }
		function after(){ const read=()=>n; const n='of eight'.length; return read; }
		function nested(){ const first=11; return ()=>()=>first; }
		function loop(){
			const callbacks: (()=>int)[] = [];
			for(let i=0;i<3;++i){ const snapshot=i; callbacks.push(()=>snapshot); }
			return callbacks;
		}
		const add=mixed(), read=after(), twice=nested(), again=twice(), values=loop();
		console.log(add(1),add(2),read(),again(),values[0](),values[1](),values[2]());`);
	assert.equal(result.body('mixed').filter(i => i.op === OP.CELL).length, 1);
	assert.ok(result.body('after').some(i => i.op === OP.CELL));
	for (const name of ['nested', 'loop']) assert.ok(!result.body(name).some(i => i.op === OP.CELL), name);
	await checkOutput(t, result, ['3 9 8 11 0 1 2']);
});

test('a private loop consumes a closed interface selector once per caller even through multiple overrides', async t => {
	const result = compile(`
		interface Step {step(n:f64):f64;}
		class A { step(n:f64){return n+1;} }
		class B extends A { override step(n:f64){return n*2;} }
		class C implements Step { step(n:f64){return n-1;} }
		function run(r:Step, initial:f64) {
			let value = initial;
			for(let i=0;i<3;++i) value = r.step(value);
			return value;
		}
		const b = new B();
		function pair(first:Step, second:Step) { return first.step(4) + second.step(2); }
		console.log(run(new A(),4), run(b,2), run(new C(),8), run(b,1));
		console.log(pair(new A(), b), pair(new C(), new A()), pair(new A(), new C()));`);
	assert.deepEqual(directNames(result,'run').sort(), ['A_step','B_step','C_step']);
	assert.ok(!result.body('run').some(i => i.op === OP.INVOKE_METHOD));
	const calls = result.body('startup').filter(i => i.op === OP.CALL && i.b === result.id('run'));
	assert.deepEqual(calls.map(i => i.c >>> 16), [3,3,3,3]);
	assert.ok(!result.body('pair').some(i => i.op === OP.INVOKE_METHOD));
	assert.deepEqual(directNames(result,'pair').sort(), ['A_step','A_step','B_step','C_step','C_step']);
	await checkOutput(t, result, ['7 16 5 8', '9 6 6']);
});

test('a private selector survives re-entry with a different receiver while evaluating the argument', async t => {
	const result = compile(`
		class A {apply(n:f64){return n+1;}}
		class B {apply(n:f64){return n*3;}}
		interface Op {apply(n:f64):f64;}
		function run(r:Op,next:()=>f64):f64{return r.apply(next());}
		console.log(run(new A(),()=>run(new B(),()=>5)));`);
	assert.deepEqual(directNames(result,'run').sort(), ['A_apply','B_apply']);
	await checkOutput(t, result, ['16']);
});

test('interface forwarding evaluates each argument once even for a receiver-free override', async t => {
	const result = compile(`
		interface Transform {apply(x:f64):f64;}
		let order=0;
		function next(){order=order*10+2;return 5;}
		class A {n=3;constructor(){order=order*10+1;}apply(x:f64){return this.n+x;}}
		class B {constructor(){order=order*10+3;}apply(x:f64){return x*2;}}
		function apply(r:Transform,x:f64){return r.apply(x);}
		console.log(apply(new A(),next()),apply(new B(),next()),order);`);
	assert.deepEqual(directNames(result).filter(n => n.endsWith('_apply')), ['A_apply','B_apply']);
	assert.ok(!result.names.includes('apply'));
	await checkOutput(t, result, ['8 10 1232']);
});
