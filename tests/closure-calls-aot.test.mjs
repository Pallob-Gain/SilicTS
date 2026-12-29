// SilicTS native calls of function values. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compareTyped } from './typed-executors.mjs';

/** The output of the program in Node. */
async function model(source) {
	const logs = [];
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } });
	const main = runInNewContext(`(async () => { ${outputText} })`, {
		console: { log: (...values) => logs.push(values.join(' ')) },
		i32: value => value | 0, u8: value => value & 255, i64: value => value, f32: Math.fround, f64: value => value,
	});
	try { await main(); } catch { /* The trap message is compared. */ }
	return logs;
}

const OPEN = 'call ptr @uvm_aot_open_closure(';
const count = (text, part) => text.split(part).length - 1;

/** The table of the module: one row per function that a call can enter. */
const table = ir => [...ir.matchAll(/%uvm_closure \{ ptr @uvm_aot_fn_(\d+)_(body|closure), ptr @uvm_owned_\d+, i8 (\d+), i8 (\d+), i8 (\d+), i8 (\d+), i8 (\d+), i8 (\d+) \}/g)]
	.map(([, id, form, registers, captures, arity, lend, result, source]) =>
		({ id: Number(id), form, registers: Number(registers), captures: Number(captures), arity: Number(arity), lend: Number(lend), result: Number(result), source: Number(source) }));

/**
 * Every call stays a call, and at least one goes through a function value.
 * A program at a limit prints other lines if its calls are expanded.
 */
async function compare(t, source, inspect = () => {}, trap = undefined, expected = undefined) {
	return compareTyped(t, { source, expandCalls: false, checkExpanded: !expected }, expected ?? await model(source), (ir, failure) => {
		assert.ok(count(ir, OPEN) > 0, 'a call of a function value');
		assert.ok(table(ir).length > 0, 'a function in the table');
		inspect(ir, failure);
	}, trap);
}

test('functions with 0 to 9 captured variables', t => compare(t, `
type Step = (value: i32) => i32;
class Box { constructor(public v: i32) {} }
let made = 0;
function build(seed: i32): Step[] {
	let a = seed, b = seed * 2, c = seed * 3;
	const name = 'n' + seed, box = new Box(seed), wide: f64 = seed + 0.5, on = seed % 2 === 0, small = u8(seed * 50), other = 'o' + seed;
	return [
		value => { made++; return value; },
		value => { a += value; return a; },
		value => { made++; return on ? value : -value; },
		value => { made++; return value + small + (wide > 2 ? 1 : 0); },
		value => { a += value; b -= value; return a * b; },
		value => { made += name.length; return value + name.length; },
		value => { a++; b++; c++; return a + b + c + value; },
		value => { box.v += value; a += b; return box.v + name.length + a; },
		value => { a += b; b += c; c += value; box.v++; made += other.length + name.length; return a + b + c + box.v + small + (on ? 1 : 0) + (wide > 1 ? 5 : 0); },
	];
}
for (let seed = 1; seed < 4; seed++) {
	const steps = build(seed);
	for (let round = 0; round < 4; round++) {
		let line = '';
		for (const step of steps) line += step(round) + ',';
		console.log(line, made);
	}
}`, ir => {
	const rows = table(ir);
	assert.ok(Math.max(...rows.map(row => row.captures)) >= 8, 'a function with many captured variables');
	assert.ok(new Set(rows.map(row => row.captures)).size > 4, 'most numbers of captured variables');
	for (const { captures, lend } of rows) assert.equal(lend & ((1 << Math.min(captures, 7)) - 1), 0, 'a captured variable has no register to lend');
}));

