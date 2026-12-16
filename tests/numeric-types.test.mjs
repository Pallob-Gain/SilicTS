// SilicTS machine numeric expression and storage checks. Project license not selected.
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import assert from 'node:assert/strict';
import path from 'node:path';
import ts from 'typescript';
import { checkProject } from '../compiler/source-check.mjs';
import { check, files } from './helpers/numeric-machine.mjs';

test('machine widths come from the operation and source operands, then convert on store', () => {
	const r = check('function f(b:u8, i:i32, x:f32, y:f64, co:u32) { const a=b+1; const g=x*0.1; const h=i+3000000000; const z=x+y; const j=co+1; const d:f32=i+0.125; const q=i+0.125; const u=b>>>1; let out:u8=0; const stored=(out=300); out+=b; }');
	assert.deepEqual(r.codes, []);
	for (const [name, kind] of Object.entries({a:'i32',g:'f32',h:'i64',z:'f64',j:'u32',d:'f32',q:'f32',u:'u32',stored:'u8'}))
		assert.equal(r.bindings[name], kind, name);
	assert.equal(r.kinds['x*0.1'], 'f32');
	assert.equal(r.kinds['0.1'], 'f32');
	assert.equal(r.kinds['out+=b'], 'u8');
	assert.ok([...r.conversions.values()].some(c => c.writeBack && c.from === 'i32' && c.to === 'u8'));
});

test('single precision is the inferred floating type at either pointer width', () => {
	for (const pointer of [32, 64]) {
		const r = check(`function calc(i:int, p:usize, x:f32, d:f64, flag:boolean) {
			const a=0.125; const b=1e-3; const c=Math.PI; const arr=[0.1,0.2]; const item=arr[0];
			const sum=p+0.5; const cube=i**3; const root=Math.sqrt(p); const mixed=Math.pow(x,i);
			const choice=flag?1:0.5; const pi:f64=Math.PI; const y:f64=p+0.0625;
			const doubleRoot:f64=Math.sqrt(x); const precise:f64=Math.pow(x,1.000000001); const power:f64=1.000000001**x;
			const real=Math.sqrt(d); const wide=d+0.25; const exact:f64=Math.sqrt(i); const extra:f64=Math.max(0.25, 1.125);
		}`, { pointer });
		assert.deepEqual(r.codes, []);
		for (const name of ['a','b','c','item','sum','cube','root','mixed','choice'])
			assert.equal(r.bindings[name], 'f32', name);
		for (const name of ['pi','y','real','wide','exact','extra']) assert.equal(r.bindings[name], 'f64', name);
		for (const expr of ['p+0.0625','Math.sqrt(i)','Math.max(0.25, 1.125)','1.000000001']) assert.equal(r.kinds[expr], 'f64', expr);
		const facts = new Map([...r.facts].map(([node, fact]) => [node.getText(), fact.kind]));
		for (const expr of ['Math.sqrt(x)','Math.pow(x,1.000000001)','1.000000001**x']) {
			assert.equal(r.kinds[expr], 'f64', expr);
			assert.equal(facts.get(expr), 'f64', expr);
		}
	}
});

test('conditional arms, defaults, unannotated returns, arrays, and trusted Math', () => {
	const r = check('function add(x:u16){return x+2;} function f(b:boolean,z:f32,v:u16, n=4){ const a=add(v); const c=b?1:0.5; const d:f32=b?0.5:2; const ar=[1,2,3]; const p=ar[1]; const len=Math.sqrt(z); const q=Math.abs(v); const b8=new Uint8Array(4); const k=b8[0]; }');
	assert.deepEqual(r.codes, []);
	for (const [name, kind] of Object.entries({a:'i32',c:'f32',d:'f32',n:'i32',p:'i32',len:'f32',q:'u16',k:'u8'}))
		assert.equal(r.bindings[name], kind, name);
});

test('numeric diagnostics reject ambiguous bindings, invalid operations and assertions', () => {
	for (const [code, source] of [
		[98016, 'let sum=0; sum+=f32(0.25);'], [98016, 'function f(n=0){} f(1.25);'],
		[98017, 'let x:number=1;'], [98018, 'const a=0x1'+'0'.repeat(65)+';'],
		[98021, 'type A=u8 | i32;'], [98022, 'function f(x:f32){return x&1;}'],
		[98023, 'function f(x:i32){return x===1n;}'], [98024, 'function f(x:i32){return x as u8;}'],
		[98025, 'let n=1/0;'], [98026, 'function f<T>(x:T){return x+1;}'],
	]) assert.ok(check(source).codes.includes(code), source);
});

