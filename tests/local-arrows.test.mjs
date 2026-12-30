// SilicTS UVM40 captured numeric arrows. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { CALL_DISCARD, OP } from '../compiler/opcodes.mjs';
import { MACHINE_OP } from '../compiler/numeric-bytecode.mjs';
import { REP } from '../compiler/types.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset } from './package-sections.mjs';

const runtime = process.env.UVM_RUNTIME ?? resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug',
	process.platform === 'win32' ? 'uvm-runtime.exe' : 'uvm-runtime');

// The code checks keep the calls of small functions. `check` runs the program with and without them.
function compile(source, packageVersion = 40) {
	const options = { fileName: 'arrows.ts', packageVersion };
	const { binary, sourceMap } = compileSourceArtifact(source, { ...options, expandCalls: false });
	function body(name) {
		const { id } = sourceMap.functions.find(fn => fn.name === name);
		const first = instructionOffset(binary, id);
		return Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => {
			const offset = first + pc * 8;
			return { op: binary[offset], c: binary.readUInt32LE(offset + 4) };
		});
	}
	return { binary: [binary, compileSourceArtifact(source, options).binary], body, functions: sourceMap.functions };
}

async function check(t, binaries, ...expected) {
	const [binary, ...others] = [binaries].flat();
	if (others.length) await check(t, others, ...expected);
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'local-arrows-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, 'app.uvm');
	await writeFile(file, binary);
	const result = spawnSync(runtime, [file], { input: 'reset\nquit\n', encoding: 'latin1', windowsHide: true, timeout: 10000 });
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
	const frames = decodeOutput(result.stdout);
	assert.equal(frames.length, 2);
	for (const frame of frames) {
		assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
		assert.deepEqual(frame.logs, expected);
	}
}

test('local arrows inline small captured reads and returned writes with live bindings and one argument evaluation', async t => {
	const source = `
		function scaled() {
			const scale = 2;
			const mult = (x: f64) => x * scale;
			let sum: f64 = 0;
			for (let i = 0; i < 4; i++) sum += mult(i);
			return sum;
		}
		function mutate() {
			let sum: f64 = 2;
			const scale = 3;
			const grow = (x: f64) => { sum += x * scale; return sum; };
			const first = grow(++sum);
			{ let sum: f64 = 50; const scale = 9; return first + grow(sum); }
		}
		function read() {
			let bias = 4;
			const f = (x: f64): f64 => x * x + bias;
			return f(++bias) + f(bias++);
		}
		function assign() {
			let sum: f64 = 1;
			const add = (x: f64) => (sum = sum + x);
			return add(2) + add(4);
		}
		console.log(scaled(), mutate(), read(), assign());`;
	const { binary, body } = compile(source);
	for (const name of ['scaled', 'mutate', 'read', 'assign']) {
		assert.ok(!body(name).some(i => [OP.CELL, OP.CLOSURE, OP.INVOKE, OP.CALL].includes(i.op)), name);
	}
	assert.ok(body('scaled').some(i => i.op === OP.PRIMITIVE && (i.c & 0xffff) === MACHINE_OP.MUL << 8));
	assert.ok(!body('scaled').some(i => i.op === OP.UNBOX));
	assert.throws(() => compile(source, 37), /Package version must be 40/);
	await check(t, binary, '12 174 61 10');
});

test('local arrows keep other closure observers and the checked argument boundary', async t => {
	const { binary, body } = compile(`
		function shared() {
			let total: f64 = 2;
			const multiply = (x: f64) => total *= x;
			const read = () => total;
			// Keep a callable observer alive even when direct zero-argument reads inline.
			const observe = read;
			return multiply(5) + observe();
		}
		console.log(shared());`);
	const code = body('shared');
	assert.equal(code.filter(i => i.op === OP.CLOSURE).length, 1);
	assert.equal(code.filter(i => i.op === OP.INVOKE).length, 1);
	assert.ok(code.some(i => i.op === OP.CELL_SET));
	await check(t, binary, '20');
	const guard = compile(`
		function guard(values: f64[]) {
			const bias = 2;
			const f = (x: f64) => x + bias;
			return f(values[0]);
		}
		console.log(guard([1]));`).body('guard');
	assert.ok(guard.some(i => i.op === OP.UNBOX && i.c === REP.NUMBER));
});