test('missing, surplus, default, optional and rest arguments', t => compare(t, `
let log = '', seen = 0;
const plain: ((a: i32, b: string, c: i32) => void)[] = [
	() => { log += 'none;'; },
	a => { log += a + ';'; seen += a; },
	(a, b) => { log += a + b + ';'; },
	(a, b, c) => { log += a + b + c + ';'; a += c; seen += a; },
	(a, b, c) => { b += c; log += b + a + ';'; },
];
const partial: ((a: i32, b?: string, c?: i32) => void)[] = [
	(a, b) => { log += a + (b ?? 'missing') + ';'; },
	(a, b = 'given', c = 9) => { log += a + b + c + ';'; seen += c; },
	(a, b, c) => { if (b === undefined) log += 'no text;'; if (c === undefined) log += 'no number;'; seen += a; },
];
const counts: ((a: i32, ...rest: i32[]) => void)[] = [(a, ...rest) => { seen += a; log += rest.length + ';'; }];
for (let i = 0; i < 6; i++) {
	for (const f of plain) f(i, 'p' + i, i * 2);
	for (const f of partial) { f(i); f(i, 'q' + i); f(i, 'r', i + 1); }
	for (const f of counts) { f(i); f(i, i, i); }
}
console.log(log, seen);`));

test('every kind of result', t => compare(t, `
type Row = { v: i32; tag: string };
let calls = 0;
const base: Row = { v: 7, tag: 'base' };
const ints: ((n: i32) => i32)[] = [n => { calls++; return n * 3; }, n => { calls += n; return calls; }];
const floats: ((n: i32) => f32)[] = [n => { calls++; return n * 0.25; }];
const wides: ((n: i32) => f64)[] = [n => { calls++; return n * 0.125; }];
const longs: ((n: i32) => i64)[] = [n => { calls++; return i64(n) * 3000000000; }];
const flags: ((n: i32) => boolean)[] = [n => { calls++; return n % 2 === 0; }];
const texts: ((n: i32) => string)[] = [n => { calls++; return 't' + n; }, n => { calls++; return base.tag; }, n => { calls++; return 'constant'; }];
const rows: ((n: i32) => Row)[] = [n => { calls++; return { v: n, tag: 'new' + n }; }, n => { calls++; return base; }];
const maybe: ((n: i32) => i32 | null)[] = [n => { calls++; return n % 2 === 0 ? n : null; }];
const mixed: ((n: i32) => i32 | string)[] = [n => { calls++; return n % 2 === 0 ? n : 'odd' + n; }];
const nothing: ((n: i32) => void)[] = [n => { calls += n; }, n => { if (n > 2) return; calls++; }];
let line = '', kept: Row = base;
for (let i = 0; i < 5; i++) {
	for (const f of ints) line += f(i) + ',';
	for (const f of floats) line += f(i) + ',';
	for (const f of wides) line += f(i) + ',';
	for (const f of longs) line += f(i) + ',';
	for (const f of flags) line += f(i) + ',';
	for (const f of texts) line += f(i) + ',';
	for (const f of rows) { kept = f(i); line += kept.v + kept.tag + ','; }
	for (const f of maybe) line += (f(i) ?? 'null') + ',';
	for (const f of mixed) line += f(i) + ',';
	for (const f of nothing) f(i);
}
console.log(line, calls, kept === base);`, ir => {
	const results = new Set(table(ir).map(row => row.result));
	for (const result of [13, 14]) assert.ok(results.has(result), `result ${result}`);
	assert.ok([...results].some(result => result <= 12), 'a scalar in native code');
}));

test('arguments that the caller lends', t => compare(t, `
class Point { constructor(public x: i32, public name: string) {} }
type Use = (point: Point, list: Point[], text: string) => Point;
let depth = 0, seen = '';
const uses: Use[] = [
	(point, list, text) => { seen += text; return point; },
	(point, list) => { depth++; return list[list.length - 1]; },
	(point, list, text) => { const kept = point; list.push(new Point(kept.x + 1, text)); return kept; },
	(point, list, text) => { point = list[0]; text += point.name; seen += text; return point; },
	(point, list, text) => { list.splice(1); seen += point.name; return point; },
	(point, list, text) => { const again = uses[0]; return again(point, list, text + point.name); },
];
let last = new Point(0, 'first');
const list: Point[] = [last];
for (let round = 0; round < 4; round++) {
	for (const use of uses) {
		const before = last;
		last = use(new Point(round, 'p' + round), list, 't' + round);
		last = use(last, list, before.name);
	}
}
console.log(depth, seen, last.x, last.name, list.length, list.map(point => point.name + point.x).join(','));`, ir => {
	// The new value of an assigned parameter has a register of its own.
	const uses = table(ir).filter(({ captures }) => captures === 1);
	assert.equal(uses.length, 6);
	for (const { lend, arity } of uses) assert.equal(lend, (1 << arity) - 2, 'every argument, but never the captured variable');
}));

