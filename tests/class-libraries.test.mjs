// SilicTS class/decorator behavior compared with TypeScript's standard emit.
// Project license not selected.
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(import.meta.dirname, '..'), output = join(root, 'out');
const runtime = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'class-libraries-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });

function compare(source, files = {}) {
	const fileName = join(temporary, `case-${sequence++}.ts`), binary = compileSource(source, { fileName, files });
	assert.equal(binary.subarray(0, 4).toString(), CURRENT_PACKAGE_MAGIC);
	const packageName = `${fileName}.uvm`; writeFileSync(packageName, binary);
	const actual = spawnSync(runtime, [packageName], { cwd: root, input: 'quit\n', encoding: 'latin1', timeout: 10000, windowsHide: true });
	assert.equal(actual.error, undefined); assert.equal(actual.status, 0, actual.stderr || actual.stdout);
	const snapshot = decodeOutput(actual.stdout)[0];
	assert.equal(snapshot.faulted, false, actual.stdout);
	if (Object.keys(files).length) return snapshot.logs;
	const javascript = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, useDefineForClassFields: true } }).outputText;
	const expected = spawnSync(process.execPath, ['--input-type=module', '--eval', javascript], { encoding: 'utf8', timeout: 10000, windowsHide: true });
	assert.equal(expected.error, undefined); assert.equal(expected.status, 0, expected.stderr);
	assert.deepEqual(snapshot.logs, expected.stdout.replace(/\r?\n$/, '').split(/\r?\n/).filter(Boolean));
	return snapshot.logs;
}

function reject(source, diagnostic) {
	assert.throws(() => compileSource(source, { fileName: join(temporary, `rejected-${sequence++}.ts`) }), diagnostic);
}

test('instances retain independent mutable fields, constructor parameters and method receivers', () => compare(`
	class Counter { constructor(public value:int=1) {} add(n:int=1){this.value+=n;return this.value;} }
	const a=new Counter(),b=new Counter(10);console.log(a.add(4),b.add(),a.value,b.value,a===b,a instanceof Counter);
`));

test('derived constructors, overridden methods and super calls preserve dynamic instances', () => compare(`
	class Base { value=2; constructor(n:int){this.value=n;} read(){return this.value;} }
	class Child extends Base { extra=3; constructor(n:int){super(n+1);this.extra++;} override read(){return super.read()+this.extra;} }
	const c=new Child(5);console.log(c.read(),c.value,c.extra,c instanceof Base,c instanceof Child);
`));

test('getters/setters and inherited accessors use the actual receiver', () => compare(`
	class Base { raw=2;get value(){return this.raw;}set value(n:int){this.raw=n*2;} }
	class Child extends Base { override get value(){return super.value+1;}override set value(n:int){super.value=n+1;} }
	const c=new Child();c.value=3;console.log(c.value,c.raw);const alias=c;alias.value=5;console.log(c.value);
`));

test('field initializers define own properties and preserve base/derived initialization order', () => compare(`
	function mark(name:string,value:int){console.log(name);return value;}
	class Base { x=mark('base field',1);constructor(){console.log('base body',this.x);} }
	class Child extends Base { y=mark('derived field',2);constructor(){super();console.log('derived body',this.x,this.y);} }
	const c=new Child();console.log(c.x,c.y,Object.keys(c).join(','));
`));

test('explicit method receivers and initialized arrow fields preserve receiver behavior', () => compare(`
	class Counter { value=3;arrow:()=>int=()=>0;constructor(){this.arrow=()=>this.value;}read(){return this.value;} }
	const c=new Counter(),d=new Counter();d.value=7;
	const arrow=c.arrow;console.log(c.read.call(d),arrow(),c.arrow===c.arrow,c.arrow===d.arrow);
`));

test('this-using methods cannot be extracted without a receiver', () => reject(`
	class Counter { value=3;read(){return this.value;} }
	const c=new Counter();const read=c.read;console.log(read());
`, /this-using method cannot be extracted/));