test('multi-argument numeric arrows use live captures and preserve argument evaluation order', async t => {
	const { binary, body } = compile(`
		function combine(bias:f64) {
			const f = (x:f64, y:f64) => x * y + bias;
			const first = f(bias, ++bias);
			bias += 1;
			return first + f(++bias, bias++);
		}
		function accumulate() {
			let total: f64 = 1;
			const add = (a:f64, b:f64):void => { total += a * b; };
			add(total++, ++total);
			return total;
		}
		function direct() {
			const sum = (a:f64, b:f64, c:f64) => a + b + c;
			return sum(1,2,3);
		}
		function reused() {
			const sum = (a:f64, b:f64, c:f64) => a + b + c;
			return sum(1,2,3) + sum(4,5,6) + sum(7,8,9);
		}
		function escaped() {
			let x = 3;
			const f = (a:f64,b:f64) => a * b + x;
			const obj = { f };
			return f(2,3) + obj.f(1,2);
		}
		console.log(combine(2), accumulate(), direct(), reused(), escaped());`);
	for (const name of ['combine', 'accumulate', 'direct', 'reused'])
		assert.ok(!body(name).some(i => [OP.CELL, OP.CLOSURE, OP.INVOKE].includes(i.op)), name);
	assert.ok(!body('direct').some(i => i.op === OP.CALL));
	assert.equal(body('direct').filter(i => i.op === OP.PRIMITIVE && (i.c & 0xffff) === MACHINE_OP.ADD << 8).length, 2);
	const calls = body('reused').filter(i => i.op === OP.CALL);
	assert.equal(calls.length, 3);
	assert.ok(calls.every(i => (i.c >>> 16) === 3));
	assert.ok(body('escaped').some(i => i.op === OP.CLOSURE));
	await check(t, binary, '40 6 6 45 14');
});

test('reused local arrows lift immutable scalars and forward live cells to one callable body', async t => {
	// A constant number needs no variable, so these values come from one that changes.
	const { binary, body } = compile(`
		let two: i32 = 1; two++;
		function late() { const f = (x: f64) => x + b; let b: f64 = 2; return f(5); }
		function costly() { const b = two; const f = (x: f64) => x * b + b + x; return f(5); }
		function broad() { const b = two; const f = (x: f64) => x * b; return f(5) + f(6) + f(7); }
		function alias() { let b: f64 = 2; const f = (x: f64) => b *= x; const box = { f }; return box.f(5) + f(2); }
		function convert() { let gain: u8 = 3; const f = (x: f64) => x + Number(gain); return f(2); }
		function mixed() {
			const scale = two + 1;
			let total: f64 = 0;
			const add = (x:f64) => { total += x * scale; return total; };
			return add(1) + add(2) + add(3);
		}
		function shadow() {
			let count: f64 = 1;
			const offset = two + 2, scale = two + 3;
			const f = (x:f64, y:f64) => scale * (x+y) + offset;
			{ const scale = 11, offset = 9; return f(count++,++count) + scale + offset; }
		}
		console.log(late(), costly(), broad(), alias(), convert(), mixed(), shadow());`);
	// A function in a record is still direct where the program calls it by its own name.
	// The call of a value also has a direct call for the function that it can be.
	for (const [name, ops] of [['late', [OP.CALL, OP.INVOKE]], ['alias', [OP.CALL, OP.INVOKE_METHOD, OP.CALL]]]) {
		assert.ok(body(name).some(i => i.op === OP.CLOSURE), name);
		assert.deepEqual(body(name).map(i => i.op).filter(op => [OP.CALL, OP.INVOKE, OP.INVOKE_METHOD].includes(op)), ops, name);
	}
	for (const [name, sites, arity] of [['mixed',3,3]]) {
		assert.ok(body(name).some(i => i.op === OP.CELL), name);
		assert.ok(!body(name).some(i => [OP.CLOSURE, OP.INVOKE].includes(i.op)), name);
		const calls = body(name).filter(i => i.op === OP.CALL);
		assert.equal(calls.length, sites);
		assert.ok(calls.every(i => (i.c >>> 16) === arity), name);
	}
	for (const [name, sites, arity] of [['convert',1,2], ['costly',1,2], ['broad',3,2], ['shadow',1,4]]) {
		assert.ok(!body(name).some(i => [OP.CELL, OP.CLOSURE, OP.INVOKE].includes(i.op)), name);
		const calls = body(name).filter(i => i.op === OP.CALL);
		assert.equal(calls.length, sites);
		assert.ok(calls.every(i => (i.c >>> 16) === arity), name);
	}
	await check(t, binary, '7 17 36 30 5 30 44');
});