test('a function keeps an argument that the caller lends', t => compare(t, `
class P { constructor(public v: i32, public name: string) {} }
type Keep = (p: P, text: string, list: P[]) => void;
let field: P | null = null, held = '', count = 0;
function nameOf(p: P | null): string { return p === null ? 'none' : p.name; }
const kept: P[] = [], byName = new Map<string, P>(), box = { p: new P(0, 'box'), text: 'start' };
const keeps: Keep[] = [
	(p, text) => { field = p; held = text; },
	(p, text) => { kept.push(p); held += text; },
	(p, text) => { byName.set(text, p); },
	(p, text) => { box.p = p; box.text = text; },
	(p, text, list) => { list.push(p); count += list.length; },
	(p, text, list) => { const again: P[] = [p, p]; for (const q of again) kept.push(q); count += again.length; },
];
for (let i = 0; i < 6; i++) {
	let p = new P(i, 'p' + i), text = 'text' + i;
	const list: P[] = [];
	for (const keep of keeps) { keep(p, text, list); p = new P(i * 10, 'q' + i); text = 'other' + i + count; }
	console.log(nameOf(field), held.length, box.p.name, box.text, list.length, list.map(x => x.name + x.v).join());
}
console.log(kept.map(p => p.name + p.v).join(), [...byName.keys()].join(), [...byName.values()].map(p => p.v).join(), count);`));

test('an exception leaves the lent arguments with their caller', t => compare(t, `
class P { constructor(public v: i32, public name: string) {} }
type Use = (p: P, t: string, n: i32) => P;
let trace = '';
const uses: Use[] = [
	(p, t, n) => { if (n % 2 === 0) throw new Error(t); return p; },
	(p, t, n) => { try { if (n % 3 === 0) throw new Error(p.name); return p; } finally { trace += t; } },
	(p, t, n) => { try { return uses[0](p, t + 'i', n); } catch (error) { trace += error.message; return new P(n, t); } },
	(p, t, n) => { const q = uses[1](p, t, n); if (n === 5) throw new Error(q.name + 'five'); return q; },
];
let p = new P(0, 'p');
for (let n = 0; n < 8; n++) {
	const t = 't' + n;
	for (const use of uses) {
		let q = p;
		try { q = use(p, t, n); p = use(q, t, n + 1); } catch (error) { trace += '[' + error.message + p.name + q.name + t + ']'; } finally { trace += ';'; }
	}
}
console.log(trace, p.name, p.v);
class Special { name = 'Special'; constructor(public code: i32, public message: string) {} }
const bad: ((e: Special) => void)[] = [e => { throw e; }, e => { trace = e.message; throw new Special(e.code + 1, e.message + '!'); }];
for (const f of bad) { const e = new Special(4, 'special'); try { f(e); } catch (error) { console.log(error.message, error.name, trace.length); } }`));

test('more arguments than a caller can lend', t => compare(t, `
type Many = (a: string, b: string, c: string, d: string, e: string, f: string, g: string, h: string, i: string) => string;
const one = 'one', two = 'two', three = 'three';
let calls = 0;
const list: Many[] = [
	(a, b, c, d, e, f, g, h, i) => { calls++; return a + b + c + d + e + f + g + h + i; },
	(a, b, c, d, e, f, g, h, i) => { calls++; return i; },
	(a, b, c, d, e, f, g) => { calls++; return g; },
	(a, b, c, d, e, f, g, h) => { calls++; g += h; return g + one + two + three; },
	(a, b, c, d, e, f, g, h, i) => { calls++; h = a; return h + i + one; },
];
for (let round = 0; round < 3; round++) for (const f of list) {
	const n = 'x' + round;
	console.log(f(n + 1, n + 2, n + 3, n + 4, n + 5, n + 6, n + 7, n + 8, n + 9), calls);
}`));

