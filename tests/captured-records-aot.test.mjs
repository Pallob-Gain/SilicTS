// SilicTS tests of the records that captured variables own. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compareAll } from './compare-programs.mjs';
import { compareTyped } from './typed-executors.mjs';

/** The native code of the only function with `text`. */
const functionWith = (ir, text) => {
	const found = ir.split(/^(?=define )/m).filter(body => body.startsWith('define ') && body.includes(text));
	assert.equal(found.length, 1, text);
	return found[0];
};
const count = (text, name) => text.split(`@uvm_aot_${name}(`).length - 1;

const POINT = `interface Point { x: i32; y: i32 }
const point = (n: i32): Point => ({ x: n, y: n * 2 });
let place: Point = { x: 1, y: 2 };
`;

test('a loop writes the next record over the last one without a call', { timeout: 900000 }, t => compareTyped(t, POINT + `
function run(count: i32): i32 { for (let i = 0; i < count; i++) place = point((i + place.x) & 63); return place.x + place.y; }
console.log(run(3), run(1000), place.x, place.y);`, ['12 144 48 96'], ir => {
	const body = functionWith(ir, '@uvm_aot_place_fields(');
	assert.deepEqual(['cell_view', 'place_fields', 'place_record'].map(name => count(body, name)), [1, 1, 0]);
	// Each helper of the loop stands behind the test of the address that it keeps.
	const site = /%leaf_held_(\d+) = load ptr, ptr %leaf_\1\n {2}%leaf_known_\1 = icmp ne ptr %leaf_held_\1, null\n {2}br i1 %leaf_known_\1, label %renew_\1, label %ask_\1\n/;
	assert.match(body, site);
	const [, leaf] = site.exec(body);
	assert.match(body, new RegExp(`%cell_kept_\\d+ = load ptr, ptr %leaf_${leaf}\\n`));
	// A checkpoint does not end the address. The general forms do.
	const forgets = body.split(`store ptr null, ptr %leaf_${leaf}\n`).length - 1;
	assert.ok(forgets >= 3);
	assert.doesNotMatch(body, new RegExp(`after_checkpoint_\\w+:\\n(?:(?!\\w+:\\n).*\\n)*?.*store ptr null, ptr %leaf_${leaf}\\n`));
}));

test('an access to a captured record needs no owner of its own', { timeout: 900000 }, t => compareTyped(t, `
let total = { count: 0, sum: 0.5 };
function add(value: f64): void { total.count++; total.sum += value; if (value > 9) add(value - 9); }
for (let i = 0; i < 40; i++) add(i * 0.25);
console.log(total.count, total.sum); total = { count: 1, sum: 2.5 }; add(10); console.log(total.count, total.sum);`, ['43 197', '3 13.5'], ir => {
	const body = functionWith(ir, '@uvm_aot_cell_view(');
	// The general form of each read stays behind the failed view.
	assert.deepEqual(['cell_view', 'cell_get', 'record_view'].map(name => count(body, name)), [2, 2, 0]);
	assert.match(body, /br i1 %cell_lent_(\d+), label %pc_\d+, label %cell_own_\1, !prof !3\ncell_own_\1:\n/);
}));

