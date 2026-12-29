// SilicTS flow of narrowed values through control flow and hidden calls. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { nodeLogs } from './list-programs.mjs';
import { compareTyped } from './typed-executors.mjs';

const LOST = /This narrowing is invalid after a call/, NUMBER = /This value can also be the number on the left of &&/;
const compile = source => compileSource(source, { fileName: 'fixture.ts' });
const FIELD = 'v: i32 | undefined = 1; lose(): void { this.v = undefined; }';
const TAKE = 'v: i32 | undefined = 1; lose(): i32 { this.v = undefined; return 2; }';
const FAIL = `v: i32 | undefined = 1; lose(): i32 { this.v = undefined; throw new Error('x'); }`;
// A class whose method `run` has this body.
const run = (body, { members = FIELD, type = 'i32', n } = {}) =>
	`class A { ${members} run(${n === undefined ? '' : 'n: i32'}): ${type} { ${body} } }\nconsole.log(new A().run(${n ?? ''}));`;
const START = 'if (this.v === undefined) return 0; ', CALL = START + 'this.lose(); ';
const TEXT = 'let v: string | undefined; function lose(): void { v = undefined; } ', OLD = "v = 'q'; lose(); ";
const LEVEL = "type L = 'low' | 'high' | undefined; let v: L; function set(): void { v = 'high'; } const step: { low: i32 } = { low: 5 }; ";
const FIRST = 'v = undefined; set(); ';