test('a method that is stored as a value reads this', t => compare(t, `
class Counter {
	total = 0;
	constructor(public name: string) {}
	run: (this: Counter, by: i32) => string = add;
}
function add(this: Counter, by: i32): string { this.total += by; return this.name + this.total; }
function reset(this: Counter, by: i32): string { this.total = by; return this.name; }
const counters = [new Counter('a'), new Counter('b')];
counters[1].run = reset;
for (let i = 0; i < 6; i++) for (const counter of counters) console.log(counter.run(i), counter.total);
counters[0].run = reset;
console.log(counters[0].run(70), counters[0].total);
type Shape = { size: i32; grow: (this: Shape, by: i32) => i32 };
const shapes: Shape[] = [{ size: 1, grow: by => by * 2 }, { size: 2, grow: function (this: Shape, by: i32): i32 { this.size += by; return this.size; } }];
for (let i = 0; i < 4; i++) for (const shape of shapes) console.log(shape.grow(i), shape.size);`));

test('exceptions pass through a call like through any other', t => compare(t, `
let trace = '';
type Step = (n: i32) => i32;
const steps: Step[] = [
	n => { trace += 'a'; if (n % 3 === 1) throw new Error('one ' + n); return n; },
	n => { try { trace += 'b'; if (n % 3 === 2) throw new Error('two ' + n); return n * 2; } finally { trace += 'f'; } },
	n => { try { return steps[0](n) + 1; } catch (error) { trace += error.message; return -1; } finally { trace += 'g'; } },
	n => { const inner = steps[1](n); trace += 'c'; return inner; },
];
let sum = 0;
function outer(n: i32): void {
	try { for (const step of steps) sum += step(n); }
	catch (error) { trace += '[' + error.message + ']'; }
	finally { trace += ';'; }
}
for (let n = 0; n < 7; n++) outer(n);
let escaped = '';
for (let n = 0; n < 4; n++) try { sum += steps[3](n); } catch (error) { escaped += error.message + ','; }
console.log(sum, trace, escaped);`));

test('an exception that nothing catches', t => compare(t, `
let seen = 0;
const steps: ((n: i32) => i32)[] = [n => { seen += n; return seen; }, n => { seen++; if (n === 2) throw new Error('stop'); return n; }];
function run(n: i32): void { for (const step of steps) console.log(step(n)); }
run(1);
run(2);`, (ir, failure) => {
	assert.ok(failure.pc > 0);
}, 'stop'));

test('a panic keeps the position of its instruction', t => compare(t, `
type Row = { v: i32 };
const rows: Row[] = [{ v: 4 }];
let calls = 0;
const reads: ((n: i32) => i32)[] = [n => { calls++; return rows[n].v; }];
function run(n: i32): i32 { let sum = 0; for (const read of reads) sum += read(n); return sum; }
console.log(run(0), calls);
try { console.log(run(1)); } catch { console.log('never'); }`, undefined, 'panic: index 1.0 outside sequence of length 1', ['4 1']));

test('a list of functions changes during its calls', t => compare(t, `
type Handler = (name: string) => void;
let handlers: Handler[] = [];
let log = '', current: Handler = name => { log += 'first ' + name + ';'; };
const once = (tag: string): void => {
	const self: Handler = name => { handlers = handlers.filter(entry => entry !== self); log += tag + name + handlers.length + ';'; };
	handlers.push(self);
};
once('a'); once('b');
handlers.push(name => { log += 'all' + handlers.length + ';'; handlers.length = 0; log += name + ';'; });
handlers.push(name => { log += 'after ' + name + ';'; });
for (let i = 0; i < 3; i++) { for (const handler of [...handlers]) handler('e' + i); once('c' + i); }
for (let i = 0; i < 3; i++) {
	const old = current;
	current = name => { log += i + name + ';'; current = old; old(name + '!'); };
	current('n' + i); current('m' + i);
}
console.log(log, handlers.length);`));

