// SilicTS programs that put new records, lists and missing elements beside existing values. Project license not selected.
import test from 'node:test';
import { compareAll } from './compare-programs.mjs';

test('a record keeps the types of its numbers beside a function', t => compareAll(t, [
	['plain', `
		function make(on: boolean) { return { at: { z: on ? 0 : 2 }, go: () => 1 }; } const m = new Map([['a', make(true)]]);
		console.log(m.get('a')!.at.z * 2);
	`, '0'],
	['flat', `
		function make(on: boolean) { return { z: on ? 0 : 2, go: () => 1 }; } const m = new Map([['a', make(true)]]);
		console.log(m.get('a')!.z * 2);
	`, '0'],
	['no-go', `
		function make(on: boolean) { return { at: { z: on ? 0 : 2 } }; } const m = new Map([['a', make(true)]]);
		console.log(m.get('a')!.at.z * 2);
	`, '0'],
	['list', `
		function make(on: boolean) { return { at: { z: on ? 0 : 2 }, go: () => 1 }; } const m = [make(true), make(false)];
		console.log(m[0]!.at.z * 2);
	`, '0'],
	['pair', `
		function make(on: boolean) { return { at: { z: on ? 0 : 2 }, go: () => 1 }; } const m = new Map<string, { at: { z: i32 }; go: () => i32 }>();
		m.set('a', make(true));
		console.log(m.get('a')!.at.z * 2);
	`, '0'],
	['id', `
		function make(on: boolean) { return { at: { z: on ? 0 : 2 }, go: () => 1 }; } const id = <T>(v: T): T => v;
		console.log(id(make(true)).at.z * 2);
	`, '0'],
	['wrap', `
		function make(on: boolean) { return { at: { z: on ? 0 : 2 }, go: () => 1 }; } const id = <T>(v: T): { v: T } => ({ v });
		console.log(id(make(true)).v.at.z * 2);
	`, '0'],
	['set', `
		function make(on: boolean) { return { at: { z: on ? 0 : 2 }, go: () => 1 }; } const s = new Set([make(true)]);
		for (const r of s) console.log(r.at.z * 2);
	`, '0'],
	['plain-two', `
		function make(on: boolean) { return { at: { z: 2 }, go: () => 1 }; } const m = new Map([['a', make(true)]]);
		console.log(m.get('a')!.at.z * 2);
	`, '4'],
	['fraction', `
		function make(on: boolean) { return { at: { z: on ? 0.5 : 2 }, go: () => 1 }; } const m = new Map([['a', make(true)]]);
		console.log(m.get('a')!.at.z * 2);
	`, '1'],
	['arrow', `
		const make = (on: boolean) => ({ at: { z: on ? 0 : 2 }, go: () => 1 });
		const m = new Map([['a', make(true)]]);
		console.log(m.get('a')!.at.z * 2);
	`, '0'],
	['method', `
		const make = (on: boolean) => ({ at: { z: on ? 0 : 2 }, go() { return 1; } });
		const m = new Map([['a', make(true)]]);
		console.log(m.get('a')!.at.z * 2);
	`, '0'],
	['null', `
		function make(on: boolean) { return { z: on ? 2 : null, go: () => 1 }; } const m = new Map([['a', make(true)], ['b', make(false)]]);
		console.log((m.get('a')!.z ?? 7) * 2, m.get('b')!.z);
	`, '4 null'],
	['null-at', `
		function make(on: boolean) { return { at: { z: on ? 2 : null }, go: () => 1 }; } const id = <T>(v: T): { v: T } => ({ v });
		console.log((id(make(true)).v.at.z ?? 7) * 2, id(make(false)).v.at.z);
	`, '4 null'],
	['null-three', `
		function make(n: i32) { return { z: n > 1 ? 2 : n > 0 ? 0 : null, go: () => 1 }; } const m = new Map([['a', make(2)], ['b', make(0)]]);
		console.log((m.get('a')!.z ?? 7) * 2, m.get('b')!.z);
	`, '4 null'],
	['text', `
		function make(on: boolean) { return { z: on ? 2 : 'x', go: () => 1 }; } const m = new Map([['a', make(true)], ['b', make(false)]]);
		console.log(m.get('a')!.z, m.get('b')!.z);
	`, '2 x'],
	['fraction-null', `
		function make(on: boolean) { return { z: on ? 2.5 : null, go: () => 1 }; } const m = new Map([['a', make(true)], ['b', make(false)]]);
		console.log((m.get('a')!.z ?? 7) * 2, m.get('b')!.z);
	`, '5 null'],
	['enum', `
		enum E { A = 0, B = 2 } function make(on: boolean) { return { z: on ? E.A : E.B, go: () => 1 }; } const m = new Map([['a', make(true)], ['b', make(false)]]);
		console.log(m.get('a')!.z === E.A, m.get('b')!.z * 2);
	`, 'true 4'],
	['typed-set', `
		interface R { z: i32; go: () => i32 } function make(on: boolean) { return { z: on ? 0 : 2, go: () => 1 }; } const m = new Map<string, R>([['a', make(true)]]);
		m.set('b', make(false));
		const show = (r: R) => r.z * 2;
		console.log(show(make(false)), show(m.get('b')!));
	`, '4 4'],
	['typed-f32', `
		interface R { z: f32; go: () => i32 } function make(on: boolean) { return { z: on ? 0.5 : 2, go: () => 1 }; } const m = new Map<string, R>([['a', make(true)]]);
		m.set('b', make(false));
		const show = (r: R) => r.z / 4;
		console.log(show(make(false)), show(m.get('a')!));
	`, '0.5 0.125'],
	['class', `
		class Lamp { state = { z: 0, go: () => 1 }; make(on: boolean) { return { z: on ? 0 : 2, go: () => 1 }; } } const l = new Lamp();
		const s = new Set([l.make(false), l.make(true)]);
		for (const r of s) console.log(r.z / 2);
	`, '1', '0'],
	['menu', `
		const menu = [{ id: 1, hot: true, run: () => 'a' }, { id: 2, run: () => 'b' }];
		console.log(menu.find(m => m.id === 2)?.run());
	`, 'b'],
	['menu-id-only-fe', `
		const menu = [{ id: 1, hot: true, run: () => 'a' }, { id: 2, run: () => 'b' }];
		menu.forEach(m => console.log(m.run()));
	`, 'a', 'b'],
	['menu-text-id', `
		const menu = [{ id: 'x', hot: true, run: () => 'a' }, { id: 'y', run: () => 'b' }];
		console.log(menu.find(m => m.id === 'y')?.run());
	`, 'b'],
	['menu-no-fn', `
		const menu = [{ id: 1, hot: true }, { id: 2 }];
		console.log(menu.find(m => m.id === 2)?.id, menu.length);
	`, '2 2'],
	['menu-filter', `
		const menu = [{ id: 1, hot: true, run: () => 'a' }, { id: 2, run: () => 'b' }];
		console.log(menu.filter(m => m.id > 1).length);
	`, '1'],
	['menu-three', `
		const menu = [{ id: 1, run: () => 'a' }, { id: 2, icon: 'x', run: () => 'b' }, { id: 3, run: () => 'c' }];
		console.log(menu.map(m => m.run()).join(), menu.length);
	`, 'a,b,c 3'],
	['methods-mix', `
		const l = [{ v: 1, run: () => 'a' }, { v: 2, run() { return 'b'; } }];
		console.log(l.map(e => e.run()).join());
	`, 'a,b'],
	['makers-differ', `
		const l = [{ id: 1, open: () => ({ k: 'a', z: 1 }) }, { id: 2, open: () => ({ k: 'b' }) }];
		console.log(l.find(e => e.id === 2)?.open().k, l.length);
	`, 'b 2'],
	['field-list', `
		class Menu { items = [{ id: 1, hot: true, run: () => 'a' }, { id: 2, run: () => 'b' }]; go(id: i32) { return this.items.find(m => m.id === id)?.run(); } } const m = new Menu();
		console.log(m.go(2), m.go(1), m.items.length);
	`, 'b a 2'],
	['field-list-fn', `
		function f() { const items = [{ id: 1, hot: true, run: () => 'a' }, { id: 2, run: () => 'b' }]; items.forEach(i => console.log(i.id)); items.forEach(i => console.log(i.run(), i.hot ? 'hot' : 'cold')); } f();
	`, '1', '2', 'a hot', 'b cold'],
	['replace-method-in-list', `
		const l = [{ v: 1, run: () => 'a' }, { v: 2, run() { return 'b'; } }];
		l[1].run = () => 'c';
		console.log(l.map(e => e.run()).join());
	`, 'a,c'],
	['replace-method-in-list-text', `
		const l = [{ v: 'x', run: () => 'a' }, { v: 'y', run() { return 'b'; } }];
		l[1].run = () => 'c';
		console.log(l.map(e => e.run()).join());
	`, 'a,c'],
	['replace-open', `
		const l = [{ id: 1, open: () => ({ k: 'a', z: 1 }) }, { id: 2, open: () => ({ k: 'b' }) }];
		l[0].open = () => ({ k: 'q' });
		console.log(l.map(e => e.open().k).join(), l.length);
	`, 'q,b 2'],
	['methods-only', `
		const l = [{ v: 1, run() { return 'a'; } }, { v: 2, run() { return 'b'; } }];
		console.log(l.map(e => e.run()).join(), l.length);
	`, 'a,b 2'],
	['methods-this', `
		const l = [{ v: 1, run() { return this.v * 2; } }, { v: 2, run() { return this.v * 3; } }];
		console.log(l.map(e => e.run()).join(), l.length);
	`, '2,6 2'],
	['mix-with-num-result', `
		const l = [{ v: 1, run: () => 1.5 }, { v: 2, run() { return 2.5; } }];
		console.log(l.map(e => e.run() * 2).join(), l.length);
	`, '3,5 2'],
	['optional-parameter', `
		const l = [{ v: 1, run: (a: i32) => 'a' + a }, { v: 2, run: () => 'b' }];
		console.log(l.map(e => e.run(3)).join(), l.length);
	`, 'a3,b 2'],
	['mix-with-this', `
		const l = [{ v: 1, run: () => 1 }, { v: 2, run() { return this.v; } }];
		console.log(l.map(e => e.run()).join(), l.length);
	`, '1,2 2'],
	['mix-with-this-text', `
		const l = [{ v: 'x', run: () => 'q' }, { v: 'y', run() { return this.v; } }];
		console.log(l.map(e => e.run()).join(), l.length);
	`, 'q,y 2'],
	['optional-result', `
		const l = [{ v: 1, run: () => 'a' as string | null }, { v: 2, run: () => 'b' }];
		console.log(l.map(e => e.run() ?? 'none').join(), l.length);
	`, 'a,b 2'],
]));

