// SilicTS private names as ordinary members. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { compareAll } from './compare-programs.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

/** The operations that ask for a brand: add, read and store a private member, and `#x in o`. */
const BRANDS = [30, 31, 45, 46];

/** How often the functions of a program use a brand and look a method up at run time. */
function count(source, options = {}) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'app.ts', ...options }), found = { brands: 0, methods: 0 };
	for (const { id } of sourceMap.functions) {
		const start = instructionOffset(binary, id);
		for (let at = start, end = start + 8 * binary.readUInt32LE(start - 4); at < end; at += 8) {
			const op = binary[at];
			if (op === OP.VALUE_OP && BRANDS.includes(binary.readUInt16LE(at + 2))) found.brands++;
			if (op === OP.INVOKE_METHOD) found.methods++;
		}
	}
	return found;
}

// Each entry has a title, a class C, a program with an instance `c` and the output.
const forms = [
	['a method', `class C { #n: i32 = 0; #add(k: i32): i32 { this.#n += k; return this.#n; }
		run(): i32 { for (let i = 0; i < 5; i++) this.#add(i); return this.#add(2); } }`, 'console.log(c.run(), c.run());', '12 24'],
	['a method and a public field', `class C { n: i32 = 1; #add(k: i32): i32 { this.n += k; return this.n; }
		run(): i32 { return this.#add(2) * this.#add(3); } }`, 'console.log(c.run(), c.n);', '18 6'],
	['a method without a field', 'class C { #twice(k: i32): i32 { return k * 2; } run(k: i32): i32 { return this.#twice(this.#twice(k)); } }',
		'console.log(c.run(3));', '12'],
	['optional, default and rest arguments', `class C { #n: i32 = 1; #a(x: i32, y: i32 = 5, z?: i32): string { return x + ' ' + y + ' ' + (z ?? -1) + ' ' + this.#n; }
		#r(p: string, ...r: i32[]): string { return p + r.join('-') + this.#n; }
		run(): string { return [this.#a(1), this.#a(1, 2, 3), this.#a(1, undefined, 3), this.#r('x'), this.#r('y', 1, 2)].join('|'); } }`,
	'console.log(c.run());', '1 5 -1 1|1 2 3 1|1 5 3 1|x1|y1-21'],
	['accessors', `class C { #n: i32 = 3; get #v(): i32 { return this.#n * 2; } set #v(x: i32) { this.#n = x + 1; }
		run(): string { const a = this.#v; this.#v = 7; const b = this.#v; this.#v += 2; this.#v++; const d = --this.#v, e = this.#v--;
			return [a, b, d, e, this.#n, (this.#v = 4)].join(); } }`, 'console.log(c.run());', '6,16,79,160,160,4'],
	['a setter alone', 'class C { #n: i32 = 3; set #v(x: i32) { this.#n = x * 2; } run(): i32 { this.#v = 6; return this.#n; } }', 'console.log(c.run());', '12'],
	['another object of the class', `class C { #x: i32 = 3; #len(): i32 { return this.#x * this.#x; }
		dist(o: C): i32 { o.#x++; return o.#len() - this.#len() + o.#x; } }`, 'console.log(c.dist(new C()), c.dist(c));', '11 4'],
	['static members', `class C { static #k: i32 = 2; static #seen: Map<string, i32> = new Map(); static #sq(x: i32): i32 { return x * x * C.#k; }
		static get #g(): i32 { return this.#k; } static set #g(v: i32) { C.#k = v; C.#seen.set('v', v); }
		static run(x: i32): i32 { C.#g += 1; return C.#sq(x) + this.#sq(1) + (C.#seen.get('v') ?? 0); } }`, 'console.log(C.run(3), C.run(3));', '33 44'],
	['captured variables', `let total: i32 = 0; class C { #n: i32 = 3; #m(k: i32): i32 { total += k; return this.#n + total; }
		run(): i32 { return this.#m(1) * this.#m(2); } }`, 'console.log(c.run(), total);', '24 3'],
	['an async method', `class C { #n: i32 = 1; async #a(k: i32): Promise<i32> { await Promise.resolve(); this.#n += k; return this.#n; }
		async run(): Promise<i32> { let s: i32 = 0; for (let i = 0; i < 3; i++) s += await this.#a(i); return s; } }`,
	'console.log(await c.run());', '7'],
	['closures', `class C { #n: i32 = 3; #m(k: i32): i32 { return k * this.#n; } get #g(): i32 { return this.#n + 1; }
		run(l: i32[]): string { const f = (x: i32): i32 => this.#m(x) + this.#g; return l.map(x => this.#m(x)).join() + l.map(f).join() + f(1); } }`,
	'console.log(c.run([1, 2]));', '3,67,107'],
	['recursion', `class C { #n: i32 = 3; #f(k: i32): i32 { return k <= 1 ? this.#n : k * this.#f(k - 1); }
		#even(k: i32): boolean { return k === 0 || this.#odd(k - 1); } #odd(k: i32): boolean { return k !== 0 && this.#even(k - 1); }
		run(): string { return this.#f(5) + ' ' + this.#even(9); } }`, 'console.log(c.run());', '360 false'],
	['a call from the constructor', `class C { #n: i32 = 1; out: i32 = 0; constructor() { this.#init(6); this.out = this.#g; }
		#init(k: i32): void { this.#n = k * 2; } get #g(): i32 { return this.#n; } }`, 'console.log(c.out);', '12'],
	['order of effects', `const log: string[] = []; const t = (s: string): i32 => { log.push(s); return log.length; };
		class C { #n: i32 = 1; self(): C { log.push('self'); return this; } #m(a: i32, b: i32): i32 { log.push('m'); return a + b + this.#n; }
			get #g(): i32 { log.push('get'); return this.#n; } set #g(v: i32) { log.push('set'); this.#n = v; }
			run(): i32 { const r = this.self().#m(t('a'), t('b')); this.self().#g = t('v'); this.self().#g += t('w'); return r + this.self().#n; } }`,
	'console.log(c.run(), log.join());', '22 self,a,b,m,self,v,set,self,get,w,set,self'],
	['errors', `class C { #n: i32 = 1; #bad(k: i32): i32 { if (k > 2) throw new Error('bad' + this.#n); return k; }
		get #g(): i32 { throw new Error('g'); } run(k: i32): string { try { return '' + this.#bad(k); } catch (e) { return e.message; } finally { this.#n++; } }
		see(): string { try { return '' + this.#g; } catch (e) { return e.message + this.#n; } } }`,
	'console.log(c.run(1), c.run(3), c.run(3), c.see());', '1 bad2 bad3 g4'],
	['a type parameter', `class Box<T> { #list: T[] = []; #put(v: T): i32 { this.#list.push(v); return this.#list.length; }
		add(...v: T[]): i32 { let r: i32 = 0; for (const x of v) r = this.#put(x); return r; } get(i: i32): T { return this.#list[i]!; } }
		class C extends Box<string> {}`, "console.log(c.add('a', 'b'), c.get(1));", '2 b'],
	['equal names in a base and a derived class', `class A { #n: i32 = 1; #m(): i32 { return this.#n; } base(): i32 { return this.#m() + 10; } get v(): i32 { return this.#n; } }
		class C extends A { #n: i32 = 7; #m(): i32 { return this.#n * 100 + this.base(); } run(): i32 { return this.#m() + super.v; }
			override get v(): i32 { return super.v + 5; } }`, 'console.log(c.run(), c.base(), c.v, new A().base());', '712 11 6 11'],
	['a private and a public name', `class C { #n: i32 = 1; n: i32 = 5; #m(): i32 { return this.#n; } m(): i32 { return this.n; }
		run(): i32 { this.#n++; return this.#m() * 10 + this.m(); } }`, 'console.log(c.run());', '25'],
];
const closed = ([title, code, use, ...lines]) => [title, `${code}\nconst c = new C(); ${use}`, ...lines];
// Now the keys of the object are visible, so the class keeps its brands.
const opened = ([title, code, use, ...lines]) => [title, `${code}\nconst c = new C(); ${use} for (const key in c) if (key.includes('#')) console.log(key);`, ...lines];

