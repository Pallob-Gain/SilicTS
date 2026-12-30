// SilicTS class fields and methods in native loops. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compareCountdown, compareTyped } from './typed-executors.mjs';

function model(source) {
	const logs = [];
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext } });
	runInNewContext(outputText, {
		console: { log: (...values) => logs.push(values.join(' ')) },
		i32: value => value | 0, f32: Math.fround, f64: value => value,
	});
	return logs;
}
const calls = (body, name) => body.split(`@uvm_aot_${name}(`).length - 1;
/** The native bodies that contain a loop, which is where a method is expanded. */
const functions = ir => ir.split(/^define /m).slice(1);

test('a method of a module constant runs on native values', { timeout: 600000 }, t => {
	const source = `
		class Filter {
			private sum: f32 = 0; private last: f32 = 0; private steps = 0;
			constructor(readonly gain: f32, readonly rate: f32) {}
			step(error: f32, dt: f32): f32 {
				this.sum = f32(this.sum + f32(error * dt));
				const out = f32(f32(this.gain * error) + f32(this.rate * this.sum));
				this.last = error; this.steps++;
				if (out > 40) return 40;
				return out;
			}
			show() { console.log(f64(this.sum), f64(this.last), this.steps); }
		}
		const filter = new Filter(1.5, 0.25);
		function run(n: i32): f32 { let all: f32 = 0; for (let i = 0; i < n; i++) all = f32(all * 0.5 + filter.step(f32(i) * 0.5, 0.125)); return all; }
		console.log(f64(run(200))); filter.show(); console.log(f64(run(3))); filter.show();
	`;
	return compareTyped(t, source, model(source), ir => {
		const loops = functions(ir).filter(body => calls(body, 'record_view') && calls(body, 'checkpoint'));
		assert(loops.length);
		// The ordinary loop and its strip are alternative paths. Both must
		// guard the same view at the same PC, not acquire a view per field.
		for (const body of loops) {
			const sites = [...body.matchAll(/%view_new_(\d+)(\.s)? = call ptr @uvm_aot_record_view\(([^)\n]+)\)\n\s+store ptr %view_new_\1\2, ptr (%view_\d+)\b/g)];
			assert.equal(sites.length, calls(body, 'record_view'));
			const [, pc, , args, slot] = sites[0];
			const stripped = /^strip_start_\d+:$/m.test(body);
			assert.deepEqual(sites.map(([, , suffix]) => suffix ?? ''), stripped ? ['', '.s'] : ['']);
			for (const [, position, suffix = '', inputs, cache] of sites) {
				assert.deepEqual([position, inputs, cache], [pc, args, slot]);
				const at = pc + suffix;
				assert.ok(body.includes(`%view_old_${at} = load ptr, ptr ${slot}\n`));
				assert.ok(body.includes(`%view_missing_${at} = icmp eq ptr %view_old_${at}, null`));
				assert.ok(body.includes(`br i1 %view_missing_${at}, label %view_open_${at}, label %view_ready_${at}`));
			}
			assert.equal(calls(body, 'prepare_call'), 0);
		}
	}, undefined, result => compareCountdown(result, model(source)));
});