test('the default of a pattern joins the records that it can replace', t => compareAll(t, [
	['d1', `
		interface Row { v?: f64[] } const rows: Row[] = [];
		const { v = [6] } = rows.at(0) ?? { v: [1.5] };
		console.log(v[0] / 4);
	`, '0.375'],
	['d2', `
		interface Row { v?: { x: f64 } } const rows: Row[] = [];
		const { v = { x: 6 } } = rows.at(0) ?? { v: { x: 3 } };
		console.log(v.x / 4);
	`, '0.75'],
	['d3', `
		interface Row { v: { x: f32 }, run: () => void } const m = new Map<string, Row>();
		const { v = { x: 6 } } = m.get('b') ?? { v: { x: 3 }, run: () => {} };
		console.log(v.x / 4);
	`, '0.75'],
	['d4', `
		interface Row { v?: { x: u8 }, run: () => void } const rows: Row[] = [];
		const { v = { x: 6 } } = rows.at(0) ?? { v: { x: 3 }, run: () => {} };
		console.log(v.x + 100);
	`, '103'],
	['d5', `
		type Lv = 1 | 2;
		interface Row { v?: { x: Lv } } const rows: Row[] = [];
		const { v = { x: 1 } } = rows.at(0) ?? { v: { x: 2 } };
		console.log(v.x);
	`, '2'],
	['d6', `
		type Lv = 1 | 2;
		interface Row { v?: Lv[] } const rows: Row[] = [];
		const { v = [1] } = rows.at(0) ?? { v: [2] };
		console.log(v[0]);
	`, '2'],
	['d7', `
		interface Row { v?: { x: f32 } } const row: Row = {}, on = 'ab'.length > 3;
		const { o: { v = { x: 6 } } = { v: { x: 3 } } } = on ? { o: row } : {};
		console.log(v.x / 4);
	`, '0.75'],
	['d8', `
		interface Row { v?: u8[] } const row: Row = {}, on = 'ab'.length > 3;
		const { o: { v = [6] } = { v: [3] } } = on ? { o: row } : {};
		console.log(v[0] + 100);
	`, '103'],
	['or-list', `
		interface Row { v?: f64[] } const rows: Row[] = [{ v: [0.25] }];
		const { v = [6] } = rows.at(5) || { v: [1.5] };
		console.log(v[0] / 4);
	`, '0.375'],
	['cond-list', `
		interface Row { v?: f64[] } const row: Row = {};
		const on = 'ab'.length > 1;
		const { v = [2.5] } = on ? row : { v: [1.5] };
		console.log(v[0] / 4);
	`, '0.625'],
	['empty-default', `
		interface Row { v?: f64[] } const rows: Row[] = [{ v: [0.25] }];
		const { v = [] } = rows.at(0) ?? { v: [1.5] };
		console.log(v[0] / 4);
	`, '0.0625'],
	['pair-field', `
		interface Row { v?: [f64, string] } const rows: Row[] = [];
		const { v = [6, 'p'] } = rows.at(0) ?? { v: [3, 'q'] };
		console.log(v[0] / 4, v[1]);
	`, '0.75 q'],
	['run-f32-list', `
		interface Row { v: f32[], run: () => void } const m = new Map<string, Row>();
		const { v = [6] } = m.get('b') ?? { v: [3], run: () => {} };
		console.log(v[0] / 4);
	`, '0.75'],
	['run-class', `
		interface Row { v: { x: f32 }, run: () => void } class A { cur: Row | null = null; go() { const { v = { x: 6 } } = this.cur ?? { v: { x: 3 }, run: () => {} }; return v.x / 4; } } console.log(new A().go());
	`, '0.75'],
	['run-u8-list', `
		interface Row { v?: u8[], run: () => void } const rows: Row[] = [];
		const { v = [6] } = rows.at(0) ?? { v: [3], run: () => {} };
		console.log(v[0] + 100);
	`, '103'],
	['lit-half', `
		type Lv = 0.5 | 1;
		interface Row { v?: { x: Lv } } const rows: Row[] = [];
		const { v = { x: 1 } } = rows.at(0) ?? { v: { x: 0.5 } };
		console.log(v.x);
	`, '0.5'],
	['lit-list-empty', `
		type Lv = 1 | 2;
		interface Row { v?: Lv[] } const rows: Row[] = [{ v: [1] }];
		const { v = [] } = rows.at(0) ?? { v: [2] };
		console.log(v[0]);
	`, '1'],
	['lit-list-rec', `
		type Lv = 1 | 2;
		interface Row { v?: { x: Lv }[] } const rows: Row[] = [];
		const { v = [{ x: 1 }] } = rows.at(0) ?? { v: [{ x: 2 }] };
		console.log(v[0].x);
	`, '2'],
	['nested-two-f32-list', `
		interface Row { v?: f32[] } const row: Row = {}, on = 'ab'.length > 3;
		const { o: { v = [6] } = { v: [3] } } = on ? { o: row } : {};
		console.log(v[0] / 4);
	`, '0.75'],
	['nested-two-on', `
		interface Row { v?: { x: f32 } } const row: Row = {}, on = 'ab'.length > 1;
		const { o: { v = { x: 6 } } = { v: { x: 3 } } } = on ? { o: row } : {};
		console.log(v.x / 4);
	`, '1.5'],
	['array-rows-typed', `
		const list: { x: f32 }[] = [];
		const on = 'ab'.length > 3;
		const [a = { x: 6 }] = on ? list : [{ x: 3 }];
		console.log(a.x / 4);
	`, '0.75'],
	['array-rows-typed-run', `
		interface R { x: f32, run: () => void } const list: R[] = [];
		const on = 'ab'.length > 3;
		const [a = { x: 6, run: () => {} }] = on ? list : [{ x: 3, run: () => {} }];
		console.log(a.x / 4);
	`, '0.75'],
	['array-rows-typed-run-on', `
		interface R { x: f32, run: () => void } const list: R[] = [];
		const on = 'ab'.length > 1;
		const [a = { x: 6, run: () => {} }] = on ? list : [{ x: 3, run: () => {} }];
		console.log(a.x / 4);
	`, '1.5'],
	['array-nums-typed', `
		const list: f32[] = [];
		const on = 'ab'.length > 1;
		const [a = 6] = on ? list : [3];
		console.log(a / 4);
	`, '1.5'],
	['array-nums-typed-off', `
		const list: f64[] = [];
		const on = 'ab'.length > 3;
		const [a = 6] = on ? list : [3];
		console.log(a / 4);
	`, '0.75'],
	['array-of-arrays', `
		const list: f64[][] = [];
		const on = 'ab'.length > 3;
		const [a = [6]] = on ? list : [[3]];
		console.log(a[0] / 4);
	`, '0.75'],
	['plain-no-default', `
		function make(k: string, on: boolean, nc: f64 | null, nl: i32 | null) { const m = new Map([['b', { x: nc, go: () => 1 }]]); return m.get(k) ?? { x: nl, go: () => 1 }; } const r = make('c', true, 0.25, 5);
		if (r.x !== null) console.log(r.x / 2);
	`, '2.5'],
	['plain-typed-read', `
		function make(k: string, on: boolean, nc: f64 | null, nl: i32 | null) { const m = new Map([['b', { x: nc, go: () => 1 }]]); return m.get(k) ?? { x: nl, go: () => 1 }; } const show = (v: f64 | null) => v === null ? 'none' : 'v' + v / 2;
		console.log(show(make('c', true, 0.25, 5).x), show(make('b', true, 0.25, 5).x));
	`, 'v2.5 v0.125'],
	['plain-typed-record', `
		function make(k: string, on: boolean, nc: f64 | null, nl: i32 | null) { const m = new Map([['b', { x: nc, go: () => 1 }]]); return m.get(k) ?? { x: nl, go: () => 1 }; } const show = (r: { x: f64 | null }) => r.x === null ? 'none' : 'v' + r.x / 2;
		console.log(show(make('c', true, 0.25, 5)), show(make('b', true, 0.25, 5)));
	`, 'v2.5 v0.125'],
	['plain-sum', `
		function make(k: string, on: boolean, nc: f64 | null, nl: i32 | null) { const m = new Map([['b', { x: nc, go: () => 1 }]]); return m.get(k) ?? { x: nl, go: () => 1 }; } const { x } = make('c', true, 0.25, 5);
		console.log((x ?? 0) + 0.5);
	`, '5.5'],
	['plain-bang', `
		function make(k: string, on: boolean, nc: f64 | null, nl: i32 | null) { const m = new Map([['b', { x: nc, go: () => 1 }]]); return m.get(k) ?? { x: nl, go: () => 1 }; } console.log(make('c', true, 0.25, 5).x! / 2);
	`, '2.5'],
	['cond-no-default', `
		function make(k: string, on: boolean, nc: f64 | null, nl: i32 | null) { const m = new Map([['b', { x: nc, go: () => 1 }]]); return m.get(k) ?? { x: on ? nl : 1, go: () => 1 }; } const r = make('c', true, 0.25, 5);
		if (r.x !== null) console.log(r.x / 2);
	`, '2.5'],
	['cond-bang', `
		function make(k: string, on: boolean, nc: f64 | null, nl: i32 | null) { const m = new Map([['b', { x: nc, go: () => 1 }]]); return m.get(k) ?? { x: on ? nl : 1, go: () => 1 }; } console.log(make('c', true, 0.25, 5).x! / 2);
	`, '2.5'],
	['cond-typed-read', `
		function make(k: string, on: boolean, nc: f64 | null, nl: i32 | null) { const m = new Map([['b', { x: nc, go: () => 1 }]]); return m.get(k) ?? { x: on ? nl : 1, go: () => 1 }; } const show = (v: f64 | null) => v === null ? 'none' : 'v' + v / 2;
		console.log(show(make('c', true, 0.25, 5).x), show(make('b', true, 0.25, 5).x));
	`, 'v2.5 v0.125'],
	['conv-arms-list', `
		function f(on: boolean, n: i32, m: Map<string, { x: f64[], go: () => i32 }>) { return m.get('a') ?? { x: on ? [n] : [1], go: () => 1 }; } console.log(f(true, 7, new Map()).x[0] / 2);
	`, '3.5'],
	['conv-arms-coalesce', `
		function f(n: i32 | null, m: Map<string, { x: f64, go: () => i32 }>) { return m.get('a') ?? { x: n ?? 5, go: () => 1 }; } console.log(f(7, new Map()).x / 2, f(null, new Map()).x / 2);
	`, '3.5 2.5'],
	['loses', `
		function f(on: boolean, n: f64) { const m = new Map([['b', { x: 3, go: () => 1 }]]); return m.get('q') ?? { x: on ? n : 1, go: () => 1 }; } console.log(f(true, 7.5).x);
	`, '7.5'],
	['loses-plain', `
		function f(n: f64) { const m = new Map([['b', { x: 3, go: () => 1 }]]); return m.get('q') ?? { x: n, go: () => 1 }; } console.log(f(7.5).x);
	`, '7.5'],
]));

