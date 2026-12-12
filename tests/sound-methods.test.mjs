// SilicTS strict source checks for declared methods. Project license not selected.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { createBuiltinRegistry } from '../compiler/builtins.mjs';
import { SOUND_CODES, validateSoundTypes } from '../compiler/sound.mjs';

const library = path.resolve(import.meta.dirname, '../sdk/lib/silicts.d.ts');
const fixture = path.resolve(import.meta.dirname, 'method-probe.ts');
function check(source) {
	const options = { noLib: true, strict: true, exactOptionalPropertyTypes: true, noEmit: true, types: [],
		target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext };
	const host = ts.createCompilerHost(options), get = host.getSourceFile;
	host.getSourceFile = (file, ...args) => path.resolve(file) === fixture
		? ts.createSourceFile(file, source, options.target, true) : get(file, ...args);
	const program = ts.createProgram([library, fixture], options, host);
	const file = program.getSourceFile(fixture);
	const registry = createBuiltinRegistry(program, { standardLibrary: library });
	const diagnostics = validateSoundTypes(program, { sourceFiles: [file], trustedIntrinsics: registry.intrinsics });
	return { program, file, diagnostics };
}

// Each line is independently diagnosed, even for operators that tsc also
// rejects. Keep the full set of writes in one in-memory program.
function rejects(lines, code = SOUND_CODES.prototype, expected = /method|prototype/) {
	const { file, diagnostics } = check(lines.join('\n'));
	for (const [line, source] of lines.entries()) {
		const issues = diagnostics.filter(d => d.file === file && file.getLineAndCharacterOfPosition(d.start).line === line);
		assert.ok(issues.some(d => d.code === code && expected.test(d.messageText)),
			source + '\n' + issues.map(d => d.messageText).join('\n'));
	}
}

test('declarations retain ownership across writes, aliases, prototype and static access', () => {
	rejects([
		'class A { run(){return 1} } const a=new A(); const alias=a; alias.run=()=>2;',
		'const proto=A.prototype; proto["run"]=()=>2;',
		'A.prototype=new A();',
		'class B extends A {} const inherited=new B(); inherited.run ||= ()=>2;',
		'class C { static run(){return 1} } const ctor=C; ctor.run=()=>2;',
		'class D extends A { override run=()=>2; }',
		'class E extends C { static override run=()=>2; }',
		'class F { run(){return 1} replace(){this.run=()=>2;} }',
		'const obj={run(){return 1}}; obj.run=()=>2;',
		'interface View { run?():number } function remove(x:View){ delete x.run; }',
		'const key="run"; ++a[key];',
		'a.run--;',
		'({value:a.run}={value:()=>2});',
		'[[a.run]]=[[()=>2]];',
		'for (a.run of [()=>2]) {}',
		'for (a.run in {key:1}) {}',
		'Object.assign(a,{run:()=>2});',
		'Object.assign.call(Object,a,{run:()=>2});',
		'Object.assign.apply(Object,[a,{run:()=>2}]);',
		'const copy=Object.assign; copy(a,{run:()=>2});',
	]);
});

test('computed writes inspect each receiver, selector and type parameter', () => {
	rejects([
		'interface Handler {run():number; slot:()=>number} function set(h:Handler,key:keyof Handler){h[key]=()=>2;}',
		'function union(h:Handler|{run:()=>number}){h.run=()=>2;}',
		'function generic<T extends Handler>(h:T){h.run=()=>2;}',
		'function write<T,K extends keyof T>(h:T,key:K,value:T[K]){h[key]=value;}',
		'interface Named { [key:string]:()=>number; run():number } function indexed(h:Named,key:string){h[key]=()=>2;}',
		'const numeric={7(){return 1}}; numeric[7]=()=>2;',
		'const keyed={ [Symbol.iterator](){return [1].values();} }; keyed[Symbol.iterator]=()=>[2].values();',
	]);
});

