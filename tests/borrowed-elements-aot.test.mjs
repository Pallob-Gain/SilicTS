// SilicTS list elements that native code reads in place. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { nativeFunctions } from './native-ir.mjs';
import { compareTyped } from './typed-executors.mjs';

// Node is a third executor.
async function model(source) {
	const logs = [];
	const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
	runInNewContext(outputText, { console: { log: (...values) => logs.push(values.join(' ')) } });
	await new Promise(setImmediate);
	return logs;
}

/** The native text of each named function. Calls stay calls, except where a test needs copied methods. */
async function run(t, source, inspect, expandCalls = false) {
	const { sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts', expandCalls });
	await compareTyped(t, { source, expandCalls }, await model(source), ir => {
		const texts = nativeFunctions(ir);
		inspect(name => texts.get(sourceMap.functions.find(f => f.name === name).id) ?? assert.fail(name));
	});
}
const borrows = text => [...text.matchAll(/^borrow_take_\d+:/gm)].length;

test('record and callback lists in one function keep separate owners', { timeout: 300000 }, t => run(t, `
interface Point { x: i32; y: i32; }
let gain = 3;
const steps: ((v: i32) => i32)[] = [v => v * gain, v => v + 2, v => v ^ 5];
function apply(points: Point[], rounds: i32): i32 {
	let total = 0;
	for (const p of points) total += p.x * p.y;
	for (let i = 0; i < rounds; i++) total = steps[i % 3](total) & 0xffff;
	return total;
}
const points: Point[] = [{x: 2, y: 3}, {x: -1, y: 5}];
console.log(apply(points, 12));
gain++;
console.log(apply(points, 11));
`, body => {
	const code = body('apply');
	assert.ok(borrows(code) > 0);
	assert.match(code, /call i32 @uvm_aot_list_function\(/);
}, true));

/** The code that runs several passes of a loop without a runtime call. */
const strip = text => /^strip_start_\d+:$([^]*?)^strip_done_\d+:$/m.exec(text)?.[1] ?? '';

test('a loop reads the elements of a list in place', { timeout: 600000 }, t => run(t, `
interface Point { x: i32; y: i32; }
interface Item { id: i32; on: boolean; name: string; }
const points: Point[] = [], items: Item[] = [], some: (Point | null)[] = [], holes: (i32 | undefined)[] = [];
for (let i = 0; i < 40; i++) {
	points.push({ x: i, y: 40 - i });
	items.push({ id: i, on: i % 3 === 0, name: 'n' + i });
	some.push(i % 4 ? { x: i, y: 1 } : null);
	holes.push(i % 5 ? i : undefined);
}
function each(list: Point[]): i32 { let sum = 0; for (const p of list) sum += p.x * p.y; return sum; }
function twice(list: Point[]): i32 { let sum = 0; for (let i = 0; i < list.length; i++) sum += list[i].x - list[i].y; return sum; }
function flags(list: Item[]): i32 { let sum = 0; for (const item of list) if (item.on) sum += item.id; return sum; }
function present(list: (Point | null)[]): i32 { let sum = 0; for (const p of list) if (p) sum += p.x; return sum; }
function absent(list: (Point | null)[]): i32 { let sum = 0; for (const p of list) if (p === null) sum++; return sum; }
function numbers(list: (i32 | undefined)[]): i32 { let sum = 0; for (const n of list) sum += n === undefined ? 100 : n; return sum; }
function move(list: Point[]): void { for (const p of list) { p.x += 3; p.y = p.x * 2; } }
function find(list: Item[], id: i32): Item | null { for (const item of list) if (item.id === id) return item; return null; }
function names(list: Item[]): i32 { let sum = 0; for (const item of list) if (item.on) sum += item.name.length; return sum; }
console.log(each(points), twice(points), flags(items), present(some), absent(some), numbers(holes), names(items));
move(points);
console.log(each(points), twice(points), find(items, 17)?.name ?? '-', find(items, 99)?.name ?? '-');
some.push({ x: 1000, y: 0 }); some[0] = { x: 7, y: 7 }; holes.push(undefined); items.pop();
console.log(present(some), absent(some), numbers(holes), flags(items), names(items));
`, text => {
	for (const name of ['each', 'twice', 'flags', 'present', 'absent', 'numbers', 'move', 'find', 'names']) assert.ok(borrows(text(name)) > 0, name);
	// The usual pass makes no runtime call. slot_view only names a new layout.
	for (const name of ['each', 'twice', 'present', 'absent', 'move', 'find']) {
		assert.ok(strip(text(name)).includes('borrow_take_'), name);
		assert.deepEqual([...strip(text(name)).matchAll(/@(uvm_aot_\w+)/g)].filter(([, call]) => call !== 'uvm_aot_slot_view'), [], name);
	}
}));

test('an element outlives each change of its list', { timeout: 600000 }, t => run(t, `
interface P { x: i32; y: i32; }
const make = (n: i32): P[] => { const r: P[] = []; for (let i = 0; i < n; i++) r.push({ x: i, y: i * 10 }); return r; };
function store(l: P[]): i32 { let s = 0; for (let i = 0; i < l.length; i++) { const p = l[i]; if (p.x === 2) l[i] = { x: 50, y: 60 }; s = s * 3 % 10007 + p.x + p.y; } return s; }
function swap(l: P[]): string { let s = ''; for (let i = 0; i + 1 < l.length; i++) { const p = l[i], q = l[i + 1]; l[i] = q; s += p.x + '/' + q.y + ' '; l[i + 1] = p; } return s; }
function same(l: P[]): i32 { let s = 0, last: P | null = null; for (const p of l) { if (last === p) s += 100; if (last && last.x < p.x) s += last.y; last = p; } return s; }
function pop(l: P[]): i32 { let s = 0; for (let i = 0; i < 3; i++) { const p = l[i]; const q = l.pop(); if (q) s += q.x * 100 + p.x; if (p.y === 0) l.splice(3, 1); } return s; }
function empty(l: P[]): i32 { let s = 0; for (let i = 0; i < 4 && i < l.length; i++) { const p = l[i]; if (i === 1) l.splice(0, l.length); s += p.x + p.y; } return s; }
function alias(l: P[]): i32 { const other = l; let s = 0; for (const p of l) { if (p.x === 1) { other[1] = { x: 9, y: 9 }; other.push(p); } if (l.length > 9) break; s += p.x * p.y; } return s; }
function callback(l: P[]): i32 { let s = 0; const change = (i: i32) => { l[i] = { x: -1, y: -1 }; }; for (let i = 0; i < l.length; i++) { const p = l[i]; change(i); s += p.x + p.y; } return s; }
function reorder(l: P[]): i32 { let s = 0; for (let i = 0; i < l.length; i++) { const p = l[i]; if (i === 1) l.reverse(); s = s * 7 % 10007 + p.x; } return s; }
let whole = make(4);
function assign(): i32 { let s = 0; for (let i = 0; i < whole.length; i++) { const p = whole[i]; if (i === 1) whole = make(3); s = s * 5 + p.x + p.y; } return s; }
function keep(l: P[]): P { let r = l[0]; for (const p of l) if (p.x > r.x) r = p; return r; }
function again(a: P[], b: P[]): i32 { let s = 0; for (let i = 0; i < 4; i++) { let p = a[i]; if (i % 2) p = b[i]; s += p.x; if (i === 3) p = { x: 70, y: 7 }; s += p.y; } return s; }
function turn(l: P[]): i32 { let p = l[0], q = l[1], s = 0; for (let i = 2; i < l.length; i++) { s += p.x * q.x; p = q; q = l[i]; } return s + p.x + q.x; }
function grid(m: P[][]): i32 { let s = 0; for (let y = 0; y < m.length; y++) for (let x = 0; x < m[y].length; x++) { s += m[y][x].x * (x + 1) + m[y][x].y; if (x === 1 && y === 1) m[y] = make(2); } return s; }
console.log(store(make(5)), swap(make(5)), same(make(5)), pop(make(6)), empty(make(5)), alias(make(5)), callback(make(5)), reorder(make(5)));
console.log(assign(), assign(), keep(make(5)).y, again(make(4), make(5)), turn(make(6)), grid([make(3), make(4), make(1)]));
const l = make(3); l.push(l[0]); console.log(same(l), swap(l), l.length);
`, text => {
	for (const name of ['store', 'empty', 'alias', 'reorder', 'assign', 'keep', 'again', 'grid']) assert.ok(borrows(text(name)) > 0, name);
	assert.ok(text('store').includes('@uvm_aot_hold('));
}));

test('a borrowed element survives errors, waits and changes of its form', { timeout: 600000 }, t => run(t, `
interface P { x: i32; y: i32; z?: i32; }
interface Q { x: i32; y: i32; }
class Stop { name = 'Stop'; constructor(public message: string) {} }
const make = (n: i32): P[] => { const r: P[] = []; for (let i = 0; i < n; i++) r.push(i % 2 ? { x: i, y: i * i } : { x: i, y: i, z: i * 5 }); return r; };
const plain = (n: i32): Q[] => { const r: Q[] = []; for (let i = 0; i < n; i++) r.push({ x: i, y: i * i }); return r; };
function check(p: Q): i32 { if (p.x === 3) throw new Stop('at ' + p.y); return p.y; }
function caught(l: Q[]): string { let s = ''; for (const p of l) { try { if (p.x === 3) throw new Stop('at ' + p.y); s += p.y; l[p.x] = { x: 0, y: 0 }; s += p.x; } catch (e) { s += '!' + p.x + e.message; l.pop(); } finally { s += '.' + p.y; } } return s; }
function after(l: Q[]): string { let p = l[0]; try { for (let i = 0; i < 9; i++) { p = l[i]; if (p.x === 3) throw new Stop('at ' + p.y); } check(p); } catch (e) { return p.x + e.message; } return 'none'; }
function shape(l: P[]): i32 { let s = 0; for (const p of l) { s += p.x; if (p.x % 3 === 0) delete p.z; s += p.z ?? 100; if (p.x === 4) p.z = 1; s += p.y; } return s; }
function* walk(l: Q[]): Generator<i32> { for (const p of l) { yield p.x; l[p.x] = { x: 1, y: 1 }; yield p.y; } }
const parsed = JSON.parse<P[]>('[{"x":1,"y":2},{"y":4,"x":3},{"x":5,"y":6,"z":7}]');
let list = plain(5);
const tick = async (n: i32): Promise<i32> => { await Promise.resolve(); list[n] = { x: 9, y: 9 }; return n; };
async function wait(): Promise<i32> { let s = 0; for (let i = 0; i < 5; i++) { const p = list[i]; s += p.x; s += await tick(i); s += p.y; } return s; }
async function later(): Promise<i32> { let s = 0; for (const p of list) s += p.x; await tick(1); for (const p of list) s += p.y; return s; }
console.log(caught(plain(6)), after(plain(6)), shape(make(6)), shape(parsed), shape(parsed));
let all = ''; for (const n of walk(plain(4))) all += n + ' '; console.log(all);
wait().then(n => { console.log(n); list = plain(4); later().then(m => console.log(m)); });
`, text => {
	for (const name of ['after', 'later']) assert.ok(borrows(text(name)) > 0, name);
	assert.equal(borrows(text('walk')), 0);
}));

test('native code copies the texts of a list and of its records', { timeout: 600000 }, t => run(t, `
interface Tag { name: string; id: i32; note: string; size: f64; }
interface Wide { id: i32; more: i32; name: string; last: string; }
class Entry { constructor(public name: string, public level: i32) {} }
const long = 'a name that does not fit into the slot of a value', names: string[] = [], mixed: (string | Tag | null)[] = [], maybe: (string | undefined)[] = [];
const tags: Tag[] = [], entries: Entry[] = [];
for (let i = 0; i < 24; i++) {
	names.push(i % 3 ? 'n' + i : i % 2 ? '' : long + i);
	tags.push({ name: i % 4 ? 'left' : long, id: i, note: i % 2 ? '' : 'x' + i, size: i * 0.5 });
	mixed.push(i % 3 === 0 ? long : i % 3 === 1 ? tags[i] : null);
	maybe.push(i % 5 ? 'm' + i : undefined);
	entries.push(new Entry(i % 2 ? 'warn' : long + i, i));
}
function lengths(l: string[]): i32 { let s = 0; for (const t of l) s += t.length; return s; }
function equal(l: string[], w: string): i32 { let s = 0; for (const t of l) if (t === w) s++; else if (!t) s += 100; return s; }
function code(l: string[]): i32 { let s = 0; for (const t of l) if (t.length > 1) s += t.charCodeAt(1); return s; }
function build(l: string[]): string { let s = ''; for (const t of l) if (t.length < 5) s += t; return s; }
function last(l: string[]): string { let r = l[0]; for (const t of l) if (t.length > 20) r = t; return r; }
function field(l: Tag[]): i32 { let s = 0; for (const t of l) if (t.name === 'left') s += t.id; else s += t.note.length * 1000; return s; }
function level(l: Entry[]): i32 { let s = 0; for (const e of l) if (e.name === 'warn') s += e.level; return s; }
function both(l: (string | Tag | null)[]): i32 { let s = 0; for (const e of l) { if (e === null) s++; else if (typeof e === 'string') s += e.length; else s += e.id * e.name.length; } return s; }
function present(l: (string | undefined)[]): i32 { let s = 0; for (const t of l) if (t !== undefined) s += t.length; else s += 50; return s; }
function change(l: Tag[]): string { let s = ''; for (const t of l) { const old = t.note; t.note = t.name; t.name = old + t.id; if (t.name !== old) s += t.name; if (t.note === long) t.note = 'was long'; } return s; }
function replace(l: string[]): string { let s = ''; for (let i = 0; i < l.length; i++) { const t = l[i]; l[i] = t + '.'; if (t !== l[i]) s += t.length; if (i === 3) l.pop(); } return s; }
function wide(l: Wide[]): string { let s = ''; for (const w of l) { s += w.name + w.id; if (w.last === 'end') s += '!'; } return s; }
const parsed = JSON.parse<Wide[]>('[{"id":1,"more":2,"name":"a","last":"end"},{"name":"b","id":3,"last":"","more":4}]');
console.log(lengths(names), equal(names, 'n4'), code(names), build(names), last(names), field(tags), level(entries), both(mixed), present(maybe));
console.log(change(tags), field(tags), replace(names), names.length, build(names), wide(parsed), wide([{ id: 7, more: 8, name: long, last: 'end' }]));
`, text => {
	const calls = (name, call) => [...text(name).matchAll(new RegExp('call [^\\n]*@' + call + '\\(', 'g'))].length;
	for (const name of ['lengths', 'equal', 'code', 'build', 'last', 'present']) assert.ok(calls(name, 'uvm_str_store') > 0, name);
	// The register gets the text of the field, and only another value uses the call.
	for (const name of ['field', 'level', 'change']) assert.match(text(name), /load ptr, ptr %texts_\d+/, name);
}));

test('a row of numbers opens in the list that owns it', { timeout: 600000 }, t => run(t, `
const make = (h: i32, w: i32): i32[][] => { const m: i32[][] = []; for (let y = 0; y < h; y++) { const r: i32[] = []; for (let x = 0; x < w; x++) r.push(y * 10 + x); m.push(r); } return m; };
const bytes = (h: i32): Uint8Array[] => { const m: Uint8Array[] = []; for (let y = 0; y < h; y++) { const r = new Uint8Array(4); for (let x = 0; x < 4; x++) r[x] = y * 9 + x; m.push(r); } return m; };
function turned(m: i32[][]): i32 { let s = 0; for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) s += m[y][x] * m[x][y] - m[x][4 - y]; return s; }
function column(m: i32[][], x: i32): i32 { let s = 0; for (let y = 0; y < m.length; y++) if (x < m[y].length) s += m[y][x]; return s; }
function add(m: i32[][]): i32 { let s = 0; for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) { m[x][y] += m[y][x]; s = (s * 3 + m[x][y]) % 100003; } return s; }
function swap(m: i32[][]): i32 { let s = 0; for (let y = 0; y < m.length; y++) { const r = m[y]; if (r.length > 1) s += r[1]; m[y] = [y, y + 1]; if (r.length > 1) s += r[0] * 10 + r[1]; r.push(7); s += r.length + r[r.length - 1]; } return s; }
function shrink(m: i32[][]): i32 { let s = 0; for (let y = 0; y < 3; y++) { const r = m[y], last = m.pop(); if (last && last.length > 3) s += last[3] + r[2]; m.splice(y, 1); s += r[0] + r[3]; if (y >= m.length) break; } return s; }
function views(m: Uint8Array[]): i32 { let s = 0; for (let k = 0; k < 4; k++) for (let y = 0; y < m.length; y++) { const r = m[y]; s = s * 2 % 9973 + r[k]; if (y === 2 && k === 1) m[y] = m[0]; r[k] = r[3 - k] + 1; } return s; }
function lost(m: Uint8Array[]): i32 { let s = 0; for (let y = 0; y < 6; y++) { const r = m[y % m.length]; if (y === 3) m = bytes(2); s += r[y % 4] + m.length; } return s; }
function short(m: i32[][]): string { let s = ''; for (let y = 0; y < m.length; y++) { try { s += m[y][0] + ','; } catch { s += '!'; } } return s; }
const uneven = make(5, 5); uneven.push([1]); const m = bytes(5);
console.log(turned(make(5, 5)), column(uneven, 1), column(uneven, 0), add(make(5, 5)), swap(make(4, 3)), shrink(make(8, 5)));
console.log(views(m), views(m), lost(bytes(3)), short(make(3, 2)));
`, text => {
	for (const name of ['turned', 'column', 'add', 'views']) assert.match(text(name), /call void @uvm_aot_slot_open\(ptr %ctx, ptr %borrow_place_/, name);
}));

test('methods and fields of a borrowed object', { timeout: 600000 }, t => run(t, `
abstract class Shape { constructor(readonly id: i32) {} abstract area(): i32; get twice(): i32 { return this.area() * 2; } }
class Square extends Shape { constructor(id: i32, readonly side: i32) { super(id); } area(): i32 { return this.side * this.side; } }
class Rect extends Shape { constructor(id: i32, readonly w: i32, readonly h: i32) { super(id); } area(): i32 { return this.w * this.h; } }
class Dot extends Shape { area(): i32 { return 1; } }
class Meter { readonly seen = new Int32Array(8); count = 0; name = 'meter'; constructor(readonly step: i32) {} add(n: i32): void { this.seen[n & 7] += n; this.count += this.step; } }
const shapes: Shape[] = [], meters: Meter[] = [new Meter(1), new Meter(2), new Meter(3)], some: (Shape | null)[] = [];
for (let i = 0; i < 16; i++) { shapes.push(i % 3 === 0 ? new Square(i, i + 1) : i % 3 === 1 ? new Rect(i, i, 2) : new Dot(i)); some.push(i % 4 ? shapes[i] : null); }
function areas(l: Shape[], count: i32): i32 { let s = 0; for (let i = 0; i < count; i++) s += l[i & 15].area(); return s; }
function ids(l: Shape[]): i32 { let s = 0; for (const p of l) s += p.area() * p.id + p.twice; return s; }
function present(l: (Shape | null)[]): i32 { let s = 0; for (const p of l) s += p ? p.area() : 1000; return s; }
function squares(l: Shape[]): i32 { let s = 0; for (const p of l) if (p instanceof Square) s += p.side; else if (p instanceof Rect) s += p.w * 100; return s; }
function seen(l: Meter[], n: i32): i32 { let s = 0; for (let i = 0; i < n; i++) for (const m of l) { m.add(i); s += m.seen[i * 3 & 7] + m.count + m.name.length; } return s; }
function replace(l: Shape[]): string { let s = ''; for (let i = 0; i < l.length; i++) { const p = l[i]; s += p.area() + ','; l[i] = new Dot(p.id); s += p.area() + l[i].area() + ';'; } return s; }
console.log(areas(shapes, 40), ids(shapes), present(some), squares(shapes), seen(meters, 20), replace(shapes), areas(shapes, 40));
`, text => {
	for (const name of ['areas', 'ids', 'present', 'squares']) {
		assert.equal(borrows(text(name)), 1, name);
		assert.match(text(name), /@uvm_aot_slot_class\(/, name);
	}
}, true));
