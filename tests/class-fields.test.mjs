// SilicTS expanded methods and fixed class fields. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { validateSourceMap } from '../tools/aot-debug.mjs';
import { packageSections } from './package-sections.mjs';

/** The instructions and signature flags of each named function. */
function compile(source, options = {}) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'app.ts', ...options }), map = validateSourceMap(sourceMap, binary);
	const { functions, signatures } = packageSections(binary), found = [];
	let at = functions + 2, signature = signatures;
	for (let id = 0; id < binary.readUInt16LE(functions); id++) {
		const count = binary.readUInt32LE(at + 4);
		found.push({ ...map.functions[id], code: Array.from({ length: count }, (_, pc) => {
			const from = at + 8 + pc * 8;
			return [binary[from], binary[from + 1], binary.readUInt16LE(from + 2), binary.readUInt32LE(from + 4)];
		}) });
		at += 8 + count * 8;
	}
	for (const fn of found) {
		fn.flags = binary[signature + 1];
		signature += 4 + binary[signature] * 2;
	}
	return name => found.find(fn => fn.name === name || fn.name.startsWith(`${name}_`));
}
const count = (fn, op) => fn.code.filter(([code]) => code === op).length;
const counter = (members, use) => compile(`class Counter { count: i32 = 0; step: i32 = 2; ${members} }
	const counter = new Counter(), other = new Counter();
	${use} console.log(run(5), other.count);`)('run');
const loop = body => `function run(n: i32): i32 { let all = 0; for (let i = 0; i < n; i++) { ${body} } return all; }`;

test('a small method is expanded at a direct call in a loop', () => {
	const add = 'add(by: i32): i32 { this.count += by * this.step; return this.count; }';
	assert.equal(count(counter(add, loop('all += counter.add(i);')), OP.CALL), 0);
	// Several returns and a discarded result.
	assert.equal(count(counter('add(by: i32): i32 { if (by > 3) return this.step; this.count += by; return this.count; }',
		loop('all += counter.add(i); counter.add(all);')), OP.CALL), 0);
	// Bit 3 marks the caller, which now has to release what the method held.
	const store = 'data = new Uint8Array(4); add(by: i32): i32 { this.data[by & 3] = 1; this.count += by; return this.count; }';
	assert.equal(counter(store, loop('all += counter.add(i);')).flags, 12);
	// A few instructions need no call outside of a loop either.
	const once = counter(store, 'function run(n: i32): i32 { return counter.add(n); }');
	assert.deepEqual([once.flags, count(once, OP.CALL)], [12, 0]);
	// Code that runs once at startup keeps the call.
	const start = compile(`let count: i32 = 0; function add(by: i32): i32 { count += by; return count; }
		console.log(add(2)); for (let i = 0; i < 3; i++) add(i); console.log(count);`)('startup');
	assert.equal(count(start, OP.CALL), 1);
});

test('other methods keep their own frame', () => {
	const calls = members => {
		const fn = counter(members, loop('all += counter.add(i);'));
		return count(fn, OP.CALL) + count(fn, OP.INVOKE_METHOD);
	};
	// A recursive method still enters itself.
	assert(calls('add(by: i32): i32 { this.count++; return by > 0 ? this.add(by - 1) : this.count; }') > 0);
	// A method that handles its own errors is expanded with its handler.
	assert.equal(calls('add(by: i32): i32 { try { if (by > 3) throw new Error("big"); this.count += by; } catch (error) { this.count = 0; } return this.count; }'), 0);
	const long = Array.from({ length: 30 }, (_, i) => `this.count = (this.count * ${i + 2} + by) % 1009;`).join(' ');
	assert.equal(calls(`add(by: i32): i32 { ${long} return this.count; }`), 1);
});

