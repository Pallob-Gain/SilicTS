// SilicTS machine argument contracts at the Function.call/apply boundary.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { compareAll } from './compare-programs.mjs';
import { execute, runtime } from './thread-fixtures.mjs';

const compile = source => compileSourceArtifact(source, { target: 'desktop' });

async function run(t, source, expected) {
	const { binary, warnings } = compile(source + "\nconsole.log('done');");
	const dir = await mkdtemp(join(tmpdir(), 'silicts-indirect-'));
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	const file = join(dir, 'app.uvm');
	await writeFile(file, binary);
	assert.deepEqual((await execute(runtime, [file])).logs, [...expected, 'done']);
	return warnings;
}

test('indirect arguments convert each scalar in a mixed list, including an explicit receiver', async t => {
	const warnings = await run(t, `
		function measure(this:u8, value:u8, label:string, add:boolean):string {
			const answer = add ? this + value : this - value;
			return label + String(answer);
		}
		const alias = measure;
		console.log(alias.call(300, 301, 'sum=', true), alias.apply(301, [300, 'diff=', false]));
		function read(x:u8, box:{value:i16}, a:i16[]):int { return x+box.value+a[0]; }
		console.log(read.call(null,300,{value:65535},[65534]), read.apply(null,[300,{value:65535},[65534]]));
	`, ['sum=89 diff=1', '41 41']);
	assert.equal(warnings.filter(w => w.code === 98102).length, 10);
});

test('indirect arguments preserve exact tuples and aliases, empty tails and defaults', async t => {
	await run(t, `
		function total(first=3,...tail:i16[]):int {
			let n=first;
			for(const x of tail) n+=x;
			return n;
		}
		const args:[i32,i16,i16]=[8,-1,3], alias=args;
		const values:[undefined,i16]=[undefined,-1];
		console.log(total.call(null), total.apply(null), total.apply(null,[]));
		console.log(total.call(null,undefined,65535), total.apply(null,values));
		console.log(total.call(null,...alias),total.apply(null,alias),total.apply(null,[8,65535,3]));
		function mixed(a:u8,b:string):string { return b+String(a+1); }
		const existing:[i32,string]=[300,'x'];
		console.log(mixed.apply(null,[existing[0],existing[1]]),existing[0]);
		function exact(...r:[u64,i16]):u64 {return r[0];}
		const wide:[u64,i16]=[u64('9007199254740993'),-1];
		console.log(exact.apply(null,wide));
		function optional(...r:[u8,i16?]):int {return r[0]+1;}
		console.log(optional.call(null,300),optional.apply(null,[301]));
	`, ['3 3 3', '2 2', '10 10 10', 'x45 300', '9007199254740993', '45 46']);
});

test('indirect argument lists cannot silently reinterpret existing storage', () => {
	for (const use of ['f.apply(null,alias)', 'f.call(null,...alias)']) {
		assert.throws(() => compile(`
			function f(n:u8,label:string):string{return label+String(n+1);}
			const args:[i32,string]=[300,'x'], alias=args;
			${use};
		`), /Indirect call argument storage/);
	}
	for (const source of [
		'function f(a=7){return a+1;} const x:[f64]=[5.5];f.apply(null,x);',
		'function f(...r:i16[]){return r[0]+1;} const xs:i32[]=[65535]; f.apply(null,xs);',
		'function f(a:u8,b:i16){return a+b;} const xs:[i16,u8]=[2,1]; f.apply(null,xs);',
	]) assert.throws(() => compile(source), /Indirect call argument storage/);
	assert.throws(() => compile('function f(this:{n:u8}){return this.n+1;}const box={n:300};f.call(box);'),
		/Numeric storage types differ/);
});

test('indirect arguments preserve required slots and nonnumeric contracts', () => {
	for (const use of ['f.call(null,1.5)', 'f.apply(null,[1.5])'])
		assert.throws(() => compile('function f(n=0){return n+1;}' + use + ';'), /floating argument needs an explicit type/);
	for (const use of ['f.call(null,1)', 'f.apply(null,[])', 'f.call(null,1,true)', 'f.apply(null,[1,2])'])
		assert.throws(() => compile('function f(n:u8,s:string){return s+String(n);}' + use + ';'), /Expected|not assignable/);
});

test('ordinary methods named call and apply retain their own contracts', async t => {
	await run(t, `
		class Device {
			call(command:string, n:u8) {return command+String(n+1);}
			apply(n:i16){return n+1;}
		}
		const d=new Device();
		console.log(d.call('n=',300), d.apply(65535));
	`, ['n=45 0']);
});

