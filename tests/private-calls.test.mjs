// SilicTS direct calls of private capturing functions. No project license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { REP } from '../compiler/types.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { instructionOffset, packageSections } from './package-sections.mjs';
import { root } from './thread-fixtures.mjs';

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

/** The checks of the code keep the calls of small functions. */
function compile(source, expandCalls = false) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'private.ts', expandCalls });
	const id = name => sourceMap.functions.find(fn => fn.name === name).id;
	const body = name => {
		const first = instructionOffset(binary, id(name));
		return Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => {
			const at = first + 8 * pc;
			return { pc, op: binary[at], a: binary[at + 1], b: binary.readUInt16LE(at + 2), c: binary.readUInt32LE(at + 4) };
		});
	};
	const parameters = name => {
		let at = packageSections(binary).signatures;
		for (let i = 0; i < id(name); i++) at += 4 + 2 * binary[at];
		return Array.from({ length: binary[at] }, (_, i) => binary.readUInt16LE(at + 4 + 2 * i));
	};
	// Every way one function reaches another: direct calls and closures of it.
	const uses = (target, op) => sourceMap.functions.flatMap(fn => body(fn.name)).filter(i => i.op === op && i.b === id(target)).length;
	return { binary, id, body, parameters, uses, names: sourceMap.functions.map(fn => fn.name) };
}

test('a call by the name of a function passes its captures as arguments', () => {
	const program = compile(`
		let count = 0;
		const names: string[] = ['a', 'b'];
		function bump(by: i32): i32 { count += by; return count; }
		function named(i: i32): string { return names[i] + count; }
		function nested(a: i32, b: i32): i32 { return bump(a) + bump(b); }
		function factorial(n: i32): i32 { count++; return n <= 1 ? 1 : n * factorial(n - 1); }
		function saved(n: i32): i32 { return count + n; }
		function passed(n: i32): i32 { return count - n; }
		function compared(n: i32): i32 { return count * n; }
		function defaulted(n: i32 = 2): i32 { return count + n; }
		function optional(n?: i32): i32 { return count + (n ?? 0); }
		function rest(...n: i32[]): i32 { return count + n.length; }
		function* generated(n: i32): Generator<i32, void, undefined> { yield count + n; }
		export function exported(n: i32): i32 { return count + n; }
		const keep = saved;
		console.log(bump(1), named(0), nested(1, 2), factorial(3));
		console.log(saved(1), keep(1), [1, 2].map(passed).length, passed(1), compared(1), compared === compared);
		console.log(defaulted(), defaulted(1), optional(1), rest(1, 2), exported(1));
		for (const value of generated(1)) console.log(value);
	`);
	for (const [name, calls] of [['bump', 3], ['named', 1], ['nested', 1], ['factorial', 2], ['defaulted', 2], ['optional', 1]]) {
		assert.equal(program.uses(name, OP.CLOSURE), 0, name);
		assert.equal(program.uses(name, OP.CALL), calls, name);
	}
	// A function that is a value as well has a closure for that value. Its calls stay direct.
	// The loop of map() has a direct call too, for the case that the callback is this function.
	for (const [name, calls] of [['saved', 1], ['passed', 2], ['compared', 1]]) {
		assert.ok(program.uses(name, OP.CLOSURE) > 0, name);
		assert.equal(program.uses(name, OP.CALL), calls, name);
	}
	// An export alone needs no closure.
	for (const name of ['rest', 'exported']) {
		assert.equal(program.uses(name, OP.CLOSURE), 0, name);
		assert.equal(program.uses(name, OP.CALL), 1, name);
	}
	assert.equal(program.uses('generated', OP.GENERATOR_CALL), 0);
	// The hidden cell stays opaque and the visible arguments get their type.
	assert.deepEqual(program.parameters('bump'), [REP.DYN, REP.I32]);
	assert.deepEqual(program.parameters('nested'), [REP.DYN, REP.I32, REP.I32]);
	assert.ok(!program.body('nested').some(i => i.op === OP.UNBOX && i.a === i.b && i.b < 3));
	assert.equal(program.parameters('saved').at(-1), REP.DYN);
	const listed = compile('let count = 1; function read(): i32 { return count; } console.log(read()); export { read };');
	assert.equal(listed.uses('read', OP.CLOSURE), 0);
	assert.equal(listed.uses('read', OP.CALL), 1);
	// Without a request to keep them, the calls of these small functions disappear.
	const expanded = compile('let count = 1; function read(): i32 { return count; } function twice() { return read() + read(); } console.log(twice());', true);
	assert.ok(!expanded.names.includes('read'));
});

