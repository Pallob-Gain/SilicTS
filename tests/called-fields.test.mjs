// SilicTS functions in fields of records and classes. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { VALUE } from '../compiler/library.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { sourceLocation, validateSourceMap } from '../tools/aot-debug.mjs';
import { compareAll } from './compare-programs.mjs';
import { packageSections } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

/** Counts the reads by name, the direct reads and the calls of a value in one function. */
function reads(source, name) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'app.ts', expandCalls: false });
	const names = validateSourceMap(sourceMap, binary).functions;
	const counts = { named: 0, direct: 0, calls: 0, methods: 0 };
	let at = packageSections(binary).functions + 2;
	for (const fn of names) {
		const count = binary.readUInt32LE(at + 4);
		if (fn.name === name || fn.name.startsWith(`${name}_`)) for (let pc = 0; pc < count; pc++) {
			const from = at + 8 + pc * 8, op = binary[from];
			if (op === OP.VALUE_OP && [VALUE.GET, VALUE.SET].includes(binary.readUInt16LE(from + 2))) counts.named++;
			counts.direct += op === OP.FIELD_GET || op === OP.FIELD_SET;
			counts.calls += op === OP.INVOKE;
			counts.methods += op === OP.INVOKE_METHOD;
		}
		at += 8 + count * 8;
	}
	return counts;
}

test('a constructor can write out the type of a managed field again', () => {
	const step = (type, value) => reads(`class Step { kept: ${type}; count: i32 = 0; constructor(from: ${type}) { this.kept = from; }
		go(by: i32): i32 { if (by > 2) this.kept = ${value}; this.count += by; return this.count; } }
		const steps = [new Step(${value}), new Step(${value})]; for (let i: i32 = 0; i < 4; i++) for (const step of steps) console.log(step.go(i));`, 'Step_go');
	for (const [type, value] of [['(v: i32) => i32', 'v => v + 1'], ['{ x: i32 }', '{ x: 1 }']]) {
		const { named, direct } = step(type, value);
		assert(!named && direct > 2, `${type}: ${named} ${direct}`);
	}
	// A subclass hands its argument on, and a field can also hold null.
	assert.equal(reads(`class Base { kept: ((v: i32) => i32) | null; constructor(kept: (v: i32) => i32) { this.kept = kept; } }
		class Step extends Base { count: i32; constructor(kept: (v: i32) => i32, count: i32) { super(kept); this.count = count * 2; }
			go(by: i32): i32 { this.count += by; return this.count; } }
		const steps = [new Step(v => v + 1, 1), new Step(v => v - 1, 2)];
		for (let i: i32 = 0; i < 4; i++) for (const step of steps) { console.log(step.go(2)); step.kept = null; }`, 'Step_go').named, 0);
	// A field that can also hold null takes the number of a union.
	assert.equal(reads(`class Step { kept: i32 | null; count: i32 = 0; constructor(kept: 1 | 5) { this.kept = kept; }
		go(by: i32): i32 { this.count += by; return this.count + (this.kept ?? 0); } }
		const steps = [new Step(1), new Step(5)]; for (let i: i32 = 0; i < 4; i++) for (const step of steps) console.log(step.go(2));`, 'Step_go').named, 0);
});

test('a call reads its function from the field directly', () => {
	const button = call => reads(`class Button { cb: ((v: i32) => i32) | null; constructor(cb: (v: i32) => i32) { this.cb = cb; }
			press(v: i32): i32 { return ${call}; } }
		const buttons = [new Button(v => v + 1), new Button(v => v * 2)];
		for (const button of buttons) { console.log(button.press(3)); button.cb = null; }`, 'Button_press');
	assert.deepEqual(button('this.cb!(v)'), { named: 0, direct: 1, calls: 0, methods: 1 });
	assert.deepEqual(button('this.cb?.(v) ?? 0'), { named: 0, direct: 1, calls: 0, methods: 1 });
	assert.deepEqual(button('this.cb ? this.cb(v) : 0'), { named: 0, direct: 2, calls: 0, methods: 1 });
	assert.deepEqual(reads(`interface Job { name: string; done: (v: i32) => i32; }
		function run(job: Job, from: i32): i32 { let all: i32 = from; for (let i: i32 = 0; i < 4; i++) all += job.done(i); return all + job.name.length; }
		console.log(run({ name: 'a', done: v => v + 1 }, 1), run({ name: 'bcd', done: v => v * 2 }, 2));`, 'run'),
	{ named: 0, direct: 2, calls: 0, methods: 1 });
});

