// SilicTS real-thread compiler contracts. Project license not yet selected.
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION, OP } from '../compiler/opcodes.mjs';
import { instructionOffset, packageSections } from './package-sections.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSource } from '../compiler/index.mjs';

const compile = (source, files) => compileSource(source, { fileName: 'out/thread-compiler/main.ts', files });
const imports = binary => [...binary.toString('utf8').matchAll(/silicts\.thread\.[a-zA-Z.]+/g)].map(match => match[0]);

test('unused thread classes do not initialize or link the threading SDK', () => {
	const binary = compile(`import {Thread,Shared,Mutex,Signal,Notify,SignalQueue} from '@silicts/thread';console.log('unused');`);
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.deepEqual(imports(binary), []);
});

test('thread yield remains separate and does not link spawn or synchronization', () => {
	const binary = compile(`import {Thread} from '@silicts/thread';import {scheduler} from '@silicts/system';Thread.yield();scheduler.yield();`);
	assert.equal(binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC); // Unused Thread statics (Priority) are pruned: no packed metadata.
	assert.deepEqual(imports(binary), ['silicts.thread.yield']);
	assert.ok(binary.includes(Buffer.from('uvm.scheduler.yield')));
});

test('shared property access, atomic update and async worker entry compile together', () => {
	const binary = compile(`import {Thread,Shared} from '@silicts/thread';const count=new Shared<int>(0);
		const worker=Thread.spawn(async()=>{await new Promise<void>(resolve=>setTimeout(resolve,1));count.value=2;return count.update(value=>value+1);},{core:1,priority:Thread.Priority.low});
		console.log(await worker.join(),count.read());`);
	assert.equal(binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
	assert.ok(imports(binary).includes('silicts.thread.spawn'));
	assert.ok(imports(binary).includes('silicts.thread.join'));
	assert.ok(imports(binary).includes('silicts.thread.shared.lock'));
	assert.ok(!imports(binary).some(name => name.startsWith('silicts.thread.queue.')));
});

test('thread entry rejects ordinary mutable captures including indirect helpers', () => {
	for (const body of [
		`let value=0;Thread.spawn(()=>{value++;});`,
		`const value={count:0};Thread.spawn(()=>{value.count++;});`,
		`let value=0;function increment(){value++;}Thread.spawn(increment);`,
		`let value=0;const increment=()=>{value++;};Thread.spawn(()=>increment());`,
	]) assert.throws(() => compile(`import {Thread} from '@silicts/thread';${body}`), /ordinary mutable variables and objects are not shared/);
});

test('a variable of a module has the same rule by its name and as a member of the module', () => {
	const files = { 'lib.ts': `import {Shared} from '@silicts/thread';
		let count=0;export const add=(n:i32):i32=>{count+=n;return count;};export const twice=(n:i32):i32=>n*2;export const list=[add];
		export let step=(n:i32):i32=>n+1;export const swap=():void=>{step=(n:i32):i32=>n+2;};
		export let value:i32=3;export const up=():void=>{value++;};export const limit=4;export const state={v:1};export const total=new Shared<i32>(0);` };
	const spawn = body => compileSource(`import {Thread} from '@silicts/thread';import * as lib from './lib';import {add,step,value,state} from './lib';
		lib.up();lib.swap();lib.list[0](1);console.log(await Thread.spawn(()=>${body}).join());`, { fileName: 'main.ts', files });
	for (const body of ['add(1)', 'lib.add(1)', 'step(1)', 'lib.step(1)', 'value', 'lib.value', 'state.v', 'lib.state.v'])
		assert.throws(() => spawn(body), /ordinary mutable variables and objects are not shared/, body);
	for (const body of ['lib.twice(2)', 'lib.limit', 'lib.total.read()']) assert.doesNotThrow(() => spawn(body), body);
});

test('thread helpers can use ordinary locals and immutable scalar snapshots', () => {
	assert.doesNotThrow(() => compile(`import {Thread} from '@silicts/thread';const limit=3;
		function compute(){let sum=0;for(let i=0;i<limit;i++)sum+=i;return sum;}
		console.log(await Thread.spawn(()=>compute()).join());`));
});

test('a worker reaches the same variables through a module as through imported names', () => {
	const lib = `import { Shared } from '@silicts/thread';
		export let count = 0; export const LIMIT = 7, list: i32[] = [1, 2]; const table = new Map<string, i32>([['a', 1]]);
		export const bump = (): i32 => ++count; export function bumped(): i32 { return ++count; }
		export const twice = (f: () => i32): i32 => f() + f(); export const look = (): i32 => table.get('a') ?? 0;
		export class Counter { static n: i32 = 0; static next(): i32 { return ++Counter.n; } }
		export const total = new Shared<i32>(4); export const add = (n: i32, by: i32 = LIMIT): void => { total.value += n * by; };
		export const size = (n: i32): i32 => n * 2 + LIMIT;`;
	const files = { 'lib.ts': lib, 'all.ts': `export * from './lib';`, 'some.ts': `export { bump as up, count as n, size, add } from './lib';` };
	const spawn = (from, body) => compile(`import { Thread } from '@silicts/thread'; import * as lib from './${from}';
		function go(): i32 { return lib.size(1); } ${body}`, files);
	const variables = /ordinary mutable variables and objects are not shared/, classes = /cannot capture an ordinary class constructor/;
	for (const [from, body, error] of [
		['lib', 'Thread.spawn(() => { lib.bump(); return lib.bump(); });', variables],
		['lib', 'function next(): i32 { return lib.bump() + 1; } Thread.spawn(() => next());', variables],
		['lib', 'const next = (): i32 => lib.bump() + 1; Thread.spawn(() => next());', variables],
		['lib', 'Thread.spawn(() => { const f = lib.bump; return f(); });', variables],
		['lib', 'Thread.spawn(() => lib.twice(lib.bump));', variables],
		['lib', 'Thread.spawn(() => lib.bumped());', variables],
		['lib', 'Thread.spawn(lib.bump);', variables],
		['lib', 'Thread.spawn(() => lib.look());', variables],
		['lib', 'Thread.spawn(() => lib.count + 1);', variables],
		['lib', 'Thread.spawn(() => lib.list[0]);', variables],
		['lib', 'Thread.spawn(() => lib.Counter.next());', classes],
		['all', 'Thread.spawn(() => lib.bump());', variables],
		['all', 'Thread.spawn(() => lib.count + 1);', variables],
		['all', 'Thread.spawn(() => lib.Counter.next());', classes],
		['some', 'Thread.spawn(() => lib.up());', variables],
		['some', 'Thread.spawn(() => lib.n + 1);', variables],
	]) assert.throws(() => spawn(from, body), error, `${from}: ${body}`);
	for (const [from, body] of [
		['lib', 'Thread.spawn(() => go() + lib.LIMIT);'],
		['lib', 'Thread.spawn(() => { lib.add(2); lib.total.value++; return lib.twice(() => lib.size(2)); });'],
		['all', 'Thread.spawn(() => { lib.add(2, 3); return lib.size(2); });'],
		['some', 'Thread.spawn(() => { lib.add(2); return lib.size(2); });'],
	]) assert.doesNotThrow(() => spawn(from, body), `${from}: ${body}`);
});

test('the default value of a parameter belongs to the worker', () => {
	const spawn = body => compile(`import { Thread } from '@silicts/thread'; ${body}`);
	for (const body of [
		'let scale = 2; function times(n: i32 = scale): i32 { return n * 3; } Thread.spawn(() => times()); scale = 5;',
		'let scale = 2; const times = (n: i32 = scale): i32 => n * 3; Thread.spawn(() => times()); scale = 5;',
		'let count = 0; const next = (): i32 => ++count; const times = (n: i32 = next()): i32 => n * 3; Thread.spawn(() => times());',
	]) assert.throws(() => spawn(body), /ordinary mutable variables and objects are not shared/, body);
	assert.doesNotThrow(() => spawn('const scale = 2; const times = (n: i32 = scale, m = n + scale): i32 => n * m; Thread.spawn(() => times());'));
});

test('a worker can call a function with overloads', () => {
	const spawn = body => compile(`import { Thread } from '@silicts/thread'; let count: i32 = 0;
		function size(value: i32): i32; function size(value: string): i32;
		function size(value: i32 | string): i32 { ${body} } Thread.spawn(() => size(1) + size('abc'));`);
	assert.doesNotThrow(() => spawn(`return typeof value === 'string' ? value.length : value;`));
	assert.throws(() => spawn(`count++; return typeof value === 'string' ? value.length : value;`), /ordinary mutable variables and objects are not shared/);
});

test('static namespace calls validate their helpers without capturing the namespace object', () => {
	const binary=compile(`import {Thread} from '@silicts/thread';import {scheduler,timer} from '@silicts/system';
		console.log(await Thread.spawn(()=>{scheduler.yield();return timer.getMicroseconds();}).join());`);
	assert.ok(binary.includes(Buffer.from('uvm.scheduler.yield')));
	// A clock read is a direct i64 instruction in UVM40. Count only
	// instruction slots so a coincidental constant byte cannot satisfy it.
	assert.ok(!binary.includes(Buffer.from('uvm.clock.microseconds')));
	const count = binary.readUInt16LE(packageSections(binary).functions);
	let clocks = 0;
	for (let index = 0; index < count; index++) {
		const offset = instructionOffset(binary, index);
		for (let pc = 0; pc < binary.readUInt32LE(offset - 4); pc++) {
			if (binary[offset + pc * 8] === OP.MONOTONIC_US) clocks++;
		}
	}
	assert.equal(clocks, 1);
	assert.throws(()=>compile(`import {Thread} from '@silicts/thread';let count=0;
		function increment(){count++;}const helpers={increment};
		Thread.spawn(()=>helpers.increment());`),/ordinary mutable variables and objects are not shared/);
	assert.throws(()=>compile(`import {Thread} from '@silicts/thread';function read():int{return 1;}
		const helpers={read};const escaped=helpers;
		Thread.spawn(()=>escaped.read());`),/ordinary mutable variables and objects are not shared/);
});

test('mutex callback is synchronous and queue capacity is explicit', () => {
	assert.doesNotThrow(() => compile(`import {Mutex,Shared} from '@silicts/thread';const m=new Mutex();const x=new Shared<int>(0);m.withLock(()=>{x.value++;});`));
	assert.throws(() => compile(`import {Mutex} from '@silicts/thread';new Mutex().withLock(async()=>{});`), /Promise/);
	assert.throws(() => compile(`import {SignalQueue} from '@silicts/thread';SignalQueue.create<int>();`), /Expected 1 arguments/);
	assert.throws(() => compile(`import {Thread} from '@silicts/thread';Thread.spawn(()=>0,{stackSize:4096});`), /stackSize/);
	assert.throws(() => compile(`import {Thread} from '@silicts/thread';Thread.spawn(()=>new Map<string,int>());`), /assignable/);
});

test('shared payload types accept plain data, interfaces and tuples but reject functions, Map and class instances', () => {
	assert.doesNotThrow(() => compile(`import {Thread,Shared,Signal,SignalQueue,Mutex} from '@silicts/thread';
		interface Track{title:string;tags:string[];added?:Date}
		const list=new Shared<Track[]>([]);const latest=new Signal<{n:int;track:Track}>();const pairs=SignalQueue.create<[int,string]>({capacity:1});
		function send(){list.value=[{title:'a',tags:[]}];latest.signal({n:1,track:list.value[0]});const pair:[int,string]=[1,'x'];pairs.push(pair);}
		function result(){return {count:list.value.length,when:new Date(0)};}
		send();Thread.spawn(result);new Mutex().withLock(()=>({any:'local value'}));`));
	for (const body of [
		`new Shared<()=>void>(()=>{});`,
		`new Shared<Map<string,int>>(new Map());`,
		`class Box{n=1;get(){return this.n;}}new Shared<Box>(new Box());`,
		`new Signal<{f:()=>void}>().signal({f:()=>{}});`,
		`SignalQueue.create<Set<int>>({capacity:1}).push(new Set());`,
	]) assert.throws(() => compile(`import {Shared,Signal,SignalQueue} from '@silicts/thread';${body}`), /assignable/);
});

test('inferred worker widths do not override explicit contracts or queue element types', () => {
	const sdk = "import { Thread, SignalQueue } from '@silicts/thread';";
	// The result and a field of a new record convert to their explicit type. An existing function keeps its result.
	assert.doesNotThrow(() => compile(sdk + 'Thread.spawn<Promise<f64>>(async()=>i32(6));'));
	assert.throws(() => compile(sdk + 'const six=async()=>i32(6);Thread.spawn<Promise<f64>>(six);'), /disjoint|Numeric storage types differ/);
	assert.doesNotThrow(() => compile(sdk + 'Thread.spawn<{seconds:u16}>(()=>{let seconds=0;return {seconds};});'));
	assert.throws(() => compile(sdk + 'const count=()=>{let seconds=0;return {seconds};};Thread.spawn<{seconds:u16}>(count);'), /i32 cannot become u16/);
	assert.throws(() => compile(sdk + 'Thread.spawn(()=>0,{priority:Thread.Priority.low+3});'), /not assignable/);
	assert.throws(() => compile(sdk + 'const q=SignalQueue.create<int[]>({capacity:1});const wrong:u32[]=[u32(2)];await q.send(wrong);'), /u32 cannot become i32|cannot change its numeric element type/);
	assert.throws(() => compile(sdk + 'const w=Thread.spawn(()=>{let n=1;return {n};});const copy=await w.join();copy.n=2;'), /read-only/);
	assert.throws(() => compile('class Thread{static spawn(f:()=>Promise<f64>){return f();}}const six=async()=>i32(6);Thread.spawn(six);'), /disjoint|Numeric storage types differ/);
});

test('shared tuple parameters preserve native widths through aliases and spread', () => {
	const setup = `import {SignalQueue} from '@silicts/thread';
		type Pair = [i32, string];
		const pairs = SignalQueue.create<Pair>({capacity:2});
		const rows = SignalQueue.create<Pair[]>({capacity:1});`;
	assert.doesNotThrow(() => compile(setup + `
		const pair: Pair = [7, 'start'];
		const args: [Pair] = [pair];
		pairs.push(pair);
		pairs.push(...args);
		rows.push([pair]); console.log(rows.pop(0)[0][0]);`));
	assert.throws(() => compile(setup + `rows.pop(0)[0][0] = 3;`), /read-only/);
	assert.throws(() => compile(setup + `
		const bad: [u32,string][] = [[u32(2),'x']];
		rows.push(bad);`), /u32 cannot become i32|Numeric storage types differ/);
	for (const width of ['i16', 'u32', 'f32']) {
		assert.throws(() => compile(setup + `
			const pair:[${width}, string]=[7,'wrong'];
			const alias=pair;
			pairs.push(alias);`), /assignable|incompatible|representation|native/i);
	}
});

test('received thread data is deeply read-only at compile time and can be sent again', () => {
	const header = `import {Thread,Shared,Signal,SignalQueue} from '@silicts/thread';
		interface Track{title:string;tags:string[];added?:Date}
		const list=new Shared<Track[]>([]);const latest=new Signal<Track>();const queue=SignalQueue.create<Track[]>({capacity:1});`;
	assert.doesNotThrow(() => compile(`${header}
		queue.push(list.value);latest.signal(list.value[0]);list.update(tracks=>[...tracks,{title:'x',tags:[]}]);
		function copyTrack(title:string,tags:string[],added:Date|undefined):Track{
			return added===undefined?{title,tags}:{title,tags,added};
		}
		const copy=[...list.read()],received=latest.wait();
		copy.push(copyTrack(received.title,['y'],received.added));list.value=copy;
		const local=list.value.map(track=>copyTrack(track.title+'!',[...track.tags],track.added));
		local[0].title='z';local[0].tags.push('x');list.write(local);
		const result=await Thread.spawn(()=>({count:1,names:['a']})).join();console.log(result.names.length,result.count);`));
	for (const body of [
		`list.value[0].title='x';`,
		`list.read().push({title:'x',tags:[]});`,
		`latest.wait().tags.push('x');`,
		`queue.pop()[0].tags[0]='x';`,
		`list.update(tracks=>{tracks.length=0;return tracks;});`,
		`(await Thread.spawn(()=>({names:['a']})).join()).names.pop();`,
	]) assert.throws(() => compile(`${header}${body}`), /read-only|readonly/);
});
