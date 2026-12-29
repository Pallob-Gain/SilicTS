// SilicTS standalone sound-type rejection and acceptance probes. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { validateSoundTypes, SOUND_CODES, previewMachineTypes } from '../compiler/sound.mjs';
import { createBuiltinRegistry } from '../compiler/builtins.mjs';
import { installExceptionTypeProjection, projectedCatchBinding } from '../compiler/exception-types.mjs';

const root = path.resolve(import.meta.dirname, '..');
const library = fs.existsSync(path.join(root, 'sdk/lib/silicts.d.ts')) ? path.join(root, 'sdk/lib/silicts.d.ts') : path.join(root, 'out/s1a/silicts.d.ts');
const primitives = path.join(root, 'sdk/primitives.d.ts');
function check(source, extra = '', machine = false) {
	const fileName = path.join(root, 'out/s1a/sound-probe.ts');
	const options = { noLib: true, strict: true, exactOptionalPropertyTypes: true, noEmit: true,
		target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, skipLibCheck: false };
	const host = ts.createCompilerHost(options);
	const read = host.readFile, get = host.getSourceFile;
	host.readFile = file => path.resolve(file) === fileName ? source + extra : read(file);
	host.getSourceFile = (file, languageVersion, onError, shouldCreateNewSourceFile) => path.resolve(file) === fileName ?
		ts.createSourceFile(file, source + extra, languageVersion, true) : get(file, languageVersion, onError, shouldCreateNewSourceFile);
	installExceptionTypeProjection(host);
	const program = ts.createProgram([fileName, library, primitives], options, host);
	const registry = createBuiltinRegistry(program, { standardLibrary: library, numerics: machine ? 'machine' : undefined });
	const file = program.getSourceFile(fileName);
	const flags = { numerics: 'machine', primitiveFile: primitives, sourceFiles: [file], builtins: registry, pointer: 32, softwareDouble: true };
	const machineReport = machine ? previewMachineTypes(program, flags) : undefined;
	const diagnostics = machine ? [
		...machineReport.diagnostics.filter(item => item.category === ts.DiagnosticCategory.Error),
		...validateSoundTypes(program, { ...flags, machineReport, trustedIntrinsics: registry.intrinsics }),
	] : validateSoundTypes(program, { sourceFiles: [file], primitiveFile: primitives, trustedIntrinsics: registry.intrinsics });
	return { program, file, diagnostics, messages: diagnostics.map(item => ts.flattenDiagnosticMessageText(item.messageText, '\n')) };
}
function rejects(source, code, expected) {
	const result = check(source);
	assert.ok(result.diagnostics.some(item => item.file===result.file && item.code === code && (!expected || expected.test(String(item.messageText)))),
		'Expected code ' + code + ', got ' + JSON.stringify(result.diagnostics.filter(item=>item.file===result.file).map(item=>item.messageText)) + '\n' + source);
	for (const diagnostic of result.diagnostics) {
		assert.ok(diagnostic.file);
		assert.ok(diagnostic.start >= 0);
		assert.ok(diagnostic.length > 0);
	}
}
function accepts(source, machine = false) {
	const result = check(source, '', machine);
	const tsErrors = ts.getPreEmitDiagnostics(result.program);
	assert.deepEqual(tsErrors.map(item => ts.flattenDiagnosticMessageText(item.messageText, '\n')), []);
	assert.deepEqual(result.messages, []);
}
const C = SOUND_CODES;
test('unannotated ordinary numbers require a single inferred numeric family', () => {
	for (const source of [
		'function f(flag:boolean) {let x = flag ? 10 : 10.5;}',
		'function f(flag:boolean) {let x; if (flag) x = 10; else x = 10.5;}',
		'function f(){ let x = 10; x = -0.25; }',
		'let x = 10; function update(){ x += 0.5; }',
		'let x = 1.5; x |= 0;',
		'function f(flag:boolean) {let x = (flag ? 1 : 1.5) + 2;}',
		'let x = 10; [x] = [2.5];',
		'let x = 10; ({x} = {x:2.5});',
		'let x = 10; for (x of [2, 3.5]) {}',
		'const delta = 1 / 2; let x = 10; x -= delta;',
		'function pick(flag:boolean) {if (flag) return 1; return 1.5;} const x = pick(false);',
		'function f(flag:boolean){ const x = (flag ? 1 : 2.5) as number; }',
		'class C { x = 10; update() { this.x = 0.25; } }',
		"class C { x = 10; update() { this['x'] = 0.25; } }",
		'class C { x = 10; } const c = new C(); c.x = 0.25;',
		'class C { x = 10; } class D extends C { update() { this.x = 0.25; } }',
		'function f(i:number) {const a = [1, 2.5]; const x = a[i];}',
		'function f(flag:boolean, x = flag ? 1 : 1.5) {}',
		'function f(flag:boolean) { const [x] = [flag ? 1 : 1.5]; }',
		'function f(flag:boolean) { const {x} = {x: flag ? 1 : 1.5}; }',
		'function f(flag:boolean) { let n = flag ? 1 : 2; const x = n / 2; }',
	]) rejects(source, C.numeric, /Declare 'x: number'/);
});

