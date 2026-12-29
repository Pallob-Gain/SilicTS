// SilicTS interprocedural record arguments. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileFileArtifact, compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { readFileSync } from 'node:fs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

function instructions({ binary, sourceMap }, name) {
	const start = instructionOffset(binary, sourceMap.functions.find(fn => fn.name === name).id);
	return Array.from({ length: binary.readUInt32LE(start - 4) }, (_, i) => {
		const at = start + i * 8;
		return { op: binary[at], c: binary.readUInt32LE(at + 4) };
	});
}
const compile = (source, options) => compileSourceArtifact(source, { fileName: 'fixture.ts', packageVersion: 40, expandCalls: false, ...options });
const native = op => [OP.FIELD_GET, OP.FIELD_SET, OP.STRUCT_NEW, OP.VALUE_OP].includes(op);

test('f32 record arguments become scalar function inputs with no materialized receiver', () => {
	const app = compileFileArtifact('tests/fixtures/argument-layouts.ts', { packageVersion: 40, expandCalls: false });
	const measure = instructions(app, 'measure');
	const multiplyF32 = 9 | (3 << 8), addF32 = 9 | (1 << 8);
	// The single expression in calculate now inlines. The larger helper
	// still takes its two scalar field arguments and the original scale.
	assert.equal(app.sourceMap.functions.some(f => f.name === 'calculate'), false);
	assert.equal(measure.filter(i => i.op === OP.PRIMITIVE && (i.c & 0xffff) === multiplyF32).length, 1);
	assert.deepEqual(measure.filter(i => i.op === OP.CALL).map(i => i.c >>> 16), [3]);
	assert.ok(!measure.some(i => [OP.STRUCT_NEW, OP.FIELD_GET, OP.FIELD_SET].includes(i.op)));
	const body = instructions(app, 'combine');
	assert.deepEqual(body.filter(i => i.op === OP.PRIMITIVE).map(i => i.c & 0xffff),
		[multiplyF32, multiplyF32, addF32]);
	assert.ok(!body.some(i => native(i.op)));
});

const arithmetic = `
	interface Pair { x: f64; y: f64 }
	function weighted(a: Pair, b: Pair, scale: f64) {
		const product = a.x * b.y;
		return (product + a.y - b.x) * scale;
	}
	function test() {
		const first: Pair = {x: 2, y: 4};
		const second: Pair = {y: 6, x: 1};
		const alias = first;
		const before = weighted(alias, second, 2);
		first.y++;
		return before + weighted(first, alias, 3) + weighted(second, second, 1);
	}
	console.log(test());`;

test('multiple receivers, repeated aliases and reordered keys keep one scalar implementation', async t => {
	const app = compile(arithmetic);
	for (const name of ['test', 'weighted']) assert.ok(!instructions(app, name).some(i => native(i.op)));
	await compareTyped(t, { expandCalls: false, source: arithmetic }, ['80'], ir => {
		assert.match(ir, /call double @uvm_aot_scalar_kernel_\d+\(double [^)]*, double [^)]*, double [^)]*, double [^)]*, double /);
	});
});

test('replacing an inferred literal keeps the original field widths and alias identity', () => {
	const app = compile(`
		function run(){
			const seed={x:2,y:1.5};
			let current=seed;
			const before=current;
			current={x:6,y:2};
			console.log(before.x,before.y,current.x,current.y,current===before);
		}
		run();`);
	const body = instructions(app, 'run');
	assert.equal(body.filter(i => i.op === OP.STRUCT_NEW).length, 2);
	assert.deepEqual(body.filter(i => i.op === OP.FIELD_GET).map(i => i.c >>> 16), [6,9,6,9]);
});

test('reassignment and later argument effects observe original receiver and final field contents', async t => {
	const source = `
		interface Point { x:f64; y:f64 }
		function calc(p:Point, factor:f64){ return p.x * factor + p.y; }
		function run(){
			let p:Point={x:1,y:2};
			const same=p;
			const a=calc(p, same.x=4);
			const b=calc(p, (p={x:11,y:20}).x);
			console.log(a,b,same.x,p.x);
			console.log(calc(p, (p={x:3,y:7})['x']), p.y);
		}
		run();`;
	await compareTyped(t, { expandCalls: false, source }, ['18 46 4 11', '53 7'], () => {});
});

test('returns, private calls and caught failures propagate real owners', async t => {
	const source = `
		interface Box { n: f64 }
		function choose(a: Box,b: Box,flag: boolean) { if(flag) return a; return b; }
		function increment(item: Box) {
			const alias = item;
			alias.n++;
			if(alias.n === 5) throw new Error('five');
			return alias;
		}
		function run(a: Box, b: Box) {
			let selected = a;
			try { selected = increment(choose(a,b,false)); } catch (e) { console.log('caught', selected===a, b.n); }
			selected = increment(choose(a,b,true));
			console.log(selected === a, a.n, b.n);
		}
		run({n:2}, {n:4});`;
	const code = instructions(compile(source), 'increment');
	assert.ok(code.some(i => i.op === OP.FIELD_GET) && code.some(i => i.op === OP.FIELD_SET));
	await compareTyped(t, { expandCalls: false, source }, ['caught true 5', 'true 3 5'], () => {});
});

