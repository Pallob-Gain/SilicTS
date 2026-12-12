// SilicTS native class layout and selector regression checks. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { VALUE } from '../compiler/library.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

function inspect(source) {
	const { binary, sourceMap: { functions } } = compileSourceArtifact(source, {
		fileName: 'class-native.ts', packageVersion: 38,
	});
	const body = name => {
		const start = instructionOffset(binary, functions.find(f => f.name === name).id);
		return Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => {
			const offset = start + i * 8;
			return { op: binary[offset], b: binary.readUInt16LE(offset + 2), argc: binary.readUInt16LE(offset + 6) };
		});
	};
	const targets = name => body(name).filter(i => i.op === OP.CALL).map(i => functions[i.b].name.replace(/_\d+$/, ''));
	return { body, targets };
}

const mixed = `
class Sample {label='idle'; constructor(public x:number, public values:number[]){}}
class Meter {
	constructor(public label:string, public n:number, public payload:number[]){}
}
function update(input:number[]){
	const sample=new Sample(1,input);
	const old=sample.values;
	sample.values=[4];
	sample.label=sample.label+'!';
	sample.x+=3;
	console.log(sample.label,sample.x,old===input,sample.values[0]);
}
const root=new Sample(5,[7]);
root.label='new';
root.values[0]++;
root.x++;
console.log(root.x,root.values[0],root.label);
update([3]);

const original=[4];
const device=new Meter('A',2,original);
function bump(){const r=device; r.n++; r.label='B'; return r.n;}
function show(){return device.label;}
function get(){return device.payload;}
console.log(bump(),show(),get()===original);

class Packet {
	constructor(public id:number, public text:string){}
}
class Reply extends Packet {
	constructor(id:number, text:string, public extra:number[]){super(id,text);}
}
function create(items:number[]){return new Reply(7,'ok',items);}
const items=[1];
const reply=create(items);
items[0]=3;
console.log(reply instanceof Packet,reply instanceof Reply,reply.extra===items,JSON.stringify(reply));
`;

test('mixed classes retain managed identities and pass one module instance through private consumers', () => {
	const { body } = inspect(mixed);
	assert.equal(body('startup').filter(i => i.op === OP.STRUCT_NEW).length, 1);
	assert.ok(!body('update').some(i => [OP.CALL, OP.INVOKE, OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET].includes(i.op)));
	assert.ok(body('create').some(i => i.op === OP.STRUCT_NEW));
	assert.ok(body('bump').some(i => i.op === OP.FIELD_SET));
	assert.ok(body('bump').some(i => i.op === OP.VALUE_OP && i.b === VALUE.SET));
	for (const consumer of ['show', 'get']) {
		assert.ok(body(consumer).some(i => i.op === OP.VALUE_OP && i.b === VALUE.GET));
		assert.ok(!body(consumer).some(i => [OP.CALL, OP.INVOKE, OP.FIELD_GET, OP.CELL].includes(i.op)));
	}
});

test('mixed class construction retains ordinary storage outside inline layout bounds', () => {
	const { body } = inspect(`
		class Big {constructor(public one:number,public two:number,public three:number,public four:number,public five:number,public name:string){}}
		class Many {constructor(public one:number,public a:string,public b:string,public c:string){}}
		class TextOnly {constructor(public a:string,public b:string){}}
		function big(){return new Big(1,2,3,4,5,'big');}
		function many(){return new Many(1,'a','b','c');}
		function only(){return new TextOnly('a','b');}
		console.log(big().name,many().a,only().b);`);
	for (const name of ['big','many','only']) assert.ok(!body(name).some(i => i.op === OP.STRUCT_NEW));
});

const dispatch = `
interface Read {v:number; apply(n:number):number;}
class Base {v=1; apply(n:number){return n+this.v;}}
class Child extends Base {override apply(n:number){return n+this.v+3;}}
class Leaf extends Child {}
function run(input:Read,n:number){
	const item=input;
	let sum=0;
	for(let i=0;i<n;i++)sum+=item.apply(i);
	return sum;
}
function invoke(flag:boolean){
	const x=flag?new Base():new Leaf();
	flag=!flag;
	return run(x,2)+run(flag?new Leaf():new Base(),2);
}
console.log(invoke(true),invoke(false),run(new Base(),2));
class Step {run(n:number){return n+1;}}
class Twice extends Step {override run(n:number){return n*2;}}
class Also extends Twice {}
class Minus extends Step {override run(n:number){return n-3;}}
function apply(times:number){
	let op:Step=new Step();
	let n=0;
	for(let i=0;i<times;i++){
		if(i===2)op=new Also();
		if(i===4)op=new Minus();
		n=op.run(n);
	}
	return n;
}
console.log(apply(2),apply(3),apply(4),apply(5));
class Block {
	x=1;
	get count(){return this.x;}
	set count(n:number){this.x=n;}
}
class Other extends Block {
	override get count(){return this.x*2;}
	override set count(n:number){this.x=n*3;}
}
function twice(flag:boolean){
	let current=new Block();
	if(flag) current=new Other();
	current.count+=2;
	return current.count;
}
console.log(twice(false),twice(true));
`;

test('closed overrides use direct calls after dynamic arguments and local receiver stores', () => {
	const { body, targets } = inspect(dispatch);
	assert.deepEqual(targets('run'), ['Base_apply','Child_apply']);
	assert.deepEqual(body('invoke').filter(i => i.op === OP.CALL).map(i => i.argc), [3,3]);
	assert.deepEqual(targets('apply'), ['Step_run','Twice_run','Minus_run']);
	assert.deepEqual(targets('twice'), Array(3).fill(['Block_count','Other_count']).flat());
	for (const name of ['run','apply','twice']) assert.ok(!body(name).some(i => i.op === OP.INVOKE_METHOD));
});

test('unknown writes, destructuring, captures and exceptions cannot leave a stale selector', () => {
	const { body } = inspect(`
		class A {run(){return 1;}}
		class B extends A {override run(){return 2;}}
		function capture(){let op=new A(); const change=()=>{op=new B();}; change(); return op.run();}
		function attempt(){let op=new A();try{op=new B();}catch{}return op.run();}
		function escape(other:A){let op=new A();op=other;return op.run();}
		function replacement(op:A){op=new B();return op.run();}
		function assigned(flag:boolean){let op=new A();[op]=[new B()];if(flag)op=new A();return op.run();}
		console.log(capture(),attempt(),escape(new B()),escape(new A()),replacement(new A()),assigned(false));`);
	for (const name of ['capture','attempt','escape','replacement','assigned'])
		assert.ok(body(name).some(i => i.op === OP.INVOKE_METHOD), name);
});

test('mixed layout and closed selector execution agree across interpreter and native resets', { timeout: 300000 }, async t => {
	await compareTyped(t, mixed + dispatch, [
		'6 8 new',
		'idle! 4 true 4',
		'3 B true',
		'true true true {"id":7,"text":"ok","extra":[3]}',
		'6 18 3',
		'2 4 8 5',
		'3 24',
	], () => {});
});