test('modern method decorators replace methods with receiver-aware functions', () => compare(`
	function double(method:(this:Counter,n:int)=>int,context:ClassMethodDecoratorContext<Counter,(this:Counter,n:int)=>int>){
		console.log(context.kind,String(context.name));
		return function(this:Counter,n:int){return method.call(this,n)*2;};
	}
	class Counter { value=2;@double add(n:int){return this.value+n;} }
	console.log(new Counter().add(3));
`));

test('modern field decorators transform each instance and run extra initializers', () => compare(`
	function adjust(_value:undefined,context:ClassFieldDecoratorContext<Counter,int>){
		context.addInitializer(function(this:Counter){console.log('extra',this.value);});
		return function(this:Counter,value:int){console.log('field',value);return value+3;};
	}
	class Counter { @adjust value=2; }
	console.log(new Counter().value,new Counter().value);
`));

test('modern method decorator addInitializer runs before instance fields', () => compare(`
	function observe(method:(this:Counter)=>int,context:ClassMethodDecoratorContext<Counter,(this:Counter)=>int>){
		context.addInitializer(function(this:Counter){console.log('initializer');});return method;
	}
	function initial(){console.log('field');return 4;}
	class Counter { value=initial();@observe read(){return this.value;} }
	console.log(new Counter().read());
`));

test('method decorator initializers cannot read fields before initialization', () => reject(`
	function observe(method:(this:Counter)=>int,context:ClassMethodDecoratorContext<Counter,(this:Counter)=>int>){
		context.addInitializer(function(this:Counter){console.log(this.value);});return method;
	}
	class Counter { value=4;@observe read(){return this.value;} }
	console.log(new Counter().read());
`, /initializ|incomplete/));

test('modern class decorators may observe and initialize the completed constructor', () => compare(`
	function registered(value:typeof Counter,context:ClassDecoratorContext<typeof Counter>){
		console.log(context.kind,String(context.name));context.addInitializer(function(){console.log('ready');});return value;
	}
	@registered class Counter { value=5; }
	console.log(new Counter().value,typeof Counter);
`));

test('class and instance state crosses imported source-module boundaries', () => {
	assert.deepEqual(compare(`import { Counter } from './counter';const c=new Counter(3);console.log(c.read(),c instanceof Counter);`, {
		'counter.ts': `export class Counter { constructor(public value:int){}read(){return this.value;} }`,
	}), ['3 true']);
});

test('class methods propagate explicit exceptions through finally', () => compare(`
	class Worker { run(){try{throw new Error('failure');}finally{console.log('cleanup');}} }
	try{new Worker().run();}catch(error){if(error instanceof Error)console.log(error.message);}
`));

test('static fields, blocks, inherited static methods and super use constructor receivers', () => compare(`
	class Base {static value=2;static read(){return this.value;}}
	class Child extends Base {static extra=3;static {this.extra++;}static override read(){return super.read()+this.extra;}}
	console.log(Base.read(),Child.read(),Child.extra,Child.value);
`));

test('field initialization cannot read constructor parameter properties before initialization', () => reject(`
	class Counter { snapshot=this.read();constructor(public value=2){}read(){return this.value;} }
	const c=new Counter();console.log(c.snapshot,c.value);
`, /Instance field initializers cannot use this before all fields are initialized/));

test('constructor bodies can snapshot initialized parameter properties', () => compare(`
	class Counter { snapshot=0;constructor(public value=2){this.snapshot=this.value;} }
	const c=new Counter();console.log(c.snapshot,c.value);
`));

test('modern class decorator can replace a class with a subclass', () => compare(`
	function enhanced(Base:typeof Counter,context:ClassDecoratorContext<typeof Counter>){return class extends Base {override read(){return super.read()+10;}};}
	@enhanced class Counter {value=2;read(){return this.value;}}
	const c=new Counter();console.log(c.read(),c instanceof Counter);
`));

