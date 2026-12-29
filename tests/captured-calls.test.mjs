// SilicTS calls that pass the captured variables of a function. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
import { compareAll } from './compare-programs.mjs';
import { instructionOffset } from './package-sections.mjs';

// All expected values come from Node.

// The inner run has its own variables. The outer one does not lose its values.
test('a member can run the function around it again', t => compareAll(t, [
	['a method in a loop', `
let turns = 0;
const more = (): boolean => { turns++; return turns < 3; };
const f = (n: i32): i32 => {
	let c = 0;
	do { c++; const o = { go(): i32 { return f(n - 1); } }; if (n > 5) c += o.go(); c += 3; } while (more());
	return c;
};
console.log(f(1));`, '12'],
	['a method in a branch', `
const f = (n: i32): i32 => {
	let c = 1;
	if (n > 0) { const o = { go(): i32 { return f(n - 1); } }; c += o.go(); }
	return c;
};
console.log(f(2));`, '3'],
	['a declared function', `
function f(n: i32): i32 {
	let c = 1;
	if (n > 0) { const o = { go(): i32 { return f(n - 1); } }; c += o.go(); }
	return c;
}
console.log(f(2));`, '3'],
	['a class', `
const f = (n: i32): i32 => {
	let c = 1;
	if (n > 0) { class O { go(): i32 { return f(n - 1); } } c += new O().go(); }
	return c;
};
console.log(f(2));`, '3'],
	['a static method', `
const f = (n: i32): i32 => {
	let c = 1;
	if (n > 0) { class O { static go(): i32 { return f(n - 1); } } c += O.go(); }
	return c;
};
console.log(f(2));`, '3'],
	['a constructor', `
const f = (n: i32): i32 => {
	let c = 1;
	if (n > 0) { class O { v: i32; constructor() { this.v = f(n - 1); } } c += new O().v; }
	return c;
};
console.log(f(2));`, '3'],
	['a field', `
const f = (n: i32): i32 => {
	let c = 1;
	if (n > 0) { class O { v: i32 = f(n - 1); } c += new O().v; }
	return c;
};
console.log(f(2));`, '3'],
	['a static field', `
const f = (n: i32): i32 => {
	let c = 1;
	if (n > 0) { class O { static v: i32 = f(n - 1); } c += O.v; }
	return c;
};
console.log(f(2));`, '3'],
	['a static block', `
const f = (n: i32): i32 => {
	let c = 1;
	if (n > 0) { class O { static v: i32 = 0; static { O.v = f(n - 1); } } c += O.v; }
	return c;
};
console.log(f(2));`, '3'],
	['a default parameter', `
const f = (n: i32): i32 => {
	let c = 1;
	if (n > 0) { const o = { go(q: i32 = f(n - 1)): i32 { return q; } }; c += o.go(); }
	return c;
};
console.log(f(2));`, '3'],
	['a loop', `
const f = (n: i32): i32 => {
	let c = 1;
	for (let i = 0; i < n; i++) { const o = { go(): i32 { return f(i); } }; c += o.go(); }
	return c;
};
console.log(f(3));`, '8'],
	['an arrow function behind the method', `
const f = (n: i32): i32 => {
	let c = 1;
	if (n > 0) { const go = (): i32 => { c++; return f(n - 1); }; const o = { go(): i32 { return go(); } }; c += o.go() + c; }
	return c;
};
console.log(f(3));`, '10'],
	['two functions', `
const g = (n: i32): i32 => { let d = 2; if (n > 0) { const o = { go(): i32 { return f(n - 1); } }; d += o.go(); } return d; };
const f = (n: i32): i32 => {
	let c = 1;
	if (n > 0) { const o = { go(): i32 { return g(n - 1); } }; c += o.go(); }
	return c;
};
console.log(f(3));`, '6'],
	['a method and an accessor', `
const even = (n: i32): i32 => { let seen = n; if (n > 0) { const o = { next(): i32 { return odd(n - 1); } }; seen += o.next(); } return seen; };
const odd = (n: i32): i32 => { let seen = 100; if (n > 0) { class Next { get value(): i32 { return even(n - 1); } } seen += new Next().value; } return seen; };
console.log(even(4), odd(3));`, '206 202'],
	['a method of the same class', `
class N {
	constructor(public next: N | null, public v: i32) {}
	total(): i32 { let s = this.v; const n = this.next; if (n) { const view = { get rest(): i32 { return n.total(); } }; s += view.rest; } return s; }
}
console.log(new N(new N(null, 2), 1).total());`, '3'],
	['a static method', `
class N {
	static total(n: i32): i32 { let s = n; if (n > 0) { const view = { get rest(): i32 { return N.total(n - 1); } }; s += view.rest; } return s; }
}
console.log(N.total(4));`, '10'],
	['an accessor', `
class N {
	constructor(public next: N | null, public v: i32) {}
	get total(): i32 { let s = this.v; const n = this.next; if (n) { const view = { get rest(): i32 { return n.total; } }; s += view.rest; } return s; }
}
console.log(new N(new N(null, 2), 1).total);`, '3'],
	['an async function', `
const f = async (n: i32): Promise<i32> => {
	let c = 1;
	if (n > 0) { const o = { async go(): Promise<i32> { return await f(n - 1); } }; c += await o.go(); }
	return c;
};
console.log(await f(2));`, '3'],
	['classes of a loop', `
let sum = 0;
for (let i = 0; i < 3; i++) {
	const step = (k: i32): i32 => { sum += k; return i + k; };
	class Turn { at: i32 = step(1); go(): i32 { return step(this.at) + i; } }
	const twice = { go(): i32 { return new Turn().go() + step(0); } };
	sum += twice.go();
}
console.log(sum);`, '15'],
]));

