// SilicTS calls with a new list of arguments: f(...[a, b]) is the call f(a, b). Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareAll } from './compare-programs.mjs';

const compile = source => compileSource(source, { fileName: 'fixture.ts' });
const list = 'function list<T>(...v: T[]) { return v; }', halves = 'const halves = (v: readonly f32[]) => v.map(x => x / 2).join();';
const calls = [
	['new records and lists', `${list} const n: i64 = 5, a: i32 = 5, b: f64 = 2.5; const r = list(...[{ v: 1 }, { v: 0.5 }]), s = list(...[[1], [0.5]]), t = list(...[{ v: 1 }, { v: n }]), u = list(...[{ v: a }, { v: b }]);
		console.log(r[0].v / 2, r[1].v / 2, s[0][0] / 2, s[1][0] / 2, t[0].v + 9007199254740000, t[1].v + 1, u[0].v / 2, u[1].v / 2);`, '0.5 0.25 0.5 0.25 9007199254740001 6 2.5 1.25'],
	['new records of a constant list', `${list} const r = list(...[{ v: 1 }, { v: 0.5 }] as const), s = list(...[[1], [0.5]] as const); console.log(r[0].v / 2, r[1].v / 2, s[0][0] / 2, s[1][0] / 2);`, '0.5 0.25 0.5 0.25'],
	['numbers for one type parameter', `${list} ${halves} function lead<T>(a: T, ...v: T[]) { return [a, ...v]; } const x = 5, y = 0.5; console.log(halves(list(...[1, 2.5])), halves(list(...[1, 2.5] as const)), halves(list(...[x, y] as const)), halves(lead(1, ...[2.5, 3])), halves(list(1, ...[2.5], ...[3, 4.5])));`, '0.5,1.25 0.5,1.25 2.5,0.25 0.5,1.25,1.5 0.5,1.25,1.5,2.25'],
	['fixed parameters', `function f(n: f64, s: string) { return n / 2 + s; } function g(a = 1, b = 'x') { return a + b; } function h<T, U>(a: T, b: U) { return [a, b] as const; } type M = 0.5 | 5; function m(a: M, ...v: M[]) { return a / 2 + v.length + v[0] / 2; } const n: i32 = 5, r = h(...[1, 0.5] as const);
		console.log(f(...[n, 'a']), f(...[5, 'b'] as const), f(...(([5, 'c']) as const)), f(5, ...['d']), g(...[5, 'q']), g(...[7]), r[0] + r[1], m(...[0.5, 5] as const), m(...[5, 0.5]));`, '2.5a 2.5b 2.5c 2.5d 5q 7x 1.5 3.75 3.75'],
	['methods, classes and functions', `class P { constructor(readonly x: i32, readonly y: f64) {} add(a: f64, s: string) { return a / this.x + s; } } const p = new P(...[2, 1]), q = new P(...[1, 3] as const); function apply(f: (v: i32) => f64, n: i32) { return f(n) / 2; }
		console.log(p.x, p.y / 4, q.y / 4, p.add(...[5, 'x']), p['add'](...[5, 'y']), apply(...[v => v, 5]), Math.max(...[1.5, 2]), Math.min(...[3, 2.5] as const)); console.log(...[p.x, 2.5, 'z']);`, '2 0.25 0.75 2.5x 2.5y 2.5 2 2.5', '2 2.5 z'],
	['the order of the calls', `const log: string[] = []; const note = (n: i32) => { log.push(\`\${n}\`); return n; }; function sum(...v: i32[]) { return v.reduce((a, b) => a + b, 0); } console.log(sum(note(1), ...[note(2), sum(...[note(3), note(4)])], note(5)), log.join('')); let t = 0; for (let i = 0; i < 50; i++) t += sum(...[i, i + 1]); console.log(t);`, '15 12345', '2500'],
	['a rest parameter with a type for each value', `function f(...v: [i32, f64]) { return v[0] + v[1] / 2; } function g(a: f64, ...v: [i32, f64 | null, string]) { return a / 2 + v[0] + (v[1] ?? 1) / 2 + v[2]; } class A { constructor(...v: [i32, f64]) { console.log(v[0] + v[1] / 2); } } const n: i32 = 3;
		new A(3, 3); console.log(f(3, 3), f(n, n), f(...[3, 3]), g(1, 3, 3, 'x'), g(1, ...[3, null, 'y']));`, '4.5', '4.5 4.5 4.5 5x 4y'],
	['a script', { main: "import { run } from './lib.js'; console.log(run());", lib: "/** @param {number} a @param {string} s */ function g(a, s) { return a / 2 + s; }\nexport function run() { return g(...[5, 'q']) + g(.../** @type {const} */ ([7, 'r'])) + g(.../** @type {[number, string]} */ ([9, 's'])); }" }, '2.5q3.5r4.5s'],
];

test('a call with a new list agrees in Node, the interpreter and native code', { timeout: 600000 }, t => compareAll(t, calls));

test('the list costs nothing', () => {
	const f = 'function f(a: i32, s: string, ...v: f64[]) { return a + s + v.length; } const n: i32 = 4;';
	const direct = compile(`${f} console.log(f(n, 'a', 2.5, 3));`);
	for (const call of ["f(...[n, 'a', 2.5, 3])", "f(n, ...['a', 2.5], 3)", "f(...[n, 'a'], ...[2.5, 3])"])
		assert.equal(compile(`${f} console.log(${call});`).length, direct.length, call);
});

test('errors point at the value in the list', () => {
	assert.throws(() => compile("function f(a: i32, s: string) { return a + s; }\nf(...[1, 2]);"), /fixture\.ts:2:10: .*not assignable to parameter of type 'string'/);
	assert.throws(() => compile("function f(a: i32, s: string) { return a + s; }\nf(...[1]);"), /fixture\.ts:2:1: Expected 2 arguments, but got 1/);
	const values = Array.from({ length: 33 }, (_, i) => i).join();
	assert.throws(() => compile(`function f(...v: i32[]) { return v.length; } f(...[${values}]);`), /at most 32 arguments/);
});