test('call and apply hand each argument to its parameter', t => compareAll(t, [
	['records', `function area(r: { w: i32; h: i32 }) { return r.w * r.h; } const r = { w: 2, h: 3 }; console.log(area.call(undefined, r), area.apply(undefined, [r]));`, '6 6'],
	['method', `class C { n = 1; add(l: i32[]) { this.n += l.length; return this.n; } } const c = new C(); console.log(c.add.call(c, [1, 2]), c.add.apply(c, [[1]]));`, '3 4'],
	['list apply', `function sum(a: i32, b: i32) { return a + b; } const t: [i32, i32] = [2, 3]; console.log(sum.apply(undefined, t)); function all(...l: i32[]) { return l.length; } const l = [1, 2, 3]; console.log(all.apply(undefined, l), all.call(undefined, ...l));`, '5', '3 3'],
	['class instance', `class P { v: i32 = 3; } function read(p: P, d: P | null) { return p.v + (d === null ? 0 : d.v); } console.log(read.call(undefined, new P(), null)); const p = new P(); console.log(read.apply(undefined, [p, p]));`, '3', '6'],
	['maps', `function size(m: Map<string, i32>, k: string) { return m.size + (m.get(k) ?? 0); } const m = new Map([['a', 4]]); console.log(size.call(undefined, m, 'a'), size.call(undefined, new Map([['b', 1]]), 'a'));`, '5 1'],
	['this receiver', `function hi(this: { name: string }, s: string) { return s + this.name; } const o = { name: 'x', id: 4 }; console.log(hi.call(o, 'a'), hi.apply(o, ['b']));`, 'ax bx'],
	['rest list', `function f(a: string, ...l: i32[][]) { return a + l.length; } const all: i32[][] = [[1], [2]]; console.log(f.call(undefined, 'a', ...all)); const p: [string, i32[]] = ['b', [4]]; console.log(f.apply(undefined, p));`, 'a2', 'b1'],
	['call', `function f(l: i32[], v: i32) { l.push(v); } const l = [1]; f.call(undefined, l, 5); console.log(l[1]! + 1); function g(r: { v: i32 | null }) { return r.v; } console.log(g.call(undefined, { v: 1 }), g.apply(undefined, [{ v: 2 }]));`, '6', '1 2'],
	['generic call text', `function f<T>(l: T[], v: T) { l.push(v); } const l = ['a']; f.call(undefined, l, 'b'); console.log(l[1]!);`, 'b'],
]));

test('call and apply refuse a list or record that the function could widen', () => {
	for (const source of [
		`function f(l: (i32 | null)[]) { l.push(null); } const l = [1]; f.call(undefined, l); console.log(l[1]! + 1);`,
		`function f(r: { v: i32 | null }) { r.v = null; } const r = { v: 1 }; f.call(undefined, r); console.log(r.v + 1);`,
		`function f(l: (i32 | null)[]) { l.push(null); } const l = [1]; const t: [i32[]] = [l]; f.apply(undefined, t); console.log(l[1]! + 1);`,
		`class C { add(l: (i32 | null)[]) { l.push(null); } } const c = new C(); const l = [1]; c.add.call(c, l); console.log(l[1]! + 1);`,
		`function f(l: (string | null)[]) { l.push(null); } const l = ['a']; f.call(undefined, l); console.log(l[1]!.length);`,
		`function f<T>(l: T[], v: T) { l.push(v); } const l = [1]; f.call(undefined, l, 5); console.log(l[1]! + 1);`,
		`function f<T>(l: T[], v: T) { l.push(v); } const l = [{ n: 1 }]; f.call(undefined, l, { n: 5 }); console.log(l[1]!.n + 1);`,
		`function join<T>(a: T[], b: T[]): void { for (const v of a) b.push(v); } const a: (string | null)[] = [null], b = ['x']; join.call(undefined, a, b); console.log(b[1]!.length);`,
		`function f(a: i32, l: (i32 | null)[]) { l.push(null); } const l = [1]; const t: [i32, i32[]] = [1, l]; f.call(undefined, ...t); console.log(l[1]! + 1);`,
		`function f(...l: (i32 | null)[][]) { l[0]!.push(null); } const l = [1]; const all: i32[][] = [l]; f.apply(undefined, all); console.log(l[1]! + 1);`,
	]) assert.throws(() => compile(source), /Indirect argument|Call it directly/, source);
});