test('members share the constants of the functions that they call', t => compareAll(t, [
	['a method', `
const st = { v: 0 };
const g = (): i32 => { st.v++; return st.v; };
class A { m(): i32 { return g(); } }
console.log(new A().m());`, '1'],
	['an instance', `
class Box { v: i32 = 0; }
const st = new Box();
const g = (): i32 => { st.v++; return st.v; };
class A { m(): i32 { return g(); } }
console.log(new A().m());`, '1'],
	['an object', `
const st = { v: 0 };
const g = (): i32 => { st.v++; return st.v; };
const a = { m(): i32 { return g(); } };
console.log(a.m());`, '1'],
	['an accessor', `
const st = { v: 0 };
const g = (): i32 => { st.v++; return st.v; };
class A { get m(): i32 { return g(); } }
console.log(new A().m);`, '1'],
	['a constructor', `
const st = { v: 0 };
const g = (): i32 => { st.v++; return st.v; };
class A { m: i32; constructor() { this.m = g(); } }
console.log(new A().m);`, '1'],
	['a field', `
const st = { v: 0 };
const g = (): i32 => { st.v++; return st.v; };
class A { m: i32 = g(); }
console.log(new A().m);`, '1'],
	['a static method', `
const st = { v: 0 };
const g = (): i32 => { st.v++; return st.v; };
class A { static m(): i32 { return g(); } }
console.log(A.m());`, '1'],
	['a static field', `
const st = { v: 0 };
const g = (): i32 => { st.v++; return st.v; };
class A { static m: i32 = g(); }
console.log(A.m);`, '1'],
	['a number of a function', `
function f(n: i32): i32 {
	const x = n * 2;
	const g = (): i32 => x + 1;
	const o = { m(): i32 { return g(); } };
	return o.m();
}
console.log(f(3));`, '7'],
	['a boolean of a function', `
function f(n: i32): boolean {
	const x = n > 2;
	const g = (): boolean => !x;
	const o = { m(): boolean { return g(); } };
	return o.m();
}
console.log(f(3));`, 'false'],
	['two calls', `
function f(n: i32): i32 {
	const x = n * 2;
	const h = (): i32 => x + 1;
	const g = (): i32 => h() + 1;
	const o = { m(): i32 { return g(); } };
	return o.m();
}
console.log(f(3));`, '8'],
	['a function that exists before the constant', `
function f(n: i32): i32 {
	const x = n * 2;
	const h = (): i32 => x + 1;
	function g(): i32 { return h() + 1; }
	const k = (): i32 => g() + h();
	return g() + k();
}
console.log(f(3));`, '23'],
	['closures of a function', `
function f(n: i32): string {
	const list: (() => i32)[] = [];
	const run = (): i32 => { let s = 0; for (const x of list) s += x(); return s; };
	const st = n * 2;
	const g = (): i32 => st + 1;
	const h = (): i32 => g();
	list.push(h, () => g());
	const o = { m(): i32 { return g(); } };
	return run() + ' ' + o.m();
}
console.log(f(1));`, '6 3'],
	['closures of a module', `
const list: (() => i32)[] = [];
const st = { v: 2 };
const g = (): i32 => st.v++;
const h = (): i32 => g();
list.push(h, () => g());
function k(): i32 { return g() + 1; }
class K { x: i32 = g(); static y: i32 = 1; m(): i32 { return k(); } }
console.log(list.map(x => x()).join(), k(), new K().m(), st.v);`, '2,3 5 7 7'],
]));