test('private members are ordinary members when nobody can list their keys', async t => {
	for (const form of forms) {
		const [title, source] = closed(form);
		const { brands, methods } = count(source);
		assert.equal(brands, 0, title);
		// A static field with a Map keeps the lookup of static methods, and a list calls a closure.
		if (!['static members', 'closures'].includes(title)) assert.equal(methods, 0, title);
	}
	await compareAll(t, forms.map(closed));
});

test('a class with visible keys calls its private methods directly', async t => {
	for (const form of forms) {
		const [title, source] = opened(form), { brands, methods } = count(source);
		// The class itself stays hidden.
		if (title === 'static members') continue;
		assert.ok(brands > 0, title);
		// Code outside of the class cannot pass the hidden table of the brands. One function reads all properties that can be getters.
		const outside = source.match(/\b(c|super|new \w+\(\)|this)\.\w+/g).length + 1;
		if (title !== 'closures') assert.ok(methods <= outside, `${title}: ${methods}`);
	}
	await compareAll(t, forms.map(opened));
});

// A class with every kind of private member. Its brands are gone if and only if nobody can see the keys.
const mixed = `class P { a: i32 = 1; #b: i32 = 2; #m(k: i32): i32 { return this.a + this.#b + k; } get #g(): i32 { return this.#b; } set #g(v: i32) { this.#b = v; }
	static #n: i32 = 4; static #q(k: i32): i32 { return k + P.#n; } static add(): i32 { return ++P.#n; } m(): i32 { this.#g += 1; return this.#m(P.#q(this.#g)); } }\n`;