// Each of these ends the address or gives the record another owner.
const rules = [
	['kept in a loop', `
interface P { x: i32; y: i32 }
const pointAt = (n: i32): P => ({ x: n, y: n * 2 });
let place: P = { x: 1, y: 2 };
function run(times: i32): i32 { let sum = 0; for (let i = 0; i < times; i++) { place = pointAt((i + place.x) & 63); sum += place.y; } return sum; }
console.log(run(0), run(1), run(5), run(3000), place.x, place.y);`, '0 2 50 188904 15 30'],
	['another owner', `
interface P { x: i32; y: i32 }
let place: P = { x: 1, y: 2 };
const list: P[] = [];
function run(times: i32): i32 {
	let sum = 0;
	for (let i = 0; i < times; i++) {
		const old = place;
		place = { x: old.x + 1, y: i };
		if (i % 3 === 0) list.push(place);
		place = { x: place.x + 1, y: place.y + old.x };
		sum += old.y + place.y;
	}
	return sum;
}
console.log(run(10), place.x, place.y, list.map(p => p.x + ':' + p.y).join());
const held = place; for (let i = 0; i < 6; i++) place = { x: place.x + i, y: held.y };
console.log(held.x, held.y, place.x, place.y);`, '264 21 28 2:0,8:3,14:6,20:9', '21 28 36 28'],
	['owner before the loop', `
interface P { x: i32; y: i32 }
let place: P = { x: 1, y: 2 };
function run(times: i32): string {
	const first = place; let text = '';
	for (let i = 0; i < times; i++) { place = { x: place.x + 3, y: i }; }
	text += first.x + ' ' + first.y + ' ' + place.x + ' ' + place.y;
	return text;
}
console.log(run(1), run(4), run(0));`, '1 2 4 0 4 0 16 3 16 3 16 3'],
	['a function in between', `
interface P { x: i32; y: i32 }
let place: P = { x: 1, y: 2 }, calls = 0;
const seen: P[] = [];
function note(n: i32): void { calls++; if (n % 4 === 0) seen.push(place); if (n % 5 === 0) place = { x: -1, y: calls }; }
const other = (n: i32): i32 => { if (n % 7 === 6) place = { x: 100 + n, y: 0 }; return n; };
const pick = [note, note];
function run(times: i32): i32 { let sum = 0; for (let i = 0; i < times; i++) { place = { x: place.x + 1, y: i }; pick[i & 1](i); sum += place.x + place.y; place = { x: other(i) + place.x, y: place.x }; sum += place.y; } return sum; }
console.log(run(23), place.x, place.y, seen.map(p => p.x + ':' + p.y).join(), calls);`, '2646 185 163 2:0,9:4,121:8,22:12,15:16,89:20 23'],
	['errors', `
interface P { x: i32; y: i32 }
let place: P = { x: 1, y: 2 };
const nums: i32[] = [3, 1, 4, 1, 5];
function risky(n: i32): i32 { if (n % 3 === 2) throw new Error('bad ' + n + ' ' + place.x); return n; }
function run(times: i32): string {
	let text = '';
	for (let i = 0; i < times; i++) {
		try { place = { x: place.x + nums[i % 5], y: i }; place = { x: place.x, y: risky(i) }; }
		catch (e) { text += e.message + ';'; place = { x: 0, y: place.y }; }
		finally { place = { x: place.x + 1, y: place.y + 1 }; }
	}
	return text + place.x + ' ' + place.y;
}
console.log(run(9)); console.log(run(2));`, 'bad 2 11;bad 5 12;bad 8 9;1 9', '7 2'],
	['loops in loops', `
interface P { x: i32; y: i32 }
interface Q { x: f64; on: boolean; z: i32 }
let a: P = { x: 1, y: 2 }, b: P = { x: 3, y: 4 }, q: Q = { x: 0.5, on: false, z: 1 };
function run(n: i32, m: i32): f64 {
	let sum = 0.0;
	for (let i = 0; i < n; i++) {
		a = { x: a.x + 1, y: b.y };
		for (let j = 0; j < m; j++) { b = { x: (a.y + b.x) & 1023, y: j }; if (j & 1) q = { x: q.x / 2, on: !q.on, z: q.z + b.y }; else a = { x: b.y, y: a.x + 1 }; sum += q.x + a.x; }
		q = { x: q.x + 1, on: q.on, z: i };
	}
	return sum;
}
console.log(run(3, 5), run(50, 9), a.x, a.y, b.x, b.y, q.x, q.on, q.z);`, '31.265625 1754.1111805555552 8 7 291 8 1.0666666666666667 false 49'],
	['nothing yet', `
interface P { x: i32; y: i32 }
let place: P | null = null;
function step(i: i32): void { if (place === null) place = { x: i, y: 0 }; else place = { x: place.x + i, y: place.y + 1 }; if (i % 4 === 3) place = null; }
function show(): string { return place === null ? 'none' : place.x + ' ' + place.y; }
for (let i = 0; i < 11; i++) { step(i); console.log(i, show()); }
let later: P;
function use(): i32 { return later.x; }
later = { x: 5, y: 6 }; console.log(use());`, '0 0 0', '1 1 1', '2 3 2', '3 none', '4 4 0', '5 9 1', '6 15 2', '7 none', '8 8 0', '9 17 1', '10 27 2', '5'],
	['parsed records', `
interface P { x: i32; y: i32 }
let place: P = JSON.parse<P>('{"x":4,"y":5}');
const parsed: P[] = JSON.parse<P[]>('[{"y":7,"x":8},{"x":1,"y":2}]');
function run(times: i32): i32 { let sum = 0; for (let i = 0; i < times; i++) { place = { x: (place.x * 3 + i) & 255, y: place.y + 1 }; sum += place.x; } return sum; }
console.log(run(7), place.x, place.y); place = parsed[0]; console.log(run(1), run(4), place.x, place.y, parsed[0].x, parsed[0].y);
place = parsed[1]; parsed.pop(); console.log(run(40), place.x);`, '352 75 12', '24 600 170 12 8 7', '4504 21'],
	['instances', `
class V { x: f64; y: f64; constructor(x: f64, y: f64) { this.x = x; this.y = y; } plus(o: V): V { return new V(this.x + o.x, this.y + o.y); } get size(): f64 { return Math.abs(this.x) + Math.abs(this.y); } }
let at = new V(0, 0); const by = new V(0.5, -0.25); const kept: V[] = [];
function run(times: i32): f64 { let sum = 0.0; for (let i = 0; i < times; i++) { at = at.plus(by); sum += at.size; if (i % 6 === 5) { kept.push(at); at = new V(at.y, at.x); } } return sum; }
console.log(run(4), run(20), at.x, at.y, kept.map(v => v.x + '/' + v.y).join(), at instanceof V, at.size);`, '7.5 111 0 6 5/-2.5,0.5/3.5,6.5/-1 true 6'],
	['kinds of fields', `
interface A { b: boolean; c: u8; d: i16; e: f32; f: f64; g: i64; h: u32 }
let a: A = { b: true, c: 1, d: -2, e: 0.5, f: 0.25, g: 9, h: 4000000000 };
function run(times: i32): void { for (let i = 0; i < times; i++) a = { b: !a.b, c: a.c + 50, d: a.d * 3, e: a.e * 0.5, f: a.f + 0.1, g: a.g * 7 + 1, h: a.h + 100000000 }; }
run(1); console.log(a.b, a.c, a.d, a.e, a.f, a.g, a.h); run(6); console.log(a.b, a.e, a.f, a.g);`, 'false 51 -6 0.25 0.35 64 4100000000', 'false 0.00390625 0.9499999999999998 7549144'],
	['fields of records', `
interface P { x: i32; y: i32 }
interface O { at: P; other: P; n: i32 }
const o: O = { at: { x: 1, y: 2 }, other: { x: 3, y: 4 }, n: 0 }; const two: O = { at: o.at, other: o.at, n: 1 };
function run(o: O, times: i32): i32 { let sum = 0; for (let i = 0; i < times; i++) { o.at = { x: o.at.y + 1, y: i }; o.n += o.at.x; o.other = { x: o.other.x + o.n & 255, y: sum & 15 }; sum += o.other.x; } return sum; }
console.log(run(o, 1), run(o, 9), o.at.x, o.at.y, o.other.x, o.n, two.at.x, two.at.y); console.log(run(two, 5), two.at.x, two.other.x, two.other.y, o.at.x);`, '6 564 8 8 162 40 1 2', '100 4 41 11 8'],
	['counted fields', `
const total = { count: 0, sum: 0.0, name: 'n' }, point = { x: 1, y: 2 };
function add(v: f64): void { total.count++; total.sum += v; point.x += total.count; point.y ^= point.x; }
for (let i = 0; i < 300; i++) add(i * 0.25);
console.log(total.count, total.sum, total.name, point.x, point.y);`, '300 11212.5 n 45151 52860'],
	['a new variable for each turn', `
interface P { x: i32; y: i32 }
const fs: (() => i32)[] = [];
for (let i = 0; i < 5; i++) { let p: P = { x: i, y: 1 }; const f = (): i32 => { for (let j = 0; j < 3; j++) p = { x: p.x + p.y, y: p.y + 1 }; return p.x; }; f(); fs.push(f); if (i & 1) p = { x: 50, y: p.y }; }
console.log(fs.map(f => f() + f()).join());`, '66,154,70,154,74'],
	['sizes of loops', `
interface P { x: i32; y: i32 }
let p: P = { x: 0, y: 1 }, q: P = p;
for (let i = 0; i < 2000; i++) { p = { x: p.y, y: (p.x + p.y) & 0xffff }; }
console.log(p.x, p.y, q.x, q.y);
for (let i = 0; i < 700; i++) { const t = q; q = p; p = { x: t.x + i, y: q.x }; }
console.log(p.x, p.y, q.x, q.y); let n = 0; while (p.x > 3) { p = { x: p.x >> 1, y: ++n }; } console.log(p.x, p.y);
do { q = { x: q.x - 1, y: q.y + 1 }; } while (q.x % 10 !== 0); console.log(q.x, q.y);`, '13541 61794 0 1', '136041 122150 122150 135342', '2 16', '122140 135352'],
	['a comparison of records', `
interface P { x: i32; y: i32 }
let p: P = { x: 0, y: 1 }; let same = 0;
for (let i = 0; i < 9; i++) { const old = p; p = { x: i, y: old.y + 1 }; if (old === p) same++; const again = p; if (again === p) same += 10; }
console.log(same, p.x, p.y);`, '90 8 10'],
	['waiting', `
interface P { x: i32; y: i32 }
let place: P = { x: 1, y: 2 };
async function run(id: i32): Promise<i32> { let sum = 0; for (let i = 0; i < 4; i++) { place = { x: place.x + id, y: i }; const own = place.x; await null; place = { x: place.x + 1, y: place.y + own }; sum += place.y + place.x; for (let j = 0; j < 3; j++) place = { x: place.x + j, y: place.y - 1 }; } return sum; }
const all = await Promise.all([run(1), run(10), run(100)]); console.log(all.join(), place.x, place.y);`, '1918,2352,3184 493 1215'],
	['generators', `
interface P { x: i32; y: i32 }
let place: P = { x: 1, y: 2 };
function* walk(n: i32): Generator<i32> { for (let i = 0; i < n; i++) { place = { x: place.x + i, y: place.y }; yield place.x; place = { x: place.x, y: place.y + place.x }; } }
let out = ''; for (const v of walk(6)) { out += v + ' '; if (v % 2 === 0) place = { x: v + 1, y: 0 }; } console.log(out, place.x, place.y);`, '1 2 5 8 13 18  19 19'],
	['optional fields', `
interface P { x: i32; y?: i32 }
let place: P = { x: 1 };
for (let i = 0; i < 8; i++) { place = i % 3 === 0 ? { x: place.x + 1 } : { x: place.x, y: i }; if (i === 4) delete place.y; console.log(place.x, place.y ?? -1, Object.keys(place).join()); }`, '2 -1 x', '2 1 x,y', '2 2 x,y', '3 -1 x', '3 -1 x', '3 5 x,y', '4 -1 x', '4 7 x,y'],
	['a cycle and a list of owners', `
interface P { x: i32; y: i32 }
class Node2 { at: P; next: Node2 | null = null; constructor(x: i32) { this.at = { x, y: 0 }; } }
const first = new Node2(1), second = new Node2(2); first.next = second; second.next = first;
let node = first; for (let i = 0; i < 9; i++) { node.at = { x: node.at.x * 2 + i, y: node.at.y + 1 }; node = node.next!; }
console.log(first.at.x, first.at.y, second.at.x, second.at.y);`, '84 5 69 4'],
	['two reads of one variable', `
let total = { count: 0, sum: 0.5 };
function add(v: f64): void { total.count++; total.sum += v; }
for (let i = 0; i < 40; i++) { if (i === 20) total = { count: total.count, sum: total.sum }; add(i * 0.25); }
console.log(total.count, total.sum);`, '40 195.5'],
	['a new record between two reads', `
let a = { x: 1, y: 2 }; const seen: { x: i32; y: i32 }[] = [];
function step(n: i32): i32 { const before = a.x; if (n % 3 === 0) seen.push(a); a = { x: a.y + n, y: before }; return a.x * 10 + a.y; }
let s = 0; for (let i = 0; i < 12; i++) s = (s + step(i)) % 1000; console.log(s, seen.map(p => p.x + ':' + p.y).join());`, '933 1:2,4:2,10:8,22:17'],
	['two variables in turn', `
let a = { x: 1 }, b = { x: 10 };
function mix(n: i32): i32 { a.x += b.x; b.x -= n; a.x ^= b.x; if (n === 5) { const c = a; a = b; b = c; } a.x++; return a.x + b.x; }
for (let i = 0; i < 9; i++) console.log(mix(i), a.x, b.x, a === b);`, '12 2 10 false', '15 6 9 false', '16 9 7 false', '25 21 4 false', '26 26 0 false', '-35 -4 -31 false', '-30 7 -37 false', '11 55 -44 false', '-108 -56 -52 false'],
	['null in between', `
interface P { x: i32; y: f64 }
const none = (n: i32): P | null => n > 9 ? { x: n, y: 1 } : null; let p = none(1); let made = 0;
function touch(n: i32): f64 { if (n % 4 === 0) p = null; if (!p) { p = { x: n, y: 0.5 }; made++; } p.x++; p.y += p.x; return p.y; }
let sum = 0.0; for (let i = 0; i < 15; i++) sum += touch(i); const last = p; console.log(sum, made, last ? last.x : -1);`, '269.5 4 15'],
	['errors between the reads', `
let r = { a: 1, b: 2 }; let hits = 0;
function risky(n: i32): i32 { try { r.a += n; if (n % 3 === 1) throw new Error('e' + r.a); r.b += r.a; return r.b; } catch (e) { hits++; r = { a: r.b, b: r.a }; return -r.a; } finally { r.a--; r.b++; } }
for (let i = 0; i < 10; i++) console.log(risky(i), r.a, r.b, hits);`, '3 0 4 0', '-4 3 2 1', '7 4 8 1', '15 6 16 1', '-16 15 11 2', '31 19 32 2', '57 24 58 2', '-58 57 32 3', '97 64 98 3', '171 72 172 3'],
	['waits between the reads', `
let r = { a: 1, b: 2 };
async function work(id: i32): Promise<i32> { r.a += id; await null; r.b += r.a; if (id === 2) r = { a: 0, b: r.b }; await null; r.a += r.b; return r.a; }
console.log((await Promise.all([work(1), work(2), work(3)])).join(), r.a, r.b);`, '16,32,48 48 16'],
	['generators and closures', `
let r = { a: 1, b: 2 };
function* steps(n: i32): Generator<i32> { for (let i = 0; i < n; i++) { r.a += i; yield r.a; r.b ^= r.a; if (i === 2) r = { a: 7, b: r.b }; yield r.b; } }
console.log([...steps(5)].join(), r.a, r.b);
const list = [1, 2, 3].map(n => { r.a += n; r.b -= r.a; return r.a * r.b; }); console.log(list.join(), r.a, r.b);`, '1,3,2,1,4,5,10,15,14,1 14 1', '-210,-527,-1020 20 -51'],
	['loops that read and write the variable', `
let best = { score: 0, at: -1 }; let count = 0;
function scan(values: i32[]): i32 { for (let i = 0; i < values.length; i++) { if (values[i] > best.score) best = { score: values[i], at: i }; best.score--; count += best.at; if (best.at === 3) best.at = 4; } return best.score * 100 + best.at; }
console.log(scan([3, 1, 4, 1, 5, 9, 2, 6]), count); console.log(scan([8, 8, 9, 7]), count, best.score, best.at);`, '605 23', '702 28 7 2'],
	['a class instance in a variable', `
class Meter { sum = 0; count = 0; peak = 0.5; }
let meter = new Meter();
function add(v: i32): void { meter.sum += v; meter.count++; if (v > meter.peak) meter.peak = v; if (meter.count > 5) meter = new Meter(); }
for (let i = 0; i < 17; i++) add(i * 7 % 11); console.log(meter.sum, meter.count, meter.peak);`, '28 5 10'],
	['an alias keeps the old record', `
let r = { a: 1, b: 2 }; const olds: { a: i32; b: i32 }[] = [];
function turn(n: i32): i32 { const old = r; r.a += n; r = { a: old.b, b: old.a }; if (n & 1) olds.push(old); old.a = 99; return r.a + r.b + old.a; }
for (let i = 0; i < 8; i++) console.log(turn(i), r.a, r.b); console.log(olds.map(o => o.a + '/' + o.b).join());`, '102 2 1', '103 1 3', '105 3 3', '108 3 6', '112 6 7', '117 7 11', '123 11 13', '130 13 18', '99/1,99/3,99/7,99/13'],
	['replaced in a called function', `
let r = { a: 1, b: 2 };
function swap(): i32 { r = { a: r.b, b: r.a }; return r.a; }
function use(n: i32): i32 { r.a += n; const x = swap(); r.b += x; return r.a * r.b + swap(); }
for (let i = 0; i < 6; i++) console.log(use(i), r.a, r.b);`, '9 3 2', '18 6 2', '30 10 2', '45 15 2', '63 21 2', '84 28 2'],
	['fields of every kind', `
interface K { u: u8; i: i16; f: f32; d: f64; b: boolean; w: i64 }
let k: K = { u: 250, i: -5, f: 0.5, d: 0.1, b: false, w: 9 };
function go(n: i32): string { k.u = (k.u + 3) & 255; k.i *= 3; k.f *= 1.5; k.d += k.f; k.b = !k.b; k.w = k.w * 5 + 1; if (n === 3) k = { u: k.u, i: 1, f: 2, d: k.d, b: k.b, w: 1 }; k.i += k.u; return \`\${k.u} \${k.i} \${k.f} \${k.d} \${k.b} \${k.w}\`; }
for (let i = 0; i < 6; i++) console.log(go(i));`, '253 238 0.75 0.85 true 46', '0 714 1.125 1.975 false 231', '3 2145 1.6875 3.6625 true 1156', '6 7 2 6.19375 false 1', '9 30 3 9.19375 true 6', '12 102 4.5 13.69375 false 31'],
];
test('names, calls, errors and waits keep the right record', { timeout: 900000 }, t => compareAll(t, rules));