test('an element that a list lacks can go to each place that accepts it', t => compareAll(t, [
	['r-field', `
		interface R { v: i32 | undefined } const list: i32[] = [];
		const [a] = list;
		const r: R = { v: 1 };
		r.v = a;
		console.log(r.v ?? 'none');
	`, 'none'],
	['r-field-chain', `
		interface R { v: i32 | undefined } const list: i32[] = [];
		const r: R = { v: 1 };
		r.v = list?.[4];
		console.log(r.v ?? 'none', r.v === undefined);
	`, 'none true'],
	['r-nested', `
		interface R { b: { v: i32 | undefined } } const list: i32[] = [];
		const [a] = list;
		const r: R = { b: { v: 1 } };
		r.b.v = a;
		console.log(r.b.v ?? 'none', r['b']['v'] === undefined);
	`, 'none true'],
	['this-field', `
		class C { v: i32 | undefined = 1; set(l: i32[]) { const [a] = l; this.v = a; return this.v ?? 'none'; } } const c = new C();
		console.log(c.set([]), c.set([4]), c.v);
	`, 'none 4 4'],
	['list-slot', `
		const list: i32[] = [];
		const [a] = list;
		const s: (i32 | undefined)[] = [3, 4];
		s[1] = a;
		console.log(s[1] ?? 'none', s[0]);
	`, 'none 3'],
	['list-slot-var', `
		const list: i32[] = [];
		const [a] = list;
		const s: (i32 | undefined)[] = [3, 4];
		const i = 1;
		s[i] = a;
		console.log(s[i] ?? 'none', s[0]);
	`, 'none 3'],
	['text-field', `
		const [a, b] = 'x'.split(',');
		const r: { t: string | undefined } = { t: 'q' };
		r.t = b;
		console.log(r.t || 'none', r.t?.length ?? 0, \`\${r.t}\`);
	`, 'none 0 undefined'],
	['two-functions', `
		interface R { v: i32 | undefined } function f(r: R, l: i32[]) { const [a] = l; r.v = a; return r.v ?? -1; } function g(r: R) { r.v = 5; return r.v ?? -2; } const r: R = { v: 0 };
		console.log(f(r, []), g(r), f(r, [3]));
	`, '-1 5 3'],
	['nullish-assign', `
		interface R { v: i32 | undefined } const list: i32[] = [];
		const [a] = list;
		const r: R = { v: undefined };
		r.v ??= a;
		console.log(r.v ?? 'none');
	`, 'none'],
	['m3', `
		const reg: { v: f32 | undefined }[] = [];
		const list: i16[] = [];
		const [a] = list;
		reg.push({ v: a });
		console.log(reg[0].v === undefined);
	`, 'true'],
	['m3-b', `
		const list: i16[] = [];
		const [a] = list;
		const v: f32 | undefined = a;
		console.log(v === undefined);
	`, 'true'],
	['m3-d', `
		const list: i16[] = [5];
		const [a, b] = list;
		const l: (f32 | undefined)[] = [a, b];
		console.log(l[0], l[1]);
	`, '5 undefined'],
	['m1', `
		const list: i32[] = [1, 2, 3];
		const [a, ...rest] = list;
		for (const x of rest) console.log(a + x);
	`, '3', '4'],
	['c', `
		const reg: (f32 | undefined)[] = [];
		const list: i16[] = [];
		const [a] = list;
		reg.push(a);
		console.log(reg[0] === undefined);
	`, 'true'],
	['d', `
		const f = (r: { v: f32 | undefined }) => r.v === undefined;
		const list: i16[] = [];
		const [a] = list;
		console.log(f({ v: a }));
	`, 'true'],
	['e', `
		const list: i16[] = [];
		const [a] = list;
		const r: { v: f32 | undefined } = { v: a };
		console.log(r.v === undefined);
	`, 'true'],
	['f', `
		const f = (r?: f32) => r === undefined;
		const list: i16[] = [];
		const [a] = list;
		console.log(f(a));
	`, 'true'],
	['short', `
		const reg: { a: f32 | undefined }[] = [];
		const list: i16[] = [];
		const [a] = list;
		reg.push({ a });
		console.log(reg[0].a === undefined);
	`, 'true'],
	['nested-push', `
		const reg: { b: { a: f32 | undefined } }[] = [];
		const list: i16[] = [];
		const [a] = list;
		reg.push({ b: { a } });
		console.log(reg[0].b.a === undefined);
	`, 'true'],
	['list-push', `
		const reg: (f32 | undefined)[][] = [];
		const list: i16[] = [2];
		const [a, b] = list;
		reg.push([a, b]);
		console.log(reg[0][0], reg[0][1] ?? 'none');
	`, '2 none'],
	['rest-b', `
		const list: i32[] = [1, 2, 3];
		const [a, ...rest] = list;
		console.log(a, rest.map(x => x * 2).join());
	`, '1 4,6'],
	['rest-c', `
		const sum = (l: i32[]) => l.reduce((s, x) => s + x, 0);
		const list: i32[] = [1, 2, 3];
		const [a, ...rest] = list;
		console.log(a, sum(rest));
	`, '1 5'],
	['rest-d', `
		const list: i32[] = [1, 2, 3];
		const [a, ...rest] = list;
		const copy: i32[] = rest;
		for (const x of copy) console.log(x);
	`, '2', '3'],
	['rest-k', `
		const ns = [[1, 2, 3], [4, 5, 6]];
		for (const [a, ...rest] of ns) console.log(a, rest.reduce((s, x) => s + x, 0));
	`, '1 5', '4 11'],
	['rest-n', `
		function log(level: string, ...rest: i32[]) { const [x, ...more] = rest; console.log(level, x, more.length); for (const m of more) console.log(m); } log('i', 1, 2, 3);
	`, 'i 1 2', '2', '3'],
	['rest-p', `
		const list = [1, 2.5, 3];
		const [a, b = 2, ...rest] = list;
		console.log(a + b, rest.map(x => x / 2).join());
	`, '3.5 1.5'],
	['rest-q', `
		const o = { l: [1, 2, 3], n: 'q' };
		const { l: [h, ...t], n } = o;
		console.log(h, t.length, n);
		for (const x of t) console.log(x * 2);
	`, '1 2 q', '4', '6'],
	['rest-t', `
		const list: i32[] = [];
		const [a, ...rest] = list;
		console.log(a === undefined, rest.length);
		let s = 0;
		for (const x of rest) s += x;
		console.log(s);
	`, 'true 0', '0'],
	['rest-u', `
		const run = (...fns: (() => i32)[]) => { const [f, ...rest] = fns; let t = f(); for (const g of rest) t += g(); return t; };
		console.log(run(() => 1, () => 2, () => 3));
	`, '6'],
]));

