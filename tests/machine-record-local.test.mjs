// SilicTS nonescaping machine records. Project license not selected.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { CALL_DISCARD, OP, REP } from '../compiler/opcodes.mjs';
import { buildAot } from '../tools/aot.mjs';
import { machineFixture } from '../tools/escaping-record-baseline.mjs';
import { nativeFunctions } from './native-ir.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

const source = `
interface Sample { x:i32; y:f32; k:u64; d:f64; ok:boolean; }
function step(x:i32,y:f32,k:u64) {
	const p:Sample={x,y,k,d:0.125,ok:true};
	const alias=p;
	for(let i=0;i<3;i++) {
		alias.x+=2; p.y+=0.5; alias.k++; p.d*=2;
	}
	alias.ok=false;
	console.log(p.x,alias.y,p.k,alias.d,p.ok);
}
step(1,1.5,0x20000000000001);
interface Tiny {x:u8; y:f32; z:i32;}
function trace(n:i32):i32 { console.log(n); return n; }
function mutable(x:i32) {
	const one:Tiny={x,y:trace(2),z:trace(3)};
	const p=one, q=p;
	const two:Tiny={x:10,y:1.25,z:1};
	q.x++;
	one.z += (q.z=7);
	p.y=16777217;
	two.x+=p.x;
	console.log(p.x,one.y,q.z,two.x,two.y,two.z);
}
mutable(511);
`;

// The code of each function, with its calls.
function instructions(source) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts', expandCalls: false });
	return (name, op) => {
		const { id } = sourceMap.functions.find(fn => fn.name === name);
		const start = instructionOffset(binary, id), values = [];
		for (let pc = 0; pc < binary.readUInt32LE(start - 4); pc++) {
			const position = start + pc * 8;
			if (op === undefined) values.push(binary[position]);
			else if (binary[position] === op) values.push(binary.readUInt32LE(position + 4));
		}
		return values;
	};
}

test('private scalar records remove containers and retain exact machine tags', () => {
	const code = instructions(source);
	for (const name of ['step', 'mutable']) {
		for (const op of [OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET, OP.VALUE_OP])
			assert.deepEqual(code(name, op), []);
	}
	assert.deepEqual(new Set(code('step', OP.UNBOX)), new Set([REP.I32, REP.F32, REP.U64, REP.NUMBER, REP.BOOL]));
	// An unmodified let is stable. A genuine conditional rebind must retain both owners.
	const stable = instructions(source.replace('const alias=p', 'let alias=p'));
	assert.deepEqual(stable('step', OP.STRUCT_NEW), []);
	const control = instructions(source.replace('const alias=p;', 'let alias=p; if (x===0) alias={x:7,y,k,d:1,ok:false};'));
	for (const op of [OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET]) assert.ok(control('step', op).length);
});

test('passing, capturing, returning and traced data keep the original owner', () => {
	const code = instructions(`
interface Pair {x:i32;y:i32}
function change(p:Pair):void{p.x++;if(p.x>90)change(p);}
function explicit(x:i32){
	const p:Pair={x,y:2};
	change(p);
	console.log(p.x);
}
function captured(x:i32){
	const p:Pair={x,y:2};
	const next=():i32=> ++p.x;
	console.log(next(),p.x);
}
function escapedPair(x:i32):Pair{
	const p:Pair={x,y:3};
	p.y++;
	return p;
}
function caught(x:i32) {
	 const p:Pair={x,y:2};
	 try {p.x++; throw new Error('stop');}
	 catch(e) { console.log(p.x); }
}
function mixed(x:i32) {
	const p = {x, label:'tag'};
	p.x++;
	console.log(p.x,p.label);
	return p;
}
async function suspended(x:i32) {
	const p:Pair={x,y:2};
	p.x++;
	await Promise.resolve();
	console.log(p.x);
}
explicit(1);captured(2);console.log(escapedPair(3).y);caught(4);console.log(mixed(5).label);suspended(6);
`);
	for (const name of ['explicit', 'captured', 'mixed'])
		assert.equal(code(name, OP.STRUCT_NEW).length, 1, name);
	// The registers of the fields survive a wait and a caught error like any other local.
	for (const name of ['suspended', 'caught']) assert.deepEqual(code(name, OP.STRUCT_NEW), [], name);
	assert.equal(code('escapedPair', OP.STRUCT_NEW).length, 1);
	assert.equal(code('escapedPair', OP.FIELD_SET).length, 1);
	assert.deepEqual(code('escapedPair', OP.VALUE_OP), []);
});