test('a call without room for the variables uses the object of the function', t => compareAll(t, [
	['a constant', `
let v0 = 0, v1 = 0, v2 = 0, v3 = 0, v4 = 0, v5 = 0, v6 = 0, v7 = 0, v8 = 0, v9 = 0, v10 = 0, v11 = 0, v12 = 0, v13 = 0, v14 = 0, v15 = 0, v16 = 0, v17 = 0, v18 = 0, v19 = 0, v20 = 0, v21 = 0, v22 = 0, v23 = 0, v24 = 0, v25 = 0, v26 = 0, v27 = 0, v28 = 0, v29 = 0, v30 = 0, v31 = 0, v32 = 0;
const p = (): i32 => { v0++; v1++; v2++; v3++; v4++; v5++; v6++; v7++; v8++; v9++; v10++; v11++; v12++; v13++; v14++; v15++; v16++; return v0; };
const q = (): i32 => { v17++; v18++; v19++; v20++; v21++; v22++; v23++; v24++; v25++; v26++; v27++; v28++; v29++; v30++; v31++; v32++; return v17; };
const all = (): i32 => p() + q();
console.log(all());`, '2'],
	['a class', `
let v0 = 0, v1 = 0, v2 = 0, v3 = 0, v4 = 0, v5 = 0, v6 = 0, v7 = 0, v8 = 0, v9 = 0, v10 = 0, v11 = 0, v12 = 0, v13 = 0, v14 = 0, v15 = 0, v16 = 0, v17 = 0, v18 = 0, v19 = 0, v20 = 0, v21 = 0, v22 = 0, v23 = 0, v24 = 0, v25 = 0, v26 = 0, v27 = 0, v28 = 0, v29 = 0, v30 = 0, v31 = 0, v32 = 0;
const p = (): i32 => { v0++; v1++; v2++; v3++; v4++; v5++; v6++; v7++; v8++; v9++; v10++; v11++; v12++; v13++; v14++; v15++; v16++; return v0; };
const q = (): i32 => { v17++; v18++; v19++; v20++; v21++; v22++; v23++; v24++; v25++; v26++; v27++; v28++; v29++; v30++; v31++; v32++; return v17; };
class A { all(): i32 { return p() + q(); } }
console.log(new A().all());`, '2'],
	['parameters', `
let v0 = 0, v1 = 0, v2 = 0, v3 = 0, v4 = 0, v5 = 0, v6 = 0, v7 = 0, v8 = 0, v9 = 0, v10 = 0, v11 = 0, v12 = 0, v13 = 0, v14 = 0, v15 = 0, v16 = 0, v17 = 0, v18 = 0, v19 = 0, v20 = 0, v21 = 0, v22 = 0, v23 = 0, v24 = 0, v25 = 0, v26 = 0, v27 = 0, v28 = 0, v29 = 0, v30 = 0;
const p = (): i32 => { v0++; v1++; v2++; v3++; v4++; v5++; v6++; v7++; v8++; v9++; v10++; v11++; v12++; v13++; v14++; v15++; v16++; return v0; };
const q = (): i32 => { v17++; v18++; v19++; v20++; v21++; v22++; v23++; v24++; v25++; v26++; v27++; v28++; v29++; v30++; return v17; };
const all = (a: i32, b: i32): i32 => p() + q() + a + b;
console.log(all(1, 2), all(3, 4));`, '5 11'],
]));

test('an async, stored or local function also gives up such a call', t => compareAll(t, [
	['an async function', `
let v0 = 0, v1 = 0, v2 = 0, v3 = 0, v4 = 0, v5 = 0, v6 = 0, v7 = 0, v8 = 0, v9 = 0, v10 = 0, v11 = 0, v12 = 0, v13 = 0, v14 = 0, v15 = 0, v16 = 0, v17 = 0, v18 = 0, v19 = 0, v20 = 0, v21 = 0, v22 = 0, v23 = 0, v24 = 0, v25 = 0, v26 = 0, v27 = 0, v28 = 0, v29 = 0, v30 = 0, v31 = 0, v32 = 0;
const p = async (): Promise<i32> => { v0++; v1++; v2++; v3++; v4++; v5++; v6++; v7++; v8++; v9++; v10++; v11++; v12++; v13++; v14++; v15++; v16++; return v0; };
const q = (): i32 => { v17++; v18++; v19++; v20++; v21++; v22++; v23++; v24++; v25++; v26++; v27++; v28++; v29++; v30++; v31++; v32++; return v17; };
const all = async (): Promise<i32> => await p() + q();
console.log(await all());`, '2'],
	['a stored function', `
let v0 = 0, v1 = 0, v2 = 0, v3 = 0, v4 = 0, v5 = 0, v6 = 0, v7 = 0, v8 = 0, v9 = 0, v10 = 0, v11 = 0, v12 = 0, v13 = 0, v14 = 0, v15 = 0, v16 = 0, v17 = 0, v18 = 0, v19 = 0, v20 = 0, v21 = 0, v22 = 0, v23 = 0, v24 = 0, v25 = 0, v26 = 0, v27 = 0, v28 = 0, v29 = 0, v30 = 0, v31 = 0, v32 = 0;
const p = (): i32 => { v0++; v1++; v2++; v3++; v4++; v5++; v6++; v7++; v8++; v9++; v10++; v11++; v12++; v13++; v14++; v15++; v16++; return v0; };
const q = (): i32 => { v17++; v18++; v19++; v20++; v21++; v22++; v23++; v24++; v25++; v26++; v27++; v28++; v29++; v30++; v31++; v32++; return v17; };
const list: (() => i32)[] = [];
list.push(() => p() + q());
console.log(list[0]());`, '2'],
	['local functions', `
function run(): i32 {
let v0 = 0, v1 = 0, v2 = 0, v3 = 0, v4 = 0, v5 = 0, v6 = 0, v7 = 0, v8 = 0, v9 = 0, v10 = 0, v11 = 0, v12 = 0, v13 = 0, v14 = 0, v15 = 0, v16 = 0, v17 = 0, v18 = 0, v19 = 0, v20 = 0, v21 = 0, v22 = 0, v23 = 0, v24 = 0, v25 = 0, v26 = 0, v27 = 0, v28 = 0, v29 = 0, v30 = 0, v31 = 0, v32 = 0;
const p = (): i32 => { v0++; v1++; v2++; v3++; v4++; v5++; v6++; v7++; v8++; v9++; v10++; v11++; v12++; v13++; v14++; v15++; v16++; return v0; };
const q = (): i32 => { v17++; v18++; v19++; v20++; v21++; v22++; v23++; v24++; v25++; v26++; v27++; v28++; v29++; v30++; v31++; v32++; return v17; };
const all = (): i32 => p() + q();
return all();
}
console.log(run());`, '2'],
]));

