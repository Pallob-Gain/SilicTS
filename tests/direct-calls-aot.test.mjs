// SilicTS native calls between fixed functions. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compareTyped } from './typed-executors.mjs';

/** The output of the program in Node. */
function model(source) {
	const logs = [];
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } });
	runInNewContext(outputText, {
		console: { log: (...values) => logs.push(values.join(' ')) },
		i32: value => value | 0, u8: value => value & 255, f32: Math.fround, f64: value => value,
	});
	return logs;
}

/** Every call keeps its frame, so each program tests the call itself. */
const compare = (t, source, inspect = () => {}, trap = undefined, expected = undefined) =>
	compareTyped(t, { source, expandCalls: false }, expected ?? model(source), inspect, trap);

/** The native bodies by function number. */
const bodies = ir => new Map([...ir.matchAll(/^define internal i32 @uvm_aot_fn_(\d+)_body\(([^\n]*)\) \{\n([\s\S]*?)^\}/gm)]
	.map(([, id, parameters, text]) => [Number(id), { parameters, text }]));
const count = (text, name) => text.split(`@uvm_aot_${name}(`).length - 1;

/** Functions with scalars of each kind. `more` stands in the first statement of each one. */
const scalars = more => `
let total: i32 = 0, scale: f32 = 1.5, on = false, wide: f64 = 0.25, by: i32 = 3;
function add(n: i32): void { total += n${more}; }
function grow(n: i32, by32: f32): f32 { total += n${more}; scale += by32; return scale * by32; }
function flip(value: boolean, n: i32): boolean { total += n${more}; on = value !== on; return on; }
function sum(a: f64, b: f64): f64 { total += 9${more}; wide += a; return wide * b; }
function low(v: u8): u8 { total += v${more}; return u8(v ^ 129); }
function half(n: i32): i32 { total += n${more}; if (n < 3) return n; total -= 1; return n >> 1; }
let texts = '';
for (let i = 0; i < 40; i++) {
	add(i); by = (i & 3) + 1;
	const f = grow(i, 0.5), b = flip(i % 3 === 0, i), d = sum(0.5, i), v = low(u8(i));
	if (i % 10 === 9) texts += [f, b, d, v, half(i)].join(',') + ';';
}
console.log(total, scale, on, wide, texts);`;

