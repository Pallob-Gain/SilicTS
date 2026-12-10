// SilicTS class/decorator behavior compared with TypeScript's standard emit.
// Project license not selected.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = resolve(import.meta.dirname, '..'), output = join(root, 'out');
const runtime = join(root, 'target/debug', process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');
let temporary, sequence = 0;
before(() => { mkdirSync(output, { recursive: true }); temporary = mkdtempSync(join(output, 'class-libraries-')); });
after(() => { if (temporary) { assert.equal(dirname(resolve(temporary)), output); rmSync(temporary, { recursive: true, force: true }); } });

function compare(source, files = {}) {
	const fileName = join(temporary, `case-${sequence++}.ts`), binary = compileSource(source, { fileName, files });
	assert.equal(binary.subarray(0, 4).toString(), 'UVMQ');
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

test('instances retain independent mutable fields, constructor parameters and method receivers', () => compare(`
	class Counter { constructor(public value:number=1) {} add(n:number=1){this.value+=n;return this.value;} }
	const a=new Counter(),b=new Counter(10);console.log(a.add(4),b.add(),a.value,b.value,a===b,a instanceof Counter);
`));

test('derived constructors, overridden methods and super calls preserve dynamic instances', () => compare(`
	class Base { value=2; constructor(n:number){this.value=n;} read(){return this.value;} }
	class Child extends Base { extra=3; constructor(n:number){super(n+1);this.extra++;} read(){return super.read()+this.extra;} }
	const c=new Child(5);console.log(c.read(),c.value,c.extra,c instanceof Base,c instanceof Child);
`));

test('getters/setters and inherited accessors use the actual receiver', () => compare(`
	class Base { raw=2;get value(){return this.raw;}set value(n:number){this.raw=n*2;} }
	class Child extends Base { get value(){return super.value+1;}set value(n:number){super.value=n+1;} }
	const c=new Child();c.value=3;console.log(c.value,c.raw);const alias=c;alias.value=5;console.log(c.value);
`));

test('field initializers define own properties and preserve base/derived initialization order', () => compare(`
	function mark(name:string,value:number){console.log(name);return value;}
	class Base { x=mark('base field',1);constructor(){console.log('base body',this.x);} }
	class Child extends Base { y=mark('derived field',2);constructor(){super();console.log('derived body',this.x,this.y);} }
	const c=new Child();console.log(c.x,c.y,Object.keys(c).join(','));
`));

test('method references and arrow fields preserve JavaScript receiver behavior', () => compare(`
	class Counter { value=3;read(){return this.value;}arrow=()=>this.value; }
	const c=new Counter(),d=new Counter();d.value=7;
	const read=c.read,arrow=c.arrow;console.log(read.call(d),arrow(),c.read===c.read,c.read===d.read);
`));

test('modern method decorators replace methods with receiver-aware functions', () => compare(`
	function double(method:(this:Counter,n:number)=>number,context:ClassMethodDecoratorContext){
		console.log(context.kind,String(context.name));
		return function(this:Counter,n:number){return method.call(this,n)*2;};
	}
	class Counter { value=2;@double add(n:number){return this.value+n;} }
	console.log(new Counter().add(3));
`));

test('modern field decorators transform each instance and run extra initializers', () => compare(`
	function adjust(_value:undefined,context:ClassFieldDecoratorContext<Counter,number>){
		context.addInitializer(function(this:Counter){console.log('extra',this.value);});
		return function(this:Counter,value:number){console.log('field',value);return value+3;};
	}
	class Counter { @adjust value=2; }
	console.log(new Counter().value,new Counter().value);
`));

test('modern method decorator addInitializer runs before instance fields', () => compare(`
	function observe(method:(this:Counter)=>number,context:ClassMethodDecoratorContext<Counter>){
		context.addInitializer(function(this:Counter){console.log('initializer',this.value);});return method;
	}
	class Counter { value=4;@observe read(){return this.value;} }
	console.log(new Counter().read());
`));

test('modern class decorators may observe and initialize the completed constructor', () => compare(`
	function registered(value:typeof Counter,context:ClassDecoratorContext){
		console.log(context.kind,String(context.name));context.addInitializer(function(){console.log('ready');});return value;
	}
	@registered class Counter { value=5; }
	console.log(new Counter().value,typeof Counter);
`));

test('class and instance state crosses imported source-module boundaries', () => {
	assert.deepEqual(compare(`import { Counter } from './counter';const c=new Counter(3);console.log(c.read(),c instanceof Counter);`, {
		'counter.ts': `export class Counter { constructor(public value:number){}read(){return this.value;} }`,
	}), ['3 true']);
});

test('class methods propagate explicit exceptions through finally', () => compare(`
	class Worker { run(){try{throw new Error('failure');}finally{console.log('cleanup');}} }
	try{new Worker().run();}catch(error){if(error instanceof Error)console.log(error.message);}
`));

test('static fields, blocks, inherited static methods and super use constructor receivers', () => compare(`
	class Base {static value=2;static read(){return this.value;}}
	class Child extends Base {static extra=3;static {this.extra++;}static read(){return super.read()+this.extra;}}
	console.log(Base.read(),Child.read(),Child.extra,Child.value);
`));

test('instance fields initialize before TypeScript constructor parameter properties', () => compare(`
	class Counter { snapshot=this.read();constructor(public value=2){}read(){return this.value;} }
	const c=new Counter();console.log(c.snapshot,c.value);
`));

test('modern class decorator can replace a class with a subclass', () => compare(`
	function enhanced(Base:typeof Counter,context:ClassDecoratorContext){return class extends Base {read(){return super.read()+10;}};}
	@enhanced class Counter {value=2;read(){return this.value;}}
	const c=new Counter();console.log(c.read(),c instanceof Counter);
`));

test('stacked field decorators preserve evaluation, application and initializer order', () => compare(`
	function change(label:string){console.log('evaluate',label);return function(_value:undefined,context:ClassFieldDecoratorContext){
		console.log('apply',label);return function(value:number){console.log('initialize',label);return value+1;};};}
	class Counter {@change('outer') @change('inner') value=2;}
	console.log(new Counter().value);
`));

test('getter and setter decorators preserve receiver and return semantics', () => compare(`
	function double(get:(this:Counter)=>number,context:ClassGetterDecoratorContext){return function(this:Counter){return get.call(this)*2;};}
	function adjust(set:(this:Counter,n:number)=>void,context:ClassSetterDecoratorContext){return function(this:Counter,n:number){set.call(this,n+1);};}
	class Counter {raw=2;@double get value(){return this.raw;}@adjust set value(n:number){this.raw=n;}}
	const c=new Counter();c.value=4;console.log(c.value,c.raw);
`));

test('private fields and methods have lexical brands and remain hidden from enumeration', () => compare(`
	class Counter { #value=2;#add(n:number){this.#value+=n;return this.#value;}read(){return this.#add(3);}has(value:object){return #value in value;} }
	class Other {#value=9;}
	const c=new Counter();console.log(c.read(),c.has(c),c.has(new Other()),Object.keys(c).join(','));
`));

test('private accessors and callbacks retain the enclosing class environment', () => compare(`
	class Counter { #value=2;get #doubled(){return this.#value*2;}set #doubled(value:number){this.#value=value/2;}
		set(value:number){this.#doubled=value;} reader(){return ()=>this.#doubled;}}
	const c=new Counter();const read=c.reader();c.set(12);console.log(read());
`));

test('auto-accessor decorators replace get/set and transform initial values', () => compare(`
	function scaled(value:ClassAccessorDecoratorTarget<Counter,number>,context:ClassAccessorDecoratorContext<Counter,number>){
		console.log(context.kind,String(context.name));return {
			init(initial:number){return initial+1;},
			get(this:Counter){return value.get.call(this)*2;},
			set(this:Counter,next:number){value.set.call(this,next+1);}
		};
	}
	class Counter { @scaled accessor value=2; }
	const c=new Counter();console.log(c.value,Object.keys(c).join(','));c.value=8;console.log(c.value);
`));

test('private field decorators expose controlled access while keeping storage private', () => compare(`
	function add(_value:undefined,context:ClassFieldDecoratorContext<Counter,number>){
		console.log(context.private,String(context.name));context.addInitializer(function(this:Counter){console.log(context.access.has(this),context.access.get(this));});return (value:number)=>value+3;
	}
	class Counter {@add #value=2;read(){return this.#value;}}
	console.log(new Counter().read());
`));

test('class decorators apply before static initialization and class initializers run last', () => compare(`
	function observe(value:typeof Counter,context:ClassDecoratorContext){console.log('decorate',value.value);context.addInitializer(function(){console.log('ready',value.value);});}
	function mark(){console.log('field');return 7;}
	@observe class Counter {static value=mark();static {console.log('block',this.value);}}
	console.log(Counter.value);
`));

test('large class declarations reuse temporary registers across members', () => compare(`
	class Many {a=1;b=2;c=3;d=4;e=5;f=6;g=7;h=8;i=9;j=10;k=11;l=12;sum(){return this.a+this.b+this.c+this.d+this.e+this.f+this.g+this.h+this.i+this.j+this.k+this.l;}}
	console.log(new Many().sum());
`));

test('private auto-accessors use hidden storage and decorated accessors', () => compare(`
	function doubled(target:ClassAccessorDecoratorTarget<Counter,number>,context:ClassAccessorDecoratorContext<Counter,number>){
		console.log(context.private);return {get(this:Counter){return target.get.call(this)*2;}};
	}
	class Counter {@doubled accessor #value=3;read(){return this.#value;}write(value:number){this.#value=value;} }
	const c=new Counter();console.log(c.read());c.write(5);console.log(c.read(),Object.keys(c).length);
`));

test('mixed decorators evaluate first and apply in standard static/member groups', () => compare(`
	function mark(label:string){console.log('evaluate',label);return function(value:any,context:DecoratorContext){console.log('apply',label,context.kind);};}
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
	class Item {stored=1;get [key](){return this.stored;}set [key](v:number){this.stored=v;}}
	const item=new Item();item.value=3;console.log(item.value,item.stored);
`));

test('base fields run before parameter defaults while derived fields follow super', () => compare(`
	class Base {field=console.log('base field');constructor(value=console.log('base param')){console.log('base body');}}
	class Derived extends Base {field=console.log('derived field');constructor(value=console.log('derived param')){super();console.log('derived body');}}
	new Base();new Derived();
`));

test('fixed argument method calls retain evaluation order, rest, defaults and throws', () => compare(`
function mark(label:string,value:number){console.log(label);return value;}
class Calls {
 value=10;
 get chosen(){console.log('get');return this.sum;}
 sum(a:number=1,b:number=2,...rest:number[]){console.log('body',this.value,a,b,rest.join(','));return this.value+a+b;}
 run(){return this.chosen(mark('first',3),mark('second',4),5,6);}
 wide(a:number,b:number,c:number,d:number,e:number,f:number,g:number,h:number,i:number,j:number,k:number){return this.value+a+b+c+d+e+f+g+h+i+j+k;}
 fail():number{throw new Error('argument');}
}
const calls=new Calls();
console.log('direct',calls.run(),calls.sum(),calls.wide(1,2,3,4,5,6,7,8,9,10,11));
const args=[3,4,5];console.log('spread',calls.sum(...args));
try{calls.chosen(calls.fail(),mark('unreachable',9));}catch(error){console.log('caught');}
`));