test('a method calls another one on the same object directly', () => {
	const step = 'step(v: i32): i32 { return this.add(v) + this.add(1); }';
	const find = (members, extra = '') => compile(`class Counter { sum: i32 = 0; add(v: i32): i32 { this.sum += v; return this.sum; } ${members} }
		${extra}
		const counter = new Counter();
		function run(n: i32): i32 { let all = 0; for (let i = 0; i < n; i++) all += counter.step(i); return all; }
		console.log(run(5));`, { expandCalls: false });
	const own = find(step);
	assert.equal(count(own('Counter_step'), OP.CALL), 2);
	assert.equal(count(own('Counter_step'), OP.INVOKE_METHOD), 0);
	// The calls no longer hide the form of the object, so the loop needs none.
	assert(count(own('Counter_add'), OP.FIELD_SET) > 0);
	assert.deepEqual([count(own('run'), OP.CALL), count(own('run'), OP.INVOKE_METHOD)], [1, 0]);
	const direct = (members, extra) => count(find(members, extra)('Counter_step'), OP.INVOKE_METHOD) === 0;
	// A derived class which keeps the method agrees.
	assert(direct(step, 'class More extends Counter { more: i32 = 1; } console.log(new More().step(2));'));
	// One which replaces it gets calls of its own. An unknown receiver keeps the lookup.
	const replaced = 'class More extends Counter { override add(v: i32): i32 { return -v; } }';
	const both = find(step, replaced + ' console.log(new More().step(2));')('Counter_step');
	assert.deepEqual([count(both, OP.CALL), count(both, OP.INVOKE_METHOD)], [4, 0]);
	assert(direct(step, replaced + ' Promise.all([Promise.resolve<Counter>(new More())]).then(all => { console.log(all[0].step(2)); });'));
	assert(!direct(step, replaced + ' const all = new Set<Counter>([new More()]).values(); for (const one of all) console.log(one.step(2));'));
	// Reflection gives no program another function for a declared method.
	assert(direct(step, 'console.log(Object.getPrototypeOf(new Counter()) === null);'));
});

test('expanded instructions keep the position of the method', () => {
	const fn = compile(`class Table {
	private readonly items: i32[] = [];
	private at: i32 = 0;
	put(value: i32) { this.items.push(value); }
	take(): i32 {
		const found = this.items[this.at];
		this.at++;
		return found;
	}
}
const table = new Table();
function run(n: i32): i32 {
	let all = 0;
	for (let i = 0; i < n; i++) all += table.take();
	return all;
}
table.put(3); console.log(run(1));`)('run');
	const read = fn.code.findIndex(([op]) => op === OP.SEQ_GET);
	assert(read >= 0);
	assert.equal(fn.positions.filter(entry => entry.pc <= read).at(-1).line, 6);
	assert.deepEqual(fn.positions.map(entry => entry.pc), fn.positions.map(entry => entry.pc).toSorted((a, b) => a - b));
});

test('a reference field is loaded before a loop that cannot write it', () => {
	const build = (body, members = '') => compile(`class Ring { readonly id: i32; data = new Int16Array(8); spare = new Int16Array(8); at: i32 = 0;
		constructor(id: i32) { this.id = id; } ${members} }
		const ring = new Ring(1), other = new Ring(2);
		function run(n: i32): i32 { let all = 0; for (let i = 0; i < n; i++) { ${body} } return all; }
		console.log(run(5), ring.data[0], other.id, other.spare[0]);`)('run');
	/** Loads of a reference field inside a loop. */
	const loads = fn => {
		const back = fn.code.findLastIndex(([op, , , target], pc) => op === OP.JUMP && target <= pc);
		return fn.code.filter(([op, , , operand], pc) => op === OP.FIELD_GET && (operand >>> 16 & 255) === 13 && pc >= fn.code[back][3] && pc <= back).length;
	};
	assert.equal(loads(build('all += ring.data[i % 8]; ring.at = i;')), 0);
	// The write to the other field keeps only the load of that field.
	assert.equal(loads(build('ring.data[i % 8] = i; other.spare = ring.spare;')), 1);
	// Another object of this class can be the same one.
	assert(loads(build('all += ring.data[i % 8]; other.data = ring.spare;')) > 0);
	assert.equal(loads(build('all += ring.data[i % 8]; if (i === 2) console.log(all);')), 0);
});

test('a converted read keeps the fixed slots of a class', () => {
	const fixed = (read, field = 'count: i32 = 0;') => count(compile(`class Owner { ${field} add() { this.count++; } show() { console.log(${read}); } }
		const owner = new Owner();
		function run(n: i32) { for (let i = 0; i < n; i++) owner.add(); }
		run(3); owner.show();`)('run'), OP.FIELD_SET) > 0;
	for (const read of ['f64(this.count)', 'u8.wrap(this.count)', 'String(this.count)', 'f32(this.count) / 2'])
		assert(fixed(read), read);
	// An optional number has no scalar slot.
	assert(!fixed('f64(this.extra ?? 0)', 'count: i32 = 0; extra?: f32;'));
});

