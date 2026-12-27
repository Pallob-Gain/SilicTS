// SilicTS programs that copy functions with a this and build records from other records. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareAll } from './compare-programs.mjs';

test('a record takes a function that can read each of its fields', t => compareAll(t, [
	['nn-default', `
		const base = { v: 1, show() { return this.v; } };
		const mk = (v?: i32) => ({ ...base, v: v ?? 9 });
		console.log(mk().show(), mk(3).show());
	`, '9 3'],
	['cond', `
		const base = { v: 1, run() { return this.v * 10; } };
		const on = [1].length > 0;
		const b = { ...base, v: on ? 4 : 5 }; console.log(b.run());
	`, '40'],
	['max', `
		const base = { v: 1, run() { return this.v * 10; } };
		const l = [3, 4];
		const b = { ...base, v: Math.max(l[0], l[1]) }, c = { ...base, v: Math.min(2, l[1]) }; console.log(b.run(), c.run());
	`, '40 20'],
	['indexof', `
		const base = { v: 1, run() { return this.v * 10; } };
		const l = ['a', 'b'];
		const b = { ...base, v: l.indexOf('b') }, c = { ...base, v: l.length }; console.log(b.run(), c.run());
	`, '10 20'],
	['constexpr', `
		const base = { v: 1, run() { return this.v * 10; } };
		const b = { ...base, v: 2 * 3 }, c = { ...base, v: -4 }, d = { ...base, v: +5 }, e = { ...base, v: 60 * 60 * 24 }; console.log(b.run(), c.run(), d.run(), e.run());
	`, '60 -40 50 864000'],
	['map-parse', `
		const base = { v: 1, run() { return this.v * 10; } };
		const m = new Map([['a', 3]]);
		const b = { ...base, v: m.get('a') ?? 0 }, c = { ...base, v: m.get('b') ?? 7 }; console.log(b.run(), c.run());
	`, '30 70'],
	['or-default', `
		const base = { v: 1, run() { return this.v * 10; } };
		const f = (n: i32) => ({ ...base, v: n || 8 }); console.log(f(0).run(), f(2).run());
	`, '80 20'],
	['get-direct', `
		const base = { v: 1, run: function () { return this.v * 10; } };
		const f = (n?: i32) => ({ v: n ?? 8, run: base.run }); console.log(f().run(), f(2).run());
	`, '80 20'],
	['reduce', `
		const base = { v: 1, run: function () { return this.v * 10; } };
		const c = { v: [1, 2, 3].reduce((a, b) => a + b, 0), run: base.run }; console.log(c.run());
	`, '60'],
	['float-cond', `
		const base = { v: 0.5, run() { return this.v * 10; } };
		const on = [1].length > 0;
		const b = { ...base, v: on ? 0.25 : 1.5 }; console.log(b.run());
	`, '2.5'],
	['float-nn', `
		const base = { v: 0.5, run() { return this.v * 10; } };
		const mk = (v?: f32) => ({ ...base, v: v ?? 0.25 }); console.log(mk().run(), mk(1.5).run());
	`, '2.5 15'],
	['text-nn', `
		const base = { v: 'a', run() { return this.v + '!'; } };
		const mk = (v?: string) => ({ ...base, v: v ?? 'z' }); console.log(mk().run(), mk('q').run());
	`, 'z! q!'],
	['bool-cond', `
		const base = { v: false, run() { return this.v ? 'on' : 'off'; } };
		const mk = (n: i32) => ({ ...base, v: n > 2 }); console.log(mk(1).run(), mk(3).run());
	`, 'off on'],
	['enum', `
		enum Mode { Off, On }
		const base = { mode: Mode.Off, isOn() { return this.mode === Mode.On; } };
		const b = { ...base, mode: Mode.On };
		console.log(b.isOn(), b.mode);
	`, 'true 1'],
	['enum-param', `
		enum Mode { Off, On }
		const base = { mode: Mode.Off, isOn() { return this.mode === Mode.On; } };
		const mk = (mode: Mode) => ({ ...base, mode });
		console.log(mk(Mode.On).isOn(), mk(Mode.Off).mode);
	`, 'true 0'],
	['enum-text', `
		enum Mode { Off = 'off', On = 'on' }
		const base = { mode: Mode.Off, isOn() { return this.mode === Mode.On; } };
		const mk = (mode: Mode) => ({ ...base, mode });
		console.log(mk(Mode.On).isOn(), mk(Mode.Off).mode);
	`, 'true off'],
	['override', `
		const base = { detail() { return 'a'; }, show() { return this.detail(); } };
		const a = { ...base, detail() { return 'b'; } };
		console.log(a.show());
	`, 'b'],
	['override-num', `
		const base = { step() { return 1; }, run() { return this.step() * 10; } };
		const b = { ...base, step() { return 2; } };
		console.log(b.run());
	`, '20'],
	['override-arrow', `
		const base = { step: () => 1, run() { return this.step() * 10; } };
		const b = { ...base, step: () => 2 }, c = { ...base, step: function () { return 3; } };
		console.log(b.run(), c.run());
	`, '20 30'],
	['override-getter', `
		const base = { name: 'a', show() { return this.name; } };
		const a = { ...base, get name() { return 'b'; } };
		console.log(a.show());
	`, 'b'],
	['override-params', `
		const base = { add(a: i32, b: i32) { return a + b; }, run() { return this.add(1, 2); } };
		const b = { ...base, add(a: i32, b: i32) { return a * b * 10; } };
		console.log(b.run());
	`, '20'],
	['override-void', `
		const log: string[] = [];
		const base = { on() { log.push('base'); }, fire() { this.on(); return log.length; } };
		const b = { ...base, on() { log.push('b'); } }; b.fire(); base.fire();
		console.log(log.join());
	`, 'b,base'],
	['union-call', `
		type Ev = { t: 'a'; x: i32 } | { t: 'b'; s: string };
		function show(this: Ev) { return this.t === 'a' ? 'x' + this.x : this.s; }
		console.log(show.call({ t: 'b', s: 'q' }), show.call({ t: 'a', x: 4 }));
	`, 'q x4'],
	['union-call-var', `
		type Ev = { t: 'a'; x: i32 } | { t: 'b'; s: string };
		function show(this: Ev) { return this.t === 'a' ? 'x' + this.x : this.s; }
		const evs: Ev[] = [{ t: 'b', s: 'q' }, { t: 'a', x: 4 }];
		for (const e of evs) console.log(show.call(e));
		const one: Ev = { t: 'a', x: 9 }; console.log(show.apply(one));
	`, 'q', 'x4', 'x9'],
	['union-place', `
		type Ev = { t: 'a'; show(this: Ev): string } | { t: 'b'; show(this: Ev): string };
		function show(this: Ev) { return this.t; }
		const a: Ev = { t: 'a', show };
		console.log(a.show());
	`, 'a'],
	['union-place-fields', `
		type Ev = { t: 'a'; x: i32; show(this: Ev): string } | { t: 'b'; s: string; show(this: Ev): string };
		function show(this: Ev) { return this.t === 'a' ? 'x' + (this.x + 1) : this.s; }
		const l: Ev[] = [{ t: 'a', x: 1, show }, { t: 'b', s: 'q', show }];
		for (const e of l) console.log(e.show());
	`, 'x2', 'q'],
	['union-factory', `
		type Ev = { t: 'a'; x: i32; show(this: Ev): string } | { t: 'b'; s: string; show(this: Ev): string };
		function show(this: Ev) { return this.t === 'a' ? 'x' + (this.x + 1) : this.s; }
		const mkA = (x: i32): Ev => ({ t: 'a', x, show }), mkB = (s: string): Ev => ({ t: 'b', s, show });
		console.log(mkA(3).show(), mkB('w').show());
	`, 'x4 w'],
	['union-own-kind', `
		type A = { t: 'a'; x: i32; show(this: A | B): string }; type B = { t: 'b'; s: string; show(this: A | B): string };
		function show(this: A | B) { return this.t === 'a' ? 'x' + (this.x + 1) : this.s; }
		const a: A = { t: 'a', x: 1, show }, b: B = { t: 'b', s: 's', show };
		console.log(a.show(), b.show());
	`, 'x2 s'],
	['union-classes', `
		class P { x = 1; } class Q { s = 'q'; }
		function show(this: P | Q) { return this instanceof P ? 'x' + this.x : this.s; }
		console.log(show.call(new P()), show.call(new Q()));
	`, 'x1 q'],
	['wider-readonly', `
		interface HasTag { readonly tag?: string }
		interface Item { tag: string; text(this: HasTag): string }
		function text(this: HasTag) { return this.tag ?? '-'; }
		const mk = (tag: string): Item => ({ tag, text });
		console.log(mk('t').text());
	`, 't'],
	['wider-optional', `
		interface HasTag { tag?: string }
		interface Item { tag: string; text(this: HasTag): string }
		function text(this: HasTag) { return this.tag ?? '-'; }
		const mk = (tag: string): Item => ({ tag, text });
		console.log(mk('t').text());
	`, 't'],
	['wider-null', `
		interface N { v: i32 | null }
		interface Item { v: i32; text(this: N): string }
		function text(this: N) { return this.v === null ? '-' : 'v' + (this.v + 1); }
		const mk = (v: i32): Item => ({ v, text });
		console.log(mk(4).text());
	`, 'v5'],
	['base-interface', `
		interface Shape { name: string } interface Sq extends Shape { w: i32; label(this: Shape): string }
		function label(this: Shape) { return '<' + this.name + '>'; }
		const s: Sq = { name: 'sq', w: 2, label };
		console.log(s.label());
	`, '<sq>'],
	['base-link', `
		interface Node0 { name: string; next: Node0 | null; path(this: Node0): string }
		function path(this: Node0): string { return this.name + (this.next ? '/' + this.next.path() : ''); }
		const a: Node0 = { name: 'a', next: null, path }, b: Node0 = { name: 'b', next: a, path };
		console.log(b.path());
	`, 'b/a'],
	['numkey', `
		const base = { v: 1, show() { return this.v; } };
		const a = { ...base, v: 2, 7: 'x' };
		console.log(a.show());
	`, '2'],
	['generic-this', `
		interface Box<T> { value: T }
		function first<T>(this: Box<T>): T { return this.value; }
		const b = { value: 'w', first }, c = { value: 4, first };
		console.log(b.first(), c.first());
	`, 'w 4'],
	['pattern-this', `
		const base = { w: 2, color: 1, area() { const { w } = this; return w; } };
		const b = { ...base, color: 'red' };
		console.log(b.area(), b.color);
	`, '2 red'],
	['pattern-this-two', `
		const base = { w: 2, h: 3, color: 1, area() { const { w, h: q = 1 } = this; return w * q; } };
		const b = { ...base, w: 5, color: null };
		console.log(b.area());
	`, '15'],
	['handler', `
		type Handler = { onClick: () => string };
		const menu = { open: 1, onClick() { return 'menu' + this.open; } };
		function button(h: Handler) { return { open: false, onClick: h.onClick }; }
		console.log(menu.onClick(), button({ onClick: () => 'x' }).onClick());
	`, 'menu1 x'],
	['handler-place', `
		interface Handler { onClick: () => string } interface Button { open: boolean; onClick: () => string }
		const menu = { open: 1, onClick() { return 'menu' + this.open; } };
		function button(h: Handler): Button { return { open: false, onClick: h.onClick }; }
		console.log(menu.onClick(), button({ onClick: () => 'x' }).onClick());
	`, 'menu1 x'],
	['handler-destructure', `
		interface Props { onClick: () => string; label: string }
		const menu = { open: 1, label: 2, onClick() { return 'menu' + this.open + this.label; } };
		function button({ onClick, label }: Props) { return { open: false, label, onClick }; }
		console.log(menu.onClick(), button({ onClick: () => 'x', label: 'l' }).onClick());
	`, 'menu12 x'],
	['handler-param', `
		const menu = { open: 1, run() { return 'menu' + this.open; } };
		function button(run: () => string) { return { open: false, run }; }
		console.log(menu.run(), button(() => 'x').run());
	`, 'menu1 x'],
	['handler-two-this', `
		interface Handler { state: string; onClick: () => string }
		const menu = { state: 1, onClick() { return 'menu' + this.state; } };
		const door: Handler = { state: 'shut', onClick: function () { return 'door ' + this.state; } };
		function button(h: Handler): Handler { return { state: 'new', onClick: h.onClick }; }
		console.log(menu.onClick(), button(door).onClick());
	`, 'menu1 door new'],
	['handler-null-place', `
		interface Handler { onClick: (() => string) | null } interface Button { open: boolean | null; onClick: (() => string) | null }
		const menu = { open: 1, onClick() { return 'menu' + this.open; } };
		function button(h: Handler): Button { return { open: null, onClick: h.onClick }; }
		console.log(menu.onClick(), button({ onClick: () => 'x' }).onClick!());
	`, 'menu1 x'],
	['param-u8', `
		function f(o = { x: 1, show: () => 'a' }) { return o.x; }
		const w: u8 = 7; console.log(f({ x: w, show: () => 'b' }), f());
	`, '7 1'],
	['param-trunc', `
		function f(o = { x: 1, show: () => 'a' }) { return o.x; }
		const w = 7.5; console.log(f({ x: Math.trunc(w), show: () => 'b' }), f());
	`, '7 1'],
	['list-field', `
		const base = { items: [1], count() { return this.items.length; } };
		const b = { ...base, items: [2, 3] }, c = { ...base, items: [...base.items, 4, 5] }; console.log(b.count(), c.count());
	`, '2 3'],
	['list-of-text-empty', `
		interface L { items: string[]; count(): i32 }
		const base: L = { items: [], count() { return this.items.length; } };
		const b: L = { ...base, items: ['a'] }, c = { ...base, items: ['q', 'r'] }; console.log(b.count(), c.count());
	`, '1 2'],
	['null-field', `
		const base: { v: i32 | null; show(): string } = { v: null, show() { return 'v' + this.v; } };
		const b = { ...base, v: 4 }, c = { ...base, v: null }; console.log(b.show(), c.show());
	`, 'v4 vnull'],
	['class-instance-method', `
		class C { v = 1; show() { return 'c' + this.v; } }
		const a = { v: 2, show() { return 'a' + this.v; } };
		const b = { ...a, v: 3 }; console.log(new C().show(), b.show());
	`, 'c1 a3'],
	['literal-text', `
		type S = 'on' | 'off'; interface L { s: S; flip(): S }
		const a: L = { s: 'on', flip() { this.s = this.s === 'on' ? 'off' : 'on'; return this.s; } };
		const b: L = { ...a, s: 'off' }; console.log(a.flip(), b.flip());
	`, 'off on'],
	['wider-bump', `
		interface N { v: i32 | null }
		interface Item { v: i32; bump(this: N): void }
		function bump(this: N) { this.v = (this.v ?? 0) + 1; }
		const mk = (v: i32): Item => ({ v, bump });
		const m = mk(4); m.bump(); console.log(m.v + 1);
	`, '6'],
	['nested-cond', `
		const base = { p: { x: 1 }, sum() { return this.p.x + 1; } };
		const mk = (n?: i32) => ({ ...base, p: { x: n ?? 7 } }); console.log(mk().sum(), mk(3).sum());
	`, '8 4'],
	['list-cond', `
		const base = { l: [1], sum() { return this.l[0] + 1; } };
		const mk = (n?: i32) => ({ ...base, l: [n ?? 7, 4] }); console.log(mk().sum(), mk(3).sum());
	`, '8 4'],
	['generic-factory', `
		const base = { v: 1, w: 'w', run() { return this.v * 10; } };
		const mk = <T,>(w: T) => ({ v: 4, w, run: () => base.v }); console.log(mk('q').run(), mk(3).w);
	`, '1 3'],
	['generic-factory-fn', `
		function twice(this: { v: i32 }): i32 { return this.v * 2; }
		function mk<T,>(tag: T) { return { v: 4, tag, twice }; }
		console.log(mk('q').twice(), mk(3).twice());
	`, '8 8'],
	['generic-own-shared', `
		function box<T,>(value: T) { return { value, get: function () { return this.value; } }; }
		const a = box('x'), b = box(3); const c = { value: 'z', get: a.get }; console.log(a.get(), b.get(), c.get());
	`, 'x 3 z'],
	['two-kinds-literal', `
		type Shape = { kind: 'c'; r: i32; area(): i32 } | { kind: 's'; w: i32; area(): i32 };
		const c: Shape = { kind: 'c', r: 2, area() { return this.r * 3; } }, s: Shape = { kind: 's', w: 5, area() { return this.w * this.w; } };
		for (const x of [c, s]) console.log(x.area());
	`, '6', '25'],
	['prototype-objects', `
		const animal = { name: 'x', legs: 4, info() { return this.name + ':' + this.legs; } };
		const make = (name: string, legs = 4) => ({ ...animal, name, legs }); console.log(make('cat').info(), make('bird', 2).info());
	`, 'cat:4 bird:2'],
	['options-merge', `
		interface Opt { ms: i32; label: string; tag(): string }
		const defaults: Opt = { ms: 100, label: 'd', tag() { return this.label + this.ms; } };
		function start(o: { ms?: i32; label?: string }) { return { ...defaults, ms: o.ms ?? defaults.ms, label: o.label ?? defaults.label }; }
		console.log(start({}).tag(), start({ ms: 5 }).tag(), start({ label: 'z' }).tag());
	`, 'd100 d5 z100'],
	['state-machine', `
		type State = 'idle' | 'run'; const machine = { state: 'idle' as State, count: 0, next() { this.state = this.state === 'idle' ? 'run' : 'idle'; this.count++; return this.state; } };
		const other = { ...machine, state: 'run' as State }; console.log(machine.next(), other.next(), other.count);
	`, 'run idle 1'],
	['list-of-copies', `
		const base = { id: 0, on: false, text() { return this.id + (this.on ? '+' : '-'); } };
		const l = [1, 2, 3].map(id => ({ ...base, id, on: id % 2 === 1 })); console.log(l.map(x => x.text()).join());
	`, '1+,2-,3+'],
	['sensor', `
		interface Sensor { name: string; last: f32 | null; read(): f32 | null; text(): string }
		const proto: Sensor = { name: '', last: null, read() { return this.last; }, text() { return this.name + '=' + (this.read() ?? 'none'); } };
		const t: Sensor = { ...proto, name: 't', last: 21.5 }, h: Sensor = { ...proto, name: 'h' }; console.log(t.text(), h.text());
	`, 't=21.5 h=none'],
	['callbacks-in-table', `
		interface Cmd { name: string; run(this: Cmd, n: i32): string }
		function run(this: Cmd, n: i32) { return this.name + n; }
		const table: Record<string, Cmd> = { a: { name: 'A', run }, b: { name: 'B', run } }; for (const k of ['a', 'b']) console.log(table[k].run(3));
	`, 'A3', 'B3'],
	['class-field-fn', `
		class Btn { label = 'b'; onTap: () => string = () => 'none'; } 
		const menu = { label: 3, onTap: function () { return 'm' + (this.label + 1); } };
		const b = new Btn(); b.onTap = () => 'tap' + b.label; const v = { label: 'copy', onTap: b.onTap }; console.log(menu.onTap(), v.onTap());
	`, 'm4 tapb'],
	['plain', `const mk = (n?: i32) => ({ x: n ?? 7 }); const r = mk(); const s: { x: i32 } = r; console.log(s.x);`, '7'],
	['list', `const mk = (n?: i32) => [n ?? 7, 4]; const r = mk(); const s: i32[] = r; console.log(s[0]);`, '7'],
	['nested', `const mk = (n?: i32) => ({ p: { x: n ?? 7 } }); const r = mk(); const s: { p: { x: i32 } } = r; console.log(s.p.x);`, '7'],
	['call this', `
		function f(this: { p: { x: i32 } }) { return this.p.x + 1; }
		const mk = (n?: i32) => ({ p: { x: n ?? 7 } }); console.log(f.call(mk()));
	`, '8'],
	['copy this', `
		function f(this: { p: { x: i32 } }) { return this.p.x + 1; }
		const mk = (n?: i32) => ({ p: { x: n ?? 7 }, f }); console.log(mk(2).f());
	`, '3'],
	['spread cond', `
		const base = { p: { x: 1 }, sum() { return this.p.x + 1; } };
		const mk = (n: i32) => ({ ...base, p: { x: n > 1 ? n : 7 } }); console.log(mk(2).sum());
	`, '3'],
	['spread const', `
		const base = { p: { x: 1 }, sum() { return this.p.x + 1; } };
		const mk = (n: i32) => { const x = n > 1 ? n : 7; return { ...base, p: { x } }; }; console.log(mk(2).sum());
	`, '3'],
	['spread max', `
		const base = { p: { x: 1 }, sum() { return this.p.x + 1; } };
		const mk = (n: i32) => ({ ...base, p: { x: Math.max(n, 7) } }); console.log(mk(2).sum());
	`, '8'],
	['two literals', `
		const base = { p: { x: 1 }, sum() { return this.p.x + 1; } };
		const mk = (n: boolean) => ({ ...base, p: { x: n ? 4 : 7 } }); console.log(mk(true).sum());
	`, '5'],
	['whole cond', `
		const base = { p: { x: 1 }, sum() { return this.p.x + 1; } };
		const mk = (n: boolean) => ({ ...base, p: n ? { x: 3 } : { x: 9 } }); console.log(mk(true).sum());
	`, '4'],
	['list lit', `
		const base = { l: [1], sum() { return this.l[0] + 1; } };
		const mk = (n: boolean) => ({ ...base, l: n ? [3] : [4, 5] }); console.log(mk(true).sum());
	`, '4'],
	['float lit', `
		const base = { p: { x: 0.5 }, sum() { return this.p.x + 1; } };
		const mk = (n: boolean) => ({ ...base, p: { x: n ? 4.5 : 7 } }); console.log(mk(true).sum(), mk(false).sum());
	`, '5.5 8'],
]));

