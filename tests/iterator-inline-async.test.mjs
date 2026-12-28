// SilicTS private async iterator lowering. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { MACHINE_OP } from '../compiler/numeric-bytecode.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';
import { cases as labelledLoops } from './labelled-async-loops-fixtures.mjs';

const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
	process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');

async function check(t, source, functionName = 'consume', options = {}) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'inline.ts', ...options });
	const { id } = sourceMap.functions.find(fn => fn.name === functionName);
	const base = instructionOffset(binary, id);
	const ops = Array.from({ length: binary.readUInt32LE(base - 4) }, (_, pc) => binary[base + pc * 8]);

	const primitives = ops.flatMap((op, pc) => op === OP.PRIMITIVE ? [binary[base + pc * 8 + 5]] : []);
	Object.defineProperty(ops, 'primitives', { value: primitives });
	const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
	const oracle = spawnSync(process.execPath, ['--input-type=module', '-e', js.outputText],
		{ encoding: 'utf8', windowsHide: true, timeout: 5000 });
	assert.ifError(oracle.error);
	assert.equal(oracle.status, 0, oracle.stderr);
	const expected = oracle.stdout.trimEnd().split(/\r?\n/);
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'inline-async-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, 'app.uvm');
	await writeFile(file, binary);
	const result = spawnSync(runtime, [file], { input: 'reset\nquit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const frames = decodeOutput(result.stdout);
	for (const frame of frames) assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
	assert.deepEqual(frames.flatMap(frame => frame.logs), [...expected, ...expected]);
	return ops;
}

test('small awaited scalar calls evaluate const locals once and retain the await boundary', { timeout: 360000 }, async t => {
	const source = `
async function square(n: int): Promise<int> {
	const bias = n + 2;
	const product: int = bias * bias;
	return product - n;
}
async function constant(): Promise<int> { return 7; }
async function consume() {
	let input = 2;
	const bias = 12;
	Promise.resolve(1).then(value => console.log('peer', value));
	const first = await square(++input);
	let sum = 0;
	for (let i = 0; i < 4; i++) sum += await square(i);
	console.log(first, input, sum, bias, await constant());
}
await consume();
`;
	const ops = await check(t, source);
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 3);
	assert.ok(!ops.includes(OP.ASYNC_CALL));
	await compareTyped(t, source, ['peer 1', '22 3 48 12 7'], ir => {
		// Only startup still calls consume. Both loop and straight-line
		// scalar results use the caller's continuations.
		assert.equal([...ir.matchAll(/call i32 @uvm_aot_async_call\(/g)].length, 1);
		assert.match(ir, /%ready_\d+ = call i32 @uvm_aot_await\(/);
	});
});

test('awaited scalar inlining keeps effects, mutable bindings and possible traps inside the callee', async t => {
	const ops = await check(t, `
async function effect(n: int): Promise<int> { const k = n + 1; console.log('called', k); return k; }
async function division(n: int): Promise<int> { const k = n / 2; return k; }
async function mutable(n: int): Promise<int> { let k = n + 1; return k; }
async function large(n: int): Promise<int> { const k = n + 1; return k * k + k * n; }
async function consume() {
	console.log(await effect(2), await division(8), await mutable(5), await large(2));
}
await consume();
`, 'consume', { expandCalls: false });
	// The later register proof can still select synchronous native calls
	// for the last three bodies. A division by zero is a trap in both forms.
	// No body is duplicated into the caller.
	assert.deepEqual(ops.filter(op => op === OP.CALL || op === OP.ASYNC_CALL),
		[OP.ASYNC_CALL, OP.CALL, OP.CALL, OP.CALL]);
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 4);
});

test('direct private async helpers share module cells through argument effects, suspension and rejection', { timeout: 360000 }, async t => {
	const source = `
let shared = 1;
async function step(delta: int): Promise<int> {
	const before = shared;
	await 0;
	shared += delta;
	if (delta < 0) throw new Error('negative');
	return before * 100 + shared;
}
async function consume() {
	const pending = step(++shared);
	shared = 8;
	console.log(await pending, shared);
	try { await step(-1); }
	catch { console.log('caught', shared); }
}
await consume();
`;
	const ops = await check(t, source);
	await compareTyped(t, source, ['210 10', 'caught 9'], ir => assert.match(ir, /call i32 @uvm_aot_async_call\(/));
	assert.equal(ops.filter(op => op === OP.ASYNC_CALL).length, 2);
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 2);
	assert.ok(!ops.includes(OP.CLOSURE) && !ops.includes(OP.INVOKE));
});

test('an escaping async helper keeps its closure identity and captured calling convention', async t => {
	const ops = await check(t, `
let shared = 1;
async function step(delta: int): Promise<int> {
	await 0;
	shared += delta;
	return shared;
}
async function consume() {
	const alias = step;
	console.log(alias === step, await step(1), await alias(2), shared);
}
await consume();
`);
	// The other use needs the object. The call by name still passes the variable.
	// The call of the alias has a direct call for this function beside the general one.
	assert.deepEqual(ops.filter(op => op === OP.ASYNC_CALL || op === OP.INVOKE), [OP.ASYNC_CALL, OP.ASYNC_CALL, OP.INVOKE]);
	assert.ok(ops.includes(OP.CLOSURE));
});

test('hoisted recursive helpers carry the same cell and retain the module TDZ check', async t => {
	const ops = await check(t, `
let x = 3;
const pending = total(4);
x = 9;
console.log(await pending, x);
async function total(n: int): Promise<int> {
	if (n === 0) return x;
	x++;
	await 0;
	return await total(n - 1);
}
`, 'total');
	assert.ok(ops.includes(OP.ASYNC_CALL));
	assert.ok(!ops.includes(OP.CLOSURE) && !ops.includes(OP.INVOKE));
	assert.throws(() => compileSourceArtifact(`
const pending = read();
let x = 3;
console.log(await pending);
async function read(): Promise<int> { return x; }
`, { fileName: 'inline.ts' }), /reads x before initialization/);
});

test('an async helper that a module also exports or names elsewhere is still called directly', () => {
	const helper = 'let x = 3; async function read(): Promise<int> { return x; }';
	for (const [source, files] of [
		[helper + ' console.log(await read()); export { read };'],
		[helper + ' console.log(await read()); function unused() { return read; }'],
		["import { alias } from './re'; console.log(await alias());", {
			'source.ts': helper + ' export { read };',
			're.ts': "export { read as alias } from './source';",
		}],
	]) {
		const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'inline.ts', files });
		const base = instructionOffset(binary, sourceMap.functions.find(fn => fn.name === 'startup').id);
		const ops = Array.from({ length: binary.readUInt32LE(base - 4) }, (_, pc) => binary[base + pc * 8]);
		assert.equal(ops.filter(op => op === OP.CALL || op === OP.ASYNC_CALL).length, 1);
		assert.ok(!ops.includes(OP.CLOSURE) && !ops.includes(OP.INVOKE));
	}
});