test('explicit numeric choices and stable inferred values need no runtime type decision', () => {
	accepts(`
		function f(flag:boolean, input:number) {
			let steps = flag ? 2 : -4;
			for(let i=0;i<4;i++) steps += i;
			let angle = flag ? 0.25 : -0.75;
			angle += 0.5;
			let mixed: number = flag ? 10 : 10.5;
			mixed += 1;
			let assigned;
			if (flag) assigned = 10; else assigned = 12;
			const doubled = assigned * 2;
			let half = 10;
			half /= 2;
			const quotient = 8 / 2;
			[steps, angle] = [2, 0.25];
			({ steps, angle } = { steps: 2, angle: 0.25 });
			for (steps of [1, 2]) {}
			const mask = (flag ? 9 : 9.75) & 255;
			let exact: i32 = 10;
			let gain: f32 = 0.5;
			const copy = input;
			const inferred = [1, 2.5];
			const second = inferred[1];
			const values: number[] = [1, 2.5];
			const selected = values[steps];
			return steps + angle + mixed + quotient + mask + copy;
		}
	`);
});
const rejections = [
	['explicit any', 'let x: any = 1;', C.any],
	['inferred any from absent return annotation', 'function f(x) { return x; } const y = f(1);', C.any],
	['native object field', 'const x: { n: number } = { n: u64(1) };', C.assignment],
	['native array', 'const x: number[] = [u8(1)];', C.assignment],
	['readonly native array', 'const a: u64[] = [u64(1)]; const b: readonly number[] = a;', C.assignment],
	['numeric callback contravariance', 'const a:u8[]=[u8(1)]; a.forEach((n:number)=>{});', C.assignment],
	['numeric union', 'const n: number|string = u64(1);', C.assignment],
	['arithmetic preserves kind through inference', 'const n=u8(200)+u8(200); const a:number[]=[n];', C.assignment],
	['generic preserves effective inferred kind', 'function id<T>(x:T):T {return x;} const a=u8(1)+u8(2); const n:number=id(a);', C.assignment],
	['Promise kind', 'async function f():Promise<u64> {return u64(1);} const p:Promise<number>=f();', C.assignment],
	['library variadic numeric argument', 'const n=Math.max(u64(1));', C.assignment],
	['native default parameter', 'function f(n:number=u64(1)) {return n;}', C.assignment],
	['native class field', 'class C { n:number=u64(1); }', C.assignment],
	['native inferred function result', 'function f(){return u8(1)+u8(2);} const n:number=f();', C.assignment],
	['native callback inferred return', 'const f:()=>number=()=>u8(1)+u8(2);', C.assignment],
	['mutable array invariance', 'const a:number[]=[1]; const b:(number|string)[]=a;', C.assignment],
	['mutable object field invariance', 'const a:{n:number}={n:1}; const b:{n:number|string}=a;', C.assignment],
	['nested fresh object retains alias invariance', 'const a:number[]=[1]; const b:{a:(number|string)[]}={a};', C.assignment],
	['readonly mapped cannot become mutable', 'const a:Readonly<{n:number}>={n:1}; const b:{n:number}=a;', C.assignment],
	['as const cannot become mutable', 'const a={n:1} as const; const b:{n:number}=a;', C.assignment],
	['method parameters contravariant', 'interface A {m(x:number|string):void} const n:{m(x:number):void}={m(x){}}; const a:A=n;', C.assignment],
	['setter parameter contravariant', 'class C {get value():number|string{return 1} set value(v:number){}} const x:{value:number|string}=new C();', C.assignment],
	['optional arity cannot disappear', 'const f=(x?:number)=>typeof x; const g:()=>string=f;', C.assignment],
	['Map value invariant', "const a=new Map<string,number>(); const b:Map<string,number|string>=a; a.get('a');", C.assignment],
	['unsafe cast', 'const x:number|string=1; const n=x as string;', C.assertion],
	['structural value cannot become nominal class', 'class C {n=1} const x:C={n:1};', C.assignment],
	['interface extends class is not nominal identity', 'class C {n=1} interface Fake extends C {} const fake:Fake={n:1}; const x:C=fake;', C.assignment],
	['implicit index signature', 'const a:{n:number}={n:1}; const b:{[key:string]:number}=a;', C.assignment],
	['void cannot be stored', 'const cb:()=>void=()=>42; const n=cb();', C.void],
	['predicate must prove body', 'function isString(x:string|number):x is string{return true;}', C.predicate],
	['unproved overload correlation', 'function f(x:number):string; function f(x:number):number; function f(x:number){return x;}', C.overload],
	['definite assignment forbidden', 'let n!: number;', C.initialization],
	['two phase constructor', 'class C {a:number; b:number; constructor(){this.a=1; this.use(); this.b=2;} private use(){return this.a}}', C.initialization],
	['constructor getter', 'class C {b:number; get a(){return this.b;} constructor(){this.b=this.a;}}', C.initialization],
	['constructor field read', 'class C {a:()=>number; b:number; constructor(){this.a=()=>1; this.b=this.a();}}', C.initialization],
	['constructor virtual method', 'class C {n=1; constructor(){this.read();} read(){return this.n;}}', C.initialization],
	['sparse array', 'const a=[1,,3];', C.holes],
	['array delete', 'const a=[1]; delete a[0];', C.holes],
	['array length growth', 'const a=[1]; a.length=4;', C.holes],
	['unfilled array allocation', 'const a=new Array<number>(5);', C.holes],
	['known sparse assignment', 'const a=[1]; a[5]=2;', C.holes],
	['await custom thenable', 'async function f(){await {then(done:(v:number)=>void){done(1);}}}', C.thenable],
	['Promise.resolve custom thenable', 'const p=Promise.resolve({then(done:(v:number)=>void){done(1);}});', C.thenable],
	['async return custom thenable', 'async function f(){return {then(done:(v:number)=>void){done(1);}}}', C.thenable],
	['yield resume includes undefined', 'function* g():Generator<number,void,number>{const x:number=yield 1;}', C.assignment],
	['method extraction retains receiver', 'class C {n=1; read(){return this.n}} const c=new C(); const f=c.read;', C.receiver],
	['direct TDZ', 'const n=x; let x=1;', C.initialization],
	['hoisted call TDZ', 'f(); let x=1; function f(){return x;}', C.initialization],
	['closure call TDZ', 'const f=()=>x; f(); const x=1;', C.initialization],
	['getter narrowing', "class C {get x():string|undefined{return undefined;}} const c=new C(); if(c.x!==undefined){const s:string=c.x;}", C.narrowing],
	['narrowing lost after call', "const c:{x:string|undefined}={x:'a'}; function change(){c.x=undefined;} if(c.x!==undefined){change(); const s:string=c.x;}", C.narrowing],
	['numeric union cannot erase native representation', "const value:number|u64=u64(1); if(typeof value==='number'){const n:number=value;}", C.assignment],
	['Object.assign mutation', "const a={n:1}; Object.assign(a,{n:'bad'});", C.assignment],
	['variadic tuple native element', 'const a:[number,number,u8]=[1,2,u8(3)]; const b:[number,...number[]]=a;', C.assignment],
];
for (const [name, source, code] of rejections) test('soundness rejects ' + name, () => rejects(source, code));

const acceptances = [
	['ordinary arithmetic and mutation', 'let x=1; x=2; const n:number=x+1; const s:string="ok";'],
	['native explicit conversion', 'const n:u8=u8(3); const widened:number=Number(n); const b:u16=u16(n);'],
	['safe readonly covariance', 'const a:{n:number}={n:1}; const b:{readonly n:number|string}=a;'],
	['sound explicit union upcast', 'const n=1; const x=n as number|string;'],
	['instanceof class narrowing', 'class A {a=1} class B {b=1} function f(x:A|B){if(x instanceof A){const a:A=x;return a.a;} return 0;}'],
	['proven predicate', "function isString(x:string|number):x is string{return typeof x==='string';}"],
	['proven assertion', "function assertString(x:string|number):asserts x is string{if(!(typeof x==='string'))throw new Error('string');}"],
	['initialized constructor', 'class C {n:number; constructor(n:number){this.n=n;} read(){return this.n;}}'],
	['receiver wrapper', 'class C {n=1; read(){return this.n;}} const c=new C(); const f=()=>c.read();'],
	['array append and clear', 'const a:number[]=[1]; a[a.length]=2; a.length=0;'],
	['filled array', 'const a=new Array<number>(4).fill(0);'],
	['genuine Promise', 'async function f():Promise<number>{return await Promise.resolve(1);}'],
	['void discarded', 'function f():void{} f();'],
	['ordinary unary numeric conversion', "const n:number=+'12';"],
	['safe fixed tuple', 'const a:[number,string]=[1,"x"]; const b:readonly [number,string]=a;'],
];
for (const [name, source] of acceptances) test('soundness accepts ' + name, () => accepts(source));