test('captures and arguments share the limit of 32 slots', () => {
	const source = (captured, parameters) => {
		const names = Array.from({ length: captured }, (_, i) => 'v' + i), args = Array.from({ length: parameters }, (_, i) => 'p' + i);
		return names.map((name, i) => `let ${name} = ${i};`).join('\n') +
			`\nfunction sum(${args.map(name => name + ': i32').join(', ')}): i32 { return ${[...names, ...args].join(' + ')}; }` +
			`\n${names.map(name => name + '++;').join(' ')}\nconsole.log(sum(${args.map((_, i) => i).join(', ')}));`;
	};
	for (const [captured, parameters] of [[28, 3], [28, 4], [32, 0]]) {
		const program = compile(source(captured, parameters));
		assert.equal(program.uses('sum', OP.CALL), 1);
		assert.equal(program.parameters('sum').length, captured + parameters);
	}
	assert.throws(() => compile(source(29, 4)), /at most 32 parameters and captured variables combined/);
});

// Helpers with different argument types over the same captured variables. No
// two argument windows match, so each call needs slots of its own.
function crowded(helpers) {
	const captured = Array.from({ length: 8 }, (_, i) => 'v' + i), types = ['i32', 'f64', 'string'], values = ['2', '0.5', "'s'"];
	const shapes = Array.from({ length: helpers }, (_, i) => [0, 1, 2].map(k => Math.floor(i / 3 ** k) % 3));
	return `
		${captured.map((name, i) => `let ${name}: i32 = ${i};`).join(' ')}
		function apart(by: i32): i32 { v0 += by; return v0; }
		function other(): i32 { return apart(1) + apart(2); }
		${shapes.map((shape, i) => `function h${i}(${shape.map((type, k) => `p${k}: ${types[type]}`).join(', ')}): string { ${
			captured.map(name => name + '++;').join(' ')} return ${[...captured, 'p0', 'p1', 'p2'].join(" + ',' + ")}; }`).join('\n\t\t')}
		${shapes.map((shape, i) => `console.log(h${i}(${shape.map(type => values[type]).join(', ')}));`).join('\n\t\t')}
		console.log(other());`;
}
const crowdedLogs = helpers => {
	const logs = Array.from({ length: helpers }, (_, i) => [...Array.from({ length: 8 }, (_, k) => k + i + 1),
		...[0, 1, 2].map(k => ['2', '0.5', 's'][Math.floor(i / 3 ** k) % 3])].join());
	return [...logs, String(helpers + 1 + helpers + 3)];
};

test('a caller that would exceed the register limit keeps closures for its helpers', () => {
	const few = compile(crowded(9)), many = compile(crowded(27));
	for (const name of ['h0', 'h8']) {
		assert.equal(few.uses(name, OP.CALL), 1, name);
		assert.equal(few.uses(name, OP.CLOSURE), 0, name);
		assert.equal(many.uses(name, OP.CALL), 0, name);
		assert.equal(many.uses(name, OP.CLOSURE), 1, name);
	}
	// A helper that only another function calls is not affected.
	assert.equal(many.uses('apart', OP.CALL), 2);
	assert.equal(many.uses('apart', OP.CLOSURE), 0);
	// Without helpers to change, the limit is still an error.
	const lines = Array.from({ length: 260 }, (_, i) => `const n${i} = value + ${i};`);
	assert.throws(() => compile(`function wide(value: i32): i32 { ${lines.join(' ')} let sum: i32 = 0;
		for (let i = 0; i < 2; i++) sum += ${lines.map((_, i) => 'n' + i).join(' + ')}; return sum; }\nconsole.log(wide(1));`),
		/'wide' needs \d+ registers after register allocation; the limit is 256/);
});