test('completion values with a checked unwrap keep the original panic site', () => {
	const { binary, sourceMap } = compileSourceArtifact(`
async function consume() {
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<i32, undefined>> {
				return { done: true, value: undefined! };
			} };
		}
	};
	for await (const value of stream) console.log(value);
}
await consume();
`, { fileName: 'checked.ts' });
	assert.ok(sourceMap.functions.some(({ id }) => {
		const start = instructionOffset(binary, id);
		for (let i = 0; i < binary.readUInt32LE(start - 4); i++)
			if (binary[start + i * 8] === OP.UNWRAP) return true;
		return false;
	}));
});

test('typed native await preserves ready job order, nested entry and rejection cleanup',
	{ timeout: 360000 }, t => compareTyped(t, `
async function child() {
	await 0;
	console.log('child');
}
async function consume() {
	let index = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<i32, undefined>> {
				if (index === 16) return { done: true, value: undefined };
				return { done: false, value: index++ };
			} };
		}
	};
	let sum = 0;
	for await (const n of stream) {
		sum += n;
		if (n === 2) {
			child();
			Promise.resolve(7).then(value => console.log('reaction', value));
			console.log('parent');
		}
		if (n === 3) console.log('next', n);
	}
	console.log('sum', sum);
	try {
		const n = await Promise.resolve(12);
		console.log('fulfilled', n);
		await Promise.reject(new Error('expected'));
	} catch (e) {
		console.log(e.message);
	} finally {
		console.log('cleanup');
	}
}
const pending = consume();
console.log('start');
await pending;
`, ['start', 'parent', 'child', 'reaction 7', 'next 3', 'sum 120', 'fulfilled 12', 'expected', 'cleanup'],
	ir => assert.match(ir, /call i32 @uvm_aot_await\(/)));

test('directly awaited scalar resolutions keep one job each and only evaluate the argument once', async t => {
	const ops = await check(t, `
async function consume() {
	let i = 0;
	const earlier = Promise.resolve(7);
	earlier.then(n => { console.log('before', n, i); i += n; });
	const first = await Promise.resolve(++i);
	console.log('after', first, i);
	earlier.then(() => console.log('second'));
	await Promise.resolve();
	console.log('flag', await Promise.resolve(i === 8));
	const count: u8 = 255;
	console.log('byte', await Promise.resolve(count));
	console.log('escaped', await Promise.resolve(earlier), await Promise.resolve('string'));
	{
		const Promise = { resolve: (n: i32) => n + 1 };
		console.log('local', await Promise.resolve(9));
	}
}
const job = consume();
console.log('caller');
await job;
`);
	// The call of the shadowed resolve waits in its direct and in its general call.
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 8);
	// The escaping value, a Promise operand and a quota-bearing string stay on
	// the normal path. The shadowed resolve call must still run its own body.
	assert.equal(ops.filter(op => op === OP.PROMISE_RESOLVE).length, 3);
});