test('a new list or record joins the ones that a program has already stored', t => compareAll(t, [
	['map-spread', `
		const lamp = { n: 1, get() { return this.n; } };
		const l = [1, 2].map(k => ({ ...lamp, n: 2 }));
		console.log(l[1].get());
	`, '2'],
	['map-spread-list', `
		const base = { pts: [1], get() { return this.pts.length; } };
		const l = [1, 2].map(() => ({ ...base, pts: [1, 2] }));
		console.log(l.length, l[1].get());
	`, '2 2'],
	['one-spread', `
		const timer = { ms: 0.5, label: 't', run() { return this.label + this.ms; } };
		const t1 = { ...timer, ms: 250 };
		console.log(t1.run());
	`, 't250'],
	['step-two', `
		const lamp = { name: 'a', level: 1.5, count: 0, text() { return this.name + ':' + this.level; } };
		const w = { ...lamp, name: 'e' };
		const y = { ...w, level: 2, count: 3 };
		console.log(y.text());
	`, 'e:2'],
	['lists-sync', `
		const get = (n: i32): f64[] => n > 0 ? [0] : [];
		for (const [a] of [get(1), get(0)]) { const b = a ?? 5; console.log(b); }
	`, '0', '5'],
	['lists-map', `
		const get = (n: i32): f64[] => n > 0 ? [0] : [];
		for (const [a] of [1, 0].map(get)) { const b = a ?? 5; console.log(b); }
	`, '0', '5'],
	['list-three', `
		const t: Record<string, { v: f64 | null; w: u8 }> = { a: { v: 0.1, w: 200 } };
		console.log([t['a']!, { v: null, w: 250 }].map(({ v, w }) => String((v ?? 1) + 1) + w).join('|'));
	`, '1.1200|2250'],
	['fn-beside', `
		type Row = { v: u8; get: () => u8 };
		const row: Row = { v: 9, get: () => 200 };
		console.log([row, { v: 3, get: () => 3 }].map(r => r.get() + 100).join());
	`, '300,103'],
	['fn-beside-both', `
		type Row = { v: u8; get: () => u8 };
		const rows: Row[] = [{ v: 9, get: () => 200 }];
		for (const i of [0, 1]) console.log([rows.at(i) ?? { v: 3, get: () => 3 }, { v: 3, get: () => 3 }].map(r => r.get() + 100).join());
	`, '300,103', '103,103'],
	['find-null', `
		interface Row { v?: f64 | null; w: i32 } const row: Row = { w: -12 };
		const loc: f64 = 11;
		const r = [{ v: loc, w: 3 }, row, { v: null, w: 0 }].find(x => x.w === 0)!;
		console.log(r.v ?? 5, r.w);
	`, '5 0'],
	['evolving-c', `
		function make(on: boolean, n: i32) { const l = [{ x: on ? null : n }, { x: n + 1 }]; return l[on ? 0 : 1]; } const list = [];
		list.push(make(true, 2));
		for (const r of list) console.log(r.x);
	`, 'null'],
	['evolving-d', `
		function make(n: i32) { return { x: n }; } const list = [];
		list.push(make(2));
		for (const r of list) console.log(r.x);
	`, '2'],
	['list-fn-arrow', `
		const l = [1, 2].map(() => ({ pts: [1, 2], go: () => 1 }));
		const q: i32[] = l[0].pts;
		console.log(q[0]);
	`, '1'],
	['const-fn-list', `
		const base = { pts: [1], get() { return this.pts.length; } };
		const f = (): typeof base => ({ ...base, pts: [1, 2] });
		console.log(f().get());
	`, '2'],
	['push-list', `
		const base = { pts: [1], get() { return this.pts.length; } };
		const l = [base];
		l.push({ ...base, pts: [1, 2] });
		console.log(l[1].get());
	`, '2'],
	['map-list-in-rec', `
		const base = { p: { a: 1 }, get() { return this.p.a; } };
		const l = [1, 2].map(k => ({ ...base, p: { a: 2 } }));
		console.log(l[1].get());
	`, '2'],
	['frac-list-before', `
		const base = { pts: [0.5], get() { return this.pts[0] / 4; } };
		const l = [1, 2].map(k => ({ ...base, pts: [1, 2] }));
		console.log(l[1].get());
	`, '0.25'],
	['frac-list-const', `
		const base = { pts: [0.5], get() { return this.pts[0] / 4; } };
		const l = { ...base, pts: [1, 2] };
		console.log(l.get());
	`, '0.25'],
	['frac-list-fn', `
		const base = { pts: [0.5], get() { return this.pts[0] / 4; } };
		const l = () => ({ ...base, pts: [1, 2] });
		console.log(l().get());
	`, '0.25'],
	['rows-list-fn', `
		const base = { pts: [0, 0], n: 1, sum() { return this.pts[0] + this.pts[1]; } };
		const l = [1, 2, 3].map(i => ({ ...base, pts: [i, i * 2] }));
		console.log(l[2].sum(), l[0].pts.length);
	`, '9 2'],
	['assign-field-list', `
		const base = { pts: [1], get() { return this.pts.length; } };
		base.pts = [1, 2];
		console.log(base.get());
	`, '2'],
	['assign-list-fn', `
		const s = { pts: [1], get() { return this.pts.length; } };
		s.pts = [1, 2];
		console.log(s.get());
	`, '2'],
	['assign-list-this', `
		const s = { pts: [1], set() { this.pts = [4, 5, 6]; }, get() { return this.pts.length; } };
		s.set();
		console.log(s.get());
	`, '3'],
	['assign-list-frac', `
		const s = { pts: [0.5], get() { return this.pts[0] / 2; } };
		s.pts = [1, 2];
		console.log(s.get());
	`, '0.5'],
	['assign-list-lists', `
		const s = { rows: [[1]], get() { return this.rows.length; } };
		s.rows = [[5, 6], [7]];
		console.log(s.get());
	`, '2'],
	['push-own-arrow', `
		const l = [{ pts: [1], go: () => 1 }];
		l.push({ pts: [1, 2], go: () => 2 });
		console.log(l[1].go(), l[1].pts[1]);
	`, '2 2'],
	['param-list', `
		const base = { pts: [1], get() { return this.pts.length; } };
		const show = (b: typeof base) => b.get();
		console.log(show({ ...base, pts: [1, 2] }));
	`, '2'],
	['let-list-own', `
		let base = { pts: [1], go: () => 1 };
		base = { pts: [1, 2], go: () => 2 };
		console.log(base.go(), base.pts.length);
	`, '2 2'],
	['assign-existing', `
		const s = { pts: [1], get() { return this.pts.length; } };
		const p = [4, 5];
		s.pts = p;
		console.log(s.get());
	`, '2'],
	['assign-existing-map', `
		const s = { pts: [1], get() { return this.pts.length; } };
		s.pts = [4, 5].map(x => x + 1);
		console.log(s.get(), s.pts[1]);
	`, '2 6'],
	['assign-existing-filter', `
		const s = { pts: [1], drop() { this.pts = this.pts.filter(x => x > 1); }, get() { return this.pts.length; } };
		s.drop();
		console.log(s.get());
	`, '0'],
	['assign-existing-slice', `
		const s = { pts: [1], drop() { this.pts = this.pts.slice(1); }, get() { return this.pts.length; } };
		s.drop();
		console.log(s.get());
	`, '0'],
	['assign-spread', `
		const s = { pts: [1], add(v: i32) { this.pts = [...this.pts, v]; }, get() { return this.pts.length; } };
		s.add(4);
		console.log(s.get(), s.pts[1]);
	`, '2 4'],
	['assign-cond', `
		const s = { pts: [1], get() { return this.pts.length; } };
		for (const on of [true, false]) { s.pts = on ? [1, 2] : []; console.log(s.get()); }
	`, '2', '0'],
	['nested', `
		const s = { rows: [[1]], get() { return this.rows.length; } };
		s.rows = [[5, 6], [7]];
		console.log(s.get(), s.rows[1][0] + 0);
	`, '2 7'],
	['nested-frac', `
		const s = { rows: [[0.5]], get() { return this.rows[0][0] / 4; } };
		s.rows = [[5, 6], [7]];
		console.log(s.get());
	`, '1.25'],
	['nested-existing', `
		const s = { rows: [[1]], get() { return this.rows.length; } };
		const p = [3];
		s.rows = [p, [7]];
		console.log(s.get(), s.rows[0] === p);
	`, '2 true'],
	['nested-push', `
		const s = { rows: [[1]], get() { return this.rows.length; } };
		s.rows.push([4, 5]);
		console.log(s.get(), s.rows[1][1]);
	`, '2 5'],
	['rec-in-list', `
		const s = { rows: [{ l: [1], n: 1 }], get() { return this.rows.length; } };
		s.rows.push({ l: [4, 5], n: 2 });
		console.log(s.get(), s.rows[1].l[1]);
	`, '2 5'],
	['rec-in-list-assign', `
		const s = { rows: [{ l: [1], n: 0.5 }], get() { return this.rows.length; } };
		s.rows = [{ l: [4, 5], n: 2 }];
		console.log(s.get(), s.rows[0].l[1], s.rows[0].n / 4);
	`, '1 5 0.5'],
	['list-of-null', `
		const s = { l: [1, null], get() { return this.l.length; } };
		s.l = [null, 2, 3];
		console.log(s.get(), s.l[2]);
	`, '3 3'],
	['store-pattern', `
		const store = { items: [0], total: 0, add(v: i32) { this.items = [...this.items, v]; this.total += v; }, clear() { this.items = []; this.total = 0; } };
		store.add(5);
		store.add(6);
		console.log(store.items.join(), store.total);
		store.clear();
		console.log(store.items.length);
	`, '0,5,6 11', '0'],
	['sorted-copy', `
		const h = { list: [3, 1, 2], drop(v: i32) { this.list = this.list.filter(x => x !== v); return this; } };
		console.log(h.drop(1).list.join());
	`, '3,2'],
	['assign-from-fn', `
		function make(n: i32) { return [n, n + 1]; } const h = { list: [3, 1, 2], load() { this.list = make(4); } };
		h.load();
		console.log(h.list.join());
	`, '4,5'],
	['assign-from-fn-arrow', `
		const make = (n: i32) => [n, n + 1];
		const h = { list: [3, 1, 2], load() { this.list = make(4); } };
		h.load();
		console.log(h.list.join());
	`, '4,5'],
	['default-beside', `
		const h = { list: [3, 1, 2], go: () => 1 };
		const { list = [4] } = h;
		console.log(list.join());
	`, '3,1,2'],
	['local-alias', `
		const h = { list: [3, 1, 2], go() { const l = this.list; l.push(4); this.list = l; return l.length; } };
		console.log(h.go(), h.list.length);
	`, '4 4'],
	['swap', `
		const h = { a: [1], b: [2], swap() { const t = this.a; this.a = this.b; this.b = t; } };
		h.swap();
		console.log(h.a[0], h.b[0]);
	`, '2 1'],
	['nested-push-var', `
		const rows = [{ l: [[1]], go: () => 1 }];
		rows[0].l.push([2, 3]);
		console.log(rows[0].l.length);
	`, '2'],
	['nested-three', `
		const s = { rows: [[[1]]], get() { return this.rows.length; } };
		s.rows = [[[5, 6], [7]]];
		console.log(s.get(), s.rows[0][0][1]);
	`, '1 6'],
	['nested-cond', `
		const s = { rows: [[1]], get() { return this.rows.length; } };
		for (const on of [true, false]) { s.rows = [on ? [1, 2] : [], [3]]; console.log(s.get(), s.rows[0].length); }
	`, '2 2', '2 0'],
	['push-alias', `
		const s = { l: [1], go: () => 1 };
		const l = s.l;
		l.push(4);
		console.log(s.l.length);
	`, '2'],
	['push-alias-n', `
		const s = { l: [1], go: () => 1 };
		const l = s.l;
		const n = 5;
		l.push(n);
		console.log(s.l.length);
	`, '2'],
	['concat', `
		const s = { l: [1], go() { this.l = this.l.concat([4, 5]); return this.l.length; } };
		console.log(s.go());
	`, '3'],
	['param-list-const', `
		const mk = (n: i32) => ({ l: [n, n * 2], go() { return this.l.length; } });
		const a = mk(2);
		a.l = [1, 2, 3];
		console.log(a.go(), a.l[1]);
	`, '3 2'],
	['computed-list', `
		const n = 4;
		const h = { l: [n * 2, n + 1], go: () => 1 };
		h.l = [1, 2];
		h.l.push(n);
		console.log(h.l.join());
	`, '1,2,4'],
	['computed-list-f', `
		const n = 4;
		const h = { l: [n * 0.5, n + 1], go: () => 1 };
		h.l = [1, 2];
		h.l.push(n);
		console.log(h.l.join(), h.l[0] / 4);
	`, '1,2,4 0.25'],
	['class-instance-record', `
		class A { r = { l: [1], go: () => 1 }; set() { this.r.l = [4, 5]; return this.r.l.length; } } console.log(new A().set());
	`, '2'],
	['list-in-list-of-recs-fn', `
		const rows = [{ l: [1], go: () => 1 }, { l: [2, 3], go: () => 2 }];
		rows[0].l = [7];
		rows.push({ l: [4], go: () => 3 });
		console.log(rows.map(r => r.l.length + r.go()).join());
	`, '2,4,4'],
	['list-in-list-of-recs-mixed', `
		const rows = [{ l: [1], go: () => 1 }, { l: [2.5, 3], go: () => 2 }];
		rows[0].l = [7];
		console.log(rows.map(r => r.l[0] / 2).join());
	`, '3.5,1.25'],
	['list-any-fn-param', `
		const h = { l: [1, 2], go(f: (x: i32) => i32) { this.l = this.l.map(f); return this.l; } };
		console.log(h.go(x => x + 1).join());
	`, '2,3'],
	['default-list', `
		function f(o = { l: [1, 2], go: () => 1 }) { o.l = [3]; return o.l.length + o.go(); } console.log(f(), f({ l: [4, 5, 6], go: () => 7 }));
	`, '2 8'],
	['text-and-num', `
		const h = { l: [1, 'a'], go: () => 1 };
		h.l.push(2);
		h.l.push('b');
		console.log(h.l.join());
	`, '1,a,2,b'],
	['js-style-nested-record', `
		const h = { p: { l: [1] }, go: () => 1 };
		h.p = { l: [2, 3] };
		h.p.l.push(4);
		console.log(h.p.l.length);
	`, '3'],
	['fn-result-computed-only', `
		const mk = (n: i32) => ({ l: [n * 2], go() { return this.l.length; } });
		const a = mk(2);
		a.l = [1, 2, 3];
		a.l.push(5);
		console.log(a.go(), a.l[3]);
	`, '4 5'],
	['fn-result-frac', `
		const mk = (n: i32) => ({ l: [n * 0.5, 1], go() { return this.l.length; } });
		const a = mk(2);
		a.l = [1, 2, 3];
		a.l.push(5);
		console.log(a.go(), a.l[3] / 4);
	`, '4 1.25'],
]));

