// SilicTS source-library native conformance. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput, replyLines } from '../tools/protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

function execute(executable, args = []) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, encoding: 'latin1',
		timeout: 20000, maxBuffer: 8 * 1024 * 1024, input: 'reset\ndispose\nreset\nquit\n' });
	assert.equal(result.error, undefined, result.error?.message);
	assert.equal(result.status, 0, result.stderr);
	return decodeOutput(result.stdout);
}

async function executeAsync(executable, args = []) {
	const child = spawn(executable, args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
	const snapshots = []; let buffer = '', stderr = '', runs = 0;
	await new Promise((resolve, reject) => {
		const timeout = setTimeout(() => { child.kill(); reject(new Error(`Async AOT test timed out: ${stderr}`)); }, 20000);
		child.once('error', error => { clearTimeout(timeout); reject(error); });
		child.stderr.on('data', data => { stderr += data; });
		replyLines(child.stdout).on('data', data => {
			buffer += data; let end;
			while ((end = buffer.indexOf('\n')) >= 0) {
				const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1); if (!line) continue;
				try {
					const snapshot = JSON.parse(line); snapshots.push(snapshot); assert.equal(snapshot.faulted, false, line);
					if (snapshot.logs.includes('done')) {
						runs++; if (runs === 1) child.stdin.write('reset\n');
						else if (runs === 2) child.stdin.write('dispose\nreset\n');
						else child.stdin.end('quit\n');
					}
				} catch (error) { clearTimeout(timeout); child.kill(); reject(error); }
			}
		});
		child.once('close', code => {
			clearTimeout(timeout);
			try { assert.equal(code, 0, stderr); assert.equal(runs, 3); resolve(); } catch (error) { reject(error); }
		});
	});
	return snapshots;
}

const source = `
function objects(): void {
	const original = { value: 2, label: 'sensor' };
	const alias = original;
	alias.value = 7;
	console.log('identity', original === alias, original.value, original.label.length);
	const queue = [1, 2, 3];
	queue.push(4, 5);
	const popped = queue.pop();
	queue[1] = 8;
	const copied = queue.slice(1, 3);
	console.log('arrays', queue.length, popped, queue.join('-'), copied.join(','));
}
function values(): void {
	const missing: number | undefined = undefined;
	const options: { value?: number } = {};
	console.log('optional', typeof missing, missing === undefined, options.value ?? 9);
	console.log('bitwise', -1 >>> 0, 1 << 33, 0xff & 0x3f, ~0, 0xffff ^ 0xff);
	console.log('math', Math.imul(0xffffffff, 5), Math.clz32(16), Math.floor(2.9), Math.max(2, 9, 4));
}
function strings(): void {
	const message = '  SilicTS:42  ';
	console.log('strings', message.trim().toLowerCase(), message.indexOf(':'), message.includes('TS'));
	console.log('parse', parseInt('ff', 16), parseFloat('12.5px'), 'abc'.charCodeAt(1));
	const parts = '1,2,3'.split(',');
	console.log('split', parts.length, parts[1]);
	console.log('json', JSON.stringify({ name: 'device', values: [1, 2, 3], ready: true }));
}
function add(this: { base: number }, first = 3, ...rest: number[]): number {
	let result = this.base + first;
	for (let i = 0; i < rest.length; i++) result += rest[i];
	return result;
}
function receiverAndRest(): void {
	const context = { base: 10 };
	console.log('receiver', add.call(context, 4, 1, 2), add.apply(context, [5, 6, 7]));
	const object = { base: 20, add };
	console.log('method', object.add(1, 2), object.add());
	const key = 'add';
	console.log('computed receiver', object[key](2, 3));
}
function completion(): void {
	const object = { fail: () => { throw new Error('library failure'); } };
	try { object.fail(); }
	catch (error) { if (error instanceof Error) console.log('caught', error.message); }
	finally { console.log('finally'); }
}
objects(); values(); strings(); receiverAndRest(); completion();
`;

async function compareSource(source, prefix, asynchronous = false, packageHeader = 'UVMQ') {
	assert.ok(clang, missing);
	const oracleSource = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
	const oracle = spawnSync(process.execPath, ['--input-type=module', '-e', oracleSource], { windowsHide: true, encoding: 'utf8' });
	assert.equal(oracle.status, 0, oracle.stderr);
	const expected = oracle.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
	await mkdir(join(root, 'out'), { recursive: true });
	const directory = await mkdtemp(join(root, 'out', `${prefix}-aot-`));
	const input = join(directory, 'library.uvm');
	const binary = compileSource(source, { fileName: join(directory, 'main.ts') });
	assert.equal(binary.toString('ascii', 0, 4), packageHeader);
	await writeFile(input, binary);
	for (const opt of ['0', '2']) {
		const ir = join(directory, `library-${opt}.ll`);
		const app = await buildAot({ input, output: join(directory, `library-${opt}${process.platform === 'win32' ? '.exe' : '.native'}`), clang, opt, emitIr: ir }, { build: opt === '0', quiet: true });
		const interpreted = asynchronous ? await executeAsync(app.runtime, [input]) : execute(app.runtime, [input]);
		const native = asynchronous ? await executeAsync(app.output) : execute(app.output);
		assert.deepEqual(native, interpreted);
		assert.equal(native[0].faulted, false, JSON.stringify(native[0].failure));
		if (asynchronous) assert.deepEqual(native.flatMap(snapshot => snapshot.logs), [...expected, ...expected, ...expected]);
		else { assert.deepEqual(native[0].logs, expected); assert.deepEqual(native.at(-1).logs, expected); }
		const code = await readFile(ir, 'utf8');
		assert.match(code, /call i32 @uvm_aot_value_op/);
		assert.match(code, asynchronous ? /call i32 @uvm_aot_promise_op/ : /call i32 @uvm_aot_invoke_method/);
		assert.doesNotMatch(code, /@uvm_aot_interpret|@uvm_aot_dispatch/);
	}
}

