// SilicTS generic machine types and SDK signatures. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { check } from './helpers/numeric-machine.mjs';

test('generic calls use the TS overload and the common type of by-value arguments', () => {
	const r = check(
		'function first<T>(a:T,b:T):T{return a;} function rest<T>(...v:T[]):T{return v[0];}' +
		'function f(a:u8,b:f32,i:i32){const pair=first(b,0.1); const list=rest(a,i); const fixed=first<u8>(a,300);}'
	);
	assert.deepEqual(r.codes, []);
	assert.equal(r.bindings.pair, 'f64');
	const literal = check('function pick<T>(v:T[],x:T):T{return x;} const n=pick([1,2],3);');
	assert.equal(literal.bindings.n, 'i32');
	assert.equal(r.bindings.list, 'i32');
	assert.equal(r.bindings.fixed, 'u8');
	const copy = check('function rest<T>(...v:T[]):T{return v[0];} function f(x:u16[]){return rest<u8>(...x);}');
	assert.deepEqual(copy.diagnostics.map(d => d.code), [98122]);
	assert.deepEqual(r.diagnostics.map(d => d.code), [98102]);
});

test('shared storage fixes generic arguments even after a by-value operand', () => {
	const r = check(
		'interface Box<T>{value:T;} function pick<T>(y:T,x:Box<T>):T{return y;}' +
		'function write<K,V>(m:Map<K,V>,k:K,v:V):V{m.set(k,v);return v;}' +
		'function f(m:Map<u8,u16>,b:Box<u8>,x:u32){const byKey=write(m,300,x);const byField=pick(x,b);}'
	);
	assert.deepEqual(r.codes, []);
	assert.equal(r.bindings.byKey, 'u16');
	assert.equal(r.bindings.byField, 'u8');
	assert.ok(r.diagnostics.some(d => d.code === 98102));
	const conflict = check('function pair<T>(a:Box<T>,b:Box<T>){} interface Box<T>{value:T;} function f(a:Box<u8>,b:Box<i32>){pair(a,b);}');
	assert.ok(conflict.codes.includes(98019));
});

test('numeric alternatives are constraints only and concrete type arguments must satisfy them', () => {
	const prefix = 'function f<T extends u8 | i32>(x:T):T{return x;}';
	const ok = check(prefix + 'function g<T extends NativeNumeric>(x:T):T{return x;} const a=f<u8>(1);const b=g(1);');
	assert.deepEqual(ok.codes, []);
	assert.equal(ok.bindings.a, 'u8');
	assert.equal(ok.bindings.b, 'i32');
	assert.ok(check('function f<T extends NativeNumeric>(x:T){ const y:i32=x; }').codes.includes(98026));
	for (const source of [prefix + 'f<f32>(1);', prefix + 'f(f32(1));', 'declare function read<T extends i32>():T; read<u16>();', 'interface Box<T extends u8>{v:T;} function h(b:Box<i32>){}'])
		assert.ok(check(source).codes.includes(98019), source);
	for (const source of ['let v:NativeNumeric=1;', 'type A = u8 | i32;', 'function f(x:NativeNumeric){}'])
		assert.ok(check(source).codes.includes(98021), source);
});

test('packed-array assignment copies elements, while ordinary shared storage remains exact', () => {
	const r = check('function f(x:PackedArray<u16>){const a=new PackedArray<u8>(x); a.set(x);}');
	assert.deepEqual(r.codes, []);
	assert.deepEqual(r.diagnostics.map(d => d.code), [98122,98122]);
	assert.ok(check('function f(x:PackedArray<u16>){const y:PackedArray<u8>=x;}').codes.includes(98019));
});

test('trusted Promise and state calls retain machine widths beyond erased TS literals', () => {
	const r = check(
		"import { state } from '@uvm/ui';" +
		'async function f(){const p=Promise.resolve(1);const count=await Promise.resolve(p);const raw=await Promise.resolve<u8>(300);' +
		'const speed=state(0.0);const velocity=speed.value;const wide=state(0x100000000);const bits=wide.value;}'
	);
	assert.deepEqual(r.codes, []);
	assert.equal(r.bindings.count, 'i32');
	assert.equal(r.bindings.raw, 'u8');
	assert.equal(r.bindings.velocity, 'f64');
	assert.equal(r.bindings.bits, 'i64');
	assert.deepEqual(r.diagnostics.map(d => d.code), [98102]);
});

test('seeded generic callbacks infer their writes and feed the caller by parameter identity', () => {
	const declarations = 'function step<T>(seed:T, next:(x:T)=>T):T{return next(seed);}' +
		'function pair<T>(seed:T, next:(a:T,b:T)=>T):T{return next(seed,seed);}' +
		'function sample<T>(seed:T, next:()=>T):T{return next();}';
	const r = check(declarations + 'function run(word:u32, level:f32){' +
		'const total=step(0,sum=>sum+word); const filtered=step(0.0,previous=>level+previous);' +
		'const both=pair(0,(left,right)=>{right+=word;return left;}); const value=sample(0,()=>word);' +
		'let last=-1;last=step(0,n=>n+word);}');
	assert.deepEqual(r.codes, []);
	for (const name of ['total','sum','left','right','both','value']) assert.equal(r.bindings[name], 'u32', name);
	for (const name of ['filtered','previous']) assert.equal(r.bindings[name], 'f32', name);
	assert.equal(r.bindings.last, 'i64');
	const fixed = check('interface Box<T>{v:T;} function next<T>(v:T,b:Box<T>,cb:(s:T)=>T):T{return cb(v);}' +
		'function f(b:Box<u8>){const n=next(0,b,s=>s+1);}');
	assert.deepEqual(fixed.codes, []);
	assert.equal(fixed.bindings.n, 'u8');
	assert.equal(fixed.bindings.s, 'u8');
	assert.ok(check(declarations + 'function f(y:f32){return step(0,x=>x+y);}').codes.includes(98016));
});