test('code that nothing reaches needs no variables', t => compareAll(t, [
	['a function', `
function outer(p: i32): i32 {
	let v = p;
	function f(q: i32): i32 { function unused(): i32 { return v; } return q; }
	return f(11) + v;
}
console.log(outer(1));`, '12'],
	['an arrow function', `
class A {
	m(): i32 { let v = 5; const f = (q: i32): i32 => { function unused(): i32 { return v; } return q; }; return f(1) + v; }
}
console.log(new A().m());`, '6'],
	['a call', `
function outer(p: i32): i32 {
	let v = p;
	const g = (): i32 => v;
	function f(q: i32): i32 { function unused(): i32 { return g(); } return q; }
	return f(11) + v + g();
}
console.log(outer(1));`, '13'],
	['a method', `
const o = { m(): i32 { let v = 5; const f = (q: i32): i32 => { function unused(): i32 { return v; } return q; }; return f(1) + v; } };
console.log(o.m());`, '6'],
	['a variable of the module', `
let g0 = 5;
function f(): i32 { function unused(): i32 { return g0; } return 1; }
console.log(f());`, '1'],
	['a branch that never runs', `
let v = 0; if (v === 1) { const o = { m(): i32 { function dead(): i32 { return v; } return 1; } }; v += o.m(); } console.log(v);`, '0'],
	['a branch that runs', `
let v = 0; if (v === 0) { const o = { m(): i32 { function dead(): i32 { return v; } return 1; } }; v += o.m(); } console.log(v);`, '1'],
	['unused constants', `
let n = 2;
const helper = (): i32 => { const debug = (): i32 => n * 100; return n; };
class A { m(): i32 { const unused = (): i32 => helper() + n; return 3; } }
n++;
console.log(helper(), new A().m());`, '3 3'],
	['a setter that nothing uses', `
let writes = 0;
class K { n: i32 = 4; get v(): i32 { return this.n; } set v(x: i32) { writes++; this.n = x; } }
function f(k: K): i32 { return k.v; }
writes++; const k = new K(); console.log(f(k), f(k), writes);`, '4 4 1'],
	['a class that nothing creates', `
let handled = 0;
abstract class Event { abstract readonly name: string; }
class Tap extends Event { readonly name = 'tap'; }
class Swipe extends Event { readonly name = 'swipe'; mark(): i32 { return ++handled; } }
function handle(e: Event): string { if (e instanceof Swipe) return 'swipe ' + e.mark(); return e.name; }
for (const e of [new Tap(), new Tap()]) { handled += 10; console.log(handle(e), handled); }`, 'tap 10', 'tap 20'],
	['a getter that nothing reads', `
let reads = 0;
class K { n: i32 = 4; get v(): i32 { reads++; return this.n; } set v(x: i32) { this.n = x; } }
function f(k: K, x: i32): void { k.v = x; }
reads++; const k = new K(); f(k, 3); f(k, 5); console.log(k.n, reads);`, '5 1'],
	['a static getter', `
let reads = 0;
class K { static n: i32 = 4; static get v(): i32 { reads++; return K.n; } static set v(x: i32) { K.n = x; } }
function f(x: i32): void { K.v = x; }
reads++; f(3); f(5); console.log(K.n, reads);`, '5 1'],
	['a nested function', `
let writes = 0;
class K { n: i32 = 4; get v(): i32 { return this.n; } set v(x: i32) { writes++; this.n = x; } }
function f(k: K): i32 { const g = (): i32 => k.v; return g() + g(); }
writes++; const k = new K(); console.log(f(k), f(k), writes);`, '8 8 1'],
]));

test('a call finds the class and the variables of its function by the right name', t => compareAll(t, [
	['a static field', `
class C { static k: i32 = 2; m(d: i32): i32 { return f(this, d - C.k); } }
function f(c: C, d: i32): i32 { return d > 4 ? c.m(d) : d; }
console.log(f(new C(), 9));`, '3'],
	['a new instance', `
function f(d: i32): i32 { return d > 4 ? gc.m(d - 1) : d; }
class C { m(d: i32): i32 { return d > 9 ? new C().m(1) : f(d); } }
const gc = new C();
console.log(f(7));`, '4'],
	['a method that returns an instance', `
let n: i32 = 0;
class Node { l: Node | null = null; v: i32; constructor(v: i32) { this.v = v; } add(v: i32): Node { n++; const m = new Node(v); m.l = this; return bump(m); } }
function bump(m: Node): Node { n++; return m.v < 5 ? m.add(m.v + 1) : m; }
console.log(new Node(1).add(2).v, n);`, '5 8'],
	['a test of the class', `
class C { k: i32 = 1; m(o: C | null, d: i32): i32 { return o instanceof C ? f(o, d) : 0; } }
function f(c: C, d: i32): i32 { return d > 4 ? c.m(c, d - 1) : d; }
console.log(f(new C(), 7));`, '4'],
	['an accessor', `
class C { k: i32 = 6; get g(): i32 { const o = new C(); o.k = this.k - 1; return f(o); } }
function f(c: C): i32 { return c.k > 4 ? c.g : c.k; }
console.log(f(new C()));`, '4'],
	['all of them', `
let made = 0;
class Item {
	static last = 0;
	size: i32;
	constructor(size: i32) { made++; this.size = size; Item.last = size; }
	half(): Item { return shrink(new Item(this.size - 2)); }
}
function shrink(item: Item): Item { made += 10; return item.size > 3 ? item.half() : item; }
const small = new Item(9).half();
console.log(small.size, made, Item.last);`, '3 34 3'],
	['a private field', `
class C {
	#x: i32 = 3;
	run(o: C): i32 { const g = (p: C): i32 => p.#x; const h = (): i32 => g(o); const l = [h]; return h() + l[0](); }
}
console.log(new C().run(new C()));`, '6'],
	['an abstract class', `
abstract class Base { abstract m(): i32; }
let got: Base | null = null;
{ let c = 5; class K extends Base { m(): i32 { return ++c; } } got = new K(); console.log(f(got)); }
function f(b: Base): i32 { return b.m() + 1; }
if (got) console.log(f(got));`, '7', '8'],
	['an override', `
class Base { m(): i32 { return 1; } }
let got: Base | null = null;
const f = (b: Base): i32 => b.m() + 1;
{ let c = 5; class K extends Base { override m(): i32 { return ++c; } } got = new K(); console.log(f(got)); }
if (got) console.log(f(got));`, '7', '8'],
	['a class of a branch', `
function f(c: i32): i32 {
	class A { v: i32 = 1; }
	if (c > 0) { class B { static a: A = new A(); } c += B.a.v; }
	return new A().v + c;
}
console.log(f(0), f(1));`, '1 3'],
	['a variable of a pattern', `
function f(): i32 {
	let total = 0;
	for (let i = 0; i < 3; i++) {
		let { a } = { a: i };
		if (i === 1) { class K { x: i32 = a; } total += new K().x; }
		a += 10;
		total += a;
	}
	return total;
}
console.log(f());`, '34'],
]));

