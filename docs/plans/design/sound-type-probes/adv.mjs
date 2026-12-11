// Adversarial soundness probes: compile into scratch only.
import { compileSource } from '../../../../compiler/index.mjs';
import fs from 'node:fs';
import path from 'node:path';
const dir = path.resolve('out/sound-type-probes/pkg');
const BIG = `u64('18446744073709551615')`;
const probes = {
	// numeric kinds are TS subtypes of number
	kindReturn: `function f(): number { return ${BIG}; } const n = f(); console.log('kindReturn', typeof n); console.log(n + 1);`,
	kindObjectField: `const o: { n: number } = { n: ${BIG} }; console.log('kindObjectField'); console.log(o.n + 1);`,
	kindArrayElem: `const xs: number[] = [${BIG}]; console.log('kindArrayElem'); console.log(xs[0] + 1);`,
	kindReadonlyArray: `const bs: u64[] = [${BIG}]; const ns: readonly number[] = bs; console.log('kindReadonlyArray'); console.log(ns[0] + 1);`,
	kindCallback: `const bs: u64[] = [${BIG}]; console.log('kindCallback'); bs.forEach((n: number) => console.log(n + 1));`,
	kindUnion: `const v: number | string = ${BIG}; console.log('kindUnion'); if (typeof v === 'number') console.log(v + 1);`,
	kindTypeofUnknown: `const u: unknown = ${BIG}; console.log('kindTypeofUnknown'); if (typeof u === 'number') { const n: number = u; console.log(n + 1); }`,
	kindPromise: `async function g(): Promise<u64> { return ${BIG}; } async function h() { const p: Promise<number> = g(); const n = await p; console.log(n + 1); } console.log('kindPromise'); h();`,
	kindGeneric: `function id<T>(x: T): T { return x; } const n: number = id(${BIG}) as number; console.log('kindGeneric'); console.log(n + 1);`,
	kindMathMax: `const n = Math.max(${BIG}); console.log('kindMathMax', n);`,
	kindDefaultParam: `function f(x: number = ${BIG}) { return x + 1; } console.log('kindDefaultParam'); console.log(f());`,
	kindTuple: `const t: [number] = [${BIG}]; console.log('kindTuple'); console.log(t[0] + 1);`,
	kindFieldInit: `class C { n: number = ${BIG}; } console.log('kindFieldInit'); console.log(new C().n + 1);`,
	kindArrow: `const f = (): number => ${BIG}; console.log('kindArrow'); console.log(f() + 1);`,
	kindCatch: `try { throw ${BIG}; } catch (e) { if (typeof e === 'number') { const n: number = e; console.log('kindCatch'); console.log(n + 1); } }`,
	kindF32: `const xs: readonly number[] = [f32(0.1)]; console.log('kindF32', xs[0] === 0.1, xs[0]);`,
	// width subtyping + in
	inNarrow: `type A = { a: number }; type B = { b: string }; const bb = { b: 'x', a: 'oops' }; const x: A | B = bb; if ('a' in x) { console.log('inNarrow', typeof x.a); console.log(x.a + 1); }`,
	implicitIndex: `type T = { a: number }; const full = { a: 1, b: 'str' }; const t: T = full; const d: { [k: string]: number } = t; console.log('implicitIndex', typeof d['b'], Object.keys(d).length);`,
	// generator resume value
	genNoArg: `function* g(): Generator<number, void, number> { const x = yield 1; console.log('genNoArg', typeof x); } const it = g(); it.next(); it.next();`,
	genForOf: `function* g(): Generator<number, void, number> { const x = yield 1; console.log('genForOf', typeof x); } for (const v of g()) console.log(v);`,
	// built-ins whose lib type disagrees with runtime
	stringifyUndefined: `const s: string = JSON.stringify(undefined); console.log('stringifyUndefined', typeof s);`,
	reduceEmpty: `const xs: number[] = []; const r: number = xs.reduce((a, b) => a + b); console.log('reduceEmpty', typeof r);`,
	regexpGroup: `const m = /a(b)?/.exec('a'); if (m !== null) { const g: string = m[1]; console.log('regexpGroup', typeof g, m.length); }`,
	matchGroup: `const m = 'a'.match(/a(b)?/); if (m !== null) { const g: string = m[1]; console.log('matchGroup', typeof g); }`,
	spreadGetter: `class C { get x(): number { return 1; } } const s = { ...new C() }; const n: number = s.x; console.log('spreadGetter', typeof n);`,
	tdzHoist: `f(); let x: number = 5; function f() { console.log('tdzHoist', typeof x); }`,
	tdzClosure: `const g = () => y; console.log('tdzClosure', typeof g()); const y: number = 3;`,
	awaitThenable: `async function h() { const t = { then(resolve: (v: number) => void) { resolve(5); } }; const v: number = await t; console.log('awaitThenable', typeof v); } h();`,
	voidNarrow: `const cb: () => void = () => 42; const v = cb(); console.log('voidNarrow', typeof v);`,
	neverBranch: `type K = 'a' | 'b'; function k(x: K): number { switch (x) { case 'a': return 1; case 'b': return 2; } } const raw: string = 'c'; console.log('neverBranch', k(raw as K));`,
	optionalArity: `const f = (x?: number) => (x === undefined ? 'u' : typeof x); const g: () => string = f; const h: (s: string) => string = g; console.log('optionalArity', h('str'));`,
	optionalArityMethod: `interface I { m(): string } interface J { m(s: string): string } class C { m(x?: number) { return typeof x; } } const i: I = new C(); const j: J = i; console.log('optionalArityMethod', j.m('str'));`,
	objectValues: `type T = { a: number }; const full = { a: 1, b: 'str' }; const t: T = full; const vs: number[] = Object.values(t); console.log('objectValues', vs.length);`,
	enumReverse: `enum E { A } const n: string = E[5]; console.log('enumReverse', typeof n);`,
	arrayAt: `const xs: number[] = [1]; const v = xs.at(5); console.log('arrayAt', typeof v);`,
	mapIterValue: `const m = new Map<string, number>(); const it = m.values(); const r = it.next(); console.log('mapIterValue', typeof r.value, r.done);`,
	sortMixed: `const xs: number[] = [3, 1]; xs.sort(); console.log('sortMixed', typeof xs[0]);`,
	splitIndex: `const parts = 'a'.split(','); const s: string = parts[3]; console.log('splitIndex', typeof s);`,
	fromEntries: `const o: { [k: string]: number } = Object.fromEntries([['a', 1]]); console.log('fromEntries', typeof o['z']);`,
	thisUndefined: `class C { n = 1; get() { return this.n; } } const c = new C(); const f = c.get; try { console.log('thisUndefined', f()); } catch (e) { console.log('caught'); }`,
	privateBrand: `class A { #x = 1; static has(o: unknown) { return o instanceof A; } } console.log('privateBrand', A.has({}));`,
	arrayLengthGrow: `const xs: number[] = [1]; xs.length = 3; const v: number = xs[2]; console.log('arrayLengthGrow', typeof v);`,
	assignSpreadOpt: `type P = { a?: number }; const p: P = {}; const q: { a: number } = { a: 1, ...p }; console.log('assignSpreadOpt', typeof q.a);`,
	asyncTupleAll: `async function h() { const [a, b] = await Promise.all([Promise.resolve(1), Promise.resolve('x')]); console.log('asyncTupleAll', typeof a, typeof b); } h();`,
	bigintMix: `const b: bigint = 5n; console.log('bigintMix', typeof b);`,
	frozenThread: `console.log('frozenThread skipped');`,
};
fs.mkdirSync(dir, { recursive: true });
const only = process.argv.slice(2);
for (const [name, body] of Object.entries(probes)) {
	if (only.length && !only.includes(name)) continue;
	const fileName = path.join(dir, name, 'main.ts');
	try {
		const binary = compileSource(body + '\n', { fileName, target: 'desktop' });
		fs.writeFileSync(path.join(dir, name + '.uvm'), binary);
		console.log(`ACCEPT ${name}`);
	} catch (error) {
		const message = String(error.message).split('\n').map(line => line.replace(/^.*?main\.ts:/, 'main.ts:')).slice(0, 2).join(' | ');
		console.log(`REJECT ${name}: ${message}`);
	}
}