test('machine record aliases snapshot the lhs and preserve initializer order, narrowing and wide integers', t =>
	compareTyped(t, source, ['7 3 9007199254740996 1 false', '2', '3', '0 16777216 10 10 1.25 1'], ir => {
		assert.doesNotMatch(ir, /call .*@uvm_aot_(?:struct_new|field_get|field_set)/);
		assert.match(ir, /fadd float/);
		assert.match(ir, /add i64/);
	}));

const freshFields = `
class Bundle { constructor(public x:i32,public data:i32[], public label:string) {} }
function mark(i:i32):string {
	console.log(i);
	if(i===5) throw new Error('stop');
	return 'ok';
}
function pick(data:i32[]):i32[] {
	return (new Bundle(data[0]++,data,mark(data[0])))['data'];
}
function first(x:i32):i32 { return ({x,tag:mark(++x)}).x; }
function fromLiteral(a:i32[]):i32[] { return ({x:1,a})['a']; }
function stamp(a:i32[]):i32 { return new Bundle(a[0]++,a,mark(a[0])).x; }
function field(n:i32):i32 {
	return ({x:1,get y(){ console.log('getter');return n+3; }}).y;
}
function run() {
	const data:i32[]=[1];
	const alias=pick(data);
	alias[0]++;
	console.log(first(6),alias===data,fromLiteral(data)===data,stamp(data),data[0]);
	try { first(4); } catch(e) { console.log('caught'); }
	console.log(field(5));
}
run();
class Escape {
	constructor(public x:i32,public y:i32) {}
	value():i32 { return this.x+this.y; }
}
function make(x:i32):Escape { return new Escape(x,3); }
function makeLiteral(x:i32):{[name:string]:i32} {return {x,y:3};}
function escaping(){
	const prior=make(4), latest=make(4);
	latest.x++;
	const item=makeLiteral(1);
	const key:string='x';
	const dynamic:{[name:string]:i32}=item;
	dynamic[key]=55;
	dynamic['new']=11;
	console.log(prior!==latest,prior instanceof Escape,prior.value(),latest.value(),item.x);
	console.log(JSON.stringify(item),JSON.stringify(prior));
}
escaping();
`;

test('temporary fields keep sibling effects and escaping records use one ordinary constructor', () => {
	const code = instructions(freshFields);
	for (const name of ['pick', 'first', 'fromLiteral', 'stamp']) {
		for (const op of [OP.STRUCT_NEW, OP.FIELD_GET, OP.VALUE_OP, OP.INVOKE])
			assert.deepEqual(code(name, op), [], name);
	}
	// A getter is observable even on a fresh object.
	assert.ok(code('field', OP.CALL).length);
	for (const name of ['make', 'makeLiteral']) {
		assert.equal(code(name, OP.STRUCT_NEW).length, 1, name);
		assert.deepEqual(code(name, OP.INVOKE), [], name);
	}
	assert.deepEqual(code('makeLiteral', OP.VALUE_OP), []);
});

test('direct temporary fields preserve reference identity, exceptions, order and dictionary growth', t =>
	compareTyped(t, freshFields, ['2','7','4','6 true true 3 4','5','caught','getter','8',
		'true true 7 8 55','{"x":55,"y":3,"new":11} {"x":4,"y":3}'], () => {}));

const machineCalls = `
class Point { constructor(public x:i32,public y:i32){} }
class Label { constructor(public x:i32,public name:string){} }
class Base {
	constructor(public x:i32,public y:i32){}
	width():u8 { return 255; }
	plus(t:i32):i32 { return t+4; }
}
class Child extends Base {}
interface Pair { x:i32; y:i32 }
function readX(p:Pair):i32 { return p.x; }
function project(x:i32):i32 {
	const p:Pair={x,y:12};
	const alias=p;
	alias.x++;
	return readX(alias)+p.y;
}
function data(x:i32):i32 {
	const p=new Point(x,3);
	p.y+=p.x;
	return p.y;
}
function label(x:i32,name:string):Label { return new Label(x,name); }
function record(x:i32,name:string) { return {x,name}; }
function twice(x:i32):i32 { return x*2; }
function difference(p:Pair):i32 { return p.y-p.x; }
function pair(x:i32,y:i32):Pair { return {y,x}; }
function loop(x:i32):i32 {
	let sum:i32=0;
	for (let i=0;i<2;i++) {
		const a=pair(x,9);
		const b=a;
		x++;
		sum+=difference(b);
		sum+=twice(x);
		sum+=difference({x:x++,y:x+6});
	}
	return sum;
}
function derived(x:i32):i32 {
	const p=new Child(x,3);
	let n:i32=0;
	for (let i=0;i<2;i++) n+=p.width()+p.plus(i);
	return n+p.x+p.y;
}
const a=label(9,'nine'),b=record(3,'three');
console.log(project(2),data(5),loop(1),derived(8));
console.log(a.x,a.name,a instanceof Label,b.x,b.name);
`;