const adversarial = [
	['readonly array type guard cannot gain mutation', 'const a=[1]; const x:readonly number[]|number=a; if(Array.isArray(x)){const b:number[]=x;}', C.assignment],
	['explicit this parameter contravariance', 'const f=function(this:{x:number}){return this.x}; const g:(this:{x:number}|{y:number})=>number=f;', C.assignment],
	['partial fill still creates holes', 'const a=new Array<number>(4).fill(0,2);', C.holes],
	['native reassignment after inferred arithmetic', 'let x=u8(1)+u8(2); x=4;', C.assignment],
	['native inferred object property reassignment', 'const x={n:u8(1)+u8(2)}; x.n=4;', C.assignment],
	['native callback generic return survives map', 'const a=[1].map(n=>u8(n)+u8(1)); const b:number[]=a;', C.assignment],
	['native callback generic return survives Promise', 'const a=Promise.resolve(u8(1)+u8(2)); const b:Promise<number>=a;', C.assignment],
	['closure mutable narrowing after call', "let x:string|null='a'; const clear=()=>{x=null;}; if(x!==null){clear(); const s:string=x;}", C.narrowing],
	['async property narrowing after await', "const o:{x:string|null}={x:'a'}; function clear(){o.x=null;} async function f(){if(o.x!==null){await Promise.resolve(0); const s:string=o.x;}}", C.narrowing],
	['native through destructuring', 'const o={n:u8(1)+u8(2)}; const {n}=o; const x:number=n;', C.assignment],
	['native through inferred array destructuring', 'const a=[u8(1)+u8(2)]; const [n]=a; const x:number=n;', C.assignment],
	['native destructuring assignment', 'let x:number=0; ({n:x}={n:u8(1)+u8(2)});', C.assignment],
	['native through spread literal', 'const o={n:u8(1)+u8(2)}; const t:{n:number}={...o};', C.assignment],
	['constructor replacement not nominal', 'class B {b=1} class A {a=1; constructor(){return new B();}}', C.assignment],
	['untrusted predicate declaration', 'declare function isString(x:string|number):x is string;', C.predicate],
	['untrusted overload declarations', 'declare function f(x:number):number; declare function f(x:string):string;', C.overload],
	['unsafe class cast despite pruning shape', 'class A {a=1} class B {a=1} function f(x:A){return x as B;}', C.assertion],
	['function callback return native', 'function use(f:()=>number){return f();} use(()=>u8(1)+u8(2));', C.assignment],
	['extra actual optional parameter', 'const a:(x?:number)=>number=(x)=>x??0; const b:()=>number=a;', C.assignment],
	['nested array readonly cannot become mutable', 'const a:Readonly<{x:readonly number[]}>={x:[1]}; const b:{readonly x:number[]}=a;', C.assignment],
];
// The runtime writes "[object Object]" without a call of the method.
adversarial.push(...["String(p)", "`a${p}`", "'a' + p", "[p].join()", "s += p"].map(use => [`text of an object with its own conversion, ${use}`,
	`class P { a: i32 = 1; toString(): string { return 'P'; } } const p = new P(); let s = ''; ${use.startsWith('s') ? use : `s = ${use}`};`, C.unsupported]));
for (const [name, source, code] of adversarial) test('soundness adversary rejects ' + name, () => rejects(source, code));
const idioms = [
	['inferred native function returns', 'function f(){return u8(1)+u8(2);} const n:u8=f();'],
	['inferred native array map', 'const values=[1,2].map(n=>u8(n)+u8(1)); const n:u8=values[0];'],
	['stable const property snapshot', "const o:{x:string|undefined}={x:'a'}; function clear(){o.x=undefined;} if(o.x!==undefined){const value=o.x; clear(); const text:string=value;}"],
	['stable const local after unrelated store', "const value:string|undefined='x'; let other=0; if(value!==undefined){other=1; const text:string=value;}"],
	['simple modern field decorator', 'function d(value:undefined, context:ClassFieldDecoratorContext<C,number>){return (initial:number)=>initial+1;} class C {@d n:number=1;}'],
	['private constructor helper after initialization', 'class C {n:number; constructor(){this.n=1; this.ready();} private ready(){return this.n;}}'],
	['nominal subclass upcast', 'class A {n=1} class B extends A {m=2} const b=new B(); const a:A=b;'],
	['contravariant method', 'const a:{m(x:number|string):void}={m(x){}}; const b:{m(x:string):void}=a;'],
];
for (const [name, source] of idioms) test('soundness idiom accepts ' + name, () => accepts(source));

const finalRejections = [
	['early return narrowing invalidated', 'function change(c:{x:string|undefined}){c.x=undefined;} function f(c:{x:string|undefined}){if(c.x===undefined)return;change(c);const s:string=c.x;}', C.narrowing],
	['nested call TDZ', 'function outer(){f();let x=1;function f(){return x;}}outer();', C.initialization],
	['element method extraction', 'class C {n=1;read(){return this.n;}}const c=new C();const f=c["read"];f();', C.receiver],
	['element virtual constructor call', 'class C {n=1;constructor(){this["read"]();}read(){return this.n;}}', C.initialization],
	['wrong implicit method receiver', 'class C{n=1;write(){this.n=2;}}const c=new C();const o:{n:string}={n:"x"};c.write.call(o);', C.receiver],
	['indexed Object.assign source', 'function f(a:{n:number},s:Record<string,string>){Object.assign(a,s);}', C.assignment],
	['ordinary number mixed with native', 'const n=u8(1); let v:number=2; const x=n+v;', C.assignment],
	['native kinds mixed', 'const x=u8(1)+u16(2);', C.assignment],
	['native literal out of range', 'const x:u8=256;', C.assignment],
	['native for-of inference', 'const a=[u8(1)+u8(2)];for(const n of a){const x:number=n;}', C.assignment],
	['native class field inference', 'class C{n=u8(1)+u8(2)}const x:number=new C().n;', C.assignment],
	['native getter inference', 'class C{get n(){return u8(1)+u8(2);}}const x:number=new C().n;', C.assignment],
	['non-genuine Promise forgery', 'const p:Promise<number>={then:Promise.resolve(1).then,catch:Promise.resolve(1).catch,finally:Promise.resolve(1).finally};', C.assignment],
	['common cast cannot escape', 'class A {x=1} class B{x=1;y=2} function f(a:A){return a as B;}', C.assertion],
	['common cast cannot read absent member', 'class A {x=1} class B{x=1;y=2} function f(a:A){return (a as B).y;}', C.assertion],
	['common cast readonly write', 'class A {readonly x=1} class B{x:number=1} function f(a:A){(a as B).x=2;}', C.assertion],
	['false boolean assertion', 'function completed(value:boolean):asserts value{}', C.predicate],
];
for (const [name, source, code] of finalRejections) test('soundness review rejects ' + name, () => rejects(source, code));
const finalAcceptances = [
	['native contextual literals', 'const x:u8=255;const y:f32=0.1;const z:{n:i16}={n:-12};'],
	['native literal arithmetic', 'let x:u8=u8(250);x+=1;const y:u8=x+2;'],
	['native destructuring inference', 'const a={n:u8(1)+u8(2)};const {n}=a;const x:u8=n;'],
	['native for-of inferred kind', 'const a=[u8(1)+u8(2)];for(const n of a){const x:u8=n;}'],
	['stable Map Option snapshot', 'const m=new Map<string,number>(); const v=m.get("a"); if(v!==undefined){const x:number=v;}'],
	['stable pop Option snapshot', 'const a:number[]=[1];const v=a.pop();if(v!==undefined){const x:number=v;}'],
	['boolean assertion checked body', 'function completed(value:boolean):asserts value{if(!value)throw new Error("failed");}'],
	['const nominal smart downcast', 'class A {x=1}class B extends A {y=2}const a:A=new B();const b=a as B;'],
	['conditional nominal smart downcast', 'class A{x=1}class B extends A{y=2}const a:A=true?new B():new B();const b=a as B;'],
	['common member immediate read', 'class A{x=1}class B{x=1;y=2}function f(a:A){return (a as B).x;}'],
];
for (const [name, source] of finalAcceptances) test('soundness review accepts ' + name, () => accepts(source));