test('a new row has the type of the rows beside it', t => compareAll(t, [
	['map-get-no-default', `
		const get = (n: i32): f64[] => n > 0 ? [0] : [2];
		for (const [a] of [1, 0].map(get)) { console.log(a + 1); }
	`, '1', '3'],
	['map-get-const', `
		const get = (n: i32): f64[] => n > 0 ? [0] : [2];
		const ls = [1, 0].map(get);
		for (const [a] of ls) { const b = a ?? 5; console.log(b); }
	`, '0', '2'],
	['row-read-inner-f64', `
		const x: f64 = 0.1;
		const ls = [1, 0].map(n => [x, n + 1]);
		for (const [a, b] of ls) console.log(a / 2, b);
	`, '0.05 2', '0.05 1'],
	['fn-decl', `
		function get(n: i32): f64[] { return n > 0 ? [0] : []; } for (const [a] of [1, 0].map(get)) { const b = a ?? 5; console.log(b); }
	`, '0', '5'],
	['two-fields-const', `
		interface R { v: f64 | null; w: u8 } const base: R = { v: 0.1, w: 200 };
		const l = [base, { v: null, w: 250 }];
		console.log(l.map(r => r.v === null).join());
	`, 'false,true'],
	['two-fields-inline', `
		interface R { v: f64 | null; w: u8 } const base: R = { v: 0.1, w: 200 };
		console.log([base, { v: null, w: 250 }].map(r => r.v === null).join());
	`, 'false,true'],
	['two-fields-inline-i32', `
		interface R { v: f64 | null; w: i32 } const base: R = { v: 0.1, w: 200 };
		console.log([base, { v: null, w: 250 }].map(r => r.v === null).join());
	`, 'false,true'],
	['two-fields-w-var', `
		interface R { v: f64 | null; w: i32 } const base: R = { v: 0.1, w: 1 };
		const n = base.w;
		console.log([base, { v: null, w: n }].map(r => r.v === null).join());
	`, 'false,true'],
	['method-this-beside', `
		type Row = { v: u8; get(): u8 };
		const row: Row = { v: 9, get() { return this.v; } };
		console.log([row, { v: 3, get() { return this.v; } }].map(r => r.get() + 100).join());
	`, '109,103'],
	['f64-beside', `
		type Row = { v: f64; get: () => f64 };
		const row: Row = { v: 0.1, get: () => 0.1 };
		console.log([row, { v: 3, get: () => 3 }].map(r => r.get() + r.v).join());
	`, '0.2,6'],
	['f32-beside-cond', `
		type Row = { v: f32; get: () => f32 };
		const row: Row = { v: 0.5, get: () => 0.5 };
		for (const on of [true, false]) { const r = on ? row : { v: 3, get: () => 3 }; console.log(r.get() + r.v); }
	`, '1', '6'],
	['param-beside', `
		type Row = { v: u8; add: (n: u8) => u8 };
		const row: Row = { v: 9, add: n => n + 1 };
		console.log([row, { v: 3, add: (n: u8) => 3 }].map(r => r.add(2)).join());
	`, '3,3'],
	['param-open-beside', `
		type Row = { v: u8; add: (n: u8) => u8 };
		const row: Row = { v: 9, add: n => n + 1 };
		console.log([row, { v: 3, add: () => 3 }].map(r => r.add(2)).join());
	`, '3,3'],
	['nested-fn-record', `
		type Row = { o: { v: u8; get: () => u8 } };
		const row: Row = { o: { v: 9, get: () => 200 } };
		console.log([row, { o: { v: 3, get: () => 3 } }].map(r => r.o.get() + 100).join());
	`, '300,103'],
	['list-fn-beside', `
		type Row = { f: (() => u8)[] };
		const row: Row = { f: [() => 200] };
		console.log([row, { f: [() => 3, () => 4] }].map(r => r.f[0]() + 100).join());
	`, '300,103'],
	['optional-fn-beside', `
		type Row = { v: u8; get?: () => u8 };
		const row: Row = { v: 9 };
		console.log([row, { v: 3, get: () => 3 }].map(r => (r.get?.() ?? 7) + 100).join());
	`, '107,103'],
	['generic-type-fn', `
		type Row<T> = { v: T; get: () => T };
		const row: Row<u8> = { v: 9, get: () => 200 };
		console.log([row, { v: 3, get: () => 3 }].map(r => r.get() + 100).join());
	`, '300,103'],
	['const-row-beside', `
		type Row = { v: u8; get: () => u8 };
		const row: Row = { v: 9, get: () => 200 };
		const next = { v: 3, get: () => 3 };
		console.log([row, next].length);
	`, '2'],
]));

