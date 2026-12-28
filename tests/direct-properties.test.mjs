// SilicTS direct property access without accessor probes. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { VALUE } from '../compiler/library.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';
import { root } from './thread-fixtures.mjs';

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

// A program that keeps its calls has each access in the function that wrote it.
function compile(source, expandCalls = false) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'properties.ts', expandCalls });
	const names = sourceMap.functions.map(fn => fn.name);
	const code = name => {
		const first = instructionOffset(binary, sourceMap.functions.find(fn => fn.name === name).id);
		return Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => {
			const at = first + 8 * pc;
			return { op: binary[at], a: binary[at + 1], b: binary.readUInt16LE(at + 2), c: binary.readUInt32LE(at + 4) };
		});
	};
	const id = name => sourceMap.functions.find(fn => fn.name === name)?.id;
	const count = (name, op, b) => code(name).filter(i => i.op === op && i.b === b).length;
	return { binary, names, count,
		// Direct reads and writes, then the ones that still probe for an accessor.
		access: name => [count(name, OP.VALUE_OP, VALUE.GET), count(name, OP.VALUE_OP, VALUE.SET),
			count(name, OP.CALL, id('__get_property') ?? -1), count(name, OP.CALL, id('__set_property') ?? -1)] };
}

function run(executable, args) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, encoding: 'latin1', input: 'quit\n', timeout: 20000 });
	assert.equal(result.error, undefined, result.error?.message);
	return { status: result.status, stderr: result.stderr, replies: decodeOutput(result.stdout) };
}

let built = false;
async function parity(t, name, { binary }, expected, budgets = []) {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'direct-properties-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const input = join(directory, `${name}.uvm`), emitIr = join(directory, `${name}.ll`);
	writeFileSync(input, binary);
	const output = join(directory, name + (process.platform === 'win32' ? '.exe' : '.native'));
	const app = await buildAot({ input, output, emitIr, clang, opt: '2' }, { build: !built, quiet: true });
	built = true;
	const compare = (args = []) => {
		const interpreted = run(app.runtime, [input, ...args]), native = run(app.output, args);
		assert.deepEqual(native, interpreted, `${name} ${args.join(' ')}`);
		return native.replies[0];
	};
	const snapshot = compare();
	assert.equal(snapshot.faulted, false, JSON.stringify(snapshot.failure));
	assert.deepEqual(snapshot.logs, expected);
	for (const budget of budgets) compare(['--budget', String(budget)]);
	return { ir: readFileSync(emitIr, 'utf8'), snapshot };
}
const options = { skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 300000 };

