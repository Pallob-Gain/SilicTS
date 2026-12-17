// SilicTS bounded exact BigInt interpreter/native parity. No project license selected.
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { root, runtime } from './thread-fixtures.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

let directory, sequence = 0;
before(() => { mkdirSync(join(root, 'out'), { recursive: true }); directory = mkdtempSync(join(root, 'out', 'bigint-')); });
function oracle(source) {
	const logs = [];
	const javascript = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
	runInNewContext(javascript, { console: { log: (...values) => logs.push(values.map(String).join(' ')) } }, { timeout: 10000 });
	return logs;
}
function compile(source) {
	const id = sequence++, input = join(directory, `${id}.uvm`);
	const binary = compileSource(source, { fileName: join(directory, `${id}.ts`), target: 'desktop' });
	writeFileSync(input, binary); return { input, binary, id };
}
function run(executable, args = []) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, input: 'quit\n', encoding: 'latin1', timeout: 30000 });
	assert.equal(result.error, undefined, result.error?.message);
	return { status: result.status, stderr: result.stderr, replies: decodeOutput(result.stdout) };
}
function logs(result) {
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.replies.every(reply => !reply.faulted), JSON.stringify(result.replies));
	return result.replies.flatMap(reply => reply.logs ?? []);
}
const fixtures = [
	{ name: 'exact large literals and arithmetic', source: `
		const large=18446744073709551616n;
		console.log(large,large+1n,large*large,2n**128n,0xffn,0o777n,0b101n);
		console.log(-large,(-7n)/3n,(-7n)%3n,~large,large&-1n,large|1n,large^1n);
		console.log(large<<4n,large>>4n,8n<<-2n,-7n>>1n);
		let x=9223372036854775807n;console.log(x++,x,++x);x-=3n;console.log(x);x*=3n;x/=3n;x%=100n;console.log(x);
		let value=0n;for(let i=0n;i<100n;i++){value+=i;}console.log(value);
		function twice(v:bigint):bigint{return v*2n;}console.log(twice(large));
		const box={value:large};console.log(box.value++,box.value);box.value+=2n;console.log(box.value);
		function dynamicUpdates(dynamic:number|bigint){
			const dynamicBox={value:dynamic};console.log(dynamic++,dynamic,++dynamic);console.log(dynamicBox.value++,dynamicBox.value);
			let text=Number('4');const previous=text++;console.log(previous,typeof previous,text,typeof text);
			text=Number('-0');const zero=text++;console.log(1/zero,text);
		}dynamicUpdates(large);
	` },
	{ name: 'mixed numeric union updates retain the actual runtime kind', source: `
		function update(value:number|bigint){const previous=value++;console.log(previous,typeof previous,value,typeof value);const result=--value;console.log(result,typeof result);}
		update(4);update(18446744073709551616n);
		function field(value:number|bigint){const box={value};console.log(box.value++,box.value);}
		field(9);field(99n);
	` },
	{ name: 'construction, conversion and chosen-width operations', source: `
		console.log(BigInt('9007199254740993'),BigInt('0x10000000000000000'),BigInt(true),BigInt(false),BigInt(9007199254740992),BigInt(''));
		const zero=0n,one=1n;console.log(typeof 1n,Boolean(0n),Boolean(1n),!zero,!one,String(123n),'big='+123n,Number(9007199254740993n));
		console.log((255n).toString(16),(255n).toString(2),(255n).toString(),(12n).valueOf());
		console.log(BigInt.asIntN(8,255n),BigInt.asUintN(8,-1n),BigInt.asIntN(64,18446744073709551615n),BigInt.asUintN(64,-1n));
		console.log(BigInt.asIntN(0,999n),BigInt.asUintN(4096,1n),BigInt.asIntN(12,BigInt('-4097')));
		const width='8',radix='16';console.log(BigInt.asIntN(Number(width),255n),(255n).toString(Number(radix)));
		const bomWidth='\\uFEFF8\\uFEFF',bomRadix='\\uFEFF16\\uFEFF';console.log(BigInt.asIntN(Number(bomWidth),255n),(255n).toString(Number(bomRadix)));
	` },
	{ name: 'strict and loose comparisons, exact mixed numeric comparisons', source: `
		const texts=['1','1.0','1e0','0x1','9007199254740993','9007199254740992','-0x1',''];
		type Operand=bigint|number|string|boolean|null|undefined|{valueOf():bigint}|string[];
		function equal(left:Operand,right:Operand){return left==right;}
		function strict(left:bigint|number,right:bigint|number){return left===right;}
		for(let i=0;i<texts.length;i++) console.log(equal(1n,texts[i]),equal(9007199254740993n,texts[i]));
		console.log(equal(1n,true),equal(0n,false),equal(0n,null),equal(0n,undefined),equal(1n,1),strict(1n,1),1n===1n);
		console.log(9007199254740993n>9007199254740992,9007199254740993n<9007199254740994,1n<1.5,-1n>-1.5,1n<Infinity,1n>NaN);
		const box={valueOf(){return 9007199254740993n;}};console.log(equal(9007199254740993n,box));
		const list=['9007199254740993'];console.log(equal(9007199254740993n,list));
	` },
	{ name: 'immutable values and Map/Set key identity', source: `
		const key=2n**100n;const map=new Map<bigint,string>();map.set(key,'first');map.set(BigInt(key.toString()),'same');
		console.log(map.size,map.get(key),map.has(key+1n));
		const set=new Set<bigint|number>([1n,1,BigInt('1'),2n**100n,BigInt((2n**100n).toString())]);console.log(set.size,set.has(1n),set.has(1));
		let total=0n;for(const v of [1n,2n,3n])total+=v;console.log(total);
		const values=[key];const copy=values.slice();values[0]=1n;console.log(copy[0],values[0]);
		const callbacks:Array<()=>bigint>=[];for(let i=0n;i<3n;i++)callbacks.push(()=>i);console.log(callbacks[0](),callbacks[1](),callbacks[2]());
	` },
];
for (const fixture of fixtures) test(`BigInt: ${fixture.name}`, () => {
	const app = compile(fixture.source); assert.equal(app.binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
	assert.deepEqual(logs(run(runtime, [app.input])), oracle(fixture.source));
});
// Strict programs cannot defer these type errors to the VM. Keep the
// executable cases below shared by the interpreter and both LLVM levels.
const invalidSources = [
	['mixed arithmetic', 'console.log(1n+2);', /Operator '\+' cannot be applied/],
	['unsigned shift', 'console.log(8n>>>1n);', /Operator '>>>' cannot be applied/],
	['number asIntN', 'console.log(BigInt.asIntN(8,1));', /'number' is not assignable to parameter of type 'bigint'/],
	['string width', "console.log(BigInt.asIntN('8',1n));", /'string' is not assignable to parameter of type 'number'/],
	['string radix', "console.log((255n).toString('16'));", /'string' is not assignable to parameter of type 'number'/],
	['unconverted mixed native operands', 'const limit=u64(1);console.log(1n>limit);', /Native arithmetic requires matching numeric kinds/],
	['string increment', "let text='4';console.log(text++);", /arithmetic operand must be/],
	['false asserted increment', 'let value=1 as any as bigint;console.log(value++);', /Unsafe type assertion|any is not supported/],
	['false asserted valueOf', 'const value=1 as any as bigint;console.log(value.valueOf());', /Unsafe type assertion|any is not supported/],
];
for (const [name, source, error] of invalidSources) test(`BigInt rejects ${name} at compile time`, () => {
	assert.throws(() => compile(source), error);
});
const errors = [
	['division zero', 'console.log(1n/0n);', /division by zero/],
	['negative exponent', 'console.log(2n**-1n);', /exponent must be nonnegative/],
	['fractional constructor', 'console.log(BigInt(1.5));', /finite integral/],
	['bad string', "console.log(BigInt('1.5'));", /Cannot convert string/],
	['JSON rejection', 'console.log(JSON.stringify({value:1n}));', /JSON cannot serialize BigInt/],
	['quota shift', 'console.log(1n<<4096n);', /4096-bit resource limit/],
	['quota power', 'console.log(2n**4096n);', /4096-bit resource limit/],
	['oversize equality string', `function same(text:string|bigint){return 1n==text;}console.log(same('${'9'.repeat(1235)}'));`, /4096-bit resource limit/],
];
for (const [name, source, error] of errors) test(`BigInt rejects ${name}`, () => {
	const result = run(runtime, [compile(source).input]);
	assert.ok(result.replies.some(reply => reply.faulted), JSON.stringify(result));
	assert.match(JSON.stringify(result), error);
});
// A concrete native kind only accepts matching operands. Carry mixed
// values through declared unions so the VM compares the original bits.
const nativeComparisonSource = `
		function typed(limit:u64|bigint,fraction:f32|bigint){
			console.log(18446744073709551616n>limit,limit<18446744073709551616n,18446744073709551615n<=limit,limit>=18446744073709551615n);
			console.log(1n<fraction,fraction>1n,2n>fraction);
		}
		function dynamic(large:number|bigint,small:number|bigint,ordinary:number|bigint,limit:u64|bigint,fraction:f32|bigint){
			console.log(large>limit,limit<large,large===limit,limit!==large);
			console.log(small<fraction,fraction>small);console.log(ordinary>fraction,fraction<ordinary);
		}
		function union(value:number|bigint,fraction:f32|bigint){console.log(value<fraction,fraction>value);}
		function effects(){
			let trace='';
			function left():number|bigint{trace+='L';return 18446744073709551616n;}
			function right():u64|bigint{trace+='R';return u64('18446744073709551615');}
			console.log(left()>right(),trace);
		}
		const limit=u64('18446744073709551615'),fraction=f32(1.5);
		typed(limit,fraction);dynamic(18446744073709551616n,1n,2,limit,fraction);union(1,fraction);union(1n,fraction);effects();
	`;
const nativeComparisonLogs = ['true true true true','true true true','true true false true','true true','true true','true true','true true','true LR'];
test('BigInt compares exactly with native fixed-width values without converting BigInt', () => {
	assert.deepEqual(logs(run(runtime,[compile(nativeComparisonSource).input])),nativeComparisonLogs);
});
test('dynamic increment preserves native primitive width and wrapping', () => {
	assert.deepEqual(logs(run(runtime, [compile(`
		function increment(value:u8|bigint,wide:u64|bigint){
			console.log(value++,value,++value);console.log(wide++,wide);
		}
		increment(u8(255),u64('18446744073709551615'));
	`).input])), ['255 0 1', '18446744073709551615 0']);
});
test('BigInt methods require narrowing mixed numeric union receivers', () => {
	for(const method of ['toString','valueOf']) assert.throws(()=>compile(`function report(value:number|bigint){value.${method}();}report(42);report(42n);`),/Narrow the receiver to bigint/);
	assert.deepEqual(logs(run(runtime,[compile(`function report(value:1n|2n){console.log(value.toString(),value.valueOf());}report(1n);report(2n);function narrowed(value:number|bigint){if(typeof value==='bigint')console.log(value.toString(),value.valueOf());else console.log(String(value));}narrowed(42);narrowed(42n);`).input])),['1 1','2 2','42','42 42']);
});
test('BigInt literals and operations are versioned and bounded during compilation', () => {
	assert.throws(() => compile(`console.log(0x1${'0'.repeat(1024)}n);`), /4096-bit resource limit/);
	assert.throws(() => compile('console.log(+1n);'), /Unary \+ is not defined for BigInt|cannot be applied to type/);
	const app = compile('console.log(1n);');
	const old = Buffer.from(app.binary); old.write('UVMW', 0); old.writeUInt16LE(32, 4); old.writeUInt16LE(32, 6);
	const path = join(directory, 'forged-old.uvm'); writeFileSync(path, old);
	const result = spawnSync(runtime, [path], { cwd: root, windowsHide: true, input: 'quit\n', encoding: 'latin1', timeout: 10000 });
	assert.notEqual(result.status, 0); assert.match(result.stderr + result.stdout, /constant|version|BigInt/i);
	assert.equal(compile('console.log(1+2);').binary.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
});
// Each case compiles at its original entry scope. Wrapping a register-dense
// fixture adds closure/setup registers and can exceed the same 256-register
// quota even when its unwrapped standalone application is valid.
const nativeBatches = [...fixtures, { name:'native fixed-width comparisons', source:nativeComparisonSource, expected:nativeComparisonLogs }].map(fixture=>({
	source:fixture.source,
	expected:fixture.expected ?? oracle(fixture.source),
}));
test('BigInt native fixture batches stay within compiler register limits', () => {
	for(const batch of nativeBatches) assert.equal(compile(batch.source).binary.readUInt16LE(4),CURRENT_PACKAGE_VERSION);
});
let clang, missing;try { clang = findClang(); } catch (error) { missing = error.message; }
test('BigInt LLVM O0/O2 retains exact values, errors and instruction budgets', { skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 1800000 }, async t => {
	assert.ok(clang, missing);let build = true;
	async function native(source, opt) {
		const app = compile(source);
		const result = await buildAot({ input: app.input, output: join(directory, `native-${app.id}${process.platform === 'win32' ? '.exe' : '.native'}`), clang, opt }, { build, quiet: true });
		build = false;return { ...app, ...result };
	}

	for(const opt of ['0','2']) await t.test(`LLVM O${opt}`, async()=>{
		for(const batch of nativeBatches){
			const app = await native(batch.source,opt);assert.deepEqual(logs(run(app.output)),batch.expected);assert.deepEqual(run(app.output),run(app.runtime,[app.input]));
		}
		const budget = await native('let value=1n;for(let i=0;i<5;i++)value=(value<<17n)+1n;console.log(value);',opt);
		const result=run(budget.runtime,[budget.input]);const count=result.replies[0].metrics.instructions;
		for(const amount of [1,2,10,20,40,count-1,count,count+1])assert.deepEqual(run(budget.output,['--budget',String(amount)]),run(budget.runtime,[budget.input,'--budget',String(amount)]),`budget ${amount}`);
		for(const [name,source] of errors){const failure=await native(source,opt);assert.deepEqual(run(failure.output),run(failure.runtime,[failure.input]),name);}
	});
});