test('a private scalar resolution still needs a free Promise slot', async t => {
	const { binary } = compileSourceArtifact(`
const keep: Promise<i32>[] = [];
for (let i = 0; i < 255; ++i) keep.push(Promise.resolve(i));
console.log('full', keep.length);
await Promise.resolve(7);
console.log('unexpected', keep.length);
`, { fileName: 'capacity.ts' });
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'scalar-capacity-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, 'app.uvm');
	await writeFile(file, binary);
	const result = spawnSync(runtime, [file], { input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
	assert.ifError(result.error);
	const [failure] = decodeOutput(result.stdout);
	assert.deepEqual(failure.logs, ['full 255']);
	assert.equal(failure.failure.message, 'live promise limit exceeded (256)');
});

test('numeric async iterator has a scalar loop with one await and no captured counter', async t => {
	const ops = await check(t, `
async function consume() {
	let index = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<i32, undefined>> {
				if (index === 16) return { done: true, value: undefined };
				return { done: false, value: index++ };
			} };
		}
	};
	let total = 0;
	for await (const value of stream) total += value;
	console.log(total, index);
}
const task = consume();
console.log('start');
await task;
console.log('end');
`);
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 1);
	assert.ok(ops.includes(OP.POLL));
	for (const op of [OP.CELL, OP.CELL_GET, OP.CELL_SET, OP.CLOSURE, OP.PROMISE_NEW, OP.PROMISE_RESOLVE,
		OP.INVOKE_METHOD, OP.STRUCT_NEW, OP.FIELD_GET, OP.VALUE_OP]) assert.ok(!ops.includes(op), 'unexpected opcode ' + op);
});

test('private sibling loops initialize the iterator factory afresh without allocating closures', async t => {
	const source = `
async function consume() {
	const stream = {
		[Symbol.asyncIterator]() {
			let i = 0;
			return { async next(): Promise<IteratorResult<i32, undefined>> {
				if (i === 2) return { done:true, value:undefined };
				return { done:false, value:i++ };
			} };
		}
	};
	for await (const n of stream) console.log('first', n);
	for await (const n of stream) console.log('second', n);
}
await consume();
`;
	const ops = await check(t, source);
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 2);
	assert.ok(!ops.includes(OP.CLOSURE));
	assert.ok(!ops.includes(OP.INVOKE_METHOD));
	// A non-loop use still observes the source object.
	const escaped = await check(t, source.replace("for await (const n of stream) console.log('second', n);",
		"const alias = stream; console.log(alias === stream); for await (const n of alias) console.log('second', n);"));
	assert.ok(escaped.includes(OP.INVOKE_METHOD));
});

test('guarded private steps resume exactly once across delayed, ready and peer jobs', async t => {
	const ops = await check(t, `
async function consume(offset: i32, delayed: boolean) {
	let index = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<i32, undefined>> {
				if (index === 4) return { done:true, value:undefined };
				if (index === 0 && delayed) await Promise.resolve(5);
				return { done:false, value:offset + index++ };
			} };
		}
	};
	for await (const n of stream) {
		console.log('step', n, index);
		if (n === offset + 1) Promise.resolve(0).then(() => console.log('peer', index));
	}
}
const first = consume(10, true);
const second = consume(20, false);
console.log('start');
await first;
await second;
console.log('finish');
`);
	// One site for the original next() and one for its proven scalar arm.
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 2);
	assert.ok(ops.includes(OP.INVOKE_METHOD));
	assert.ok(ops.includes(OP.CELL));
});

