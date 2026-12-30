// SilicTS captured variables. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { OP, REP } from '../compiler/opcodes.mjs';
import { compareAll } from './compare-programs.mjs';
import { packageSections } from './package-sections.mjs';
import { compareCountdown, compareTyped } from './typed-executors.mjs';

/** The operations of all functions, with the types of their registers. */
function operations(source) {
	const bytes = compileSource(source, { fileName: 'app.ts' }), { functions, types } = packageSections(bytes), found = [];
	let code = functions + 2, table = types + 6;
	for (let left = bytes.readUInt16LE(functions); left > 0; --left) {
		const registers = bytes.readUInt16LE(code + 2), count = bytes.readUInt32LE(code + 4);
		table += 2;
		const rep = register => bytes.readUInt16LE(table + 2 * register);
		for (let at = code + 8; at < code + 8 + count * 8; at += 8)
			found.push({ op: bytes[at], a: bytes[at + 1], rep: rep(bytes[at + 1]) });
		table += 2 * registers;
		code += 8 + count * 8;
	}
	return found;
}
const reads = source => operations(source).filter(({ op }) => op === OP.CELL_GET).map(({ rep }) => rep);
const cells = source => operations(source).filter(({ op }) => op === OP.CELL).length;

test('a captured variable has the type that all its writes share', () => {
	const shared = (declaration, write, use = '') => `let value${declaration};
		function change() { ${write} }
		function show() { console.log(value); }
		change(); show(); ${use}`;
	const kind = (...args) => [...new Set(reads(shared(...args)))];
	assert.deepEqual(kind(' = 1', 'value += 2;'), [REP.I32]);
	assert.deepEqual(kind(': u8 = 1', 'value = u8(7);'), [REP.U8]);
	assert.deepEqual(kind(': f32 = 1', 'value = value * 0.5;'), [REP.F32]);
	assert.deepEqual(kind(': f64 = 1', 'value = value * 0.5;'), [REP.NUMBER]);
	assert.deepEqual(kind(': i64 = 1', 'value = value + 5;'), [REP.I64]);
	assert.deepEqual(kind(' = false', 'value = !value;'), [REP.BOOL]);
	assert.deepEqual(kind(" = 'a'", "value = value + 'b';"), [REP.STRING]);
	// A nullish or a mixed variable has no type.
	assert.deepEqual(kind(': i32 | undefined = 1', 'value = undefined;'), [REP.DYN]);
	assert.deepEqual(kind(': i32 | string = 1', "value = 'b';"), [REP.DYN]);
});

test('a constant capture passes its value and leaves no cell', () => {
	assert.equal(cells(`const scale = i32(Math.floor(3.5)), names: string[] = ['a', 'b'];
		function show(at: i32) { console.log(names[at], at * scale); }
		show(0); show(1);`), 0);
	// Each step has its own variable, and nothing changes it any more.
	assert.equal(cells(`function make(from: i32) { const calls: (() => i32)[] = [];
		for (const step of [1, 2, 3]) { const sum = from + step; calls.push(() => sum + from); }
		return calls; }
		for (const call of make(4)) console.log(call());`), 0);
	// The closure can run before the assignment, or see a second one.
	assert.equal(cells(`const show = () => console.log(late); let late = 1; show(); late = 2; show();`), 1);
	// Functions that are only called need no variable.
	assert.equal(cells(`const first = (n: i32): i32 => n > 0 ? second(n - 1) : 0;
		const second = (n: i32): i32 => n > 0 ? first(n - 1) : 1;
		console.log(first(4));`), 0);
});

test('an unassigned captured variable still traps in every executor', { timeout: 600000 }, t => compareTyped(t, `
	function sum(turns: i32, next: () => i32): i32 { let all = 0; for (let i = 0; i < turns; i++) all += next(); return all; }
	console.log('before', sum(0, () => count));
	console.log(sum(3, () => count++));
	let count = 4;
	console.log(sum(3, () => count++));
`, ['before 0'], ir => assert.match(ir, /call i32 @uvm_aot_cell_get\(/), 'Cannot access lexical variable before initialization'));

function model(source) {
	const logs = [];
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } });
	runInNewContext(outputText, {
		console: { log: (...values) => logs.push(values.join(' ')) },
		u8: value => value & 255, i32: value => value | 0, f32: Math.fround, f64: value => value,
	});
	return logs;
}