test('direct cell prefixes preserve argument mutations, secondary observers and exceptional exits', async t => {
	const { binary, body } = compile(`
		function owner(scale: f64) {
			let total: f64 = 1;
			const read = () => total + scale;
			const observe = read;
			const add = (x: f64) => {
				total += x * scale;
				if (x < 0) throw new Error('negative');
				return total;
			};
			const a = add(++total);
			const b = add(scale++);
			try { add(-1); } catch (e) { console.log('caught', a, b, observe()); }
			return total;
		}
		console.log(owner(2));`);
	const code = body('owner');
	assert.equal(code.filter(i => i.op === OP.CLOSURE).length, 1);
	const calls = code.filter(i => i.op === OP.CALL);
	// Both variables change after the closures exist, so they stay in cells.
	assert.equal(code.filter(i => i.op === OP.CELL).length, 2);
	// The high bit marks the unused scalar result of add(-1). The last call is
	// that of observe(), which passes the two captured variables.
	assert.deepEqual(calls.map(i => i.c >>> 16 & 0x7fff), [3, 3, 3, 2]);
	await check(t, binary, 'caught 6 12 12', '9');
});

test('block-local numeric updates and nested event activations reuse their own live slots', async t => {
	const { binary, body, functions } = compile(`
		function work(seed: f64) {
			let total: f64 = 0;
			for (let i = 0; i < 3; i++) {
				const update = (n: f64) => { total += n * seed; return total; };
				{ let seed = 10; update(i + seed); }
			}
			return total;
		}
		function register() {
			return (sample: f64) => {
				let last: f64 = 0;
				if (sample > 0) {
					const add = (n: f64) => { last += n; return last; };
					add(sample++);
					add(sample);
				}
				return last;
			};
		}
		const event = register();
		console.log(work(2), event(4), event(7), event(-1));`);
	const handlers = functions.filter(f => f.name.startsWith('callback_'));
	assert.equal(handlers.length, 1);
	for (const name of ['work', handlers[0].name]) {
		const code = body(name);
		assert.ok(!code.some(i => [OP.CLOSURE, OP.INVOKE, OP.CELL, OP.CALL].includes(i.op)), name);
	}
	await check(t, binary, '66 9 15 0');
});

test('private increments preserve prefix, postfix and the live result of a following return', async t => {
	const { binary, body } = compile(`
		function work(n: f64) {
			let counter = n;
			const next = () => counter++;
			const before = () => --n;
			const bump = () => { counter++; return counter; };
			const discard = (): void => { n--; };
			const first = next();
			{ let counter = 100; discard(); return first * 100 + before() * 10 + bump() + counter; }
		}
		console.log(work(5));`);
	assert.ok(!body('work').some(i => [OP.CELL, OP.CLOSURE, OP.INVOKE, OP.CALL].includes(i.op)));
	await check(t, binary, '637');
});