function run(executable, args) {
	const result = spawnSync(executable, args, { cwd: root, windowsHide: true, encoding: 'latin1', input: 'quit\n', timeout: 20000 });
	assert.equal(result.error, undefined, result.error?.message);
	return { status: result.status, stderr: result.stderr, replies: decodeOutput(result.stdout) };
}

test('direct calls read each captured variable like the closure did', async t => {
	assert.ok(clang, missing);
	mkdirSync(join(root, 'out'), { recursive: true });
	const directory = mkdtempSync(join(root, 'out', 'private-calls-'));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const input = join(directory, 'app.uvm');
	const output = join(directory, process.platform === 'win32' ? 'app.exe' : 'app.native');
	let built = false;
	const compare = async (source, options = {}, budgets = [], expandCalls = true) => {
		writeFileSync(input, compile(source, expandCalls).binary);
		const app = await buildAot({ input, output, clang, ...options }, { build: !built, quiet: true });
		built = true;
		const interpreted = run(app.runtime, [input]);
		assert.deepEqual(run(output, []), interpreted);
		for (const budget of budgets) assert.deepEqual(run(output, ['--budget', String(budget)]),
			run(app.runtime, [input, '--budget', String(budget)]));
		return interpreted.replies;
	};
	const program = `
		let count = 1;
		let text = 'x';
		const log: string[] = [];
		function add(by: i32): i32 { count += by; return count; }
		function show(a: i32, b: i32): string { return text + a + ',' + b + ',' + count; }
		function change(value: string): i32 { text = value; log.push(value); return count++; }
		function depth(n: i32): i32 { count++; return n === 0 ? count : depth(n - 1) + 1; }
		function fail(n: i32): i32 {
			try {
				if (n > 1) throw new Error(text + n);
				return add(n);
			} catch (error) {
				text = error.message;
				return -1;
			} finally {
				count += 100;
			}
		}
		function later(): void { Promise.resolve(1).then(n => console.log('later', add(n), text)); }
		later();
		// The arguments change both variables after the callee is chosen.
		console.log(show(change('y'), add(5)));
		console.log(show(add(1), change('z')), log.join());
		console.log(depth(5), fail(1), fail(2), text, count);
		for (let i = 0; i < 3; i++) console.log(add(i), show(i, i));
	`;
	for (const [options, expandCalls] of [[{ fixedShape: true }, true], [{ fixedShape: true }, false], [{ opt: '2' }, true], [{ opt: '2' }, false]]) {
		const replies = await compare(program, options, options.opt ? [60, 100, 151, 100000] : [], expandCalls);
		assert.ok(replies.every(state => !state.faulted), JSON.stringify(replies.at(-1).failure));
		assert.deepEqual(replies.flatMap(state => state.logs), ['y1,7,7', 'z8,8,9 y,z', '20 16 -1 z2 216',
			'216 z20,0,216', '217 z21,1,217', '219 z22,2,219', 'later 220 z2']);
	}
	// Argument windows share slots. With 250 calls every other value does too.
	for (const calls of [62, 250]) {
		const replies = await compare(`
			class Item { label: string = 'q'; count: i32 = 1; }
			const item = new Item();
			let log = '', last = '';
			function put(text: string): string { log = (log.length > 40 ? '' : log) + text + item.count; item.count++; return log; }
			${Array.from({ length: calls }, () => 'last = put(item.label);').join('\n\t\t\t')}
			console.log(last, item.count);
		`);
		let log = '';
		for (let i = 1; i <= calls; i++) log = (log.length > 40 ? '' : log) + 'q' + i;
		assert.deepEqual(replies.flatMap(state => state.logs), [`${log} ${calls + 1}`]);
	}
	// An omitted argument gets its default, also through a closure. The values come from Node.
	const defaults = `
		let hits: i32 = 0; const seen: string[] = []; class Box { n: i32 = 0; } const box = new Box();
		function a(x: i32, y: i32 = 2): i32 { hits += y; return x * y; }
		function b(x: i32, s: string = 'q', t?: string): string { seen.push(s); return s + x + (t ?? '-'); }
		function c(x: f64 = 1.5, f = false, y: i32 = x > 1 ? 3 : 4): f64 { box.n += y; return f ? x : -x; }
		function d(o?: Box): i32 { hits++; return o ? o.n : -1; }
		function e(n: i32 | null = 4): i32 { hits++; return n ?? 100; }
		async function f(x: i32, y: i32 = 9, z?: i32): Promise<i32> { hits += x; if (x > 3) await 0; return y + (z ?? 7) + hits; }
		async function g(s: string = 'dd'): Promise<string> { seen.push(s); return s + seen.length; }
		function r(n: i32, acc: i32 = 0): i32 { hits++; return n === 0 ? acc : r(n - 1, acc + n); }
		function counter(): i32 { return ++hits; }
		function lazy(x: i32 = counter()): i32 { hits += 10; return x; }
		console.log(a(3), a(3, 5), b(1), b(2, 'z'), b(3, undefined, 't'), c(), c(2.5), c(0.5, true), c(1, false, 8));
		console.log(d(), d(box), e(), e(null), e(5), r(6), lazy(), lazy(1), hits, box.n);
		for (let i = 0; i < 6; i++) console.log(await f(i), await f(i, 1), await f(i, 2, 3), await g(), await g('x' + i));
		console.log(seen.join(), hits);
	`, supplied = ['6 15 q1- z2- q3t -1.5 -2.5 0.5 -1', '-1 18 4 100 5 21 20 1 40 18', '56 48 45 dd4 x05', '57 50 48 dd6 x17', '61 55 54 dd8 x29', '68 63 63 dd10 x311', '78 74 75 dd12 x413', '91 88 90 dd14 x515', 'q,z,q,dd,x0,dd,x1,dd,x2,dd,x3,dd,x4,dd,x5 85'];
	for (const keep of ['', 'const kept = [a, b, c, d, e, f, g, r, lazy];']) {
		const replies = await compare(defaults + keep, { fixedShape: true });
		assert.ok(replies.every(state => !state.faulted), JSON.stringify(replies.at(-1).failure));
		assert.deepEqual(replies.flatMap(state => state.logs), supplied);
	}
	// A constant default moves to the caller only if every caller is a direct call.
	const wide = await compare(`let count: i32 = 0;
		${Array.from({ length: 8 }, (_, i) => `let v${i}: i32 = ${i};`).join(' ')}
		function sum(a: i32, b: i32 = 7): i32 { count++; ${Array.from({ length: 8 }, (_, i) => `v${i}++;`).join(' ')} return a * b + v7; }
		async function later(a: i32, b: f64 = -0.5): Promise<f64> { count++; if (a > 1) await 0; return a * b; }
		${Array.from({ length: 230 }, (_, i) => `const n${i} = count + ${i};`).join(' ')}
		console.log(sum(3), sum(3, 2), await later(1), await later(2), await later(2, 4), count);
		console.log(${Array.from({ length: 230 }, (_, i) => 'n' + i).join(' + ')});`);
	assert.deepEqual(wide.flatMap(state => state.logs), ['29 15 -0.5 -1 8 5', String(230 * 229 / 2)]);
	const closures = await compare(crowded(27));
	assert.deepEqual(closures.flatMap(state => state.logs), crowdedLogs(27));
	// A call that runs before the declaration still fails at the callee's
	// first read, with the same report as through a closure. An expanded
	// function reports its caller.
	const early = keep => `
		function read(n: i32): i32 { console.log('read', n); return count + n; }
		${keep}
		console.log([1].map(n => read(n)).length);
		let count = 1;
		console.log(count);
	`;
	for (const [name, expandCalls] of [['read', false], ['startup', true]]) {
		const failures = [];
		for (const keep of ['', 'const kept = read;']) {
			const [state] = await compare(early(keep), {}, [], expandCalls);
			assert.equal(state.faulted, true);
			assert.deepEqual(state.logs.slice(0, 1), ['read 1']);
			failures.push(state.failure);
		}
		assert.equal(failures[0].function, name);
		assert.match(failures[0].message, /before initialization/);
		assert.equal(failures[0].message, failures[1].message);
		if (!expandCalls) assert.deepEqual(failures[0], failures[1]);
	}
});
