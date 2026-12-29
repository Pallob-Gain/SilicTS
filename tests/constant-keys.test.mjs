// SilicTS keys with a constant text. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSource } from '../compiler/index.mjs';
import { compareAll } from './compare-programs.mjs';

const compile = (source, files = {}) => compileSource(source, { files, fileName: 'keys.ts', target: 'desktop' });

// The program with the named keys is the same as the one with the fields.
const pairs = {
	'a table of an enum': [`const POWER: Record<Mode, i32> = { [Mode.Off]: 0, [Mode.Heat]: 80 };
		function f(m: Mode): i32 { return POWER[m] + POWER[Mode.Heat]; } console.log(f(Mode.Off), f(Mode.Heat));`,
	`const POWER: Record<Mode, i32> = { off: 0, heat: 80 };
		function f(m: Mode): i32 { return POWER[m] + POWER.heat; } console.log(f(Mode.Off), f(Mode.Heat));`],
	'a store': ['const o = { heat: 1, name: 2 }; function f(): void { o[Mode.Heat] = 5; o[NAME] += 2; o[Mode.Heat]++; } f(); f(); console.log(o.heat, o.name);',
		'const o = { heat: 1, name: 2 }; function f(): void { o.heat = 5; o.name += 2; o.heat++; } f(); f(); console.log(o.heat, o.name);'],
	'a class': ['class C { [NAME] = 3; [Mode.Heat](): i32 { return this[NAME] + 1; } } const c = new C(); console.log(c[Mode.Heat](), c[NAME]);',
		'class C { name = 3; heat(): i32 { return this.name + 1; } } const c = new C(); console.log(c.heat(), c.name);'],
	'a pattern': ['function f({ [Mode.Heat]: a, [NAME]: b = 4 }: { heat: i32; name?: i32 }): i32 { return a + b; } console.log(f({ heat: 1 }), f({ heat: 2, name: 3 }));',
		'function f({ heat: a, name: b = 4 }: { heat: i32; name?: i32 }): i32 { return a + b; } console.log(f({ heat: 1 }), f({ heat: 2, name: 3 }));'],
	'an optional method': ['type Row = { heat?: (n: i32) => i32 }; const rows: Row[] = [{ [Mode.Heat]: n => n * 2 }, {}]; for (const row of rows) console.log(row[Mode.Heat]?.(4) ?? -1);',
		'type Row = { heat?: (n: i32) => i32 }; const rows: Row[] = [{ heat: n => n * 2 }, {}]; for (const row of rows) console.log(row.heat?.(4) ?? -1);'],
	'an index of a list': ['const list = [10, 20, 30], AT: u8 = 2; function f(): i32 { return list[AT] + list[Pin.Clock] + list[AT - 2]; } console.log(f());',
		'const list = [10, 20, 30]; function f(): i32 { return list[2] + list[1] + list[0]; } console.log(f());'],
};

test('a constant key is compiled like the name of the field', () => {
	const names = "const NAME = 'name'; enum Mode { Off = 'off', Heat = 'heat' } enum Pin { Data, Clock }\n";
	for (const [name, [keys, fields]] of Object.entries(pairs)) assert.ok(compile(names + keys).equals(compile(names + fields)), name);
	const modules = { 'names.ts': "export const NAME = 'name'; export enum Mode { Heat = 'heat' }", 'again.ts': "export { NAME as OTHER } from './names.js';" };
	assert.ok(compile("import { NAME, Mode } from './names.js'; import * as names from './names.js'; import { OTHER } from './again.js'; const o = { [NAME]: 1, [Mode.Heat]: 2 }; console.log(o[names.NAME], o[names.Mode.Heat], o[OTHER]);", modules)
		.equals(compile("import { NAME, Mode } from './names.js'; import * as names from './names.js'; import { OTHER } from './again.js'; const o = { name: 1, heat: 2 }; console.log(o.name, o.heat, o.name);", modules)));
});

test('a key that is not known yet keeps its error', () => {
	const early = /before initialization/;
	assert.throws(() => compile("const o = { a: 1 }; function f(): i32 { return o[KEY]; } console.log(f()); const KEY = 'a';"), early);
	assert.throws(() => compile("function f(): i32 { const o = { a: 1 }, n = get(); const KEY = 'a'; function get(): i32 { return o[KEY]; } return n; } console.log(f());"), early);
	assert.throws(() => compile("enum M { A = 'x', B = 'x' } console.log({ [M.A]: 1, [M.B]: 2 }.x);"), /same name/);
});