test('a function replaces the field that holds it', t => compare(t, `
type Act = (name: string) => string;
class Button {
	onPress: Act | null = null; presses: i32 = 0; label: string;
	constructor(label: string, public onHold: Act) { this.label = label; }
	press(): string { this.presses++; return this.onPress?.(this.label) ?? 'idle'; }
	hold(): string { return this.onHold(this.label + this.presses); }
}
const buttons: Button[] = [];
for (let i = 0; i < 3; i++) {
	const big = 'captured' + i;
	const b: Button = new Button('b' + i, name => { const was = b.label; b.onHold = other => { b.onHold = third => third + 'last' + big; return other + was + big; }; b.label = big; return name + was + big; });
	b.onPress = name => { b.onPress = null; b.label += '!'; const text = name + b.label + big; b.onPress = other => { b.onPress = null; return other + text; }; return text; };
	buttons.push(b);
}
for (let r = 0; r < 4; r++) for (const b of buttons) console.log(b.press(), b.hold(), b.label, b.presses);`));

test('recursion through function values reaches the depth limit', async t => {
	const program = depth => `
type Walk = (n: i32) => i32;
let calls = 0;
const walks: Walk[] = [];
walks.push(n => { calls++; return n === 0 ? 1 : walks[n % 2](n - 1) + 1; });
walks.push(n => { calls += 2; const next = walks[(n + 1) % 2]; return n === 0 ? 0 : next(n - 1) + 2; });
console.log(walks[0](5), calls);
console.log(walks[0](${depth}), calls);`;
	await compare(t, program(29), ir => assert.ok(count(ir, OPEN) >= 3));
	await compare(t, program(30));
	await compare(t, program(31), (ir, failure) => assert.ok(failure.pc > 0), 'call stack depth exceeds 32 frames', ['7 9']);
	await compare(t, program(32), undefined, 'call stack depth exceeds 32 frames', ['7 9']);
});

test('function values between two waits', t => compare(t, `
type Step = (n: i32) => i32;
let total = 0;
function bump(n: i32): i32 { total += n; return total; }
const steps: Step[] = [n => { total += n; return n * 2; }, n => bump(n) + bump(1), n => { if (n === 5) throw new Error('five'); return bump(n); }];
async function work(rounds: i32): Promise<i32> {
	let sum = 0;
	for (let i = 0; i < rounds; i++) {
		for (const step of steps) {
			try { sum += step(i); } catch (error) { sum += error.message.length; }
			if (i % 3 === 0) await Promise.resolve();
			sum += step(1);
		}
		sum += await Promise.resolve(steps[0](i));
		await null;
		sum += steps[1](i);
	}
	return sum;
}
async function side(): Promise<void> { for (let i = 0; i < 5; i++) { await null; total += 100; } }
const results = await Promise.all([work(7), work(4), side()]);
console.log(results[0], results[1], total);`));

test('an async function value uses the general call', t => compare(t, `
let total = 0;
const tasks: ((n: i32) => Promise<i32>)[] = [async n => { total += n; return total; }, async n => { await null; total *= 2; return total + n; }];
const plain: ((n: i32) => i32)[] = [n => { total += n; return total; }];
for (let i = 0; i < 4; i++) { for (const task of tasks) console.log(await task(i)); for (const f of plain) console.log(f(i)); }`));

test('garbage of a callback is collected while it runs', t => compare(t, `
class Node { next: Node | null = null; constructor(public v: i32) {} }
let made = 0;
type Make = (n: i32) => Node;
const makes: Make[] = [n => {
	const a = new Node(n), b = new Node(n + 1);
	a.next = b; b.next = a; made += 2;
	return a;
}, n => { const a = new Node(n); a.next = a; made++; return a; }];
let sum = 0;
for (let i = 0; i < 700; i++) for (const make of makes) { const node = make(i); sum += node.v + (node.next === null ? 0 : node.next.v); }
console.log(made, sum);`));

test('a function that a direct call enters as well', t => compare(t, `
let calls = 0;
function weigh(n: i32, scale: f32): f32 { calls++; return n * scale + calls; }
function name(n: i32, scale: f32): f32 { calls += n; return scale; }
type Weigh = (n: i32, scale: f32) => f32;
const list: Weigh[] = [weigh, name];
let sum: f32 = 0;
for (let i = 0; i < 12; i++) { for (const f of list) sum += f(i, 0.5); sum += weigh(i, 0.25) - name(i, 0.125); }
console.log(sum, calls);`));