test('machine helpers and temporary records share scalar slots without erasing escaping class identity', () => {
	const code = instructions(machineCalls);
	for (const name of ['data', 'project', 'loop']) {
		for (const op of [OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET, OP.CALL])
			assert.deepEqual(code(name, op), [], name + ' opcode ' + op);
	}
	for (const name of ['label', 'record']) assert.equal(code(name, OP.STRUCT_NEW).length, 1, name);
	// An accessor can execute arbitrary effects. It cannot share the
	// direct-literal path, even when a sibling call passes a plain record.
	const accessor = instructions(machineCalls.replace('{x:x++,y:x+6}',
		'{x,get y(){console.log(x);return 9;},set y(value:i32){console.log(value);}}'));
	assert.ok(accessor('loop', OP.CALL).length);
	assert.deepEqual(accessor('difference', OP.FIELD_GET), []);
});

test('UVM40 field projection keeps real prototypes, source order and snapshots in both executors', t =>
	compareTyped(t, machineCalls, ['15 8 40 530', '9 nine true 3 three'], () => {}));

test('a call before the class declaration keeps its temporal dead zone check', () => {
	const code = instructions(`
	function run(x:i32):i32 { const p=new Early(x,3);return p.x; }
	console.log(run(4));
	class Early { constructor(public x:i32,public y:i32){} }
	`);
	assert.equal(code('run', OP.CELL_GET).length, 1);
	const startup = code('startup');
	assert.ok(startup.includes(OP.INVOKE) && startup.indexOf(OP.CELL_SET) > startup.indexOf(OP.INVOKE));
});

test('mixed record loans retain fresh field reads across callbacks and caller aliases', () => {
	const proved = instructions(machineFixture);
	assert.equal(proved('visit', OP.FIELD_GET).length, 2);
	assert.equal(proved('mutation', OP.FIELD_SET).length, 1);
	// A second invocation is outside the single-borrow proof, but the whole
	// program only uses the fields of the class.
	const twice = instructions(machineFixture.replace('callback(target);', 'callback(target); callback(target);'));
	assert.equal(twice('visit', OP.FIELD_GET).length, 2);
	assert.equal(twice('mutation', OP.FIELD_SET).length, 1);
	// A family cannot acquire a scalar slot contract from its TS declaration
	// alone. Here something else can see the objects.
	const generic = instructions(machineFixture.replace('callback(target);', 'callback(target); callback(target); Object.assign(target, {});'));
	assert.equal(generic('visit', OP.FIELD_GET).length, 0);
	assert.equal(generic('mutation', OP.FIELD_SET).length, 0);
});

const sink = `function act(n:i32):i32 { console.log(n); if(n<0) throw new Error("negative"); return n+1; }
function bridge(){ act(1); act(2); try { act(-1); } catch (e) { console.log('caught'); } }
function used(n:i32):i32 {return act(n);}
bridge(); console.log(used(7));`;

test('only isolated immediate call destinations use the discard flag', () => {
	const code = instructions(sink);
	assert.equal(code('bridge', OP.CALL).filter(c => c & CALL_DISCARD).length, 3);
	assert.ok(code('used', OP.CALL).every(c => !(c & CALL_DISCARD)));
	const text = instructions(sink.replace('act(n:i32):i32', 'act(n:i32):string')
		.replace('return n+1;', 'return String(n);').replace('used(n:i32):i32', 'used(n:i32):string'));
	assert.ok(text('bridge', OP.CALL).every(c => !(c & CALL_DISCARD)));
});