test('soundness rejects interface method extraction', () => rejects('interface I{read():number}class C{n=1;read(){return this.n;}}const i:I=new C();const f=i.read;f();', C.receiver));
test('soundness rejects receiver method function-property upcast', () => rejects('class C{n=1;read(){return this.n;}}const c=new C();const i:{read:()=>number}=c;', C.assignment));
test('soundness rejects destructured method receiver loss', () => rejects('class C{n=1;read(){return this.n;}}const c=new C();const {read}=c;', C.receiver));
test('soundness accepts stable local across await', () => accepts('async function f(){let x:string|null=null;x="a";await Promise.resolve(0);const s:string=x;return s;}'));
test('soundness accepts freshly rechecked property guard', () => accepts('const o:{x:string|undefined}={x:"a"};function change(){o.x=undefined;}function f(){if(o.x===undefined)return;change();if(o.x===undefined)return;const s:string=o.x;}'));
test('soundness accepts effective native generator', () => accepts('function* g():Generator<u8,void,undefined>{yield u8(1)+u8(2);}for(const n of g()){const x:u8=n;}'));
test('soundness rejects widened native generator yield', () => rejects('function* g():Generator<number,void,undefined>{yield u8(1)+u8(2);}', C.assignment));
test('soundness accepts genuine PromiseLike alias', () => accepts('const p:PromiseLike<number>=Promise.resolve(1);'));
test('soundness accepts matching generic method signatures', () => accepts('interface A{f<T>(x:T):T}interface B{f<U>(x:U):U}const a:A={f(x){return x;}};const b:B=a;'));
test('soundness accepts optional interface with default implementation', () => accepts('interface A{f(x?:number):number}class B implements A{f(x=1){return x;}}const a:A=new B();'));

for(const [name,source,code] of [
 ['loop closure write',"let x:string|null='a';function clear(){for(x of [null]){}}if(x!==null){clear();const s:string=x;}",C.narrowing],
 ['wrapped closure write',"let x:string|null='a';function clear(){(x as string|null)=null;}if(x!==null){clear();const s:string=x;}",C.narrowing],
 ['setter increment invalidates',"class Box{value:string|undefined='a';get tick(){return 0;}set tick(n:number){this.value=undefined;}}const box=new Box();if(box.value!==undefined){box.tick++;const s:string=box.value;}",C.narrowing],
 ['delete alias invalidates',"const box:{value?:string}={value:'a'};const alias=box;if(box.value!==undefined){delete alias.value;const s:string=box.value;}",C.narrowing],
 ['native origin union reassignment',"let x=true?(u8(1)+u8(2)):'a';x=5;const y:u8=x;",C.assignment],
 ['logical or retains native',"const x=(u8(1)+u8(2))||0;const n:number=x;",C.assignment],
 ['logical and retains native',"const x=true&&(u8(1)+u8(2));const n:number=x;",C.assignment],
 ['nullish retains native',"const get=():u8|undefined=>u8(1);const x=get()??(u8(2)+u8(3));const n:number=x;",C.assignment],
 ['comma retains native',"function side(){return 0;}const x=(side(),u8(1)+u8(2));const n:number=x;",C.assignment],
 ['object rest assignment is diagnosed',"let x:{n:number}={n:0};({...x}={n:u8(1)});",C.unsupported],
 ['dynamic key collision',"const key:string='n';const obj={n:1,[key]:'oops'};const n:number=obj.n;",C.unsupported],
 ['fake native ArrayBuffer',"const fake:ArrayBuffer={byteLength:4,slice(begin:number,end?:number){return this;}};new Uint8Array(fake);",C.assignment],
 ['native properties do not create storage',"const fake=Object.assign({},new Date());const value:Date=fake;",C.assignment],
 ['spread cannot copy native storage',"const fake={...new Date()};",C.unsupported],
 ['constructor helper virtual dispatch',"class A{n=1;constructor(){this.init();}private init(){return this.read();}read(){return this.n;}}class B extends A{other=2;override read(){return this.other;}}new B();",C.initialization],
 ['constructor publish before derived init',"let consume:(a:A)=>void=()=>{};class A{n=1;constructor(){consume(this);}read(){return this.n;}}class B extends A{other=2;override read(){return this.other;}}consume=a=>{const x:number=a.read();};new B();",C.initialization],
])test('review soundness rejects '+name,()=>rejects(source,code));

for(const [name,source] of [
 ['sync Promise callback retains single envelope',"interface S{send(n?:number):Promise<void>}const c:S={send:(n=30000)=>Promise.resolve()};"],
 ['sync Promise return class projection',"interface S{read(n?:number):Promise<string>}class C{async read(n=4096):Promise<string>{return String(n)}}async function connect():Promise<C>{return new C()}function use(f:()=>Promise<S>):void{}use(()=>connect());"],
 ['fresh plain record spread',"const a={n:1};const b={...a,s:'ok'};const n:number=b.n;"],
 ['genuine native values',"const bytes=new ArrayBuffer(4);const data=new Uint8Array(bytes);const stamp:Date=new Date();"],
])test('review soundness accepts '+name,()=>accepts(source));

test('review accepts native readonly ArrayLike inputs',()=>accepts('const x=new Uint8Array([1,2]);x.set([3,4]);', true));
test('review rejects native kind through ArrayLike',()=>rejects('const a=[u8(1)];const x=new Uint8Array(a);',C.assignment));
test('review accepts async contextual return',()=>accepts("declare function call():Promise<string>;function use(f:()=>Promise<string>):void{}use(async()=>{try{return await call()}catch(_){throw new Error('bad')}});"));
test('review accepts correlated async overload',()=>accepts("function f():Promise<number>;function f(s:'text'):Promise<string>;async function f(s?:'text'):Promise<number|string>{return s===undefined?1:'ok';}"));
test('review rejects wrong correlated overload',()=>rejects("function f():Promise<number>;function f(s:'text'):Promise<string>;async function f(s?:'text'):Promise<number|string>{return s===undefined?'bad':1;}",C.overload));
test('review accepts self owned closure capture',()=>accepts('class Sample {payload:number[];read:()=>number;constructor(){const payload=[1];this.payload=payload;this.read=()=>this.payload[0];}}'));
test('review accepts explicit typed function receiver',()=>accepts('function method(this:{n:int},delta:int):int{return this.n+delta;}const n:int=method.call({n:1},2);', true));

test('review accepts bounded private snapshot provenance',()=>accepts('interface P{n:int}function defaults():P{return {n:1}}class C{private value=defaults();private saved:P[]=[];save(){this.saved.push({...this.value});}restore(){const x=this.saved.pop();if(x)this.value=x;}}', true));
test('review rejects unknown private snapshot writer',()=>rejects('interface P{n:number}class C{private value:P={n:1};set(value:P){this.value=value;}save(){return {...this.value};}}',C.unsupported));
test('review rejects unknown snapshot array insertion',()=>rejects('interface P{n:number}class C{private value:P={n:1};private saved:P[]=[];insert(value:P){this.saved.push(value);}save(){this.saved.push({...this.value});}restore(){const x=this.saved.pop();if(x)this.value=x;}}',C.unsupported));
test('review accepts readonly method alias',()=>accepts('class C{n=1;read(){return this.n}}interface View{readonly read:C["read"]}const view:View=new C();const n:number=view.read();'));
test('review rejects readonly method alias extraction',()=>rejects('class C{n=1;read(){return this.n}}interface View{readonly read:C["read"]}const view:View=new C();const f=view.read;',C.receiver));
test('review accepts void resolver callback',()=>accepts('declare function setTimeout(callback:()=>void,ms:number):number;let release:()=>void=()=>{};new Promise<void>(resolve=>{release=resolve;});new Promise<void>(resolve=>setTimeout(resolve,1));'));
test('review accepts discarded rejection callback',()=>accepts('Promise.resolve().catch(()=>{});'));

