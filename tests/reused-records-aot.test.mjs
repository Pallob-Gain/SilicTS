// SilicTS tests of records that take the memory of the record they replace. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';

// The field operand of each record that goes straight to its place. Generated code or the helper writes the fields.
const places = ir => [...ir.matchAll(/call (?:ptr @uvm_aot_place_(?:scalar|fields)|i32 @uvm_aot_place_record)\(ptr %ctx,.*, i32 (-?\d+)\)/g)];
const variables = ir => places(ir).filter(([, field]) => field === '-1').length;
const fields = ir => places(ir).length - variables(ir);

const instances = ir => [...ir.matchAll(/call (?:ptr @uvm_aot_place_fields|i32 @uvm_aot_place_record)\(ptr %ctx/g)].length;
// Places whose old record first leaves the dead registers that read it.
const freed = ir => ir.split(/^pc_\d+:$/m)
	.filter(block => /@uvm_aot_release\(ptr[^]*@uvm_aot_place_(?:scalar|fields|record)\(ptr/.test(block)).length;

const POINT = `interface Point { x: i32; y: f64; }
function point(n: i32): Point { return { x: n, y: n * 0.5 }; }
let last = point(0);
`;

// A subclass keeps the prototypes, so an instance is no plain record.
const VECTOR = `class Vector {
	constructor(readonly x: i32, readonly y: f64) {}
	plus(n: i32): Vector { return new Vector(this.x + n, this.y + 0.5); }
	name(): string { return 'vector'; }
}
class Named extends Vector { override name(): string { return 'named'; } }
`;

test('a variable reuses the memory of its last record', { timeout: 300000 }, t => compareTyped(t, POINT + `
function run(count: i32): void { for (let i = 0; i < count; i++) last = point(i); }
run(50);
console.log(last.x, last.y);
`, ['49 24.5'], ir => assert.ok(variables(ir) > 0)));

test('a loop around a replaced record can make a real call', { timeout: 300000 }, t => compareTyped(t, `
interface Point { x: i32; y: i32; }
const fill = (n: i32): (Point | null)[] => {
	const list: (Point | null)[] = [];
	for (let i = 0; i < n; i++) list.push(i % 3 ? { x: i, y: i * 10 } : null);
	return list;
};
function count(list: (Point | null)[]): i32 {
	let sum = 0;
	for (const p of list) { if (p) sum += p.x; else sum -= 1; }
	return sum;
}
function deep(n: i32): i32 { return n < 1 ? 1 : deep(n - 1) + 1; }
function framed(n: i32): i32 {
	if (n < 0) throw new Error('negative');
	return n < 1 ? 1 : framed(n - 1) + 1;
}
for (let i = 0; i < 3; i++) console.log(count(fill(11)), deep(i), framed(i), count(fill(7)));
`, ['33 1 1 9', '33 2 2 9', '33 3 3 9'], ir => {
	assert.match(ir, /call i32 @uvm_aot_fn_\d+_body\(/);
	assert.match(ir, /call \{ i32, i32 \} @uvm_aot_fn_\d+_bare\(/);
}));

test('a loop with a throw can still reuse its last record', { timeout: 300000 }, t => compareTyped(t, VECTOR + `
let last = new Vector(0, 0);
function run(count: i32, limit: i32): i32 {
	for (let i = 0; i < count; i++) {
		if (i > limit) throw new Error('limit ' + last.x);
		last = last.plus(i);
	}
	return last.x;
}
console.log(run(10, 50));
try { run(10, 5); } catch (error) { console.log(error.message, last.y); }
`, ['45', 'limit 60 8'], ir => assert.ok(variables(ir) > 0)));

test('every other name keeps the old record', { timeout: 300000 }, t => compareTyped(t, POINT + `
const all: Point[] = [];
const names = new Map<string, Point>();
let read = (): i32 => 0;
function run(count: i32): void {
	for (let i = 1; i <= count; i++) {
		const old = last;
		if (i % 3 === 0) all.push(last);
		if (i % 4 === 0) names.set('n' + i, last);
		if (i === 5) { const mine = last; read = () => mine.x; }
		last = point(i);
		if (old.x !== i - 1) console.log('wrong', i, old.x);
	}
}
run(12);
console.log(all.map(p => p.x).join(), [...names].map(([key, p]) => key + ':' + p.x).join(), read(), last.x);
`, ['2,5,8,11 n4:3,n8:7,n12:11 4 12'], ir => assert.ok(variables(ir) > 0)));

test('an argument keeps its record while the callee replaces the variable', { timeout: 300000 }, t => compareTyped(t, POINT + `
function deep(p: Point, n: i32): i32 {
	if (n === 0) { last = point(100); return p.x; }
	last = point(n);
	const below = deep(p, n - 1);
	return below * 10 + p.x;
}
function swap(p: Point): i32 { last = point(p.x + 1); last = point(last.x + 1); return p.x; }
last = point(7);
console.log(deep(last, 3), last.x);
last = point(5);
console.log(swap(last), last.x);
`, ['7777 100', '5 7'], ir => assert.ok(variables(ir) > 1)));

test('a field reuses the memory of its last record', { timeout: 300000 }, t => compareTyped(t, POINT + `
class Ball {
	at: Point; speed: Point; name = 'ball';
	constructor(at: Point, speed: Point) { this.at = at; this.speed = speed; }
	step(): void { this.at = { x: this.at.x + this.speed.x, y: this.at.y + this.speed.y }; }
	turn(): Point { const old = this.speed; this.speed = { x: 0 - old.x, y: old.y * 2 }; return old; }
}
const ball = new Ball(point(1), point(2)), other = new Ball(point(1), point(2));
function run(count: i32): void { for (let i = 0; i < count; i++) { ball.step(); if (i % 10 === 9) ball.turn(); } }
run(35);
const saved = ball.turn(), before = ball.at;
other.at = ball.at;
ball.step();
console.log(ball.at.x, ball.at.y, ball.speed.x, ball.speed.y, saved.x, saved.y, before.x, other.at === before, ball.at === before);
other.step();
console.log(other.at.x, before.x, other.name);
`, ['13 126.5 2 16 -2 8 11 true false', '13 11 ball'], ir => { assert.ok(fields(ir) > 0); assert.ok(freed(ir) > 0); }));

test('an instance gives its memory to the next one of its class', { timeout: 300000 }, t => compareTyped(t, VECTOR + `
class Ball {
	at = new Vector(0, 0); name = 'ball';
	step(n: i32): void { this.at = this.at.plus(n); }
	swap(at: Vector): Vector { const old = this.at; this.at = at; return old; }
}
const ball = new Ball(), kept: Vector[] = [];
let last = new Vector(0, 0);
function run(count: i32): void {
	for (let i = 1; i <= count; i++) {
		ball.step(i);
		last = last.plus(1);
		if (i % 40 === 0) kept.push(ball.at, last);
	}
}
run(200);
console.log(ball.at.x, ball.at.y, last.x, last.y, kept.map(v => v.x).join());
const old = ball.swap(new Named(5, 0));
ball.step(1);
console.log(old.x, ball.at.x, ball.at.name(), old.name());
last = new Named(7, 1);
console.log(last.name(), last.x);
last = last.plus(1);
console.log(last.name(), last.x, last instanceof Named, last instanceof Vector);
`, ['20100 100 200 100 820,40,3240,80,7260,120,12880,160,20100,200', '20100 6 vector vector', 'named 7', 'vector 8 false true'],
	ir => { assert.ok(instances(ir) > 1); assert.ok(freed(ir) > 0); }));

test('conditions, handlers, awaits and iterators keep the right record', { timeout: 300000 }, t => compareTyped(t, POINT + `
let held: Point | null = null;
function maybe(i: i32): void { if (i % 2 === 0) held = point(i); else if (i % 5 === 0) held = null; }
function shown(): i32 { return held === null ? -1 : held.x; }
for (let i = 0; i < 16; i++) maybe(i);
const none = shown();
for (let i = 16; i < 20; i++) maybe(i);
console.log(none, shown());
function risky(i: i32): void {
	const old = last;
	try { last = point(i); if (i % 3 === 1) throw new Error('stop ' + i); last = point(i * 10); }
	catch (error) { console.log(error.message, last.x, old.x); }
	finally { last = { x: last.x + 1, y: old.y }; }
}
for (let i = 1; i < 6; i++) risky(i);
console.log(last.x, last.y);
async function wait(i: i32): Promise<i32> {
	const old = last;
	last = point(i);
	const mine = last;
	await Promise.resolve();
	last = point(i + 1);
	await Promise.resolve();
	return mine.x * 1000 + old.x * 10 + last.x;
}
function* walk(count: i32): Generator<Point> { for (let i = 0; i < count; i++) { last = point(i); yield last; } }
const seen: Point[] = [];
for (const p of walk(4)) seen.push(p);
console.log(seen.map(p => p.x).join());
Promise.all([wait(20), wait(40)]).then(all => console.log(all.join()));
`, ['-1 18', 'stop 1 1 0', 'stop 4 4 31', '51 0', '0,1,2,3', '20071,40241'], ir => assert.ok(variables(ir) > 0)));

for (const [name, last, declare, store, read] of [
	['variable', 1020, 'let place = point(0);', 'place = point(i);', 'place.x'],
	['field', 1019, "class Box { at: Point; name = 'box'; constructor(at: Point) { this.at = at; } }\nconst box = new Box(point(0));", 'box.at = point(i);', 'box.at.x'],
	['class', 1018, VECTOR + "class Box { at = new Vector(0, 0); name = 'box'; }\nconst box = new Box();", 'box.at = box.at.plus(1);', 'box.at.x'],
]) test('the container limit stops the same store: ' + name, { timeout: 600000 }, async t => {
	// The old and the new record exist together for a moment, also if one takes the memory of the other.
	const lines = [];
	for (let i = 1001; i < last; i++) lines.push(`${i} ${i + 1}`, `stored ${i} ${i + 1 - (name === 'class' ? 0 : 1)}`);
	await compareTyped(t, `interface Point { x: i32; y: f64; }
function point(n: i32): Point { return { x: n, y: n * 0.5 }; }
${declare}
const all: Point[] = [];
function fill(count: i32): void {
	for (let i = all.length; i < count; i++) {
		all.push(point(i));
		if (i > 1000) console.log(i, all.length);
		${store}
		if (i > 1000) console.log('stored', i, ${read});
	}
}
fill(900);
fill(2000);
`, [...lines, `${last} ${last + 1}`], ir => assert.ok(places(ir).length > 0), 'ordinary object/array/collection/iterator limit exceeded (1024)');
});

test('a call without a handler in the loop needs no error edge', { timeout: 300000 }, t => compareTyped(t, POINT + `
const steps: ((n: i32) => i32)[] = [n => n + 1, n => n * 2];
function walk(): i32 {
	for (const step of steps) last = { x: step(last.x), y: last.y + 0.5 };
	return last.x;
}
class Ball {
	at: Point = point(0);
	walk(): i32 {
		for (const step of steps) { const old = this.at; this.at = { x: step(old.x), y: old.y }; }
		return this.at.x;
	}
}
const ball = new Ball();
console.log(walk(), walk(), last.y, ball.walk(), ball.walk());
`, ['2 6 2 2 6'], ir => assert.ok(variables(ir) > 0)));