test('generators callbacks and timers call function values', t => compare(t, `
type Step = (n: i32, tag: string) => string;
let total = 0;
const steps: Step[] = [(n, tag) => { total += n; return tag + n; }, (n, tag) => { total -= 1; return tag; }, (n, tag) => { if (n === 3) throw new Error(tag); return tag + total; }];
function* walk(limit: i32): Generator<string, void, void> {
	for (let i = 0; i < limit; i++) for (const step of steps) {
		let text = '';
		try { text = step(i, 'g'); } catch (error) { text = '!' + error.message; }
		yield text;
		text = step(1, text);
		yield text + '.';
	}
}
let log = '';
for (const text of walk(5)) log += text;
console.log(log, total);
class Tally { constructor(public step: Step) {} get text(): string { return this.step(2, 'got'); } set text(value: string) { this.step(4, value); } }
const tallies = steps.map(step => new Tally(step));
for (const tally of tallies) { log = tally.text; tally.text = log; console.log(log, tally.text, total); }
const orders: ((a: i32, b: i32) => i32)[] = [(a, b) => a - b, (a, b) => { total++; return b - a; }];
for (const order of orders) { const list = [5, 3, 9, 1, 7]; let best = list[0]; for (const n of list) if (order(best, n) > 0) best = n; console.log(best, list.map(n => order(n, 4)).join(), total); }
const all: Promise<string>[] = steps.map((step, i) => new Promise<string>((resolve, reject) => { try { resolve(step(i + 1, 'p')); } catch (error) { reject(error); } }));
for (const item of all) { try { console.log(await item); } catch (error) { console.log('rejected ' + error.message); } }
await new Promise<void>(resolve => { let left = 3; const id = setInterval(() => { console.log(steps[left % 2](left, 't'), total); if (--left === 0) { clearInterval(id); resolve(); } }, 1); });`));

test('lent arguments pass through several calls', t => compare(t, `
class Point { constructor(public v: i32, public name: string) {} }
type Use = (a: Point, b: Point, list: Point[]) => Point;
let trace = '';
const third: Use[] = [(a, b, list) => a, (a, b, list) => b, (a, b, list) => list[0], (a, b, list) => { list[0] = b; return a; }];
const second: Use[] = third.map((use): Use => (a, b, list) => { trace += a.name; return use(b, a, list); });
const first: Use[] = second.map((use): Use => (a, b, list) => { const kept = use(a, b, list); trace += kept.name + b.name; return kept === a ? b : kept; });
let last = new Point(0, 'z');
const list = [new Point(1, 'l')];
for (let i = 0; i < 6; i++) for (const use of first) { last = use(new Point(i, 'a' + i), last, list); last = use(last, last, list); }
console.log(trace, last.name, last.v, list[0].name);
function swap(use: Use, a: Point, b: Point): Point { a = use(b, a, [a]); b = use(a, b, [b]); return use(b, a, [b, a]); }
for (const use of third) console.log(swap(use, new Point(1, 'x'), new Point(2, 'y')).name);`));

test('functions that make and return functions', t => compare(t, `
type Get = () => i32;
type Make = (n: i32) => Get;
let made = 0;
const makes: Make[] = [n => { made++; return () => { n += made; return n; }; }, n => { const get: Get = () => n; made++; return get; }, n => makes[n % 2](n + 1)];
const gets: Get[] = [];
for (let i = 0; i < 4; i++) for (const make of makes) gets.push(make(i));
let line = '';
for (const get of gets) line += get() + ',';
for (const get of gets) line += get() + ',';
console.log(line, made, gets.length);
type Chain = (next: Chain | null, left: i32) => i32;
const chain: Chain = (next, left) => next === null || left === 0 ? left : next(next, left - 1) + 1;
console.log(chain(chain, 20), chain(null, 5));
let current: Get = () => 1;
for (let i = 0; i < 8; i++) { const before = current; current = () => { const v = before(); current = before; return v + i; }; }
console.log(current(), current(), current());`));