test('review rejects hidden native Object.assign result',()=>rejects('const value=Object.assign({},{n:u8(1)+u8(2)});const n:number=value.n;',C.assignment));
test('review rejects hidden native object rest result',()=>rejects('const value={n:u8(1)+u8(2)};const {...rest}=value;const n:number=rest.n;',C.assignment));
test('review accepts exact native object rest result',()=>accepts('const value={n:u8(1)+u8(2),s:"ok"};const {s,...rest}=value;const n:u8=rest.n;'));
test('review rejects constructor receiver callback escape',()=>rejects('declare function save(f:()=>A):void;class A{n=1;constructor(){save(()=>this);}}',C.initialization));
test('review accepts genuine collection iterables',()=>accepts('const map=new Map<string,number>([["a",1]]);const set=new Set<number>([1,2]);'));
test('review rejects native collection input widening',()=>rejects('const set=new Set<number>([u8(1)+u8(2)]);',C.assignment));

for(const kind of ['ArrayIterator','MapIterator','SetIterator','StringIterator'])test('review rejects forged '+kind,()=>rejects('const fake:'+kind+'<number>={next():IteratorResult<number>{return {done:false,value:1}},[Symbol.iterator](){return [1].values()}};',C.assignment));
test('review rejects copied readonly native collection',()=>rejects('const fake:ReadonlyMap<string,number>=Object.assign({},new Map<string,number>());',C.assignment));
test('review accepts readonly collection views',()=>accepts('const map:ReadonlyMap<string,number>=new Map<string,number>();const wider:ReadonlyMap<string,number|string>=map;const set:ReadonlySet<number>=new Set<number>();const it:ArrayIterator<number>=[1].values();'));
test('review accepts explicit fresh dictionaries and mapped keys',()=>accepts('const a:Record<string,number>={value:2};const b:Record<"value",number>={value:2};'));
test('review rejects native fresh dictionary value mismatch',()=>rejects('const a:Record<string,number>={value:u8(1)+u8(2)};',C.assignment));
test('review accepts fresh object union elements',()=>accepts('interface S{name:string;points:number[]}const series:S[]=[{name:"A",points:[1]},{name:"B",points:[2]}];'));
test('review rejects aliased native object union widening',()=>rejects('const a=true?{n:u8(1)+u8(2)}:{n:u8(3)+u8(4)};const b:{n:u8|string}=a;b.n="x";a.n;',C.assignment));
test('review accepts native object union widening that no store uses',()=>accepts('const a=true?{n:u8(1)+u8(2)}:{n:u8(3)+u8(4)};const b:{n:u8|string}=a;a.n;'));
test('review accepts boolean into boolean union',()=>accepts('declare function read():boolean;function log(value:string|number|boolean|null):void{}log(read());'));
test('review accepts ordinary field write after calls',()=>accepts('const x:{n?:number}={};function work(){}work();x.n=1;'));
test('review accepts mutually exclusive branch guard',()=>accepts('const x:{n:number|null}={n:1};function get(){x.n=null;return 2;}const n=x.n===null?get():x.n;'));

test('review rejects native argument to ordinary numeric generic constraint',()=>rejects('function f<T extends number>(n:T):number{return n;}const n:number=f(u8(1));',C.assignment));
test('review rejects erased generic typeof numeric assumption',()=>rejects('function f<T>(x:T):number{if(typeof x==="number")return x;return 0;}const n=f(u8(1));',C.narrowing));
test('review accepts resolved JSON index reads',()=>accepts('type J=null|boolean|number|string|J[]|O;interface O{[name:string]:J|undefined}function f(value:J){if(value===null||typeof value!=="object"||Array.isArray(value)||Object.keys(value).length!==3)return;const type=value.type;}'));
test('review accepts explicitly broad mutable snapshot',()=>accepts('const box:{value:string|null}={value:"a"};function clear(){box.value=null;}if(box.value!==null){clear();const value:string|null=box.value;if(value!==null)value.length;}'));

test('review accepts inferred annotated callback destructuring',()=>accepts('const {f}={f:(n:number)=>n};const n:number=f(2);'));

test('review rejects mutable generic literal field widening',()=>rejects('function mutate<T extends {n:number}>(value:T):T{value.n=2;return value;}const result=mutate({n:1 as const});const n:1=result.n;',C.assignment));
test('review accepts widened ordinary generic field',()=>accepts('function mutate<T extends {n:number}>(value:T):T{value.n=2;return value;}const result=mutate({n:1});const n:number=result.n;'));
test('review rejects mutable generic array constraint',()=>rejects('function mutate<T extends (number|string)[]>(value:T):T{value.push("bad");return value;}const result=mutate([1,2]);const n:number=result[2];',C.assignment));
test('review retains native generic field constraints',()=>rejects('function mutate<T extends {n:number}>(value:T):T{value.n=2;return value;}const result=mutate({n:u8(1)+u8(2)});',C.assignment));
test('review accepts exact native generic field',()=>accepts('function mutate<T extends {n:u8}>(value:T):T{value.n=u8(2);return value;}const result=mutate({n:u8(1)+u8(2)});const n:u8=result.n;'));