const field = (name, ...rest) => [name, ...rest];
test('a function in a field gets its record and runs like in Node', t => compareAll(t, [
	field('the function reads and writes the record of the call', `const add = { n: 2, f: function (v: i32): i32 { this.n += v; return v + this.n; } };
		const times = { n: 3, f: function (v: i32): i32 { return v * this.n; } };
		let all: i32 = 0; for (let i: i32 = 1; i < 5; i++) for (const item of [add, times]) all += item.f(i) + item.f!(2) + (item.f)(3);
		console.log(all, add.n, times.n);`, '322 32 3'),
	field('a written this', `interface Item { n: i32; f: (this: Item, v: i32) => i32; }
		const items: Item[] = [{ n: 2, f: function (this: Item, v: i32) { this.n += v; return this.n; } }, { n: 5, f: function (this: Item, v: i32) { this.n *= v; return this.n; } }];
		let all: i32 = 0; for (let i: i32 = 1; i < 5; i++) for (const item of items) all += item.f(i); console.log(all, items[0].n, items[1].n);`, '193 12 120'),
	field('an argument that replaces the function or the record', `class Holder { cb: (v: i32) => i32; constructor(cb: (v: i32) => i32) { this.cb = cb; }
			swap(): i32 { this.cb = v => -v; return 4; } go(): i32 { return this.cb(this.swap()); } }
		for (const holder of [new Holder(v => v + 1), new Holder(v => v + 2)]) console.log(holder.go(), holder.go());
		interface Item { n: i32; f: (v: i32) => i32; }
		const first: Item = { n: 1, f: function (v: i32): i32 { return v + this.n; } }, second: Item = { n: 50, f: function (v: i32): i32 { return v - this.n; } };
		let item = first; function next(): i32 { item = second; return 7; } console.log(item.f(next()), item.f(next()));`, '5 -4', '6 -4', '8 -43'),
	field('a function that replaces itself', `class Once { cb: () => string; n: i32 = 0; constructor(name: string) { this.cb = () => { this.cb = () => 'later ' + name; this.n++; return 'first ' + name; }; } }
		for (const once of [new Once('a'), new Once('b')]) console.log(once.cb(), once.cb(), once.n);`, 'first a later a 1', 'first b later b 1'),
	field('null, missing and thrown', `interface Item { on: ((v: i32) => i32) | null; n: i32; }
		const items: Item[] = [{ on: v => { if (v > 1) throw new Error('v' + v); return v; }, n: 0 }, { on: null, n: 1 }];
		for (let i: i32 = 0; i < 3; i++) for (const item of items) { try { item.n += item.on?.(i) ?? 10; } catch (error) { console.log((error as Error).message); } finally { item.n++; } }
		console.log(items[0].n, items[1].n);`, 'v2', '4 34'),
	field('a getter and a method of the same name', `class Count { n: i32 = 0; f: (v: i32) => i32; constructor(f: (v: i32) => i32) { this.f = f; }
			get g(): (v: i32) => i32 { this.n++; return this.f; } go(): i32 { return this.g(this.n) + this.f(1); } }
		for (const count of [new Count(v => v + 10), new Count(v => v * 3)]) console.log(count.go(), count.go(), count.n);
		class One { f(): i32 { return 1; } } class Two extends One { override f(): i32 { return 2; } }
		class Both { one: One; f: () => i32; constructor(one: One, f: () => i32) { this.one = one; this.f = f; } go(): i32 { return this.one.f() * 10 + this.f(); } }
		for (const both of [new Both(new One(), () => 5), new Both(new Two(), () => 6)]) console.log(both.go());`, '22 23 2', '6 9 2', '15', '26'),
]));

test('a call of null in a field stops at the same place', t => {
	const source = `class Button { cb: ((v: i32) => i32) | null; constructor(cb: (v: i32) => i32) { this.cb = cb; }
			press(v: i32): i32 {
				return this.cb!(v);
			} }
		const buttons = [new Button(v => v + 1), new Button(v => v * 2)];
		for (const button of buttons) { console.log(button.press(3)); button.cb = null; console.log(button.press(4)); }`;
	return compareTyped(t, source, ['4'], (_, { function: name, pc }) => {
		const { sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts' });
		assert.equal(sourceLocation(sourceMap, name, pc).line, 3);
	}, 'panic: unwrap of null or undefined');
});