test('guarded suspension preserves rejection and never repeats a stateful condition', async t => {
	const source = `
async function consume() {
	let index = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<i32, undefined>> {
				if (index === 4) return { done:true, value:undefined };
				if (index === 1) await Promise.reject(new Error('stopped'));
				return { done:false, value:index++ };
			} };
		}
	};
	try {
		for await (const n of stream) console.log('step', n, index);
	} catch (err) {
		console.log('error', err.message, index);
	}
}
await consume();
`;
	const ops = await check(t, source);
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 2);
	for (const variant of [
		source.replace('index === 1', 'index++ === 2'),
		source.replace('index === 4', 'index++ === 4'),
	]) {
		const original = await check(t, variant);
		assert.equal(original.filter(op => op === OP.AWAIT).length, 1);
	}
});

test('private next runs numeric locals at their original guard and preserves short-circuit effects', async t => {
	const ops = await check(t, `
async function consume() {
	let guards = 0, effects = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			let index = 0;
			return { async next(): Promise<IteratorResult<f32, i32>> {
				const n = index++;
				if ((n === 0 || ++guards > 0) && n < 2) {
					const base: i32 = ++effects;
					return { done: false, value: base ** 2 / 2.0 };
				}
				const remainder = ++effects % 3;
				if (n === 2) return { value: remainder * 1.5 };
				return { done: true, value: ++effects };
			} };
		}
	};
	for await (const value of stream) console.log('body', value, guards, effects);
	console.log('end', guards, effects);
}
const pending = consume();
console.log('caller');
await pending;
`);
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 1);
	assert.ok(ops.primitives.includes(MACHINE_OP.DIV) && ops.primitives.includes(MACHINE_OP.MOD));
	for (const op of [OP.CLOSURE, OP.INVOKE_METHOD, OP.CELL, OP.STRUCT_NEW]) assert.ok(!ops.includes(op));
});

test('private next keeps eight boolean steps scalar even with a numeric completion effect', async t => {
	const ops = await check(t, `
async function consume() {
	let index = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<boolean, i32>> {
				const n = index++;
				if (n < 1) return { value: !n };
				if (n < 2) return { value: true };
				if (n < 3) return { value: false };
				if (n < 4) return { value: n % 2 === 1 };
				if (n < 5) return { value: !(n - 4) };
				if (n < 6) return { value: n !== 6 };
				if (n < 7) return { value: n < 6 };
				return { done: true, value: index++ };
			} };
		}
	};
	for await (const value of stream) console.log(value, index);
	console.log('end', index);
}
await consume();
`);
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 1);
	for (const op of [OP.CELL, OP.CLOSURE, OP.INVOKE_METHOD, OP.STRUCT_NEW]) assert.ok(!ops.includes(op));
});

test('private next resolves shorthand to the right local and runs completion effects once', async t => {
	const ops = await check(t, `
async function consume() {
	const value = 90;
	let index = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<i32, i32>> {
				if (index < 2) {
					const value = index++;
					return { done: false, value };
				}
				const value = ++index;
				return { done: true, value };
			} };
		}
	};
	for await (const value of stream) console.log('item', value, index);
	console.log('end', value, index);
}
await consume();
`);
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 1);
	assert.ok(!ops.includes(OP.INVOKE_METHOD));
});

test('private next leaves observable initializers and unproven yields on the method path', async t => {
	const cases = [
		['i32', 'const n = source.value;', 'n'],
		['i32', 'const n = read();', 'n'],
		['i32', 'const n = await 7;', 'n'],
		['i32', 'let n = 3;', 'n++'],
		['i32 | boolean', 'if (count++ > 0) return { value: false };', '1'],
		['i32', 'if (count === 0 && read() > 0) return { value: 1 };', '2'],
		['i32', Array.from({ length: 8 }, (_, i) => 'if (count === ' + i + ') return { value: 1 };').join(' '), '2'],
	];
	for (const [kind, prefix, value] of cases) {
		const ops = await check(t, `
function read() { console.log('call'); return 5; }
async function consume() {
	let count = 0;
	const source = { get value() { console.log('get'); return 6; } };
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<${kind}, undefined>> {
				${prefix}
				return { value: ${value} };
			} };
		}
	};
	for await (const n of stream) { console.log(n); break; }
}
const pending = consume();
console.log('caller');
await pending;
`);
		assert.ok(ops.includes(OP.INVOKE_METHOD), prefix);
	}
});

