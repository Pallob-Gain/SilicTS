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
		function dynamicUpdates(dynamic:int|bigint){
			const dynamicBox={value:dynamic};console.log(dynamic++,dynamic,++dynamic);console.log(dynamicBox.value++,dynamicBox.value);
			let text=Number('4');const previous=text++;console.log(previous,typeof previous,text,typeof text);
			text=Number('-0');const zero=text++;console.log(1/zero,text);
		}dynamicUpdates(large);
	` },
	{ name: 'mixed numeric union updates retain the actual runtime kind', source: `
		function update(value:int|bigint){const previous=value++;console.log(previous,typeof previous,value,typeof value);const result=--value;console.log(result,typeof result);}
		update(4);update(18446744073709551616n);
		function field(value:int|bigint){const box={value};console.log(box.value++,box.value);}
		field(9);field(99n);
		function indexed(value:int|bigint){
			const cells=[value];let i=0;
			console.log(cells[i++]++,cells[0],i);
			console.log(--cells[--i],cells[0],i);
		}
		indexed(7);indexed(9007199254740993n);
		function narrowed(value:int|bigint){
			if(typeof value==='bigint')console.log(value++,value);
			else console.log(--value,value);
		}
		narrowed(5);narrowed(9007199254740993n);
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
		type Operand=bigint|int|string|boolean|null|undefined|{valueOf():bigint}|string[];
		function equal(left:Operand,right:Operand){return left==right;}
		function strict(left:bigint|int,right:bigint|int){return left===right;}
		for(let i=0;i<texts.length;i++) console.log(equal(1n,texts[i]),equal(9007199254740993n,texts[i]));
		console.log(equal(1n,true),equal(0n,false),equal(0n,null),equal(0n,undefined),equal(1n,1),strict(1n,1),1n===1n);
		console.log(9007199254740993n>9007199254740992,9007199254740993n<9007199254740994,1n<1.5,-1n>-1.5,1n<Infinity,1n>NaN);
		const box={valueOf(){return 9007199254740993n;}};console.log(equal(9007199254740993n,box));
		const list=['9007199254740993'];console.log(equal(9007199254740993n,list));
	` },
	{ name: 'immutable values and Map/Set key identity', source: `
		const key=2n**100n;const map=new Map<bigint,string>();map.set(key,'first');map.set(BigInt(key.toString()),'same');
		console.log(map.size,map.get(key),map.has(key+1n));
		const set=new Set<bigint|int>([1n,1,BigInt('1'),2n**100n,BigInt((2n**100n).toString())]);console.log(set.size,set.has(1n),set.has(1));
		let total=0n;for(const v of [1n,2n,3n])total+=v;console.log(total);
		const values=[key];const copy=values.slice();values[0]=1n;console.log(copy[0],values[0]);
		const callbacks:Array<()=>bigint>=[];for(let i=0n;i<3n;i++)callbacks.push(()=>i);console.log(callbacks[0](),callbacks[1](),callbacks[2]());
	` },
	{ name: 'a union with a number after a test', source: `
		interface Box { v: i32 | bigint; w: f32 | bigint | string }
		function read(b: Box): string {
			let out = '';
			if (typeof b.v === 'bigint') { const y = b.v; out += b.v * b.v + ' ' + (y + 1n) + ' ' + (b.v > y) + (b.v === y); } else out += b.v * b.v;
			if (typeof b.w === 'bigint') { let z = b.w; z += 2n; z++; out += ' ' + z + -b.w; } else if (typeof b.w === 'string') out += b.w + b.w.length; else out += ' ' + b.w * 2;
			return out;
		}
		function sum(list: (i32 | bigint)[]): string { let a: i32 = 0, b = 0n; for (const v of list) if (typeof v === 'bigint') b += v * v; else a += v * v; return a + ' ' + b; }
		function top(x: i32 | bigint): i32 { if (typeof x === 'bigint') { const m = x > 5n ? x : 5n, list = [x, m]; return Number(list[0]! + m); } return x; }
		console.log(read({ v: 3, w: 1.5 }), read({ v: 9n, w: 4n }), read({ v: 1, w: 'ab' }), sum([1, 2n, 3, 4n]), top(7), top(3n), top(8n));
	` },
	{ name: 'a literal beside a value after a test', source: `
		class Meter {
			limit: f64 | bigint = 10;
			private low() { if (typeof this.limit === 'bigint') return this.limit; return 0; }
			average(): f64 { const low = this.low(); return typeof low === 'number' ? (low + 5) / 2 : Number(low); }
		}
		function pick(x: f64 | bigint): string { const r = typeof x === 'bigint' ? x : 1; return typeof r === 'number' ? String(r / 2) : String(r * 2n); }
		function halves(x: f32 | bigint): string { let y = typeof x === 'bigint' ? x : 1, s = ''; for (let i: i32 = 0; i < 3; i++) { if (typeof y === 'number') y = y / 2; else y = y / 2n; s += String(y) + ' '; } return s; }
		function clamp(x: f64 | bigint, k: i32) { return typeof x === 'bigint' ? x : k; }
		function both(x: f64 | bigint, y: f64 | bigint, first: boolean): string { if (typeof x !== 'bigint' || typeof y !== 'bigint') return 'none'; const a = first ? x : y, b = (first ? y : x) * 2n; return String(a + b); }
		function zero(x: f64 | bigint) { return typeof x === 'bigint' ? x : 0; }
		function apply(call: (x: f64 | bigint) => f64 | bigint): string { return String(call(3)) + String(call(4n)); }
		const m = new Meter(), c = clamp(4, 3); let out = '' + m.average(); m.limit = 4n; out += ' ' + m.average();
		console.log(out, pick(3), pick(3n), halves(2), halves(9n), both(1n, 2n, true), both(1n, 2, true), apply(zero));
		if (typeof c === 'number') console.log(c / 2);
		function half(v: f64 | bigint): string { return typeof v === 'number' ? String(v / 2) : String(v); }
		function stored(x: f64 | bigint, y: i32 | bigint): string {
			const list = [typeof x === 'bigint' ? x : 1], row = { v: typeof x === 'bigint' ? x : 3 }, map = new Map([['a', typeof x === 'bigint' ? x : 5]]);
			const mapped = [x].map(v => typeof v === 'bigint' ? v : 9);
			let out = half(list[0]!) + half(row.v) + half(map.get('a')!) + half(mapped[0]!);
			if (typeof x === 'bigint' && typeof y === 'bigint') { const copy = x, r = out.length > 99 ? copy : 1, s = out.length > 99 ? y : out.length > 98 ? x : 1; out += half(r) + half(s); }
			return out;
		}
		console.log(stored(2, 3), stored(2n, 3n));
	` },
	{ name: 'number literals beside a narrowed bigint keep their own type', source: `
		function sum(...v: (u32 | bigint)[]): string { let out = ''; for (const x of v) out += String(x) + ' '; return out; }
		function show(v: u32 | bigint): string { return String(v); }
		function halves(x: f64 | bigint, j: i32): string {
			if (typeof x !== 'bigint') return 'n';
			let out = '', total: f64 = 0; const r = j > 0 ? { a: x, b: 1 } : { a: x, b: 0.5 };
			for (const v of [{ a: x, b: 1 }, { a: x, b: 0.5 }]) { out += String(Math.floor(v.b)) + ' '; total += v.b; }
			return out + total + ' ' + r.b * 2 + ' ' + [{ a: x, b: 1 }, { a: x, b: 0.5 }].map(v => String(v.b)).join();
		}
		function signs(x: u32 | bigint): string {
			if (typeof x !== 'bigint') return 'n';
			return [x, -1].map(v => String(v)).join() + ' ' + String({ v: x > 9n ? x : -1 }.v) + ' ' + [x, 4000000000].map(show).join() + ' ' + sum(...[x, 4000000000]);
		}
		function pairs(x: i32 | bigint, k: u8): string {
			if (typeof x !== 'bigint') return 'n';
			const r = { a: x, b: [[k, 1]] }; r.b[0]!.push(k); return r.b[0]!.join();
		}
		console.log(halves(7n, 1), halves(7n, 0), signs(7n), pairs(7n, 5));
	` },
	{ name: 'operators on two narrowed bigint values', source: `
		function all(x: f64 | bigint, y: i32 | bigint): string {
			if (typeof x !== 'bigint' || typeof y !== 'bigint') return 'n';
			const first = [~x, x & y, x | y, x ^ y, x << y, x >> y, -x, x + y, x - y, x * y, x / y, x % y, x ** y].map(v => String(v)).join();
			x ^= y; x <<= 2n; y |= 8n; x++; return first + ' ' + x + ' ' + y;
		}
		console.log(all(7n, 2n), all(-7n, 3n), all(1, 2n));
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
	['string width', "console.log(BigInt.asIntN('8',1n));", /'string' is not assignable to parameter of type 'i32'/],
	['string radix', "console.log((255n).toString('16'));", /'string' is not assignable to parameter of type 'i32'/],
	['mixed native arithmetic', 'const limit=u64(1);console.log(1n+limit);', /Convert bigint explicitly before mixing it with a machine number/],
	['mixed native strict equality', 'const limit=u64(1);console.log(1n===limit);', /Convert bigint explicitly before mixing it with a machine number/],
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
// Ordering and loose equality compare the original bits, whether the
// operand has a concrete machine type or a declared union with bigint.
const nativeComparisonSource = `
		function typed(limit:u64|bigint,fraction:f32|bigint){
			console.log(18446744073709551616n>limit,limit<18446744073709551616n,18446744073709551615n<=limit,limit>=18446744073709551615n);
			console.log(1n<fraction,fraction>1n,2n>fraction);
		}
		function dynamic(large:int|bigint,small:int|bigint,ordinary:int|bigint,limit:u64|bigint,fraction:f32|bigint){
			console.log(large>limit,limit<large,large===limit,limit!==large);
			console.log(small<fraction,fraction>small);console.log(ordinary>fraction,fraction<ordinary);
		}
		function union(value:int|bigint,fraction:f32|bigint){console.log(value<fraction,fraction>value);}
		function ordered(value:u64|bigint, bound:f64){return value>bound;}
		function effects(){
			let trace='';
			function left():int|bigint{trace+='L';return 18446744073709551616n;}
			function right():u64|bigint{trace+='R';return u64('18446744073709551615');}
			console.log(left()>right(),trace);
		}
		const limit=u64('18446744073709551615'),fraction=f32(1.5);
		console.log(1n>u64(1),18446744073709551616n>limit,limit==18446744073709551615n,18446744073709551616n!=limit);
		console.log(ordered(u64('9007199254740993'),9007199254740992),ordered(9007199254740993n,9007199254740992));
		typed(limit,fraction);dynamic(18446744073709551616n,1n,2,limit,fraction);union(1,fraction);union(1n,fraction);effects();
	`;