test('class syntax and deferred arrow fields preserve sound receiver initialization',()=>{
	accepts("class C { #value=2; has(value:object){return #value in value;} } const present=new C().has({});");
	accepts("class C { value=3; arrow=()=>this.value; } const c=new C(); const read=c.arrow; const n:number=read();");
	accepts("class C { value=3; arrow=()=>this.value; constructor(){this.arrow();} }");
	rejects("class C { value=3; arrow=()=>this.value; early=this.arrow(); }",C.initialization);
	rejects("function consume(f:()=>number){f();} class C { value=3; arrow=()=>this.value; constructor(){consume(this.arrow);} }",C.initialization);
	rejects("class C { value=3; arrow=()=>this.read(); constructor(){this.arrow();} read(){return this.value;} } class D extends C { other=4; override read(){return this.other;} }",C.initialization);
});
test('a constructor cannot use an override that reads a field of the subclass',()=>{
	const child="class D extends B { x=[5]; override get w():number{return this.x[0];} override set w(k:number){this.x.push(k);} } new D();";
	const base=(body,extra='')=>"class B { v=0; constructor(){"+body+"} get w():number{return 1;} set w(k:number){} "+extra+"} ";
	const expected=/may not use w, because the class D overrides it and reads [xw], which has no value yet/;
	for (const [body,extra] of [["this.v=this.w;"],["this.w=3;"],["this.w+=3;"],["this.w++;"],["[this.w]=[3];"],["this.v=this['w'];"],["this['w']=3;"],
		["this.init();","private init(){this.v=this.w;}"],["this.v=this.u;","get u():number{return this.w;}"],["this.v=this.f();","f:()=>number=()=>this.w;"]]) {
		rejects(base(body,extra)+child,C.initialization,expected);
		accepts(base(body,extra)+"class D extends B { x=[5]; get y():number{return this.x[0];} } new D();");
	}
	// The name of the base class can be another constant, and classes can lie between both.
	rejects(base("this.v=this.w;")+"const A=B; "+child.replace('extends B','extends A'),C.initialization,expected);
	rejects(base("this.v=this.w;")+"class M extends B { m=2; } "+child.replace('extends B','extends M'),C.initialization,expected);
	rejects(base("this.v=this.w;")+"const D=class extends B { x=[5]; override get w():number{return this.x[0];} }; new D();",C.initialization);
	rejects("abstract class B { v=0; abstract get w():number; constructor(){this.init();} private init(){this.v=this.w;} } class D extends B { w=5; } new D();",C.initialization,expected);
	rejects("class A { get w():number{return this.z;} get z():number{return 1;} } class B extends A { v=0; constructor(){super();this.v=super.w;} } class D extends B { x=5; override get z():number{return this.x;} } new D();",C.initialization);
	// These accessors belong to the class itself, to another branch or to a class that is complete.
	accepts("class A { get w():number{return 1;} } class B extends A { v=0; constructor(){super();this.v=this.w;} } class E extends A { x=5; override get w():number{return this.x;} } new B();new E();");
	accepts("class A { get w():number{return 1;} } class B extends A { v=0; x=7; constructor(){super();this.v=this.w;} override get w():number{return this.x;} } new B();");
	accepts("class A { get w():number{return 1;} } class B extends A { v=0; constructor(){super();this.v=super.w;} override get w():number{return 9;} } class D extends B { x=5; override get w():number{return this.x;} } new D();");
	accepts("class B { static get w():number{return 1;} v=0; constructor(){this.v=B.w;} } class D extends B { static override get w():number{return 2;} } new D();");
	accepts(base("this.v=1;","f:()=>number=()=>this.w; ")+child);
});
test('a constructor can use an override that needs no field of the subclass',()=>{
	const base="class B { v=0; u=2; constructor(){this.v=this.w;this.w=3;} get w():number{return 1;} set w(k:number){this.u=k;} } ";
	const program=(get,more='',set='this.u=k*2;')=>base+"class D extends B { x=5; override get w():number{"+get+"} override set w(k:number){"+set+"} "+more+"} new D();";
	for (const [get,more,set] of [["return 7;"],["return this.u+super.w;"],["return this.y+this.go(2);","get y():number{return this.u;} private go(k:number):number{return k*this.u;}"],["return [1,2].map(n=>n*this.u)[0];"],
		["return this instanceof B?1:2;"],["return this.z===undefined?1:this.z;","z?:number;"],["return 1;","","this.x=k;"]]) accepts(program(get,more,set));
	const early=/because the class D overrides it and reads x, which has no value yet/, alias=/because the class D overrides it and hands on this, whose fields have no value yet/;
	for (const [get,more,set] of [["return this.u>5?this.x:1;"],["return this.go(2);","private go(k:number):number{return k*this.x;}"],["return this.y;","get y():number{return this.x;}"],["return [1,2].map(n=>n*this.x)[0];"],["return 1;","","this.x+=k;"],["return 1;","","this.x++;"],
		["return this.f();","f:()=>number=()=>this.x;"]]) rejects(program(get,more,set),C.initialization,more?.startsWith('f:')?/overrides it and reads f, which has no value yet/:early);
	rejects(program("const {x}=this; return x;"),C.initialization,alias);
	rejects(program("return read(this);")+" function read(d:D):number{return d.x;}",C.initialization,alias);
	// The class of the object can also override what the first override uses.
	rejects(program("return this.y;","get y():number{return this.u;}")+" class E extends D { z=5; override get y():number{return this.z;} } new E();",C.initialization,/because the class D overrides it and reads z, which has no value yet/);
	accepts(program("return this.y;","get y():number{return this.u;}")+" class E extends B { x=5; override get w():number{return 3;} override set w(k:number){} get y():number{return this.x;} } new E();");
	// A field that both classes declare has the value of the base class.
	accepts("class B { v=0; q=3; constructor(){this.v=this.w;} get w():number{return 1;} } class D extends B { override q=4; override get w():number{return this.q;} } new D();");
});
test('fixed tuple spreads check every fixed and rest parameter',()=>{
	accepts("class C { sum(a:number=1,b:number=2,...rest:number[]){return a+b;} } const args:[number,number,number]=[3,4,5]; new C().sum(...args);");
	rejects("function f(a:number,...rest:number[]){} const args:[number,u8]=[1,u8(2)]; f(...args);",C.assignment);
	rejects("function f(a:number,b:number){} const args:number[]=[1,2]; f(...args);",C.unsupported);
});
test('arrays admit only empty object views without native or nominal identity',()=>{
	accepts("const value:object=[1]; Object.getPrototypeOf(value); Object.hasOwn(value,'x'); function f(value:object|number[]){Object.getPrototypeOf(value);Object.hasOwn(value,'x');}");
	rejects("class C {} const value:C=[];",C.assignment);
	rejects("const value:ArrayBuffer=[];",C.assignment);
});

test('decorator initialization phases reject premature receiver reads',()=>{
	accepts("function observe(method:(this:C)=>number,context:ClassMethodDecoratorContext<C,(this:C)=>number>){context.addInitializer(function(this:C){});return method;} class C { value=4; @observe read(){return this.value;} }");
	rejects("function observe(method:(this:C)=>number,context:ClassMethodDecoratorContext<C,(this:C)=>number>){context.addInitializer(function(this:C){const n:number=this.value;});return method;} class C { value=4; @observe read(){return this.value;} }",C.initialization);
	rejects("function observe(method:(this:C)=>number,context:ClassMethodDecoratorContext<C,(this:C)=>number>){context.addInitializer(function(this:C){this.read();});return method;} class C { value=4; @observe read(){return this.value;} }",C.initialization);
	accepts("function observe(value:typeof C,context:ClassDecoratorContext<typeof C>){context.addInitializer(function(this:typeof C){const n:number=this.value;});return value;} @observe class C { static value=4; }");
	rejects("function observe(value:typeof C,context:ClassDecoratorContext<typeof C>){const n:number=value.value;return value;} @observe class C { static value=4; }",C.initialization);
});

test('ordinary generator payloads retain widened scalar types',()=>{
	accepts("let iterator:Generator<number,undefined,undefined>|undefined; const make=function*():Generator<number,undefined,undefined>{yield 1;return undefined;}; iterator=make();");
});
test('class decorator replacement preserves constructor identity without static reads',()=>{
	accepts("function enhanced(Base:typeof C,context:ClassDecoratorContext<typeof C>){return class extends Base {override read(){return super.read()+10;}};} @enhanced class C {value=2;read(){return this.value;}}");
	rejects("function enhanced(Base:typeof C,context:ClassDecoratorContext<typeof C>){return class extends Base {static copied=Base.value;};} @enhanced class C {static value=2;}",C.initialization);
});

test('iterator destructuring models exhaustion instead of requiring indexed storage',()=>{
	accepts("function* make():Generator<number,void,undefined>{yield 1;} let a:number|undefined,b:number|undefined; [a,b]=make();");
	rejects("function* make():Generator<number,void,undefined>{yield 1;} let a:number,b:number; [a,b]=make();",C.assignment);
});
test('for await distinguishes raw async iterator payloads from async-from-sync values',()=>{
	accepts("async function f(){for await(const value of [Promise.resolve(1)]){const n:number=value;}}");
	accepts("const values={ [Symbol.asyncIterator](){return {async next():Promise<IteratorResult<Promise<number>>>{return {done:false,value:Promise.resolve(1)};}}}}; async function f(){for await(const value of values){const p:Promise<number>|number=value;}}");
	rejects("const values={ [Symbol.asyncIterator](){return {async next():Promise<IteratorResult<Promise<number>>>{return {done:false,value:Promise.resolve(1)};}}}}; async function f(){for await(const value of values){const n:number=value;}}",C.assignment);
});