test('a call replaces the function that runs', t => compare(t, `
type Act = (name: string) => string;
class Slot { act: Act | null; constructor(public id: string) { this.act = name => { this.act = null; const own = this.id + name; this.id += '+'; return own; }; } }
const slots = [new Slot('a'), new Slot('b')];
let act: Act = name => { act = other => 'second' + other; return 'first' + name; };
console.log(act('x'), act('y'));
for (const slot of slots) { console.log(slot.act?.('1') ?? 'none', slot.act?.('2') ?? 'none', slot.id); slot.act = act; }
for (const slot of slots) console.log(slot.act!('3'));
const acts = new Map<string, Act>();
acts.set('k', name => { acts.delete('k'); return name + acts.size; });
acts.set('m', name => name);
for (const [key, run] of acts) console.log(key, run('v'));
console.log(acts.get('k')?.('w') ?? 'gone', acts.get('m')?.('w') ?? 'gone');`));

// The kept texts leave less and less room: for the result, for the work of
// the callee, for its arguments and for those of the caller.
for (const [kept, lines] of [[44, 6], [45, 4], [46, 1], [47, 1], [48, 1], [49, 0], [53, 0], [56, 0]]) {
	test(`text at the storage limit fails at the same instruction with ${kept} kept texts`, async t => {
		const source = `
type Use = (a: string, b: string, c: string, d: string) => string;
const list: string[] = [];
let held = 0;
function text(n: i32): string { let out = '' + n; while (out.length < 65000) out += out.length < 30000 ? out : 'x'.repeat(65000 - out.length); return out; }
const extra = text(1);
const uses: Use[] = [
	(a, b, c, d) => { held += a.length + d.length; return b; },
	(a, b, c, d) => { const e = c + 'z'; held += e.length + d.length; return extra; },
	(a, b, c, d) => { held++; return a + 'w'; },
	a => a, (a, b) => b,
];
// The compiler compares at most four known functions. These calls stay calls of a value.
uses.splice(3);
for (let i = 0; i < ${kept}; i++) list.push(text(i));
function run(): void {
	const a = list[0], b = list[1], c = list[2], d = list[3];
	let sum = 0;
	for (const use of uses) { sum += use(a, b, c, d).length; console.log(sum, held); }
	const kept: string[] = [];
	for (const use of uses) { kept.push(use(a, b, c, d)); console.log(kept.length, held); }
}
run();`;
		await compare(t, source, undefined, lines < 6 ? 'live string storage exceeds 4 MiB' : undefined, (await model(source)).slice(0, lines));
	});
}

// A function value holds texts of its own, and each frame counts its values again.
for (const [kept, lines] of [[35, 12], [39, 9], [41, 5], [43, 4]]) {
	test(`captured texts count at the storage limit with ${kept} kept texts`, async t => {
		const source = `
type Use = (a: string, b?: string) => string;
type Visit = (use: Use, a: string) => i32;
function text(n: i32): string { let out = '' + n; while (out.length < 60000) out += out.length < 30000 ? out : 'x'.repeat(60000 - out.length); return out; }
const list: string[] = [];
class Box { constructor(public use: Use, public tag: string) {} run(a: string): string { return this.use(a, this.tag); } }
function build(seed: i32): Use[] {
	const one = text(seed), two = text(seed + 1), three = text(seed + 2);
	let count = 0;
	return [(a, b) => { count++; return one; }, (a, b = three) => { count++; return b; }, (a, b) => { count += a.length; return a + (b ?? two).slice(0, 4000); }, (a, b) => { const c = one.slice(1) + count; count++; return c.length > 3 ? a : b ?? c; }];
}
const visits: Visit[] = [(use, a) => use(a).length, (use, a) => { const r = use(a, a); return r.length + use(r, a).length; }];
const uses = build(5);
uses.push(a => a);
uses.pop();
const boxes = uses.map(use => new Box(use, uses[0]('q')));
for (let i = 0; i < ${kept}; i++) list.push(text(i));
let total = 0;
function run(a: string, b: string): void {
	for (const use of uses) { total += use(a).length; console.log(total); total += use(a, b).length; console.log(total); }
	for (const box of boxes) { const r = box.run(a); total += r.length; console.log(total); try { total += box.run(r + 'z').length; } finally { console.log(total); } }
	for (const visit of visits) for (const use of uses) { total += visit(use, b); console.log(total); }
}
run(list[0], list[1]);`;
		await compare(t, source, undefined, 'live string storage exceeds 4 MiB', (await model(source)).slice(0, lines));
	});
}