test('stacked field decorators preserve evaluation, application and initializer order', () => compare(`
	function change(label:string){console.log('evaluate',label);return function(_value:undefined,context:ClassFieldDecoratorContext<Counter,int>){
		console.log('apply',label);return function(value:int){console.log('initialize',label);return value+1;};};}
	class Counter {@change('outer') @change('inner') value=2;}
	console.log(new Counter().value);
`));

test('getter and setter decorators preserve receiver and return semantics', () => compare(`
	function double(get:(this:Counter)=>int,context:ClassGetterDecoratorContext<Counter,int>){return function(this:Counter){return get.call(this)*2;};}
	function adjust(set:(this:Counter,n:int)=>void,context:ClassSetterDecoratorContext<Counter,int>){return function(this:Counter,n:int){set.call(this,n+1);};}
	class Counter {raw=2;@double get value(){return this.raw;}@adjust set value(n:int){this.raw=n;}}
	const c=new Counter();c.value=4;console.log(c.value,c.raw);
`));

test('private fields and methods have lexical brands and remain hidden from enumeration', () => compare(`
	class Counter { #value=2;#add(n:int){this.#value+=n;return this.#value;}read(){return this.#add(3);}has(value:object){return #value in value;} }
	class Other {#value=9;}
	const c=new Counter();console.log(c.read(),c.has(c),c.has(new Other()),Object.keys(c).join(','));
`));

test('private accessors and callbacks retain the enclosing class environment', () => compare(`
	class Counter { #value=2;get #doubled(){return this.#value*2;}set #doubled(value:int){this.#value=value/2;}
		set(value:int){this.#doubled=value;} reader(){return ()=>this.#doubled;}}
	const c=new Counter();const read=c.reader();c.set(12);console.log(read());
`));

test('auto-accessor decorators replace get/set and transform initial values', () => compare(`
	function scaled(value:ClassAccessorDecoratorTarget<Counter,int>,context:ClassAccessorDecoratorContext<Counter,int>){
		console.log(context.kind,String(context.name));return {
			init(initial:int){return initial+1;},
			get(this:Counter){return value.get.call(this)*2;},
			set(this:Counter,next:int){value.set.call(this,next+1);}
		};
	}
	class Counter { @scaled accessor value=2; }
	const c=new Counter();console.log(c.value,Object.keys(c).join(','));c.value=8;console.log(c.value);
`));

test('private field decorators expose controlled access while keeping storage private', () => compare(`
	function add(_value:undefined,context:ClassFieldDecoratorContext<Counter,int>){
		console.log(context.private,String(context.name));context.addInitializer(function(this:Counter){console.log(context.access.has(this),context.access.get(this));});return (value:int)=>value+3;
	}
	class Counter {@add #value=2;read(){return this.#value;}}
	console.log(new Counter().read());
`));

test('class decorators apply before static initialization and class initializers run last', () => compare(`
	function observe(value:typeof Counter,context:ClassDecoratorContext<typeof Counter>){console.log('decorate');context.addInitializer(function(){console.log('ready',value.value);});}
	function mark(){console.log('field');return 7;}
	@observe class Counter {static value=mark();static {console.log('block',this.value);}}
	console.log(Counter.value);
`));

test('large class declarations reuse temporary registers across members', () => compare(`
	class Many {a=1;b=2;c=3;d=4;e=5;f=6;g=7;h=8;i=9;j=10;k=11;l=12;sum(){return this.a+this.b+this.c+this.d+this.e+this.f+this.g+this.h+this.i+this.j+this.k+this.l;}}
	console.log(new Many().sum());
`));