test('typed generator arithmetic resumes natively with return, throw and finally semantics',
	{ timeout: 360000 }, t => compareTyped(t, `
function* totals(initial:f64): Generator<f64, f64, undefined> {
	let total = initial;
	try {
		for (let i = 0; i < 4; i++) {
			total += i + 0.25;
			yield total;
		}
	} finally {
		console.log('cleanup', total);
	}
	return total;
}
const cursor = totals(1);
console.log(cursor.next().value);
console.log(cursor.next().value);
console.log(cursor.return(55).value);
const alternate = totals(2);
console.log(alternate.next().value);
try { alternate.throw(new Error('stop')); } catch(e) { console.log(e.message); }
`, ['1.25', '2.5', 'cleanup 2.5', '55', '2.25', 'cleanup 2.25', 'stop'], ir => {
	const generator = ir.split(/\ndefine /).find(body => body.includes('call i32 @uvm_aot_generator_yield('));
	assert.ok(generator);
	assert.match(generator, /call i32 @uvm_aot_generator_start\(/);
	assert.match(generator, /%primitive_\d+ = fadd double /);
	assert.match(generator, /%scalar_\d+ = fcmp oeq double /);
	assert.match(generator, /%restore_\d+_/);
}));

test('sparse continuations restore distinct native inputs after fulfillment and rejection',
	{ timeout: 360000 }, t => compareTyped(t, `
async function later(fail: boolean): Promise<void> {
	await 0;
	if (fail) throw new Error('later');
}
async function split(seed: int, fail: boolean): Promise<int> {
	seed = await Promise.resolve(seed);
	const x = seed + 2, y = seed + 5, z = seed + 9;
	const p = seed + 10, q = seed + 12, r = seed + 15;
	try {
		await later(fail);
		return x * 3 + y + z * 2;
	} catch (e) {
		return p * 5 + q + r * 7;
	}
}
console.log('normal', await split(3, false));
console.log('rejected', await split(7, true));
`, ['normal 47', 'rejected 258'], ir => {
	const rows = [...ir.matchAll(/@uvm_resume_\d+_\d+ = private unnamed_addr constant \[3 x i8\] \[([^\]]+)\]/g)];
	assert.equal(rows.length, 2);
	// The normal and catch blocks use different registers in the same scratch slots.
	assert.equal(new Set(rows.flatMap(row => row[1].split(', '))).size, 6);
	assert.match(ir, /call ptr @uvm_aot_enter_slots\(ptr %ctx, i32 \d+, ptr %slots_\d+, i32 %size_\d+/);
}));

function assertDirectAwaitSpill(ir, pc, input, probe) {
	const spill = ir.indexOf('spill_' + pc + ':', probe);
	const retry = ir.indexOf('%await_slow_' + pc + ' = call i32 @uvm_aot_await(', spill);
	assert.ok(spill > probe && retry > spill);
	const stores = ir.slice(spill, retry);
	assert.equal(stores.match(/= load ptr, ptr %spill_\d+_slots_ptr/g)?.length, 1);
	assert.ok(stores.includes('ptr %spill_' + pc + '_' + input + '_payload, align '));
	assert.ok(stores.includes('store i1 false, ptr %dirty_' + input + '\n'));
	assert.doesNotMatch(stores, /\bcall\b/);
}

test('live scalar awaits forward native operands after a queued peer and preserve every job',
	{ timeout: 360000 }, t => compareTyped(t, `
async function consume() {
	let total = 0;
	for (let i = 0; i < 256; i++) total += await i;
	console.log(total);
}
async function peer() {
	await 1;
	console.log('peer');
}
const work = consume();
const other = peer();
console.log('start');
await work;
await other;
console.log('end');
`, ['start', 'peer', '32640', 'end'], ir => {
	const probe = /%ready_(\d+) = call i32 @uvm_aot_await\(ptr %ctx, i32 (\d+), i32 (\d+), i32 4\)/.exec(ir);
	assert.ok(probe, 'expected a native scalar transfer across a real await');
	const [, pc, result, input] = probe;
	assertDirectAwaitSpill(ir, pc, input, probe.index);
	assert.ok(ir.includes('store i1 true, ptr %dirty_' + result));
	assert.match(ir, new RegExp('%await_bits_' + pc + ' = load i32, ptr %r' + input + '\\b'));
	assert.match(ir, new RegExp('store i32 %await_bits_' + pc + ', ptr %r' + result + '\\b'));
}));

test('a scalar-only frame skips the empty release sweep across distinct ready sites',
	{ timeout: 360000 }, t => compareTyped(t, `
async function sum() {
	let total = 0;
	for (let i = 0; i < 128; i++) {
		total += await i;
		await (i + 1);
	}
	return total;
}
async function peer() {
	await 0;
	console.log('peer');
}
const work = sum();
const other = peer();
console.log('start');
console.log(await work);
await other;
`, ['start', 'peer', '8128'], ir => {
	const ready = [...ir.matchAll(/%ready_(\d+) = call i32 @uvm_aot_await\(ptr %ctx, i32 \d+, i32 \d+, i32 4\)/g)];
	assert.equal(ready.length, 2);
	for (const [, pc] of ready) assert.ok(ir.includes('spill_' + pc + ':'));
}));

test('a straight scalar await chain preserves a real first suspension and native continuations',
	{ timeout: 360000 }, t => compareTyped(t, `
async function chain() {
	const start = await 4;
	const middle = await (start + 2);
	const end = await (middle * 3);
	return end + 1;
}
const task = chain();
console.log('start');
console.log(await task);
`, ['start', '19'], ir => {
	const probes = [...ir.matchAll(/%ready_(\d+) = call i32 @uvm_aot_await\(ptr %ctx, i32 \d+, i32 \d+, i32 4\)/g)];
	assert.equal(probes.length, 2);
	for (const [, pc] of probes) assert.ok(ir.includes('spill_' + pc + ':'));
}));

test('a dead string parameter ends once before the loop and blocks cross-site scalar admission',
	{ timeout: 360000 }, t => compareTyped(t, `
async function sum(owner: string) {
	let total = 0;
	for (let i = 0; i < 8; i++) {
		total += await i;
		await (i + 1);
	}
	return total;
}
console.log(await sum("retained"));
`, ['28'], ir => {
	assert.doesNotMatch(ir, /%ready_\d+ = call i32 @uvm_aot_await\(ptr %ctx, i32 \d+, i32 \d+, i32 4\)/);
	const probes = [...ir.matchAll(/%ready_\d+ = call i32 @uvm_aot_await\(ptr %ctx, i32 \d+, i32 \d+, i32 (\d+)\)/g)];
	// Nothing is left to clean up, and each await follows only the other one.
	assert.equal(probes.length, 2);
	assert.ok(probes.every(([, mode]) => +mode >> 16 === 1), `${probes.map(p => p[1])}`);
	// The loop starts behind the only release of register 0.
	const releases = [...ir.matchAll(/call void @uvm_aot_release\(ptr %ctx, i32 0, i32 (\d+)\)/g)].filter(([, mask]) => mask & 1);
	assert.equal(releases.length, 1);
	assert.ok(releases[0].index < probes[0].index);
}));

test('alternating awaits preserve intervening effects and defer scalar spills until a scheduler decline',
	{ timeout: 360000 }, t => compareTyped(t, `
async function consume() {
	let total = 0;
	for (let i = 0; i < 24; i++) {
		total += await i;
		if (i === 1) console.log('step', total);
		await (i + 1);
	}
	console.log('sum', total);
}
async function peer() {
	await 0;
	console.log('peer 1');
	await 0;
	console.log('peer 2');
}
const work = consume();
const other = peer();
console.log('start');
await work;
await other;
console.log('end');
`, ['start', 'peer 1', 'peer 2', 'step 1', 'sum 276', 'end'], ir => {
	const probes = [...ir.matchAll(/%ready_(\d+) = call i32 @uvm_aot_await\(ptr %ctx, i32 (\d+), i32 (\d+), i32 (\d+)\)/g)];
	const retries = [...ir.matchAll(/%await_slow_(\d+) = call i32 @uvm_aot_await\(ptr %ctx, i32 (\d+), i32 (\d+), i32 6\)/g)];
	assert.deepEqual(probes.map(p => p[4]), ['5', '2']);
	for (const probe of probes) {
		const [, pc, dst, operand, mode] = probe;
		const spill = ir.indexOf('spill_' + pc + ':', probe.index);
		assert.ok(spill > probe.index);
		// A discard probe can pack a cleanup window into its operands.
		// The retry always carries the original destination and input registers.
		const retry = retries.find(r => r[1] === pc && r.index > spill);
		assert.ok(retry);
		const [, , target, input] = retry;
		if (mode === '2' && (Number(operand) & 0x80000000)) {
			assert.equal(Number(dst) & 255, Number(target));
		} else {
			assert.equal(dst, target);
			assert.equal(operand, input);
		}
		assertDirectAwaitSpill(ir, pc, input, probe.index);
	}
	assert.ok(ir.includes('%await_bits_' + probes[0][1] + ' = load'));
	assert.ok(!ir.includes('%await_bits_' + probes[1][1] + ' = load'));
}));

test('a conditional private iterator keeps its done flag and accumulator native on ready turns',
	{ timeout: 360000 }, t => compareTyped(t, `
async function consume() {
	let index = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<i32, undefined>> {
				return index < 512 ? { done: false, value: index++ } : { done: true, value: undefined };
			} };
		}
	};
	let total = 0;
	for await (const n of stream) total += n;
	console.log(total, index);
}
const task = consume();
console.log('started');
await task;
console.log('finished');
`, ['started', '130816 512', 'finished'], ir => {
	const probe = /%ready_(\d+) = call i32 @uvm_aot_await\(ptr %ctx, i32 \d+, i32 (\d+), i32 4\)/.exec(ir);
	assert.ok(probe, 'expected an effect-free ready checkpoint');
	assert.match(ir, /%primitive_\d+ = add i32 /);
	assert.doesNotMatch(ir, /%restore_\d+_roundtrip/);
	const [, pc, flag] = probe;
	assertDirectAwaitSpill(ir, pc, flag, probe.index);
}));

test('async-from-sync snapshots both cursor fields before an alias can exhaust it', async t => {
	const ops = await check(t, `
async function consume() {
	const cursor = [Promise.resolve(8)].values();
	async function advance() {
		await 0;
		console.log('alias', cursor.next().done);
	}
	const job = advance();
	for await (const n of cursor) console.log('value', n);
	await job;
	for await (const n of [1, undefined, 3]) console.log('array', n);
	for await (const n of new Uint8Array([4, 5])) console.log('byte', n);
}
await consume();
`);
	assert.ok(!ops.includes(OP.PROMISE_OP), 'private cursors need no forwarding reaction');
});

test('typed async-from-sync cursor preserves both jobs on close, rejection and exhaustion', async t => {
	const fixture = labelledLoops.find(c => c.name.startsWith('async-from-sync next'));
	await check(t, fixture.source, 'normal');
});

test('async iterator snapshots each value before reactions and shares live captures, including the final step', async t => {
	const ops = await check(t, `
async function consume() {
	let index = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<i32, i32>> {
				if (index >= 6) return { value: ++index, done: true };
				if (index === 0) return { value: index++, done: false };
				return { done: false, value: index++ * 2 };
			} };
		}
	};
	Promise.resolve(3).then(value => { console.log('job', index); index = value; });
	try {
		for await (const n of stream) {
			console.log('step', n, index);
			if (n === 0) continue;
			if (index === 6) Promise.resolve(1).then(value => { console.log('last', index); index += value; });
		}
	} finally {
		console.log('done', index);
	}
}
await consume();
`);
	assert.ok(ops.includes(OP.CELL));
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 1);
	assert.ok(!ops.includes(OP.INVOKE_METHOD));
});