const rejected = {
	'a test beside another condition': [
		run(CALL + 'if (this.v !== undefined || n > 2) return this.v + 1; return 2;', { n: 9 }),
		run(CALL + 'if (n > 5 && this.v === undefined) return 7; return this.v + 1;', { n: 1 }),
		run(CALL + 'return (n > 2 || this.v !== undefined) ? this.v + 1 : 4;', { n: 3 }),
		run(CALL + 'while (n < 2 || this.v !== undefined) { return this.v + 1; } return 5;', { n: 1 }),
		run(START + 'do { this.lose(); n--; } while (this.v === undefined && n > 0); return this.v + 1;', { n: 1 }),
	],
	'a value that reads its own variable': [
		`let v: i32 | undefined = 1; function lose(): void { v = undefined; } function f(): i32 { if (v === undefined) return 0; lose(); v = v; return v + 1; }\nconsole.log(f());`,
		`let v: i32 | undefined = 1, w: i32 | undefined = 2; function lose(): void { v = undefined; w = undefined; } function f(): i32 { if (v === undefined || w === undefined) return 0; for (let i = 0; i < 3; i++) { v = w; w = v; lose(); } return v + 1; }\nconsole.log(f());`,
	],
	'a key or a receiver inside a pattern': [
		run(START + "this.lose(); const { ['v']: x } = this; return x + 1;"),
		run(START + '[this.l[this.v]] = this.next(); return this.l[1];', { members: `${FIELD} l: i32[] = [0, 0, 0]; next(): i32[] { this.v = undefined; return [4]; }` }),
		`let key: 'a' | 'b' = 'a'; const data = { a: 1, b: 2 }; function change(): void { key = 'b'; }
			function f(): i32 { if (key === 'a') { change(); const { [key]: value } = data; return value; } return 0; }\nconsole.log(f());`,
	],
	'the branch where the test failed': [run(CALL + 'if (this.v) return 1; return this.v + 1;')],
	'a call inside a store': [
		run('if (this.v !== undefined) { this.v = this.lose() + this.v; return this.v; } return 0;', { members: TAKE }),
		run(START + 'try { this.v = this.lose(); } catch { return this.v + 1; } return 1;', { members: FAIL }),
		`class B { v: i32 | undefined = undefined; } class A { b: B = new B(); replace(): i32 { this.b = new B(); return 3; }
			run(): i32 { this.b.v = this.replace(); return this.b.v + 1; } }\nconsole.log(new A().run());`,
	],
	'a jump before the return': [
		run(START + 'a: { this.lose(); if (n > 2) break a; return 7; } return this.v + 1;', { n: 9 }),
		run(START + 'switch (n) { case 9: this.lose(); if (n > 2) break; return 7; } return this.v + 1;', { n: 9 }),
		run(START + 'while (n < 5) { n++; const x = this.v + 1; this.lose(); if (n < 2) continue; break; } return 3;', { n: 0 }),
		run(START + 'a: while (n < 5) { n++; const x = this.v + 1; for (let i = 0; i < 2; i++) { this.lose(); if (n < 2) continue a; return x; } } return 3;', { n: 0 }),
	],
	'a call that changes the value and throws': [
		run(START + 'try { this.lose(); return 7; } catch { return this.v + 1; }', { members: FAIL }),
		run(START + 'try { return this.lose(); } catch { return this.v + 1; }', { members: FAIL }),
		run(START + 'try { this.lose(); return 7; } catch { } return this.v + 1;', { members: FAIL }),
		run(START + 'for (let i = 0; i < 3; i++) { const x = this.v + 1; try { this.lose(); return x; } catch { } } return 4;', { members: FAIL }),
	],
	'a comparison that changes the value': [
		run('if (this.v === this.lose()) return this.v + 1; return 0;', { members: TAKE }),
		`class N { id: i32 = 1; } class A { cur: N | undefined = new N(); next(): i32 { this.cur = undefined; return 1; }
			run(): i32 { if (this.cur !== undefined && this.cur.id === this.next()) return this.cur.id; return 0; } }\nconsole.log(new A().run());`,
		`class A { cur: string | i32[] = 'ab'; next(): i32 { this.cur = [1]; return 2; }
			run(): i32 { if (typeof this.cur !== 'string') return 0; if (this.cur.length !== this.next()) return 1; return this.cur.charCodeAt(0); } }\nconsole.log(new A().run());`,
	],
	'a write while a function waits': [
		`let v: i32 | undefined = 1; async function tick(): Promise<void> { } async function f(): Promise<i32> { if (v !== undefined) { await tick(); return v + 1; } return 0; }
			f().then(x => { console.log(x); }); v = undefined;`,
		`async function outer(v: i32 | undefined): Promise<void> { const g = async (): Promise<void> => { if (v !== undefined) { await 0; console.log(v + 1); } }; const p = g(); v = undefined; await p; }\nouter(2);`,
		`function outer(v: i32 | undefined): void { function* g(): Generator<i32> { if (v !== undefined) { yield 1; yield v + 1; } } const i = g(); i.next(); v = undefined; console.log(i.next().done); }\nouter(2);`,
	],
	'a copy of the outdated value': [
		run(CALL + 'const v: i32 | undefined = this.v; return v + 1;'),
		run(CALL + 'let v: i32 | undefined = this.v; return v + 1;'),
		run(CALL + 'const { v } = this; return v ?? 9;'),
		`function lose(s: [i32 | undefined, i32]): void { s[0] = undefined; } function f(s: [i32 | undefined, i32]): i32 { if (s[0] === undefined) return 0; lose(s); const [w] = s; return w ?? 9; }\nconsole.log(f([1, 2]));`,
	],
	'a logical store that stores nothing': [run(CALL + 'this.v &&= 7; return this.v + 1;')],
	'a key with several names': [`const r: { a: i32 | undefined; b: i32 | undefined } = { a: 1, b: 2 }; function lose(): void { r.a = undefined; }
		function run(k: 'a' | 'b'): i32 { if (r[k] !== undefined) { lose(); return r[k] + 1; } return 0; }\nconsole.log(run('a'));`],
	'a default parameter': [`let v: i32 | undefined = 1; function lose(): i32 { v = undefined; return 2; } const f = (a: i32 = v !== undefined ? lose() + v : 0): i32 => a;\nconsole.log(f());`],
	'an optional call that changes its receiver': [`class N { id: i32 = 4; a: A | undefined; has(x: i32): boolean { if (this.a) this.a.n = undefined; return x > 2; } }
		class A { n: N | undefined = new N(); run(): i32 { if (this.n) this.n.a = this; if (this.n?.has(3)) return this.n.id; return 1; } }\nconsole.log(new A().run());`],
	'a cycle of variables': [
		`type L = 'low' | 'high' | undefined; class M { level: L; wanted: L; request(): void { this.wanted = 'high'; } } const step: { low: i32 } = { low: 5 };
			function f(m: M): i32 { let next: L = m.level; m.wanted = undefined; m.request(); next = m.wanted ?? 'low'; m.level = next ?? 'low'; return step[m.level]; }\nconsole.log(f(new M()));`,
		`type L = 'low' | 'high' | undefined; let level: L, wanted: L; function request(): void { wanted = 'high'; } const step: { low: i32 } = { low: 5 };
			function f(): i32 { let next: L = level; wanted = undefined; request(); next = wanted ?? 'low'; level = next ?? 'low'; const shown = level; return step[shown]; }\nconsole.log(f());`,
	],
	'the left side of ?? or ||': [
		TEXT + `function f(b: string | undefined): i32 { ${OLD} const r = v ?? b; return r.length; }\nconsole.log(f(undefined));`,
		TEXT + `function f(b: i32): i32 { ${OLD} const r = v ?? b; return r.length; }\nconsole.log(f(4));`,
		TEXT + `function f(b: string | undefined): string { ${OLD} return v ?? b; }\nconsole.log(f(undefined));`,
		TEXT + `function f(b: string | undefined): i32 { ${OLD} const r = b === 'x' ? 'y' : (v ?? b); return r.length; }\nconsole.log(f(undefined));`,
		TEXT + `function f(b: string | undefined): i32 { ${OLD} let r: string | undefined; r = v ?? b; return r.length; }\nconsole.log(f(undefined));`,
		`interface I { id: i32 } let v: I | null = { id: 1 }; function lose(): void { v = null; } function f(b: I | null): i32 { v = { id: 2 }; lose(); return (v || b).id; }\nconsole.log(f(null));`,
		TEXT + `async function f(b: string | undefined): Promise<i32> { ${OLD} const r = v ?? b; await 0; return r.length; }\nf(undefined).then(x => { console.log(x); });`,
		`interface I { id: i32 } class A { v: I | null = { id: 1 }; w: I | null = null; lose(): void { this.v = null; } f(b: I | null): i32 { this.v = { id: 2 }; this.lose(); this.w = this.v ?? b; return this.w.id; } }\nconsole.log(new A().f(null));`,
	],
	'a function that reads an outdated copy': [
		...['const x: string | undefined = v; const g = (): i32 => x.length; return g();', 'let x: string | undefined = v; const g = (): i32 => x.length; return g();',
			'const x: string | undefined = v; let s = 0; [1, 2].forEach(k => { s += x.length + k; }); return s;', 'const x = v; const g = (): i32 => x.length; return g();',
			'const x: string | undefined = v; const o = { get(): i32 { return x.length; } }; return o.get();',
			'const x: string | undefined = v; const g = (k: i32 = x.length): i32 => k; return g();']
			.map(body => TEXT + `function f(): i32 { ${OLD}${body} }\nconsole.log(f());`),
		TEXT + OLD + 'const x: string | undefined = v; const g = (): i32 => x.length;\nconsole.log(g());',
		TEXT + `async function f(): Promise<i32> { ${OLD}const x: string | undefined = v; const g = async (): Promise<i32> => { await 0; return x.length; }; return await g(); }\nf().then(x => { console.log(x); });`,
	],
	'an outdated literal': [
		...['const r = v ?? \'low\'; return step[r];', "return step[v ?? 'low'];", "v = 'low'; set(); const o = { k: v ?? 'low' }; return step[o.k];", "const [r] = [v ?? 'low'] as ['low']; return step[r];"]
			.map(body => LEVEL + `function f(): i32 { ${FIRST}${body} }\nconsole.log(f());`),
		LEVEL + `function f(): 'low' { ${FIRST}return v ?? 'low'; }\nconsole.log(step[f()]);`,
		LEVEL + `function g(x: 'low'): i32 { return step[x]; } function f(): i32 { ${FIRST}return g(v ?? 'low'); }\nconsole.log(f());`,
		LEVEL + `function f(): i32 { v = 'low'; set(); switch (v) { case 'low': return 1; } }\nconsole.log(f() + 1);`,
		`let v: i32 | undefined; function set(): void { v = 1; } const l: [i32, string] = [1, 'q']; function f(): i32 { ${FIRST}return l[v ?? 0] + 1; }\nconsole.log(f());`,
	],
	'a comparison with an outdated value': [
		TEXT + `function f(x: string | undefined): i32 { ${OLD}if (x === v) return x.length; return 9; }\nconsole.log(f(undefined));`,
		`let v: string | undefined; function set(): void { v = 'q'; } function f(x: string | undefined): i32 { ${FIRST}if (x !== v) return x.length; return 9; }\nconsole.log(f(undefined));`,
		TEXT + `function f(x: string | undefined): i32 { ${OLD}switch (x) { case v: return x.length; default: return 9; } }\nconsole.log(f(undefined));`,
		LEVEL + `function f(x: 'low' | 'high'): i32 { v = 'low'; set(); if (x === v) return step[x]; return 9; }\nconsole.log(f('high'));`,
	],
	'a constant with the result of an old test': [
		TEXT + `function f(): i32 { v = 'q'; let x: string | undefined = v; const ok = x !== undefined; lose(); x = v; if (ok) return x.length; return 7; }\nconsole.log(f());`,
		TEXT + `function f(): i32 { ${OLD}const x: string | undefined = v; let ok = x !== undefined; ok = true; if (ok) return x.length; return 7; }\nconsole.log(f());`,
	],
	'an optional chain on an outdated receiver': [TEXT + `function f(): i32 { ${OLD}const n = v?.length; return n + 1; }\nconsole.log(f());`],
	'a store inside a nested try': [
		`function g(k: i32): void { if (k > 0) throw new Error('q'); } function f(k: i32): i32 { let x: string | i32 = 'a'; try { try { x = 3; } catch { } g(k); } catch { return x.length; } return 0; }\nconsole.log(f(1));`,
		`function g(k: i32): void { if (k > 0) throw new Error('q'); } function f(k: i32): i32 { let x: string | i32 = 'a'; try { try { x = 3; g(k); } catch (e) { throw e; } } catch { return x.length; } return 0; }\nconsole.log(f(1));`,
		`function f(k: i32): i32 { let x: string | i32 = 'a', s = 0; for (let i = 0; i < 2; i++) { s += x.length; try { if (i < k) continue; } finally { x = 3; } x = 'b'; } return s; }\nconsole.log(f(4));`,
	],
	'an assignment pattern that reads a getter or an iterator after the store': [
		`let v: i32 | undefined = 1; class G { a: i32 = 5; get x(): i32 { v = undefined; return 1; } } const g = new G(); function f(): i32 { let y: i32 = 0; ({ a: v, x: y } = g); return v + 1; }\nconsole.log(f());`,
		`let v: i32 | undefined = 1; function* values(): Generator<i32> { try { yield 4; } finally { v = undefined; } } function f(): i32 { [v] = values(); return v + 1; }\nconsole.log(f());`,
	],
	'an alias as the target of a loop': [`class B { v: i32 | undefined = 1; } const a = new B(), b = a; function f(): i32 { if (a.v !== undefined) { for (b.v of [2, undefined]) {} return a.v + 1; } return 0; }\nconsole.log(f());`],
	'a getter of a subclass behind this or a type parameter': [
		`let v: i32 | undefined = 1; class B { get 0(): i32 { return 1; } run(): string { if (v !== undefined) { const y = this[0]; return String(v + 1); } return ''; } }
			class D extends B { tag: i32 = 0; override get 0(): i32 { v = undefined; return 1; } } console.log(new D().run());`,
		`let v: i32 | undefined = 1; class B { a: i32 = 0; get x(): i32 { return 1; } } class D extends B { tag: i32 = 0; override get x(): i32 { v = undefined; return 1; } }
			function f<T extends B>(g: T): string { if (v !== undefined) { const y = g.x; return String(v + 1); } return ''; } console.log(f<B>(new D()));`,
	],
};
// The result of `&&` with a number on the left can be this number.
const numbers = [
	'function f(n: i32, s: string): i32 { const r = n && s; const k: string = r; return k.length; }', 'function f(n: i32, s: string): i32 { const r = n && s; return r.length; }',
	'function f(n: i32, s: string): i32 { return (n && s).length; }', 'function f(n: i32, s: string): i32 { let r = n && s; return r.length; }',
	'function g(s: string): i32 { return s.length; } function f(n: i32, s: string): i32 { return g(n && s); }', 'function f(n: i32, s: string): i32 { const o = { a: n && s }; return o.a.length; }',
	'function f(n: i32, s: string): i32 { const l = [n && s]; return l[0].length; }', 'function f(n: i32, s: string): string { return n && s; }', 'function f(n: i32, s: string) { return n && s; }',
	'function f(n: i32, s: string): i32 { const r = n && s; const g = (): i32 => r.length; return g(); }', "function f(n: i32, s: string): i32 { const r = s === '' ? 'x' : n && s; return r.length; }",
	'function f(n: f64, s: string): i32 { const r = n && s; if (r === 0) return 0; return r.length; }', 'function f(n: u8, s: string): i32 { const r = n && s; let k = 0; for (const c of r) k++; return k; }',
	'function f(n: i32, s: string): i32 { const r = n && s && s; return r.length; }', 'class A { n: i32 = 0; f(s: string): i32 { const r = this.n && s; return r.length; } } function f(n: i32, s: string): i32 { return new A().f(s); }',
	'async function g(n: i32, s: string): Promise<string> { return n && s; } function f(n: i32, s: string): i32 { g(n, s); return 0; }',
];
// Code that runs without a visible call: declarations, action, type and value of `g`.
const generator = 'function* make(): Generator<i32> { v = undefined; yield 1; }', getter = 'class G { get x(): i32 { v = undefined; return 1; } }';
const hidden = {
	'a getter behind an interface': ['interface I { readonly x: i32; } class G implements I { get x(): i32 { v = undefined; return 1; } }', 'const y = g.x;', 'I', 'new G()'],
	'a getter behind an abstract field': ['abstract class B { abstract x: i32; } class G extends B { get x(): i32 { v = undefined; return 1; } set x(y: i32) { } }', 'const y = g.x;', 'B', 'new G()'],
	'a setter behind an abstract field': ['abstract class B { abstract x: i32; } class G extends B { get x(): i32 { return 1; } set x(y: i32) { v = undefined; } }', 'g.x = 3;', 'B', 'new G()'],
	'a getter read by a pattern': [getter, 'const { x } = g;', 'G', 'new G()'],
	'a getter read by the pattern of a loop': [getter, 'for (const { x } of g) {}', 'G[]', '[new G()]'],
	'a getter behind a union key': ["class G { get x(): i32 { v = undefined; return 1; } get y(): i32 { return 2; } } function pick(): 'x' | 'y' { return 'x'; }", "const k: 'x' | 'y' = pick(); const q = g[k];", 'G', 'new G()'],
	'a getter with a number as its name': ['class G { get 0(): i32 { v = undefined; return 1; } }', 'const y = g[0];', 'G', 'new G()'],
	'a getter behind a variable with a number': ['class G { get 0(): i32 { v = undefined; return 1; } get 1(): i32 { return 2; } }', 'const k: 0 | 1 = Date.now() > 0 ? 0 : 1; const y = g[k];', 'G', 'new G()'],
	'a getter with a constant as its name': ['const KEY = 0; class G { get [KEY](): i32 { v = undefined; return 1; } }', 'const y = g[KEY];', 'G', 'new G()'],
	'a getter with a number behind an interface': ['interface I { readonly 0: i32; } class G implements I { get 0(): i32 { v = undefined; return 1; } }', 'const y = g[0];', 'I', 'new G()'],
	'a getter with a number read by a pattern': ['class G { get 0(): i32 { v = undefined; return 1; } }', 'const { 0: y } = g;', 'G', 'new G()'],
	'a setter with a number as its name': ['class G { set 0(y: i32) { v = undefined; } }', 'g[0] = 3;', 'G', 'new G()'],
	'a getter of a class expression': ['interface I { readonly x: i32; } const G = class { get x(): i32 { v = undefined; return 1; } };', 'const y = g.x;', 'I', 'new G()'],
	'a getter behind a generic interface': ['interface I<T> { readonly x: T; } function make<T>(t: T): I<T> { return { get x(): T { v = undefined; return t; } }; }', 'const y = g.x;', 'I<i32>', 'make<i32>(1)'],
	'a static getter behind an interface': ['interface I { readonly 0: i32; } class G { a: i32 = 0; static get 0(): i32 { v = undefined; return 1; } }', 'const y = g[0];', 'I', 'G'],
	'a getter read by a nested pattern': [getter, 'let y: i32 = 0; ({ a: { x: y } } = g);', '{ a: G }', '{ a: new G() }'],
	'a getter in a record read by a nested pattern': [getter, 'let y: i32 = 0; ({ k: { x: y } } = g);', 'Record<string, G>', '{ k: new G() }'],
	'a getter behind a computed key of a nested pattern': [getter, "const k = 'k'; let y: i32 = 0; ({ [k]: { x: y } } = g);", 'Record<string, G>', '{ k: new G() }'],
	'a getter in a list read by a nested pattern': [getter, 'let y: i32 = 0; ({ 0: { x: y } } = g);', 'G[]', '[new G()]'],
	'a getter in a Map read by a nested pattern': [getter, "let k = '', y: i32 = 0; [[k, { x: y }]] = g;", 'Map<string, G>', "new Map<string, G>([['a', new G()]])"],
	'a getter in the default of a nested pattern': [getter, 'let y: i32 = 0; ({ a: { x: y } = new G() } = g);', '{ a?: { x: i32 } }', '{}'],
	'an inherited getter behind an interface': ['class B { id: i32 = 0; get x(): i32 { v = undefined; return 1; } } class G extends B { z: i32 = 3; } interface I { readonly x: i32; readonly z: i32; }', 'const y = g.x;', 'I', 'new G()'],
	'a getter inherited through a generic class': ['class B { id: i32 = 0; get x(): i32 { v = undefined; return 1; } } class C<T> extends B { c: T | null = null; } class G extends C<i32> { z: i32 = 3; } interface I { readonly x: i32; readonly z: i32; }', 'const y = g.x;', 'I', 'new G()'],
	'a getter behind an interface that extends a class': [`${getter} class P { readonly x: i32 = 1; } interface I extends P { }`, 'const y = g.x;', 'I', 'new G()'],
	'a method run by call()': ['class G { go(): void { } } class D extends G { override go(): void { v = undefined; } }', 'g.go.call(g);', 'G', 'new D()'],
	'a method behind a union key': ["class G { a(): i32 { return 1; } b(): i32 { v = undefined; return 2; } } function pick(): 'a' | 'b' { return 'b'; }", "const k: 'a' | 'b' = pick(); g[k]();", 'G', 'new G()'],
	'a method with a constant name behind a union key': ["const B = 'b'; class G { a(): void { } b(): void { } } class D extends G { override [B](): void { v = undefined; } } function pick(): 'a' | 'b' { return 'b'; }", 'g[pick()]();', 'G', 'new D()'],
	'a method that overrides with a constant name': ["const B = 'b'; class G { b(): void { } } class D extends G { override [B](): void { v = undefined; } }", 'g.b();', 'G', 'new D()'],
	'a getter of a literal with another field': ["interface I { readonly x: i32 } const o = { extra: 'e', get x(): i32 { v = undefined; return 1; } }; const w: I = o;", 'const y = g.x;', 'I', 'w'],
	'a getter that a generic class inherits': ['class B { id: i32 = 0; get x(): i32 { v = undefined; return 1; } } class C<T> extends B { c: T; constructor(c: T) { super(); this.c = c; } } interface I { readonly x: i32; readonly c: i32 }', 'const y = g.x;', 'I', 'new C<i32>(5)'],
	'a getter behind an iterator result': ['const a: IteratorResult<i32> = { get done(): false { v = undefined; return false; }, value: 4 };', 'const s = g.done;', 'IteratorResult<i32>', 'a'],
	'a function that replaced a method in a field': ['class G { static go(): void { } } const o = { run: G.go }; o.run = () => { v = undefined; };', 'o.run();', 'i32', '1'],
	'a function that replaced a method in a list': ['class G { static go(): void { } } const o = [G.go]; o[0] = () => { v = undefined; };', 'o[0]!();', 'i32', '1'],
	'a labelled jump out of a loop over a generator': ['function* gen(): Generator<i32> { try { yield 1; } finally { v = undefined; } }', 'a: { for (const x of gen()) { if (v === undefined) return "x"; break a; } return "y"; }', 'i32', '1'],
	'a labelled jump to an outer loop': ['function* gen(): Generator<i32> { try { yield 1; } finally { v = undefined; } }', 'a: for (let i = 0; i < 1; i++) { for (const x of gen()) { if (v === undefined) return "x"; continue a; } return "y"; }', 'i32', '1'],
	'a function run by call()': ['function lose(): void { v = undefined; }', 'lose.call(undefined);', 'i32', '1'],
	'a function run by apply()': ['function lose(): void { v = undefined; }', 'lose.apply(undefined, []);', 'i32', '1'],
	'a spread': [generator, 'const l = [...g];', 'Generator<i32>', 'make()'],
	'a list pattern': [generator, 'const [l] = g;', 'Generator<i32>', 'make()'],
	'a new set': [generator, 'const l = new Set<i32>(g);', 'Generator<i32>', 'make()'],
	'a loop over a generator': [generator, 'for (const l of g) {}', 'Generator<i32>', 'make()'],
	'a constructor with a loop': [generator + ' class C { n: i32 = 0; constructor(it: Generator<i32>) { for (const x of it) this.n += x; } }', 'const l = new C(g);', 'Generator<i32>', 'make()'],
	'a field initializer': ['function lose(): i32 { v = undefined; return 1; } class D { q: i32 = lose(); }', 'const d = new D();', 'i32', '1'],
	'a static field': ['function lose(): i32 { v = undefined; return 1; }', 'class D { static q: i32 = lose(); }', 'i32', '1'],
	'a base constructor': ['class B { constructor() { v = undefined; } } class D extends B { }', 'const d = new D();', 'i32', '1'],
	'a named callback': ['function lose(x: i32): void { v = undefined; }', '[1].forEach(lose);', 'i32', '1'],
	'a method behind an interface': ['interface I { go(): void; } class G implements I { go(): void { v = undefined; } }', 'g.go();', 'I', 'new G()'],
	'a method behind a union': ['interface I { go(): void; } class P { go(): void { } } const impl: I = { go(): void { v = undefined; } };', 'g.go();', 'P | I', 'impl'],
	'a function in a field': ['class G { go: () => void = () => { v = undefined; }; }', 'g.go();', 'G', 'new G()'],
	'a function value': ['', 'g();', '() => void', '() => { v = undefined; }'],
};
const guard = ([declarations, action, type, value], use) => `let v: i32 | undefined = 1; ${declarations}
	function f(g: ${type}): string { if (v !== undefined) { ${action} return String(${use}); } return ''; }\nconsole.log(f(${value}));`;