test('discarded calls still run effects and enter catch before unwinding', t =>
	compareTyped(t, { source: sink, expandCalls: false }, ['1', '2', '-1', 'caught', '7', '8'], ir => {
		const functions = nativeFunctions(ir), bridge = functions.get(1);
		assert.equal(bridge.match(/call i32 @uvm_aot_fn_3_body\(/g).length, 3);
		// The callee stores its result for the caller, which reads it only in used.
		const result = /load i64, ptr %produced_bits|@uvm_aot_finish_call_scalar\(/;
		assert.doesNotMatch(bridge, result);
		assert.match(functions.get(2), result);
	}, undefined, async ({ input, output, clang }) => {
		// A build that accepts a budget has a general call. Its end drops the result.
		const emitIr = `${output}.ll`;
		await buildAot({ input, output, clang, emitIr }, { quiet: true, build: false });
		assert.match(await readFile(emitIr, 'utf8'), /call i32 @uvm_aot_finish_call_discard\(/);
	}));

const nativeRecordCalls = `
class Offset {
	constructor(public x:i32, public y:i32) {}
	scaled(k:i32):i32 { return (this.x + this.y) * k; }
	get delta():i32 { return this.y - this.x; }
}
interface Pair { first:i32; second:i32; copy:i32 }
function pair(a:i32, b:i32):Pair { return { first:b, second:a, copy:a }; }
function weighted(p:Pair, k:i32):i32 { return p.first * k + p.second; }
function construct(x:i32):i32 {
	const p=pair(x++,x++);
	const other=pair(x,10);
	const alias=p;
	alias.second+=7;
	return weighted(p,p.first++)+weighted(other,2)+p.copy+x;
}
function methods(x:i32):i32 {
	const p=new Offset(x,9);
	const q=new Offset(1,2);
	return p.scaled(p.x++) + p.delta + q.scaled(3);
}
function trace(n:i32):i32 { console.log(n); return n; }
function repeated(x:i32):i32 {
	const p=pair(trace(x),trace(x+1));
	p.copy++;
	return p.first + p.second + p.copy;
}
console.log(construct(3), methods(4), repeated(6));
`;

test('direct record factory returns, arithmetic helpers and small class members share scalar slots', () => {
	const code = instructions(nativeRecordCalls);
	const { sourceMap } = compileSourceArtifact(nativeRecordCalls, { fileName: 'fixture.ts' });
	assert.ok(!sourceMap.functions.some(fn => fn.name.startsWith('Offset_')));
	for (const name of ['construct', 'methods', 'repeated']) {
		for (const op of [OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET])
			assert.deepEqual(code(name, op), [], name + ' opcode ' + op);
		assert.equal(code(name, OP.CALL).length, name === 'repeated' ? 2 : 0, name);
	}
});

test('projected arguments finish before reads, factory slots are independent and reordered once', t =>
	compareTyped(t, nativeRecordCalls, ['6', '7', '63 69 20'], () => {}));

test('effectful, overridable and narrowed record calls retain observable behavior', t =>
	compareTyped(t, `
	class A {
		constructor(public x:i32, public y:i32) {}
		weight(k:i32):i32 { console.log(this.x); return this.x * k; }
	}
	class B extends A { override weight(k:i32):i32 { return this.y * k; } }
	interface Pair { x:i32; y:i32 }
	function add(p:Pair,k:i32):u8 { return p.x * k + p.y; }
	function select(q:boolean):i32 {
		const a:A=q ? new A(6,3) : new B(6,3);
		const p:Pair={x:130,y:7};
		return a.weight(2)+add(p,2);
	}
	console.log(select(true),select(false));
	`, ['6', '23 17'], () => {}));

const joinedRecordCalls = `
interface Pair { x:i32; y:i32 }
function choose(p:Pair, plus:boolean):i32 {
	return plus ? p.x+p.y : p.x-p.y;
}
function weighted(p:Pair, k:i32):i32 {
	return p.x*k+p.y;
}
function many(x:i32, plus:boolean):i32 {
	const a:Pair={x,y:6};
	const b:Pair={x:5,y:x};
	return choose(a,plus)+choose(b,!plus)+weighted(a,2)+weighted(a,3)+weighted(b,4);
}
console.log(many(3,true),many(3,false));
`;

test('branch joins and repeated helpers share native scalar parameter slots', () => {
	const code = instructions(joinedRecordCalls);
	for (const name of ['many', 'choose', 'weighted']) {
		for (const op of [OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET, OP.VALUE_OP]) {
			assert.deepEqual(code(name, op), [], name + ' opcode ' + op);
		}
	}
	// Both body sizes use one direct callee with two i32 fields and
	// one regular parameter, preserving a single copy of the code.
	assert.deepEqual(code('many', OP.CALL).map(window => window >>> 16), [3, 3, 3, 3, 3]);
});

test('scalar signatures preserve branches across independent owners', t =>
	compareTyped(t, joinedRecordCalls, ['61 55'], () => {}));

test('pure selector arms consume separate scalar fields only on their original branch', () => {
	const code = instructions(joinedRecordCalls.replace('p.x+p.y : p.x-p.y', 'p.x : p.y'));
	assert.deepEqual(code('choose', OP.FIELD_GET), []);
	assert.deepEqual(code('choose', OP.UNBOX), [REP.I32, REP.I32]);
	assert.deepEqual(code('choose').filter(op => [OP.JUMP_FALSE, OP.UNBOX, OP.JUMP].includes(op)),
		[OP.JUMP_FALSE, OP.UNBOX, OP.JUMP, OP.UNBOX]);
	assert.deepEqual(code('many', OP.CALL).slice(0,2).map(window => window >>> 16), [3, 3]);
});