test('hot owned fields survive throw, alias writes, and a second direct observer', async t => {
	const source = `
		interface Item { n: f64 }
		function choose(a:Item,b:Item) {
			if (a.n === 0) throw new Error('retry');
			return b;
		}
		function show(p: Item) { console.log('visible', p.n); }
		function loop(p: Item) {
			let alias = p;
			for (let i = 0; i < 4; i++) {
				try { alias = choose(p, alias); } catch (e) { alias.n=1; }
				alias.n++;
			}
			show(p);
			console.log(p === alias, p.n);
		}
		loop({n:0});`;
	const body = instructions(compile(source), 'loop');
	assert.equal(body.filter(i => i.op === OP.FIELD_GET).length, 1);
	assert.ok(body.findIndex(i => i.op === OP.FIELD_GET) < body.findIndex(i => i.op === OP.POLL));
	await compareTyped(t, { expandCalls: false, source }, ['visible 5','true 5'], () => {});
});

test('an open edge, accessor, dynamic key or leaked alias invalidates the whole proof', async t => {
	const source = `
		interface P { readonly x:f64 }
		function square(p:P) { const x=p.x; return x*x; }
		const a={x:f64(2)};
		const b={get x(){console.log('getter'); return f64(4);}};
		console.log(square(a),square(b));`;
	const checked = text => {
		const body = instructions(compile(text), 'square').map(i => i.op);
		// The read goes through a helper function or the general property read.
		assert.ok((body.includes(OP.VALUE_OP) || body.includes(OP.CALL)) && !body.includes(OP.FIELD_GET), text);
	};
	checked(source);
	const used = text => source.replace('square(b)', 'square(a)').replace('const a={x:f64(2)};', 'const a={x:f64(2)}; ' + text);
	checked(used('Object.assign(a,{});'));
	// A Set holds the object and JSON.stringify reads it. The form stays the same.
	for (const text of ['const kept=new Set<P>([a]); console.log(kept.size);', 'console.log(JSON.stringify([a]));'])
		assert.ok(!instructions(compile(used(text)), 'square').some(i => i.op === OP.VALUE_OP || i.op === OP.CALL), text);
	checked(source.replace('square(b)', 'square(a)').replace('const a={x:f64(2)};',
		"const a:{x:f64;[k:string]:f64}={x:2}; const key:string='x'; a[key]=7;"));
	await compareTyped(t, { expandCalls: false, source }, ['getter','4 16'], () => {});
});

test('private class formulas and helper aliases pass only the fields their bodies read', async t => {
	const source = `
		interface Metric { calc(v: f64): f64; readonly scale: f64 }
		class Base {
			constructor(public x:f64, public y:f64) {}
			calc(v:f64) { return this.x * v + this.y; }
			get scale() { return this.y; }
		}
		class Derived extends Base {}
		function read(sensor:Metric, value:f64) {
			const local = sensor;
			return local.calc(value) + local.scale;
		}
		function relay(sensor:Metric, n:f64) { return read(sensor,n); }
		function run() {
			const s = new Derived(2,3);
			return relay(s,4);
		}
		console.log(run());`;
	const app = compile(source);
	assert.ok(!app.sourceMap.functions.some(fn => /__get_property|Base_constructor|_definition_/.test(fn.name)));
	assert.ok(!instructions(app, 'run').some(i => native(i.op)));
	for (const fn of ['read','relay']) {
		const code = instructions(app, fn);
		assert.ok(!code.some(i => native(i.op) || i.op === OP.INVOKE_METHOD));
	}
	assert.equal(instructions(app, 'relay').find(i => i.op === OP.CALL).c >>> 16, 3);
	await compareTyped(t, { expandCalls: false, source }, ['14'], () => {});
});

test('wide owned records retain the same managed payload through borrowed return edges', async t => {
	const source = readFileSync(new URL('./fixtures/native-record-owners.ts', import.meta.url), 'utf8');
	assert.ok(instructions(compile(source), 'startup').some(i => i.op === OP.STRUCT_NEW));
	await compareTyped(t, { expandCalls: false, source }, ['RECORDS_OK 2 F 10'], () => {});
});

test('recursive activations at the same allocation site keep separate owners', async t => {
	const source = `
		interface P { x:f64 }
		function inner(p:P,n:f64):P {
			if (n===0) return p;
			const alias=inner({x:5},0);
			for (let i=0;i<2;i++){ console.log(alias.x); alias.x++; }
			console.log('outer', p.x);
			return p;
		}
		inner({x:1},1);`;
	await compareTyped(t, { expandCalls: false, source }, ['5','6','outer 1'], () => {});
});

