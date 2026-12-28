// SilicTS persistent typed receiver ownership and lifetime. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { VALUE } from '../compiler/library.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';
import { root, runtime } from './thread-fixtures.mjs';

// The code checks keep the calls of small functions. The program runs with and without these calls.
function check(t, source, expected, commands = [], files = {}) {
	const options = { fileName: 'owner.tsx', target: 'desktop', packageVersion: 40, files };
	const { binary, sourceMap } = compileSourceArtifact(source, { ...options, expandCalls: false });
	const code = new Map();
	for (const { id, name } of sourceMap.functions) {
		const start = instructionOffset(binary, id);
		code.set(name, Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => ({
			op: binary[start + 8 * i], kind: binary.readUInt16LE(start + 8 * i + 2),
			field: binary.readUInt16LE(start + 8 * i + 6),
		})));
	}
	const out = join(root, 'out');
	mkdirSync(out, { recursive: true });
	const dir = mkdtempSync(join(out, 'module-owner-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, 'owner.uvm');
	for (const variant of [binary, compileSourceArtifact(source, options).binary]) {
		writeFileSync(file, variant);
		const result = spawnSync(runtime, [file], {
			input: [...commands, 'reset', ...commands, 'quit', ''].join('\n'),
			encoding: 'latin1', timeout: 10000, windowsHide: true,
		});
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		const frames = decodeOutput(result.stdout);
		for (const frame of frames) assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
		assert.deepEqual(frames.flatMap(f => f.logs), [...expected, ...expected]);
	}
	return (op, name) => (name ? code.get(name) : [...code.values()].flat()).filter(i => i.op === op);
}

test('private callbacks retain one mixed receiver across suspension, generator yields and reset', t => {
	const has = check(t, `
		const samples=[7], owner={count:1,label:'init',samples}, shared=owner;
		function make(){
			const first=shared, last=first;
			return () => {last.label='ready'; last.count++; return ++last.samples[0];};
		}
		async function tick(){shared.count++;await Promise.resolve(0);return ++shared.count;}
		function* steps():Generator<i32,void,undefined>{yield ++shared.count;yield ++shared.count;}
		const a=make(), b=make();
		console.log(a(),b(),shared.label,shared.samples===samples);
		console.log(await tick(),shared.count);
		for(const n of steps()) console.log(n);
		console.log(shared.count);
	`, ['8 9 ready true','5 5','6','7','7']);
	assert.equal(has(OP.STRUCT_NEW).length, 1);
	assert.equal(has(OP.CELL).length, 0);
	assert.equal(has(OP.CLOSURE, 'make').length, 1);
	assert.equal(has(OP.ASYNC_CALL).length, 1);
	assert.equal(has(OP.GENERATOR_CALL).length, 1);
	assert.equal(has(OP.FIELD_SET, 'steps').length, 2);
});

test('array properties retain inferred i32 elements through shorthand and renamed references', t => {
	check(t, `
		const samples=[16777216], owner={samples,values:samples}, alias=owner;
		function bump(){return ++alias.samples[0];}
		console.log(bump(),++alias.values[0],samples[0],owner.samples===alias.values);
	`, ['16777217 16777218 16777218 true']);
});

test('the store conversion preserves the original i32 slot across f64 updates', t => {
	const has = check(t, `
		const meter={value:5,ticks:0,label:'rpm'};
		function add(n:f64){meter.value+=n;meter.ticks++;return meter.value*meter.ticks;}
		console.log(add(5.5),add(4),meter.value,meter.ticks);
	`, ['10 28 14 2']);
	assert.equal(has(OP.CELL).length, 0);
	assert.deepEqual(has(OP.FIELD_SET, 'add').map(i => i.field), [6, 6]);
	assert.equal(has(OP.VALUE_OP, 'add').filter(i => i.kind === VALUE.SET).length, 0);
});

test('module aliases keep a fresh mixed class owner with converted constructor values', t => {
	const has = check(t, `
		class Reading {constructor(public x:f64, public n:f64, public title:string){}}
		function seed(){return 4;}
		const meter=new Reading(seed(),1,'rpm'), first=meter, alias=first;
		function tick(){const current=alias; ++current.n; return current.x+current.n;}
		console.log(tick(),tick(),alias.title,meter.n);
	`, ['6 7 rpm 3']);
	assert.equal(has(OP.CELL).length, 0);
	assert.equal(has(OP.STRUCT_NEW).length, 1);
	assert.deepEqual(has(OP.FIELD_SET, 'tick').map(i => i.field), [10]);
	assert.deepEqual(has(OP.FIELD_GET, 'tick').map(i => i.field), [10, 10, 10]);
	assert.equal(has(OP.VALUE_OP, 'tick').filter(i => i.kind === VALUE.GET).length, 0);
});

test('module arrays keep mixed elements live across element replacement and callbacks', t => {
	const has = check(t, `
		class Sample {constructor(public n:f64, public title:string, public bytes:f64[]){}}
		const payload:f64[]=[7];
		const samples=[new Sample(1,'init',payload),new Sample(3,'two',[8])];
		function tick(){const first=samples[0];first.n++;first.title='x';first.bytes[0]++;return first.n;}
		function change(){const alias=samples;alias[1]=new Sample(8,'end',[3]);alias[1].n++;}
		const inspect=()=>samples[0].title+'-'+samples[1].title;
		console.log(tick(),tick(),samples[0].bytes===payload,payload[0]);
		change();console.log(inspect(),samples[1].n);
	`, ['2 3 true 9','x-end 9']);
	assert.equal(has(OP.CELL).length, 0);
	assert.deepEqual(has(OP.FIELD_SET, 'tick').map(i => i.field), [10, 13]);
	assert.equal(has(OP.SEQ_SET, 'change').length, 1);
	assert.equal(has(OP.STRUCT_NEW).length, 3);
});

test('a closure created before initialization still receives the original cell', t => {
	const has = check(t, `
		function create(){return ()=>++counter.x;}
		const f=create();
		const counter={x:1};
		console.log(f(),f(),counter.x);
	`, ['2 3 3']);
	assert.ok(has(OP.CELL_GET).length);
	const alias = check(t, `
		const origin={x:4,title:'new'};
		function make(){return ()=>++later.x;}
		const f=make();
		const later=origin;
		console.log(f(),f(),later.x);
	`, ['5 6 6']);
	assert.ok(alias(OP.CELL_GET).length);
});

test('a mounted button callback owns the receiver after startup returns', t => {
	const has = check(t, `
		import { createDisplay } from '@silicts/display';
		import { render, Button, View } from '@silicts/ui';
		const display=createDisplay({driver:'virtual',width:320,height:240});
		const totals={count:1,label:'click'};
		function App(){
			return <View><Button onClick={()=>{totals.count++; console.log(totals.label,totals.count);}}>Add</Button></View>;
		}
		render(App,{display});
	`, ['click 2','click 3'], ['click 1','click 1']);
	assert.equal(has(OP.CELL).length, 0);
	assert.equal(has(OP.CLOSURE).length, 1);
	assert.equal(has(OP.FIELD_SET).length, 1);
});

test('a private factory keeps effects and passes immutable views through repeated direct calls', t => {
	const has = check(t, `
		import { advance as run } from './engine';
		console.log(await run(2), await run(1));
	`, ['built','2','3','4 6'], [], {
		'engine.ts': `
			function table() {const result=new Uint8Array(4);return result;}
			function create() {
				const input=table(), output=new Uint8Array(input.buffer);
				console.log('built');
				return {input, output, count:0};
			}
			const state=create();
			function write(n:f64) {state.output[0]=state.input[0]+n;}
			function pair(){write(1);write(1);}
			export async function advance(n:f64) {
				for(let i=0;i<n;i++){ pair();state.count++;await Promise.resolve(0); }
				console.log(state.count);
				return state.output[0];
			}
		`,
	});
	assert.equal(has(OP.STRUCT_NEW, 'create').length, 1);
	for (const name of ['write','pair']) {
		assert.equal(has(OP.CELL_GET, name).length, 0);
		assert.equal(has(OP.FIELD_GET, name).length, 0);
		assert.equal(has(OP.VALUE_OP, name).filter(i => i.kind === VALUE.GET).length, 0);
	}
	assert.equal(has(OP.CALL, 'pair').length, 2);
	assert.equal(has(OP.VALUE_OP, 'advance').filter(i => i.kind === VALUE.GET).length, 0);
	assert.equal(has(OP.FIELD_GET, 'advance').filter(i => i.field === 13).length, 2);
	assert.equal(has(OP.FIELD_SET, 'advance').length, 1);
});

test('fixed-width owner arithmetic preserves wrapping and current values through const aliases', t => {
	const has = check(t, `
		interface State { frame:u8; previous:u8; index:u8 }
		function build():State{return {frame:254, previous:0, index:4};}
		const data=build();
		function advance(){
			const next=data.frame+1;
			data.previous=data.frame;
			data.frame=next;
			data.index=(data.index+1)%5;
			console.log(data.previous,data.frame,data.index);
		}
		advance();advance();
	`, ['254 255 0','255 0 1']);
	assert.equal(has(OP.FIELD_SET, 'advance').length, 3);
	assert.equal(has(OP.VALUE_OP, 'advance').filter(i => i.kind === VALUE.GET || i.kind === VALUE.SET).length, 0);
});

test('a checked packed index preserves sibling widths through field copies and const aliases', t => {
	const source = `
		interface State {first:u8; second:u8; third:u8; stable:u8; previous:u8}
		function build():State{return {first:1,second:2,third:3,stable:254,previous:0};}
		const s=build();
		function copy(){
			const next=s.second;
			s.third=next;
			s.second=s.first;
			s.previous=s.stable;
			s.stable=s.stable+1;
			console.log(s.first,s.second,s.third,s.previous,s.stable);
		}
		function change(i:f64){
			const source=new PackedArray<u8>(1);
			source[0]=8;
			s.first=source[i];
		}
		copy();change(0);copy();copy();
	`;
	const has = check(t, source, ['1 1 2 254 255','8 8 1 255 0','8 8 8 0 1']);
	assert.deepEqual(has(OP.FIELD_SET, 'change').map(i => i.field), [1]);
	assert.deepEqual(has(OP.FIELD_SET, 'copy').map(i => i.field), [1, 1, 1, 1]);
	assert.equal(has(OP.VALUE_OP, 'copy').filter(i => i.kind === VALUE.SET).length, 0);
	// .at() may return undefined. A nullable producer must never reach the unchecked store.
	assert.throws(() => compileSourceArtifact(source.replace('source[i]', 'source.at(i)')),
		/u8 \| undefined.*not assignable to type 'u8'/);
});

test('a view replaced between calls is read from its live owner', t => {
	const has = check(t, `
		function build(){return {view:new Uint8Array([3]),count:0};}
		const holder=build();
		function read(){return holder.view[0];}
		function run(){
			const first=read();holder.view=new Uint8Array([9]);return first+read();
		}
		console.log(run(),run());
	`, ['12 18']);
	assert.deepEqual(has(OP.FIELD_GET, 'read').map(i => i.field), [13]);
	assert.equal(has(OP.VALUE_OP, 'read').filter(i => i.kind === VALUE.GET).length, 0);
});

test('factory fallback preserves alternate object descriptors and early closure cells', t => {
	const has = check(t, `
		function build(active:boolean){
			if (active) return {get n(){console.log('getter');return 9;}};
			return {n:1};
		}
		const source=build(true);
		function read(){return source.n;}
		function prepare(){return ()=>++later.count;}
		const first=prepare();
		function make(){return {count:5};}
		const later=make();
		console.log(read(),first(),first());
	`, ['getter','9 6 7']);
	assert.equal(has(OP.FIELD_GET,'read').length, 0);
	assert.ok(has(OP.CELL_GET).length);
});

test('projecting views never overflows the direct call argument window', t => {
	const args=Array.from({length:30}, (_,i)=>'x'+i+':int').join(',');
	const inputs=Array.from({length:30},(_,i)=>i).join(',');
	const has=check(t,`
		function build(){return {a:new Uint8Array([2]),b:new Uint8Array([3]),count:0};}
		const holder=build();
		function sum(${args}){return holder.a[0]+holder.b[0]+x29;}
		function call(){return sum(${inputs})+sum(${inputs});}
		console.log(call());
	`, ['68']);
	assert.deepEqual(has(OP.FIELD_GET, 'sum').map(i => i.field), [13, 13]);
	assert.ok(!has(OP.FIELD_GET, 'call').length);
	assert.equal(has(OP.VALUE_OP, 'call').filter(i => i.kind === VALUE.GET).length, 0);
});

test('private constant views pass a live backing through nested direct calls and reset', t => {
	const has = check(t, `
		const samples = new PackedArray<f32>(4);
		const bytes = new Uint8Array([2, 3]);
		function total() {
			let sum = f32(0);
			for (let i=0; i<samples.length; i++) sum = sum + samples[i];
			return sum;
		}
		function run() {
			samples[1] = f32(bytes[0]);
			return total();
		}
		console.log(run());
		const other = new Uint8Array(bytes.buffer);
		other[0] = 11;
		samples[2] = f32(5);
		console.log(run());
	`, ['2', '16']);
	assert.equal(has(OP.CELL_GET).length, 0);
	assert.equal(has(OP.CELL).length, 0);
	assert.ok(has(OP.CALL, 'run').length);
});

test('replaceable and late views keep shared capture cells', t => {
	const has = check(t, `
		let live = new Uint8Array([2]);
		const large = new Uint8Array(257);
		function initial() { return () => late[0]; }
		const get = initial();
		const late = new Uint8Array([7]);
		function read() { return live[0] + large[0] + late[0]; }
		console.log(get(), read());
		live = new Uint8Array([8]);
		large[0] = 1;
		console.log(read());
	`, ['7 9', '16']);
	// The constant large view passes as a value, although its elements change.
	assert.equal(has(OP.CELL_GET,'read').length, 2);
});