test('constant keys keep the result of JavaScript', t => compareAll(t, [
	['the order of the keys', `enum N { A, B, C } enum M { X = 'x' } const names: Record<N, string> = { [N.C]: 'c', [N.A]: 'a', [N.B]: 'b' }, mixed = { [M.X]: 1, [N.B]: 2, y: 3, [N.A]: 4 };
		for (const n of [N.B, N.C]) console.log(names[n], names[N.A]);
		console.log(Object.keys(names).join(), JSON.stringify(mixed), mixed[N.B]);`, 'b a', 'c a', '0,1,2 {"0":4,"1":2,"x":1,"y":3} 2'],
	['special names', `const MAKE = 'constructor', EMPTY = '', DASH = 'on-off', WORD = 'default';
		const o = { [MAKE]: 1, [EMPTY]: 2, [DASH]: 3, [WORD]: 4 }; class C { [MAKE](): i32 { return 5; } [DASH] = 6; }
		const c = new C(), d: Record<string, i32> = { [WORD]: 1 }; d[DASH] = 7; console.log(o[MAKE], o[EMPTY], o[DASH], o[WORD], c[MAKE](), c[DASH], Object.keys(d).join());`, '1 2 3 4 5 6 default,on-off'],
	['accessors, static members and super', `enum M { V = 'v', Get = 'get' } let reads = 0;
		class A { n = 1; get [M.V](): i32 { reads++; return this.n; } set [M.V](x: i32) { this.n = x * 2; } [M.Get](): i32 { return this[M.V]; } static [M.Get](): string { return 'static'; } }
		class B extends A { override [M.Get](): i32 { return super[M.Get]() + 100; } }
		const b = new B(); b[M.V] = 4; b[M.V] += 1; console.log(b[M.Get](), A[M.Get](), b.v, reads);`, '118 static 18 3'],
	['a constant of a loop and of a switch', `const o = { a: 1, b: 2 }, calls: (() => i32)[] = [];
		for (const n of [1, 2]) { const KEY = 'b'; calls.push(() => o[KEY] * n); }
		function f(n: i32): i32 { let s = 0; for (let i = 0; i < n; i++) switch (i) { case 0: const KEY = 'a'; s += o[KEY]; break; default: s += o['b']; } return s; }
		o.b = 5; console.log(calls[0]() + calls[1](), f(3));`, '15 11'],
	['a member with another value than in TypeScript', `enum E { A = 7 / 2 * 2, B = 1 } enum F { X = 16777217, Y = 0.5 } enum T { Half = \`\${325 / 2}px\`, Default = Half, Plain = 'p' }
		const enum C { Half = \`\${325 / 2}px\`, Real = 5 / 2 } const W = 325, KEY = \`\${W / 2}px\`; const e: Record<string, i32> = { [E.A]: 1, [E.B]: 2, [F.X]: 3 }, t: Record<string, i32> = { [T.Default]: 4, [T.Plain]: 5 }, c: Record<string, i32> = { [C.Half]: 6, [C.Real]: 7 }, k: Record<string, i32> = { [KEY]: 8 };
		for (const o of [e, t, c, k]) console.log(Object.keys(o).join()); console.log(e[E.A], e[F.X], t[T.Half], t[T.Plain], t['162px'], c[C.Half], c[C.Real], k[KEY]);
		const names: Record<E, string> = { [E.A]: 'a', [E.B]: 'b' }; const all: E[] = [E.A, E.B]; console.log(all.map(x => names[x]).join());`, '1,6,16777216', '162px,p', '162.5px,2.5', '162px', '1 3 4 5 4 6 7 8', 'a,b'],
	['a dictionary and a missing key', `enum M { A = 'a', B = 'b' } const hits: Record<string, i32> = {}; hits[M.B] = 1; hits[M.B]++;
		const part: { a?: i32 } = {}; console.log(hits[M.B], M.A in hits, part[M.A] ?? 'none'); delete hits[M.B]; console.log(Object.keys(hits).length);`, '2 false none', '0'],
]));