test('a class with a buffer and scalars keeps fixed slots', { timeout: 600000 }, t => {
	const source = `
		class Ring {
			private readonly data = new Int16Array(16); private head = 0; private size = 0;
			push(v: i32): void { this.data[this.head] = v; this.head = (this.head + 1) % 16; if (this.size < 16) this.size++; }
			total(): i32 { let s = 0; for (let i = 0; i < this.size; i++) s += this.data[i]; return s; }
		}
		class Log {
			private readonly names: string[] = []; private readonly seen = new Map<i32, i32>(); private last = 'none';
			add(id: i32, name: string): void { this.names.push(name); this.seen.set(id, this.names.length); this.last = name; }
			show(): void { console.log(this.names.join(','), this.seen.size, this.seen.get(3) ?? -1, this.last); }
		}
		const one = new Ring(), two = new Ring(), log = new Log(), other = new Log();
		function fill(ring: Ring, n: i32) { for (let i = 0; i < n; i++) ring.push(i * 3); }
		for (let i = 0; i < 40; i++) one.push(i * 1000);
		fill(two, 5); console.log(one.total(), two.total());
		for (let i = 0; i < 5; i++) { log.add(i, 'n' + String(i)); if (i % 2 === 0) other.add(i, 'm'); }
		log.show(); other.show(); fill(one, 3); console.log(one.total(), two.total());
	`;
	return compareTyped(t, source, model(source), ir => {
		assert.match(ir, /@uvm_aot_record_view\(/);
		assert(!functions(ir).some(body => calls(body, 'property_get_scalar') + calls(body, 'property_set')));
	}, undefined, result => compareCountdown(result, model(source)));
});

test('arguments run before the containers of a new instance', { timeout: 600000 }, t => {
	const source = `
		let turn = 0;
		function next(name: string): i32 { console.log(name, turn); if (turn === 3) throw new Error('stop'); return turn++; }
		class Pair { readonly data = new Uint8Array(4); left: i32; right: i32;
			constructor(left: i32, right: i32) { this.left = left; this.right = right; } }
		const pairs: Pair[] = [];
		try { for (let i = 0; i < 4; i++) pairs.push(new Pair(next('left'), next('right'))); } catch (error) { console.log(error.message); }
		for (const pair of pairs) { pair.data[pair.left] = 7; console.log(pair.left, pair.right, pair.data.join('')); }
	`;
	return compareTyped(t, source, model(source), () => {}, undefined, result => compareCountdown(result, model(source)));
});

test('a constructor computes fields from its parameters', { timeout: 600000 }, t => {
	const source = `
		class Window {
			private readonly data: Float32Array; private at: i32 = 0; private sum: f32 = 0; readonly last: i32;
			constructor(readonly size: i32, scale: f32) { this.data = new Float32Array(size * 2); this.last = size - 1; this.sum = scale * 2; }
			add(v: f32): f32 { this.sum = f32(this.sum + v); this.data[this.at] = v; this.at = this.at === this.last ? 0 : this.at + 1; return this.sum; }
			show(): void { console.log(this.at, f64(this.sum), this.data.join(','), this.size, this.last); }
		}
		class Flag {
			on = false; level: i32 = 7; name = 'none';
			constructor(level: i32, name: string) { this.on = level > 3; this.level = level > 3 ? level : -level; this.name = name; }
			flip(): i32 { this.on = !this.on; this.level++; return this.on ? this.level : 0; }
		}
		class Ratio { readonly half: i32; count: i32 = 0; constructor(a: i32, b: i32) { this.half = i32(a / b); } step(): i32 { this.count++; return this.half * this.count; } }
		let turn = 0;
		function next(name: string): i32 { console.log(name, turn); if (turn === 5) throw new Error('stop'); return turn++; }
		const wide = new Window(3, 0.5), narrow = new Window(2, 1);
		let all: f32 = 0;
		for (let i = 0; i < 9; i++) { all = f32(all + wide.add(f32(i))); narrow.add(1); }
		console.log(f64(all)); wide.show(); narrow.show();
		const first = new Flag(next('level') + 5, 'five'), second = new Flag(next('level'), 'two');
		let score = 0;
		for (let i = 0; i < 5; i++) score += first.flip() * 10 + second.flip();
		console.log(score, first.on, first.name, second.level, second.name);
		function ratio(a: i32): i32 { let sum = 0; const r = new Ratio(a * 6, next('ratio')); for (let i = 0; i < 4; i++) sum += r.step(); return sum; }
		try { console.log(ratio(4)); console.log(ratio(5)); console.log(ratio(6)); console.log(ratio(7)); } catch (error) { console.log(error.message); }
	`;
	return compareTyped(t, source, model(source), ir => {
		// The package has no constructor functions, so nothing writes by key.
		assert(!functions(ir).some(body => calls(body, 'property_get_scalar') || calls(body, 'property_set')));
	}, undefined, result => compareCountdown(result, model(source)));
});

test('a constructor keeps every effect that is not the store of a field', { timeout: 600000 }, t => {
	const source = `
		class Parameter { private kept: i32 = 0; constructor(v: i32) { this.value = v; } set value(v: i32) { this.kept = v * 2; } get value(): i32 { return this.kept; } }
		class Literal { a: i32 = 0; b: i32; constructor(v: i32) { this.b = v; this.mode = 3; } set mode(v: i32) { this.a = v * 10; } }
		class WriteOnly { a: i32; constructor(v: i32) { this.a = v; this.flag = true; } set flag(v: boolean) { console.log('flag', v); } }
		class Both { a: i32 = 0; b: i32; constructor(v: i32, w: i32) { this.b = v; this.mode = w; } set mode(v: i32) { this.a = v * 10; } get mode(): i32 { return this.a / 10; } }
		function say(v: i32): i32 { console.log('say', v); return v; }
		class Unread { a: i32; private unread: i32; constructor(v: i32) { this.a = v * 2; this.unread = say(v); } }
		function all(v: i32): void {
			const parameter = new Parameter(v), literal = new Literal(v), only = new WriteOnly(v), both = new Both(v, v + 1), unread = new Unread(v);
			console.log(parameter.value, literal.a, literal.b, only.a, both.a, both.b, both.mode, unread.a);
		}
		all(5); all(-2);
	`;
	return compareTyped(t, source, model(source), () => {}, undefined, result => compareCountdown(result, model(source)));
});

test('an argument keeps its value when a later one assigns its variable', { timeout: 600000 }, t => {
	const source = `
		class Sum { all: i32 = 0; count: i32 = 0; add(a: i32, b: i32): i32 { this.count++; this.all += a * 10 + b; return this.all; } }
		function run(n: i32): void {
			const sum = new Sum();
			let x: i32 = 1;
			for (let i: i32 = 0; i < n; i++) { sum.add(x, (x = x + 1)); sum.add(i, x++); sum.add(x, sum.add(x, 1) & 7); }
			console.log(sum.all, sum.count, x);
		}
		run(5); run(0);
	`;
	return compareTyped(t, source, model(source), ir => assert(functions(ir).some(body => calls(body, 'checkpoint') && !calls(body, 'prepare_call'))),
		undefined, result => compareCountdown(result, model(source)));
});

test('a new property replaces the body behind a view', { timeout: 600000 }, t => {
	const source = `
		interface Point { x: f64; y: f64; note?: f64; }
		class Cell { value: f64 = 1; weight: f64 = 2; grow(by: f64): f64 { this.value += by * this.weight; return this.value; } }
		function walk(point: Point, alias: Point, n: i32): f64 {
			let all: f64 = 0;
			for (let i = 0; i < n; i++) { all += point.x; if (i === 3) alias.note = 9; point.x += 2; all += point.x * point.y; }
			return all + (point.note ?? 0);
		}
		const point: Point = { x: 1, y: 3 }, still: Point = { x: 1, y: 3 };
		console.log(walk(point, point, 8), point.x, point.note ?? -1);
		console.log(walk(still, { x: 0, y: 0 }, 8), still.x, still.note ?? -1);
		const cells = [new Cell(), new Cell()];
		let all: f64 = 0;
		for (let i = 0; i < 20; i++) { const cell = cells[i % 2]; all += cell.grow(f64(i)); if (i === 7) cells[0] = new Cell(); }
		console.log(all, cells[0].value, cells[1].value);
	`;
	return compareTyped(t, source, model(source), () => {}, undefined, result => compareCountdown(result, model(source)));
});

function random(seed) {
	let state = seed >>> 0;
	return bound => {
		state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9 >>> 0;
		return ((state ^ state >>> 13) >>> 0) % bound;
	};
}

/** Two related classes whose methods use every kind of field, and loops which call them. */
function program(seed, methods) {
	const next = random(seed), pick = list => list[next(list.length)], texts = ['idle', 'run', 'a longer text for the heap', '', 'x\u00e9'];
	let ints = ['a', 'b', 'scale'], floats = ['f'], id = 0;
	const int = (depth = 0) => depth > 2 || next(3) === 0 ? pick([...ints.map(name => `this.${name}`), 'n', String(next(9))]) : pick([
		() => `(${int(depth + 1)} + ${int(depth + 1)}) % 1009`, () => `(${int(depth + 1)} * ${next(7)} - ${int(depth + 1)}) % 997`,
		() => `(${bool(depth + 1)} ? ${int(depth + 1)} : ${int(depth + 1)})`, () => 'this.name.length', () => 'this.items.length',
		() => `this.data[${slot()}]`, () => `(this.seen.get(${next(6)}) ?? ${next(5)})`])();
	const slot = () => `((${int(2)}) % 16 + 16) % 16`;
	const bool = depth => pick([() => `${int(depth)} < ${int(depth)}`, () => 'this.on', () => '!this.on', () => `is(this.name, '${pick(texts)}')`])();
	const float = () => pick([() => `f32(${int(1)}) / 4`, () => `f32(this.${pick(floats)} * 0.5)`, () => `f32(this.${pick(floats)} - f32(this.${pick(floats)} * 0.25))`])();
	const target = () => pick(ints.filter(name => name !== 'scale'));
	const assign = () => pick([
		() => `this.${target()} = ${int()};`, () => `this.${target()} = (this.${target()} + ${int()}) % 503;`, () => `this.${pick(floats)} = ${float()};`,
		() => `this.on = ${bool(0)};`, () => `this.name = '${pick(texts)}';`, () => `this.data[${slot()}] = (${int()}) % 3001;`,
		() => `if (this.items.length < 40) this.items.push(${int()});`, () => `this.seen.set(${next(6)}, ${int()});`,
	])();
	const block = (depth, lower) => Array.from({ length: 1 + next(3) }, () => statement(depth + 1, lower)).join('\n');
	const statement = (depth, lower) => {
		if (depth > 2 || next(3) === 0) return assign();
		const name = id++;
		return pick([
			() => `const c${name} = ${bool(0)}; if (c${name}) { ${block(depth, lower)} } else { ${block(depth, lower)} }`,
			() => `for (let i${name} = 0; i${name} < ${2 + next(4)}; i${name}++) { ${assign()} ${block(depth, lower)} }`,
			() => `try { ${block(depth, lower)} const c${name} = ${bool(0)}; if (c${name}) throw new Error('e${name}'); ${assign()} } catch (error) { this.name = error.message; ${assign()} } finally { ${assign()} }`,
			() => `const c${name} = ${bool(1)}; if (c${name}) return ${int()};`,
			() => lower ? `this.${target()} = this.m${next(lower)}(${int()}) % 709;` : assign(),
			() => lower ? `for (let k${name} = 0; k${name} < 3; k${name}++) this.${target()} = (this.${target()} + this.m${next(lower)}(k${name})) % 709;` : assign(),
		])();
	};
	const method = (name, lower) => `${name}(n: i32): i32 { ${Array.from({ length: 1 + next(3) }, () => statement(0, lower)).join('\n')} return ${int()}; }`;
	const base = Array.from({ length: methods }, (_, at) => method(`m${at}`, at)).join('\n');
	ints = [...ints, 'c'];
	floats = [...floats, 'g'];
	const child = [method('extra', methods), ...next(2) ? [`override ${method(`m${methods - 1}`, methods - 1)}`] : []].join('\n');
	const call = receiver => `(all + ${receiver}.m${next(methods)}(i)) % 1009`;
	// Without a derived class every method knows the exact form of its object.
	const alone = seed % 2 === 0;
	return `${alone ? 'function is(left: string, right: string): boolean { return left === right; }' : 'const is = (left: string, right: string): boolean => left === right;'}
	class Base {
		protected a = 1; protected f: f32 = 2; protected on = true; protected name = 'idle';
		protected readonly data = new Int16Array(16); protected b = 4; protected readonly items: i32[] = []; protected readonly seen = new Map<i32, i32>();
		${alone ? 'protected readonly limit: i32; constructor(readonly scale: i32) { this.limit = scale * 2 + 1; this.b = scale > 4 ? scale : -scale; }' : 'constructor(readonly scale: i32) {}'}
		${base}
		show(from: string): void { console.log(from, this.a, this.b, f64(this.f), this.on, this.name, this.data.join('.'), this.items.join('.'), this.seen.size${alone ? ', this.limit' : ''}); }
	}
	${alone ? '' : `class Child extends Base { protected c = 5; protected g: f32 = 0.5; ${child} }`}
	const one = new Base(3), two = new ${alone ? 'Base' : 'Child'}(5), three = new Base(7)${alone ? '' : ', many = [one, three, one]'};
	function drive(target: Base, n: i32): i32 { let all = 0; for (let i = 0; i < n; i++) all = ${call('target')}; return all; }
	function fixed(n: i32): i32 { let all = 0; for (let i = 0; i < n; i++) { all = ${call('one')}; all = ${call('two')}; all = (all + two.${alone ? 'm0' : 'extra'}(i)) % 1009; } return all; }
	for (let round = 0; round < 4; round++) {
		console.log(fixed(3 + round), drive(one, 4), drive(two, 3));
		${alone ? `console.log(one.m${methods - 1}(round), three.m${methods - 1}(round));` : `for (const item of many) console.log(item.m${methods - 1}(round));`}
		one.show('one'); two.show('two'); three.show('three');
	}`;
}

for (let seed = 1; seed <= 4; seed++) test(`random methods agree on every field, seed ${seed}`, { timeout: 600000 }, t => {
	const source = program(seed * 6271, 3), logs = model(source);
	return compareTyped(t, source, logs, () => {}, undefined, result => compareCountdown(result, logs));
});

// Three buffers fit in the storage quota, six do not. The expanded body must
// release its own before the next round, as a return would.
test('an expanded method releases its buffers before the next round', { timeout: 600000 }, t => compareTyped(t, `
	class Codec {
		total: i32 = 0;
		constructor(public size: i32) {}
		frame(seed: i32): i32 {
			const a = new Uint8Array(this.size); a[0] = u8.wrap(seed); this.total += a[0];
			const b = new Uint8Array(this.size); b[0] = u8.wrap(seed); this.total += b[0];
			const c = new Uint8Array(this.size); c[0] = u8.wrap(seed); this.total += c[0];
			return a.length + b.length + c.length;
		}
	}
	function run(n: i32): i32 {
		const codec = new Codec(1000000);
		let sum = 0;
		for (let i = 0; i < n; i++) sum += codec.frame(i);
		return sum + codec.total;
	}
	console.log(run(6));`, ['18000045'], () => {}));

// The next key is long text, which no longer fits beside the buffer of the last round.
test('an expanded method releases its buffer before the next step of a table loop', { timeout: 600000 }, t => compareTyped(t, `
	class Work {
		size: i32 = 0;
		run(n: i32): void { const a = new Uint8Array(n); a[0] = 1; this.size += a.length; }
	}
	let long = 'x';
	for (let i = 0; i < 16; i++) long += long;
	const pads = [new Uint8Array(1000000), new Uint8Array(1000000), new Uint8Array(1000000), new Uint8Array(540000)];
	function keys(names: Set<string>): i32 {
		const work = new Work();
		let n: i32 = 0;
		for (const name of names) { if (name.length < 5) work.run(360000); n += name.length; }
		return n + work.size;
	}
	function pairs(names: Map<string, string>): i32 {
		const work = new Work();
		let n: i32 = 0;
		for (const [name, text] of names) { if (name.length < 5) work.run(300000); n += name.length + text.length; }
		return n + work.size;
	}
	console.log(keys(new Set<string>(['s', long.slice(0, 60000), 'r'])), pads.length);
	console.log(pairs(new Map<string, string>([['s', 't'], [long.slice(0, 50000), long.slice(0, 50001)], ['r', 's']])));`,
	['780002 4', '700005'], () => {}));

// Each part needs its own dead references gone. The method of the first two
// replaced a buffer after loading it, which left the old one to the register.
test('an expanded method keeps nothing alive after its last use', { timeout: 600000 }, t => compareTyped(t, `
	class Frame {
		a = new Uint8Array(4); b = new Uint8Array(4); count: i32 = 0;
		fill(size: i32): void { this.a = new Uint8Array(size); this.b = new Uint8Array(size); this.count++; }
		drop(): i32 { const a = this.a, b = this.b; this.a = new Uint8Array(1); this.b = new Uint8Array(1); this.count++; return a.length + b.length; }
		first(): i32 { return this.a[0] + this.b[0] + this.a.length; }
		take(): Uint8Array { const a = this.a; this.a = new Uint8Array(1); return a; }
	}
	const frame = new Frame();
	function work(size: i32): i32 { const x = new Uint8Array(size), y = new Uint8Array(size), z = new Uint8Array(size); return x.length + y.length + z.length; }
	function after(n: i32): i32 {
		let sum = 0;
		for (let i = 0; i < n; i++) { frame.fill(1000000); sum += frame.drop(); }
		const x = new Uint8Array(1000000), y = new Uint8Array(1000000), z = new Uint8Array(1000000);
		return sum + x.length + y.length + z.length;
	}
	function during(n: i32): i32 {
		let sum = 0;
		for (let i = 0; i < n; i++) { frame.fill(1000000); sum += frame.drop(); sum += work(1000000); }
		return sum;
	}
	function read(n: i32): i32 {
		let sum = 0;
		for (let i = 0; i < n; i++) { frame.fill(900000); sum += frame.first(); frame.drop(); sum += work(1000000); }
		return sum;
	}
	function taken(n: i32): i32 {
		let sum = 0;
		for (let i = 0; i < n; i++) { frame.fill(900000); const a = frame.take(); sum += a.length; frame.fill(900000); sum += a[0]; frame.fill(1); sum += work(1000000); }
		return sum;
	}
	const slots: (Uint8Array | i32)[] = [0, 0];
	class Pool {
		used: i32 = 0;
		put(at: i32, size: i32): void { slots[at] = new Uint8Array(size); this.used++; }
		free(at: i32): i32 { const slot = slots[at]; slots[at] = 0; this.used--; return typeof slot === 'number' ? 0 : slot.length; }
	}
	function pooled(n: i32): i32 {
		const pool = new Pool();
		let sum = 0;
		for (let i = 0; i < n; i++) { pool.put(0, 1000000); pool.put(1, 1000000); sum += pool.free(0) + pool.free(1); sum += work(1000000); }
		return sum + pool.used;
	}
	class Texts {
		size: i32 = 0;
		build(seed: string): void {
			const a = seed + 'a', b = seed + 'b', c = seed + 'c', d = seed + 'd', e = seed + 'e', f = seed + 'f';
			this.size += a.length + b.length + c.length + d.length + e.length + f.length;
		}
	}
	function strings(n: i32): i32 {
		let long = 'x';
		for (let i = 0; i < 16; i++) long += long;
		const texts = new Texts(), seed = long.slice(0, 60000);
		const x = new Uint8Array(1000000), y = new Uint8Array(1000000), z = new Uint8Array(1000000), w = new Uint8Array(300000);
		for (let i = 0; i < n; i++) { texts.build(seed); texts.build(seed); texts.build(seed); texts.build(seed); }
		return texts.size + x.length + y.length + z.length + w.length;
	}
	console.log(after(1)); console.log(during(3)); console.log(read(2)); console.log(taken(2)); console.log(pooled(2)); console.log(strings(2));`,
['5000000', '15000000', '7800000', '7800000', '10000000', '6180048'], () => {}));

test('an expanded method leaves the traversals and lookups around it as they are', { timeout: 600000 }, t => compareTyped(t, `
	class Meter { total: i32 = 0; add(n: i32): void { this.total = (this.total + n) & 0xffff; } }
	const meter = new Meter(), map = new Map<i32, i32>(), set = new Set<i32>(), names = new Map<string, i32>(), texts: string[] = [];
	for (let i: i32 = 0; i < 20; i++) { map.set(i, i * 3); set.add(i); names.set('n' + i, i); texts.push('abc ' + i); }
	function pairs(): i32 { let t: i32 = 0; for (let i: i32 = 0; i < 5; i++) { meter.add(i); for (const [k, v] of map) t = (t + v + k) & 0xfffff; } return t; }
	function members(): i32 { let t: i32 = 0; for (let i: i32 = 0; i < 5; i++) { meter.add(i); for (const v of set) { if (v > 15) break; t += v; } } return t; }
	function words(): string { let s = ''; for (let i: i32 = 0; i < 2; i++) { meter.add(i); for (const [k, v] of names) if (v % 7 === i) s += k + '-'; } return s; }
	function lookups(): i32 { let t: i32 = 0; for (let i: i32 = 0; i < 5; i++) { meter.add(i); for (let k: i32 = 0; k < 25; k++) t += map.get(k) ?? 1; } return t; }
	function parsed(): i32 { let t: i32 = 0; for (let i: i32 = 0; i < 5; i++) { meter.add(i); for (let k: i32 = 0; k < 20; k++) t += i32(parseInt(texts[k].slice(4))); } return t; }
	function own(): i32 { let t: i32 = 0; for (let i: i32 = 0; i < 5; i++) meter.add(i); const own = new Set<i32>(set); for (const v of own) t += v; return t; }
	function keys(): i32 { let t: i32 = 0; for (let i: i32 = 0; i < 5; i++) { meter.add(i); for (const [k, v] of map) t = (t + k) & 0xfffff; } return t; }
	console.log(pairs(), members(), words(), lookups(), parsed(), own(), keys(), meter.total);`,
['3800 600 n0-n7-n14-n1-n8-n15- 2875 950 190 950 61'], ir => {
	const bodies = functions(ir);
	assert.equal(bodies.filter(body => calls(body, 'table_rows')).length, 4);
	for (const body of bodies.filter(body => calls(body, 'table_rows') || calls(body, 'math_parse_int')))
		assert.ok(calls(body, 'release') <= 3, 'one release for each new iterator or text');
}));

test('a loop over expanded methods releases nothing if it does not allocate', { timeout: 600000 }, t => compareTyped(t, `
	class Track {
		at: i32 = 0; readonly points = new Int32Array(16); readonly seen = new Uint8Array(16);
		put(value: i32): void { this.points[this.at] = value; this.seen[this.at] = 1; this.at = (this.at + 1) % 16; }
		sum(): i32 { return this.points[this.at] + this.seen[this.at]; }
	}
	const one = new Track(), two = new Track();
	function run(n: i32): i32 {
		let all = 0;
		for (let i = 0; i < n; i++) { one.put(i); two.put(all); all = (all + one.sum() * 3 + two.sum()) % 1009; }
		return all;
	}
	console.log(run(40));`, ['531'], ir => {
	const loops = functions(ir).filter(body => calls(body, 'checkpoint'));
	assert.equal(loops.length, 1);
	assert.equal(calls(loops[0], 'release'), 0);
}));