// Its definition is a function of its own that takes them as captured variables.
test('a class can name its base class and decorators in a branch', t => compareAll(t, [
	['a decorated class', `
class Counter { value: i32 = 2; read(): i32 { return this.value; } }
function mark(value: typeof Counter, context: ClassDecoratorContext<typeof Counter>): void { console.log('mark', context.name ?? ''); }
function f(Base: typeof Counter, on: boolean): i32 {
	let r = 0;
	if (on) { @mark class X extends Base { override read(): i32 { return super.read() + 10; } } r = new X().read(); }
	return r + new Base().read();
}
console.log(f(Counter, false), f(Counter, true));`, 'mark X', '2 14'],
	['a class expression', `
class Counter { value: i32 = 2; read(): i32 { return this.value; } }
function f(Base: typeof Counter, on: boolean): i32 {
	let made: typeof Counter = Counter;
	if (on) made = class extends Base { override read(): i32 { return super.read() + 10; } };
	return new made().read() * 100 + new Base().read();
}
console.log(f(Counter, false), f(Counter, true));`, '202 1202'],
	['a class of a loop', `
class Counter { value: i32 = 2; read(): i32 { return this.value; } }
function f(Base: typeof Counter): i32 {
	let r = 0;
	for (let i = 0; i < 3; i++) { r += new Base().read(); if (i === 1) { const M = class extends Base { override read(): i32 { return super.read() + 10; } }; r += new M().read(); } }
	return r;
}
console.log(f(Counter));`, '18'],
	['a computed name', `
function f(on: boolean, k: string): string {
	let out = '';
	if (on) { class X { static [k]: i32 = 4; } out = Object.keys(X).join(); }
	return out + k;
}
console.log(f(false, 'a'), f(true, 'b'));`, 'a bb'],
	['a local decorator', `
class Counter { value: i32 = 2; }
function f(on: boolean): i32 {
	let n = 0;
	const mark = (value: typeof Counter, context: ClassDecoratorContext<typeof Counter>): void => { n++; };
	if (on) { @mark class X extends Counter {} n += new X().value; }
	mark(Counter, { kind: 'class', name: 'q', addInitializer: () => {} } as ClassDecoratorContext<typeof Counter>);
	return n;
}
console.log(f(false), f(true));`, '1 4'],
	['the decorator of a method', `
class Log { static n: i32 = 0; }
function f(on: boolean): i32 {
	let seen = 0;
	const twice = (method: (this: K, n: i32) => i32, context: ClassMethodDecoratorContext<K, (this: K, n: i32) => i32>): ((this: K, n: i32) => i32) => { seen++; return function (this: K, n: i32): i32 { seen += 10; return method.call(this, n) * 2; }; };
	class K { v: i32 = 1; @twice add(n: i32): i32 { return this.v + n; } }
	return on ? new K().add(3) + seen : seen;
}
console.log(f(false), f(true));`, '1 19'],
]));

test('defaults belong to the function that has them', t => compareAll(t, [
	['calls', `
let base = 3;
const next = (): i32 => ++base;
const f = (a: i32 = next(), b: i32 = a + base): i32 => a * b;
class A { m(x: i32 = f()): i32 { return x + base; } }
const o = { m(x: i32 = f(1)): i32 { return x + base; } };
console.log(f(), new A().m(), o.m(), f(2, 5));`, '32 55 11 10'],
	['patterns', `
let base = 3;
function f({ a = base }: { a?: i32 }): i32 { return a + 1; }
const g = ([x = base]: i32[]): i32 => x * 2;
class K { m({ a = base }: { a?: i32 }): i32 { return a + 1; } }
console.log(f({}), f({ a: 9 }), g([4]), new K().m({}));
base++;
console.log(f({}));`, '4 10 8 4', '5'],
	['this', `
class A { v: i32 = 4; go(): i32 { const f = (a: i32 = this.v): i32 => a * 2; return f() + f(1); } }
console.log(new A().go());`, '10'],
	['this of a stored function', `
class A { v: i32 = 4; go(): i32 { const f = (a: i32 = this.v): i32 => a * 2; const l: ((a?: i32) => i32)[] = [f]; return f() + f(1) + l[0](); } }
console.log(new A().go());`, '18'],
	['functions in an object', `
let n = 0;
function read(): i32 { return ++n; }
function reset() { n = 5; }
const api = { read, reset };
const later = (): i32 => { api.reset(); return api.read(); };
class Q { go(): i32 { return api.read(); } }
console.log(api.read(), later(), new Q().go());
const list = [later]; console.log(list[0]());`, '1 6 7', '6'],
]));