const options = { skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 300000 };
test('LLVM source libraries preserve values, receivers, rest arguments and exception edges at O0/O2', options,
	() => compareSource(source, 'library', false, 'UVMY')); // Scalar records require v34.

test('LLVM classes preserve inheritance, accessors, decorators and initializers at O0/O2', options,
	() => compareSource(`
function twice(method: (this: Child, n: number) => number, context: ClassMethodDecoratorContext<Child>) {
	context.addInitializer(function(this: Child) { console.log('method initializer', this.extra); });
	return function(this: Child, n: number) { return method.call(this, n) * 2; };
}
function adjust(_value: undefined, context: ClassFieldDecoratorContext<Child, number>) {
	context.addInitializer(function(this: Child) { console.log('field initializer', this.extra); });
	return function(this: Child, value: number) { return value + 3; };
}
class Base {
	raw = 2;
	constructor(n: number) { this.raw = n; }
	get value() { return this.raw; }
	set value(n: number) { this.raw = n * 2; }
	fail() { try { throw new Error('class failure'); } finally { console.log('class cleanup'); } }
}
class Child extends Base {
	@adjust extra = 4;
	constructor(n: number) { super(n + 1); }
	@twice read(n: number) { return super.value + this.extra + n; }
}
const c = new Child(5);
c.value = 3;
console.log('class', c.read(2), c.raw, c.extra, c instanceof Base, c instanceof Child);
const read = c.read;
console.log('extracted', read.call(c, 1), Object.keys(c).join(','));
try { c.fail(); } catch (error) { if (error instanceof Error) console.log(error.message); }
`, 'class-library'));

test('LLVM private fields and auto-accessor decorators preserve hidden storage at O0/O2', options,
	() => compareSource(`
function scaled(value: ClassAccessorDecoratorTarget<Counter, number>, context: ClassAccessorDecoratorContext<Counter, number>) {
	console.log(context.kind, String(context.name));
	return {
		init(initial: number) { return initial + 1; },
		get(this: Counter) { return value.get.call(this) * 2; },
		set(this: Counter, next: number) { value.set.call(this, next + 1); }
	};
}
class Counter {
	#secret = 4;
	@scaled accessor value = 2;
	#read() { return this.#secret; }
	read() { return this.#read(); }
	has(object: object) { return #secret in object; }
}
const counter = new Counter();
console.log(counter.value, counter.read(), counter.has(counter), counter.has({}));
counter.value = 8;
console.log(counter.value, Object.keys(counter).join(','));
`, 'private-library'));

test('LLVM Promise reactions preserve microtasks, combinator order and rejection cleanup at O0/O2', options,
	() => compareSource(`
const trace: string[] = [];
function note(message: string) { trace.push(message); }
const chain = Promise.resolve(2).then(value => { note('value' + value); return value + 1; })
	.finally(() => note('finally')).then(value => note('result' + value));
const clock = Promise.resolve().then(() => note('tick1')).then(() => note('tick2'));
await Promise.all([chain, clock]);
console.log(trace.join(','));
const results = await Promise.all([Promise.resolve(3), 4, Promise.resolve(5)]);
console.log('all', results.join(','));
console.log('settled', JSON.stringify(await Promise.allSettled([Promise.resolve(6), Promise.reject('no')])));
console.log('race', await Promise.race([Promise.resolve(7), Promise.resolve(8)]));
console.log('any', await Promise.any([Promise.reject('bad'), Promise.resolve(9)]));
try { await Promise.resolve(1).finally(() => Promise.reject('cleanup failure')); }
catch (error) { console.log('finally reject', error); }
try { await Promise.reject('initial').finally(() => Promise.resolve(10)); }
catch (error) { console.log('finally preserve', error); }
const ignored = await Promise.resolve(11).then(undefined).catch(() => 0);
console.log('pass through', ignored);
console.log('done');
`, 'promise-library', true));

test('LLVM fixed argument methods preserve receivers and argument evaluation at O0/O2', options,
	() => compareSource(`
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
`, 'direct-method-library'));