test('private auto-accessors use hidden storage and decorated accessors', () => compare(`
	function doubled(target:ClassAccessorDecoratorTarget<Counter,int>,context:ClassAccessorDecoratorContext<Counter,int>){
		console.log(context.private);return {get(this:Counter){return target.get.call(this)*2;}};
	}
	class Counter {@doubled accessor #value=3;read(){return this.#value;}write(value:int){this.#value=value;} }
	const c=new Counter();console.log(c.read());c.write(5);console.log(c.read(),Object.keys(c).length);
`));

test('mixed decorators evaluate first and apply in standard static/member groups', () => compare(`
	function mark(label:string){console.log('evaluate',label);return function<T>(value:T,context:{readonly kind:string}){console.log('apply',label,context.kind);};}
	@mark('class') class Mixed {
		@mark('field') field=1;
		@mark('static field') static field=2;
		@mark('method') method(){}
		@mark('static method') static method(){}
		@mark('accessor') accessor value=3;
		@mark('static accessor') static accessor value=4;
	}
	console.log(new Mixed().value,Mixed.value);
`));

test('computed accessor pairs preserve their own getter and setter', () => compare(`
	const key='value';
	class Item {stored=1;get [key](){return this.stored;}set [key](v:int){this.stored=v;}}
	const item=new Item();item.value=3;console.log(item.value,item.stored);
`));

test('base fields run before parameter defaults while derived fields follow super', () => compare(`
	function mark(label:string){console.log(label);return 0;}
	class Base {field=mark('base field');constructor(value=mark('base param')){console.log('base body');}}
	class Derived extends Base {override field=mark('derived field');constructor(value=mark('derived param')){super();console.log('derived body');}}
	new Base();new Derived();
`));

test('fixed argument method calls retain evaluation order, rest, defaults and throws', () => compare(`
function mark(label:string,value:int){console.log(label);return value;}
class Calls {
 value=10;
 get chosen(){console.log('get');return (a:int,b:int,...rest:int[])=>this.sum(a,b,...rest);}
 sum(a:int=1,b:int=2,...rest:int[]){console.log('body',this.value,a,b,rest.join(','));return this.value+a+b;}
 run(){return this.chosen(mark('first',3),mark('second',4),5,6);}
 wide(a:int,b:int,c:int,d:int,e:int,f:int,g:int,h:int,i:int,j:int,k:int){return this.value+a+b+c+d+e+f+g+h+i+j+k;}
 fail():int{throw new Error('argument');}
}
const calls=new Calls();
console.log('direct',calls.run(),calls.sum(),calls.wide(1,2,3,4,5,6,7,8,9,10,11));
const args:[int,int,int]=[3,4,5];console.log('spread',calls.sum(...args));
try{calls.chosen(calls.fail(),mark('unreachable',9));}catch(error){console.log('caught');}
`));

test('undecorated classes evaluate computed keys, static and instance privates and blocks in source order', () => compare(`
	const order:string[]=[];
	const keys={
		get alpha(){order.push('key alpha');return 'alpha' as const;},
		get beta(){order.push('key beta');return 'beta' as const;},
		get gamma(){order.push('key gamma');return 'gamma' as const;},
		get delta(){order.push('key delta');return 'delta' as const;},
	};
	function init<T>(name:string,value:T):T{order.push('init '+name);return value;}
	class Plain {
		static #count=init('static #count',0);
		static [keys.alpha]=init('static alpha',1);
		[keys.beta]=init('beta',2);
		#secret=init('#secret',3);
		static {order.push('static block '+this.#count+' '+this.alpha);this.#count=5;}
		get #twice(){return this.#secret*2;}
		set #twice(value:int){this.#secret=value/2;}
		#bump(){return ++this.#secret;}
		static #make(){return new this();}
		static create(){this.#count++;return this.#make();}
		static get count(){return this.#count;}
		read(){return [this.#secret,this.#twice,this.#bump()].join('/');}
		write(value:int){this.#twice=value;return this.#secret;}
		static has(value:object){return #secret in value;}
		[keys.gamma](){return 'gamma';}
		static [keys.delta](){return 'delta';}
	}
	console.log(order.join(','));order.length=0;
	const plain=Plain.create();
	console.log(order.join(','),Plain.count,plain.read(),plain.write(40),plain.read(),plain.beta,plain.gamma(),Plain.delta(),Plain.alpha);
	console.log(Plain.has(plain),Plain.has({}),Object.keys(plain).join(','),Object.keys(Plain).join(','));
`));