for (const [name, sources] of Object.entries(rejected)) test(`${name} proves nothing`, () => { for (const source of sources) assert.throws(() => compile(source), LOST, source); });
// Node cannot run a decorator.
const decorators = [
	['class E {} function dec(c: typeof E, k: ClassDecoratorContext<typeof E>): void { v = undefined; }', '@dec class D extends E {}', 'i32', '1'],
	['function init(_: undefined, c: ClassFieldDecoratorContext<H, i32>): (x: i32) => i32 { return (x: i32): i32 => { v = undefined; return x; }; } class H { @init x: i32 = 1; }', 'const h = new H();', 'i32', '1'],
	['function init(m: (this: H) => void, c: ClassMethodDecoratorContext<H, (this: H) => void>): void { c.addInitializer(function (this: H) { v = undefined; }); } class H { @init go(): void { } }', 'const h = new H();', 'i32', '1'],
];
test('a decorator can change a value', () => { for (const parts of decorators) assert.throws(() => compile(guard(parts, 'v + 1')), LOST, parts[0]); });
for (const [name, parts] of Object.entries(hidden)) test(`${name} can change a value`, () => assert.throws(() => compile(guard(parts, 'v + 1')), LOST));

test('a call can change a variable of a namespace import', () => {
	const files = { 'a.ts': 'export let v: i32 | undefined = 1; export const o: { k: i32 | undefined } = { k: 1 }; export function clear(): void { v = undefined; o.k = undefined; } export function idle(): void { }' };
	const build = (call, value) => compileSource(`import * as a from './a';\nfunction f(): i32 { if (${value} !== undefined) { a.${call}(); return ${value} + 1; } return 0; }\nconsole.log(f());`, { fileName: 'fixture.ts', files });
	for (const value of ['a.v', 'a.o.k']) { assert.throws(() => build('clear', value), LOST, value); build('idle', value); }
});

