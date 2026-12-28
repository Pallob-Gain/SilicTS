// SilicTS calls that pass the captured variables of a function. Project license not selected.
import test from 'node:test';
import { compareAll } from './compare-programs.mjs';

// All expected values come from Node.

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