test('a general read finds the type of a variable whose first write was native', { timeout: 600000 }, t => {
	// The operand of each addition shares its register with values of other
	// types, so the read goes through the runtime.
	const kinds = [['i32', '0', '1'], ['u8', '0', '1'], ['i64', '0', '1'], ['f32', '0.5', '0.25'], ['f64', '0.5', '0.25'], ['boolean', 'shared0 > 90', '']];
	const parts = kinds.map(([kind, first, step], k) => `
		let shared${k}: ${kind} = ${first};
		class Item${k} {
			constructor(public id: i32, public label: string = 'none') {
				${step ? `shared${k} += ${step};` : `shared${k} = !shared${k};`}
				if (id < 0) throw new Error('rejected' + ${k});
			}
		}
		const first${k} = new Item${k}(1), second${k} = new Item${k}(2, 'given');
		try { new Item${k}(-1); } catch (error) { console.log(error.message); }
		console.log(shared${k}, first${k}.label, second${k}.label);`);
	const last = ['3', '3', '3', '1.25', '1.25', 'true'];
	return compareTyped(t, parts.join(''), kinds.flatMap((_, k) => [`rejected${k}`, `${last[k]} none given`]), () => {});
});

test('loops use shared scalars without runtime calls', { timeout: 600000 }, t => {
	const source = `
		let total = 0, scale: f32 = 1, on = false, wide: f64 = 0.5, small: u8 = 3, long: i64 = 1;
		let mode = 'idle';
		function sum(n: i32) { for (let i = 0; i < n; i++) total += i; }
		function grow(n: i32) { for (let i = 0; i < n; i++) { scale = f32(scale * 1.5); wide = wide + f64(scale); on = !on; } }
		function mix(n: i32) { for (let i = 0; i < n; i++) { small = u8((small * 3 + i) & 255); long = long * 3 % 1000003; } }
		function machine(n: i32): i32 {
			let turns = 0;
			for (let i = 0; i < n; i++) switch (mode) {
				case 'idle': mode = 'running at full speed'; break;
				case 'running at full speed': mode = 'stop'; turns++; break;
				default: mode = 'idle';
			}
			return turns;
		}
		function show(turns: i32) { console.log(total, f64(scale), wide, on, small, long, turns, mode); }
		sum(100); grow(9); mix(50); show(machine(100));
	`;
	return compareTyped(t, source, model(source), ir => {
		assert.doesNotMatch(ir, /call i32 @uvm_aot_cell_get\(/);
		// The module initialization stores one text. The loop assigns three
		// literals in place. Only a longer text needs the runtime.
		const stores = name => ir.split(/^define /m).slice(1).map(body => body.split(`call i32 @${name}(`).length - 1).filter(Boolean).sort();
		assert.deepEqual(stores('uvm_str_assign'), [1]);
		assert.deepEqual(stores('uvm_aot_cell_set'), [1]);
		assert.deepEqual(stores('uvm_str_set'), [3]);
		assert.match(ir, /%captured_\d+_ref = getelementptr/);
	}, undefined, result => compareCountdown(result, model(source)));
});

function random(seed) {
	let state = seed >>> 0;
	return bound => {
		state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9 >>> 0;
		return ((state ^ state >>> 13) >>> 0) % bound;
	};
}

/** Programs that share variables between functions, closures, generators and handlers. */
function program(seed, functions) {
	const next = random(seed), pick = list => list[next(list.length)], texts = ['idle', 'run', 'a longer text for the heap', '', 'x\u00e9'];
	const names = { int: ['a0', 'a1', 'a2'], float: ['f0', 'f1'], bool: ['b0', 'b1'], text: ['t0', 't1'], maybe: ['m0'] };
	const int = (depth = 0) => depth > 2 || next(3) === 0 ? pick([...names.int, 'n', String(next(9))]) :
		pick([() => `(${int(depth + 1)} + ${int(depth + 1)}) % 1009`, () => `(${int(depth + 1)} * ${next(7)} - ${int(depth + 1)}) % 997`,
			() => `(${bool(depth + 1)} ? ${int(depth + 1)} : ${int(depth + 1)})`, () => `${pick(names.text)}.length`, () => `(${pick(names.maybe)} ?? ${next(5)})`])();
	const bool = depth => pick([() => `${int(depth)} < ${int(depth)}`, () => pick(names.bool), () => `!${pick(names.bool)}`,
		() => `is(${pick(names.text)}, '${pick(texts)}')`])();
	const float = () => pick([() => `f32(${int(1)}) / 4`, () => `f32(${pick(names.float)} * 0.5)`, () => `f32(${pick(names.float)} - f32(${pick(names.float)} * 0.25))`])();
	const assign = () => pick([
		() => `${pick(names.int)} = ${int()};`, () => `${pick(names.int)} = (${pick(names.int)} + ${int()}) % 503;`, () => `${pick(names.float)} = ${float()};`,
		() => `${pick(names.bool)} = ${bool(0)};`, () => `${pick(names.text)} = '${pick(texts)}';`,
		() => { const name = pick(names.text); return `${name} = ${name}.length > 40 ? '' : ${name} + '${pick(texts)}';`; },
		() => `${pick(names.maybe)} = ${bool(1)} ? undefined : ${int()};`,
	])();
	const arm = () => next(2) ? `${pick(names.text)} = '${pick(texts)}';` : `${pick(names.int)} = (${pick(names.int)} * 3 + n) % 401;`;
	const block = (depth, callee) => Array.from({ length: 1 + next(3) }, () => statement(depth + 1, callee)).join('\n');
	let id = 0;
	const statement = (depth, callee) => {
		if (depth > 2 || next(3) === 0) return assign();
		const name = id++;
		return pick([
			() => `const c${name} = ${next(2) ? bool(0) : `${pick(names.text)} === '${pick(texts)}'`}; if (c${name}) { ${block(depth, callee)} } else { ${block(depth, callee)} }`,
			() => `for (let i${name} = 0; i${name} < ${2 + next(5)}; i${name}++) { ${assign()} ${block(depth, callee)} }`,
			() => `switch (${pick(names.text)}) { case '${texts[0]}': ${arm()} break; case '${texts[1]}': ${arm()} default: ${arm()} }`,
			() => `try { ${block(depth, callee)} const c${name} = ${bool(0)}; if (c${name}) throw new Error('e${name}'); ${assign()} } catch (error) { ${pick(names.text)} = error.message; ${assign()} } finally { ${assign()} }`,
			() => `{ let local${name}: i32 = ${int()}; const step = (by: i32) => { local${name} = (local${name} + by) % 211; ${assign()} }; step(${int()}); ${assign()} step(2); ${pick(names.int)} = local${name}; }`,
			() => `for (let k${name} = 0; k${name} < 3; k${name}++) later.push(() => { ${pick(names.int)} = (k${name} * 5 + ${pick(names.int)}) % 401; ${assign()} });`,
			() => `for (const item of series(${1 + next(4)})) { ${pick(names.int)} = (${pick(names.int)} + item) % 307; ${assign()} }`,
			() => callee === undefined ? assign() : `${pick(names.int)} = part${callee}(${int()}) % 709;`,
		])();
	};
	const bodies = Array.from({ length: functions }, (_, at) => `function part${at}(n: i32): i32 {
		${Array.from({ length: 4 }, () => statement(0, at ? next(at) : undefined)).join('\n')}
		return ${int()};
	}`);
	return `let a0: i32 = 1, a1: i32 = 2, a2: i32 = 3, f0: f32 = 1, f1: f32 = 2, b0 = true, b1 = false, t0 = 'idle', t1 = 'run';
	let m0: i32 | undefined = 4;
	const later: (() => void)[] = [], is = (left: string, right: string): boolean => left === right;
	function* series(n: i32): Generator<i32, void, void> { for (let i = 0; i < n; i++) { a0 = (a0 + i) % 97; yield a0 + i; ${assign().replaceAll(/\bn\b/g, '3')} } }
	${bodies.join('\n')}
	function show(from: string) { console.log(from, a0, a1, a2, f64(f0), f64(f1), b0, b1, t0, t1, m0 ?? -1); }
	for (let round = 0; round < 3; round++) {
		${bodies.map((_, at) => `a1 = (part${at}(round) + a1) % 601; show('part${at}');
		while (later.length > 0) later.pop()!(); show('later');`).join('\n')}
	}`;
}

for (let seed = 1; seed <= 4; seed++) test(`random programs agree on shared variables, seed ${seed}`, { timeout: 600000 }, t => {
	const source = program(seed * 7919, 5);
	return compareTyped(t, source, model(source), ir => assert.match(ir, /%captured_\w+ = load ptr/), undefined, result => compareCountdown(result, model(source)));
});

test('suspended functions share exact variables', { timeout: 600000 }, async t => {
	const source = `
		let count = 0, load: f32 = 1, name = 'start', done = false;
		async function work(id: i32, turns: i32) {
			let own = id;
			const add = (by: i32) => { own += by; count += by; };
			for (let i = 0; i < turns; i++) {
				count += id; add(i); load = f32(f32(load * 0.5) + f32(own));
				name = i % 2 === 0 ? 'even' : 'a rather long odd name';
				await Promise.resolve();
				if (count > 60) count -= 50;
			}
			console.log(id, own, count, f64(load), name, done);
			return own;
		}
		function show(results: string) { console.log(results, count, f64(load), name, done); }
		async function all() {
			const results = await Promise.all([work(1, 5), work(2, 3), work(3, 4)]);
			done = true;
			try { await Promise.reject(new Error('stop')); } catch (error) { name = error.message; }
			show(results.join(','));
		}
		all();
	`;
	const logs = model(source);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(logs.length, 4);
	return compareTyped(t, source, logs, () => {});
});

// Each run of a function has its own variables. A call that starts another run reads none of this one.
const runs = [
	['walk', `function walk(n: i32): i32 {
			let below = 0;
			if (n > 0) below = walk(n - 1);
			const depth = below + 1;
			const report = (): i32 => depth;
			return report();
		}
		console.log(walk(2), walk(5));`, '3 6'],
	['function reader', `function walk(n: i32): i32 {
			const below = n > 0 ? walk(n - 1) : 0;
			let depth = below + 1;
			function report(): i32 { depth++; return depth; }
			return report() + report();
		}
		console.log(walk(2), walk(5));`, '35 315'],
	['mutual', `function even(n: i32): string {
			const rest = n > 0 ? odd(n - 1) : '';
			const mark = 'e' + n;
			const add = (): string => rest + mark;
			return add();
		}
		function odd(n: i32): string {
			const rest = n > 0 ? even(n - 1) : '';
			const mark = 'o' + n;
			const add = (): string => rest + mark;
			return add();
		}
		console.log(even(4), odd(3));`, 'e0o1e2o3e4 e0o1e2o3'],
	['through an inner function', `function walk(n: i32): i32 {
			const again = (): i32 => n > 0 ? walk(n - 1) : 0;
			const below = again();
			const depth = below * 2 + n;
			const report = (): i32 => depth + 1;
			return report();
		}
		console.log(walk(2), walk(5));`, '11 120'],
	['loop', `let steps: i32 = 0;
		function walk(n: i32): i32 {
			let sum = 0;
			for (let i: i32 = 0; i < n; i++) sum += walk(i);
			const total = sum + n;
			const report = (by: i32): i32 => { steps += by; return total; };
			return report(1);
		}
		console.log(walk(4), steps);`, '15 16'],
	['method', `class Tree { constructor(readonly size: i32) {}
			walk(n: i32): i32 { const below = n > 0 ? this.walk(n - 1) : 0; const depth = below + this.size; const report = (): i32 => depth; return report(); } }
		console.log(new Tree(3).walk(4));`, '15'],
	['nested owner', `function outer(k: i32): i32 {
			function walk(n: i32): i32 { const below = n > 0 ? walk(n - 1) : k; const depth = below + 1; const report = (): i32 => depth + k; return report(); }
			return walk(3);
		}
		console.log(outer(2));`, '14'],
	['generator', `function* walk(n: i32): Generator<i32, void, undefined> {
			if (n > 0) yield* walk(n - 1);
			const depth = n * 2;
			const report = (): i32 => depth;
			yield report();
		}
		for (const v of walk(3)) console.log(v);`, '0', '2', '4', '6'],
	['arrow constant', `const walk = (n: i32): i32 => {
			const below = n > 0 ? walk(n - 1) : 0;
			const depth = below + 1;
			const report = (): i32 => depth;
			return report();
		};
		console.log(walk(3));`, '4'],
	['text and list', `function walk(n: i32): string[] {
			const below: string[] = n > 0 ? walk(n - 1) : [];
			const name = 'n' + n;
			const put = (): void => { below.push(name); };
			put(); return below;
		}
		console.log(walk(3).join(','));`, 'n0,n1,n2,n3'],
];

test('a recursive call can come before a captured variable of the same function', async t => {
	await compareAll(t, runs);
	return compareTyped(t, `async function walk(n: i32): Promise<i32> {
		const below = n > 0 ? await walk(n - 1) : 0;
		const depth = below + 1, report = (): i32 => depth;
		await Promise.resolve();
		return report();
	}
	console.log(await walk(3));`, ['4'], () => {});
});

test('a call in the same run cannot come before the variable that it reads', () => {
	for (const source of [
		'function walk(n: i32): i32 { const early = report(); const depth = n + 1; function report(): i32 { return depth; } return early; } walk(2);',
		'function walk(n: i32): i32 { const early = n > 0 ? help(n) : 0; const depth = n + 1; function help(m: i32): i32 { return m > 5 ? walk(m - 1) : report(); } function report(): i32 { return depth; } return early; } walk(2);',
		'function read(): i32 { return other(); } function other(): i32 { return limit; } const first = read(); const limit = 4; console.log(first, limit);',
	]) assert.throws(() => compileSource(source, { fileName: 'fixture.ts' }), /before initialization/, source);
});