test('shared arrays, aliases, promises and overrides keep identical numeric storage', () => {
	for (const [code, source] of [
		[98019,'function f(a:u8[]){const x:i32[]=a;}'],
		[98019,'function f(a:{readonly x:u8}){const b:{readonly x:i32}=a;}'],
		[98019,'function f(a:Promise<u8>){const b:Promise<u16>=a;}'],
		[98020,'function f(x:i32):i32{return x;} const g:(v:u8)=>u8=f;'],
		[98020,'class A{ f(x:u8):u8{return x;} } class B extends A {override f(x:i32):i32{return x;}}'],
	]) assert.ok(check(source).codes.includes(code), source);
	const copy = check('function f(a:u8[]){const x:u8[]=a;const y:i32[]=[...a];}');
	assert.deepEqual(copy.codes, []);
});

test('generic scalar arguments use a common kind, fixed containers take precedence and named callbacks adapt', () => {
	const r=check('function first<T>(a:T,b:T):T{return a;} function head<T>(a:T[],b:T):T{return b;} function twice(v:i32):i32{return v*2;} function accept(cb:(v:u8)=>u8){} function work(x:u8[],y:u32){ const z=first(y,1); const h=head(x,256); accept(twice); }');
	assert.deepEqual(r.codes, []);
	assert.equal(r.bindings.z,'u32');
	assert.equal(r.bindings.h,'u8');
	assert.equal(r.adapters.size,1);
});

test('source enum width, literal unions and independent uninitialized writes', () => {
	const r = check('enum E {First=1, Last=0xffffffff} type M=1|2|4; function f(x:E, y:M, v:u32){ let n; n=v; let f; f=0.1; const sum=x+y; const joined=E.First; }');
	assert.deepEqual(r.codes, []);
	for (const [key, kind] of Object.entries({x:'u32', y:'i32', n:'u32', f:'f32', sum:'u32', joined:'u32'}))
		assert.equal(r.bindings[key], kind, key);
	for (const source of ['let n; n=1; n=2.25;', 'function f(n=0){n=1.5;}'])
		assert.ok(check(source).codes.includes(98016), source);
});

test('range diagnostics use the source kind and preserve search and copy semantics', () => {
	const r = check('function f(v:i32, a:u8[], b:i32[]) {const x:u8=300; const y:u8=v; const z:u8[]=[...b]; return a.includes(300);}');
	assert.deepEqual(r.codes, []);
	const warnings = r.diagnostics.map(d => d.code);
	assert.ok(warnings.includes(98102), JSON.stringify(warnings));
	assert.ok(warnings.includes(98120), JSON.stringify(warnings));
	assert.ok(warnings.includes(98122), JSON.stringify(warnings));
	assert.ok(check('let x:u8=300;', { warningsAsErrors:true }).codes.includes(98102));
});

test('a literal creates new storage only for values, never for its referenced arrays or callbacks', () => {
	const prefix = 'function twice(x:i32):i32{return x*2;} ';
	for (const source of [
		'const fn:(x:u8)=>u8=(x:i32):i32=>x;',
		'function take(cb:(v:u8)=>u8){} take((v:i32):i32=>v);',
		'const obj:{fn:(x:u8)=>u8}={fn:twice};',
		'const arr: ((x:u8)=>u8)[]=[twice];',
	]) assert.ok(check(prefix+source).codes.includes(98020), source);
	assert.ok(check('function f(x:u8[]){const y:{fields:i32[]}={fields:x};}').codes.includes(98019));
	assert.deepEqual(check('function f(x:u8[]){const y:{fields:i32[],fn:(n:u8)=>u8}={fields:[...x],fn:n=>n};}').codes, []);
});

test('generic bodies may forward T and explicitly convert it but cannot pick a width implicitly', () => {
	for (const body of ['{return Math.max(x,1);}', ':T{return 3;}', '{x=3;}', '{return b?x:1;}'])
		assert.ok(check('function f<T>(x:T,b:boolean)'+body).codes.includes(98026), body);
	assert.deepEqual(check('function f<T>(x:T,y:T):T{const z=x===y; const n=i32(x); return y;}').codes, []);
});

test('typed array copy construction and set diagnose narrowing once per copy', () => {
	const r = check('function f(x:Int32Array){const a=new Uint8Array(x); a.set(x);}');
	assert.deepEqual(r.codes, []);
	assert.equal(r.diagnostics.filter(d=>d.code===98122).length, 2);
});