test('a shadowed loop-local name does not redirect the private next binding', async t => {
	const ops = await check(t, `
async function consume() {
	let i = 0;
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<i32, undefined>> {
				if (i > 3) { return { done: true, value: undefined }; }
				return { done: false, value: ++i };
			} };
		}
	};
	{
		let i = 40;
		for await (const n of stream) {
			console.log(n, ++i);
			if (n === 2) break;
		}
	}
	console.log('index', i);
}
await consume();
`);
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 1);
	assert.ok(!ops.includes(OP.INVOKE_METHOD));
});

test('a later declaration keeps the original closure and its initialization order', async t => {
	const ops = await check(t, `
async function consume() {
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<i32, undefined>> {
				if (index === 2) return { done: true, value: undefined };
				return { done: false, value: index++ };
			} };
		}
	};
	let index = 0;
	for await (const value of stream) console.log(value, index);
}
await consume();
`);
	assert.ok(ops.includes(OP.INVOKE_METHOD));
	assert.ok(ops.includes(OP.CELL));
});

test('a call inside next that can throw still rejects asynchronously', async t => {
	const ops = await check(t, `
function fail(): i32 { throw new Error('rejected'); }
async function consume() {
	const stream = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<i32, undefined>> {
				return { done: false, value: fail() };
			} };
		}
	};
	try { for await (const n of stream) console.log(n); }
	catch (e) { if (e instanceof Error) console.log(e.message); else throw e; }
}
const task = consume();
console.log('before rejection');
await task;
`);
	assert.ok(ops.includes(OP.INVOKE_METHOD));
});