// The number of times that the compiler starts. A function above 256 registers is an error.
function attempts(source) {
	let count = 0;
	compileSourceArtifact(source, { fileName: 'app.ts', get files() { count++; return {}; } });
	return count;
}
const list = (count, text) => Array.from({ length: count }, (_, i) => text(i));

// Each class has counters of its own and calls the next one.
const chain = (classes, counters) => list(classes, i => classes - 1 - i).map(c => `${list(counters, j => `let v${c}_${j} = ${j};`).join(' ')}
class K${c} { n: i32 = ${c}; go(k: i32): i32 { ${list(counters, j => `v${c}_${j} += k;`).join(' ')} return this.n${c + 1 < classes ? ` + k${c + 1}.go(k)` : ''}; } }
const k${c} = new K${c}();`).join('\n') + '\nconsole.log(k0.go(1), v0_0);';

const arrows = (count, counters) => list(count, i => count - 1 - i).map(c => `${list(counters, j => `let v${c}_${j} = ${j};`).join(' ')}
const f${c} = (k: i32): i32 => { ${list(counters, j => `v${c}_${j} += k;`).join(' ')} return ${c}${c + 1 < count ? ` + f${c + 1}(k)` : ''}; };`).join('\n') + '\nconsole.log(f0(1), v0_0);';

// Many functions call two methods that have no room together.
const pairs = count => {
	const names = list(34, i => 'v' + i);
	return `let ${names.map(name => name + ' = 0').join(', ')}; let sum = 0;
class M { p(): i32 { ${names.slice(0, 17).map(name => name + '++;').join(' ')} return v0; } }
class Q { p(): i32 { ${names.slice(17).map(name => name + '++;').join(' ')} return v17; } }
const m = new M(), q = new Q();
${list(count, i => `function l${i}(m: M): i32 { return m.p() + ${i}; } function r${i}(q: Q): i32 { return q.p() + ${i}; }
function all${i}(m: M, q: Q): i32 { return l${i}(m) + r${i}(q); } sum += all${i}(m, q);`).join('\n')}
console.log(sum);`;
};

test('one more attempt finds all calls without room', () => {
	for (const source of [chain(4, 16), chain(8, 20), chain(16, 10), arrows(28, 4), pairs(8)]) {
		const count = attempts(source);
		assert.ok(count <= 2, `${count} attempts`);
	}
});

test('the startup of many classes keeps enough registers', () => {
	attempts(chain(24, 9));
	// It needs all these texts at the end. Another attempt closes the calls
	// whose variables the classes only pass on.
	const texts = list(170, i => 'x' + i);
	const count = attempts(`function at(i: i32): string { return 'v' + i; }
${texts.map((name, i) => `const ${name} = at(${i});`).join(' ')}
${chain(16, 3)}
console.log(${texts.join(' + ')});`);
	assert.ok(count <= 3, `${count} attempts`);
});

test('programs with many calls without room keep their values', t => compareAll(t, [
	['classes', chain(6, 16), '15 1'],
	['arrow functions', arrows(12, 3), '66 1'],
	['functions', pairs(4), '32'],
]));

// The calls that need the object of the function. The definition of a class is one of them.
function objectCalls(source, options) {
	const { binary, sourceMap } = compileSourceArtifact(source, options);
	return sourceMap.functions.reduce((sum, { id }) => {
		const first = instructionOffset(binary, id);
		return sum + list(binary.readUInt32LE(first - 4), pc => binary[first + pc * 8]).filter(op => op === OP.INVOKE || op === OP.INVOKE_METHOD).length;
	}, 0);
}

const adds = (names, value = 'k') => names.map(name => `${name} += ${value};`).join(' ');
const wide = list(20, i => 'v' + i), other = list(15, i => 'w' + i);
const counters = [wide, other].map(names => `let ${names.map(name => name + ' = 0').join(', ')};`).join('\n');