test('an async function stores new records and lists like an ordinary one', t => compareAll(t, [
	['async', `
		const make = async (on: boolean) => ({ at: { z: on ? 0 : 2 }, go: () => 1 });
		const run = async () => { const m = new Map([['a', await make(false)]]); console.log(m.get('a')!.at.z * 2); };
		run();
	`],
	['number-apart-then', `
		const a = { x: 1, run: () => 'l' };
		const on = 'ab'.length > 3;
		Promise.resolve(on ? a : { x: 0.5, run: () => 'm' }).then(v => console.log(v.run()));
	`],
	['run-await', `
		interface Row { v?: { x: f32 }, run: () => void } async function load(): Promise<Row | null> { return null; } async function f() { const { v = { x: 6 } } = await load() ?? { v: { x: 3 }, run: () => {} }; console.log(v.x / 4); } f();
	`],
	['then-spread', `
		const lamp = { n: 1, get() { return this.n; } };
		Promise.resolve(1).then(k => ({ ...lamp, n: 2 })).then(l => console.log(l.get()));
	`],
	['all-async', `
		const lamp = { n: 1, get() { return this.n; } };
		async function main() { const l = await Promise.all([1, 2].map(async k => ({ ...lamp, n: 2 }))); console.log(l[1].get()); } main();
	`],
	['all-lists', `
		const get = async (n: i32): Promise<f64[]> => { await null; return n > 0 ? [0] : []; };
		const all = async () => { for (const [a] of await Promise.all([get(1), get(0)])) { const b = a ?? 5; console.log(b); } };
		all();
	`],
	['all-lists-b', `
		const get = async (n: i32): Promise<f64[]> => { await null; return n > 0 ? [0] : []; };
		const all = async () => { for (const l of await Promise.all([get(1), get(0)])) { const [a] = l; const b = a ?? 5; console.log(b); } };
		all();
	`],
	['all-lists-c', `
		const get = async (n: i32): Promise<f64[]> => { await null; return n > 0 ? [0] : []; };
		const all = async () => { const ls = await Promise.all([get(1), get(0)]); for (const [a] of ls) { const b = a ?? 5; console.log(b); } };
		all();
	`],
	['then-list-fn-arrow', `
		Promise.resolve(1).then(() => ({ pts: [1, 2], go: () => 1 })).then(r => { const q: i32[] = r.pts; console.log(q[0]); });
	`],
	['frac-list-then', `
		const base = { pts: [0.5], get() { return this.pts[0] / 4; } };
		Promise.resolve(3).then(n => ({ ...base, pts: [n, 2] })).then(l => console.log(l.get()));
	`],
	['u8-list-then', `
		const base: { pts: u8[], get(): u8 } = { pts: [5], get() { return this.pts[0]; } };
		Promise.resolve(3).then(n => ({ ...base, pts: [7, 2] })).then(l => console.log(l.get() + 250));
	`],
	['all-then', `
		const base = { v: 0.5, get() { return this.v / 4; } };
		Promise.all([1, 2].map(async k => ({ ...base, v: 3 }))).then(l => console.log(l[0].get()));
	`],
	['catch', `
		const base = { v: 0.5, get() { return this.v / 4; } };
		async function f(): Promise<typeof base> { throw new Error('x'); } f().catch(() => ({ ...base, v: 3 })).then(l => console.log(l.get()));
	`],
	['async-set', `
		const s = { l: [1], async load() { await null; this.l = [4, 5]; }, get() { return this.l.length; } };
		s.load().then(() => console.log(s.get()));
	`],
	['all-map', `
		const get = async (n: i32): Promise<f64[]> => n > 0 ? [0] : [];
		async function main() { for (const [a] of await Promise.all([1, 0].map(get))) { const b = a ?? 5; console.log(b); } } main();
	`],
	['all-map-int', `
		const get = async (n: i32): Promise<i32[]> => n > 0 ? [0] : [];
		async function main() { for (const [a] of await Promise.all([1, 0].map(get))) { const b = a ?? 5; console.log(b); } } main();
	`],
	['all-map-fn', `
		async function get(n: i32): Promise<f64[]> { return n > 0 ? [0] : []; } async function main() { for (const [a] of await Promise.all([1, 0].map(n => get(n)))) { const b = a ?? 5; console.log(b); } } main();
	`],
	['all-two', `
		async function get(n: i32): Promise<f64[]> { return n > 0 ? [0] : []; } async function main() { for (const [a] of await Promise.all([get(1), get(0)])) { const b = a ?? 5; console.log(b); } } main();
	`],
	['all-two-const', `
		async function get(n: i32): Promise<f64[]> { return n > 0 ? [0] : []; } async function main() { const ls = await Promise.all([get(1), get(0)]); for (const [a] of ls) { const b = a ?? 5; console.log(b); } } main();
	`],
	['all-awaited-pattern', `
		async function get(n: i32): Promise<f64[]> { return n > 0 ? [0] : []; } async function main() { const [[a], [c]] = await Promise.all([get(1), get(0)]); const b = a ?? 5; const d = c ?? 7; console.log(b, d); } main();
	`],
	['all-inferred', `
		async function get(n: i32) { return n > 0 ? [0.5] : []; } async function main() { for (const [a] of await Promise.all([get(1), get(0)])) { const b = a ?? 5; console.log(b); } } main();
	`],
	['all-then', `
		async function get(n: i32): Promise<f64[]> { return n > 0 ? [0] : []; } Promise.all([get(1), get(0)]).then(ls => { for (const [a] of ls) { const b = a ?? 5; console.log(b); } });
	`],
	['all-foreach', `
		async function get(n: i32): Promise<f64[]> { return n > 0 ? [0] : []; } async function main() { (await Promise.all([1, 0].map(get))).forEach(([a]) => { const b = a ?? 5; console.log(b); }); } main();
	`],
], [
	'4', 'm', '0.75', '2', '2', '1', '0.75', '257', '0.75', '0.75', '2', '0', '5', '0', '5', '0', '5', '0', '5', '0', '5', '0 7', '0.5', '5', '0', '5', '0', '5', '0', '5', '0', '5', '0', '5',
]));