test('no program can see the key of a private member', async t => {
	// Each entry has a title, whether an object is visible, a program and the output.
	const uses = [
		['one object', false, 'const p = new P(); console.log(p.m(), p.a);', '11 1'],
		['JSON', true, 'const p = new P(); console.log(p.m(), JSON.stringify(p));', '11 {"a":1}'],
		['JSON of a list', true, 'const l = [new P()]; console.log(l[0]!.m(), JSON.stringify({ l }));', '11 {"l":[{"a":1}]}'],
		['the keys of an object', true, 'const p = new P(); console.log(Object.keys(p).join(), p.m());', 'a 11'],
		['a loop over the keys', true, 'const p = new P(); for (const key in p) console.log(key); console.log(p.m());', 'a', '11'],
		['a key that the program computes', true, "const p = new P(), key = '#b' + '@0'; console.log('a' in p, key in p, Object.hasOwn(p, key), p.m());", 'true false false 11'],
		['the text of an object', true, "const p = new P(); console.log(p.m(), '' + p, `${p}`);", '11 [object Object] [object Object]'],
		['an object in the console', false, 'const p = new P(); console.log(p.m()); console.log(p);', '11', '[object Object]'],
		['an interface', true, 'interface V { a: i32 } const p = new P(), v: V = p; console.log(Object.keys(v).join(), p.m());', 'a 11'],
		['the prototype', true, 'const p = new P(); console.log(Object.keys(Object.getPrototypeOf(p)!).length, p.m());', '0 11'],
		['a caught object', true, `class E { name: string = 'E'; message: string = 'm'; #c: i32 = 7; #z(): i32 { return this.#c; } code(): i32 { return this.#z(); } }
			try { throw new E(); } catch (e) { if (e instanceof E) console.log(e.code(), JSON.stringify(e)); }`, '7 {"name":"E","message":"m"}'],
		['the class as a value', true, 'const c = P; console.log(new c().m(), Object.keys(c).length, P.add());', '11 0 5'],
		['a text with the same characters', false, `const o = { '#b@0': 5, '#m@0': 6 }; console.log(new P().m(), o['#b@0'], Object.keys(o).join());`, '11 5 #b@0,#m@0'],
		['a computed static method', true, `const key = \`#x\${'@1'}\` as const; class S { static #x(): i32 { return 1; } static [key](): i32 { return 5; }
				static run(): i32 { return S.#x(); } }
			console.log(S.run(), new P().m());`, '1 11'],
		['a computed static field', true, `const key = '#x' + '@1'; class S { static #x: i32 = 1; static get [key](): i32 { return 5; } static run(): i32 { return ++S.#x; } }
			console.log(S.run(), S.run(), new P().m());`, '2 3 11'],
	];
	for (const [title, isVisible, use] of uses) assert.equal(count(mixed + use).brands > 0, isVisible, title);
	await compareAll(t, uses.map(([title, , use, ...lines]) => [title, mixed + use, ...lines]));
});