// A function of another module can lose its direct calls as well.
test('a call through the name of a module can use the object of the function', t => compareAll(t, [
	['a function that is also a value', { main: `
import * as api from './dev.js';
import { M, l } from './dev.js';
class K { z: i32 = 1; go(m: M, k: i32): i32 { return api.p(k) + m.big(k) + this.z; } }
const m = new M();
console.log(new K().go(m, 1), new K().go(m, 2), l[0](1));`, dev: `
${counters}
export const p = (k: i32): i32 => { ${adds(wide)} return v0; };
export const l = [p];
export class M { n: i32 = 0; big(k: i32): i32 { ${adds(other)} return w0 + this.n; } }` }, '3 7 4'],
	['functions that are only called', { main: `
import * as api from './dev.js';
const a = (k: i32): i32 => api.p(k) + 1;
const b = (k: i32): i32 => api.q(k) + 1;
const both = (k: i32): i32 => a(k) + b(k);
class K { z: i32 = 1; go(k: i32): i32 { return this.a(k) + this.b(k); } a(k: i32): i32 { return api.p(k) + this.z; } b(k: i32): i32 { return api.q(k) + this.z; } }
const c = new K();
console.log(both(1), both(2), c.go(1), c.go(2));`, dev: `
${counters}
export const p = (k: i32): i32 => { ${adds(wide)} return v0; };
export const q = (k: i32): i32 => { ${adds(other)} return w0; };` }, '4 8 10 14'],
	['other function values', { main: `
import * as api from './dev.js';
const rest: i32[] = [1, 2, 3];
const read = (): i32 => api.now(1) + api.made(2);
console.log(read(), api.now(1), api.sum(...rest), api.late(4), api.late(4, 5));
api.swap();
console.log(read(), api.now(2));`, dev: `
let v = 0;
const make = (n: i32): ((k: i32) => i32) => (k: i32): i32 => { n += k; return n; };
export const made = make(10);
export let now = (k: i32): i32 => { v += k; return v; };
export const swap = (): void => { now = (k: i32): i32 => v * 100 + k; };
export const sum = (...x: i32[]): i32 => { v++; let s = 0; for (const n of x) s += n; return s + v; };
export const late = (k: i32, n?: i32): i32 => { v += k + (n ?? 0); return v; };` }, '13 2 9 7 16', '1615 1602'],
]));

// this.n has the declaration of the parameter, but it is a field.
const properties = [
	['a method', `
let count = 0;
class M { constructor(private n: i32) {} add(k: i32): i32 { count++; return this.n += k; } }
const m = new M(1);
const feed = (k: i32): i32 => m.add(k) + m.add(1);
let s = 0;
for (let i = 0; i < 100; i++) s = (s + feed(i)) & 1023;
console.log(s, count);`, '460 200'],
	['a pattern', `
let count = 0;
class M { constructor(readonly n: i32, protected q: i32) {} add(k: i32): i32 { const { n: x, q } = this; count++; this.q += k; return x + q; } }
const m = new M(1, 2);
const feed = (k: i32): i32 => m.add(k) + m.add(1);
let s = 0;
for (let i = 0; i < 100; i++) s = (s + feed(i)) & 1023;
console.log(s, count);`, '930 200'],
	['a getter', `
let reads = 0;
class M { constructor(public n: i32) {} get next(): i32 { reads++; return this.n + 1; } }
const m = new M(1);
const feed = (k: i32): i32 => { m.n = k; return m.next; };
let s = 0;
for (let i = 0; i < 100; i++) s = (s + feed(i)) & 1023;
console.log(s, reads);`, '954 100'],
	['an object that calls another one', `
let writes = 0;
class Store { constructor(public total: i32, readonly step: i32) {} put(k: i32): void { writes += this.step; this.total = (this.total + k) & 1023; } }
class Page { constructor(private store: Store) {} fill(n: i32): i32 { for (let i = 0; i < n; i++) this.store.put(i); return this.store.total; } }
console.log(new Page(new Store(5, 1)).fill(200), writes);`, '449 200'],
	['functions of an object', `
class P { constructor(public id: i32) {} }
const ops = { get: (p: P): i32 => p.id + 1, set: (p: P, k: i32): void => { p.id = k; } };
const run = (p: P, n: i32): i32 => { let s = 0; for (let i = 0; i < n; i++) { ops.set(p, i); s += ops.get(p); } return s; };
console.log(run(new P(3), 100));`, '5050'],
	['an async method', `
let done = 0;
class Reader { constructor(private at: i32) {} async read(k: i32): Promise<i32> { done++; return this.at += k; } }
async function copy(f: Reader, n: i32): Promise<i32> { let s = 0; for (let i = 0; i < n; i++) s += await f.read(i & 3); return s & 1023; }
console.log(await copy(new Reader(1), 100), done);`, '382 100'],
	['a parameter with the same name', `
let count = 0;
class M { f: () => i32; constructor(private n: i32) { this.f = () => { count++; return n++; }; } add(k: i32): i32 { count++; return this.n += k; } }
const m = new M(5);
const feed = (k: i32): i32 => m.add(k) + m.f();
console.log(feed(1), feed(2), count);`, '11 14 4'],
];
test('a method that reads a parameter property is called directly', async t => {
	for (const [name, source] of properties.slice(0, -1))
		assert.equal(objectCalls(source, { fileName: 'app.ts' }), source.match(/^class /gm).length, name);
	await compareAll(t, properties);
});

// Each function has counters of its own. The code around all calls runs in place.
const helpers = count => list(count, i => `let n${i} = ${i}, a${i} = 0, b${i} = 1;
const add${i} = (k: i32): i32 => { n${i} += k; a${i} += n${i} & 3; b${i}++; return n${i} + a${i} + b${i}; };`).join('\n');
const page = (count, call, source = '') => `import { View, Text, Button, render, state } from '@silicts/ui';
import { createDisplay } from '@silicts/display';
${source}
const display = createDisplay({ driver: 'virtual', width: 320, height: 240 });
const s = state(0);
function Row(props: { step: i32 }) {
	return <View>${list(count >> 1, i => `<Button onClick={() => { s.value = ${call(i)}(props.step); }}>b</Button>`).join('\n')}</View>;
}
function App() {
	return <View><Text>{s.value}</Text><Row step={2} />
${list(count - (count >> 1), i => `<Button onClick={() => { s.value = ${call(i + (count >> 1))}(2); }}>b</Button>`).join('\n')}</View>;
}
render(App, { display });`;