test('a new number has the type of its slot in all records and lists that share it', t => compareAll(t, [
	['list record member read', `
		const rows = [{ n: 1 }, { n: 0.5 }];
		const s = { v: rows[1].n };
		console.log(s.v);
	`, '0.5'],
	['map callback', `
		const rows = [{ n: 1 }, { n: 0.5 }];
		const s = rows.map(r => ({ v: r.n }));
		console.log(s[1].v);
	`, '0.5'],
	['map then sum', `
		const rows = [{ n: 1 }, { n: 0.5 }];
		const s = { v: rows.map(r => r.n)[1] };
		console.log(s.v);
	`, '0.5'],
	['grown list', `
		const rows = [{ n: 1 }, { n: 0.5 }];
		const l = [];
		for (const r of rows) l.push(r.n);
		console.log(l[1]);
	`, '0.5'],
	['grown list index', `
		const rows = [{ n: 1 }, { n: 0.5 }];
		const l = [];
		l.push(rows[1].n);
		console.log(l[0]);
	`, '0.5'],
	['grown record', `
		const rows = [{ n: 1 }, { n: 0.5 }];
		const l = [];
		for (const r of rows) l.push({ m: r.n });
		console.log(l[1].m);
	`, '0.5'],
	['grown list in function', `
		const rows = [{ n: 1 }, { n: 0.5 }];
		function take() { const l = []; for (const r of rows) l.push(r.n); return l; }
		console.log(take()[1]);
	`, '0.5'],
	['own helper map', `
		function mapAll<A, B>(l: A[], f: (x: A) => B): B[] { return l.map(f); }
		const rows = [{ w: 1 }, { w: 0.5 }];
		const l = mapAll(rows, r => ({ n: r.w }));
		console.log(l[1].n);
	`, '0.5'],
	['own helper each', `
		function each<T>(l: T[], use: (x: T) => void) { for (const x of l) use(x); }
		const src = [{ n: 1 }, { n: 0.5 }];
		each(src, x => { const s = { v: x.n }; console.log(s.v); });
	`, '1', '0.5'],
	['alias of typeof', `
		const rows = [{ w: 1, id: 1 }, { w: 0.5, id: 2 }];
		type Row = typeof rows[0];
		const show = (r: Row) => { const o = { n: r.w, id: r.id }; console.log(o.n, o.id); };
		for (const r of rows) show(r);
	`, '1 1', '0.5 2'],
	['map container of f64', `
		function read(): f64 { return 21.5; }
		const rows = [{ n: 1 }, { n: read() }];
		const mid = { q: rows[1].n, z: 1 };
		const m = new Map([['a', mid.q]]);
		const s = { v: m.get('a')! };
		console.log(s.v);
	`, '21.5'],
	['default pattern', `
		const src = [{ n: 1 }, { n: 0.5 }];
		function f({ v } = { v: src[1].n }) { return v; }
		console.log(f());
	`, '0.5'],
	['one of two records', `
		const day = { level: 1 }, night = { level: 0.25 };
		const now = [22].at(0)! > 20 ? night : day;
		const lamp = { level: now.level };
		console.log(lamp.level);
	`, '0.25'],
	['function of one of two', `
		const day = { level: 1 }, night = { level: 0.25 };
		function current(h: i32) { return h > 20 ? night : day; }
		const lamp = { level: current(22).level };
		console.log(lamp.level);
	`, '0.25'],
	['list of two names', `
		const low = { n: 1 }, high = { n: 0.5 };
		const lamp = { level: [low, high][1].n };
		console.log(lamp.level);
	`, '0.5'],
	['class field', `
		const rows = [{ w: 1 }, { w: 0.5 }];
		class A { r; constructor(i: i32) { this.r = rows[i]; } info() { return { n: this.r.w }; } }
		console.log(new A(1).info().n);
	`, '0.5'],
	['options object', `
		const rows = [{ n: 1 }, { n: 0.5 }];
		function run<T>(o: { items: T[]; show: (x: T) => void }) { for (const x of o.items) o.show(x); }
		run({ items: rows, show: r => { const b = { v: r.n }; console.log(b.v); } });
	`, '1', '0.5'],
	['direct value', `
		const rows = [{ n: 1 }, { n: 0.5 }];
		const v = rows[1].n;
		console.log(v);
	`, '0.5'],
	['nested list', `
		const rows = [[1, 2], [0.5, 3]];
		const s = { v: rows[1][0] };
		console.log(s.v);
	`, '0.5'],
	['nested map get', `
		const m = new Map([['a', { n: 1 }], ['b', { n: 0.5 }]]);
		const s = { v: m.get('b')!.n };
		console.log(s.v);
	`, '0.5'],
	['dictionary', `
		const rows = { a: { n: 1 }, b: { n: 0.5 } };
		const s = [rows.a, rows.b].map(x => ({ v: x.n }));
		console.log(s[1].v);
	`, '0.5'],
	['wrap generic', `
		function wrap<T,>(v: T) { return { v }; }
		const low = { n: 1 }, high = { n: 0.5 };
		const sel = low.n > 3 ? low : high;
		const r = wrap(sel.n);
		const s = { q: r.v };
		console.log(s.q);
	`, '0.5'],
	['big ids', `
		const rows = [{ id: 1 }, { id: 5000000000 }];
		const l = [];
		for (const r of rows) l.push(r.id);
		console.log(l[1]);
	`, '5000000000'],
	['reduce to list', `
		const rows = [{ n: 1 }, { n: 0.5 }];
		const l = rows.filter(r => r.n < 1).map(r => r.n);
		const t = { first: l[0] };
		console.log(t.first);
	`, '0.5'],
	['r12 held', `
		const run = () => 'x';
		const a = [1, 7].map(n => ({ n, run }));
		const c = [a[1], { n: 3, run }];
		console.log(c[0].n + 1, c[1].n + 1);
	`, '8 4'],
	['r14 held spread', `
		const run = () => 'x';
		const a = [1, 0.5].map(n => ({ n, run }));
		const c = [...a, { n: 3, run }];
		for (const r of c) console.log(r.n + 1);
	`, '2', '1.5', '4'],
	['int9', `
		const f = () => 'x';
		const a = [1, 7].map(n => ({ n, f }));
		const c = a.find(r => r.n > 10) ?? { n: 3, f }; console.log(c.n + 1);
	`, '4'],
	['menu find', `
		const menu = [{ id: 1, run: () => 'a' }, { id: 2, run: () => 'b' }];
		console.log(menu.find(m => m.id === 2)!.run());
	`, 'b'],
	['menu find plain', `
		const menu = [{ id: 1, s: 'a' }, { id: 2, s: 'b' }];
		console.log(menu.find(m => m.id === 2)!.s);
	`, 'b'],
	['menu find frac', `
		const rows = [{ w: 1.5, f: () => 'a' }, { w: 0.5, f: () => 'b' }];
		const a = rows.find(r => r.f() === 'c') ?? { w: 3, f: () => 'none' };
		console.log(a.w / 2, a.f());
	`, '1.5 none'],
	['menu method', `
		const menu = [{ id: 1, run() { return 'a' + this.id; } }, { id: 2, run() { return 'b' + this.id; } }];
		console.log(menu.find(m => m.id === 2)!.run(), menu.filter(m => m.id > 1).length);
	`, 'b2 1'],
	['menu mixed', `
		const menu = [{ id: 1, run: () => 'a' }, { id: 2.5, run: () => 'b' }];
		console.log(menu.find(m => m.id === 2.5)!.run(), menu.filter(m => m.id > 1).length);
	`, 'b 1'],
	['p-u8 plain', `
		function f(o = { x: 1 }) { return o.x; }
		const w: u8 = 7; console.log(f({ x: w }), f());
	`, '7 1'],
	['p-trunc plain', `
		function f(o = { x: 1 }) { return o.x; }
		const w = 7.5; console.log(f({ x: Math.trunc(w) }), f());
	`, '7 1'],
	['p-i64 plain', `
		function f(o = { x: 1 }) { return o.x; }
		const w: i64 = 7; console.log(f({ x: w }), f());
	`, '7 1'],
	['p-u32 plain', `
		function f(o = { x: 1 }) { return o.x; }
		const w: u32 = 7; console.log(f({ x: w }), f());
	`, '7 1'],
	['p-u8 fn', `
		function f(o = { x: 1, g: () => 1 }) { return o.x; }
		const w: u8 = 7; console.log(f({ x: w, g: () => 2 }), f());
	`, '7 1'],
	['p-trunc fn', `
		function f(o = { x: 1, g: () => 1 }) { return o.x; }
		const w = 7.5; console.log(f({ x: Math.trunc(w), g: () => 2 }), f());
	`, '7 1'],
	['p-i64 fn', `
		function f(o = { x: 1, g: () => 1 }) { return o.x; }
		const w: i64 = 7; console.log(f({ x: w, g: () => 2 }), f());
	`, '7 1'],
	['p-u32 fn', `
		function f(o = { x: 1, g: () => 1 }) { return o.x; }
		const w: u32 = 7; console.log(f({ x: w, g: () => 2 }), f());
	`, '7 1'],
	['nn-fold fn', `
		function f(o = { x: 0.5, g: () => 1 }) { return o.x; }
		const w: i32 = 7; console.log(f({ x: w, g: () => 2 }), f());
	`, '7 0.5'],
	['nn-fold plain', `
		function f(o = { x: 0.5 }) { return o.x; }
		const w: i32 = 7; console.log(f({ x: w }), f());
	`, '7 0.5'],
]));

