// SilicTS flow of narrowed values through control flow and hidden calls. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { compileSource } from '../compiler/index.mjs';
import { nodeLogs } from './list-programs.mjs';
import { compareTyped } from './typed-executors.mjs';

const LOST = /This narrowing is invalid after a call/;
const compile = source => compileSource(source, { fileName: 'fixture.ts' });
const FIELD = 'v: i32 | undefined = 1; lose(): void { this.v = undefined; }';
const TAKE = 'v: i32 | undefined = 1; lose(): i32 { this.v = undefined; return 2; }';
const FAIL = `v: i32 | undefined = 1; lose(): i32 { this.v = undefined; throw new Error('x'); }`;
// A class whose method `run` has this body.
const run = (body, { members = FIELD, type = 'i32', n } = {}) =>
	`class A { ${members} run(${n === undefined ? '' : 'n: i32'}): ${type} { ${body} } }\nconsole.log(new A().run(${n ?? ''}));`;
const START = 'if (this.v === undefined) return 0; ', CALL = START + 'this.lose(); ';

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
	'an alias as the target of a loop': [`class B { v: i32 | undefined = 1; } const a = new B(), b = a; function f(): i32 { if (a.v !== undefined) { for (b.v of [2, undefined]) {} return a.v + 1; } return 0; }\nconsole.log(f());`],
};
// Code that runs without a visible call: declarations, action, type and value of `g`.
const generator = 'function* make(): Generator<i32> { v = undefined; yield 1; }', getter = 'class G { get x(): i32 { v = undefined; return 1; } }';
const hidden = {
	'a getter behind an interface': ['interface I { readonly x: i32; } class G implements I { get x(): i32 { v = undefined; return 1; } }', 'const y = g.x;', 'I', 'new G()'],
	'a getter behind an abstract field': ['abstract class B { abstract x: i32; } class G extends B { get x(): i32 { v = undefined; return 1; } set x(y: i32) { } }', 'const y = g.x;', 'B', 'new G()'],
	'a setter behind an abstract field': ['abstract class B { abstract x: i32; } class G extends B { get x(): i32 { return 1; } set x(y: i32) { v = undefined; } }', 'g.x = 3;', 'B', 'new G()'],
	'a getter read by a pattern': [getter, 'const { x } = g;', 'G', 'new G()'],
	'a getter read by the pattern of a loop': [getter, 'for (const { x } of g) {}', 'G[]', '[new G()]'],
	'a getter behind a union key': ["class G { get x(): i32 { v = undefined; return 1; } get y(): i32 { return 2; } } function pick(): 'x' | 'y' { return 'x'; }", "const k: 'x' | 'y' = pick(); const q = g[k];", 'G', 'new G()'],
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
test('a decorator can change a value', () => assert.throws(() => compile(guard(['class E {} function dec(c: typeof E, k: ClassDecoratorContext<typeof E>): void { v = undefined; }', '@dec class D extends E {}', 'i32', '1'], 'v + 1')), LOST));
for (const [name, parts] of Object.entries(hidden)) test(`${name} can change a value`, () => assert.throws(() => compile(guard(parts, 'v + 1')), LOST));

const accepted = {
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
	'operations that cannot change the value': [
		`interface State { target: i32 | undefined; count: i32; } function run(s: State): i32 { if (s.target === undefined) return 0; s.count = 1; return s.target; }\nconsole.log(run({ target: 4, count: 0 }));`,
		`class A { constructor(private readonly v?: i32) {} call(): void { } run(): i32 { if (this.v === undefined) return 0; this.call(); return this.v + 1; } }\nconsole.log(new A(3).run());`,
		...[['list: A[] = [];', 'this.list.push(this);'], ['map: Map<string, A> = new Map();', "this.map.set('a', this);"], ['bytes: Uint8Array = new Uint8Array(4);', 'this.bytes[0] = 3;'],
			["map: Map<string, i32> = new Map([['a', 2]]);", 'let s = 0; for (const [k, x] of this.map) s += x;'], ['', 'const t = Date.now();'],
			['w: i32 = 0;', 'this.w = 4; console.log(JSON.stringify({ x: 1, y: this.w }));']]
			.map(([field, action]) => run(START + action + ' return this.v + 1;', { members: `v: i32 | undefined = 1; ${field}` })),
	],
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