test('private members keep their brands where an ordinary member can differ', async t => {
	const programs = [
		['a test for the brand', `class C { #n: i32 = 4; #m(): i32 { return this.#n; } static is(o: C): boolean { return #n in o; } run(): i32 { return this.#m(); } }
			const c = new C(); console.log(C.is(c), c.run());`, 'true 4'],
		['an accessor field', 'class C { accessor #n: i32 = 4; #m(): i32 { return this.#n++; } run(): i32 { return this.#m() + this.#n; } } console.log(new C().run());', '9'],
		['a class with a decorator', `function note(_: () => i32, context: ClassMethodDecoratorContext<C, () => i32>): void { console.log(context.name === 'run'); }
			class C { #n: i32 = 4; #m(): i32 { return this.#n; } @note run(): i32 { return this.#m(); } } console.log(new C().run());`, 'true', '4'],
		['a class with several declarations', `function make(k: i32): i32 { class C { #n: i32 = k; #m(): i32 { return this.#n; } run(): i32 { return this.#m(); } } return new C().run(); }
			console.log(make(3), make(5));`, '3 5'],
		['an object from its own class', `class C { #v: i32 = 5; #g(): i32 { return this.#v; } static make(): C { return new this(); } run(): i32 { return this.#g(); } }
			console.log(C.make().run(), JSON.stringify(C.make()));`, '5 {}'],
		['a static field that can be read too early', `class C { static a: i32 = C.#m(3); static #k: i32 = 2; static #m(v: i32): i32 { return v; } static b: i32 = C.#m(4) + C.#k; }
			console.log(C.a, C.b);`, '3 6'],
	];
	for (const [title, source] of programs) assert.ok(count(source).brands > 0, title);
	// A script can hand a value to any code.
	const files = { 'lib.js': 'export const size = 2;' };
	const script = "import { size } from './lib.js'; class C { #n: i32 = 4; run(): i32 { return this.#n; } } console.log(new C().run(), size);";
	assert.ok(count(script, { files }).brands > 0);
	await compareAll(t, [...programs, ['a script', { main: script, lib: files['lib.js'] }, '4 2']]);
});

test('a private member of another object stops the program at its access', async t => {
	const failures = [
		['a static method of a derived class', `class A { static #sq(x: i32): i32 { return x * x; } static run(x: i32): i32 { return this.#sq(x); } }
class B extends A {}
console.log(A.run(3)); console.log(B.run(3));`, ['9'], [1, 86]],
		['an accessor that runs before the fields', `class A { #kind: string = 'a'; constructor() { console.log(this.#kind, this.#read()); } #read(): i32 { return [this][0]!.v; } get v(): i32 { return 1; } }
class B extends A { #n: i32 = 5; override get v(): i32 { return this.#n; } }
console.log(new A().v); console.log(new B().v);`, ['a 1', '1'], [2, 65]],
		['a private method of an object in a list', `class A { t: i32; constructor() { this.t = 0; this.t = [this][0]!.go(); } go(): i32 { return 1; } }
class B extends A { #s: i32 = 7; #q(): i32 { this.#s = 3; return 4; } override go(): i32 { return this.#q(); } get s(): i32 { return this.#s; } }
console.log(new A().t); const b = new B(); console.log(b.t, b.s);`, ['1'], [2, 99]],
		['a private field behind two overridden members', `class A { t: i32 = 0; constructor() { this.t = [this][0]!.p; } get p(): i32 { return 2; } }
class M extends A { override get p(): i32 { return this.q(); } q(): i32 { return 1; } }
class B extends M { #s: i32 = 9; override q(): i32 { return this.#s; } }
console.log(new M().t); console.log(new B().t);`, ['1'], [3, 61]],
	];
	for (const [, source, lines, position] of failures) {
		await compareTyped(t, source, lines, (_, failure) => {
			const { functions } = compileSourceArtifact(source, { fileName: 'app.ts' }).sourceMap;
			const { line, column } = functions.find(fn => fn.name === failure.function).positions.findLast(({ pc }) => pc <= failure.pc);
			assert.deepEqual([line, column], position);
		}, 'private field receiver has the wrong brand');
	}
});