test('a program without accessors reads and writes every kind of value directly', options, async t => {
	const source = `
		interface Leaf { type:string; size:int; ready:boolean; }
		interface Node { type:string; size:int; ratio?:f64; ready:boolean; child?:Leaf; label?:string; }
		interface Task { name:string; work:(n:int)=>int; }
		const nodes:Node[]=[];
		for (const text of ['{"type":"text","size":3,"ready":true,"child":{"type":"leaf","size":1,"ready":false}}',
			'{"size":4,"type":"image","ready":false,"ratio":0.5}']) nodes.push(JSON.parse<Node>(text));
		function describe(node:Node):string {
			return node.type+':'+node.size+':'+node.ready+':'+(node.ratio??-1)+':'+(node.child===undefined?'none':node.child.type);
		}
		function change(node:Node, type:string, child:Leaf):string {
			const old=node.type;
			node.type=type; node.size=node.size*2; node.label=type+type; node.child=child; node.ready=!node.ready;
			return old;
		}
		function dynamic(table:{[name:string]:string}, key:string):string {
			table[key]=key+'!'; table['fixed']='set';
			return table[key]+(Object.hasOwn(table,'none')?' some':' none')+Object.keys(table).length;
		}
		function invoke(task:Task, n:int):int { return task.work(n)+task.name.length; }
		for (const node of nodes) console.log(describe(node));
		console.log(change(nodes[0],'a much longer replacement type',nodes[1]),change(nodes[1],'x',{type:'new',size:9,ready:true}));
		for (const node of nodes) console.log(describe(node),node.label??'');
		console.log(dynamic({fixed:'old',extra:'e'},'key'),dynamic({fixed:'old'},'fixed'));
		const tasks:Task[]=[{name:'double',work:n=>n*2},{name:'next',work:n=>n+1}];
		for (const task of tasks) console.log(invoke(task,20));
	`, app = compile(source), expected = [
		'text:3:true:-1:leaf', 'image:4:false:0.5:none', 'text image',
		'a much longer replacement type:6:false:-1:x a much longer replacement typea much longer replacement type',
		'x:8:true:0.5:new xx', 'key! none3 set none1', '46', '25',
	];
	assert.ok(!app.names.includes('__get_property') && !app.names.includes('__set_property'));
	assert.ok(app.access('describe')[0] >= 6);
	assert.equal(app.access('change')[1], 5);
	assert.equal(app.access('dynamic')[1], 2);
	const { ir } = await parity(t, 'plain', app, expected, [40, 97, 180, 251, 333]);
	assert.match(ir, /call i32 @uvm_aot_property_get\(ptr %ctx/);
	assert.match(ir, /call i32 @uvm_aot_property_get_scalar\(ptr %ctx/);
	assert.match(ir, /call i32 @uvm_aot_property_set\(ptr %ctx/);
	assert.doesNotMatch(ir, /uvm_aot_try_property|call i32 @uvm_aot_value_op\(ptr %ctx, i32 \d+, i32 (?:1|2|18|19),/);
	await parity(t, 'expanded', compile(source, true), expected);
});

test('dropping the access helpers keeps the constant of a string switch table', options, async t => {
	const names = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'];
	const app = compile(`
		function twice(value: int): int { return value * 2; }
		function total(count: int): int { let sum: int = 0; for (let i = 0; i < count; i++) sum += twice(i); return sum; }
		console.log(total(5));
		interface Holder { word: string; seen: int; }
		const holder = JSON.parse<Holder>('{"word":"gamma","seen":1}');
		function pick(word: string): int {
			switch (word) {
				${names.map((name, i) => `case '${name}': return ${i + 1};`).join('\n\t\t\t\t')}
				default: return -1;
			}
		}
		for (const word of ['alpha', 'zeta', 'other', holder.word]) { holder.word = word; holder.seen++; console.log(pick(holder.word)); }
		console.log(holder.seen);
	`, true);
	// Inlining the first function renumbers the constants, including the
	// table. Dropping the access helpers does so again. The switch stands in the loop.
	for (const name of ['twice', '__get_property', '__set_property']) assert.ok(!app.names.includes(name), name);
	assert.equal(app.names.reduce((sum, name) => sum + app.count(name, OP.VALUE_OP, 211), 0), 1);
	await parity(t, 'switch', app, ['20', '1', '6', '-1', '3', '5']);
});

const point = 'class Point { x:int; label:string; constructor(x:int,label:string){this.x=x;this.label=label;} }\n';
const use = `
	function read(p:{readonly label:string}):string { return p.label; }
	function write(p:{label:string},v:string):void { p.label=v; }
	const boxes:{label:string}[]=[JSON.parse<{label:string}>('{"label":"json"}')];
	write(boxes[0],'new'); console.log(read(boxes[0]));
`;

test('an accessor under the same key keeps every probe for that key', () => {
	const shapes = {
		getter: 'class Named { get label():string{return "getter";} } console.log(read(new Named()));',
		setter: 'class Named { value="a"; get label():string{return this.value;} set label(v:string){this.value=v+"!";} } const n=new Named(); write(n,"b"); console.log(read(n));',
		inherited: 'class Base { get label():string{return "base";} } class Child extends Base { y=1; } console.log(read(new Child()));',
		literal: 'const named={ get label():string{return "literal";} }; console.log(read(named));',
		auto: 'class Named { accessor label:string="auto"; } const n=new Named(); write(n,"b"); console.log(read(n));',
	};
	for (const [name, source] of Object.entries(shapes)) {
		const app = compile(use + source);
		assert.deepEqual(app.access('read').slice(0, 1), [0], name);
		assert.equal(app.access('read')[2], 1, name);
		assert.deepEqual([app.access('write')[1], app.access('write')[3]], [0, 1], name);
	}
});

test('accessors under other known keys leave the remaining keys direct', () => {
	const app = compile(use + point + `
		class Shape { side=2; get area():int{return this.side*this.side;} }
		const shape=new Shape(); console.log(shape.area);
		function pick(table:{[name:string]:int}, key:string):int { return table[key]; }
		console.log(pick({a:1},'a'));
	`);
	assert.deepEqual(app.access('read'), [1, 0, 0, 0]);
	assert.deepEqual(app.access('write'), [0, 1, 0, 0]);
	// This key may still name the accessor.
	assert.equal(app.access('pick')[2], 1);
});

test('an accessor under an unproven key keeps every probe', () => {
	const app = compile(use + `
		const key=['la','bel'].join('');
		class Named { get [key]():string{return 'computed';} }
		console.log(typeof new Named());
	`);
	assert.equal(app.access('read')[2], 1);
	assert.equal(app.access('write')[3], 1);
});

test('direct and probed keys keep getters, prototypes and thrown accessors in one program', options, async t => {
	const source = `
		class Meter {
			reads=0; name:string;
			constructor(name:string){this.name=name;}
			get level():string{this.reads++;if(this.reads===3)throw new Error('worn');return this.name+this.reads;}
			set level(value:string){this.name='<'+value+'>';}
			title():string{return 'meter '+this.name;}
		}
		class Loud extends Meter { suffix="!"; override title():string{return super.title()+this.suffix;} }
		interface Entry { level:string; name:string; }
		function level(entry:Entry):string{return entry.level;}
		function rename(entry:Entry,name:string):void{entry.name=name;}
		function assign(entry:Entry,value:string):void{entry.level=value;}
		const plain=JSON.parse<Entry>('{"name":"plain","level":"flat"}');
		const meter=new Loud('m');
		const entries:Entry[]=[plain,meter];
		for(const entry of entries)console.log(level(entry),entry.name);
		for(const entry of entries){assign(entry,'z');rename(entry,entry.name+'*');}
		for(const entry of entries)console.log(level(entry),entry.name);
		try{console.log(level(meter));}catch(error){if(error instanceof Error)console.log(error.message,meter.reads);}
		console.log(meter.title(),Object.keys(plain).join(','));
	`, app = compile(source), expected = ['flat plain', 'm1 m', 'z plain*', '<z>*2 <z>*', 'worn 3', 'meter <z>*! name,level'];
	assert.ok(app.access('level')[2] === 1 && app.access('rename')[1] === 1 && app.access('assign')[3] === 1);
	// Each budget boundary keeps the charge, position and completed getter count.
	const budgets = Array.from({ length: 14 }, (_, i) => 11 + 37 * i);
	await parity(t, 'mixed', app, expected, budgets);
	await parity(t, 'expanded', compile(source, true), expected, budgets);
});