test('concrete contract rejects explicit and inferred unknown at their own source sites',()=>{
	for(const [source,spelling] of [
		['const value:unknown=1;','unknown'],
		['type Opaque=unknown; const value:Opaque=1;','unknown'],
		['function missing<T>():T{throw new Error("missing")} const value=missing();','missing()'],
		['function missing<T>():T{throw new Error("missing")} const value={nested:missing()};','missing()'],
		['function missing<T>():T{throw new Error("missing")} const values=[missing()];','missing()'],
		['function missing<T>():T{throw new Error("missing")} const value=Promise.resolve(missing());','missing()'],
		['try{throw new Error("failure")}catch(error:unknown){error;}','unknown'],
	]){
		const result=check(source);
		assert.ok(result.diagnostics.some(diagnostic=>diagnostic.file===result.file && diagnostic.code===C.unknown && result.file.text.slice(diagnostic.start,diagnostic.start+diagnostic.length).includes(spelling)),JSON.stringify(result.messages));
	}
});
test('concrete contract accepts resolved generic values and explicit unions',()=>{
	accepts('function identity<T>(value:T):T{return value;} const n:number=identity(1);const values:number[]=identity([1,2]);function text(value:string|number):string{return typeof value==="string"?value:String(value);}');
});

test('compiler catch projection provides concrete types without source annotations',()=>{
	const result=check('try{throw new Error("failure")}catch(error){const message:string=error.message;const name:string=error.name;}');
	assert.deepEqual(ts.getPreEmitDiagnostics(result.program).map(item=>ts.flattenDiagnosticMessageText(item.messageText,'\n')),[]);
	assert.deepEqual(result.diagnostics.filter(item=>item.file===result.file),[]);
	const clause=result.file.statements[0].catchClause,binding=projectedCatchBinding(clause);
	assert.ok(binding);assert.equal(clause.variableDeclaration,undefined);assert.equal(binding.initializer,undefined);
	assert.equal(result.program.getTypeChecker().typeToString(result.program.getTypeChecker().getTypeAtLocation(binding.name)),'{ readonly name: string; readonly message: string; }');
});
test('compiler catch projection keeps regular field typechecking and cannot be forged',()=>{
	const result=check('try{throw new Error("failure")}catch(error){const wrong:number=error.message;}');
	assert.ok(ts.getPreEmitDiagnostics(result.program).some(item=>item.code===2322));
	rejects('let error!: {readonly name:string;readonly message:string};error.message;',C.initialization);
	rejects('try{throw new Error("failure")}catch(error:unknown){error;}',C.unknown);
	rejects('try{throw new Error("failure")}catch(error:any){error.message;}',C.any);
});
test('only the concrete Error protocol can enter an exception boundary',()=>{
	for(const source of ['throw "failure";','throw 1;','throw null;','throw {message:"failure"};'])rejects(source,C.exception);
	const result=check('class Failure{name="Failure";message="detail";}const original=new Failure();try{throw original;}catch(error){if(error instanceof Failure){const same:Failure=error;}throw error;}');
	assert.deepEqual(result.diagnostics.filter(item=>item.file===result.file),[]);
});

test('concrete generic indexed constraints retain heterogeneous native kinds',()=>{
	accepts('function log<A extends readonly A[number][]>(...values:A):void{}log("elapsed",u64(2),true);const text:string=String(usize(2));');
	rejects('function accept<A extends readonly number[]>(...values:A):void{}accept(u64(2));',C.assignment);
	accepts('let palette:Map<string,{rgb:number;alpha:number}>|undefined;function get(){return palette??(palette=new Map<string,{rgb:number;alpha:number}>());}');
});

test('rest generic arguments retain native arithmetic at every position',()=>{
	accepts('function log<A extends readonly A[int][]>(...values:A):void{}const start:u64=u64(2);log("elapsed",u64(5)-start);const packed=new PackedArray<u64>([u64(1),u64(2)]);log("total",packed[0]+packed[1]);log("exact",start+u64(2));', true);
	rejects('function fixed(...values:[number,u8]):void{}fixed(u8(1),u8(2));',C.assignment);
});

test('destructuring defaults and discarded comma operands preserve concrete types',()=>{
	accepts('function* sequence():Generator<number,void,undefined>{yield 1;yield 2;} let a=0,b=0;[a=0,b=0]=sequence();function install():void{}function throughDefault(value=(install(),0)){return value;}throughDefault();');
	rejects('function* sequence():Generator<u8,void,undefined>{yield u8(1);}let a:number=0;[a=0]=sequence();',C.assignment);
});
test('delegation checks concrete protocol calls instead of contextual generator shape',()=>{
	accepts('function* caught():Generator<number,void,undefined>{try{yield* [7,8];}catch(error){throw error;}}');
	rejects('const source={ [Symbol.iterator](){return {next(){return {done:false,value:1}},throw(value:string){return {done:false,value:value.length}}}}};function* delegated():Generator<number,undefined,undefined>{yield* source;return undefined;}',C.assignment,/iterator throw/);
	rejects('const source={ [Symbol.iterator](){return {next(){return {done:false,value:1}},return(value:number){return {done:true,value:value+1}}}}};for(const n of source){break;}',C.assignment,/iterator return/);
	rejects('const source={ [Symbol.iterator](value:number){return {next(){return {done:false,value}}}}};for(const n of source){break;}',C.assignment,/arguments supplied/);
	rejects('const source={ [Symbol.iterator](){return {next(value:number){return {done:false,value}}}}};for(const n of source){break;}',C.assignment,/iterator next/);
	accepts('const source={ [Symbol.iterator](){return {next(){return {done:false,value:1}},return(){return {done:true,value:undefined}}}}};for(const n of source){break;}');
});
test('native generators cannot be forged and exhausted completion is not guaranteed',()=>{
	rejects('const fake:Generator<number,undefined,undefined>={next(){return {done:false,value:1}},return(value?:undefined){return {done:true,value}},throw(error:Error){return {done:true,value:undefined}},[Symbol.iterator]():Generator<number,undefined,undefined>{return this;}};',C.assignment,/genuine Generator/);
	rejects('function* inner():Generator<number,number,undefined>{yield 1;return 2;}function* outer():Generator<number,void,undefined>{const result:number=yield* inner();}',C.assignment);
	accepts('function* inner():Generator<number,number,undefined>{yield 1;return 2;}function* outer():Generator<number,void,undefined>{const result:number|undefined=yield* inner();}');
});

test('cursor narrowing cannot hide incompatible automatic protocol channels',()=>{
	rejects('interface Cursor{next():IteratorResult<number>}function cursor():Cursor{const value={next():IteratorResult<number>{return {done:false,value:1}},throw(error:string):IteratorResult<number>{return {done:false,value:error.length}}};return value;}const source={[Symbol.iterator](){return cursor();}};function* use():Generator<number,undefined,undefined>{yield* source;return undefined;}',C.assignment,/iterator throw/);
	rejects('interface Cursor{next():IteratorResult<number>}function cursor():Cursor{const value={next():IteratorResult<number>{return {done:false,value:1}},return(value?:number):IteratorResult<number>{return {done:true,value:undefined}}};return value;}const source={[Symbol.iterator](){return cursor();}};function* use():Generator<number,string,undefined>{yield* source;return "done";}',C.assignment,/hidden return/);
});