test('block-local direct calls share live outer cells with retained per-iteration readers', async t => {
	const { binary, body } = compile(`
		function run(step: f64) {
			let n: f64 = 1;
			const readers: (() => f64)[] = [];
			for (let i = 0; i < 2; ++i) {
				let current: f64 = i;
				readers.push(() => current);
				{
					const add = (v: f64) => { current += v; n += current * step; };
					const take = () => { ++current; return n + current; };
					add(++step);
					n = take();
				}
			}
			return n * 100 + readers[0]() * 10 + readers[1]();
		}
		console.log(run(2));`);
	const code = body('run');
	assert.equal(code.filter(i => i.op === OP.CLOSURE).length, 1);
	const calls = code.filter(i => i.op === OP.CALL);
	// The calls of add() and take(), then those of the two readers from the list.
	assert.deepEqual(calls.map(i => (i.c & ~CALL_DISCARD) >>> 16), [4, 2, 1, 1]);
	assert.deepEqual(calls.map(i => !!(i.c & CALL_DISCARD)), [true, false, false, false]);
	await check(t, binary, '4046');
});

test('method-local helpers can read and update captures without allocating a closure', async t => {
	const { binary, functions } = compile(`
		class Counter {
			read(seed:int) {
				let n = seed;
				const get = () => n;
				const inc = () => { n += 1; return n; };
				const mask = (x:int) => x & 1;
				const before = get();
				return before + mask(inc()) + get();
			}
		}
		const c = new Counter();
		console.log(c.read(2), c.read(3));`);
	assert.ok(!functions.some(f => f.name.startsWith('callback_')));
	await check(t, binary, '6 7');
});

test('retained callbacks keep separate iteration captures and late mutation', async t => {
	const { binary, body } = compile(`
		function retain() {
			let count: f64 = 0;
			const callbacks: ((n: f64) => f64)[] = [];
			for (let i = 0; i < 2; i++) {
				let local: f64 = 1;
				const add = (n: f64) => { local += n; return local; };
				callbacks.push(add);
				count += add(1);
			}
			return count + callbacks[0](3) + callbacks[1](4);
		}
		console.log(retain());`);
	assert.ok(body('retain').some(i => i.op === OP.CLOSURE));
	await check(t, binary, '15');
});

test('closed numeric callback aliases share one expansion budget and current mutable bindings', async t => {
	const { binary, body, functions } = compile(`
		function twice(seed:f64) {
			let sum = seed;
			const update = (n:f64) => { sum += n; return sum; };
			const first = update, other = first;
			const old = first(++sum);
			{ const sum = 3; return old + other(sum); }
		}
		function repeated() {
			let n: f64 = 1;
			const add = (x:f64) => n += x;
			const a = add, b = a;
			return add(1) + a(2) + b(3);
		}
		console.log(twice(2), repeated());`);
	assert.ok(!body('twice').some(i => [OP.CELL, OP.CLOSURE, OP.INVOKE, OP.CALL].includes(i.op)));
	assert.ok(!body('repeated').some(i => [OP.CLOSURE, OP.INVOKE].includes(i.op)));
	assert.equal(body('repeated').filter(i => i.op === OP.CALL).length, 3);
	assert.equal(functions.filter(f => f.name.startsWith('callback_')).length, 1);
	await check(t, binary, '15 13');
});

