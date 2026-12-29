// SilicTS functions that a list lends to a call. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareAll } from './compare-programs.mjs';
import { compareTyped } from './typed-executors.mjs';

/** The definitions of the program, each with the position of each helper call. */
const functions = ir => ir.split(/^(?=define )/m).slice(1).map(text => ({
	text, at: name => [...text.matchAll(new RegExp(`call [^@\\n]*@uvm_aot_${name}\\(`, 'g'))].map(match => match.index),
}));
const count = (ir, name) => functions(ir).reduce((sum, { at }) => sum + at(name).length, 0);

const programs = [
	['lists of functions in a loop', `
let total = 0, gain = 3;
const steps: ((n: i32) => i32)[] = [n => n * gain, n => n + 2, n => { total += n; return n ^ 5; }];
function run(count: i32): i32 { let v = 1; for (let i = 0; i < count; i++) { v = steps[i % 3](v) & 0xffff; if (i % 5 === 0) gain = (gain * 3 + 1) % 11; } return v; }
console.log(run(40), total, gain); console.log(run(7), total, gain);`, '51602 284380 6', '333 284494 3'],
	['the function changes its list', `
let hits = 0;
const list: ((n: i32) => i32)[] = [];
const other = (n: i32): i32 => { hits += 100; return n + 1; };
list.push(n => { hits++; list[0] = other; return n * 2; }, n => { hits += 10; list.push(other); return n - 1; });
for (let i = 0; i < 7; i++) { const at = i % list.length; console.log(i, list[at](i), hits, list.length); }`, '0 0 1 2', '1 0 11 3', '2 3 111 3', '3 4 211 3', '4 3 221 4', '5 4 231 5', '6 5 241 6'],
	['one function in a name and two calls', `
let hits = 0; const list = [(n: i32): i32 => { hits++; return n + hits; }, (n: i32): i32 => { hits += 2; list.pop(); list.push(list[0]); return n * hits; }];
for (let i = 0; i < 4; i++) { const f = list[i % 2]; const a = f(i), b = f(a); console.log(a, b, hits, f === list[0], list.length); }`, '1 3 2 true 2', '4 24 6 false 2', '9 17 8 true 2', '12 22 10 true 2'],
	['arguments that change the list', `
let log = '';
const list: ((n: i32) => string)[] = [n => 'a' + n, n => 'b' + n, n => 'c' + n];
function swap(i: i32): i32 { const old = list[i]; list[i] = list[(i + 1) % list.length]; log += old(i) + ';'; return i + 1; }
for (let i = 0; i < 6; i++) { console.log(list[i % 3](swap(i % 3)), log.length); }
console.log(log);`, 'a1 3', 'b2 6', 'c3 9', 'b1 12', 'c2 15', 'b3 18', 'a0;b1;c2;b0;c1;b2;'],
	['many functions', `
let kept = 0; const ops: ((a: i32, b: i32) => i32)[] = [(a, b) => a + b, (a, b) => a - b, (a, b) => a * b, (a, b) => a ^ b, (a, b) => a | b, (a, b) => { kept += a; return b; }, (a, b) => a & b, (a, b) => b - a];
let v = 7; for (let i = 0; i < 30; i++) { v = ops[(i * 5) % ops.length](v, i) & 0xfff; } console.log(v, kept);`, '3456 100'],
	['functions with owners in their variables', `
interface Point { x: i32; t: string; }
function make(p: Point, names: string[]): (n: i32) => string { return n => { p.x += n; names.push(p.t + p.x); return names.join(); }; }
const list = [make({ x: 1, t: 'p' }, []), make({ x: 5, t: 'q' }, ['z'])];
for (let i = 0; i < 6; i++) { const text = list[i & 1](i); console.log(text); if (i === 3) list[1] = make({ x: 0, t: 'new' }, []); }`, 'p1', 'z,q6', 'p1,p3', 'z,q6,q9', 'p1,p3,p7', 'new5'],
	['missing functions', `
const list: (((n: i32) => i32) | undefined)[] = [n => n + 1, undefined, n => n * 3];
let sum = 0; for (let i = 0; i < 9; i++) { const f = list[i % 3]; if (f) sum += f(i); else sum -= 100; sum += list[(i + 1) % 3]?.(i) ?? 7; } console.log(sum);`, '-168'],
	['errors in the function', `
let tries = 0;
const list: ((n: i32) => i32)[] = [n => { tries++; if (n % 3 === 0) throw new Error('three ' + n); return n; }, n => { tries += 10; return 0 - n; }];
for (let i = 0; i < 8; i++) { try { console.log(list[i % 2](i), tries); } catch (e) { list[0] = list[1]; console.log(e.message, list[0](i)); } finally { if (i === 5) list[0] = n => n + 1000; } }`, 'three 0 0', '-1 21', '-2 31', '-3 41', '-4 51', '-5 61', '1006 61', '-7 71'],
	['loops in loops', `
let total = 0; const a = [(n: i32): i32 => n + 1, (n: i32): i32 => { total += n; return n; }], b = [(n: i32): i32 => n * 2, (n: i32): i32 => { total -= n; return n + 3; }];
for (let i = 0; i < 5; i++) { let v = i; for (let k = 0; k < 6; k++) { v = a[(i + k) & 1](v); v = b[k & 1](v) % 97; const t = a[0]; a[0] = a[1]; a[1] = t; } console.log(v, total); }`, '42 -57', '29 -38', '58 -123', '45 -90', '74 -203'],
	['methods and records of functions', `
class Machine { state = 0; count = 0; table: ((n: i32) => i32)[] = []; setup(): void { this.table = [n => { this.count++; return n % 2; }, n => { this.count += n; return 0; }]; }
	run(n: i32): i32 { for (let i = 0; i < n; i++) this.state = this.table[this.state](i); return this.count; } }
const m = new Machine(); m.setup(); console.log(m.run(20), m.state); m.table = [m.table[0], n => { m.count = 0; return 1; }]; console.log(m.run(9), m.state, m.count);
const rows = [{ go: (n: i32): i32 => n + 1, k: 1 }, { go: (n: i32): i32 => n * m.count, k: 2 }]; let r = 1; for (let i = 0; i < 8; i++) { r += rows[i & 1].go(rows[i & 1].k + r) % 13; m.count += r; } console.log(r, m.count);`, '101 1', '0 1 0', '24 158'],
	['results that are texts and records', `
let made = 0; const list = [(n: i32): string => { made++; return 'n' + n; }, (n: i32): string => \`m\${made}:\${n}\`]; let text = '';
for (let i = 0; i < 9; i++) { const s = list[i & 1](i); text = text.length > 20 ? s : text + s; } console.log(text, made);
const makers = [(n: i32) => ({ x: n, y: made }), (n: i32) => ({ x: made, y: n })]; let last = makers[0](1); for (let i = 0; i < 7; i++) { const p = makers[i & 1](i + last.x); last = p; made += p.y; } console.log(last.x, last.y, made);`, 'n8 5', '84 111 222'],
	['a list that a name shares', `
let hits = 0; const list = [(n: i32): i32 => { hits++; return n; }, (n: i32): i32 => { hits += 5; return n + 1; }]; let same = list;
function turn(i: i32): i32 { const f = same[i & 1]; if (i === 3) same = [f, list[0]]; if (i === 5) { list.length = 0; same = [f, f]; } return f(i); }
for (let i = 0; i < 9; i++) console.log(turn(i), hits, list.length, same.length);`, '0 1 2 2', '2 6 2 2', '2 7 2 2', '4 12 2 2', '5 17 2 2', '5 18 0 2', '6 19 0 2', '7 20 0 2', '8 21 0 2'],
	['a test of the function itself', `
const inc = (n: i32): i32 => n + 1, dec = (n: i32): i32 => n - 1; const list = [inc, dec, inc]; let v = 0, ups = 0;
for (let i = 0; i < 12; i++) { const f = list[i % 3]; if (f === inc) ups++; v = f(v); if (f === dec) v *= 2; } console.log(v, ups);`, '15 8'],
];
test('a call of an element works like a call of a copy', { timeout: 900000 }, t => compareAll(t, programs));