test('a factory returns distinct fixed layouts without retaining a constructor prototype', async t => {
	const source = `
		class Point { constructor(public x:f32, public y:f32){} }
		function factory(x:f32, y:f32) { return new Point(x,y); }
		const first = factory(f32(12), f32(14));
		const second = factory(f32(1), f32(2));
		first.x = f32(3);
		console.log(Number(first.x), Number(second.y));`;
	const app = compile(source);
	assert.equal(instructions(app, 'factory').filter(i => i.op === OP.STRUCT_NEW).length, 1);
	assert.ok(instructions(app, 'startup').some(i => i.op === OP.FIELD_SET));
	assert.ok(!app.sourceMap.functions.some(fn => /Point_constructor|_definition_/.test(fn.name)));
	await compareTyped(t, { expandCalls: false, source }, ['3 2'], () => {});
});

test('a late read-only mixed owner folds across aliases without folding an observable write', async t => {
	const source = `
		console.log('before');
		const data = {name: 'lamp', count: 7};
		function read() { const alias = data; return alias.name + ':' + data.count; }
		const live = {name: 'lamp', count: 7};
		function change() { const alias = live; alias.name = 'changed'; return live.name; }
		console.log(read(), change(), read());`;
	const app = compile(source);
	assert.ok(!instructions(app, 'read').some(i => native(i.op) || i.op === OP.CELL_GET));
	assert.deepEqual(instructions(app, 'change').filter(i => native(i.op)).map(i => i.op), [OP.FIELD_SET, OP.FIELD_GET]); // mutable text retains a traced slot
	await compareTyped(t, { expandCalls: false, source }, ['before','lamp:7 changed lamp:7'], () => {});
});

test('a closure made before the initializer of an alias reads its cell', async t => {
	const source = `
		console.log('start');
		const data = {name: 'x', n: 1};
		function use(k: f64) {
			const show = () => alias.name + k;
			if (k > 1) return 'skipped';
			const alias = data;
			return show();
		}
		console.log(use(1), use(2));`;
	const app = compile(source);
	assert.ok(instructions(app, 'use').some(i => i.op === OP.CELL));
	assert.ok(instructions(app, app.sourceMap.functions.find(fn => fn.name.startsWith('callback_')).name)
		.some(i => i.op === OP.CELL_GET));
	await compareTyped(t, { expandCalls: false, source }, ['start', 'x1 skipped'], () => {});
	// Another branch of a switch could skip the initializer.
	assert.throws(() => compile(`
		const data = {name: 'x', n: 1};
		function use(k: f64) {
			switch (k) {
				case 0: const alias = data; break;
				case 1: const show = () => console.log(alias.name); show(); break;
			}
		}
		use(1);`), /This switch clause can run before the declaration/);
});

test('flat literal assignments reuse only private identical records and preserve zero-trip loops', async t => {
	const source = `
		interface Packet { value: f64; label: string; on: boolean }
		function cached(n: f64) {
			const input = '{"value":7,"label":"ok","on":true}';
			let full = JSON.parse<Packet>(input);
			let maybe: Packet | null = null;
			for (let i = 0; i < n; i++) {
				full = JSON.parse<Packet>(input);
				if (i > 0) maybe = JSON.parse<Packet>(input);
			}
			return full.label + ':' + (maybe === null ? '-' : String(maybe.value));
		}
		function live(n: f64) {
			let full = JSON.parse<Packet>('{"value":7,"label":"ok","on":true}');
			const first = full;
			for (let i = 0; i < n; i++) {
				full = JSON.parse<Packet>('{"value":7,"label":"ok","on":true}');
				full.value++;
			}
			console.log(first === full, first.value, full.value);
		}
		function changed(n: f64) {
			let full = JSON.parse<Packet>('{"value":7,"label":"ok","on":true}');
			for (let i = 0; i < n; i++) full = JSON.parse<Packet>('{"value":2,"label":"new","on":true}');
			return full.value;
		}
		console.log(cached(0),cached(1),cached(4),changed(0),changed(2));
		live(0);
		live(3);`;
	const app = compile(source, { fieldRegisters: false });
	const builds = (name, program = app) => instructions(program, name).filter(i => i.op === OP.STRUCT_NEW).length;
	assert.equal(builds('cached'), 2); // one initialized, one conditional first assignment
	assert.ok(instructions(app, 'cached').some(i => i.op === OP.TAG_TEST));
	assert.equal(builds('live'), 2);
	assert.equal(builds('changed'), 2);
	// Only the comparison of two records needs the records themselves.
	assert.deepEqual(['cached', 'live', 'changed'].map(name => builds(name, compile(source))), [0, 2, 0]);
	await compareTyped(t, { expandCalls: false, source }, ['ok:- ok:- ok:7 7 2', 'true 7 7', 'false 7 8'], () => {});
});