test('private expression arrows and final if/else keep one scalar checkpoint per step', async t => {
	const ops = await check(t, `
async function consume() {
	let i = 0;
	const first = {
		[Symbol.asyncIterator]() {
			return { next: async (): Promise<IteratorResult<i32, undefined>> =>
				i < 2 ? { done: false, value: i++ } : { done: true, value: undefined } };
		}
	};
	for await (const n of first) console.log('first', n);
	const second = {
		[Symbol.asyncIterator]() {
			return { async next(): Promise<IteratorResult<i32, undefined>> {
				if (i >= 5) { return { done: true, value: undefined }; }
				else { return { done: false, value: ++i }; }
			} };
		}
	};
	for await (const n of second) console.log('second', n);
	console.log('done', i);
}
await consume();
`);
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 2);
	assert.ok(!ops.includes(OP.CLOSURE));
	assert.ok(!ops.includes(OP.INVOKE_METHOD));
});

test('known async factories preserve per-factory cells and await return only on abrupt exit', async t => {
	const ops = await check(t, `
async function consume() {
	let closes = 0;
	for (let pass = 0; pass < 3; ++pass) {
		const stream = {
			[Symbol.asyncIterator]() {
				let index = 0;
				return {
					async next(): Promise<IteratorResult<i32, undefined>> {
						return index < 3 ? { done: false, value: index++ } : { done: true, value: undefined };
					},
					async return(): Promise<IteratorResult<i32, undefined>> {
						++closes;
						console.log('close', index);
						await 0;
						if (pass === 2) throw new Error('closing');
						console.log('closed');
						return { done: true, value: undefined };
					}
				};
			}
		};
		try {
			for await (const n of stream) {
				if (n === 0) continue;
				console.log('body', pass, n);
				if (pass === 1) break;
				if (pass === 2) throw new Error('original');
			}
		} catch (e) { if (e instanceof Error) console.log('caught', e.message); else throw e; }
		console.log('after', pass, closes);
	}
}
await consume();
`);
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 2);
	assert.ok(!ops.includes(OP.PROMISE_OP));
	assert.ok(ops.includes(OP.INVOKE_METHOD));
});