test('a component and a callback that runs in place have room for all calls', async t => {
	const each = `${helpers(14)}
const values: i32[] = []; for (let i = 0; i < 9; i++) values.push(i);
let sum = 0;
values.forEach(k => { sum = (${list(14, i => `add${i}(k)`).join(' + ')} + sum) & 1023; });
console.log(sum);`;
	assert.equal(objectCalls(each, { fileName: 'app.ts' }), 0);
	assert.equal(objectCalls(page(14, i => 'add' + i, helpers(14)), { fileName: 'app.tsx' }), 0);
	assert.equal(objectCalls(page(50, i => 'add' + i, helpers(50)), { fileName: 'app.tsx' }), 0);
	await compareAll(t, [['a callback', each, '102']]);
});

test('a call gives up its direct form only for a function that has no room', () => {
	// Two or three classes in a row fit 32 slots. The startup has room for all variables.
	const classes = chain(13, 10);
	assert.ok(objectCalls(classes, { fileName: 'app.ts' }) <= 13 + 6);
	// One cell of a function object for each call needs more registers than the variables of the handlers.
	assert.equal(objectCalls(page(80, i => 'add' + i, helpers(80)), { fileName: 'app.tsx' }), 0);
	// Nothing would become smaller here. Each class has a definition and a construction.
	const methods = list(60, i => `let n${i} = ${i}, a${i} = 0, b${i} = 1;
class C${i} { add(k: i32): i32 { n${i} += k; a${i} += n${i} & 3; b${i}++; return n${i} + a${i} + b${i}; } }
const c${i} = new C${i}();`).join('\n');
	assert.equal(objectCalls(page(60, i => `c${i}.add`, methods), { fileName: 'app.tsx' }), 2 * 60);
});

// Runs an app in the interpreter and in native code. Returns the numbers of its texts after the clicks.
async function click(t, source, files, order) {
	let clang;
	try { clang = findClang(); } catch (error) {
		if (process.env.UVM_REQUIRE_LLVM === '1') throw error;
		return t.skip('LLVM is unavailable');
	}
	await mkdir(resolve('out'), { recursive: true });
	const dir = await mkdtemp(resolve('out', 'captured-calls-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const input = join(dir, 'app.uvm'), output = join(dir, process.platform === 'win32' ? 'app.exe' : 'app.native');
	await writeFile(input, compileSourceArtifact(source, { fileName: 'app.tsx', files }).binary);
	const app = await buildAot({ input, output, clang }, { quiet: true, build: process.env.UVM_TEST_AOT_NO_BUILD !== '1' });
	const run = (command, args, buttons) => {
		const { stdout, stderr } = spawnSync(command, args, { encoding: 'latin1', windowsHide: true, timeout: 20000, input: buttons.map(id => `click ${id}\n`).join('') + 'quit\n' });
		const frames = decodeOutput(stdout);
		assert.equal(frames.find(frame => frame.failure), undefined, stderr);
		return frames.filter(frame => frame.widgets).map(frame => frame.widgets);
	};
	const { runtime } = app, buttons = run(runtime, [input], [])[0].filter(({ kind }) => kind === 'Button').map(({ id }) => id);
	return [[runtime, [input]], [output, []]].map(([command, args]) => run(command, args, order(buttons))
		.map(widgets => widgets.map(({ text }) => text).filter(text => /^\d+$/.test(text)).join(' ')));
}

test('a click runs the defaults of the functions that it calls', async t => {
	const results = await click(t, `import { View, Text, Button, render, state } from '@silicts/ui';
import { createDisplay } from '@silicts/display';
const display = createDisplay({ driver: 'virtual', width: 320, height: 240 });
let total = 1, count = 0;
const options = { step: 3 };
const first = state(0);
const second = state(0);
const third = state(0);
const fourth = state(0);
const next = (n: i32 = total): i32 => n * 2;
const more = (n: i32 = next(5), o: { step: i32 } = options): i32 => n + o.step;
class Counter { static take(): i32 { return ++count; } }
const taken = (n: i32 = Counter.take()): i32 => n * 10;
function declared(n: i32 = total): i32 { return n + 6; }
function App() {
	return <View>
		<Text>{first.value}</Text><Button onClick={() => { first.value = next(); }}>a</Button>
		<Text>{second.value}</Text><Button onClick={() => { second.value = more(); }}>b</Button>
		<Text>{third.value}</Text><Button onClick={() => { third.value = taken(); }}>c</Button>
		<Text>{fourth.value}</Text><Button onClick={() => { fourth.value = declared(); }}>d</Button>
	</View>;
}
render(App, { display });`, {}, buttons => [...buttons, buttons[2]]);
	for (const texts of results ?? []) assert.equal(texts.at(-1), '2 13 20 7');
});

test('a click calls functions of another module', async t => {
	const source = page(11, i => 'store.add' + i, "import * as store from './store';");
	const files = { 'store.ts': helpers(11).replaceAll('const add', 'export const add') };
	const results = await click(t, source, files, buttons => buttons);
	for (const texts of results ?? []) assert.equal(texts.slice(-11).join(' '), '6 8 6 8 10 12 10 12 14 16 14');
});