test('undecorated class expressions get fresh brands and auto-accessors keep hidden storage', () => compare(`
	function makeClass(start:int){return class {#value=start;static check(other:object){return #value in other;}read(){return this.#value;}};}
	const A=makeClass(1),B=makeClass(2),a=new A(),b=new B();
	console.log(A.check(a),A.check(b),B.check(b),B.check(a),a.read(),b.read(),A===B);
	class Auto {
		accessor value=3;
		static accessor total=4;
		accessor #hidden=5;
		static accessor #shared=6;
		bump(){this.#hidden+=this.value;Auto.#shared++;return this.#hidden+Auto.#shared;}
	}
	const auto=new Auto();auto.value=10;Auto.total++;
	console.log(auto.value,Auto.total,auto.bump(),auto.bump(),Object.keys(auto).length,'value' in auto);
`));

test('undecorated derived classes initialize fields after super and arrows use super with this', () => compare(`
	class Base {
		base=1;label:string;
		constructor(label:string){this.label=label;console.log('base body',this.base);}
		describe(){return 'base '+this.label;}
		static make(){return 'static '+this.name;}
	}
	class Derived extends Base {
		derivedField=2;
		#extra="";
		arrow=()=>super.describe()+'!';
		count:int;
		constructor(label:string,count:int){
			const before=()=>count;console.log('before super',before());
			super(label+before());this.count=count;
			this.derivedField=this.base+1;this.#extra='derived '+this.label;
			console.log('after super',this.derivedField,this.#extra,this.arrow(),this.count);
		}
		override describe(){return 'derived '+this.label;}
		extra(){return this.#extra;}
		later(){const read=()=>super.describe();return read();}
		static override make(){return super.make()+'+';}
	}
	const derived=new Derived('x',2);
	console.log(derived.describe(),derived.extra(),derived.later(),Derived.make(),derived instanceof Base,Object.keys(derived).join(','));
	class Leaf extends Derived {}
	const leaf=new Leaf('leaf',3);console.log(leaf.extra(),leaf.arrow(),Leaf.make(),leaf instanceof Derived);
	abstract class Shape {declare tag:string;abstract area():int;describe(){return 'area '+this.area();}}
	class Square extends Shape {;constructor(private side:int){super();}area(){return this.side*this.side;}}
	console.log(new Square(3).describe(),'tag' in new Square(1));
`));

test('derived field initializers cannot read an incomplete receiver', () => reject(`
	class Base {base=1;}
	class Derived extends Base {derived=this.base+1;}
	new Derived();
`, /Instance field initializers cannot use this/));

test('undecorated classes keep symbol-keyed generator methods', () => compare(`
	class Pair implements Iterable<int> {
		constructor(readonly first:int,readonly second:int){}
		*[Symbol.iterator]():Generator<int,void,undefined>{yield this.first;yield this.second;}
	}
	const pair=new Pair(4,5);let sum=0;for(const value of pair)sum+=value;
	console.log(sum,[...pair].join(','));
`));

test('parameter properties are declared before fields and their parameters stay ordinary locals', () => compare(`
	class Base {label:string;constructor(label:string){this.label=label;}}
	class Derived extends Base {
		read:()=>int;
		constructor(label:string,public count:int,private readonly step=count*2){
			super(label+count);this.read=()=>count+this.step;count++;
		}
		total(){return this.count+this.step;}
	}
	class Plain {
		snapshot=1;
		constructor(public count:int){console.log('body',count+1,this.count,this.snapshot);count=9;console.log('after',count,this.count);}
	}
	const d=new Derived('x',2);
	console.log(d.label,d.count,d.read(),d.total(),Object.keys(d).join(','),JSON.stringify(new Plain(2)));
`));

