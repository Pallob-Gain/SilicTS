// SilicTS generic machine types and SDK signatures. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSource } from '../compiler/index.mjs';
import { check, checkFiles } from './helpers/numeric-machine.mjs';

test('generic calls use the TS overload and the common type of by-value arguments', () => {
	const r = check(
		'function first<T>(a:T,b:T):T{return a;} function rest<T>(...v:T[]):T{return v[0];}' +
		'function f(a:u8,b:f32,i:i32){const pair=first(b,0.1); const list=rest(a,i); const fixed=first<u8>(a,300);}'
	);
	assert.deepEqual(r.codes, []);
	assert.equal(r.bindings.pair, 'f32');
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

test('callback result inference follows input storage irrespective of type parameter order or async bodies', () => {
	for (const params of ['R,T', 'T,R']) {
		const r = check('declare function first<' + params + '>(a:T[],f:(v:T)=>R):R;' +
			'const n=first([1,2],v=>v+1); const p=first([1,2],async x=>x+1);');
		assert.deepEqual(r.codes, []);
		assert.equal(r.bindings.n, 'i32');
		assert.equal(r.bindings.p, undefined);
	}
});

test('non-numeric constraints and polymorphic this never require a scalar width', () => {
	const ok = check('class Socket { same(other:Socket|undefined){return this===other;} }' +
		'function compare<T extends boolean>(x:T){return x===false;}' +
		'function equal<T extends NativeNumeric>(x:T,y:T){return x===y;}');
	assert.deepEqual(ok.codes, []);
	for (const bound of ['', ' extends NativeNumeric', ' extends boolean | i32'])
		assert.ok(check('function compare<T' + bound + '>(x:T){return x===0;}').codes.includes(98026));
});

test('inferred parameters, fields, getters and method results retain their widths in structural checks', () => {
	const sample = 'class C { value=10; get count(){return 2;} m(x=10){return x;} async n(){return 1;} }';
	const signature = 'interface F { value:i32; count:i32; m(x?:i32):i32; n():Promise<i32>; }';
	const direct = sample.replace('class C', 'class C implements F');
	const indirect = sample + 'function invoke(receiver:F){} invoke(new C());';
	for (const src of [direct, indirect]) {
		assert.deepEqual(check(signature + src).codes, []);
		for (const field of ['value:i32', 'count:i32', 'x?:i32', '):i32', 'Promise<i32>']) {
			const result = check(signature.replace(field, field.replace('i32', 'f64')) + src);
			assert.ok(result.codes.includes(field.startsWith('value') || field.startsWith('count') ? 98019 : 98020), field);
		}
	}
});

test('verified Math results inform offset writes without blessing projected or shadowed functions', () => {
	const body = 'let offset=0;const end=Math.min(10,offset+length);offset=end;';
	const integer = check('function read(length:i32){' + body + '}');
	assert.deepEqual(integer.codes, []);
	assert.equal(integer.bindings.end, 'i32');
	assert.ok(check('function read(length:f32){' + body + '}').codes.includes(98016));
	assert.ok(check('function read(Math:{min(a:i32,b:i32):f64},length:i32){' + body + '}').codes.includes(98016));
});

test('generic constructor inference preserves machine storage through aliases, reads, writes and callbacks', () => {
	const base = 'type Data<T>=T extends f64?T:T extends object?{readonly [K in keyof T]:Data<T[K]>}:never;' +
		'class Shared<T>{constructor(public value:Data<T>){} read():Data<T>{return this.value;}' +
		'write(x:Data<T>):void{} update(f:(x:Data<T>)=>Data<T>):void{}}' +
		'class Box<T>{constructor(public value:T){}} declare const high:u64;' +
		'const next=high+1;const alias=next;const C=Shared;const name="value";';
	const sources = base + 'const a=new C(alias);const ref=a;const v=ref.value;const x=ref.read();' +
		'ref.write(5);ref.update(n=>n+1);let count=0;count=ref.read();' +
		'const b=new Box(high+1);const exact=b.value;const direct=new Shared(high+1);' +
		'const data={next};const p=new C(data);const through=p.value.next;' +
		'const element=new C([high+1]).read()[0];const keyed=new Box({[name]:high+1}).value.value;' +
		'const nested=new C({...data}).read().next;const typed=new C<u64>(high+1);const known=typed.value;' +
		'function get<T>(box:Box<T>):T{return box.value;}const forwarded=get(new Box(high+1));';
	for (const pointer of [32, 64]) {
		const r = check(sources, { pointer });
		assert.deepEqual(r.diagnostics.map(d => d.messageText), []);
		for (const key of ['v','x','n','count','exact','through','element','keyed','nested','known','forwarded'])
			assert.equal(r.bindings[key], 'u64', key);
	}
	for (const tail of ['const bad:Box<f64>=newBox;', 'let copy=newBox;const other=new Box<f64>(1);copy=other;',
		'function store(v:Box<f64>){} store(newBox);'])
		assert.deepEqual(check(base + 'const newBox=new Box(high+1);' + tail).codes, [98019], tail);
});

test('numeric class substitutions follow imported identities and leave the original TS projection untouched', () => {
	const result = checkFiles('main.ts', {
		'box.ts': 'export type Wide=u64; export class Box<T>{constructor(public v:T){} read():T{return this.v;}}' +
			'export function make(hi:Wide){return new Box(hi+1);}',
		'main.ts': 'import {Box as B, make, Wide} from "./box";type u64=string;declare const hi:Wide;' +
			'const instance=new B(hi+1);const x=instance.v;const y=make(hi).read();',
	});
	assert.deepEqual(result.codes, []);
	assert.equal(result.bindings.x, 'u64');
	assert.equal(result.bindings.y, 'u64');
	const site = result.source.statements[3].declarationList.declarations[0].initializer;
	assert.equal(site.typeArguments, undefined);
	const checker = result.program.getTypeChecker();
	assert.equal(checker.getTypeArguments(checker.getTypeAtLocation(site))[0], checker.getNumberType());
});

test('constructor widths honor context, shared storage and by-value joins', () => {
	const r = check('class Box<T>{constructor(public x:T){}} class Pair<T>{constructor(public x:T,y:T){}}' +
		'class Joined<T>{constructor(public x:T,items:T[]){}}declare const high:u64;declare const byte:u8;' +
		'declare const buffer:u64[];const a:Box<u8>=new Box(1);const v=a.x;const n=new Joined(0,buffer).x;' +
		'const mixed=new Pair(byte,high).x;const real=new Pair(high+1,0.25).x;');
	assert.deepEqual(r.diagnostics.map(d => d.code), [98108]);
	assert.equal(r.bindings.v, 'u8');
	assert.equal(r.bindings.n, 'u64');
	assert.equal(r.bindings.mixed, 'u64');
	assert.equal(r.bindings.real, 'f32');
});

test('implicit constructors project through reordered, repeated and fixed base arguments', () => {
	const r = check('class Pair<X,Y>{constructor(public first:X,public second:Y){}}' +
		'class Flip<U,V> extends Pair<V,U>{} class Named<W> extends Flip<string,W>{}' +
		'class Both<T> extends Pair<T,T>{} declare const high:u64;' +
		'const a=new Flip(high+1,1);const wide=a.first;const narrow=a.second;' +
		'const b=new Named(high+1,"label");const named=b.first;' +
		'const c=new Both(1,high+1);const left=c.first;const right=c.second;');
	assert.deepEqual(r.diagnostics.map(d => d.code), []);
	for (const key of ['wide','named','left','right']) assert.equal(r.bindings[key], 'u64', key);
	assert.equal(r.bindings.narrow, 'i32');
});

test('an arbitrary conditional wrapper cannot claim the unchanged scalar layout', () => {
	const base = 'type Leaf<T>=T extends object?{[K in keyof T]:Leaf<T[K]>}:T;' +
		'class Cell<T>{constructor(public value:Leaf<T>){}} declare const high:u64;' +
		'const next=high+1;const alias=next;const C=Cell;';
	for (const call of ['new C(alias)', 'new Cell({next})', 'new C([high+1])']) {
		const r = check(base + call + ';');
		assert.deepEqual(r.codes, [98019], call);
		assert.match(r.diagnostics[0].messageText, /u64.*f64.*constructor type argument/);
	}
	// The declared field is known to be u64 here, and the wrapper maps it.
	assert.throws(() => compileSource(base.replace('declare const high:u64', 'const high:u64=5') + 'const data={n:next};new Cell({...data});', { fileName: 'main.ts' }),
		/u64 cannot become a type mapped from u64/);
});

test('structural aliases, generic classes and forwarded bounds retain storage constraints', () => {
	const bar = 'declare function read<U extends i32>(v:U):U;';
	const box = 'class Box<T extends u8>{constructor(public value:T){}} declare const hi:u64;';
	for (const program of [
		box + 'new Box(hi);', box + 'new Box<u64>(hi);',
		'class Empty<T extends u8>{x?:T;}new Empty<u64>();',
		'type Field<T>={v:T};type Alias<T>=Field<T>;function f(a:Alias<u64>){const b:Field<i32>=a;}',
		bar + 'function f<T extends u8|i32>(x:T){return read(x);}',
		bar + 'function f<T extends u8|i32>(x:T){return read<T>(x);}',
	]) assert.deepEqual(check(program).codes, [98019], program);
	assert.deepEqual(check(bar + 'function ok<T extends i32>(v:T){return read(v);}').codes, []);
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
	assert.equal(r.bindings.velocity, 'f32');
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