test('known async iterators preserve shared result identity, accessor order and late return getters', async t => {
	const ops = await check(t, `
async function consume() {
	let index = 0;
	const shared = {
		get done(): false { console.log('done', index); return false; },
		get value() { console.log('value', index); return index; }
	};
	const finalResult = {
		get done(): true { console.log('end', index); return true; },
		get value(): i32 { throw new Error('unreachable final value'); }
	};
	const stream = {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<i32, i32>> {
					++index;
					await 0;
					if (index === 3) return finalResult;
					return shared;
				},
				get return() {
					console.log('unreachable return');
					return async (): Promise<IteratorResult<i32, i32>> => ({ done: true, value: 0 });
				}
			};
		}
	};
	for await (const n of stream) console.log('body', n, shared.value);
	const stop = {
		[Symbol.asyncIterator]() {
			return {
				async next(): Promise<IteratorResult<i32, undefined>> { return { done: false, value: 7 }; },
				get return() {
					console.log('get return');
					return async (): Promise<IteratorResult<i32, undefined>> => {
						await 0;
						throw new Error('close failed');
					};
				}
			};
		}
	};
	try { for await (const n of stop) { console.log('stop', n); break; } }
	catch (e) { if (e instanceof Error) console.log('caught', e.message); else throw e; }
}
await consume();
`);
	assert.equal(ops.filter(op => op === OP.AWAIT).length, 4);
	assert.ok(!ops.includes(OP.PROMISE_OP));
});