const nativeComparisonLogs = ['false true true true','true true','true true true true','true true true','true true false true','true true','true true','true true','true true','true LR'];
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
	for(const method of ['toString','valueOf']) assert.throws(()=>compile(`function report(value:int|bigint){value.${method}();}report(42);report(42n);`),/built-in operation for some types of this value \(bigint \| i32\)\. Narrow the value first/);
	assert.deepEqual(logs(run(runtime,[compile(`function report(value:1n|2n){console.log(value.toString(),value.valueOf());}report(1n);report(2n);function narrowed(value:int|bigint){if(typeof value==='bigint')console.log(value.toString(),value.valueOf());else console.log(String(value));}narrowed(42);narrowed(42n);`).input])),['1 1','2 2','42','42 42']);
});
test('comparisons inside a catch clause keep their source diagnostics', () => {
	const compare = (condition, clause = 'catch (error)') => () => compileSource(
		`function f(kind: 'a' | 'b'): void { try { console.log(kind); } ${clause} { if (${condition}) console.log('x'); } }\nf('a');`);
	assert.throws(compare('error.message === 3'), /:1:\d+: This comparison appears to be unintentional/);
	assert.throws(compare("kind === 'c'"), /:1:\d+: This comparison appears to be unintentional/);
	assert.throws(compare("kind === 'c'", 'catch'), /:1:\d+: This comparison appears to be unintentional/);
	assert.throws(compare('1n === error.message.length'), /:1:\d+: This comparison appears to be unintentional/);
	assert.doesNotThrow(compare('1n == error.message.length'));
});

test('BigInt literals and operations are versioned and bounded during compilation', () => {
	assert.throws(() => compile(`console.log(0x1${'0'.repeat(1024)}n);`), /4096-bit resource limit/);
	assert.throws(() => compile('console.log(+1n);'), /Unary \+ is not defined for BigInt|cannot be applied to type/);
	const app = compile('console.log(1n);');
	const old = Buffer.from(app.binary); old.write('UVMW', 0); old.writeUInt16LE(32, 4); old.writeUInt16LE(32, 6);
	const path = join(directory, 'forged-old.uvm'); writeFileSync(path, old);
	const result = spawnSync(runtime, [path], { cwd: root, windowsHide: true, input: 'quit\n', encoding: 'latin1', timeout: 10000 });
	assert.notEqual(result.status, 0);
	assert.match(result.stderr + result.stdout, new RegExp(`invalid package magic: expected UVM${CURRENT_PACKAGE_VERSION}, rebuild from source`));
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