/** Instructions one package executes before its first snapshot. */
function executed(source) {
	const fileName = join(temporary, `case-${sequence++}.ts`), packageName = `${fileName}.uvm`;
	writeFileSync(packageName, compileSource(source, { fileName }));
	const run = spawnSync(runtime, [packageName], { cwd: root, input: 'quit\n', encoding: 'latin1', timeout: 10000, windowsHide: true });
	assert.equal(run.status, 0, run.stderr);
	const snapshot = decodeOutput(run.stdout)[0];
	assert.equal(snapshot.faulted, false, run.stdout);
	return snapshot.metrics.instructions;
}

test('undecorated class construction runs no decorator bookkeeping', () => {
	// A plain class constructs with operations 27 and OBJECT and one INVOKE of a
	// constructor that defines its fields directly: 90 instructions per new Point
	// when this was written, against 435 with the decorator lowering. The list
	// keeps each object. Registers would hold the fields of one that nobody else sees.
	const point = count => executed(`
		class Point {x:int;y:int;z:int;constructor(x:int,y:int,z:int){this.x=x;this.y=y;this.z=z;}}
		const all=[new Point(0,0,0)];for(let i=0;i<${count};i++)all.push(new Point(i,1,2));console.log(all.length);
	`);
	const loop = count => executed(`const all=[0];for(let i=0;i<${count};i++)all.push(i);console.log(all.length);`);
	const perConstruction = (point(10) - point(0) - (loop(10) - loop(0))) / 10;
	// A list of integers needs one more instruction for each of them than a list of records.
	assert.ok(perConstruction >= 0 && perConstruction <= 100, `new Point executed ${perConstruction} instructions`);
});
// Box<T> leads to Box<U>, Box<Box<T>> and Box<T[]>, so the types have no end.
test('a generic class can return itself with another type argument', () => compare(`
	class Box<T> {
		constructor(readonly v: T) {}
		map<U>(f: (v: T) => U): Box<U> { return new Box<U>(f(this.v)); }
		wrap(): Box<Box<T>> { return new Box<Box<T>>(this); }
		list(): Box<T[]> { return new Box<T[]>([this.v]); }
	}
	class Query<T> {
		constructor(private items: T[]) {}
		map<U>(f: (v: T) => U): Query<U> { return new Query<U>(this.items.map(f)); }
		filter(f: (v: T) => boolean): Query<T> { return new Query<T>(this.items.filter(f)); }
		pairs(): Query<[T, int]> { return new Query<[T, int]>(this.items.map((v, i) => [v, i])); }
		all(): T[] { return this.items; }
	}
	const box = new Box(3);
	console.log(box.map(x => 'a' + x).v, box.wrap().v.v, box.list().map(l => l.length).v);
	console.log(new Query([1, 2, 3]).filter(x => x > 1).map(x => 'n' + x).pairs().map(p => p[0] + p[1]).all().join());
`));

test('an unknown type argument inside such a class is an error', () => reject(`
	class Box<T> { constructor(readonly v: T) {} odd(): Box<unknown> { return new Box<unknown>(1); } }
	console.log(new Box(3).v);
`, /unknown is not supported/));

test('decorators cannot use any as an unchecked contract', () => reject(`
	function observe(value:any,context:{readonly kind:string}){console.log(context.kind);}
	@observe class Item {}
`, /any is not supported/));

test('class prototypes cannot be fabricated with Object.create', () => reject(`
	class Item {value=1;}
	const prototype=new Item();const forged=Object.create(prototype);console.log(forged);
`, /not assignable to parameter of type 'null'|Object.create only accepts null/));