test('only a fresh container joins the fixed slots of a class', () => {
	const fixed = (initializer, type = '') => {
		const fn = compile(`function make(): Int16Array { console.log('make'); return new Int16Array(4); }
			class Owner { value${type} = ${initializer}; count: i32 = 0; add() { this.count++; } }
			const owner = new Owner();
			function run(n: i32) { for (let i = 0; i < n; i++) owner.add(); }
			run(3); console.log(owner.count, owner.value === undefined);`)('run');
		return count(fn, OP.FIELD_SET) > 0;
	};
	for (const [initializer, type] of [['new Int16Array(4)'], ['new Float32Array(300)'], ['[]', ': i32[]'], ['new Map<i32, i32>()'], ['new Set<string>()']])
		assert(fixed(initializer, type), initializer);
	// These run application code or read a value which can change.
	for (const [initializer, type] of [['make()'], ['new Int16Array(make().length)'], ['[make()]', ': Int16Array[]']])
		assert(!fixed(initializer, type), initializer);
});

/** A class with a loop over one method. Fixed slots leave no keyed access in the loop. */
const sampler = constructor => `class Sampler { total: i32 = 0; limit: i32; ${constructor} add(v: i32): i32 { this.total += v % this.limit; return this.total; } }`;
const sampling = 'const sampler = new Sampler(5); function run(n: i32): i32 { let all = 0; for (let i = 0; i < n; i++) all += sampler.add(i); return all; } console.log(run(4));';

test('a constructor that only computes its fields keeps fixed slots', () => {
	const fixed = constructor => count(compile(`let offset = 2; ${sampler(constructor)} offset++; ${sampling}`)('run'), OP.FIELD_SET) > 0;
	for (const body of ['this.limit = n;', 'this.limit = n * 2 + 1;', 'this.limit = n > 3 ? n : 3;', 'this.limit = i32(f32(n) / 2);', 'this.total = 4; this.limit = -n;'])
		assert(fixed(`constructor(n: i32) { ${body} }`), body);
	// These read other state, have an effect or use the object.
	for (const body of ['this.limit = n + offset;', 'console.log(n); this.limit = n;', 'this.limit = n; this.total = this.limit;', 'this.limit = n; this.limit = 3;'])
		assert(!fixed(`constructor(n: i32) { ${body} }`), body);
	// Nothing reads this field, so its store can go. A setter must still run.
	assert(fixed('private unread: i32 = 0; constructor(n: i32) { this.limit = n * 2; this.unread = n; }'));
	assert(!fixed('set twice(n: i32) { this.limit = n * 2; } constructor(n: i32) { this.limit = n * 3; this.twice = n; }'));
});

test('a class keeps fixed slots across modules', () => {
	const files = { 'sampler.ts': `export ${sampler('constructor(n: i32) { this.limit = n * 2; }')}` };
	const fixed = (source, more = {}) => count(compile(source, { files: { ...files, ...more } })('run'), OP.FIELD_SET) > 0;
	assert(fixed(`import { Sampler } from './sampler'; ${sampling}`));
	assert(fixed(`import { Sampler as Other } from './sampler'; ${sampling.replace('new Sampler', 'new Other')}`));
	assert(fixed(`import { Sampler } from './all'; ${sampling}`, { 'all.ts': `export { Sampler } from './sampler';` }));
	// A namespace object can carry the class to an unknown construction.
	assert(!fixed(`import { Sampler } from './sampler'; import * as all from './sampler'; ${sampling} console.log(new all.Sampler(2).limit);`));
});

test('a field that a method writes and nothing reads does not slow down its class', () => {
	const run = (members, body, use = 'console.log(run(unit, 3));') => {
		const fn = compile(`class Unit { a: i32 = 1; b: i32 = 2; ${members} } function run(q: Unit, k: i32): i32 { ${body} } const unit = new Unit(); ${use}`)('run');
		return [count(fn, OP.FIELD_GET), count(fn, OP.FIELD_SET), count(fn, OP.VALUE_OP)];
	};
	assert.deepEqual(run('busy: boolean = false;', 'q.busy = true; q.a = q.a + k & 255; q.busy = false; return q.a;'), [2, 3, 0]);
	assert.deepEqual(run('last: i32 = 0; count: i32 = 0;', 'q.last = k; q.count++; return q.b;')[2], 0);
	assert.deepEqual(run('last: i32 = 0; mark(k: i32): void { this.last = k; }', 'q.mark(k); return q.b;')[2], 0);
	// A field that only the constructor writes is still left out. The first value is the prototype.
	const layout = members => compile(`class Unit { a: i32 = 1; ${members} } function run(q: Unit): i32 { q.a++; return q.a; } console.log(run(new Unit(4)), run(new Unit(5)));`)('startup')
		.code.filter(([op]) => op === OP.STRUCT_NEW).map(([, , , window]) => window >>> 16);
	assert.deepEqual(layout('size: i32; constructor(size: i32) { this.size = size; }'), [2, 2]);
});