test('asserted selector writes cannot hide a declared method behind a callback field', () => {
	rejects([
		"class C { slot=()=>1; run(){return 2;} } const c=new C(); let k:'slot'='slot'; (k as string)='run'; c[k]=()=>3;",
		"const view:{slot:()=>number}=c; const alias=k; view[alias]=()=>4;",
		"let next:'slot'='slot'; function write(){c[next]=()=>5;} (next as string)='run'; write();",
	]);
	const { program, diagnostics } = check(`
		const values = [1, 2];
		let i = 0;
		(i as number | string) = 1;
		values[i] = 3;
		for (let n = 0; n < values.length; n++) values[n] += 1;
		const c = { slot: () => 1, run() { return 2; } };
		let key: 'slot' = 'slot';
		(key as string) = 'slot';
		c[key] = () => 4;
	`);
	assert.deepEqual([...ts.getPreEmitDiagnostics(program), ...diagnostics].map(d => d.messageText), []);
});

test('asserted selectors cannot redirect reads between an array index and length', () => {
	rejects([
		"const values=[7]; let index:number=0; (index as number|string)='length'; const first=values[index];",
		"let size:'length'='length'; (size as string)='0'; const alias=size; const second=values[alias];",
	], SOUND_CODES.assertion, /read.*selector/);
});

test('structural assignments cannot grant a write capability on a method', () => {
	rejects([
		'class C { run(){return 1} } type Slot={run:()=>number}; const alias:Slot=new C();',
		'function change(x:Slot){x.run=()=>2;} change(new C());',
		'function returnAlias():Slot{return new C();}',
		'const nested:{item:Slot}={item:new C()};',
		'const weak:{}=new C(); const hidden:{run?:()=>number}=weak; hidden.run=()=>3;',
		'const erased:object=new C(); const erasedAlias:{run?:number}=erased; erasedAlias.run=42;',
		'const object:Slot={run(){return 1}};',
		'interface Indexed { [key:string]:()=>number; run():number } function map(value:Indexed){const alias:Record<string,()=>number>=value;}',
	], SOUND_CODES.assignment);
});

test('logical stores, iterator assignments and in-guards cannot hide methods', () => {
	const base = 'class C {tag=1; run(){return 1}} const c=new C(); type Slot={run:()=>number};';
	rejects([
		base + 'let view:Slot={run:()=>0}; view &&= c; view.run=()=>2;',
		'let other:Slot|undefined; other ||= c;',
		'let last:Slot|undefined; last ??= c;',
		'const list=[c]; for(view of list){view.run=()=>2;}',
		'for({value:view} of [{value:c}]){}',
		'for([view] of [[c]]){}',
		'for(const typed:Slot of list){}',
	], SOUND_CODES.assignment, /Logical assignment|For-of/);
	rejects([
		'function patch(x:{tag:number}|{run:()=>number}){const key="run"; if(key in x)x.run=()=>2;}',
		'function numeric(x:{tag:number}|{7:()=>number}){const n=7; const k=n; if(k in x)x[7]=()=>2;}',
	], SOUND_CODES.narrowing, /in-test/);
	rejects([
		base + 'const data={tag:1,run:()=>2}; const weak:{tag:number}=data; Object.assign(c,{...weak});',
		'const erased:{tag:number}=c; Object.assign(erased,{...{...weak}});',
	]);
});

test('overrides, decorators, writable callbacks and unrelated keys still work', () => {
	const { program, diagnostics } = check(`
		function observe(method:(this:A)=>number, context:ClassMethodDecoratorContext<A,(this:A)=>number>){return method;}
		class A { count=1; @observe run(){return this.count;} static id(){return 1;} }
		class B extends A { override run(){return super.run()+1;} static override id(){return 2;} }
		interface View {run():number}
		const view:View=new B(); const result=view.run();
		class Slot { run=()=>1; }
		const slot=new Slot(); slot.run=()=>2;
		const fresh:{run?:()=>number}={};
		const alias:{run?:()=>number}=fresh; alias.run=()=>1;
		let active:Slot|undefined; active ??= slot; active &&= new Slot();
		let current=new Slot(); for(current of [slot]){current.run=()=>3;}
		for({item:current} of [{item:slot}]){current.run=()=>4;}
		const record={run(){return 1}, cb:()=>1, other:()=>2};
		record.cb=()=>3;
		function update(key:'cb'|'other'){record[key]=()=>5;}
		Object.assign(record,{cb:()=>4});
		const callbacks:Record<string,()=>number>={}; callbacks['run']=()=>3;
		class Local {assign(x:View, y:View){return x.run()+y.run();}}
		const sum=new Local().assign(view,{run(){return 2}});
	`);
	assert.deepEqual([...ts.getPreEmitDiagnostics(program), ...diagnostics].map(d => d.messageText), []);
});