test('scalar arguments and results stay native', t => compare(t, scalars(''), ir => {
	assert.equal(bodies(ir).size, 0, 'no function opens a frame');
	const forms = [...ir.matchAll(/^define internal ([^@\n]*) @uvm_aot_fn_\d+_bare\(/gm)].map(([, type]) => type);
	assert.deepEqual(forms.sort(), ['i32', '{ i32, double }', '{ i32, float }', '{ i32, i1 }', '{ i32, i32 }', '{ i32, i8 }']);
	assert.doesNotMatch(ir, /call [^@\n]*@uvm_aot_(?:open|prepare)_call\(/);
}));

// A division can fail, so its function needs the frame.
test('scalar arguments and results of a framed call stay native', t => {
	const source = scalars(' / by');
	return compare(t, source, ir => {
		const all = [...bodies(ir).values()];
		assert.equal(all.length, 6);
		for (const { text } of all) {
			assert.equal(count(text, 'enter_scalars') + count(text, 'enter') + count(text, 'return_scalar_counted'), 0);
		}
		assert.ok(all.some(({ parameters }) => /ptr %position, i32 %input_\d+, float %input_\d+, ptr %returned$/.test(parameters)));
		assert.ok(count(ir, 'open_call') >= 6 && count(ir, 'prepare_call') === 1, 'one declaration, no general call');
	}, undefined, model(source.replace(/\+= (\w+) \/ by/g, '+= Math.trunc($1 / by)')));
});

test('a call without a scalar delivers the value of the runtime', t => compare(t, `
class Point { x: i32; y: i32; constructor(x: i32, y: i32) { this.x = x; this.y = y; } }
let made = 0;
function point(n: i32): Point { made++; return new Point(n, n * 2); }
function maybe(n: i32): i32 | null { made++; return n % 3 === 0 ? null : n * 2; }
function name(n: i32, text: string): string { made++; return text + ':' + n; }
function pick(list: Point[], n: i32): Point { made++; return list[n % list.length]; }
function same(p: Point): Point { made++; return p; }
const list: Point[] = [];
let sum = 0, text = '';
for (let i = 0; i < 30; i++) {
	const p = point(i);
	list.push(p);
	sum += same(pick(list, i * 7)).y + (maybe(i) ?? 100) + p.x;
	text = name(i, i % 5 === 0 ? 'n' : text);
}
console.log(made, sum, text, list.length);`));

test('errors leave a native call like any other call', t => compare(t, `
let steps = 0;
function check(n: i32): i32 { steps++; if (n % 4 === 3) throw new Error('bad ' + n); return n * 2; }
function deeper(n: i32): i32 { steps += 10; const v = check(n) + 1; steps += 100; return v; }
function safe(n: i32): i32 { try { return deeper(n); } catch (error) { steps += 1000; return error.message.length; } finally { steps += 10000; } }
function noisy(n: i32): void { if (n > 5) throw new Error('high'); steps += n; }
let out = '';
for (let i = 0; i < 12; i++) {
	out += safe(i) + ',';
	try { noisy(i); out += deeper(i) + ';'; } catch (error) { out += error.message + ';'; }
}
console.log(steps, out);`));

test('arguments keep their owners and their types', t => compare(t, `
type Row = { v: i32; tag: string };
let seen = 0;
function change(n: i32, by: i32): i32 { n += by; seen += n; by = n * 2; return n + by; }
function read(row: Row, n: i32): i32 { seen++; return row.v * n + row.tag.length; }
function store(rows: Row[], row: Row): void { seen++; rows.push(row); }
function text(a: string, b: string, n: i32): i32 { seen += a.length; return b.length * n; }
function choose(on: boolean, a: Row, b: Row): Row { seen++; return on ? a : b; }
function join(...parts: i32[]): i32 { seen++; return parts.length; }
function fallback(n: i32, by: i32 = 3, more?: i32): i32 { seen += by; return n + by + (more ?? 7); }
const rows: Row[] = [];
let sum = 0;
for (let i = 0; i < 25; i++) {
	const row: Row = { v: i, tag: 'r' + i };
	store(rows, row);
	const mixed: i32 | string = i % 2 === 0 ? i : 'odd' + i;
	sum += read(row, i) + change(i, 2) + change(sum & 15, i) + text(row.tag, 'abc' + i, i);
	sum += typeof mixed === 'string' ? text(mixed, mixed, 1) : change(mixed, mixed);
	sum += choose(i % 3 === 0, row, rows[0]).v + join(i, 2, 3) + fallback(i) + fallback(i, 4) + fallback(i, 5, i);
}
console.log(seen, sum, rows.length, rows[24].tag);`));

test('a long callee and its caller keep one count', t => compare(t, `
let total = 0;
function loop(n: i32): i32 { let sum = 0; for (let i = 0; i < n; i++) { sum += i % 7; total ^= sum; } return sum; }
function twice(n: i32): i32 { return loop(n) + loop(n + 1); }
let all = 0;
for (let i = 0; i < 60; i++) all += twice(i * 9);
console.log(total, all);`));

test('a function is both called and passed on', t => compare(t, `
let calls = 0;
function weigh(n: i32): i32 { calls++; return n * 3 + calls; }
function log(n: i32): void { calls += n; }
function run(f: (n: i32) => i32, n: i32): i32 { calls += 100; return f(n) + weigh(n); }
const list: i32[] = [4, 5, 6];
let sum = 0;
for (let i = 0; i < 10; i++) { sum += run(weigh, i) + weigh(i); log(i); }
list.forEach(log);
const mapped = list.map(weigh);
console.log(calls, sum, mapped.join(' '));`));

test('calls between two waits', t => compare(t, `
let total = 0;
function step(n: i32, by: f32): f32 { total += n; return by * 2; }
function mark(): void { total += 1; }
async function work(n: i32): Promise<f32> {
	let sum: f32 = 0;
	for (let i = 0; i < n; i++) {
		sum += step(i, 0.25 + i);
		if (i % 4 === 1) await Promise.resolve();
		mark();
		sum += step(i, sum);
		sum = sum > 1000 ? 1 : sum;
	}
	return sum;
}
console.log(await work(9), await work(14), total);`, undefined, undefined, ['544.5 1 277']));

for (const depth of [29, 30, 31, 32]) {
	test(`recursion to depth ${depth}`, t => {
		const source = `
let total = 0;
function down(n: i32, at: i32): i32 { total += at; return n < 2 ? at : down(n - 1, at + 1) + 1; }
console.log(down(3, 1));
console.log(down(${depth}, 1));`;
		return compare(t, source, undefined, depth > 31 ? 'call stack depth exceeds 32 frames' : undefined, depth > 31 ? ['5'] : undefined);
	});
}