test('a private member keeps its brand if a base constructor can use it before it exists', () => {
	const program = (base, derived = 'override get p(): i32 { return this.#s; }') => `class A { t: i32 = 0; get p(): i32 { return 2; } go(): i32 { return 1; } ${base} }
		class B extends A { #s: i32 = 9; own(): i32 { return this.#s; } ${derived} } const b = new B(); console.log(b.t, b.p, b.own());`;
	// The compiler refuses a constructor that surely reaches the field.
	const refused = [
		'constructor() { this.t = this.p; }',
		"constructor() { this.t = this['p']; }",
		'f: () => i32; constructor() { this.f = () => this.p; this.t = this.f(); }',
		'constructor() { this.t = this.first; } get first(): i32 { return this.p; }',
	];
	const early = [
		'constructor() { this.t = [this][0]!.p; }',
		'constructor() { const r = { me: this }; this.t = r.me.p; }',
		'constructor() { this.t = new Map([[1, this]]).get(1)!.p; }',
		'constructor(k: boolean = true) { this.t = (k ? this : new A(false)).p; }',
		'constructor() { const x: A = [this][0]!; if (x instanceof B) this.t = x.own(); }',
		'constructor() { this.#start(); } #start(): void { const l = [this]; this.t = l[0]!.p; }',
	];
	const late = [
		'constructor() { this.t = 5; this.t += this.t; }',
		'constructor() { this.#start(); } #start(): void { this.t = this.#twice(3); } #twice(k: i32): i32 { return 2 * k; }',
		'f = (): i32 => this.p;',
		'f: () => i32; constructor() { this.f = () => this.p; }',
		'run(): i32 { const l = [this]; return l[0]!.p; }',
	];
	for (const base of refused) assert.throws(() => count(program(base)), /A constructor may not use p, because the class B overrides it and reads #s, which has no value yet/, base);
	for (const base of early) assert.ok(count(program(base)).brands > 0, base);
	for (const base of late) assert.equal(count(program(base)).brands, 0, base);
	// This accessor of the derived class uses no private member.
	assert.equal(count(program(refused[0], 'override get p(): i32 { return 6; }')).brands, 0);
});

test('equal private names of a base and a derived class are different members', async t => {
	const both = (base, derived, use) => `class A { ${base} } class B extends A { ${derived} } const b = new B(); console.log(${use});`;
	await compareAll(t, [
		// An object of B still runs the private methods of A.
		['a method that nobody calls in the derived class', both('p: i32 = 9; #one(k: i32): i32 { return k; } #two(k: i32): i32 { return this.#one(this.p); } run(k: i32): i32 { return this.#two(k); }',
			'#two(k: i32): i32 { return 1; }', 'b.run(6)'), '9'],
		['a method that nobody calls in the base class', both('#one(k: i32): i32 { return k; } own(): i32 { return 5; }', '#one(k: i32): i32 { return k * 2; } run(): i32 { return this.#one(4); }', 'b.run(), b.own()'), '8 5'],
		['a field that the base class only writes', both('#n: i32 = 1; put(v: i32): void { this.#n = v; }', '#n: i32 = 2; read(): i32 { this.put(7); return this.#n; }', 'b.read()'), '2'],
		['static methods', `class A { static #s(): i32 { return 1; } static a(): i32 { return A.#s(); } } class B extends A { static #s(): i32 { return 2; } static b(): i32 { return B.#s(); } }
			console.log(A.a(), B.b(), B.a());`, '1 2 1'],
		['nested classes', `class O { #y: i32 = 5; #m(): i32 { return this.#y; } run(): i32 { class I { #x: i32 = 7; #m(): i32 { return 3; } get(o: O): i32 { return this.#x + this.#m() + o.run2(); } } return new I().get(this); }
			run2(): i32 { return this.#m(); } } console.log(new O().run());`, '15'],
	]);
});

test('waiting and handlers change nothing for private members', () => {
	const program = (before, after, wait = '', promise = type => type) => mixed + `class Q { #n: i32 = 1; ${before} #step(k: i32): ${promise('i32')} { ${after[0]} this.#n += k; ${after[1]} return this.#n; }
		${before} run(): ${promise('i32')} { let s: i32 = 0; for (let i: i32 = 0; i < 9; i++) { ${after[0]} s += ${wait} this.#step(i); ${after[1]} } return s; } }
		console.log(${wait} new Q().run(), new P().m());`;
	for (const source of [program('', ['', '']), program('async', ['', ''], 'await', type => `Promise<${type}>`), program('', ['try {', '} finally { P.add(); }']),
		program('async', ['try {', '} finally { P.add(); }'], 'await', type => `Promise<${type}>`)]) {
		const { brands, methods } = count(source);
		assert.deepEqual([brands, methods], [0, 0], source);
	}
});