test('the number on the left of && needs a test', () => { for (const source of numbers) assert.throws(() => compile(`${source}\nconsole.log(f(0, 'ab'));`), NUMBER, source); });

const accepted = {
	'a list beside a getter with a number as its name': [
		`let v: i32 | undefined = 1; class G { list: i32[] = [3, 4]; get 0(): i32 { v = undefined; return 1; } }
			function f(g: G, bytes: Uint8Array, pair: [i32, i32]): i32 { let sum = 0; if (v !== undefined) for (let i = 0; i < 2; i++) sum += v + g.list[i]! + bytes[i]! + pair[0]; return sum; }
			console.log(f(new G(), new Uint8Array(2), [5, 6]), new G()[0], v);`,
	],
	'code without a hidden change': [
		['const pairs: string[][] = [[\'a\', \'b\']];', "let key = '', value = ''; [[key, value]] = pairs; return v + key + value;"], ['const points: { x: i32 }[] = [{ x: 4 }];', 'let x: i32 = 0; [{ x }] = points; return v + x;'],
		["const sizes = new Map<string, i32>([['a', 4]]);", "let key = '', size: i32 = 0; [[key, size]] = sizes; return v + key + size;"], ["const names = new Set<string[]>([['q']]);", "let name = ''; [[name]] = names; return v + name;"],
		["class Shape { area(): i32 { return 6; } edge(): i32 { return 10; } } const shape = new Shape(); function pick(): 'area' | 'edge' { return 'edge'; }", 'const size = shape[pick()](); return v + size;'],
		['const list: i32[] = [7, 8];', 'const step = list[Symbol.iterator]().next(); return step.done ? 0 : v + step.value;'],
		['class Counter { step: i32 = 4; next(n: i32): i32 { return n + this.step; } } const counter = new Counter();', 'const n = counter.next.call(counter, 2); return v + n;'],
		['interface Counted<T> { readonly size: i32; item: T; } function counted<T>(item: T): Counted<T> { return { get size(): i32 { v = undefined; return 1; }, item }; } const box = { size: 5, wide: 2 };', "const n = box.size; return v + n + (v > 3 ? counted('a').size : 0);"],
	].map(([declarations, body]) => `let v: i32 | undefined = 1; ${declarations} function reset(): void { v = undefined; }
		function f(): i32 | string { if (v !== undefined) { ${body} } return 0; }\nconsole.log(f()); reset(); console.log(f());`),
	'the number on the left of &&': [
		`function both(n: i32, s: string): string { const r: string | i32 = n && s; return typeof r === 'string' ? 's' + r.length : 'n' + r; } function real(n: f64, s: string): string { const r = n && s; return typeof r === 'string' ? 's' + r.length : 'n' + r; }
			function text(n: i32, s: string): string { return 'v' + (n && s) + \`\${n && s}\`; } function other(n: i32, s: string): i32 { const r = (n && s) || 'none'; return r.length; } function list(n: i32, l: i32[]): i32 { const r = n && l; return r ? r.length : -1; }
			function back(n: i32, s: string): i32 | string { return n && s; } function add(n: i32, s: string): string { let r = n && s; r += s; return r + r.length; } function show<N extends NativeNumeric>(v: string | N): string { return typeof v === 'string' ? v + '!' : 'n' + v; }
			for (const n of [0, 2]) console.log(both(n, 'ab'), real(n, 'ab'), text(n, 'ab'), other(n, 'ab'), list(n, [1, 2]), back(n, 'ab'), add(n, 'ab'), show(n && 'x')); console.log(real(NaN, 'ab'));`,
		`function or(n: f64): f64 { return n || 5; } function and(n: f64): f64 { return n && 5; } function or32(n: f32, m: f32): f32 { return n || m; } function text(n: f64, s: string): string { const r = n || s; return 'v' + r + (n && s); }
			function store(n: f64): string { let k = n, j = n; k ||= 5; j &&= 7; return k + ' ' + j; } for (const n of [NaN, 0, 2]) console.log(or(n), and(n), or32(n, 4), text(n, 'a'), store(n));`,
	],
	'operands of different types in a condition': [
		...['n && x', '!n || !x', 'n && s', 's && x && n', '!(n && (x || s))', '(n || s) && x', 'n && n > 1', 'l && n', '!l && s', 'd && x', 'l?.length && x'].map(test =>
			`function a(n: i32, x: boolean, s: string, l: i32[] | null, d: f64): string { let out = '', k = 0; if (${test}) out += 'if'; out += ${test} ? 'yes' : 'no'; while (${test}) { out += 'w'; if (k++ > 0) break; }
				do { out += 'd'; } while (k++ < 4 && (${test})); for (; ${test};) { out += 'f'; break; } return out; }
			for (const n of [0, 2]) for (const x of [true, false]) for (const s of ['', 'a']) console.log(a(n, x, s, null, n), a(n, x, s, [n], NaN));`),
		`interface I { id: i32 } class O { v: I | null = { id: 1 }; lose(): void { this.v = null; } } function a(o: O, c: I | null, s: string): string {
			let out = ''; o.v = { id: 2 }; o.lose(); if (!o.v && c) out += 'a'; if (o.v || c) out += 'b'; out += !o.v && s ? 'c' : 'd'; while (!o.v && c) { out += 'e'; o.v = c; } return out; }
			for (const c of [null, { id: 3 }]) for (const s of ['', 'x']) console.log(a(new O(), c, s));`,
	],
	'the left side of ?? or ||': [
		TEXT + `function f(b: string | undefined): string { ${OLD}const r = v ?? b; if (r === undefined) return 'none'; return r + r.length; } function g(b: string | undefined): string | undefined { ${OLD}return v || b; }
			function h(b: i32): string { ${OLD}const r = v ?? b; return typeof r === 'string' ? 's' + r.length : 'n' + (r + 1); } function k(b: string | undefined): string { ${OLD}return 'x' + (v ?? b) + (v ?? b ?? 'z'); }
			function m(b: string | undefined): i32 { ${OLD}v ??= b; v ||= 'mm'; return v.length; } async function n(b: string | undefined): Promise<string> { ${OLD}const r = v ?? b; await 0; return r ?? 'late'; }
			console.log(f('ab'), f(undefined), g('ab'), g(undefined), h(4), k('ab'), k(undefined), m('abc'), m(undefined)); n(undefined).then(x => { console.log(x); });`,
	],
	'a function that reads an outdated copy': [
		TEXT + `function f(l: i32[]): i32 { ${OLD}const x: string | undefined = v; if (x === undefined) return 3; let s = 0; l.forEach(k => { s += x.length + k; }); return s; }
			function g(l: i32[]): i32 { ${OLD}let x: string | undefined = v; if (x === undefined) x = 'dd'; let s = 0; l.forEach(k => { s += x.length + k; }); return s; } function h(): string { ${OLD}const x = v; const k = (): string => x ?? 'gone'; return k(); }
			console.log(f([1, 2]), g([1, 2]), h());`,
	],
	'variables that read each other': [
		`let first: string | null = null, last: string | null = null; function clear(): void { first = null; last = null; }
			function add(name: string): string { first = name; last = first; first = first ?? last; return first + last; } function put(name: string): string { if (last === null) { first = name; last = first; } else last = name; first = first ?? last; return first + last; }
			console.log(add('a'), add('b'), put('c')); clear(); console.log(put('d'), add('e'));`,
		`interface N { id: i32; next: N | null } let head: N | null = null, tail: N | null = null; function clear(): void { head = null; tail = null; }
			function push(id: i32): i32 { const node: N = { id, next: null }; if (tail === null) { head = node; tail = head; } else { tail.next = node; tail = node; } head = head ?? tail; tail = tail ?? head; return head.id * 10 + tail.id; }
			console.log(push(1), push(2), push(3)); clear(); console.log(push(4));`,
		`let a: string | undefined, b: string | undefined, c: string | undefined, d: string | undefined, e: string | undefined; function clear(): void { a = undefined; b = undefined; c = undefined; d = undefined; e = undefined; }
			function turn(n: i32): string { a = b ?? c ?? d ?? e ?? 'x'; b = c ?? d ?? e ?? 'y' + a; c = d ?? e ?? 'z' + a; d = e ?? 'w'; e = n > 1 ? a : b; const s = a + b + c + d + e; clear(); return s; }\nconsole.log(turn(1), turn(2));`,
	],
	'an outdated value in a place for all its types': [
		`interface S { close(): string } class A { s: S | undefined = { close: () => 'closed' }; n: i32 | undefined = 4; m: i32 | undefined; lose(): void { this.s = undefined; this.n = undefined; }
			run(k: boolean): string { if (!this.s || !this.n) return ''; if (k) this.lose(); this.s?.close(); const n = this.n, l: (i32 | undefined)[] = [this.n, 2], o: { v: i32 | undefined } = { v: this.n }; l.push(this.n ?? this.m); this.m = this.n;
				return (this.s?.close() ?? 'gone') + show(this.n) + show(n) + show(l[0]) + show(l[2]) + show(o.v) + show(this.m) + \`\${this.n}\` + String(this.n) + (n === undefined ? '-' : n + 1); } }
			function show(x: i32 | undefined): string { return x === undefined ? 'u' : 'n' + (x + 1); }\nconsole.log(new A().run(true), new A().run(false));`,
		LEVEL + `function f(): string { ${FIRST}const r = v ?? 'none'; return r + r.length + String(v ?? 'none') + [v ?? 'none'].length; }\nconsole.log(f());`,
		`let v: i32 | undefined; function set(): void { v = 7; } const l: i32[] = [1, 2, 3, 4, 5, 6, 7, 8]; function f(): i32 { ${FIRST}const r = v ?? 0; return r + Math.max(v ?? 0, 3) + l[v ?? 0]! + l[r]!; }\nconsole.log(f());`,
	],
	'a swap of narrowed values': [
		`type T = i32 | undefined; function f(p: T, q: T): string { let a: T = p, b: T = q; if (b === undefined) { [b, a] = [a, b]; } return String(a) + ' ' + String(b); } function g(p: T): string { let a: T = p, b: T; if (a === undefined) return 'none'; ({ x: a, y: b } = { x: undefined, y: a }); return String(a) + ' ' + String(b); }
			function sum(l: i32[]): i32 { let a: T, b: T; [a, b] = [1, 2]; l.forEach(x => { a = x; }); [a, b] = [b, 4]; return a + b; }\nconsole.log(f(1, undefined), f(1, 2), g(1), sum([1, 2]));`,
	],
	'tests after a hidden change': Object.values(hidden).map(parts => guard(parts, 'v ?? 9')),
	'tests and uses in all places': [
		run(CALL + 'if (n > 5 && this.v !== undefined) return this.v + 1; return 8;', { n: 9 }),
		run(CALL + 'if (n > 5 || this.v === undefined) return 7; return this.v + 1;', { n: 1 }),
		run(CALL + 'if (!this.v) return 1; return this.v + 1;'),
		run(CALL + "if (!this.v) return 'zero ' + (this.v ?? 'gone'); return 'x';", { type: 'i32 | string' }),
		run(CALL + "return 'v' + (n > 2 || this.v !== undefined ? this.v ?? 9 : 4);", { n: 3, type: 'i32 | string' }),
		run('this.v = this.lose() + 1; return this.v + 1;', { members: TAKE }),
		run(START + 'if (n > 2) { this.lose(); return 7; } return this.v + 1;', { n: 1 }),
		run(START + 'while (true) { this.lose(); if (n > 2) break; return 1; } return this.v ?? 9;', { n: 9 }),
		run(START + 'try { this.lose(); return 7; } catch { return this.v ?? 9; }', { members: FAIL }),
		run('if (this.v === this.lose()) return this.v ?? 9; return 0;', { members: TAKE }),
		run(CALL + "this.v &&= 7; return String(this.v ?? 'gone');", { type: 'i32 | string' }),
		run(CALL + 'this.v ??= 7; return this.v + 1;'),
		run(CALL + "return String((this.v) ?? 9) + String((this.v) || 8);", { type: 'i32 | string' }),
		run(CALL + 'switch ((this.v)) { case undefined: return 4; case 1: return 5; } return 6;'),
		`let v: i32 | undefined = 1; function lose(): i32 { v = undefined; return 2; } const f = (a: i32 = v !== undefined ? lose() + (v ?? 9) : 0): i32 => a;\nconsole.log(f());`,
	],
	'a value that reads its own variable': [
		"let name: string | undefined; const clear = (): void => { name = undefined; }; clear(); name = name ?? 'default';\nconsole.log(name);",
		`let on: boolean | undefined, n: i32 | undefined; function clear(): void { on = undefined; n = undefined; }
			function f(): i32 { n = n ?? 5; clear(); n = n ?? 6; const k = n; n = k; n = n + 1; clear(); on = on || on; return (n ?? 100) + k + (on === undefined ? 1 : 0); }\nconsole.log(f());`,
		`let a: string | undefined, b: string | undefined, c: string | undefined; function clear(): void { a = undefined; }
			function turn(rounds: i32): string { let out = ''; for (let i = 0; i < rounds; i++) { const old = a; a = b ?? c ?? 'a' + i; b = c ?? old; c = old ?? a; if (i % 3 === 2) clear(); out += (a ?? '-') + (b ?? '-') + (c ?? '-') + ' '; } return out; }\nconsole.log(turn(9));`,
	],
	'a member test proves its object': [
		`interface Ok { ok: true; value: i32; } interface Bad { ok: false; error: string; }
			class A { r: Ok | Bad = { ok: true, value: 3 }; log(s: string): void { console.log(s); } run(): i32 { this.log('start'); if (!this.r.ok) return 0; return this.r.value; } }\nconsole.log(new A().run());`,
		...['if (this.n?.on) return this.n.id; return 1;', 'if (!this.n?.on) return 0; return this.n.id;', 'if (this.n?.has(3)) return this.n.id; return 1;'].map(body =>
			`class N { on: boolean = true; id: i32 = 4; has(x: i32): boolean { return x > 2; } }
			class A { n: N | undefined = new N(); log(s: string): void { console.log(s); } run(): i32 { this.log('start'); ${body} } }\nconsole.log(new A().run());`),
	],
	'names of a pattern cannot change': [
		run(START + '[this.l[this.v]] = [5]; return this.l[1];', { members: `${FIELD} l: i32[] = [0, 0, 0];` }),
		run('const { v } = this; if (v === undefined) return 0; this.lose(); return v + 1;'),
		`function f(p: [i32 | undefined, i32], g: () => void): i32 { const [a, b] = p; if (a === undefined) return 0; g(); return a + b; }\nconsole.log(f([1, 2], () => {}));`,
		`interface O { min: i32 | undefined } function go(): void { } function run({ min }: O): i32 { if (min === undefined) return 0; go(); return min + 1; }\nconsole.log(run({ min: 4 }));`,
		`function show(k: string): void { console.log(k); } function sum(map: Map<string, i32 | undefined>): i32 { let s = 0; for (const [k, x] of map) { if (x === undefined) continue; show(k); s += x; } return s; }
			console.log(sum(new Map<string, i32 | undefined>([['a', 1], ['b', undefined]])));`,
	],
	'a store on every path': [
		`let cache: i32[] | null = null; function log(): void { } function get(): i32[] { log(); if (cache === null) { cache = [1, 2]; } return cache; }\nconsole.log(get().length);`,
		run('if (this.v === undefined) { const x = this.load(); this.v = x * 2; } return this.v + 1;', { members: 'v: i32 | undefined; load(): i32 { return 4; }' }),
		run('if (this.lose() > 1) this.v = 1; else this.v = 2; return this.v + 1;', { members: TAKE }),
		run('switch (this.lose()) { case 2: this.v = 1; break; default: this.v = 2; } return this.v + 1;', { members: TAKE }),
		run('this.v = 1; for (let i = 0; i < 3; i++) { const x: i32 = this.v + 1; this.lose(); this.v = x; } return this.v;'),
	],
	'a pattern that stores the tested value itself': [
		`class A { v: string | undefined; get x(): string { this.v = undefined; return 'g'; } load(o: { x: string }): i32 { ({ x: this.v } = o); return this.v.length; } }
			const a = new A(); console.log(a.load({ x: 'abc' }), a.x);`,
		`class L { items: i32[] = [4, 5]; *[Symbol.iterator](): Generator<i32> { yield* this.items; } } let a: i32 | undefined, b: i32 | undefined; function reset(): void { a = undefined; b = undefined; }
			function f(l: L): i32 { [a, b] = l; return a + b; }\nconsole.log(f(new L())); reset(); console.log(a === undefined);`,
	],
	'a field of a class behind an intersection': [
		`let v: i32 | undefined = 1; class Other { get x(): i32 { v = undefined; return 1; } go(): void { } } class P { x: i32 = 1; } interface W { go(): void } class Q extends P { go(): void { } }
			function f(g: W): i32 { if (v !== undefined && g instanceof P) { const y = g.x; return v + y; } return 0; } function h(g: P & W): i32 { if (v !== undefined) { const y = g.x; return v + y; } return 0; }
			console.log(f(new Q()), h(new Q())); console.log(new Other().x);`,
	],
	'a test that a constant keeps': [
		`let v: string | undefined; function lose(k: i32): void { if (k > 1) v = undefined; } function f(k: i32): i32 { v = 'q'; lose(k); const x = v; const ok = x !== undefined && k > 0, no = !ok; if (no) return 7; return x.length; }
			function g(k: i32): i32 { v = 'q'; lose(k); const x = v; const gone = !x; const there = !gone; return there ? x.length : 3; }\nconsole.log(f(0), f(1), f(2), g(0), g(2));`,
	],
	'a local variable while a function waits': [
		`interface D { a: i32 } async function get(k: i32): Promise<D> { if (k > 2) throw new Error('x'); return { a: k }; } function read(d: D): i32 { return d.a; }
			async function f(n: i32): Promise<i32> { try { for (let i = 0; i < 9; i++) { while (true) { let d: D | null = null; try { d = await get(n + i); } catch { break; } const x = read(d); if (x > 1) return x; break; } } } finally { console.log('end'); } return -1; }
			f(0).then(x => { console.log(x); return f(3); }).then(x => { console.log(x); });`,
	],
	'operations that cannot change the value': [
		`interface State { target: i32 | undefined; count: i32; } function run(s: State): i32 { if (s.target === undefined) return 0; s.count = 1; return s.target; }\nconsole.log(run({ target: 4, count: 0 }));`,
		`class A { constructor(private readonly v?: i32) {} call(): void { } run(): i32 { if (this.v === undefined) return 0; this.call(); return this.v + 1; } }\nconsole.log(new A(3).run());`,
		...[['list: A[] = [];', 'this.list.push(this);'], ['map: Map<string, A> = new Map();', "this.map.set('a', this);"], ['bytes: Uint8Array = new Uint8Array(4);', 'this.bytes[0] = 3;'],
			["map: Map<string, i32> = new Map([['a', 2]]);", 'let s = 0; for (const [k, x] of this.map) s += x;'], ['', 'const t = Date.now();'],
			['w: i32 = 0;', 'this.w = 4; console.log(JSON.stringify({ x: 1, y: this.w }));']]
			.map(([field, action]) => run(START + action + ' return this.v + 1;', { members: `v: i32 | undefined = 1; ${field}` })),
	],
	'a record of a class or a number': [`class Row { n: i32 = 4; } const rows: (Row | i32 | null)[] = [new Row(), 5, null];
		function show(i: i32): i32 { const v = rows[i]; if (v === null) return -1; return typeof v === 'number' ? v + 1 : v.n; }\nconsole.log(show(0), show(1), show(2));`],
	'a member of the base class': [`class Base { run(): i32 { return 1; } } class Menu extends Base { override run(): i32 { return 2; } } class Game extends Base { override run(): i32 { return 3; } }
		const stack: Base[] = [new Menu()]; if (stack[0] instanceof Menu) { stack.pop(); stack.push(new Game()); console.log(stack[0].run()); }`],
};
// Gives the names of each program an ending and joins the programs.
const merge = sources => sources.map((source, id) => {
	const names = new Set(ts.createSourceFile('a.ts', source, ts.ScriptTarget.Latest).statements.flatMap(item => ts.isVariableStatement(item) ? item.declarationList.declarations.map(one => one.name.text) : item.name?.text ?? []));
	return source.replace(/(?<![.\w'])[A-Za-z]\w*/g, name => names.has(name) ? `${name}_${id}` : name);
}).join('\n');
for (const [name, sources] of Object.entries(accepted)) test(`${name}, compared with Node`, { timeout: 300000 }, t => {
	const source = merge(sources), logs = nodeLogs(source);
	assert.deepEqual(logs, sources.flatMap(item => nodeLogs(item)));
	return compareTyped(t, source, logs, () => {});
});
test('many stores of variables that read each other compile quickly', () => {
	const names = [0, 1, 2, 3], stores = Array.from({ length: 24 }, (_, id) => {
		const [to, a, b] = [0, 1 + (id >> 2) % 3, 2 + (id >> 2) % 2].map(step => 'v' + (id + step) % 4);
		return `${to} = ${a} ?? ${b} ?? 'x'; if (i === ${id % 2}) out += ${to}.length;`;
	});
	const source = `${names.map(id => `let v${id}: string | undefined = '${id}';`).join(' ')} function clear(): void { ${names.map(id => `v${id} = undefined;`).join(' ')} }
		function turn(): string { let out = ''; for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) for (let k = 0; k < 2; k++) { ${stores.join('\n')} clear(); } return out; }\nconsole.log(turn());`;
	const started = performance.now();
	compile(source);
	const time = performance.now() - started;
	assert.ok(time < 20000, `${time} ms`);
});