test('iterator reply channels cannot introduce incompatible yield values',()=>{
	rejects('interface Cursor{next():IteratorResult<number>}function cursor():Cursor{const value={next():IteratorResult<number>{return {done:false,value:1}},throw(error:Error){return {done:false as const,value:"bad"}}};return value;}',C.assignment,/iterator throw may yield/);
	rejects('interface Cursor{next():IteratorResult<number>}function cursor():Cursor{const value={next():IteratorResult<number>{return {done:false,value:1}},return(){return {done:false as const,value:"bad"}}};return value;}',C.assignment,/iterator return may yield/);
	accepts('const source={[Symbol.iterator](){return {next(){return {done:false,value:1}},throw(error:Error){return {done:false,value:2}},return(){return {done:true as const,value:undefined}}}}};function* use():Generator<number,undefined,undefined>{yield* source;return undefined;}');
	rejects('const source={[Symbol.iterator](){return {next(){return {done:false,value:u8(1)+u8(2)}}}}};for(const n of source){const value:number=n;break;}',C.assignment,/native numeric/);
	accepts('const source={[Symbol.iterator](){return {next(){return {done:false,value:u8(1)+u8(2)}}}}};for(const n of source){const value:u8=n;break;}');
});

test('soundness accepts explicit undefined for defaulted call parameters and tuple spreads', () => {
 accepts(`
  function scaled(value: number, factor = 2): number { return value * factor; }
  function same(value = 0): boolean { return value === 1; }
  function native(value: u8 = u8(7)): u8 { return value; }
  function identity<T>(fallback: T, value: T = fallback): T { return value; }
  class Defaults {
   value: number;
   constructor(value = 3) { this.value = value; }
   read(step = 1): number { return this.value + step; }
  }
  const args: [number, undefined] = [3, undefined];
  const nativeArgs: [undefined] = [undefined];
  const direct: number = scaled(3, undefined);
  const spread: number = scaled(...args);
  const sameResult: boolean = same(undefined);
  const narrowed: u8 = native(undefined);
  const spreadNative: u8 = native(...nativeArgs);
  const genericNative: u8 = identity(u8(9), undefined);
  function forwarded(value: u8 | undefined): u8 { return identity(u8(9), value); }
  const forwardedNative: u8 = forwarded(undefined);
  const owner = new Defaults(undefined);
  const method: number = owner.read(undefined);
  const alias = same;
  const aliased: boolean = alias(undefined);
 `);
});
test('soundness rejects undefined for genuinely required parameters and wrong default types', () => {
 for (const source of [
  'function f(value:number):number{return value;} f(undefined);',
  'function f(value:number):number{return value;} const args:[undefined]=[undefined]; f(...args);',
  'function f(...values:number[]):number{return values.length;} f(undefined);',
  'function f(value=1):number{return value;} f(true);',
  'function f(value=1):number{return value;} f("1");',
  'function f(value:u8=u8(1)):u8{return value;} f(1);',
  'function f(value:number):number; function f(value=1):number{return value;} f(undefined);',
 ]) rejects(source, C.assignment);
});

test('a guard after a call tests the value itself again', () => {
	const guard = (type, value, use, call = 'this.clear();') => `class H { v: ${type} | undefined = ${value}; clear(): void { this.v = undefined; }
		f(): string { if (this.v !== undefined) { ${call} ${use} } return 'none'; } }
		function show(value: ${type}): string { return String(value); }`;
	for (const [type, value] of [['i32', '1'], ['boolean', 'true'], ['string', "'a'"]]) {
		for (const use of [`return show(this.v ?? ${value});`, `return show(this.v || ${value});`, "if (this.v) return 'yes';", "return this.v ? 'yes' : 'no';",
			`return String(this.v === ${value});`, `return String((this.v) !== ${value});`, 'return String(!this.v);', "return typeof this.v === 'undefined' ? 'gone' : 'there';"]) {
			accepts(guard(type, value, use), true);
			accepts(guard(type, value, use, ''), true);
		}
		// The other uses keep the narrowed type.
		for (const use of ['return show(this.v);', `return show(this.v && ${value});`]) {
			assert.ok(check(guard(type, value, use), '', true).diagnostics.some(item => item.code === C.narrowing), use);
			accepts(guard(type, value, use, ''), true);
		}
	}
	// A Boolean without undefined keeps its type.
	accepts('class D { on: boolean = true; stop(): void { this.on = false; } f(): i32 { if (this.on) { this.stop(); if (this.on) return 1; } return 0; } }', true);
});

test('a switch clause cannot use a variable that another clause declares', () => {
	rejects('function f(x: i32): i32 { switch (x) { case 1: let q: i32 = 5; return q; case 2: q = 7; return q; default: return 0; } }', C.initialization);
	rejects('function f(x: i32): i32 { switch (x) { case 1: let q: i32; q = 5; case 2: q = 7; return q; } return 0; }', C.initialization);
	accepts('function f(x: i32): i32 { switch (x) { case 1: let q: i32 = 5; q++; return q; case 2: { let q: i32 = 7; q++; return q; } } return 0; }');
	accepts('function f(x: i32): i32 { switch (x) { case 1: for (let q: i32 = 0; q < 2; q++) x += q; break; case 2: x++; } return x; }');
});

test('overloaded identity uses only the unchanged argument of each signature', () => {
	const signatures = 'function f(x:number):number;function f(x:string):string;';
	accepts(signatures + 'function f(x:number|string){return (x);}');
	rejects(signatures + "function f(x:number|string){x='wrong';return x;}", C.overload);
	rejects('function f(x:number):string;function f(x:string):number;function f(x:number|string){return x;}', C.overload);
	rejects("function f():number;function f(x:string):string;function f(x:number|string='wrong'){return x;}", C.overload);
});

const refuses = source => assert.ok(check(source, '', true).diagnostics.some(item => item.code === C.assignment), source);

test('a test does not prove a field that changes before the read', () => {
	const rows = 'declare function show(n: i32): void; interface Row { v: { n: i32 } | null } const a: Row[] = []; const clear = () => { for (const x of a) x.v = null; }; for (const r of [{ v: { n: 4 } }, { v: null }]) { a.push(r); ';
	accepts(rows + 'clear(); if (r.v !== null) show(r.v.n); }', true);
	for (const use of ['if (r.v !== null) { clear(); show(r.v.n); }', 'if (r.v === null) continue; a[0]!.v = null; show(r.v.n);']) refuses(rows + use + ' }');
	// The type of this record shows no null, so no test can find it.
	refuses('declare function show(n: i32): void; interface Row { v: { n: i32 } | null } const a: Row[] = []; const r = { v: { n: 4 } }; a.push(r); a[0]!.v = null; show(r.v.n);');
	refuses('declare function show(n: i32): void; interface Row { v: { p: { n: i32 } | null } | null } const a: Row[] = []; for (const r of [{ v: { p: { n: 4 } } }, { v: null }]) { a.push(r); if (r.v !== null) { a[0]!.v!.p = null; show(r.v.p.n); } }');
});

test('the message for a class that extends a built-in class names another form', () => {
	const messages = source => check(source).diagnostics.map(item => String(item.messageText)).join('\n');
	assert.match(messages('class Fault extends Error { code: i32 = 1; }'), /cannot extend the built-in Error.*own name and message/s);
	assert.match(messages('class Names extends Map<string, i32> {}'), /cannot extend the built-in Map.*field of the class/s);
	accepts("class Fault { name = 'Fault'; constructor(public message: string) {} } class Late extends Fault { code: i32 = 1; } throw new Late('x');", true);
});

test('only values of the same enumeration change places', () => {
	const names = 'enum M { A = 1, B = 2 } enum N { A = 1, B = 2 } let a = M.A; ';
	accepts(names + 'let b = M.B; [a, b] = [b, a];', true);
	refuses(names + 'let b = N.A; [a] = [b];');
	refuses(names + 'const n: i32 = 7; [a] = [n];');
});
