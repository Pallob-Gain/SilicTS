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

function check(t, source, expected, commands = []) {
	const { binary, sourceMap } = compileSourceArtifact(source, {
		fileName: 'owner.tsx', target: 'desktop', packageVersion: 38,
	});
	const code = new Map();
	for (const { id, name } of sourceMap.functions) {
		const start = instructionOffset(binary, id);
		code.set(name, Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => ({
			op: binary[start + 8 * i], kind: binary.readUInt16LE(start + 8 * i + 2),
		})));
	}
	const out = join(root, 'out');
	mkdirSync(out, { recursive: true });
	const dir = mkdtempSync(join(out, 'module-owner-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, 'owner.uvm');
	writeFileSync(file, binary);
	const result = spawnSync(runtime, [file], {
		input: [...commands, 'reset', ...commands, 'quit', ''].join('\n'),
		encoding: 'latin1', timeout: 10000, windowsHide: true,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const frames = decodeOutput(result.stdout);
	for (const frame of frames) assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
	assert.deepEqual(frames.flatMap(f => f.logs), [...expected, ...expected]);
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
		function* steps():Generator<number,void,undefined>{yield ++shared.count;yield ++shared.count;}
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

test('only the field with an unverified value uses checked access', t => {
	const has = check(t, `
		const meter={value:5,ticks:0,label:'rpm'};
		function add(n:number){meter.value+=n;meter.ticks++;return meter.value*meter.ticks;}
		console.log(add(5),add(4),meter.value,meter.ticks);
	`, ['10 28 14 2']);
	assert.equal(has(OP.CELL).length, 0);
	assert.equal(has(OP.FIELD_SET, 'add').length, 1);
	assert.equal(has(OP.VALUE_OP, 'add').filter(i => i.kind === VALUE.SET).length, 1);
});

test('module aliases keep a fresh mixed class owner and defer opaque constructor values', t => {
	const has = check(t, `
		class Reading {constructor(public x:number, public n:number, public title:string){}}
		function seed(){return 4;}
		const meter=new Reading(seed(),1,'rpm'), first=meter, alias=first;
		function tick(){const current=alias; ++current.n; return current.x+current.n;}
		console.log(tick(),tick(),alias.title,meter.n);
	`, ['6 7 rpm 3']);
	assert.equal(has(OP.CELL).length, 0);
	assert.equal(has(OP.STRUCT_NEW).length, 1);
	assert.equal(has(OP.FIELD_SET, 'tick').length, 1);
	assert.equal(has(OP.VALUE_OP, 'tick').filter(i => i.kind === VALUE.GET).length, 1);
});

test('module arrays keep mixed elements live across element replacement and callbacks', t => {
	const has = check(t, `
		class Sample {constructor(public n:number, public title:string, public bytes:number[]){}}
		const payload=[7];
		const samples=[new Sample(1,'init',payload),new Sample(3,'two',[8])];
		function tick(){const first=samples[0];first.n++;first.title='x';first.bytes[0]++;return first.n;}
		function change(){const alias=samples;alias[1]=new Sample(8,'end',[3]);alias[1].n++;}
		const inspect=()=>samples[0].title+'-'+samples[1].title;
		console.log(tick(),tick(),samples[0].bytes===payload,payload[0]);
		change();console.log(inspect(),samples[1].n);
	`, ['2 3 true 9','x-end 9']);
	assert.equal(has(OP.CELL).length, 0);
	assert.equal(has(OP.FIELD_SET, 'tick').length, 1);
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