test('the isolated project checker reads entry policy and keeps existing soundness errors', t => {
	const project = fs.mkdtempSync(path.join(os.tmpdir(), 'silicts-preview-project-'));
	t.after(() => fs.rmSync(project, { recursive: true, force: true }));
	const sdkDirectory = path.join(project, 'sdk');
	for (const [file, text] of files) {
		const name = path.join(sdkDirectory, file);
		fs.mkdirSync(path.dirname(name), { recursive: true });
		fs.writeFileSync(name, text);
	}
	const config = path.join(project, 'tsconfig.json'), entry = path.join(project, 'main.ts');
	fs.writeFileSync(config, JSON.stringify({ compilerOptions: { target: 'ESNext', module: 'ESNext',
		moduleResolution: 'Bundler' }, files: [entry, path.join(sdkDirectory, 'primitives.d.ts')] }));
	const options = { numerics: 'machine', sdkDirectory };
	const run = () => checkProject(config, options);
	fs.writeFileSync(entry, 'let n:number=1;');
	assert.ok(run().some(d => d.code === 98017));
	fs.writeFileSync(entry, 'let v:u8=300;');
	assert.ok(run().some(d => d.code === 98102 && d.category === ts.DiagnosticCategory.Warning));
	fs.writeFileSync(path.join(project, 'silicts.json'), '{"warningsAsErrors":true}');
	assert.ok(run().some(d => d.code === 98102 && d.category === ts.DiagnosticCategory.Error));
	fs.writeFileSync(entry, 'let x:any=1;');
	assert.ok(run().some(d => /any is not supported/.test(d.messageText)));
});

test('uninitialized bindings infer arithmetic writes and reject mixed machine families', () => {
	const r = check('function f(x:i32, y:f32, ok:boolean){let n; let frac; let m; if(ok){n=x+1; frac=y*2;}else{n=x-2; frac=y/2;} m=n+3; return m;}');
	assert.deepEqual(r.codes, []);
	assert.equal(r.bindings.n, 'i32');
	assert.equal(r.bindings.frac, 'f32');
	assert.equal(r.bindings.m, 'i32');
	for (const rhs of ['1.5', 'y*2']) {
		const mixed = check('function f(x:i32,y:f32,ok:boolean){let n; if(ok)n=x+1; else n=' + rhs + '; return n;}');
		assert.ok(mixed.codes.includes(98016), rhs);
	}
});

test('tryFrom may fail quietly and a fractional index warns before conversion', () => {
	const r = check('function f(a:u8[]){const maybe=u8.tryFrom(500); const bad=u8(501); const x=a[0.75]; const y=a[1.0];}');
	assert.deepEqual(r.codes, []);
	assert.deepEqual(r.diagnostics.map(d => [d.code, d.file.text.slice(d.start, d.start + d.length)]),
		[[98111, '501'], [98121, '0.75']]);
});

test('integer defaults accept round-to-integer forms while rejecting fractional arguments and writes', () => {
	for (const operand of ['Math.floor(x)', '-(Math.ceil(x))', 'flag ? Math.round(x) : 1', 'Math.trunc(x)']) {
		const result = check('function f(x:f32,flag:boolean,n=0){n=' + operand + ';} function use(x:f32,flag:boolean){f(x,flag,' + operand + ');}');
		assert.deepEqual(result.codes, [], operand);
	}
	for (const operand of ['Math.abs(x)', 'flag ? Math.ceil(x) : x', 'x', 'Math.floor(x) + 0.25'])
		assert.ok(check('function f(n=0){} function use(x:f32,flag:boolean){f(' + operand + ');}').codes.includes(98016), operand);
	assert.ok(check('function f(n=0){} function use(Math:{floor:(x:f32)=>f32},x:f32){f(Math.floor(x));}').codes.includes(98016));
});

test('spread operands contribute numeric storage to common array element inference', () => {
	const r = check('function f(a:f32[],b:u16[]){const copy=[...a]; const mixed=[0,...a]; const both=[...b,...copy]; const narrow:u8[]=[...b]; const x=copy[0],y=mixed[0],z=both[0];}');
	assert.deepEqual(r.codes, []);
	for (const name of ['x', 'y', 'z']) assert.equal(r.bindings[name], 'f32', name);
	assert.equal(r.diagnostics.filter(d => d.code === 98122).length, 1);
});
