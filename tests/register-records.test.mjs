// SilicTS new records and short lists in registers. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP, REP } from '../compiler/opcodes.mjs';
import { registerRecords } from '../compiler/register-records.mjs';
import { compareAll } from './compare-programs.mjs';
import { compareTyped } from './typed-executors.mjs';
import { nativeFunctions } from './native-ir.mjs';
import { instructionOffset } from './package-sections.mjs';

const LISTS = new Set([5, 212, 219]);

/** How many records and lists the code of a function creates. */
function creations(source, name = 'run', options = {}) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'records.ts', ...options });
	const first = instructionOffset(binary, sourceMap.functions.find(fn => fn.name === name).id);
	return Array.from({ length: binary.readUInt32LE(first - 4) }, (_, pc) => first + 8 * pc)
		.filter(at => binary[at] === OP.STRUCT_NEW || binary[at] === OP.VALUE_OP && LISTS.has(binary.readUInt16LE(at + 2))).length;
}

const POINT = `interface Point { x: i32; y: i32; }
function point(n: i32): Point { return { x: n, y: n + 1 }; }
`;
const VECTOR = `class Vector { constructor(public x: i32, public y: i32) {} plus(o: Vector): Vector { return new Vector(this.x + o.x, this.y + o.y); } length(): i32 { return this.x + this.y; } }
`;
const FIND = `interface Point { x: i32; y: i32; }
function find(n: i32): Point | null { if (n % 3 === 0) return null; return { x: n, y: -n }; }
`;
const loop = body => `let sum: i32 = 0;
function run(count: i32): void { for (let i = 0; i < count; i++) { ${body} } }
run(10); console.log(sum);`;

// Each program sums into a module variable. The loop needs no object.
const PLAIN = [
	['a field of a result', POINT + loop('sum += point(i).y;'), '55'],
	['a pattern', POINT + loop('const { x, y } = point(i); sum += x * y;'), '330'],
	['a constant', POINT + loop('const p = point(i); sum += p.x + p.y;'), '100'],
	['a tuple', `function two(n: i32): [i32, i32] { return [n, n * 2]; }\n` + loop('const [a, b] = two(i); sum += b - a;'), '45'],
	['two ways of a function', POINT + `function pick(n: i32): Point { if (n > 4) return { y: 1, x: n }; return point(n); }\n` + loop('const p = pick(i); sum += p.x * p.y;'), '75'],
	['a chain of methods', VECTOR + loop('const v = new Vector(i, 1); sum += v.plus(new Vector(1, i)).length();'), '110'],
	['a result that takes the place of its argument', POINT + `function step(p: Point, n: i32): Point { return { x: p.y, y: p.x + n }; }
let sum: i32 = 0;
function run(count: i32): void { let p = point(0); for (let i = 0; i < count; i++) p = step(p, i); sum = p.x * 100 + p.y; }
run(10); console.log(sum);`, '2026'],
	['a text beside a number', `function named(n: i32): { name: string; n: i32 } { return { name: 'n' + n, n }; }\n` + loop('const { name, n } = named(i); sum += name.length + n;'), '65'],
	['a record inside of a record', POINT + `function box(n: i32): { at: Point; size: i32 } { return { at: point(n), size: 2 }; }\n` + loop('const b = box(i); sum += b.at.x * b.size + b.at.y;'), '145'],
	['options', `interface Options { from?: i32; to: i32; }
function total(o: Options): i32 { return o.to - (o.from ?? 1); }\n` + loop('sum += total({ to: i + 10 }) + total({ from: i, to: i + 3 });'), '165'],
	['a short list', loop('const list = [i, i + 1, i + 2]; sum += list[0]! + list[2]! + list.length;'), '140'],
	['a value or null', FIND + loop('const p = find(i); if (p !== null) sum += p.x; if (p) sum += p.y * 2;'), '-27'],
	['a value or a default', FIND + loop('sum += find(i)?.x ?? 100;'), '427'],
	['a variable that starts with null', FIND + loop('let p: Point | null = null; if (i > 4) p = find(i); if (p === null) { sum += 1; continue; } sum += p.x - p.y;'), '47'],
];