test('an index past the end stops at the read', { timeout: 120000 }, t => compareTyped(t, `
const list = [(n: i32): i32 => n, (n: i32): i32 => n + 1]; let i = 0;
while (true) { console.log(list[i](i)); i++; }`, ['0', '2'], ir => assert.equal(count(ir, 'list_function'), 1),
'panic: index 2.0 outside sequence of length 2'));

test('a choice between known functions takes nothing from the list', { timeout: 300000 }, t => compareTyped(t, `
let total = 0, gain = 3;
const steps: ((n: i32) => i32)[] = [n => n * gain, n => n + 2, n => { total += n; return n ^ 5; }];
function run(count: i32): i32 { let v = 1; for (let i = 0; i < count; i++) v = steps[i % 3](v) & 0xffff; return v; }
console.log(run(40), total);`, ['33868 147987'], ir => {
	const { text, at } = functions(ir).find(({ text }) => text.includes('call ptr @uvm_aot_open_closure('));
	assert.equal(at('list_function').length, 1);
	assert.equal(at('list_capture').length, 2, 'one for each captured variable');
	assert.equal(at('closure_capture').length, 0);
	// The other calls belong to an element that is no function, to a wrong guess and to the general call.
	const label = index => text.slice(0, index).match(/^(?!spill)[\w.]+:(?=\n)/gm).at(-1);
	for (const index of at('closure_function')) assert.match(label(index), /^ask_register_/);
	assert.deepEqual(at('seq_get_open').map(label).map(name => name.replace(/\d+/, '')), ['take_:']);
	assert.deepEqual(at('seq_get').map(label).map(name => name.replace(/\d+/, '')), ['own_function_:']);
}));

// Each of these programs changes the list or needs the function after the call.
test('a function that something else can remove or read gets an owner', { timeout: 300000 }, async t => {
	for (const [step, ...lines] of [
		['const f = list[i & 1]; list.push(f); sum += f(i);', '12 7 7'],
		['const f = list[i & 1]; list[0] = list[1]; sum += f(i);', '14 9 2'],
		['const f = list[i & 1]; sum += f(i); if (f === list[0]) sum++;', '15 7 2'],
	]) await compareTyped(t, `
let hits = 0, sum = 0;
const list: ((n: i32) => i32)[] = [n => { hits++; return n; }, n => { hits += 1; hits++; return n - 1 + 2; }];
for (let i = 0; i < 5; i++) { ${step} }
console.log(sum, hits, list.length);`, lines, ir => assert.equal(count(ir, 'list_function'), 0, step));
});