test('earlier nested observers, escaped aliases and late captures preserve closure identity', async t => {
	const { binary, body } = compile(`
		function ahead() {
			const observe = () => relay(2);
			const f = (n:f64) => n * 3;
			const relay = f;
			return relay(1) + observe();
		}
		function escaped() {
			const f = (n:f64) => n * 4;
			const alias = f;
			const table = { alias };
			return table.alias === f ? alias(2) + table.alias(1) : -1;
		}
		function late() {
			const f = (n:f64) => n + offset;
			const alias = f;
			let offset = 7;
			return alias(1);
		}
		console.log(ahead(), escaped(), late());`);
	for (const name of ['ahead', 'escaped', 'late']) {
		assert.ok(body(name).some(i => i.op === OP.CLOSURE), name);
		assert.ok(body(name).some(i => i.op === OP.INVOKE), name);
	}
	await check(t, binary, '9 12 8');
});

test('a discarded local callback chain drops its tables, captures and native import', async t => {
	const source = `
		import { setBrightness } from '@silicts/display';
		const data = ['EXTRA_PAYLOAD'];
		function dark() { setBrightness(60); return data[0]; }
		function read(start:f64) {
			const inspect = () => dark() + start;
			const hidden = function() { return inspect() + 'EXTRA_FUNCTION'; };
			const add = (n:f64) => start + n;
			const alias = add;
			const relay = alias;
			return relay(2) + alias(3);
		}
		console.log(read(4));`;
	const options = { fileName: 'prune.ts', packageVersion: 40, target: 'ES3C28P' };
	const current = compileSourceArtifact(source, options);
	const control = compileSourceArtifact(source, { ...options, prune: false });
	for (const marker of ['EXTRA_PAYLOAD', 'EXTRA_FUNCTION', 'uvm.display.brightness.set']) {
		assert.ok(control.binary.includes(marker), marker);
		assert.ok(!current.binary.includes(marker), marker);
	}
	assert.deepEqual(current.sourceMap.functions.map(fn => fn.name).sort(), ['read', 'startup']);
	assert.ok(current.binary.length < control.binary.length);
	await check(t, current.binary, '13');
});

test('local closure pruning follows shorthand uses, default arguments and observable factories', async t => {
	const { binary } = compile(`
		function make() { console.log('factory'); return () => 4; }
		function setup(seed:f64) {
			const unused = make();
			const dead = () => 'EXTRA_CALLBACK';
			const read = () => seed++;
			const observer = (n = read()) => n;
			return { observer };
		}
		const table = setup(5);
		console.log(table.observer(), table.observer(12), table.observer());`);
	for (const variant of binary) assert.ok(!variant.includes('EXTRA_CALLBACK'));
	await check(t, binary, 'factory', '5 12 6');
});

test('a disabled callback reference cannot force a cell or closure in its live owner', async t => {
	const { binary, body, functions } = compile(`
		let counter = 1;
		function diagnostic(n:f64) { return n + counter; }
		function read(start:f64) {
			if (false) {
				const alias = diagnostic;
				console.log(alias(3));
			} else if (true) return start + 2;
			return -1;
		}
		console.log(read(4));`);
	assert.deepEqual(functions.map(f => f.name).sort(), ['read', 'startup']);
	assert.ok(!body('startup').some(i => [OP.CELL, OP.CLOSURE, OP.INVOKE].includes(i.op)));
	assert.equal(body('startup').filter(i => i.op === OP.CALL).length, 1);
	await check(t, binary, '6');
});

test('a forwarded numeric call rejects widened writes and keeps the guard for an opaque producer', () => {
	const source = `
		function checked(values: f64[]) {
			const f = (n:f64) => n + 2;
			const relay = f;
			let value:f64 = 1;
			(value as f64|string) = 'changed';
			return relay(value);
		}
		console.log(checked([1]));`;
	assert.throws(() => compile(source), /Write through a type assertion/);
	const { body } = compile(source.replace("(value as f64|string) = 'changed';", "value = values[0];"));
	assert.ok(!body('checked').some(i => [OP.CLOSURE, OP.INVOKE].includes(i.op)));
	assert.ok(body('checked').some(i => i.op === OP.UNBOX && i.c === REP.NUMBER));
});