test('new records whose fields are read need no memory', t => {
	for (const [title, source] of PLAIN) {
		assert.equal(creations(source), 0, title);
		assert.ok(creations(source, 'run', { fieldRegisters: false }) > 0, title);
	}
	return compareAll(t, PLAIN);
});

test('the loops call nothing but the checkpoint', async t => {
	for (const title of ['a pattern', 'a chain of methods', 'a tuple', 'a result that takes the place of its argument']) await t.test(title, t => {
		const [, source, line] = PLAIN.find(([name]) => name === title);
		const { sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts' }), { id } = sourceMap.functions.find(({ name }) => name === 'run');
		return compareTyped(t, source, [line], ir => {
			const calls = nativeFunctions(ir).get(id).match(/ call [^\n]*?@uvm_aot_\w+(?=\()/g).map(call => call.slice(call.indexOf('@')));
			assert.deepEqual([...new Set(calls)], ['@uvm_aot_checkpoint']);
		});
	});
});

test('names of one object see each store', t => compareAll(t, [
	['a second name', POINT + loop('const p = point(i), q = p; q.x = 7; p.y += 1; sum += p.x * q.y;'), '455'],
	['a name that keeps the old object', POINT + loop('let p = point(i); const old = p; p = point(i + 5); p.x = 1; sum += old.x * p.y + p.x;'), '565'],
	['two names change places', POINT + `let sum: i32 = 0;
function run(count: i32): void { let p = point(1), q = point(5); for (let i = 0; i < count; i++) { const h = p; p = q; q = h; p.x += i; sum += p.x - q.y; } }
run(9); console.log(sum);`, '65'],
	['one of two objects', POINT + loop('const p = point(i), q = point(9), one = i % 2 === 0 ? p : q; one.x = 50; sum += p.x + q.x;'), '570'],
	['a store after a branch', POINT + loop('let p = point(i); const q = p; if (i % 2 === 0) p = point(20); p.x += 3; sum += p.x + q.x;'), '215'],
	['the object of the round before', POINT + `let sum: i32 = 0;
function run(count: i32): void { let last = point(0); for (let i = 1; i < count; i++) { const now = point(i * i); sum += now.x - last.x + last.y; last = now; } }
run(6); console.log(sum);`, '60'],
	['a method that changes its receiver', `class Counter { n: i32 = 0; add(k: i32): Counter { this.n += k; return this; } }\n` + loop('const c = new Counter(); c.add(i).add(2); sum += c.n;'), '65'],
	['a list that grows', loop('const list: i32[] = [i]; const same = list; list.push(4); same.push(i * 2); sum += list[2]! + list.length;'), '120'],
	['an element', loop('const list = [i, 1]; list[0] = list[1]! + 5; sum += list[0]! + list[1]!;'), '70'],
	['values that read the old fields', POINT + `let sum: i32 = 0;
function run(count: i32): void { let p = point(1); for (let i = 0; i < count; i++) p = { x: p.y, y: p.x }; sum = p.x * 10 + p.y; }
run(7); console.log(sum);`, '21'],
]));

test('a use of the object itself keeps it', t => {
	const kept = [
		['a comparison', POINT + loop('const p = point(i), q = i % 2 === 0 ? p : point(i); if (p === q) sum += p.x;'), '20'],
		['a closure', POINT + loop('const p = point(i); const read = (): i32 => p.x; p.x += 2; sum += read() + p.y;'), '120'],
		['another object', POINT + `const list: Point[] = [];\n` + loop('const p = point(i); list.push(p); p.x = 1; sum += list[i]!.x + p.y;'), '65'],
		['an unknown key', POINT + `const keys: ('x' | 'y')[] = ['x', 'y'];\n` + loop('const p = point(i); sum += p[keys[i % 2]!];'), '50'],
		['an unknown position', loop('const list = [i, 5, 6]; sum += list[i % 3]!;'), '51'],
		['a text of the object', POINT + loop('sum += JSON.stringify(point(i))!.length;'), '131'],
	];
	for (const [title, source] of kept) assert.ok(creations(source) > 0, title);
	return compareAll(t, kept);
});

test('an absent object is tested without memory', t => compareAll(t, [
	['tests that depend on each other', FIND + loop('const p = find(i), q = find(i + 1); if (p && q) sum += p.x * q.x; else if (p || q) sum += 1; else sum += 1000;'), '85'],
	['a negated test', FIND + loop('const p = find(i); if (!(p === null)) sum += p.x; if (!p) sum += 10;'), '67'],
	['undefined', `interface Point { x: i32; }
function find(n: i32): Point | undefined { return n % 2 === 0 ? undefined : { x: n }; }
` + loop('const p = find(i); sum += p === undefined ? 1 : p.x; sum += p?.x ?? 2;'), '65'],
	['a test in a loop', FIND + `let sum: i32 = 0;
function next(p: Point): Point | null { return p.x > 6 ? null : { x: p.x + 2, y: p.x }; }
function run(count: i32): void { for (let i = 0; i < count; i++) { let p = find(i); while (p !== null) { sum += p.x - p.y; p = next(p); } } }
run(6); console.log(sum);`, '42'],
	['texts', `interface Name { s: string; }
function find(n: i32): Name | null { return n % 2 === 0 ? null : { s: 'a' + n }; }
let text = '';
function run(count: i32): void { let last: Name | null = null; for (let i = 0; i < count; i++) { const name = find(i); text += name?.s ?? last?.s ?? '-'; last = name; } }
run(5); console.log(text);`, '-a1a1a3a3'],
	['a boolean of the test', FIND + loop('const p = find(i), known = p !== null; if (known) sum += 1; if (p !== null && known) sum += p.x;'), '33'],
]));

// The source always compares copies of its variables. A later pass could compare the variables themselves.
test('a comparison with a variable that is null for now tests the other side', () => {
	const constants = [undefined, null, { recordLayout: [['x', 6]] }, { primitive: 6, bits: '7' }], layout = 2 << 16 | 3;
	const constant = value => {
		const text = JSON.stringify(value), at = constants.findIndex(other => other === value || !!value && JSON.stringify(other) === text);
		return at < 0 ? constants.push(value) - 1 : at;
	};
	for (const sides of [[5, 2], [2, 5]]) {
		const instructions = [
			[OP.CONST, 2, 1, 0], [OP.CONST, 3, 0, 0], [OP.CONST, 4, 3, 0], [OP.STRUCT_NEW, 5, 2, layout],
			[OP.EQ, 6, ...sides], [OP.JUMP_FALSE, 1, 0, 7],
			[OP.STRUCT_NEW, 2, 2, layout], [OP.TAG_TEST, 7, 2, 1 << REP.NULL], [OP.JUMP_FALSE, 7, 0, 10],
			[OP.RETURN, 7, 0, 0], [OP.RETURN, 6, 0, 0]];
		const fn = { id: 0, name: 'run', instructions, registers: 8, positions: instructions.map(() => 0) };
		assert.ok(registerRecords({ constants, constant, functions: [fn], callables: [{ fn: 0, arity: 2 }], handlers: [], states: [] }));
		const written = fn.instructions.find(([, register]) => register === 6);
		assert.deepEqual([written[0], constants[written[2]]], [OP.CONST, false], sides.join());
		assert.ok(!fn.instructions.some(([op]) => op === OP.STRUCT_NEW || op === OP.EQ));
	}
});

test('an assertion about an absent object still stops the program', async t => {
	for (const [title, body, lines] of [['some', 'const p = find(i + 1)!; console.log(p.x);', ['1', '2']], ['none', 'let p: Point | null = null; if (i > 5) p = find(i); console.log(i); console.log(p!.x);', ['0']]]) await t.test(title, t => {
		const source = FIND + loop(body);
		assert.equal(creations(source), 0);
		return compareTyped(t, source, lines, () => {}, 'panic: unwrap of null or undefined');
	});
});

test('an instance of a class that does not exist yet still stops the program', t => compareTyped(t, `let sum: i32 = 0;
function make(n: i32): Late { return new Late(n); }
function run(count: i32): void { for (let i = 0; i < count; i++) { console.log(i); sum += make(i).n; } }
run(0); console.log(sum); run(2);
class Late { constructor(public n: i32) {} }`, ['0', '0'], () => {}, 'Cannot access lexical variable before initialization'));

const RISKY = POINT + `function risky(n: i32): Point { if (n % 3 === 2) throw new Error('e' + n); return { x: n, y: 5 }; }
let text = '';
`;
test('an error leaves the old object in its variable', t => compareAll(t, [
	['a catch block', RISKY + `function run(count: i32): void { let p = point(100); for (let i = 0; i < count; i++) { try { p = risky(i); } catch (e) { text += e.message + p.x + ' '; } } text += p.x; }
run(7); console.log(text);`, 'e21 e54 6'],
	['a finally block', RISKY + `function run(count: i32): void { for (let i = 0; i < count; i++) { let p = point(i); try { if (i === 1) continue; p = risky(i); } catch (e) { p.y = 0; } finally { text += p.x + ':' + p.y + ' '; } } }
run(4); console.log(text);`, '0:5 1:2 2:0 3:5'],
	['a loop that ends early', POINT + `let sum: i32 = 0;
function run(count: i32): void { let best = point(-1); for (let i = 0; i < count; i++) { const p = point(i * 3); if (p.x > 10) { best = p; break; } if (p.y === 4) continue; sum += p.y; } sum += best.x * 100; }
run(9); console.log(sum);`, '1218'],
].map(([title, program, line]) => [title, program, title === 'a finally block' ? line + ' ' : line])));

test('an await keeps its turn', t => compareTyped(t, POINT + `async function load(n: i32): Promise<Point> { return { x: n, y: n * 2 }; }
let text = '';
async function run(name: string): Promise<void> { let last = point(0); for (let i = 0; i < 3; i++) { const { x, y } = await load(i); text += name + x + y; last = await load(x + last.x); } text += name + last.y; }
await Promise.all([run('a'), run('b')]); console.log(text);`, ['a00b00a12b12a24b24a6b6'], () => {}));

test('a function without room for the fields keeps its records on the heap', t => {
	const keys = Array.from({ length: 16 }, (_, i) => 'f' + i), row = n => `{ ${keys.map((key, i) => `${key}: i + ${n + i}`).join(', ')} }`;
	const crowded = count => {
		const names = Array.from({ length: count }, (_, i) => 'r' + i);
		return `interface Row { ${keys.map(key => `${key}: i32`).join('; ')} }
let sum: i32 = 0;
function run(count: i32): void { for (let i = 0; i < count; i++) { ${names.map((name, i) => `let ${name}: Row = ${row(i)}; if (i === 1) ${name} = ${row(2 * i)};`).join('\n')}
${names.map(name => `sum += ${keys.map(key => `${name}.${key}`).join(' + ')};`).join('\n')} } }
run(3); console.log(sum);`;
	};
	const total = count => Array.from({ length: count }, (_, n) => 3 * (16 * n + 120) + 16 * n + 48).reduce((a, b) => a + b);
	assert.equal(creations(crowded(12)), 0);
	assert.equal(creations(crowded(16)), 32);
	return compareAll(t, [12, 16].map(count => [`${count} records`, crowded(count), String(total(count))]));
});