test('a record never takes a function that reads one of its fields with another type', () => {
	for (const [name, source] of [
		['handler-menu', `
			type Handler = { onClick: () => string };
			const menu = { open: 1, onClick: function () { return 'menu' + (this.open + 1); } };
			function button(h: Handler) { return { open: 'no', onClick: h.onClick }; }
			console.log(menu.onClick(), button(menu).onClick());
		`],
		['handler-list', `
			type Handler = { onClick: () => string };
			const menu = { open: 1, onClick: function () { return 'menu' + (this.open + 1); } };
			const hs: Handler[] = [menu];
			const bs = hs.map(h => ({ open: 'no', onClick: h.onClick }));
			console.log(bs[0].onClick());
		`],
		['handler-readonly-list', `
			type Handler = { onClick: () => string };
			const menus = [{ open: 1, onClick: function () { return 'menu' + (this.open + 1); } }];
			function all(hs: readonly Handler[]) { return hs.map(h => ({ open: 'no', onClick: h.onClick })); }
			console.log(all(menus)[0].onClick());
		`],
		['handler-nested', `
			interface Handler { onClick: () => string } interface Box { readonly inner: Handler }
			const menu = { open: 1, onClick: function () { return 'menu' + (this.open + 1); } };
			const box = { inner: menu };
			function button(b: Box) { return { open: 'no', onClick: b.inner.onClick }; }
			console.log(button(box).onClick());
		`],
		['handler-spread', `
			type Handler = { onClick: () => string };
			const menu = { open: 1, onClick: function () { return 'menu' + (this.open + 1); } };
			const h: Handler = { ...menu }; const b = { open: 'no', onClick: h.onClick }; console.log(b.onClick());
		`],
		['handler-factory', `
			type Handler = { onClick: () => string };
			function mk() { return { open: 1, onClick: function () { return 'menu' + (this.open + 1); } }; }
			const h: Handler = mk(); const b = { open: 'no', onClick: h.onClick }; console.log(b.onClick());
		`],
		['handler-promise', `
			type Handler = { onClick: () => string };
			async function mk() { return { open: 1, onClick: function () { return 'menu' + (this.open + 1); } }; }
			async function main() { const h: Handler = await mk(); const b = { open: 'no', onClick: h.onClick }; console.log(b.onClick()); }
			main();
		`],
		['num-cond', `
			const base = { v: 1, run() { return this.v * 10; } };
			const on = [1].length > 0; const b = { ...base, v: on ? 4.5 : 5 }; console.log(b.run());
		`],
		['num-nn', `
			const base = { v: 1, run() { return this.v * 10; } };
			const mk = (v?: f32) => ({ ...base, v: v ?? 1 }); console.log(mk(2.5).run());
		`],
		['num-null', `
			const base = { v: 1, run() { return this.v * 10; } };
			const mk = (v?: i32) => ({ ...base, v: v ?? null }); console.log(mk(3).run(), mk().run());
		`],
		['method-other', `
			const base = { step() { return 1; }, run() { return this.step() * 10; } };
			const b = { ...base, step() { return 2.5; } }; console.log(b.run());
		`],
		['method-text', `
			const base = { step() { return 1; }, run() { return this.step() * 10; } };
			const b = { ...base, step() { return 'x'; } }; console.log(b.run());
		`],
		['getter-other', `
			const base = { v: 1, run() { return this.v * 10; } };
			const b = { ...base, get v() { return 2.5; } }; console.log(b.run());
		`],
		['union-kind', `
			type Ev = { t: 'a'; x: i32 } | { t: 'b'; s: string };
			function show(this: Ev) { return this.t === 'a' ? 'x' + (this.x + 1) : this.s; }
			const r = { t: 'b' as const, s: 5, show }; console.log(r.show().length);
		`],
		['union-float', `
			type Ev = { t: 'a'; x: i32 } | { t: 'b'; s: string };
			function show(this: Ev) { return this.t === 'a' ? 'x' + (this.x + 1) : this.s; }
			const r = { t: 'a' as const, x: 2.5, show }; console.log(r.show());
		`],
		['wider-write', `
			interface N { v: i32 | null }
			interface Item { v: i32; clear(this: N): void }
			function clear(this: N) { this.v = null; }
			const mk = (v: i32): Item => ({ v, clear });
			const m = mk(4); m.clear(); console.log(m.v + 1);
		`],
		['pattern', `
			const base = { w: 2, color: 1, area() { const { w, color } = this; return w + color; } };
			const b = { ...base, color: 'red' }; console.log(b.area());
		`],
		['pattern-rest', `
			const base = { w: 2, color: 1, area() { const { w, ...rest } = this; return w + rest.color; } };
			const b = { ...base, color: 'red' }; console.log(b.area());
		`],
		['whole', `
			function sum(r: { w: i32; color: i32 }) { return r.w + r.color; }
			const base = { w: 2, color: 1, area() { return sum(this); } };
			const b = { ...base, color: 'red' }; console.log(b.area());
		`],
		['element', `
			const base = { w: 2, area() { return this['w'] * 2; } };
			const b = { ...base, w: 'red' }; console.log(b.area());
		`],
		['list', `
			const base = { l: [1], sum() { return this.l[0] + 1; } };
			const b = { ...base, l: [2.5] }; console.log(b.sum());
		`],
		['list-text', `
			const base = { l: [1], sum() { return this.l[0] + 1; } };
			const b = { ...base, l: ['a'] }; console.log(b.sum());
		`],
		['nested', `
			const base = { p: { x: 1 }, sum() { return this.p.x + 1; } };
			const b = { ...base, p: { x: 2.5 } }; console.log(b.sum());
		`],
		['nested-missing', `
			const base = { p: { x: 1, y: 2 }, sum() { return this.p.x + this.p.y; } };
			const b = { ...base, p: { x: 2 } }; console.log(b.sum());
		`],
		['call-null', `
			const a = { v: 1, get: function () { return this.v * 2; } }; const n: { v: i32 | null } = { v: null }; console.log(a.get.call(n));
		`],
		['call-float', `
			function next(this: { v: i32 }): i32 { return this.v + 1; }
			const r = { v: 2.5 }; console.log(next.call(r));
		`],
		['union-call', `
			type Ev = { t: 'a'; x: i32 } | { t: 'b'; s: string };
			function show(this: Ev) { return this.t === 'a' ? 'x' + (this.x + 1) : this.s; }
			const r = { t: 'a' as const, x: 2.5 }; console.log(show.call(r));
		`],
		['enum', `
			enum Mode { Off, On }
			const base = { mode: Mode.Off, isOn() { return this.mode === Mode.On; } };
			const b = { ...base, mode: 1.5 }; console.log(b.isOn());
		`],
		['param-type', `
			interface A { v: i32; show: () => string }
			const a: A = { v: 1, show: function () { return 'v' + (this.v + 1); } };
			function text(x: A) { return { v: 'q', show: x.show }; }
			console.log(text(a).show());
		`],
		['param-two', `
			interface A { v: i32; show: () => string }
			const a: A = { v: 1, show: function () { return 'v' + (this.v + 1); } }, c: A = { v: 2, show: function () { return 'w' + (this.v * 2); } };
			function text(x: A) { return { v: 'q', show: x.show }; }
			console.log(text(a).show(), text(c).show());
		`],
	]) assert.throws(() => compileSource(source), /reads this\.|assignable|Numeric storage types differ|disjoint|plain-record/, name);
});
